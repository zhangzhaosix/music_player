const assert = require('node:assert/strict');
const { test } = require('node:test');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const source = readFileSync(join(__dirname, '../code/frontend/static/app.js'), 'utf8');
const functions = source.slice(source.indexOf('async function hydrateCurrentSongDetails'), source.indexOf('async function prefetchNextSong'));
const merge = source.slice(source.indexOf('function mergeSongInfo'), source.indexOf('async function loadOnlineSongInfo'));

function fixture(fetchInfo, { holdRetries = false } = {}) {
    const song = { id: 'one', title: 'Song', url: 'qjjlb://qq?mid=one', lyrics: [], lyrics_status: 'loading' };
    const delays = [];
    const pendingTimers = new Set();
    const context = vm.createContext({
        AbortController, AbortSignal,
        delays, pendingTimers,
        setTimeout(callback, delay) {
            delays.push(delay);
            const timer = holdRetries ? Symbol() : setImmediate(callback);
            pendingTimers.add(timer);
            return timer;
        },
        clearTimeout(timer) { pendingTimers.delete(timer); if (!holdRetries) clearImmediate(timer); },
        state: { currentSong: song, queue: [], playHistory: [] },
        playbackState: { playToken: 1, detailController: null },
        fetchOnlineSongInfo: fetchInfo,
        getSongInfoReference: s => s.url,
        hasRealLyrics: s => Boolean(s?.lyrics?.some(line => line.text)),
        isBlockedSongText: () => false,
        syncImmersivePlayerUI() {}, savePlaybackState() {},
        audio: new Proxy({}, { get() { throw new Error('lyrics must not touch audio'); } }),
    });
    vm.runInContext(merge + functions, context);
    return context;
}

test('503s back off before displaying recovered lyrics without touching audio', async () => {
    let requests = 0;
    const c = fixture(async (url, song, options) => {
        assert.equal(options.lyricsOnly, true);
        return ++requests < 3 ? { lyrics_status: 'source_error' } : { lyrics_status: 'ok', lyrics: [{ time: 1, text: 'recovered' }] };
    });
    await c.hydrateCurrentSongDetails(c.state.currentSong, 1);
    assert.equal(requests, 3);
    assert.deepEqual(c.delays, [4000, 12000]);
    assert.equal(c.state.currentSong.lyrics_status, 'ok');
    assert.equal(c.state.currentSong.lyrics[0].text, 'recovered');
});

test('persistent failure exits loading and offers a retryable state', async () => {
    let requests = 0;
    const c = fixture(async () => { requests++; return null; });
    await c.hydrateCurrentSongDetails(c.state.currentSong, 1);
    assert.equal(requests, 3);
    assert.equal(c.state.currentSong.lyrics_status, 'source_error');
});

test('upstream access restrictions do not schedule automatic retries', async () => {
    let requests = 0;
    const c = fixture(async () => {
        requests++;
        return { lyrics_status: 'source_error', lyrics_retryable: false, lyrics_message: '请稍后重试歌词' };
    });
    await c.hydrateCurrentSongDetails(c.state.currentSong, 1);
    assert.equal(requests, 1);
    assert.deepEqual(c.delays, []);
    assert.equal(c.state.currentSong.lyrics_message, '请稍后重试歌词');
});

test('a song change cancels the scheduled retry immediately', async () => {
    let requests = 0;
    const c = fixture(async () => { requests++; return null; }, { holdRetries: true });
    const pending = c.hydrateCurrentSongDetails(c.state.currentSong, 1);
    await new Promise(setImmediate);
    assert.equal(c.pendingTimers.size, 1);
    c.playbackState.detailController.abort();
    await pending;
    assert.equal(c.pendingTimers.size, 0);
    assert.equal(requests, 1);
});

test('missing lyrics are not repeatedly requested', async () => {
    let requests = 0;
    const c = fixture(async () => { requests++; return { lyrics: [], lyrics_status: 'not_found' }; });
    await c.hydrateCurrentSongDetails(c.state.currentSong, 1);
    assert.equal(requests, 1);
    assert.equal(c.state.currentSong.lyrics_status, 'not_found');
});

test('switching songs discards an earlier lyric response and its retry', async () => {
    let resolve;
    let requests = 0;
    const c = fixture(() => { requests++; return new Promise(r => { resolve = r; }); });
    const pending = c.hydrateCurrentSongDetails(c.state.currentSong, 1);
    c.state.currentSong = { id: 'two', lyrics_status: 'loading', lyrics: [] };
    c.playbackState.playToken = 2;
    resolve(null);
    await pending;
    assert.equal(requests, 1);
    assert.equal(c.state.currentSong.id, 'two');
    assert.equal(c.state.currentSong.lyrics_status, 'loading');
});

test('already available lyrics do not depend on another upstream response', async () => {
    const c = fixture(() => { throw new Error('unexpected request'); });
    c.state.currentSong.lyrics = [{ time: 1, text: 'cached' }];
    await c.hydrateCurrentSongDetails(c.state.currentSong, 1);
    assert.equal(c.state.currentSong.lyrics[0].text, 'cached');
});

test('manual retry recovers the current song and ignores repeated clicks while pending', async () => {
    let resolve;
    let requests = 0;
    const c = fixture(() => { requests++; return new Promise(r => { resolve = r; }); });
    c.state.currentSong.lyrics_status = 'source_error';
    c.retryCurrentLyrics();
    c.retryCurrentLyrics();
    assert.equal(requests, 1);
    assert.equal(c.state.currentSong.lyrics_status, 'loading');
    resolve({ lyrics_status: 'ok', lyrics: [{ time: 2, text: 'recovered manually' }] });
    await new Promise(setImmediate);
    assert.equal(c.state.currentSong.id, 'one');
    assert.equal(c.state.currentSong.lyrics_status, 'ok');
});

test('a new track clears old progress immediately and requests lyrics once playback starts', async () => {
    const c = fixture(async () => null);
    let finishAudio;
    let lyricsStarted = false;
    Object.assign(c, {
        clearTimeout, window: { setTimeout() { return 0; } },
        getPlayableInfoKey: song => song.id,
        resolvePlayableSong: id => ({ id, url: 'qjjlb://qq?mid=new' }),
        syncQueueForSong() {},
        audio: { pause() {}, removeAttribute() {}, load() {} },
        progressBar: { value: 75 }, currentTime: { textContent: '03:00' }, totalTime: { textContent: '04:00' },
        updateRangeFill() {}, clearSeekFeedback() {}, playBtn: {}, ICON: { play: '' },
        loadOnlineSongInfo: async song => ({ song, audioUrl: '/test.mp3' }),
        hydrateCurrentSongDetails() { lyricsStarted = true; },
        startPlaybackWithLeveling: () => new Promise(r => { finishAudio = r; }),
        prefetchNextSong() {},
    });
    vm.runInContext(source.slice(source.indexOf('function cancelAutomaticPlayback('), source.indexOf('function findSongInState')), c);
    const pending = c.playSong('new');
    assert.equal(c.progressBar.value, 0);
    assert.equal(c.currentTime.textContent, '00:00');
    await new Promise(setImmediate);
    assert.equal(lyricsStarted, false);
    assert.equal(c.state.isLoading, true);
    finishAudio(true);
    await pending;
    assert.equal(c.state.isLoading, false);
    assert.equal(lyricsStarted, true);
});
