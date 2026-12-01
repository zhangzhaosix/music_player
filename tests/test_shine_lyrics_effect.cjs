const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../code/frontend/static/app.js'), 'utf8');

function fixture(storageFails = false) {
    const classes = new Set();
    const attributes = {};
    const button = { textContent: '', setAttribute(key, value) { attributes[key] = value; } };
    const panel = { classList: { toggle(key, value) { if (value) classes.add(key); else classes.delete(key); } } };
    const saved = [];
    const c = vm.createContext({
        state: { lyricsEffect: 'emphasis', isPlaying: true, currentLyricsKey: 'same-song', lyricsFollow: false },
        audio: { currentTime: 42 },
        $: id => id === 'lyricsPanel' ? panel : button,
        localStorage: { setItem(key, value) { if (storageFails) throw new Error('blocked'); saved.push([key, value]); } },
        document: { activeElement: null },
        focusMusicSearch() { throw new Error('L must not focus search'); },
    });
    vm.runInContext(source.slice(source.indexOf('function syncLyricsEffect()'), source.indexOf("$('lyricsEffectBtn').addEventListener")), c);
    vm.runInContext(source.slice(source.indexOf('function isShortcutInputTarget('), source.indexOf("document.addEventListener('keydown', handleKeyboardShortcuts)")), c);
    return { c, button, classes, attributes, saved };
}

function event(tag = 'DIV', overrides = {}, inside = '') {
    return {
        key: 'l', isComposing: false, repeat: false, metaKey: false, ctrlKey: false, altKey: false,
        target: { tagName: tag, isContentEditable: false, closest(selector) { return inside && selector.includes(inside) ? {} : null; } },
        prevented: false, preventDefault() { this.prevented = true; }, ...overrides,
    };
}

test('switching lyric appearance persists the mode without changing playback or manual lyric follow', () => {
    const { c, button, classes, attributes, saved } = fixture();
    c.toggleLyricsEffect();
    assert.equal(c.state.lyricsEffect, 'clear');
    assert.equal(button.textContent, '清晰高亮');
    assert.equal(attributes['aria-pressed'], 'false');
    assert.equal(classes.has('emphasis-lyrics'), false);
    assert.equal(c.audio.currentTime, 42);
    assert.equal(c.state.isPlaying, true);
    assert.equal(c.state.currentLyricsKey, 'same-song');
    assert.equal(c.state.lyricsFollow, false);
    assert.deepEqual(saved, [['shine_lyrics_effect', 'clear']]);
    c.toggleLyricsEffect();
    assert.equal(c.state.lyricsEffect, 'emphasis');
    assert.equal(button.textContent, '强调高亮');
    assert.equal(attributes['aria-pressed'], 'true');
    assert.equal(classes.has('emphasis-lyrics'), true);
});

test('L works after a normal button receives focus, but a held key toggles only once', () => {
    const { c } = fixture();
    const press = event('BUTTON');
    c.handleKeyboardShortcuts(press);
    assert.equal(press.prevented, true);
    assert.equal(c.state.lyricsEffect, 'clear');
    c.handleKeyboardShortcuts(event('BUTTON', { repeat: true }));
    assert.equal(c.state.lyricsEffect, 'clear');
});

test('typing, composing, modifier shortcuts, dialogs and popovers do not switch lyrics', () => {
    const { c } = fixture();
    const events = [event('INPUT'), event('TEXTAREA'), event('SELECT'), event('DIV', { isComposing: true }),
        event('DIV', { ctrlKey: true }), event('DIV', { altKey: true }), event('DIV', { metaKey: true }),
        event('BUTTON', {}, '.modal-box'), event('BUTTON', {}, '.add-to-pl-panel'), event('BUTTON', {}, '[popover]')];
    for (const press of events) {
        c.handleKeyboardShortcuts(press);
        assert.equal(c.state.lyricsEffect, 'emphasis');
        assert.equal(press.prevented, false);
    }
});

test('blocked optional storage does not stop the visible lyric mode changing', () => {
    const { c, button } = fixture(true);
    assert.doesNotThrow(() => c.toggleLyricsEffect());
    assert.equal(button.textContent, '清晰高亮');
});

test('quick search reveals its field on mobile without jumping to the library or scrolling desktop', () => {
    for (const mobile of [true, false]) {
        const actions = [];
        const c = vm.createContext({
            matchMedia: () => ({ matches: mobile }),
            searchInput: {
                scrollIntoView(options) { actions.push(['reveal search', options.block]); },
                focus(options) { actions.push(['focus', options.preventScroll]); },
                select() { actions.push(['select']); },
            },
            openLibrary() { throw new Error('search must not jump to the library'); },
            requestAnimationFrame(fn) { fn(); },
        });
        vm.runInContext(source.slice(source.indexOf('function focusMusicSearch()'), source.indexOf("document.querySelector('.mobile-navigation')")), c);
        c.focusMusicSearch();
        assert.deepEqual(actions, mobile
            ? [['reveal search', 'center'], ['focus', true], ['select']]
            : [['focus', true], ['select']]);
    }
});

function lyricFixture(times = [1, 5, 9, 13, 17, 21, 25, 29]) {
    function classList() {
        const values = new Set();
        return { add: name => values.add(name), remove: name => values.delete(name),
            contains: name => values.has(name), toggle(name, on) { if (on) values.add(name); else values.delete(name); } };
    }
    function line(index) {
        const properties = new Map();
        return { offsetTop: 150 + index * 48, clientHeight: 30, classList: classList(), properties,
            style: { setProperty: (name, value) => properties.set(name, value), removeProperty: name => properties.delete(name) },
            setAttribute(name, value) { this[name] = value; }, removeAttribute(name) { delete this[name]; } };
    }
    const frames = new Map(), handlers = {}, buttons = {};
    let frameId = 0;
    const c = vm.createContext({
        state: { lyricLines: times.map((_, index) => line(index)), timedLyrics: times.map((time, index) => ({ time, index })),
            currentLyricIndex: -1, isPlaying: true, lyricsFollow: true },
        audio: { currentTime: 1 }, document: { hidden: false }, window: {}, reducedMotion: { matches: false },
        playerBar: { classList: classList() },
        requestAnimationFrame(fn) { frames.set(++frameId, fn); return frameId; },
        cancelAnimationFrame(id) { frames.delete(id); },
        $: id => buttons[id] ||= { addEventListener(name, fn) { handlers[`${id}:${name}`] = fn; } },
        hasRealLyrics: song => Boolean(song?.lyrics?.length), getLyricEntries: song => song?.lyrics || [],
        getLyricStatusMessage: () => 'no lyrics', escapeHtml: String,
    });
    c.lyricsList = {
        scrollTop: 0, clientHeight: 300, scrollHeight: 800, classList: classList(),
        scrollTo({ top }) { this.scrollTop = top; }, focus() {},
        addEventListener(name, fn) { handlers[name] = fn; },
        closest: () => ({ classList: classList() }), querySelectorAll: () => c.state.lyricLines,
    };
    vm.runInContext(source.slice(source.indexOf('const lyricMotion ='), source.indexOf('function syncImmersivePlayerUI()')), c);
    vm.runInContext(source.slice(source.indexOf('function pauseLyricFollow()'), source.indexOf('// Keep keyboard focus')), c);
    return { c, frames, handlers, buttons, tick(now) {
        assert.equal(frames.size, 1, 'one animation loop at most');
        const [id, callback] = frames.entries().next().value;
        frames.delete(id);
        callback(now);
    } };
}

test('nearby lyric movement decelerates to its center and distant seeks land immediately', () => {
    const { c, tick, frames } = lyricFixture();
    c.audio.currentTime = 5;
    c.syncLyricHighlight();
    const target = 63;
    tick(0); tick(155);
    const first = c.lyricsList.scrollTop;
    tick(310);
    const second = c.lyricsList.scrollTop;
    assert.ok(first > 0 && second > first && second - first < first);
    tick(620);
    assert.equal(c.lyricsList.scrollTop, target);
    assert.equal(frames.size, 1);
    c.lyricsList.scrollTop = 0;
    c.audio.currentTime = 29;
    c.syncLyricHighlight(true);
    assert.equal(c.lyricsList.scrollTop, 351);
    c.audio.currentTime = 0;
    c.syncLyricHighlight(true);
    assert.equal(c.state.currentLyricIndex, -1);
    assert.equal(c.lyricsList.scrollTop, 0);
});

test('rapid line changes replace the scroll target and dense lines settle sooner', () => {
    const { c, tick } = lyricFixture([1, 1.4, 1.8, 2.2]);
    c.syncLyricHighlight();
    tick(0); tick(80);
    const interrupted = c.lyricsList.scrollTop;
    c.audio.currentTime = 1.4;
    c.syncLyricHighlight();
    assert.equal(c.lyricsList.scrollTop, interrupted);
    tick(90); tick(270);
    assert.equal(c.lyricsList.scrollTop, 63);
    assert.equal(c.state.currentLyricIndex, 1);
});

test('manual scrolling stops all follow motion until the user resumes, without altering audio', () => {
    const { c, tick, frames, handlers, buttons } = lyricFixture();
    c.syncLyricHighlight(); tick(0); tick(100);
    handlers.wheel();
    assert.equal(frames.size, 0);
    assert.equal(c.lyricsList.classList.contains('is-browsing'), true);
    assert.equal(buttons.resumeLyricsBtn.hidden, false);
    c.lyricsList.scrollTop = 217;
    c.audio.currentTime = 9;
    c.syncLyricHighlight(true);
    assert.equal(c.lyricsList.scrollTop, 217);
    assert.equal(c.state.currentLyricIndex, 2);
    handlers['resumeLyricsBtn:click']();
    assert.equal(c.audio.currentTime, 9);
    assert.equal(c.lyricsList.classList.contains('is-browsing'), false);
    tick(200); tick(820);
    assert.equal(c.lyricsList.scrollTop, 111);
});

test('the current line uses real elapsed time while short, last and long-gap lines stay steady', () => {
    const { c, tick } = lyricFixture([1, 5, 5.4, 25, 29]);
    c.audio.currentTime = 3;
    c.syncLyricHighlight();
    assert.equal(c.state.lyricLines[0].properties.get('--lyric-progress'), '0.5');
    c.audio.currentTime = 4;
    tick(0);
    assert.equal(c.state.lyricLines[0].properties.get('--lyric-progress'), '0.75');
    for (const [time, index] of [[5, 1], [7, 2], [30, 4]]) {
        c.audio.currentTime = time;
        c.syncLyricHighlight();
        assert.equal(c.state.lyricLines[index].properties.get('--lyric-progress'), '0');
    }
    assert.equal(c.state.lyricLines[0].properties.has('--lyric-progress'), false);
});

test('neighbor focus resets on backward seeks and only the current line has aria-current', () => {
    const { c } = lyricFixture();
    c.audio.currentTime = 13;
    c.syncLyricHighlight();
    assert.equal(c.state.lyricLines[2].classList.contains('lyric-previous'), true);
    assert.equal(c.state.lyricLines[4].classList.contains('lyric-next'), true);
    assert.equal(c.state.lyricLines[5].classList.contains('lyric-near'), true);
    c.audio.currentTime = 1;
    c.syncLyricHighlight(true);
    assert.equal(c.state.lyricLines[0]['aria-current'], 'true');
    assert.equal(c.state.lyricLines[3]['aria-current'], undefined);
    assert.equal(c.state.lyricLines[5].classList.contains('lyric-near'), false);
});

test('pause, buffering, seeking, hidden pages and offscreen players cancel animation without scrolling', () => {
    for (const suspend of [c => c.state.isPlaying = false, c => c.state.isBuffering = true,
        c => c.state.isLoading = true, c => c.state.isSeeking = true, c => c.document.hidden = true,
        c => c.playerBar.classList.add('motion-suspended')]) {
        const { c, tick, frames } = lyricFixture();
        c.syncLyricHighlight(); tick(0); tick(100);
        const top = c.lyricsList.scrollTop;
        const progress = c.state.lyricLines[0].properties.get('--lyric-progress');
        suspend(c);
        c.audio.currentTime = 2;
        tick(200);
        assert.equal(frames.size, 0);
        assert.equal(c.lyricsList.scrollTop, top);
        assert.equal(c.state.lyricLines[0].properties.get('--lyric-progress'), progress);
    }
});

test('reduced motion follows instantly without continuous animation or line scaling progress', () => {
    const { c, frames } = lyricFixture();
    c.reducedMotion.matches = true;
    c.audio.currentTime = 7;
    c.syncLyricHighlight();
    assert.equal(c.lyricsList.scrollTop, 63);
    assert.equal(frames.size, 0);
    assert.equal(c.state.lyricLines[1].properties.get('--lyric-progress'), '0');
});

test('visibility and reduced-motion changes resume the current clock without stealing a manual position', () => {
    const { c, frames } = lyricFixture();
    c.syncLyricHighlight();
    c.playerBar.classList.add('motion-suspended');
    c.syncLyricMotionVisibility();
    assert.equal(frames.size, 0);
    c.audio.currentTime = 7;
    c.reducedMotion.matches = true;
    c.syncLyricMotionVisibility();
    assert.equal(c.lyricsList.scrollTop, 0);
    c.playerBar.classList.remove('motion-suspended');
    c.syncLyricMotionVisibility();
    assert.equal(c.lyricsList.scrollTop, 63);
    assert.equal(frames.size, 0);
    c.pauseLyricFollow();
    c.lyricsList.scrollTop = 200;
    c.reducedMotion.matches = false;
    c.syncLyricMotionVisibility();
    assert.equal(c.lyricsList.scrollTop, 200);
    assert.equal(frames.size, 0);
});

test('replacing a track cancels its scroll and resets manual reading state', () => {
    const { c, frames } = lyricFixture();
    c.syncLyricHighlight();
    assert.equal(frames.size, 1);
    c.renderLyrics({ id: 'new', lyrics: [{ text: 'new line', time: 5 }, { text: 'earlier', time: 1 }] });
    assert.equal(frames.size, 0);
    assert.equal(c.lyricsList.scrollTop, 0);
    assert.equal(c.state.currentLyricIndex, -1);
    assert.equal(c.state.timedLyrics[0].time, 1);
    assert.match(c.lyricsList.innerHTML, /class="lyric-text"/);
    c.pauseLyricFollow();
    c.renderLyrics({ id: 'other', lyrics: [] });
    assert.equal(c.state.lyricsFollow, true);
    assert.equal(c.lyricsList.classList.contains('is-browsing'), false);
});
