const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../code/frontend/static/app.js'), 'utf8');

function load(context, start, end) {
    const from = source.indexOf(start), to = source.indexOf(end, from);
    assert.ok(from >= 0 && to > from);
    vm.runInContext(source.slice(from, to), context);
}

function playerFixture() {
    const songs = ['a', 'b', 'c'].map(id => ({ id, title: id, url: `/${id}.mp3` }));
    const c = vm.createContext({
        AbortController, AbortSignal, clearTimeout,
        window: { setTimeout() { return 0; } },
        PLAYABLE_INFO_TTL_MS: 300000,
        state: { queue: songs, queueIndex: 0, currentSong: songs[0], isPlaying: true, isLoading: false, playbackError: '', playMode: 'shuffle', playHistory: [] },
        playbackState: { playToken: 0, prefetchToken: 0, playableInfoCache: new Map() },
        audio: { paused: false, ended: true, currentTime: 37, pause() { this.paused = true; }, getAttribute() {}, removeAttribute() {}, load() {} },
        progressBar: {}, currentTime: {}, totalTime: {}, playBtn: {}, playerTitle: {}, playerArtist: {},
        ICON: { play: 'play' }, equalizer: { classList: { add() {} } },
        Math: Object.assign(Object.create(Math), { random: () => 0 }),
        resolvePlayableSong: id => songs.find(song => song.id === id),
        syncQueueForSong() {}, clearSeekFeedback() {}, updateRangeFill() {},
        syncImmersivePlayerUI() {}, updatePlayButtons() {}, toast() {},
        hasRealLyrics: () => true, mergeSongInfo: (song, info) => ({ ...song, ...info }), formatTime: String,
        loadOnlineSongInfo: async song => ({ song, audioUrl: song.url }),
        hydrateCurrentSongDetails() {}, prefetchNextSong() {}, getPlayableInfoKey: song => song.id,
        getSongInfoReference: song => song.url, fetchOnlineSongInfo: async () => null,
        savePlaybackState() {}, hideUnavailableSong() {},
    });
    c.startPlaybackWithLeveling = async options => { c.started = options; c.audio.paused = false; c.state.isPlaying = true; return true; };
    load(c, 'function cancelAutomaticPlayback(', 'function findSongInState');
    load(c, 'function stepQueue(', "prevBtn.addEventListener('click'");
    load(c, 'function setPlaybackError(', "$('retryPlaybackBtn').addEventListener");
    return c;
}
const flush = () => new Promise(setImmediate);

test('the player download button reflects a file saved after the current track was loaded', () => {
    const song = { id: 'track', downloaded: false };
    const cachedSong = { ...song };
    const button = { setAttribute(name, value) { this[name] = value; } };
    const c = vm.createContext({
        state: { currentSong: song },
        downloadCurrentBtn: button,
        downloadsInProgress: new Set(),
        findSongInState: id => id === cachedSong.id ? cachedSong : null,
    });
    load(c, 'function syncDownloadCurrentButton(', 'function updateBatchSelectionUI(');

    c.syncDownloadCurrentButton();
    assert.equal(button.disabled, false);
    c.downloadsInProgress.add(song.id);
    c.syncDownloadCurrentButton();
    assert.equal(button.disabled, true);
    assert.equal(button['aria-label'], '正在下载');
    c.downloadsInProgress.clear();
    cachedSong.downloaded = true;
    c.syncDownloadCurrentButton();
    assert.equal(button.disabled, true);
    assert.equal(button.title, '已保存到本地');

    c.state.currentSong = { id: 'stream-only', download_allowed: false };
    c.syncDownloadCurrentButton();
    assert.equal(button.disabled, true);
    assert.equal(button.hidden, true);
    assert.equal(button.title, '此来源仅供在线播放');

    c.state.currentSong = { id: 'another-track' };
    c.syncDownloadCurrentButton();
    assert.equal(button.disabled, false);
});

function automaticFixture() {
    const c = playerFixture();
    c.state.playMode = 'sequence';
    const timers = new Map();
    let timerId = 0;
    c.window.setTimeout = (fn, ms) => { timers.set(++timerId, { fn, ms }); return timerId; };
    c.clearTimeout = id => timers.delete(id);
    c.attempts = [];
    c.loadOnlineSongInfo = async (song, options) => {
        c.attempts.push({ id: song.id, refresh: options.refresh });
        return song.id === 'b' ? null : { song, audioUrl: song.url };
    };
    c.runRetry = async () => {
        const pending = [...timers].filter(([, timer]) => timer.ms === 600 || timer.ms === 2000);
        assert.equal(pending.length, 1, 'exactly one retry must be scheduled');
        timers.delete(pending[0][0]);
        pending[0][1].fn();
        await flush();
    };
    c.retryTimers = () => [...timers.values()].filter(timer => timer.ms === 600 || timer.ms === 2000);
    return c;
}

test('ended starts automatic recovery; two fresh retries precede skipping the song', async () => {
    const c = automaticFixture();
    c.audio.addEventListener = (name, handler) => { c.onEnded = handler; };
    load(c, "audio.addEventListener('ended'", '// 上一首/下一首');
    c.onEnded();
    await flush();
    assert.equal(c.state.playbackError, '');
    for (let i = 0; i < 2; i++) await c.runRetry();
    assert.deepEqual(c.attempts.map(item => item.id), ['b', 'b', 'b', 'c']);
    assert.deepEqual(c.attempts.slice(1, 3).map(item => item.refresh), [true, true]);
    assert.equal(c.state.currentSong.id, 'c');
    assert.equal(c.playbackState.autoAdvance.songId, 'c');
    assert.equal(c.retryTimers().length, 0);
});

test('a later interruption recovers silently at the current position', async () => {
    const c = automaticFixture();
    await c.playSong('b', { keepQueue: true, automatic: true });
    c.loadOnlineSongInfo = async song => ({ song, audioUrl: song.url });
    await c.runRetry();
    assert.equal(c.state.currentSong.id, 'b');
    assert.equal(c.retryTimers().length, 0);
    c.audio.currentTime = 51;
    c.recoverInterruptedPlayback();
    assert.equal(c.state.playbackError, '');
    assert.equal(c.retryTimers()[0].ms, 600);
    await c.runRetry();
    assert.equal(c.started.seekTime, 51);
    assert.equal(c.state.currentSong.id, 'b');
});

test('manual song selection and manual queue navigation retry failed starts twice, then skip', async () => {
    for (const action of [c => c.playSong('b'), c => c.stepQueue(1)]) {
        const c = automaticFixture();
        await action(c);
        await flush();
        assert.equal(c.retryTimers().length, 1);
        assert.equal(c.state.playbackError, '');
        for (let i = 0; i < 2; i++) await c.runRetry();
        assert.deepEqual(c.attempts.map(item => item.id), ['b', 'b', 'b', 'c']);
        assert.equal(c.state.currentSong.id, 'c');
        assert.equal(c.playbackState.autoAdvance.songId, 'c');
    }
});

test('clicking a song again while it is loading does not disable failure recovery', async () => {
    const c = automaticFixture();
    let finishLookup;
    c.loadOnlineSongInfo = () => new Promise(resolve => { finishLookup = resolve; });
    const pending = c.playSong('b', { keepQueue: true });
    const recovery = c.playbackState.autoAdvance;
    await c.playSong('b', { keepQueue: true });
    assert.equal(c.playbackState.autoAdvance, recovery);
    finishLookup(null);
    await pending;
    assert.equal(c.retryTimers().length, 1);
    assert.equal(c.state.playbackError, '');
});

test('manual switching cancels a retry and even an already queued callback cannot restart the old song', async () => {
    const c = automaticFixture();
    await c.playSong('b', { keepQueue: true, automatic: true });
    const staleCallback = c.retryTimers()[0].fn;
    await c.playSong('c');
    staleCallback();
    await flush();
    assert.equal(c.state.currentSong.id, 'c');
    assert.deepEqual(c.attempts.map(item => item.id), ['b', 'c']);
    assert.equal(c.retryTimers().length, 0);
});

test('the pause control cancels a pending automatic retry without restarting playback', async () => {
    const c = automaticFixture();
    c.savePlaybackState = () => {};
    load(c, 'function togglePlayPause(', 'function setPlaybackError(');
    await c.playSong('b', { keepQueue: true, automatic: true });
    c.togglePlayPause();
    assert.equal(c.playbackState.autoAdvance, null);
    assert.equal(c.retryTimers().length, 0);
    assert.equal(c.audio.paused, true);
    assert.equal(c.state.playbackError, '');
    c.togglePlayPause();
    await flush();
    assert.equal(c.attempts.length, 2);
    assert.equal(c.retryTimers().length, 1);
});

test('the play control cancels a pending connection and ignores its late response', async () => {
    const c = automaticFixture();
    c.hasRealLyrics = () => false;
    load(c, 'function togglePlayPause(', 'function setPlaybackError(');
    let finishLookup;
    c.loadOnlineSongInfo = () => new Promise(resolve => { finishLookup = resolve; });
    let starts = 0;
    c.startPlaybackWithLeveling = async () => { starts++; return true; };
    const pending = c.playSong('b', { keepQueue: true, seekTime: 21 });
    const controller = c.playbackState.playController;
    c.audio.currentTime = 0;
    c.togglePlayPause();
    assert.equal(controller.signal.aborted, true);
    assert.equal(c.state.isLoading, false);
    assert.equal(c.state.isPlaying, false);
    assert.equal(c.state.currentSong.id, 'b');
    assert.equal(c.state.resumeTime, 21);
    assert.equal(c.state.currentSong.lyrics_status, 'idle');
    assert.equal(c.playbackState.autoAdvance, null);
    finishLookup({ song: c.state.currentSong, audioUrl: '/late.mp3' });
    await pending;
    assert.equal(starts, 0);
    assert.equal(c.retryTimers().length, 0);
    assert.equal(c.state.playbackError, '');
});

test('consecutive failures stop after one pass through the queue, in sequence, shuffle and repeat modes', async () => {
    for (const mode of ['sequence', 'shuffle', 'repeat']) {
        const c = automaticFixture();
        c.state.playMode = mode;
        c.loadOnlineSongInfo = async song => { c.attempts.push(song.id); return null; };
        await c.playSong('b', { keepQueue: true, automatic: true });
        for (let i = 0; i < 6; i++) await c.runRetry();
        for (const id of ['a', 'b', 'c']) assert.equal(c.attempts.filter(item => item === id).length, 3);
        assert.equal(c.retryTimers().length, 0);
        assert.equal(c.playbackState.autoAdvance, null);
        assert.match(c.state.playbackError, /队列中的歌曲/);
    }
});

test('a song removed as unavailable can still retry, then skip to its original successor', async () => {
    const c = automaticFixture();
    c.state.queueIndex = 1;
    c.loadOnlineSongInfo = async song => {
        c.attempts.push(song.id);
        if (song.id !== 'b') return { song, audioUrl: song.url };
        c.state.queue = c.state.queue.filter(item => item.id !== 'b');
        c.state.queueIndex = -1;
        return null;
    };
    c.resolvePlayableSong = id => c.state.queue.find(song => song.id === id);
    await c.playSong('b', { keepQueue: true, automatic: true });
    for (let i = 0; i < 2; i++) await c.runRetry();
    assert.deepEqual(c.attempts, ['b', 'b', 'b', 'c']);
});

test('a preview retries a different source within the original startup deadline', async () => {
    const c = playerFixture();
    const deadlines = [];
    c.getAudioUrl = url => url;
    c.startPlaybackWithLeveling = async options => {
        deadlines.push(options.deadline);
        c.playbackState.incompleteSource = deadlines.length === 1;
        return deadlines.length > 1;
    };
    c.fetchOnlineSongInfo = async (ref, song, options) => {
        assert.equal(options.fallbackOnly, true);
        assert.equal(song.id, 'b');
        return { mp3_url: '/full.mp3', song_ref: 'qjjlb://qq?mid=full' };
    };
    await c.playSong('b', { keepQueue: true });
    assert.equal(deadlines.length, 2);
    assert.ok(deadlines.every(deadline => deadline <= c.playbackState.startupDeadline));
    assert.equal(c.state.playbackError, '');
    assert.equal(c.state.currentSong.id, 'b');
    assert.equal(c.playbackState.playableInfoCache.get('b').info.mp3_url, '/full.mp3');
});

test('startup timeout cancels lookup and a late result cannot start audio', async () => {
    const c = playerFixture();
    let expire, resolve;
    c.window.setTimeout = (fn, ms) => {
        if (ms === 10000) expire = fn;
        else assert.equal(ms, 600);
        return ms;
    };
    c.loadOnlineSongInfo = () => new Promise(done => { resolve = done; });
    const pending = c.playSong('b', { keepQueue: true });
    expire();
    assert.equal(c.playbackState.playController.signal.aborted, true);
    resolve({ song: c.state.currentSong, audioUrl: '/late.mp3' });
    await pending;
    assert.equal(c.state.playbackError, '');
    assert.equal(c.started, undefined);
});

test('remaining buffer timeout does not reset time already spent resolving', async () => {
    const c = playerFixture();
    c.Date = { now: () => 7000 };
    let expire, duration;
    c.window.setTimeout = (fn, ms) => { expire = fn; duration = ms; return 0; };
    c.resumeAudioContext = () => new Promise(() => {});
    load(c, 'async function startAudioPlayback(', 'async function analyzeTrackGain');
    const pending = c.startAudioPlayback({ song: c.state.currentSong, shouldPlay: true, playToken: 0, deadline: 10000 });
    assert.equal(duration, 3000);
    expire();
    assert.equal(await pending, false);
});

test('random next excludes the current song and previous returns the actual history', async () => {
    const c = playerFixture();
    c.stepQueue(1);
    await flush();
    assert.equal(c.state.currentSong.id, 'b');
    assert.equal(c.audio.paused, false);
    assert.deepEqual(Array.from(c.state.playHistory), ['a']);
    c.stepQueue(-1);
    await flush();
    assert.equal(c.state.currentSong.id, 'a');
    assert.equal(c.state.playHistory.length, 0);
});

test('next in a one-song queue restarts instead of toggling pause', async () => {
    const c = playerFixture();
    c.state.queue = [c.state.currentSong];
    c.stepQueue(1);
    await flush();
    assert.equal(c.audio.paused, false);
    assert.equal(c.started.seekTime, 0);
});

test('switching songs aborts an older playback request and discards its response', async () => {
    const c = playerFixture();
    const pending = [];
    c.loadOnlineSongInfo = (song, options) => new Promise(resolve => pending.push({ song, options, resolve }));
    const first = c.playSong('b', { keepQueue: true });
    const second = c.playSong('c', { keepQueue: true });
    assert.equal(pending[0].options.signal.aborted, true);
    pending[1].resolve({ song: pending[1].song, audioUrl: '/c.mp3' });
    await second;
    pending[0].resolve({ song: pending[0].song, audioUrl: '/b.mp3' });
    await first;
    assert.equal(c.state.currentSong.id, 'c');
    assert.equal(c.started.audioUrl, '/c.mp3');
});

test('switching immediately invalidates pending prefetch and releases the old media request', async () => {
    const c = playerFixture();
    const events = [];
    c.playbackState.nextAudioPreloader = { removeAttribute: name => events.push(name), load: () => events.push('load') };
    c.loadOnlineSongInfo = () => new Promise(() => {});
    void c.playSong('b', { keepQueue: true });
    assert.equal(c.playbackState.prefetchToken, 1);
    assert.equal(c.playbackState.nextAudioPreloader, null);
    assert.deepEqual(events, ['src', 'load']);
});

test('matching warm media is kept until the selected song starts', async () => {
    const c = playerFixture();
    const events = [];
    c.playbackState.nextAudioPreloader = {
        songKey: 'b', removeAttribute: name => events.push(name), load: () => events.push('load'),
    };
    let resolve;
    c.loadOnlineSongInfo = () => new Promise(done => { resolve = done; });
    const playing = c.playSong('b', { keepQueue: true });
    assert.deepEqual(events, []);
    resolve({ song: { id: 'b' }, audioUrl: '/b.mp3' });
    await playing;
    assert.deepEqual(events, ['src', 'load']);
    assert.equal(c.started.audioUrl, '/b.mp3');
});

test('failure stops misleading playing state and retry retains the listening position', async () => {
    const c = playerFixture();
    c.setPlaybackError('disconnected');
    assert.equal(c.audio.paused, true);
    assert.equal(c.state.isPlaying, false);
    assert.equal(c.state.playbackError, 'disconnected');
    c.retryCurrentPlayback();
    await flush();
    assert.equal(c.started.seekTime, 37);
    assert.equal(c.state.playbackError, '');
    assert.equal(c.state.currentSong.id, 'a');
});

test('retry clears both the original provider cache and the fallback provider cache', async () => {
    const c = playerFixture();
    c.state.currentSong = { id: 'a', song_ref: 'qjjlb://qq?mid=fallback' };
    c.state.queue[0].song_ref = 'qjjlb://kuwo?id=original';
    c.getPlayableInfoKey = song => song?.song_ref || song?.id;
    c.playbackState.playableInfoCache.set(c.state.currentSong.song_ref, {});
    c.playbackState.playableInfoCache.set(c.state.queue[0].song_ref, {});
    c.retryCurrentPlayback();
    assert.equal(c.playbackState.playableInfoCache.size, 0);
    await flush();
});

test('restoring a previously playing tab keeps its progress but does not autoplay', async () => {
    const c = playerFixture();
    const saved = { currentSong: c.state.currentSong, currentTime: 28, wasPlaying: true, playMode: 'shuffle', queue: c.state.queue, queueIndex: 0 };
    c.state.currentSong = null;
    c.localStorage = { getItem: () => JSON.stringify(saved) };
    c.playerTitle = {}; c.playerArtist = {}; c.isBlockedSongText = () => false;
    load(c, 'async function restorePlaybackState(', '// ─── 初始化');
    await c.restorePlaybackState();
    assert.equal(c.started, undefined);
    assert.equal(c.state.resumeTime, 28);
});

test('restoring retains the saved song and progress without attempting an online lookup', async () => {
    const c = playerFixture();
    const saved = { currentSong: c.state.currentSong, currentTime: 28 };
    c.state.currentSong = null;
    c.localStorage = { getItem: () => JSON.stringify(saved) };
    c.playerTitle = {}; c.playerArtist = {}; c.isBlockedSongText = () => false;
    c.loadOnlineSongInfo = async () => { assert.fail('restore should not resolve an address'); };
    load(c, 'async function restorePlaybackState(', '// ─── 初始化');
    await c.restorePlaybackState();
    assert.equal(c.state.currentSong.id, 'a');
    assert.equal(c.state.resumeTime, 28);
    assert.equal(c.state.playbackError, '');
    c.audio.currentTime = 0;
    c.localStorage.setItem = (_key, value) => { c.savedAgain = JSON.parse(value); };
    load(c, 'function savePlaybackState(', '// 页面关闭/刷新前保存');
    c.savePlaybackState();
    assert.equal(c.savedAgain.currentTime, 28);
});

test('loading the library cannot restore an old song over a song already chosen', async () => {
    const c = playerFixture();
    c.localStorage = { getItem: () => JSON.stringify({ currentSong: c.state.queue[1], currentTime: 28 }) };
    load(c, 'async function restorePlaybackState(', '// ─── 初始化');
    await c.restorePlaybackState();
    assert.equal(c.state.currentSong.id, 'a');
    assert.equal(c.audio.currentTime, 37);
    assert.equal(c.started, undefined);
});

test('a stalled initial audio play times out and pauses the pending media request', async () => {
    const c = playerFixture();
    c.state.currentSong = c.state.queue[0];
    c.window = { setTimeout: fn => setTimeout(fn, 1) };
    c.audio.play = () => new Promise(() => {});
    c.resumeAudioContext = async () => {};
    load(c, 'async function startAudioPlayback(', 'async function analyzeTrackGain');
    const started = await c.startAudioPlayback({ song: c.state.currentSong, shouldPlay: true, seekTime: 0, playToken: 0 });
    assert.equal(started, false);
    assert.equal(c.audio.paused, true);
});

test('a blocked AudioContext resume also has a playback startup timeout', async () => {
    const c = playerFixture();
    c.window = { setTimeout: fn => setTimeout(fn, 1) };
    let resume, latePlayCalls = 0;
    c.resumeAudioContext = () => new Promise(resolve => { resume = resolve; });
    c.audio.play = async () => { latePlayCalls++; };
    load(c, 'async function startAudioPlayback(', 'async function analyzeTrackGain');
    const started = await c.startAudioPlayback({ song: c.state.currentSong, shouldPlay: true, seekTime: 0, playToken: 0 });
    assert.equal(started, false);
    assert.equal(c.audio.paused, true);
    resume();
    await flush();
    assert.equal(latePlayCalls, 0);
});

test('exact song titles rank above covers and artist-only matches', () => {
    const c = vm.createContext({});
    load(c, 'function normalizeSearchText(', 'function filterSongs(');
    load(c, 'function rankSearchResults(', "\ndocument.querySelectorAll('.tab').forEach");
    const result = c.rankSearchResults([
        { title: '晴天 (钢琴版)', artist: 'Pianist' },
        { title: '其他歌曲', artist: '晴天' },
        { title: '晴天', artist: 'Jay' },
    ], '晴天');
    assert.equal(result[0].artist, 'Jay');
    assert.equal(result[1].artist, 'Pianist');
    const combined = c.rankSearchResults([
        { title: '晴天 (原唱 周杰伦)', artist: 'Cover' },
        { title: '晴天', artist: 'Jay' },
        { title: '晴天', artist: '周杰伦' },
    ], '晴天 周杰伦');
    assert.equal(combined[0].artist, '周杰伦');
    assert.equal(combined[1].artist, 'Jay');
});

test('exact title and artist rank ahead of a title containing the whole query', () => {
    const c = vm.createContext({});
    load(c, 'function normalizeSearchText(', 'function filterSongs(');
    load(c, 'function rankSearchResults(', "\ndocument.querySelectorAll('.tab').forEach");
    const songs = [
        { id: 'misleading', title: '小宇—蓝心羽', artist: '真的困了' },
        { id: 'exact', title: '小宇', artist: '蓝心羽' },
        { id: 'live', title: '小宇 (Live)', artist: '蓝心羽' },
        { id: 'other', title: '其他', artist: '蓝心羽' },
    ];
    const ids = query => Array.from(c.rankSearchResults(songs, query), song => song.id);
    assert.deepEqual(ids('小宇 蓝心羽'), ['exact', 'misleading', 'other', 'live']);
    assert.equal(ids('蓝心羽 小宇')[0], 'exact');
    assert.deepEqual(ids('小宇'), ['exact', 'misleading', 'live', 'other']);
    assert.equal(ids('小宇 live 蓝心羽')[0], 'live');
    const multiword = c.rankSearchResults([
        { title: 'Some Song Artist Name', artist: 'Someone Else' },
        { title: 'Some Song', artist: 'Artist Name' },
    ], 'Some Song Artist Name');
    assert.equal(multiword[0].artist, 'Artist Name');
    const artistWithVersionText = c.rankSearchResults([
        { title: 'Blue Sky Oliver', artist: 'Someone Else' },
        { title: 'Blue Sky', artist: 'Oliver' },
    ], 'Blue Sky Oliver');
    assert.equal(artistWithVersionText[0].artist, 'Oliver');
});

test('local filtering matches combined title and artist without fetching online', () => {
    const nodes = { listFilterBar: { hidden: false }, listFilterCount: {} };
    const c = vm.createContext({ state: { currentTab: 'favorites', listFilters: { favorites: '小宇 张震岳' } }, $: id => nodes[id] });
    load(c, 'function getListFilterKey(', "listFilterInput.addEventListener");
    const result = c.filterSongs([{ title: '小宇', artist: '张震岳' }, { title: '小宇', artist: '蓝心羽' }]);
    assert.equal(result.length, 1);
    assert.equal(result[0].artist, '张震岳');
    c.syncListFilterCount('favorites', 2, result.length);
    c.syncListFilterCount('downloads', 20, 10);
    assert.equal(nodes.listFilterCount.textContent, '1 / 2 首');
});

test('playlist picker excludes existing object-format songs', async () => {
    let overlay;
    const c = vm.createContext({
        state: { currentTab: 'playlist-detail', currentPlaylistDetailId: 'pl', favorites: [{ id: 'one', title: 'One' }, { id: 'two', title: 'Two' }], playlists: [{ id: 'pl', name: 'Playlist', songs: [{ id: 'one' }] }] },
        document: { activeElement: { isConnected: true }, createElement: () => ({ addEventListener() {}, querySelector: () => ({ addEventListener() {} }) }), body: { appendChild: node => { overlay = node; } } },
        escapeHtml: text => text || '', focusDialog() {}, toast() {},
    });
    load(c, 'async function showAddSongToPlaylist(', '// ─── 刷新当前标签页');
    load(c, 'function getAvailableFavorites(', 'function updatePlaylistFromResponse(');
    await c.showAddSongToPlaylist('pl');
    assert.equal(overlay.innerHTML.includes('value="one"'), false);
    assert.equal(overlay.innerHTML.includes('value="two"'), true);
});

test('HTTP and application errors cannot masquerade as a successful operation', async () => {
    const c = vm.createContext({ AbortSignal, fetch: async () => ({ ok: false, json: async () => ({ error: 'save failed' }) }) });
    load(c, 'async function fetchJSON(', 'function closeDeleteConfirm(');
    await assert.rejects(c.fetchJSON('/test'), /save failed/);
    c.fetch = async () => ({ ok: true, json: async () => ({ success: false }) });
    await assert.rejects(c.fetchJSON('/test'), /请求失败/);
});

test('untimed lyrics do not simulate synchronized highlighting', () => {
    const c = vm.createContext({ lyricsList: {}, state: { lyricLines: [{}], timedLyrics: [], currentLyricIndex: -1 }, audio: { currentTime: 30, duration: 60 } });
    load(c, 'function syncLyricHighlight(', 'function syncImmersivePlayerUI(');
    c.syncLyricHighlight();
    assert.equal(c.state.currentLyricIndex, -1);
});

test('a decoded album cover replaces the previous one only for the latest song', async () => {
    const displayed = [];
    const decodes = new Map();
    function cover(src, dataset = {}) {
        return {
            src, dataset,
            getAttribute() { return this.src; },
            cloneNode() { return cover(this.src, { ...this.dataset }); },
            replaceWith(next) { displayed.push(next.src); },
            decode() { return new Promise(resolve => decodes.set(this.src, resolve)); },
        };
    }
    const c = vm.createContext({
        initialCoverUrl: '/default.png', playerCover: cover('/default.png'),
        pendingCover: null, fadeContent() {},
    });
    load(c, 'async function syncPlayerCover(', '// ─── 工具栏');
    const first = c.syncPlayerCover('/first.png');
    const next = c.syncPlayerCover('/next.png');
    assert.equal(c.playerCover.src, '/default.png');
    decodes.get('/next.png')();
    await next;
    decodes.get('/first.png')();
    await first;
    assert.equal(c.playerCover.src, '/next.png');
    assert.deepEqual(displayed, ['/next.png']);
});


test('normal and instrumental recordings keep separate identities while normal types share one', () => {
    const c = vm.createContext({ URL });
    load(c, 'function qjjlbSongIdentityKeyFromUrl', 'function getSongIdentityKey');
    assert.equal(c.qjjlbSongIdentityKeyFromUrl('qjjlb://qq?mid=one&song_type=1'), 'qjjlb:qq:one');
    assert.equal(c.qjjlbSongIdentityKeyFromUrl('qjjlb://qq?mid=one&song_type=113'), 'qjjlb:qq:one:113');
});


test('a failed cached audio address refreshes the same recording before giving up', async () => {
    const c = playerFixture();
    const deadlines = [];
    c.getAudioUrl = url => url;
    c.startPlaybackWithLeveling = async options => {
        deadlines.push(options.deadline);
        return deadlines.length > 1;
    };
    c.fetchOnlineSongInfo = async (ref, song, options) => {
        assert.equal(options.refresh, true);
        assert.equal(options.fallbackOnly, false);
        assert.equal(ref, '/b.mp3');
        return { mp3_url: '/renewed.mp3' };
    };
    await c.playSong('b', { keepQueue: true });
    assert.equal(deadlines.length, 2);
    assert.ok(deadlines.every(deadline => deadline <= c.playbackState.startupDeadline));
    assert.equal(c.state.playbackError, '');
    assert.equal(c.playbackState.playableInfoCache.get('b').info.mp3_url, '/renewed.mp3');
});
