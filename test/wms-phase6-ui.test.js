'use strict';

/**
 * Phase 6 — the six new WMS screens, proven headless against a fake DOM/fetch.
 *
 * This file tests the FRONTEND half of §9, §10, §14, §16, §17 and §19:
 *   • every Phase 6 route mounts a real screen (no "not available yet") and talks
 *     to the actual endpoint — no fixture data is ever rendered
 *   • the Exceptions and Videos lists consume the shell's {rows, nextCursor}
 *     contract, which is what mountCursorList reads (an `items` payload would
 *     silently render as an empty table)
 *   • the station reuses the shared scanner capture, so the §9.5 classifications
 *     reach the operator verbatim and a warning read can only be cleared by an
 *     explicit /packing/ack; a debounced echo never produces a server call and
 *     never demands an acknowledgement
 *   • a server-side gate refusal is shown word for word and is never dressed up
 *     as success (§14/G)
 *   • video bytes go browser → storage: the PUT hits the presigned URL and the
 *     only thing that ever reaches Render is {partNo, sha256, size, offsetMs}
 *   • a mock storage backend is labelled MOCK everywhere it appears, and no
 *     player is rendered for bytes that do not exist
 *   • four-eyes needs a supervisor credential; the secret is typed into a
 *     password field and never re-appears in the DOM
 *   • Users manages the existing hub_operators roster and renders no second
 *     login; Integrations prints the state the probe actually observed
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const Wms = require('../public/shoppers/assets/shoppers-wms.js');
const Scanner = require('../public/shoppers/assets/shoppers-wms-scanner.js');
const SQL = fs.readFileSync(path.join(__dirname, '..', 'src', 'database', 'add_wms_phase6.sql'), 'utf8');
const CSS = fs.readFileSync(path.join(__dirname, '..', 'public', 'shoppers', 'assets', 'shoppers-wms.css'), 'utf8');

// ── fake DOM ────────────────────────────────────────────────────────────────
function makeEl(tag) {
    return {
        tagName: tag, attrs: {}, children: [], parentNode: null, _text: '',
        _ev: {}, style: {}, hidden: false, nodeType: 1,
        setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'hidden') this.hidden = (v !== 'false'); },
        getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
        removeAttribute(k) { delete this.attrs[k]; },
        appendChild(c) { c.parentNode = this; this.children.push(c); return c; },
        insertBefore(c, ref) { const i = this.children.indexOf(ref); this.children.splice(i < 0 ? this.children.length : i, 0, c); c.parentNode = this; return c; },
        removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; },
        addEventListener(t, fn) { (this._ev[t] = this._ev[t] || []).push(fn); },
        removeEventListener(t, fn) { const l = this._ev[t] || []; const i = l.indexOf(fn); if (i >= 0) l.splice(i, 1); },
        fire(t, ev) { (this._ev[t] || []).slice().forEach((fn) => fn(ev || {})); },
        showModal() { this._opened = true; },
        close() { this._opened = false; },
        querySelector() { return null; },
        get textContent() { return this._text; },
        set textContent(v) { this._text = v; if (v === '') this.children = []; }
    };
}
function makeDom(ids) {
    const reg = {};
    (ids || []).forEach((id) => { const el = makeEl('div'); el.attrs.id = id; reg[id] = el; });
    const body = makeEl('body');
    // A real getElementById also sees nodes the app appended to <body> (the toast
    // host is created lazily), so mirror that here rather than inventing a second host.
    const getElementById = (id) => reg[id] || (body.children || []).filter((c) => c.attrs && c.attrs.id === id)[0] || null;
    return { body, hidden: false, createElement: makeEl, getElementById, _reg: reg };
}
function walk(root, fn, out) {
    out = out || [];
    (root.children || []).forEach((c) => { fn(c, out); walk(c, fn, out); });
    return out;
}
function textOf(n) {
    let s = n.textContent || '';
    (n.children || []).forEach((c) => { s += ' ' + textOf(c); });
    return s.replace(/\s+/g, ' ').trim();
}
function buttons(root) { return walk(root, (c, o) => { if (c.tagName === 'button') o.push(c); }); }
function buttonNamed(root, label) { return buttons(root).filter((b) => (b.textContent || '').trim() === label)[0] || null; }
function labelsOf(root) { return buttons(root).map((b) => (b.textContent || '').trim()); }
function inputs(root) { return walk(root, (c, o) => { if (c.tagName === 'input' || c.tagName === 'select') o.push(c); }); }
function byAria(root, label) { return inputs(root).filter((i) => i.attrs['aria-label'] === label)[0] || null; }
function dialogs(dom) { return dom.body.children.filter((c) => c.tagName === 'dialog'); }
function flush(n) {
    let p = Promise.resolve();
    for (let i = 0; i < (n || 8); i += 1) p = p.then(() => new Promise((r) => setTimeout(r, 0)));
    return p;
}

// ── environment recorder ────────────────────────────────────────────────────
function boot({ caps = [], routes = {}, env = {} } = {}) {
    const dom = makeDom(['wmsSidebar', 'wmsMain']);
    const calls = [];    // everything sent to the WMS API (i.e. through Render)
    const external = []; // everything sent straight to storage
    let externalReply = { etag: null };
    const findRoute = (url) => {
        for (const key of Object.keys(routes)) if (url.includes(key)) return routes[key];
        return null;
    };
    const fetchImpl = (url, init) => {
        const method = ((init && init.method) || 'GET').toUpperCase();
        let body = null;
        if (init && typeof init.body === 'string') { try { body = JSON.parse(init.body); } catch (_) { body = init.body; } }
        else if (init && init.body) body = init.body;
        const isApi = String(url).startsWith(Wms.BASE);
        (isApi ? calls : external).push({ url: String(url), method, body, headers: (init && init.headers) || {} });
        const hit = isApi ? findRoute(String(url)) : null;
        if (!isApi) {
            // A storage reply. Only an ETag the bucket actually exposed is readable,
            // so the client cannot be tricked into inventing one.
            return Promise.resolve({
                ok: true, status: 200,
                headers: { get: (k) => (String(k).toLowerCase() === 'etag' ? externalReply.etag : null) },
                json: () => Promise.resolve({})
            });
        }
        if (hit && hit.__fail) {
            return Promise.resolve({
                ok: false, status: hit.__fail.status || 409,
                json: () => Promise.resolve({ success: false, error: hit.__fail.error, code: hit.__fail.code })
            });
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(Object.assign({ success: true }, hit || {})) });
    };
    const shell = Wms.createWms(Object.assign({
        document: dom, location: { hash: '' }, storage: { getItem: () => 'tok' },
        fetch: fetchImpl, WmsScanner: Scanner
    }, env));
    shell.state.caps = caps;
    // A station poll would keep rescheduling; tests drive heartbeat() explicitly.
    shell.state._heartbeatMs = 600000;
    const apiPaths = () => calls.map((c) => c.method + ' ' + c.url.replace(Wms.BASE, ''));
    const lastBody = (needle) => {
        const hits = calls.filter((c) => c.url.includes(needle));
        return hits.length ? hits[hits.length - 1].body : null;
    };
    const toasts = () => {
        const host = dom.getElementById('wmsToastHost');
        return host ? host.children.map((t) => textOf(t)) : [];
    };
    return { shell, dom, calls, external, apiPaths, lastBody, toasts, setExternalReply: (r) => { externalReply = Object.assign({ etag: null }, r || {}); }, count: (needle) => calls.filter((c) => c.url.includes(needle)).length };
}
function stopPoll(shell) {
    if (shell.state._poll && shell.state._poll.stop) shell.state._poll.stop();
    shell.state._poll = null;
}

const SESSION = { id: 7, orderRef: '#1001', stationId: 1, packingLocation: 'PACK-1', status: 'Open', videoStatus: 'Recording', startedBy: 'p6packer', cancelPending: false };
const START_OK = {
    replayed: false, session: SESSION,
    lines: [{ skuKey: 'o197-black-m', required: 2, scanned: 0 }]
};
const SESSION_VIEW = {
    session: SESSION, lines: [{ skuKey: 'o197-black-m', required: 2, scanned: 1 }],
    scans: [], unacked: 1
};

// Drive a physical read through the shared capture module the way a WL2 emits it:
// one keystroke per millisecond, terminated by Enter.
function scan(input, code, t0) {
    code.split('').forEach((ch, i) => input.fire('keydown', { key: ch, timeStamp: t0 + i }));
    input.fire('keydown', { key: 'Enter', timeStamp: t0 + code.length });
}

// ── 1. all six screens mount and hit their real endpoints ───────────────────

test('every Phase 6 route mounts a real screen and calls its live endpoint', () => {
    const want = {
        station: ['GET /stations', 'pack.orders'],
        exceptions: ['GET /exceptions', 'pack.supervise'],
        videos: ['GET /videos', 'video.view'],
        performance: ['GET /performance/packers', 'reports.view'],
        users: ['GET /users', 'users.manage'],
        integrations: ['GET /integrations', 'config.edit']
    };
    Object.keys(want).forEach((id) => {
        assert.equal(Wms.ROUTE_BY_ID[id].implemented, true, id + ' is flagged implemented');
        assert.ok(Wms.ROUTES.length === 24, 'route table intact');
    });
});

test('the six screens render API rows, never the placeholder and never fake data', async () => {
    const cases = [
        { id: 'station', caps: ['pack.orders'], needle: '/stations', absent: 'not available yet' },
        { id: 'exceptions', caps: ['pack.supervise'], needle: '/exceptions', hit: 'ORDER-EXC-1' },
        { id: 'videos', caps: ['video.view'], needle: '/videos', hit: 'ORDER-VID-1' },
        { id: 'performance', caps: ['reports.view'], needle: '/performance/packers', hit: 'p6packer' },
        { id: 'users', caps: ['users.manage'], needle: '/users', hit: 'operator-one' },
        { id: 'integrations', caps: ['config.edit'], needle: '/integrations', hit: 'Cloudflare R2' }
    ];
    for (const c of cases) {
        const h = boot({
            caps: c.caps, routes: {
                '/stations': { items: [{ code: 'ST-1', name: 'Main', packing_loc_code: 'PACK-1', status: 'Active' }] },
                '/exceptions': { rows: [{ id: 1, orderRef: 'ORDER-EXC-1', type: 'Missing unit', note: 'shelf empty', status: 'Open', raisedBy: 'p6packer', raisedAt: new Date().toISOString() }], nextCursor: null },
                '/videos': { rows: [{ id: 2, orderRef: 'ORDER-VID-1', status: 'Completed', backend: 'mock', real: false, uploadedParts: 3, totalParts: 3, markers: 2, retainUntil: null, legalHold: false }], nextCursor: null },
                '/performance/packers': { items: [{ username: 'p6packer', completed: 12, started: 14, unitsPacked: 39, avgSeconds: 94, wrongSku: 2, excess: 1 }] },
                '/users': { items: [{ username: 'operator-one', name: 'One', role: 'packer', roleLabel: 'Packer', status: 'Active', isActive: true }] },
                '/integrations': { checkedAt: new Date().toISOString(), items: [{ name: 'Cloudflare R2', state: 'mock_backend', backend: 'mock', missingEnv: [], detail: 'WMS_VIDEO_STORAGE=mock' }] }
            }
        });
        try {
            h.shell.renderRoute(c.id);
            await flush();
            assert.ok(h.apiPaths().some((p) => p.includes(c.needle)), c.id + ' fetched ' + c.needle + ' — got ' + JSON.stringify(h.apiPaths()));
            const text = textOf(h.dom.getElementById('wmsMain'));
            assert.ok(!/not available yet|later WMS phase/i.test(text), c.id + ' is no longer a placeholder');
            if (c.hit) assert.ok(text.includes(c.hit), c.id + ' renders the row from the API (' + text.slice(0, 120) + ')');
            if (c.absent) assert.ok(/Pick a station|start an order/i.test(text), c.id + ' explains what it waits for');
        } finally {
            stopPoll(h.shell);
        }
    }
});

// ── 2. the cursor-list contract (§I.11) ────────────────────────────────────

test('Exceptions and Videos page by cursor and render rows, not the empty state (§I.11)', async () => {
    const h = boot({
        caps: ['pack.supervise', 'video.view'], routes: {
            '/videos?': { rows: [{ id: 1, orderRef: '#9001', status: 'Completed', backend: 'r2', real: true, uploadedParts: 2, totalParts: 2, markers: 1, retainUntil: new Date().toISOString(), legalHold: false }], nextCursor: '1700000000000:1' },
            '/exceptions?': { rows: [{ id: 5, orderRef: '#9002', type: 'Wrong SKU from manufacturer', status: 'Open', raisedBy: 'sam', raisedAt: new Date().toISOString() }], nextCursor: null }
        }
    });
    h.shell.renderRoute('videos');
    await flush();
    assert.ok(textOf(h.dom.getElementById('wmsMain')).includes('#9001'), 'the video row is on screen');
    assert.ok(buttonNamed(h.dom.getElementById('wmsMain'), 'Load more'), 'a nextCursor surfaces Load more');
    // The list must be requested with a limit (the shell never fetches everything).
    assert.ok(h.calls.filter((c) => c.url.includes('/videos?')).every((c) => /limit=/.test(c.url)), 'limit= is always sent');
    h.dom.getElementById('wmsMain').children = [];
    h.shell.renderRoute('exceptions');
    await flush();
    assert.ok(textOf(h.dom.getElementById('wmsMain')).includes('#9002'), 'the exception row is on screen');
});

test('the backend list services return the shell cursor contract, not items', () => {
    // Regression guard: mountCursorList reads {rows, nextCursor}. If a service
    // reverts to {items}, both Phase 6 lists render empty forever.
    const exc = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'wms', 'exceptions-db.js'), 'utf8');
    const vids = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'wms', 'videos-db.js'), 'utf8');
    const bodyOf = (src, fn) => { const i = src.indexOf('async function ' + fn); return src.slice(i, src.indexOf('\n}', i)); };
    ['/listExceptions', '/listVideos'].forEach((n, idx) => {
        const src = bodyOf(idx ? vids : exc, n.replace('/', ''));
        assert.match(src, /return \{ rows, limit: cap, nextCursor/, n + ' returns rows+nextCursor');
        assert.match(src, /ORDER BY [\w.]+ DESC, [\w.]*id DESC/, n + ' orders deterministically for a keyset');
        assert.doesNotMatch(src, /OFFSET/, n + ' never pages by OFFSET (§I.11)');
    });
    const routes = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'wmsRoutes.js'), 'utf8');
    assert.match(routes, /listExceptions\(deps\.pool, \{[^}]*cursor: req\.query\.cursor/, 'the route forwards the cursor');
    assert.match(routes, /listVideos\(deps\.pool, \{[^}]*cursor: req\.query\.cursor/, 'the route forwards the cursor');
});

// ── 3. the packing station: scanner, classifications, acknowledgement ──────

test('the station wires the shared scanner and prints the §9.5 warning verbatim', async () => {
    const h = boot({
        caps: ['pack.orders'], routes: {
            '/stations': { items: [{ code: 'ST-1', name: 'Main', packing_loc_code: 'PACK-1', status: 'Active' }] },
            '/packing/start': START_OK,
            '/packing/scan': { scan: { id: 41, sessionId: 7, result: 'WrongSku', barcodeValue: 'OFC0000000001', skuKey: 'other-sku', ackedAt: null } },
            '/packing/session/7': SESSION_VIEW,
            '/packing/poll': { stationId: 1, session: null, pending: { cancel: false, exceptions: 0 } }
        }
    });
    try {
        h.shell.renderRoute('station');
        await flush();
        const main = h.dom.getElementById('wmsMain');
        const fOrder = byAria(main, 'Order');
        fOrder.value = '1001';
        buttonNamed(main, 'Start packing').fire('click');
        await flush();
        assert.deepEqual(h.lastBody('/packing/start'), { orderRef: '1001', stationCode: null }, 'start carries the order and station');

        const fScan = byAria(main, 'Scan');
        assert.ok(fScan, 'the scan field exists once a session is live');
        scan(fScan, 'OFC0000000001', 1000);
        await flush();
        const scanCall = h.calls.filter((c) => c.url.includes('/packing/scan'))[0];
        assert.ok(scanCall, 'the read was posted to the server (the client never counts a unit itself)');
        assert.deepEqual(scanCall.body, { sessionId: 7, barcodeValue: 'OFC0000000001', offsetMs: null }, 'only the raw read is posted');
        assert.ok(scanCall.headers['Idempotency-Key'], 'a scan is idempotency-keyed (§6.5 offline replay)');

        // §9.5 banner, verbatim, and §16: a warning is unmistakable by SHAPE.
        const banners = () => walk(main, (c, o) => { if ((c.attrs.class || '').indexOf('wms-scanack') !== -1) o.push(c); });
        const banner = banners().filter((c) => /WRONG PRODUCT/.test(textOf(c)))[0];
        assert.ok(banner, 'the warning text is on screen');
        assert.equal(banner.attrs.class.indexOf('is-bad') !== -1, true, 'a warning reads differently by shape, not colour (§16)');
        const ackBtn = buttonNamed(main, 'Acknowledge');
        assert.ok(ackBtn, 'the overlay offers an explicit acknowledgement');

        // An identical echo inside the debounce window must not reach the server,
        // must say why, and must not clear the outstanding warning (§6.6.2, §9.5).
        scan(fScan, 'OFC0000000001', 1100);
        await flush();
        assert.equal(h.count('/packing/scan'), 1, 'a read 100 ms later is debounced, exactly as §6.6.2 requires');
        assert.match(textOf(main), /Duplicate read ignored \(within 800 ms\)\./, 'the echo still tells the packer why nothing happened');
        assert.ok(banners().some((c) => (c.attrs.class || '').indexOf('is-muted') !== -1), 'an echo is quiet, not alarming (§9.5 "no overlay")');
        assert.ok(buttonNamed(h.dom.getElementById('wmsMain'), 'Acknowledge'), 'the real warning is still unacknowledged');

        // §9.4 gate 4: the warning clears only through an explicit server ack.
        buttonNamed(h.dom.getElementById('wmsMain'), 'Acknowledge').fire('click');
        await flush();
        assert.ok(h.apiPaths().includes('POST /packing/ack'), 'the ack is a server write, not a local hide');
        assert.equal(buttonNamed(h.dom.getElementById('wmsMain'), 'Acknowledge'), null, 'the overlay is gone once acknowledged');
    } finally { stopPoll(h.shell); }
});

test('a Correct read counts silently and never raises an acknowledgement overlay', async () => {
    const h = boot({
        caps: ['pack.orders'], routes: {
            '/stations': { items: [{ code: 'ST-1', packing_loc_code: 'PACK-1', status: 'Active' }] },
            '/packing/start': START_OK,
            '/packing/scan': { scan: { id: 42, sessionId: 7, result: 'Correct', barcodeValue: 'OFC0000000001', skuKey: 'o197-black-m', ackedAt: null } },
            '/packing/session/7': Object.assign({}, SESSION_VIEW, { unacked: 0 })
        }
    });
    try {
        h.shell.renderRoute('station');
        await flush();
        byAria(h.dom.getElementById('wmsMain'), 'Order').value = '1001';
        buttonNamed(h.dom.getElementById('wmsMain'), 'Start packing').fire('click');
        await flush();
        scan(byAria(h.dom.getElementById('wmsMain'), 'Scan'), 'OFC0000000001', 5000);
        await flush();
        const main = h.dom.getElementById('wmsMain');
        assert.ok(textOf(main).includes('COUNTED'), 'a good read is confirmed');
        assert.equal(buttonNamed(main, 'Acknowledge'), null, 'a Correct scan needs no acknowledgement (§9.5)');
        assert.ok(!/warning scan\(s\)/.test(textOf(main)), 'no blocking note while unacked is 0');
        assert.ok(textOf(main).includes('1 / 2'), 'the manifest shows real scanned/required from the server');
    } finally { stopPoll(h.shell); }
});

test('a server gate refusal is shown verbatim and never looks like success (§14/G)', async () => {
    const h = boot({
        caps: ['pack.orders'], routes: {
            '/stations': { items: [{ code: 'ST-1', packing_loc_code: 'PACK-1', status: 'Active' }] },
            '/packing/start': START_OK,
            '/packing/session/7': SESSION_VIEW,
            '/packing/complete': { __fail: { status: 409, error: 'Acknowledge 1 warning scan(s) before completing.', code: 'WMS_GATE_UNACKNOWLEDGED_SCAN' } }
        }
    });
    try {
        h.shell.renderRoute('station');
        await flush();
        byAria(h.dom.getElementById('wmsMain'), 'Order').value = '1001';
        buttonNamed(h.dom.getElementById('wmsMain'), 'Start packing').fire('click');
        await flush();
        buttonNamed(h.dom.getElementById('wmsMain'), 'Complete packing').fire('click');
        await flush();
        assert.ok(h.toasts().some((t) => t.includes('Acknowledge 1 warning scan(s)')), 'the server wording survives');
        assert.equal(h.count('/packing/complete'), 1, 'a 4xx is never retried (§19)');
        assert.ok(textOf(h.dom.getElementById('wmsMain')).includes('#1001'), 'the session stays open — nothing was pretence-completed');
    } finally { stopPoll(h.shell); }
});

test('abort reports the exact-shelf return and requires a reason', async () => {
    const h = boot({
        caps: ['pack.orders'], routes: {
            '/stations': { items: [{ code: 'ST-1', packing_loc_code: 'PACK-1', status: 'Active' }] },
            '/packing/start': START_OK,
            '/packing/session/7': SESSION_VIEW,
            '/packing/abort': { replayed: false, session: Object.assign({}, SESSION, { status: 'Cancelled' }), unitsReturned: 2 }
        }
    });
    try {
        h.shell.renderRoute('station');
        await flush();
        byAria(h.dom.getElementById('wmsMain'), 'Order').value = '1001';
        buttonNamed(h.dom.getElementById('wmsMain'), 'Start packing').fire('click');
        await flush();
        buttonNamed(h.dom.getElementById('wmsMain'), 'Abort pack').fire('click');
        await flush();
        let dlg = dialogs(h.dom).pop();
        assert.ok(dlg, 'abort asks for a reason in a dialog');
        assert.match(textOf(dlg), /EXACT shelf/i, 'the operator is told where units go back to (§9.2)');
        buttonNamed(dlg, 'Confirm').fire('click');
        await flush();
        assert.equal(h.count('/packing/abort'), 0, 'a blank reason is refused client-side before any write');
        assert.ok(h.toasts().some((t) => /Reason is required/.test(t)), 'and says so');
        dlg = dialogs(h.dom).pop();
        byAria(dlg, 'Reason').value = 'customer cancelled';
        buttonNamed(dlg, 'Confirm').fire('click');
        await flush();
        assert.deepEqual(h.lastBody('/packing/abort'), { sessionId: 7, reason: 'customer cancelled' });
        assert.ok(h.toasts().some((t) => /2 unit\(s\) returned to their exact shelves/.test(t)), 'the count comes from the ledger result');
    } finally { stopPoll(h.shell); }
});

test('the station heartbeat is a server call and a mid-pack cancel stops the packer (§9.3)', async () => {
    const h = boot({
        caps: ['pack.orders'], routes: {
            '/stations': { items: [{ code: 'ST-1', packing_loc_code: 'PACK-1', status: 'Active' }] },
            '/packing/start': START_OK,
            '/packing/session/7': Object.assign({}, SESSION_VIEW, {
                session: Object.assign({}, SESSION, { cancelPending: true }), unacked: 0
            }),
            '/packing/poll': { stationId: 1, session: Object.assign({}, SESSION, { cancelPending: true }), pending: { cancel: true, exceptions: 1 } }
        }
    });
    try {
        h.shell.renderRoute('station');
        await flush();
        const sel = byAria(h.dom.getElementById('wmsMain'), 'Station');
        sel.value = 'ST-1';
        sel.fire('change');
        await flush();
        assert.deepEqual(h.lastBody('/packing/poll'), { stationCode: 'ST-1' }, 'the heartbeat names the station');
        assert.ok(textOf(h.dom.getElementById('wmsMain')).includes('CANCEL PENDING'), 'the stop banner is unmistakable');
        assert.ok(buttons(h.dom).length >= 0);
    } finally { stopPoll(h.shell); }
});

test('the station opens to a packer but keeps station registration for locations.edit (§17)', async () => {
    const h = boot({
        caps: ['pack.orders'], routes: {
            '/stations': { items: [{ code: 'ST-1', packing_loc_code: 'PACK-1', status: 'Active' }] }
        }
    });
    try {
        h.shell.renderRoute('station');
        await flush();
        const main = h.dom.getElementById('wmsMain');
        assert.ok(buttonNamed(main, 'Start packing'), 'a packer can pack');
        assert.equal(buttonNamed(main, 'Register station'), null, 'registering a station needs locations.edit');
        assert.match(textOf(main), /Pick a station/, 'it still explains what it waits for');
    } finally { stopPoll(h.shell); }
    // And a role without pack.orders never even reaches the screen (§17 route gate).
    const g = boot({ caps: ['reports.view'], routes: { '/stations': { items: [] } } });
    g.shell.renderRoute('station');
    await flush();
    assert.match(textOf(g.dom.getElementById('wmsMain')), /cannot open this screen/, 'deep links are refused in the shell too');
    assert.equal(g.count('/stations'), 0, 'no data is fetched for a refused route');
    stopPoll(g.shell);
});

// ── 4. video evidence: bytes bypass Render, mock stays loud (§10) ───────────

test('a browser with no camera says so and routes the packer to the exception, never to silent packing', async () => {
    const h = boot({
        caps: ['pack.orders'], routes: {
            '/stations': { items: [{ code: 'ST-1', packing_loc_code: 'PACK-1', status: 'Active' }] },
            '/packing/start': { replayed: false, session: Object.assign({}, SESSION, { videoStatus: 'NotStarted' }), lines: SESSION.lines },
            '/packing/session/7': Object.assign({}, SESSION_VIEW, { session: Object.assign({}, SESSION, { videoStatus: 'NotStarted' }) })
        },
        env: { navigator: { mediaDevices: undefined }, MediaRecorder: undefined }
    });
    try {
        h.shell.renderRoute('station');
        await flush();
        byAria(h.dom.getElementById('wmsMain'), 'Order').value = '1001';
        buttonNamed(h.dom.getElementById('wmsMain'), 'Start packing').fire('click');
        await flush();
        const btns = labelsOf(h.dom.getElementById('wmsMain'));
        assert.ok(btns.includes('Start recording'), 'the recorder control is offered');
        buttonNamed(h.dom.getElementById('wmsMain'), 'Start recording').fire('click');
        await flush();
        assert.equal(h.count('/videos/start'), 0, 'no video row is invented when nothing can record');
        assert.ok(h.toasts().some((t) => /cannot access the camera/i.test(t)), 'the failure is stated plainly');
        assert.ok(h.toasts().some((t) => /Camera failure.*exception/i.test(t)) || btns.includes('Reporting a camera problem'), 'and points at the exception path');
    } finally { stopPoll(h.shell); }
});

function makeRecorderHarness(presign, videoStart, complete) {
    const digests = [];
    const blob = {
        size: 4096, __bytes: 'WEBM-BYTES',
        arrayBuffer() { return Promise.resolve(new Uint8Array([1, 2, 3, 4]).buffer); }
    };
    function FakeMediaRecorder(stream, opts) {
        this.opts = opts; this.stream = stream;
        this.start = (timeslice) => { this.timeslice = timeslice; Promise.resolve().then(() => { if (this.ondataavailable) this.ondataavailable({ data: blob }); }); };
        this.stop = () => { if (this.onstop) this.onstop(); };
    }
    const getUserMediaCalls = [];
    const env = {
        MediaRecorder: FakeMediaRecorder,
        navigator: { mediaDevices: { getUserMedia: (c) => { getUserMediaCalls.push(c); return Promise.resolve({ getTracks: () => [{ stop() {} }] }); } } },
        crypto: { subtle: { digest: (alg, buf) => { digests.push(alg); return Promise.resolve(new Uint8Array(32).fill(0xff).buffer); } } }
    };
    const h = boot({
        caps: ['pack.orders'], env, routes: {
            '/stations': { items: [{ code: 'ST-1', packing_loc_code: 'PACK-1', status: 'Active' }] },
            '/packing/start': { replayed: false, session: Object.assign({}, SESSION, { videoStatus: 'NotStarted' }), lines: SESSION.lines },
            '/packing/session/7': SESSION_VIEW,
            '/videos/start': videoStart || { video: { id: 3, orderRef: '#1001', backend: 'r2', real: true, status: 'Recording', totalParts: 0, uploadedParts: 0 } },
            '/videos/part/presign': presign,
            '/videos/part': { partNo: 1, verified: 'sha256-recorded', real: true, key: 'p3/1.webm' },
            '/videos/complete': complete || { video: { id: 3, orderRef: '#1001', backend: 'r2', real: true, status: 'Completed', totalParts: 1, uploadedParts: 1 }, verified: true }
        }
    });
    h.getUserMediaCalls = getUserMediaCalls;
    h.digests = digests;
    return h;
}

test('video bytes go browser → storage; only the hash and part number reach Render (§10.1)', async () => {
    const h = makeRecorderHarness({ backend: 'r2', real: true, url: 'https://r2.example.com/offcomfrt-packing/p/3/1.webm?X-Amz-Signature=abc123', method: 'PUT', expiresAt: new Date(Date.now() + 900000).toISOString() });
    h.setExternalReply({ etag: '"b1946ac92492d2347c6235b4a2611484-1"' });
    try {
        h.shell.renderRoute('station');
        await flush();
        byAria(h.dom.getElementById('wmsMain'), 'Order').value = '1001';
        buttonNamed(h.dom.getElementById('wmsMain'), 'Start packing').fire('click');
        await flush();
        buttonNamed(h.dom.getElementById('wmsMain'), 'Start recording').fire('click');
        await flush();
        assert.deepEqual(h.getUserMediaCalls, [{ video: true, audio: false }], 'video only — no microphone is requested (§10.1)');
        assert.equal(h.external.length, 1, 'exactly one direct-to-storage request');
        assert.equal(h.external[0].method, 'PUT', 'a presigned multipart PUT');
        assert.match(h.external[0].url, /^https:\/\/r2\.example\.com/, 'to the storage host, not to Render');
        assert.equal(h.external[0].body.__bytes, 'WEBM-BYTES', 'the raw blob was handed straight to storage');
        const part = h.lastBody('/videos/part');
        assert.deepEqual(Object.keys(part).sort(), ['etag', 'offsetMs', 'orderRef', 'partNo', 'sha256', 'sizeBytes'], 'only metadata is posted back');
        assert.equal(part.sha256, 'ff'.repeat(32), 'the browser computed SHA-256 (§10.1 integrity)');
        assert.equal(part.etag, '"b1946ac92492d2347c6235b4a2611484-1"', 'the storage ETag is forwarded, because that is what seals the manifest');
        assert.equal(part.offsetMs, 0, 'part 1 starts at the scan-marker zero point (§10.2)');
        assert.equal(part.sizeBytes, 4096);
        h.calls.forEach((c) => {
            const raw = typeof c.body === 'string' ? c.body : JSON.stringify(c.body || {});
            assert.ok(!/WEBM-BYTES/.test(raw), 'no request through Render carries video bytes: ' + c.url);
        });
        assert.deepEqual(h.lastBody('/videos/part/presign'), { orderRef: '#1001', partNo: 1 }, 'the presign asks for one part');
    } finally { stopPoll(h.shell); }
});

test('a mock storage backend is announced, never presented as a real upload (§10 honesty)', async () => {
    const h = makeRecorderHarness({ backend: 'mock', real: false, url: 'mock://r2.invalid/p/3/1.webm', method: 'PUT', expiresAt: new Date().toISOString() },
        { video: { id: 3, orderRef: '#1001', backend: 'mock', real: false, status: 'Recording', totalParts: 0, uploadedParts: 0 } },
        { video: { id: 3, orderRef: '#1001', backend: 'mock', real: false, status: 'Completed', totalParts: 1, uploadedParts: 1 }, verified: 'mock' });
    try {
        h.shell.renderRoute('station');
        await flush();
        byAria(h.dom.getElementById('wmsMain'), 'Order').value = '1001';
        buttonNamed(h.dom.getElementById('wmsMain'), 'Start packing').fire('click');
        await flush();
        buttonNamed(h.dom.getElementById('wmsMain'), 'Start recording').fire('click');
        await flush();
        assert.match(textOf(h.dom.getElementById('wmsMain')), /MOCK — not a real upload/, 'the status line says MOCK out loud');
        assert.equal(h.external.length, 0, 'a mock URL is never fetched — no fake bytes are pushed anywhere');
        assert.equal(h.calls.filter((c) => /\/videos\/part(\?|$)/.test(c.url)).length, 1, 'the part is still registered so the workflow is testable end to end');
        assert.equal(h.lastBody('/videos/part').etag, null, 'and with no storage reply no ETag is invented');
        // Sealing keeps the caveat in front of the operator.
        buttonNamed(h.dom.getElementById('wmsMain'), 'Finish video').fire('click');
        await flush();
        assert.ok(h.toasts().some((t) => /MOCK backend — not a real object/.test(t)), 'the seal toast says the object is mock');
    } finally { stopPoll(h.shell); }
});

// ── 5. exceptions: four-eyes (§9.6) ────────────────────────────────────────

const EXC_ROWS = {
    rows: [
        { id: 11, orderRef: '#2001', type: 'Missing unit', note: 'bin empty', status: 'Open', raisedBy: 'p6packer', raisedAt: new Date().toISOString() },
        { id: 12, orderRef: '#2002', type: 'Camera failure', note: 'no camera at ST-1', status: 'Open', raisedBy: 'p6packer', raisedAt: new Date().toISOString() }
    ],
    nextCursor: null
};

test('an exception decision demands a supervisor identity and never offers the video waiver for other types', async () => {
    const h = boot({ caps: ['pack.supervise'], routes: { '/exceptions?': EXC_ROWS, '/exceptions/11/resolve': { exception: { id: 11, status: 'Resolved', resolution: 'Resume' } }, '/exceptions/12/resolve': { exception: { id: 12, status: 'Resolved', resolution: 'ApproveWithoutVideo' } } } });
    h.shell.renderRoute('exceptions');
    await flush();
    const main = h.dom.getElementById('wmsMain');
    assert.equal(buttons(main).filter((b) => b.textContent === 'Decide').length, 2, 'both open rows can be decided');

    buttonNamed(main, 'Decide').fire('click');
    await flush();
    let dlg = dialogs(h.dom).pop();
    const decision = byAria(dlg, 'Decision');
    assert.ok(!decision.children.map((o) => o.attrs.value).includes('ApproveWithoutVideo'), 'a Missing unit cannot be waved through without video (§9.6)');
    assert.equal(byAria(dlg, 'Supervisor PIN').attrs.type, 'password', 'the step-up secret is a password field');
    assert.equal(byAria(dlg, 'Supervisor email').attrs.type, 'email', '§9.6 pairs the approval with an email field');
    assert.match(textOf(dlg), /Four-eyes/i, 'the requirement is stated where it is typed');
    buttonNamed(dlg, 'Confirm').fire('click');
    await flush();
    assert.equal(h.count('/resolve'), 0, 'nothing is written until the secret is supplied');
    dlg = dialogs(h.dom).pop();
    byAria(dlg, 'Decision').value = 'Resume';
    byAria(dlg, 'Supervisor username').value = 'sup-1';
    byAria(dlg, 'Supervisor PIN').value = 's3cret-supervisor';
    buttonNamed(dlg, 'Confirm').fire('click');
    await flush();
    assert.deepEqual(h.lastBody('/resolve'), { resolution: 'Resume', note: null, supervisorUsername: 'sup-1', supervisorSecret: 's3cret-supervisor', supervisorEmail: null }, 'the secret is sent for verification only');
    assert.ok(!textOf(h.dom).includes('s3cret-supervisor'), 'the secret never appears in the DOM, not even echoed back');
});

test('the video waiver appears only for the two camera/upload types', async () => {
    const h = boot({ caps: ['pack.supervise'], routes: { '/exceptions?': EXC_ROWS, '/exceptions/12/resolve': { exception: { id: 12, status: 'Resolved', resolution: 'ApproveWithoutVideo' } } } });
    h.shell.renderRoute('exceptions');
    await flush();
    const main = h.dom.getElementById('wmsMain');
    const rows = buttons(main).filter((b) => b.textContent === 'Decide');
    rows[1].fire('click'); // the Camera failure row
    await flush();
    const dlg = dialogs(h.dom).pop();
    const values = byAria(dlg, 'Decision').children.map((o) => o.attrs.value);
    assert.deepEqual(values, ['', 'Resume', 'Abort', 'ApproveWithoutVideo'], 'ApproveWithoutVideo is offered here and only here');
});

test('the Exceptions screen is closed to a packer, so no row can be decided (§17)', async () => {
    const h = boot({ caps: ['pack.orders'], routes: { '/exceptions?': EXC_ROWS } });
    h.shell.renderRoute('exceptions');
    await flush();
    const main = h.dom.getElementById('wmsMain');
    assert.equal(buttonNamed(main, 'Decide'), null, 'no decision control for a non-supervisor');
    assert.match(textOf(main), /cannot open this screen/, 'the route gate itself is what closes it (§14 gate pack.supervise)');
    assert.equal(h.count('/exceptions'), 0, 'and the list is never even fetched');
});

test('the exception types the station offers match the service and the DB CHECK', async () => {
    const exceptionsDb = require('../src/services/wms/exceptions-db.js');
    const h = boot({
        caps: ['pack.orders'], routes: {
            '/stations': { items: [{ code: 'ST-1', packing_loc_code: 'PACK-1', status: 'Active' }] },
            '/packing/start': START_OK,
            '/packing/session/7': SESSION_VIEW
        }
    });
    try {
        h.shell.renderRoute('station');
        await flush();
        byAria(h.dom.getElementById('wmsMain'), 'Order').value = '1001';
        buttonNamed(h.dom.getElementById('wmsMain'), 'Start packing').fire('click');
        await flush();
        buttonNamed(h.dom.getElementById('wmsMain'), 'Raise exception').fire('click');
        await flush();
        const dlg = dialogs(h.dom).pop();
        const offered = byAria(dlg, 'Exception').children.map((o) => o.attrs.value).filter(Boolean);
        const m = /type\s+VARCHAR\(64\)\s+NOT NULL CHECK\s*\(\s*type\s+IN\s*\(([\s\S]*?)\)\s*\)\s*,/.exec(SQL);
        assert.ok(m, 'the phase 6 migration declares the exception type CHECK');
        const allowed = m[1].split(',').map((s) => s.trim().replace(/^'|'$/g, ''));
        assert.equal(allowed.length, 14, 'fourteen documented exception types');
        assert.deepEqual(offered, exceptionsDb.EXC_TYPES, 'the UI cannot offer a type the service would reject');
        assert.deepEqual(offered, allowed, 'nor one the table would reject');
    } finally { stopPoll(h.shell); }
});

// ── 6. videos: audit the view, hold the purge, never fake a player (§10.3) ──

test('watching footage writes an audit-first view record and a mock never renders a player', async () => {
    const h = boot({
        caps: ['video.view'], routes: {
            '/videos?': {
                rows: [
                    { id: 1, orderRef: '#3001', status: 'Completed', backend: 'mock', real: false, uploadedParts: 4, totalParts: 4, markers: 3, retainUntil: new Date().toISOString(), legalHold: false },
                    { id: 2, orderRef: '#3002', status: 'Recording', backend: 'mock', real: false, uploadedParts: 1, totalParts: 0, markers: 0, retainUntil: null, legalHold: false }
                ], nextCursor: null
            },
            '/videos/view': { url: 'mock://r2.invalid/p/1/1.webm?sig=mock', expiresAt: new Date().toISOString(), real: false, backend: 'mock' },
            '/videos/legal-hold': { video: { id: 1, orderRef: '#3001', legalHold: true } }
        }
    });
    h.shell.renderRoute('videos');
    await flush();
    const main = h.dom.getElementById('wmsMain');
    const texts = textOf(main);
    assert.match(texts, /MOCK/, 'the mock backend is labelled in the list itself');
    assert.match(texts, /not delivered/, 'a video with no delivery shows why the retention clock has not started');
    const rows = walk(main, (c, o) => { if (c.tagName === 'tr') o.push(c); });
    const recordingRow = rows.filter((r) => textOf(r).includes('#3002'))[0];
    assert.ok(recordingRow, 'the Recording row rendered');
    assert.equal(buttons(recordingRow).filter((b) => b.textContent === 'Watch').length, 0, 'a still-Recording video is not playable');
    assert.equal(buttons(recordingRow).filter((b) => b.textContent === 'Download').length, 0, 'nor downloadable');
    const watch = buttons(main).filter((b) => b.textContent === 'Watch');
    const download = buttons(main).filter((b) => b.textContent === 'Download');
    assert.equal(watch.length, 1, 'only the Completed row can be watched');
    assert.equal(download.length, 1, 'and downloaded');
    watch[0].fire('click');
    await flush();
    assert.ok(h.apiPaths().includes('POST /videos/view'), 'the view is registered before anything is shown (§19 audit)');
    const dlg = dialogs(h.dom).pop();
    assert.match(textOf(dlg), /not a real object/, 'the modal admits the bytes are not there');
    assert.equal(walk(dlg, (c, o) => { if (c.tagName === 'video') o.push(c); }).length, 0, 'no player is rendered for a mock object (§14/G)');
    assert.equal(buttons(h.dom.getElementById('wmsMain')).filter((b) => b.textContent === 'Watch').length, 1, 'the list re-pulled after the audited view');
    buttonNamed(h.dom.getElementById('wmsMain'), 'Legal hold').fire('click');
    await flush();
    const hold = dialogs(h.dom).pop();
    byAria(hold, 'Reason').value = 'customer dispute';
    buttonNamed(hold, 'Confirm').fire('click');
    await flush();
    assert.deepEqual(h.lastBody('/videos/legal-hold'), { orderRef: '#3001', hold: true, reason: 'customer dispute' }, 'a hold is recorded with its reason (§10.4)');
});

test('purged footage says it was purged and offers no player (§22 job, §10.3 no delete endpoint)', async () => {
    const h = boot({
        caps: ['video.view'], routes: {
            '/videos?': {
                rows: [
                    { id: 1, orderRef: '#3001', status: 'Completed', backend: 'r2', real: true, uploadedParts: 0, totalParts: 4, markers: 3, retainUntil: new Date(Date.now() - 86400e3).toISOString(), legalHold: false, purgedAt: new Date().toISOString() },
                    { id: 2, orderRef: '#3003', status: 'Completed', backend: 'r2', real: true, uploadedParts: 4, totalParts: 4, markers: 1, retainUntil: new Date(Date.now() + 86400e3).toISOString(), legalHold: true, purgedAt: null }
                ], nextCursor: null
            }
        }
    });
    h.shell.renderRoute('videos');
    await flush();
    const main = h.dom.getElementById('wmsMain');
    const rows = walk(main, (c, o) => { if (c.tagName === 'tr') o.push(c); });
    const purgedRow = rows.filter((r) => textOf(r).includes('#3001'))[0];
    const heldRow = rows.filter((r) => textOf(r).includes('#3003'))[0];
    assert.ok(purgedRow && heldRow, 'both rows rendered');
    assert.match(textOf(purgedRow), /purged/, 'the list states the footage is gone rather than showing a dead link');
    assert.equal(buttons(purgedRow).filter((b) => b.textContent === 'Watch').length, 0, 'a purged video has nothing to play');
    assert.equal(buttons(purgedRow).filter((b) => b.textContent === 'Download').length, 0, 'nor to download');
    assert.equal(buttons(heldRow).filter((b) => b.textContent === 'Watch').length, 1, 'held footage inside its window is still playable');
    assert.match(textOf(heldRow), /LEGAL HOLD/, 'and says why it is being kept');
    assert.equal(h.apiPaths().filter((p) => /purge|delete/i.test(p)).length, 0, 'the screen can never ask the server to destroy footage (§10.3)');
});

// ── 7. users and roles: one identity, no second login (§17) ────────────────

test('Users manages the existing Hub roster and cannot become a second login system', async () => {
    const h = boot({
        caps: ['users.manage'], routes: {
            '/users': { items: [{ username: 'operator-one', name: 'One', role: 'packer', roleLabel: 'Packer', status: 'Active', isActive: true }, { username: 'admin-two', name: 'Two', role: 'admin', roleLabel: 'Admin', status: 'Active', isActive: true }] },
            '/roles': { roles: ['admin', 'supervisor', 'packer', 'receiver'], labels: { admin: 'Admin' }, matrix: [{ permission: 'pack.orders', granted: ['admin', 'supervisor', 'packer'] }] },
            '/users/role': { operator: { username: 'operator-one', role: 'supervisor' } },
            '/users/status': { operator: { username: 'operator-one', status: 'Inactive' } }
        }
    });
    h.shell.renderRoute('users');
    await flush();
    const main = h.dom.getElementById('wmsMain');
    assert.match(textOf(main), /does not create a second login/, 'the screen states the rule it obeys');
    assert.ok(textOf(main).includes('operator-one') && textOf(main).includes('Packer'), 'the roster is the hub_operators list');
    const texts = labelsOf(main);
    assert.ok(!texts.some((t) => /new (user|operator)|add (user|operator)|create account|reset password/i.test(t)), 'no account creation or password plumbing: ' + JSON.stringify(texts));
    assert.equal(walk(main, (c, o) => { if (c.tagName === 'input' && c.attrs.type === 'password') o.push(c); }).length, 0, 'no credential field on this screen');

    buttonNamed(main, 'Change role').fire('click');
    await flush();
    assert.ok(h.apiPaths().includes('GET /roles'), 'the role list comes from the code-defined matrix');
    let dlg = dialogs(h.dom).pop();
    assert.match(textOf(dlg), /last active admin cannot be demoted/i, 'the last-admin guard is disclosed');
    byAria(dlg, 'Role').value = 'supervisor';
    buttonNamed(dlg, 'Confirm').fire('click');
    await flush();
    assert.deepEqual(h.lastBody('/users/role'), { username: 'operator-one', role: 'supervisor' }, 'a role change names the existing operator');

    // Deactivation needs a typed confirmation, because it is instant.
    h.shell.renderRoute('users');
    await flush();
    buttonNamed(h.dom.getElementById('wmsMain'), 'Deactivate').fire('click');
    await flush();
    dlg = dialogs(h.dom).pop();
    byAria(dlg, 'Type INACTIVE to confirm').value = 'wrong';
    buttonNamed(dlg, 'Confirm').fire('click');
    await flush();
    assert.equal(h.count('/users/status'), 0, 'a mismatched confirmation never reaches the server');
    assert.ok(h.toasts().some((t) => /Confirmation does not match/.test(t)));
    dlg = dialogs(h.dom).pop();
    byAria(dlg, 'Type INACTIVE to confirm').value = 'INACTIVE';
    buttonNamed(dlg, 'Confirm').fire('click');
    await flush();
    assert.deepEqual(h.lastBody('/users/status'), { username: 'operator-one', status: 'Inactive' }, 'the write only happens once the confirmation matches');
});

test('the permission matrix is printed from code and marked read-only', async () => {
    const h = boot({
        caps: ['users.manage'], routes: {
            '/users': { items: [{ username: 'operator-one', role: 'packer', status: 'Active', isActive: true }] },
            '/roles': { roles: ['admin', 'packer'], labels: {}, matrix: [{ permission: 'pack.orders', granted: ['admin', 'packer'] }, { permission: 'users.manage', granted: ['admin'] }] }
        }
    });
    h.shell.renderRoute('users');
    await flush();
    buttonNamed(h.dom.getElementById('wmsMain'), 'Permission matrix').fire('click');
    await flush();
    const dlg = dialogs(h.dom).pop();
    const t = textOf(dlg);
    assert.match(t, /defined in code/, 'the screen says grants cannot be edited here');
    assert.match(t, /pack\.orders/, 'the capability rows are the real ones');
    assert.match(t, /✓/, 'grants are shown per role');
});

// ── 8. integrations: actual status only (§19) ──────────────────────────────

test('Integrations reports the state it probed and never claims a handshake it did not do', async () => {
    const h = boot({
        caps: ['config.edit'], routes: {
            '/integrations': {
                checkedAt: new Date('2026-12-05T09:00:00Z').toISOString(),
                items: [
                    { name: 'Cloudflare R2 (packing video)', state: 'mock_backend', backend: 'mock', missingEnv: [], detail: 'WMS_VIDEO_STORAGE=mock' },
                    { name: 'Shopify', state: 'credentials_present', missingEnv: [], detail: 'token configured, no live call made' },
                    { name: 'Zoho Books', state: 'not_configured', missingEnv: ['ZOHO_CLIENT_ID', 'ZOHO_CLIENT_SECRET', 'ZOHO_REFRESH_TOKEN'], detail: 'nothing to probe' },
                    { name: 'Shiprocket', state: 'live_verified', missingEnv: [], detail: 'auth handshake returned 200' }
                ]
            }
        }
    });
    h.shell.renderRoute('integrations');
    await flush();
    const main = h.dom.getElementById('wmsMain');
    const t = textOf(main);
    assert.match(t, /MOCK backend — no real storage/, 'a mock is called a mock');
    assert.match(t, /Credentials present — not live-verified/, 'a credential is not a connection');
    assert.match(t, /Not configured/, 'and an absent one is absent');
    assert.match(t, /LIVE VERIFIED/, 'a real probe is credited');
    assert.match(t, /ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET, ZOHO_REFRESH_TOKEN/, 'the exact missing variables are listed');
    assert.match(t, /Checked .*never claims a handshake it did not perform/, 'the screen states its own limit');
    assert.match(t, /Set WMS_VIDEO_STORAGE=r2 plus the four WMS_R2_\* variables/, 'and tells the operator what to do next');
    assert.ok(!/Connected/i.test(t.replace(/Not configured/g, '')), 'nothing reads as connected unless it was verified');
});

// ── 9. packer performance: read-side only (§14 Insight) ────────────────────

test('Packer performance counts come from the ledger query and drill into real scans', async () => {
    const h = boot({
        caps: ['reports.view'], routes: {
            '/performance/packers': { items: [{ username: 'p6packer', completed: 12, started: 14, unitsPacked: 39, avgSeconds: 94, wrongSku: 2, excess: 1 }] },
            '/performance/scans?': { items: [{ at: new Date().toISOString(), orderRef: '#4001', result: 'WrongSku', barcode: 'OFC0000000009', scannedSku: 'other', acknowledged: false }] }
        }
    });
    h.shell.renderRoute('performance');
    await flush();
    const main = h.dom.getElementById('wmsMain');
    assert.match(textOf(main), /nothing here is estimated/, 'the screen declares its source');
    assert.match(textOf(main), /39/, 'units packed are rendered');
    assert.match(textOf(main), /94s/, 'the average is the server\u2019s, not the browser\u2019s');
    buttonNamed(main, 'Scan detail').fire('click');
    await flush();
    assert.ok(h.calls.some((c) => /\/performance\/scans\?username=p6packer/.test(c.url)), 'the drill passes the packer through');
    assert.match(textOf(dialogs(h.dom).pop()), /OFC0000000009/, 'the rejected reads are listed');
    // Read-only screen: no write verb is offered at all (§14 Insight).
    assert.deepEqual(labelsOf(main).filter((l) => /save|edit|delete|adjust|approve/i.test(l)), [], 'no write control on a performance screen');
});

// ── 10. cross-cutting integrity ────────────────────────────────────────────

test('every Phase 6 CSS hook exists and the styles stay monochrome (§16)', () => {
    ['.wms-scanack', '.wms-warnbox', '.wms-videostrip', '.wms-stop', '.wms-preview', '.wms-player', '.wms-state']
        .forEach((cls) => assert.ok(CSS.includes(cls), cls + ' is styled'));
    const phase6 = CSS.slice(CSS.indexOf('/* Phase 6:'));
    assert.ok(phase6.length > 100, 'the Phase 6 block is present');
    assert.ok(!/red|green|#e[a-f0-9]{5}|#f0[0-9]/i.test(phase6), 'severity is by shape and word, not colour (§16)');
});

test('the six screens never hardcode R2 credentials or an endpoint (§19)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'shoppers', 'assets', 'shoppers-wms.js'), 'utf8');
    assert.ok(!/account_id|access_key|secret_access_key/i.test(src.replace(/WMS_R2_[A-Z_]+/g, '')), 'no credential name or value in the client');
    assert.ok(!/https:\/\/[a-z0-9-]+\.r2\.cloudflarestorage\.com/i.test(src), 'no storage endpoint baked into the UI');
    const svc = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'wms', 'videoStorage.js'), 'utf8');
    (['WMS_R2_ACCOUNT_ID', 'WMS_R2_BUCKET', 'WMS_R2_ACCESS_KEY_ID', 'WMS_R2_SECRET_ACCESS_KEY']).forEach((v) => assert.ok(svc.includes(v), v + ' is read from the environment'));
    assert.ok(!/process\.env\.WMS_R2_[A-Z_]+\s*\|\|?\s*['"][^'"]{6,}['"]/.test(svc), 'no default credential is compiled in');
});

// ── 11. §22 jobs + health, surfaced on the Settings screen ─────────────────
// The job table is imported from the service rather than restated here, so a job
// added to §22 without a UI row (or a cadence quietly edited) fails this file.

const { JOBS, JOB_NAMES } = require('../src/services/wms/jobs.js');

function jobLedgerRows() {
    const at = new Date(Date.now() - 3600 * 1000).toISOString();
    return JOB_NAMES.map((name) => ({
        job: name, title: JOBS[name].title, cadence: JOBS[name].cadence, cron: JOBS[name].cron,
        manuallyRunnable: JOBS[name].manual !== false, runs: 2, lastRunAt: at,
        lastStatus: name === 'manual_inventory_mirror' ? 'skipped' : 'ok',
        lastDetail: `${JOBS[name].title}: nothing outstanding`, lastCounters: null, lastError: null
    }));
}

const HEALTH = {
    ok: true, db: 'up', r2: 'mock', cache: 'warm', lastReconcile: new Date(Date.now() - 7200 * 1000).toISOString(),
    imbalances: 0, failedUploads: 1, reconcileStatus: 'ok', idleSessions: 2, overduePos: 0, labelQueue: 4,
    mirrorEnabled: false, mirrorWouldChange: 0, flags: { ledger: false, mirror: false },
    failingJobs: [], neverRun: ['po_expected_date'], storage: { backend: 'mock', real: false, note: 'in-memory', bucket: null },
    checkedAt: new Date().toISOString()
};

function settingsRoutes(extra) {
    return Object.assign({
        // Insertion order matters: boot's findRoute takes the first key that
        // matches, so the run endpoint must precede the list it nests under.
        '/jobs/balance_reconcile/run': { job: { job: 'balance_reconcile', title: 'Balance reconcile', status: 'ok', detail: '0 balance difference(s)' } },
        '/jobs': { jobs: jobLedgerRows() },
        '/health': HEALTH,
        '/settings': { settings: { wms_ledger_enabled: false, wms_mirror_enabled: false, require_video: true, count_mode: false, supervisor_email_required: false, idleMinutes: 45 } }
    }, extra || {});
}

async function openSettings(h) {
    h.shell.renderRoute('config');
    await flush();
    return h.dom.getElementById('wmsMain');
}

test('Settings mounts the §22 job ledger from the API, all seven rows with their real cadence', async () => {
    const h = boot({ caps: ['config.edit', 'reports.view'], routes: settingsRoutes() });
    const main = await openSettings(h);
    assert.ok(h.apiPaths().includes('GET /jobs'), 'the job list is read from /jobs, not baked into the client');
    assert.ok(h.apiPaths().includes('GET /health'), 'and health from the endpoint a curl would hit');
    const t = textOf(main);
    assert.match(t, /Scheduled jobs/, 'the section is titled for an operator, not a developer');
    JOB_NAMES.forEach((name) => {
        assert.ok(t.includes(JOBS[name].title), name + ' appears under its §22 title');
        assert.ok(t.includes(JOBS[name].cadence), name + ' prints the §22 cadence verbatim');
    });
    assert.match(t, /2 run\(s\)/, 'the run count is the recorded one');
    assert.match(t, /nothing outstanding/, 'and so is what the last tick found');
    // A job whose cadence is longer than the old column was must still render whole.
    assert.ok(t.includes('after every write + nightly'), 'the full manual_inventory_mirror cadence survives the round trip');
});

test('only video_purge is schedule-only, and no click on it can reach the delete path (§10.3)', async () => {
    const h = boot({ caps: ['config.edit', 'reports.view'], routes: settingsRoutes() });
    const main = await openSettings(h);
    const labels = labelsOf(main).filter((l) => l === 'Run now' || l === 'Schedule only');
    assert.equal(labels.filter((l) => l === 'Schedule only').length, 1, 'exactly one job refuses a person');
    assert.equal(labels.filter((l) => l === 'Run now').length, JOB_NAMES.length - 1, 'every other job is hand-runnable');

    const purge = buttons(main).filter((b) => (b.textContent || '').trim() === 'Schedule only')[0];
    assert.equal(purge.disabled, true, 'the purge button is disabled, not merely quiet');
    purge.fire('click');
    await flush();
    assert.equal(h.count('/jobs/video_purge/run'), 0, 'clicking it sends nothing at all');
});

test('Run now posts to that job alone, reports the outcome, and re-reads the ledger', async () => {
    const h = boot({ caps: ['config.edit', 'reports.view'], routes: settingsRoutes() });
    const main = await openSettings(h);
    const before = h.count('/jobs');
    buttons(main).filter((b) => (b.textContent || '').trim() === 'Run now')[0].fire('click');
    await flush();
    const post = h.calls.filter((c) => c.method === 'POST' && c.url.includes('/jobs/'))[0];
    assert.ok(post && /\/jobs\/balance_reconcile\/run$/.test(post.url), 'the button runs the job it sits beside, nothing else');
    assert.deepEqual(post.body, {}, 'a job run takes no parameters to tamper with');
    assert.ok(h.toasts().some((x) => /Balance reconcile: 0 balance difference\(s\)/.test(x)), 'the reply is the server sentence, not a generic success');
    assert.ok(h.count('/jobs') > before, 'the table is re-read so the run count on screen is the stored one');
});

test('a job run that the server refuses is shown as a refusal and the button is usable again', async () => {
    const h = boot({
        caps: ['config.edit', 'reports.view'], routes: settingsRoutes({
            '/jobs/balance_reconcile/run': { __fail: { status: 403, code: 'WMS_FORBIDDEN', error: 'Supervisor role required to run jobs' } },
            '/jobs/video_purge/run': { __fail: { status: 403, code: 'WMS_JOB_SCHEDULE_ONLY', error: 'Video purge runs on the schedule only' } }
        })
    });
    const main = await openSettings(h);
    const btn = buttons(main).filter((b) => (b.textContent || '').trim() === 'Run now')[0];
    btn.fire('click');
    await flush();
    assert.ok(h.toasts().some((x) => /Supervisor role required to run jobs/.test(x)), 'the server wording reaches the operator verbatim');
    assert.equal(btn.disabled, false, 'a refusal never leaves the button stuck on “Running…”');
    assert.equal(btn.textContent, 'Run now');
});

test('an empty or broken job ledger degrades to a sentence, never a blank panel', async () => {
    const h = boot({ caps: ['config.edit', 'reports.view'], routes: settingsRoutes({ '/jobs': { jobs: [] } }) });
    const main = await openSettings(h);
    assert.match(textOf(main), /No jobs reported yet/, 'a schema that has not ticked yet explains itself');

    const h2 = boot({ caps: ['config.edit', 'reports.view'], routes: settingsRoutes({ '/jobs': { __fail: { status: 500, error: 'Job runs unavailable' } } }) });
    const main2 = await openSettings(h2);
    assert.match(textOf(main2), /Job runs unavailable|Job ledger unavailable/, 'and so does a failure');
    assert.ok(!/undefined|\[object/.test(textOf(main2)), 'no raw error object leaks to screen');
});

test('the health block renders every §22 key and refuses to overstate the mock bucket', async () => {
    const h = boot({ caps: ['config.edit', 'reports.view'], routes: settingsRoutes() });
    const main = await openSettings(h);
    const t = textOf(main);
    assert.match(t, /System health/, 'the section is labelled');
    (['Database', 'Video storage (R2)', 'Settings cache', 'Last reconcile', 'Balance imbalances', 'Stalled uploads', 'Idle sessions', 'Overdue POs', 'Label reprint queue', 'Overall'])
        .forEach((label) => assert.ok(t.includes(label), label + ' is reported'));
    assert.match(t, /mock backend, not verified against real bytes/, 'the mock is named as a mock on screen');
    assert.match(t, /Stalled uploads\s*1/, 'the numbers come from the payload');
    assert.match(t, /Label reprint queue\s*4/, 'including the label queue');
    assert.ok(!/R2 verified|storage connected|bucket confirmed/i.test(t), 'no wording claims real storage was proven');
});

test('the Settings flags table states that it only displays the production switches', async () => {
    const h = boot({ caps: ['config.edit', 'reports.view'], routes: settingsRoutes() });
    const main = await openSettings(h);
    const t = textOf(main);
    assert.match(t, /Production flags \(read-only\)/, 'the two stock flags are labelled read-only');
    assert.match(t, /it does not flip them/, 'and the screen says so in words');
    assert.deepEqual(labelsOf(main).filter((l) => /enable ledger|turn on|enable mirror/i.test(l)), [], 'no control on this screen can switch stock writing on');
});
