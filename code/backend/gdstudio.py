"""GD 音乐台 API 请求控制，供搜索、播放、歌词与封面共用。"""

import json
import logging
import math
import os
import sqlite3
import threading
import time
from contextlib import closing
from contextlib import contextmanager
from email.utils import parsedate_to_datetime

import requests

API_URL = 'https://music-api.gdstudio.xyz/api.php'
COOLDOWN_MESSAGE = 'GD 音乐台请求受限，请稍后重试'
SEARCH_UNAVAILABLE_MESSAGE = 'GD 音乐台搜索服务暂时不可用，请稍后重试。'


def retry_seconds(value, now):
    try:
        seconds = float(value)
    except (ValueError, TypeError):
        try:
            seconds = parsedate_to_datetime(value).timestamp() - now
        except (ValueError, TypeError, OverflowError):
            seconds = 60
    return max(1, seconds) if math.isfinite(seconds) else 60


@contextmanager
def process_lock(path, deadline=None):
    with open(path, 'a+b') as handle:
        handle.seek(0, os.SEEK_END)
        if handle.tell() == 0:
            handle.write(b'0')
            handle.flush()
        handle.seek(0)
        if os.name == 'nt':
            import msvcrt
            acquire = lambda: msvcrt.locking(handle.fileno(), msvcrt.LK_LOCK if deadline is None else msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            acquire = lambda: fcntl.flock(handle.fileno(), fcntl.LOCK_EX | (fcntl.LOCK_NB if deadline is not None else 0))
        while True:
            if deadline is not None and time.monotonic() >= deadline:
                raise TimeoutError
            try:
                acquire()
                break
            except (BlockingIOError, PermissionError):
                if deadline is None:
                    raise
                time.sleep(min(0.025, max(0, deadline - time.monotonic())))
        try:
            yield
        finally:
            handle.seek(0)
            if os.name == 'nt':
                msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)


class GDStudioClient:
    def __init__(self, state_file, session=None, clock=time.time):
        self.state_file = state_file
        self.session = session or requests.Session()
        self.clock = clock
        self.lock = threading.Lock()
        self.status_lock = threading.Lock()
        self.search_server_error = None
        self.last_probe = float('-inf')
        os.makedirs(os.path.dirname(os.path.abspath(state_file)), exist_ok=True)
        with closing(sqlite3.connect(self.state_file)) as db, db:
            db.execute('CREATE TABLE IF NOT EXISTS requests (at REAL NOT NULL)')
            db.execute('CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY, blocked INTEGER NOT NULL, cooldown REAL NOT NULL)')
            db.execute('INSERT OR IGNORE INTO state VALUES (1, 0, 0)')
            db.execute('CREATE TABLE IF NOT EXISTS restriction (id INTEGER PRIMARY KEY, at REAL NOT NULL, reason TEXT NOT NULL)')
            db.execute('CREATE TABLE IF NOT EXISTS lyric_cooldown (id INTEGER PRIMARY KEY, until REAL NOT NULL)')
            db.execute('CREATE TABLE IF NOT EXISTS search_cooldown (id INTEGER PRIMARY KEY, until REAL NOT NULL)')
            db.execute('''CREATE TABLE IF NOT EXISTS last_429 (
                id INTEGER PRIMARY KEY, at REAL NOT NULL, source TEXT NOT NULL, target TEXT NOT NULL,
                retry_after TEXT NOT NULL, window_count INTEGER NOT NULL, cooldown_until REAL NOT NULL
            )''')

    def _record_restriction(self, db, reason):
        db.execute('INSERT OR REPLACE INTO restriction VALUES (1, ?, ?)', (self.clock(), reason))
        logging.getLogger(__name__).warning('GD access paused: %s', reason)

    def resume(self):
        with self.lock, process_lock(self.state_file + '.lock'), closing(sqlite3.connect(self.state_file)) as db, db:
            db.execute('UPDATE state SET blocked=0 WHERE id=1')

    def block(self, reason='音频服务器拒绝访问'):
        with self.lock, process_lock(self.state_file + '.lock'), closing(sqlite3.connect(self.state_file)) as db, db:
            db.execute('UPDATE state SET blocked=1 WHERE id=1')
            self._record_restriction(db, reason)

    def cooldown(self, retry_after, audio_host):
        with self.lock, process_lock(self.state_file + '.lock'), closing(sqlite3.connect(self.state_file)) as db, db:
            self._record_429(db, 'audio', audio_host, retry_after)

    def _record_429(self, db, source, target, retry_after):
        now = self.clock()
        until = now + retry_seconds(retry_after, now)
        db.execute('UPDATE state SET cooldown=MAX(cooldown, ?) WHERE id=1', (until,))
        cooldown = db.execute('SELECT cooldown FROM state WHERE id=1').fetchone()[0]
        count = db.execute('SELECT COUNT(*) FROM requests WHERE at > ?', (now - 300,)).fetchone()[0]
        db.execute('INSERT OR REPLACE INTO last_429 VALUES (1, ?, ?, ?, ?, ?, ?)',
                   (now, source, target, retry_after[:120], count, cooldown))

    def access_error(self):
        try:
            with closing(sqlite3.connect(self.state_file, timeout=5)) as db:
                blocked, cooldown = db.execute('SELECT blocked, cooldown FROM state WHERE id=1').fetchone()
                if blocked:
                    return 'GD 音乐台已拒绝访问，请确认限制解除后手动恢复'
                if cooldown > self.clock():
                    return COOLDOWN_MESSAGE
        except (OSError, sqlite3.Error):
            return 'GD 音乐台请求队列不可用，请稍后重试'
        return None

    def cooldown_remaining_ms(self):
        try:
            with closing(sqlite3.connect(self.state_file, timeout=1)) as db:
                until = db.execute('SELECT cooldown FROM state WHERE id=1').fetchone()[0]
                return math.ceil(max(0, until - self.clock()) * 1000)
        except (OSError, sqlite3.Error, OverflowError):
            return None

    def server_status(self):
        with self.status_lock:
            now = self.clock()
            if self.search_server_error is not False and now - self.last_probe >= 60:
                self.last_probe = now
                self.request('search', background=True, name='音乐', count=1, pages=1)
            return self.search_server_error

    def request(self, kind, *, background=False, deadline=None, **params):
        # background 由既有调用方传入，所有请求共用同一配额。
        try:
            return self._request(kind, deadline=deadline, **params)
        except TimeoutError:
            return None, 'GD 音乐台连接超时，请稍后重试'
        except (OSError, sqlite3.Error) as exc:
            logging.getLogger(__name__).warning('GD 音乐台请求队列不可用 error=%s', type(exc).__name__)
            return None, 'GD 音乐台请求繁忙，请稍后重试'

    def _request(self, kind, *, deadline=None, **params):
        started = self.clock()
        with process_lock(self.state_file + '.lock', deadline), closing(sqlite3.connect(self.state_file, timeout=5)) as db, db:
            db.execute('BEGIN IMMEDIATE')
            now = self.clock()
            blocked, cooldown = db.execute('SELECT blocked, cooldown FROM state WHERE id=1').fetchone()
            db.execute('DELETE FROM requests WHERE at <= ?', (now - 300,))
            if blocked:
                record = db.execute('SELECT reason FROM restriction WHERE id=1').fetchone()
                reason = record[0] if record else '历史暂停记录（未记录触发原因）'
                return None, 'GD 音乐台已拒绝访问：%s；请确认限制解除后手动恢复' % reason
            if cooldown > now:
                return None, COOLDOWN_MESSAGE
            if kind == 'search':
                retry_at = db.execute('SELECT until FROM search_cooldown WHERE id=1').fetchone()
                if retry_at and retry_at[0] > now:
                    self.search_server_error = True
                    return None, SEARCH_UNAVAILABLE_MESSAGE
            if kind == 'lyric':
                retry_at = db.execute('SELECT until FROM lyric_cooldown WHERE id=1').fetchone()
                if retry_at and retry_at[0] > now:
                    return None, 'GD 音乐台歌词服务要求稍后重试'
            request_times = [at for (at,) in db.execute('SELECT at FROM requests ORDER BY at')]
            wait = max((request_times[-limit] + window - now
                        for window, limit in ((10, 5), (60, 10))
                        if len(request_times) >= limit), default=0)
            if wait > 0:
                return None, 'GD 音乐台请求频率已达安全上限，请 %d 秒后重试' % math.ceil(wait)
            remaining = deadline - time.monotonic() if deadline is not None else 12
            if remaining < 0.1:
                raise TimeoutError
            db.execute('INSERT INTO requests VALUES (?)', (now,))
            db.commit()
            response = None
            stage = 'request'
            try:
                response = self.session.get(API_URL, params={'types': kind, 'source': 'netease', **params},
                                            timeout=(min(3, remaining / 3), min(8, remaining * 2 / 3)))
                stage = 'http_%s' % response.status_code
                if 500 <= response.status_code <= 599:
                    logging.getLogger(__name__).warning('GD 音乐台 %s 接口响应 HTTP %s', kind, response.status_code)
                    if kind == 'lyric' and response.status_code == 503 and response.headers.get('Retry-After'):
                        current_time = self.clock()
                        retry_at = current_time + retry_seconds(response.headers['Retry-After'], current_time)
                        db.execute('INSERT OR REPLACE INTO lyric_cooldown VALUES (1, ?)', (retry_at,))
                        return None, 'GD 音乐台歌词服务要求稍后重试'
                    if kind == 'search':
                        self.search_server_error = True
                        retry_after = response.headers.get('Retry-After')
                        if response.status_code == 503 and retry_after:
                            current_time = self.clock()
                            retry_at = current_time + retry_seconds(retry_after, current_time)
                            db.execute('INSERT OR REPLACE INTO search_cooldown VALUES (1, ?)', (retry_at,))
                        return None, SEARCH_UNAVAILABLE_MESSAGE
                    return None, 'GD 音乐台的服务器端出现问题，请稍后重试。'
                if response.status_code == 403:
                    db.execute('UPDATE state SET blocked=1 WHERE id=1')
                    self._record_restriction(db, 'GD 接口 %s 返回 HTTP 403' % kind)
                    return None, 'GD 音乐台拒绝访问，请确认限制解除后手动恢复'
                if response.status_code == 429:
                    self._record_429(db, 'api', kind, response.headers.get('Retry-After', ''))
                    return None, COOLDOWN_MESSAGE
                response.raise_for_status()
                body = response.text
                stage = 'decode'
                try:
                    payload = json.loads(body)
                except ValueError:
                    if any(word in body.lower() for word in ('captcha', '验证码', '人机验证')):
                        db.execute('UPDATE state SET blocked=1 WHERE id=1')
                        self._record_restriction(db, 'GD 接口 %s 要求验证' % kind)
                        return None, 'GD 音乐台要求验证，请确认限制解除后手动恢复'
                    raise
                message = ' '.join(str(payload.get(key, '') or '') for key in ('error', 'message', 'msg')) if isinstance(payload, dict) else ''
                if any(word in message.lower() for word in ('captcha', '验证码', '人机验证')):
                    db.execute('UPDATE state SET blocked=1 WHERE id=1')
                    self._record_restriction(db, 'GD 接口 %s 要求验证' % kind)
                    return None, 'GD 音乐台要求验证，请确认限制解除后手动恢复'
                if kind == 'search' and isinstance(payload, list):
                    self.search_server_error = False
                return payload, None
            except (requests.RequestException, ValueError) as exc:
                logging.getLogger(__name__).warning('GD 音乐台请求失败 stage=%s error=%s', stage, type(exc).__name__)
                return None, 'GD 音乐台暂时不可用，请稍后重试'
            finally:
                if response is not None:
                    response.close()
                logging.getLogger(__name__).info('GD 音乐台 type=%s stage=%s elapsed=%.3f', kind, stage, self.clock() - started)
