const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require('node:path').join(__dirname, '../code/frontend/static/app.js'), 'utf8');
function load(c, start, end) {
    const from = source.indexOf(start), to = source.indexOf(end, from);
    assert.ok(from >= 0 && to > from);
    vm.runInContext(source.slice(from, to), c);
}

test('stream decoder handles split UTF-8 characters and a final line without newline', async () => {
    const c = vm.createContext({ TextDecoder });
    load(c, 'async function readSearchStream(', 'async function doSearch(');
    const bytes = new TextEncoder().encode('{"results":[{"title":"晴天"}],"done":false}\n{"results":[],"done":true}');
    const stream = new ReadableStream({ start(controller) {
        for (let offset = 0; offset < bytes.length; offset += 2) controller.enqueue(bytes.slice(offset, offset + 2));
        controller.close();
    } });
    const snapshots = [];
    await c.readSearchStream(new Response(stream, { headers: { 'content-type': 'application/x-ndjson' } }), value => snapshots.push(value));
    assert.equal(snapshots[0].results[0].title, '晴天');
    assert.equal(snapshots[1].done, true);
});

test('cancelled search response cannot replace newer results or switch the right-hand tab', async () => {
    const pending = [];
    const c = vm.createContext({
        AbortController, AbortSignal, TextDecoder, URLSearchParams, SEARCH_SOURCE_LIMIT: 20,
        state: { currentTab: 'favorites', searchResults: [], lastSearchKeyword: '', pendingKeyword: '' },
        searchInput: { value: 'a' }, toast() {}, syncCachedSongFlags() {},
        renderSearchResults() {}, setSearchLoading(value) { c.state.isSearching = value; },
        syncSearchPreview() {}, rankSearchResults: songs => songs,
        fetch: () => new Promise(resolve => pending.push(resolve)),
    });
    load(c, 'async function readSearchStream(', 'function syncSearchPreview(');
    const a = c.doSearch();
    const oldController = c.state.searchController;
    c.searchInput.value = 'b';
    const b = c.doSearch();
    assert.equal(oldController.signal.aborted, true);
    pending[1]({ ok: true, body: null, json: async () => ({ results: [{ id: 'new' }] }) });
    await b;
    pending[0]({ ok: true, body: null, json: async () => ({ results: [{ id: 'old' }] }) });
    await a;
    assert.equal(c.state.searchResults[0].id, 'new');
    assert.equal(c.state.currentTab, 'favorites');
});

test('timeout keeps already received playable results and offers a retryable state', async () => {
    const c = vm.createContext({
        AbortController, AbortSignal, URLSearchParams, SEARCH_SOURCE_LIMIT: 20,
        state: { currentTab: 'queue', searchResults: [], lastSearchKeyword: '' }, searchInput: { value: 'song' },
        toast() {}, syncCachedSongFlags() {}, syncSearchPreview() {},
        setSearchLoading(value) { c.state.isSearching = value; }, rankSearchResults: songs => songs,
        fetch: async () => ({ ok: true }),
    });
    load(c, 'async function doSearch(', 'function syncSearchPreview(');
    c.readSearchStream = async (response, snapshot) => {
        snapshot({ results: [{ id: 'good' }], done: false });
        const error = new Error('timeout'); error.name = 'TimeoutError'; throw error;
    };
    await c.doSearch();
    assert.equal(c.state.searchResults[0].id, 'good');
    assert.match(c.state.searchError, /超时/);
    assert.equal(c.state.isSearching, false);
});

test('shows the upstream reason and keeps results for a failed retry of the same search', async () => {
    const results = { setAttribute() {} };
    const nodes = { searchMiniResults: results, searchStatus: {}, searchResultCount: {},
        retrySearchBtn: {}, loadMoreSearchBtn: { setAttribute() {} } };
    const message = 'GD 音乐台搜索服务暂时不可用，请稍后重试。';
    let snapshot = { results: [], source_errors: { netease: message }, done: true };
    const c = vm.createContext({
        AbortController, AbortSignal, URLSearchParams, SEARCH_SOURCE_LIMIT: 20,
        state: { pendingKeyword: '知我', searchResults: [{ id: 'old' }] },
        searchInput: { value: '知我' },
        $: key => nodes[key], document: {}, ICON: {}, escapeHtml: value => value,
        syncCachedSongFlags() {}, rankSearchResults: songs => songs,
        setSearchLoading(value) { c.state.isSearching = value; c.syncSearchPreview(); },
        normalizeSearchText: value => value, buildSongItem: song => song.id,
        replaceSongRows(node, markup) { node.innerHTML = markup; },
        fetch: async () => new Response(JSON.stringify(snapshot)),
    });
    load(c, 'async function readSearchStream(', '// ─── 全部歌曲');
    await c.doSearch();
    assert.equal(c.state.searchResults[0].id, 'old');
    assert.equal(nodes.searchStatus.textContent, message);
    c.searchInput.value = '另一首';
    await c.doSearch();
    assert.equal(c.state.searchResults.length, 0);
    assert.ok(results.innerHTML.includes(message));
    assert.equal(nodes.retrySearchBtn.hidden, false);
    snapshot = { results: [{ id: 'new' }], done: true };
    await c.doSearch();
    assert.equal(c.state.searchResults[0].id, 'new');
    assert.equal(nodes.retrySearchBtn.hidden, true);
});

test('left search click captures its own queue while the right-hand library stays unchanged', () => {
    const c = vm.createContext({
        state: { currentTab: 'favorites', searchResults: [{ id: 'a' }, { id: 'b' }], queue: [], playHistory: [], favorites: [{ id: 'f' }] },
        filterSongs: songs => songs, renderQueue() {},
    });
    load(c, 'function syncQueueForSong(', 'function getAudioUrl(');
    assert.equal(c.syncQueueForSong('b', { fromSearch: true }), true);
    c.state.searchResults.push({ id: 'later' });
    assert.equal(c.state.queue.length, 2);
    assert.equal(c.state.queueIndex, 1);
    assert.equal(c.state.currentTab, 'favorites');
});

test('a real short song and missing duration are not inferred to be previews', () => {
    const c = vm.createContext({});
    load(c, 'function isIncompleteAudio(', "audio.addEventListener('loadedmetadata'");
    assert.equal(c.isIncompleteAudio({ expected_duration: 30 }, 30), false);
    assert.equal(c.isIncompleteAudio({}, 30), false);
    assert.equal(c.isIncompleteAudio({ expected_duration: 200 }, 30), true);
    assert.equal(c.isIncompleteAudio({ is_preview: true }, NaN), true);
});


test('a later search snapshot cannot reintroduce a recording already confirmed unplayable', async () => {
    const c = vm.createContext({
        AbortController, AbortSignal, TextDecoder, URLSearchParams, SEARCH_SOURCE_LIMIT: 20,
        state: { unavailableSources: new Map([['failed', Date.now() + 10000]]), searchResults: [], listFilters: {} },
        searchInput: { value: 'song' }, toast() {}, syncCachedSongFlags() {}, renderSearchResults() {},
        setSearchLoading() {}, syncSearchPreview() {}, rankSearchResults: songs => songs,
        getSongIdentityKey: song => song.song_ref,
        fetch: async () => new Response(JSON.stringify({ results: [
            { id: 'bad', song_ref: 'failed' }, { id: 'good', song_ref: 'available' },
        ], done: true }), { headers: { 'content-type': 'application/json' } }),
    });
    load(c, 'async function readSearchStream(', 'function syncSearchPreview(');
    await c.doSearch();
    assert.equal(c.state.searchResults.length, 1);
    assert.equal(c.state.searchResults[0].id, 'good');
});

test('search labels preserve result order across mixed matches and later pages', async () => {
    const results = { innerHTML: '', setAttribute() {} };
    const more = { setAttribute() {} };
    const nodes = { searchMiniResults: results, searchStatus: {}, searchResultCount: {}, retrySearchBtn: {}, loadMoreSearchBtn: more };
    const requests = [];
    let rowReplacements = 0;
    const c = vm.createContext({
        AbortSignal, URLSearchParams, SEARCH_SOURCE_LIMIT: 20,
        state: { lastSearchKeyword: '晴天 周杰伦', searchResults: [
            { id: 'title', title: '晴天', artist: '周杰伦' },
            { id: 'partial', title: '晴天', artist: '其他歌手' },
            { id: 'album', title: '其他', artist: '周杰伦', album: '晴天' },
        ] },
        $: id => nodes[id], document: { activeElement: null },
        searchInput: {}, replaceSongRows(container, html) { container.innerHTML = html; rowReplacements++; },
        buildSongItem: song => `<song>${song.id}</song>`, escapeHtml: String,
        searchHasMore: true, searchMoreLoading: false, searchPage: 1, toast() {},
        rankSearchResults: songs => songs, syncCachedSongFlags() {},
        ICON: { musicNote: '<svg></svg>' },
        fetch: async url => {
            requests.push(url);
            return { ok: true, json: async () => ({ results: [{ id: 'later', title: '遇见', artist: '孙燕姿' }], has_more: false }) };
        },
    });
    load(c, 'function normalizeSearchText(', 'function hideUnavailableSong(');
    load(c, 'async function loadMoreSearch(', 'async function resumeGD(');
    load(c, 'function syncSearchPreview(', '// ─── 全部歌曲');
    c.syncSearchPreview();
    assert.match(results.innerHTML, /直接匹配<\/h3><song>title<\/song>.*其他相关结果<\/h3><song>partial<\/song>.*直接匹配<\/h3><song>album<\/song>/);
    c.state.isSearching = true;
    c.syncSearchPreview();
    c.state.isSearching = false;
    c.syncSearchPreview();
    assert.equal(rowReplacements, 1);

    await c.loadMoreSearch();
    assert.equal(new URLSearchParams(requests[0].split('?')[1]).get('page'), '2');
    assert.match(results.innerHTML, /<song>album<\/song>.*其他相关结果<\/h3><song>later<\/song>/);
    assert.deepEqual(Array.from(c.state.searchResults, song => song.id), ['title', 'partial', 'album', 'later']);
    assert.equal(more.hidden, true);

    c.state.lastSearchKeyword = '周杰伦';
    c.syncSearchPreview();
    assert.match(results.innerHTML, /直接匹配<\/h3><song>title<\/song>/);
    c.state.lastSearchKeyword = '无匹配';
    c.syncSearchPreview();
    assert.match(results.innerHTML, /^<h3 class="search-result-group">其他相关结果<\/h3>/);
    c.state.searchResults = [];
    c.syncSearchPreview();
    assert.match(results.innerHTML, /没有找到可播放的完整版/);
});

test('an old page cannot overwrite new results after the same keyword is searched again', async () => {
    let resolveOldPage;
    const oldSearch = new AbortController();
    const newSearch = new AbortController();
    const state = { lastSearchKeyword: '重复', searchController: oldSearch, searchResults: [{ id: 'old-first' }] };
    const c = vm.createContext({
        state, AbortSignal, URLSearchParams, SEARCH_SOURCE_LIMIT: 20,
        $: () => undefined,
        searchHasMore: true, searchMoreLoading: false, searchPage: 1,
        toast() {}, syncSearchPreview() {}, syncCachedSongFlags() {}, rankSearchResults: songs => songs,
        fetch: () => new Promise(resolve => { resolveOldPage = resolve; }),
    });
    load(c, 'async function loadMoreSearch(', 'async function resumeGD(');
    const oldPage = c.loadMoreSearch();
    oldSearch.abort();
    state.searchController = newSearch;
    state.searchResults = [{ id: 'new-first' }];
    resolveOldPage({ ok: true, json: async () => ({ results: [{ id: 'old-second' }], has_more: false }) });
    await oldPage;
    assert.deepEqual(state.searchResults.map(song => song.id), ['new-first']);
    assert.equal(c.searchPage, 1);
});
