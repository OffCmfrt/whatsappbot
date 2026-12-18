'use strict';

/**
 * WMS Phase 4A — the shell, navigation and shared primitives (plan §14–§16).
 *
 * Proven headless against a fake DOM/fetch, exactly like the counts screen test:
 *   • all 24 routes exist in the exact 7-group order the plan mandates
 *   • permission visibility, the catalog.view alias, and empty-group dropping
 *   • deep-link / refresh hash parsing and the default landing route
 *   • the single shared api(): 15 s-guarded fetch, ONE retry that reuses the same
 *     idempotency key, no retry on 4xx, the WMS error envelope unwrapped
 *   • the shell reuses the existing Stock Counts screen and shows an honest
 *     "not available yet" for every unimplemented route (never fabricated data)
 *   • legacy coexistence: setMode shows/hides the eight ICT tabs without touching
 *     their ids/handlers, and the asset pins are all present in index.html.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const Wms = require('../public/shoppers/assets/shoppers-wms.js');
const INDEX = fs.readFileSync(path.join(__dirname, '..', 'public', 'shoppers', 'index.html'), 'utf8');

// ── C. the 24 routes / 7 groups, exact order ───────────────────────────────

test('the plan §14 navigation is complete: 7 groups, 24 routes, in order', () => {
    assert.equal(Wms.ROUTES.length, 24, 'exactly 24 route definitions');
    assert.equal(new Set(Wms.ROUTES.map((r) => r.id)).size, 24, 'route ids are unique');
    assert.equal(new Set(Wms.ROUTES.map((r) => r.group)).size, 7, 'seven navigation groups');
    assert.deepEqual(Wms.GROUP_ORDER, [
        'Overview', 'Catalogue', 'Warehouse', 'Orders and packing', 'Planning', 'Insight', 'Admin'
    ]);
    assert.deepEqual(Wms.ROUTES.map((r) => r.id), [
        'dashboard', 'products', 'labels', 'receiving', 'qc', 'locations', 'transfers', 'counts',
        'adjustments', 'orders', 'exchanges', 'station', 'exceptions', 'videos', 'forecast',
        'purchase-orders', 'manufacturers', 'demand-events', 'reports', 'performance', 'audit',
        'users', 'config', 'integrations'
    ]);
});

test('every route carries the plan §14/§17 permission gate', () => {
    const gates = Object.fromEntries(Wms.ROUTES.map((r) => [r.id, r.gate]));
    assert.equal(gates.dashboard, 'reports.view');
    assert.equal(gates.products, 'catalog.view');
    assert.equal(gates.locations, 'any');
    assert.equal(gates.counts, 'count.run');
    assert.equal(gates.station, 'pack.orders');
    assert.equal(gates.exceptions, 'pack.supervise');
    assert.equal(gates.audit, 'audit.view');
    assert.equal(gates.users, 'users.manage');
    assert.equal(gates.config, 'config.edit');
    assert.equal(gates.integrations, 'config.edit');
});

// ── D. permission model ────────────────────────────────────────────────────

test('can(): any, the catalog.view alias, and direct checks (§14)', () => {
    assert.equal(Wms.can([], 'any'), true, 'any gate is open to every signed-in operator');
    assert.equal(Wms.can(['reports.view'], 'catalog.view'), true, 'catalog.view is shorthand for reports.view');
    assert.equal(Wms.can(['labels.print'], 'catalog.view'), true, '...or labels.print');
    assert.equal(Wms.can(['catalog.edit'], 'catalog.view'), true, '...or catalog.edit');
    assert.equal(Wms.can([], 'catalog.view'), false, 'no alias capability → hidden');
    assert.equal(Wms.can(['count.run'], 'count.run'), true);
    assert.equal(Wms.can(['count.run'], 'pack.orders'), false);
});

test('the sidebar shows only implemented+permitted routes and drops an empty group (§14/G)', () => {
    // Phase 6 completed the last six screens, so every §14 route is now live —
    // but "live" still means PERMITTED. A role only ever sees the screens its
    // verbs open, and a group with nothing visible disappears entirely.
    assert.equal(Wms.ROUTES.filter((r) => r.implemented).length, 24, 'all 24 screens exist after Phase 6');
    // A receiver (count.run only) sees Locations + Stock counts under Warehouse,
    // plus the always-open Orders screens — and NONE of the packing screens, whose
    // verbs (pack.orders / pack.supervise / video.view) a receiver does not hold.
    const groups = Wms.sidebarGroups(['count.run']);
    assert.deepEqual(groups.map((g) => g.group), ['Warehouse', 'Orders and packing']);
    assert.deepEqual(groups[0].routes.map((r) => r.id), ['locations', 'counts']);
    assert.deepEqual(groups[1].routes.map((r) => r.id), ['orders', 'exchanges']);
    // A role holding only audit.view now sees the built Audit log (Phase 5) plus the
    // always-open Locations and Orders screens — nothing else.
    const auditOnly = Wms.sidebarGroups(['audit.view']);
    assert.deepEqual(auditOnly.map((g) => g.group), ['Warehouse', 'Orders and packing', 'Insight']);
    assert.deepEqual(auditOnly[0].routes.map((r) => r.id), ['locations']);
    assert.deepEqual(auditOnly[2].routes.map((r) => r.id), ['audit']);
    // reports.view surfaces the built Dashboard, doubles as the catalog.view alias
    // for Products (§14), carries the always-open Locations screen, and unlocks the
    // whole Insight pair now that Phase 6 built Packer performance on the same gate.
    const viewer = Wms.sidebarGroups(['reports.view']);
    assert.deepEqual(viewer.map((g) => g.group), ['Overview', 'Catalogue', 'Warehouse', 'Orders and packing', 'Insight']);
    assert.deepEqual(viewer[0].routes.map((r) => r.id), ['dashboard']);
    assert.deepEqual(viewer[1].routes.map((r) => r.id), ['products']);
    assert.deepEqual(viewer[2].routes.map((r) => r.id), ['locations']);
    assert.deepEqual(viewer[4].routes.map((r) => r.id), ['reports', 'performance']);
    // A packer (pack.orders) gains exactly the Packing station and nothing else —
    // exception decisions need pack.supervise and footage needs video.view (§17).
    const packer = Wms.sidebarGroups(['pack.orders']);
    assert.deepEqual(packer.map((g) => g.group), ['Warehouse', 'Orders and packing']);
    assert.deepEqual(packer[1].routes.map((r) => r.id), ['orders', 'exchanges', 'station']);
});

test('a route that is registered but not implemented stays out of the sidebar (§14/G mechanism)', () => {
    // The mechanism must keep working for any future phase, so it is proven here
    // by flagging a real route off and restoring it — never by leaving a screen
    // unimplemented.
    const route = Wms.ROUTE_BY_ID.integrations;
    const was = route.implemented;
    try {
        route.implemented = false;
        const admin = Wms.sidebarGroups(['config.edit']);
        const adminGroup = admin.filter((g) => g.group === 'Admin')[0];
        assert.ok(adminGroup, 'the Admin group survives on the Settings screen');
        assert.deepEqual(adminGroup.routes.map((r) => r.id), ['config'], 'the unimplemented screen is hidden');
        assert.deepEqual(Wms.sidebarGroups([]).map((g) => g.group), ['Warehouse', 'Orders and packing'], 'a group with nothing visible is dropped');
    } finally {
        route.implemented = was;
    }
    assert.deepEqual(Wms.sidebarGroups(['config.edit']).filter((g) => g.group === 'Admin')[0].routes.map((r) => r.id), ['config', 'integrations'], 'restoring the flag brings it back');
});

test('capsFromMatrix derives capabilities from the live /permissions/matrix (§ reuse, no new auth)', () => {
    const matrix = [
        { permission: 'count.run', granted: ['receiver', 'admin'] },
        { permission: 'reports.view', granted: ['viewer', 'admin'] },
        { permission: 'pack.orders', granted: ['packer'] }
    ];
    assert.deepEqual(Wms.capsFromMatrix(matrix, 'receiver'), ['count.run']);
    assert.deepEqual(Wms.capsFromMatrix(matrix, 'viewer'), ['reports.view']);
    assert.deepEqual(Wms.capsFromMatrix(matrix, 'ghost'), [], 'an unknown role holds nothing');
});

// ── deep links / refresh ───────────────────────────────────────────────────

test('parseHash resolves known routes and ignores junk; default lands on a visible route', () => {
    assert.equal(Wms.parseHash('#/counts'), 'counts');
    assert.equal(Wms.parseHash('#/counts?x=1'), 'counts', 'a query string still routes to the screen');
    assert.equal(Wms.parseHash('/dashboard'), 'dashboard');
    assert.equal(Wms.parseHash('#/made-up'), null);
    assert.equal(Wms.parseHash(''), null);
    // With only count.run the Warehouse group leads and Locations (gate 'any')
    // precedes Stock counts in the plan order, so a receiver now lands on Locations.
    assert.equal(Wms.defaultRouteId(['count.run']), 'locations', 'the always-visible Locations screen leads the Warehouse group');
    // With no capabilities at all the 'any' screens still show, so the bare landing
    // route is the first of them (Locations), never a blank screen.
    assert.equal(Wms.defaultRouteId([]), 'locations');
});

// ── shared api() ───────────────────────────────────────────────────────────

function makeShell(fetchImpl, opts) {
    return Wms.createWms(Object.assign({
        fetch: fetchImpl,
        storage: { getItem: () => 'test-token' },
        document: null, location: { hash: '' }
    }, opts || {}));
}

test('api() sends bearer auth and an idempotency key only on writes', async () => {
    let seen = null;
    const shell = makeShell((url, init) => {
        seen = { url, init };
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, hello: 1 }) });
    });
    const res = await shell.api('/skus', { method: 'POST', body: { a: 1 } });
    assert.equal(res.hello, 1);
    assert.equal(seen.url, '/api/admin/wms/skus', 'all views hit the /api/admin/wms base');
    assert.equal(seen.init.headers['Authorization'], 'Bearer test-token');
    assert.match(seen.init.headers['Idempotency-Key'], /^[0-9a-f-]{36}$/, 'a write carries a generated idempotency key');
});

test('api() retries a transient failure exactly once with the SAME idempotency key (§19)', async () => {
    const keys = [];
    let n = 0;
    const shell = makeShell((url, init) => {
        n += 1;
        keys.push(init.headers['Idempotency-Key']);
        if (n === 1) return Promise.reject(new Error('network down')); // transient
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, ok: true }) });
    });
    const res = await shell.api('/ledger/move', { method: 'POST', body: {} });
    assert.equal(res.ok, true);
    assert.equal(n, 2, 'one retry, no more');
    assert.equal(keys[0], keys[1], 'the retry reuses the exact idempotency key so a double-post cannot count twice');
});

test('api() does NOT retry a 403 and unwraps the WMS error envelope', async () => {
    let n = 0;
    const shell = makeShell(() => {
        n += 1;
        return Promise.resolve({
            ok: false, status: 403,
            json: () => Promise.resolve({ success: false, error: 'Your WMS role (Packer) may not perform "count.approve".', code: 'WMS_FORBIDDEN' })
        });
    });
    await assert.rejects(() => shell.api('/counts/1/approve', { method: 'POST', body: {} }), (err) => {
        assert.equal(err.status, 403);
        assert.equal(err.code, 'WMS_FORBIDDEN', 'the machine code survives to the screen');
        assert.match(err.message, /may not perform/, 'the human message is surfaced verbatim');
        return true;
    });
    assert.equal(n, 1, 'a permission refusal is terminal, never retried');
});

// ── E. DOM rendering (fake document) ───────────────────────────────────────

function makeEl(tag) {
    const node = {
        tagName: tag, attrs: {}, children: [], parentNode: null, _text: '',
        _ev: {}, style: {}, hidden: false, nodeType: 1,
        setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'hidden') this.hidden = (v !== 'false'); },
        getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
        removeAttribute(k) { delete this.attrs[k]; },
        appendChild(c) { c.parentNode = this; this.children.push(c); return c; },
        removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; },
        addEventListener(t, fn) { (this._ev[t] = this._ev[t] || []).push(fn); },
        fire(t, ev) { (this._ev[t] || []).forEach((fn) => fn(ev || {})); },
        showModal() { this._opened = true; },
        close() { this._opened = false; },
        querySelector() { return null; },
        get textContent() { return this._text; },
        set textContent(v) { this._text = v; if (v === '') this.children = []; }
    };
    return node;
}
function find(el, pred) {
    for (const c of el.children) { if (pred(c)) return c; const hit = find(c, pred); if (hit) return hit; }
    return null;
}

function makeDom(ids) {
    const reg = {};
    (ids || []).forEach((id) => { const el = makeEl('div'); el.attrs.id = id; reg[id] = el; });
    const body = makeEl('body');
    return {
        body,
        hidden: false,
        createElement: makeEl,
        getElementById: (id) => reg[id] || null,
        _reg: reg
    };
}

test('the shell reuses the existing Stock Counts screen with the shared api injected (Phase 4 F)', async () => {
    let mountArgs = null;
    const WmsCounts = { mount: (container, deps) => { mountArgs = deps; return Promise.resolve({}); } };
    const dom = makeDom(['wmsSidebar', 'wmsMain']);
    const shell = Wms.createWms({
        document: dom, location: { hash: '' }, storage: { getItem: () => 'tok' },
        fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, me: { wmsRole: 'receiver' }, matrix: [{ permission: 'count.run', granted: ['receiver'] }] }) }),
        WmsCounts
    });
    shell.state.caps = ['count.run'];
    shell.renderRoute('counts');
    assert.ok(mountArgs, 'mount() was called — the shell hosts the real screen, not a stub');
    assert.equal(typeof mountArgs.api, 'function', 'the shared api() helper is handed to the screen');
    assert.equal(mountArgs.document, dom, 'the screen renders into the shell document');
});

test('an unimplemented route shows "not available yet" and never fake data (§14/G)', () => {
    const dom = makeDom(['wmsSidebar', 'wmsMain']);
    const shell = Wms.createWms({ document: dom, location: { hash: '' }, fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true }) }) });
    // Phase 6 built every §14 screen, so the guard is proven by temporarily
    // unregistering one: a permitted route whose screen does not exist yet must
    // read "not available yet" rather than render fabricated operational data.
    const route = Wms.ROUTE_BY_ID.station;
    const was = route.implemented;
    shell.state.caps = ['pack.orders', 'reports.view', 'catalog.view'];
    try {
        route.implemented = false;
        shell.renderRoute('station');
        const main = dom.getElementById('wmsMain');
        assert.match(main.children[0].children.map((c) => c.textContent).join(' '), /not available yet|later WMS phase/i);
    } finally {
        route.implemented = was;
        if (shell.state._poll && shell.state._poll.stop) shell.state._poll.stop();
        shell.state._poll = null;
    }
});

test('barcode labels renders the §14 three tabs and prints through the existing APIs (Phase 2 UI closeout)', async () => {
    const dom = makeDom(['wmsSidebar', 'wmsMain']);
    const urls = [];
    const R = (b) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(b) });
    const shell = Wms.createWms({
        document: dom, location: { hash: '' }, storage: { getItem: () => 'tok' },
        fetch: (url) => {
            urls.push(url);
            if (/\/skus\?limit=50/.test(url)) return R({ success: true, items: [{ skuKey: 'o197-black-m', productName: 'O197', size: 'M' }] });
            if (/\/skus\/[^/]+\/barcode/.test(url)) return R({ success: true, active: { value: 'OFC0000000420' }, history: [{ value: 'OFC0000000420', status: 'Active' }] });
            if (/\/labels\/prints/.test(url)) return R({ success: true, prints: [{ id: 9, at: new Date().toISOString(), actor: 'sam', kind: 'sku', sku_key: 'o197-black-m', barcode_value: 'OFC0000000420', copies: 2, reason: 'reprint' }] });
            if (/\/locations/.test(url)) return R({ success: true, items: [{ code: 'R01-S01', name: 'Rack 1', kind: 'Storage', barcode: 'LOC-R01-S01' }, { code: 'PACK-1', name: 'Pack', kind: 'Working', barcode: null }] });
            if (/\/labels\/print/.test(url)) return R({ success: true, kind: 'sku', zpl: '^XA^XZ' });
            return R({ success: true });
        }
    });
    shell.state.caps = ['labels.print'];
    shell.renderRoute('labels');
    await flush(); await flush();
    const main = dom.getElementById('wmsMain');
    // Exactly the three plan tabs, in order — not an unavailable placeholder.
    assert.deepEqual(textOf(main, /\bwms-tab\b/), ['SKU labels', 'Location labels', 'Print log']);
    assert.ok(!/Phase 2 UI closeout/i.test((function w(n) { return (n._text || '') + (n.children || []).map(w).join(' '); })(main)), 'the gap message is gone (§F closeout)');
    // Tab 1 loads real SKUs through the shared api().
    assert.ok(urls.some((u) => /\/skus\?limit=50/.test(u)) && find(main, (n) => n.textContent === 'o197-black-m'), 'SKU labels tab lists real SKUs');
    // Location tab: existing locations only; one without a barcode cannot be printed.
    find(main, (n) => n.attrs && n.attrs['data-tab'] === 'location').fire('click');
    await flush(); await flush();
    assert.ok(urls.some((u) => /\/locations/.test(u)) && find(dom.getElementById('wmsMain'), (n) => n.textContent === 'R01-S01'), 'location labels reuse existing locations');
    // Print log tab reads /labels/prints and surfaces the recorded reason.
    find(dom.getElementById('wmsMain'), (n) => n.attrs && n.attrs['data-tab'] === 'history').fire('click');
    await flush(); await flush();
    assert.ok(urls.some((u) => /\/labels\/prints\?limit=50/.test(u) && !/offset/i.test(u)), 'print log pages by limit, never OFFSET (§E)');
    assert.equal(shell.state._labels.tab, 'history');
    assert.ok(find(dom.getElementById('wmsMain'), (n) => n.textContent === 'reprint'), 'the reprint reason shows');
});

test('a role without labels.print cannot open the barcode labels screen (§D gate)', () => {
    const dom = makeDom(['wmsSidebar', 'wmsMain']);
    const shell = Wms.createWms({ document: dom, location: { hash: '' }, fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true }) }) });
    shell.state.caps = ['count.run']; // a receiver-like role WITHOUT labels.print
    shell.renderRoute('labels');
    const main = dom.getElementById('wmsMain');
    assert.match(main.children[0].children.map((c) => c.textContent).join(' '), /cannot open this screen|role/i);
});

test('a permitted-less deep link is refused in the shell too (defence in depth, §17)', () => {
    const dom = makeDom(['wmsSidebar', 'wmsMain']);
    const shell = Wms.createWms({ document: dom, location: { hash: '' }, fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true }) }) });
    shell.state.caps = ['pack.orders']; // a packer: no count.run
    shell.renderRoute('counts');
    const main = dom.getElementById('wmsMain');
    assert.match(main.children[0].children.map((c) => c.textContent).join(' '), /cannot open this screen|role/i);
});

test('buildSidebar renders only visible links for the role', () => {
    const dom = makeDom(['wmsSidebar', 'wmsMain']);
    const shell = Wms.createWms({ document: dom, location: { hash: '' }, fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true }) }) });
    shell.buildSidebar(['count.run']);
    const aside = dom.getElementById('wmsSidebar');
    const countsLink = find(aside, (n) => n.attrs && n.attrs['data-route'] === 'counts');
    assert.ok(countsLink, 'the one implemented+permitted screen is listed');
    const dashboardLink = find(aside, (n) => n.attrs && n.attrs['data-route'] === 'dashboard');
    assert.equal(dashboardLink, null, 'unimplemented screens are absent from the sidebar');
});

test('setMode shows/hides the legacy eight tabs without altering them (legacy access path)', () => {
    const dom = makeDom(['wmsApp', 'wmsSidebar', 'wmsMain', 'ictTabs', 'ictMain', 'ictStatusLine', 'ictFooter', 'wmsToggle']);
    const shell = Wms.createWms({
        document: dom, location: { hash: '' },
        fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, me: { wmsRole: 'viewer' }, matrix: [] }) })
    });
    shell.setMode('wms');
    assert.equal(dom.getElementById('wmsApp').hidden, false, 'the WMS shell is shown');
    assert.equal(dom.getElementById('ictMain').style.display, 'none', 'legacy content is hidden while WMS is open');
    assert.equal(dom.getElementById('wmsToggle').textContent, 'Legacy Inventory Control Tower',
        'while WMS is open the toggle offers the rollback path by its §5 name');
    shell.setMode('legacy');
    assert.equal(dom.getElementById('wmsApp').hidden, true, 'returning to legacy re-mounts the tabs view');
    assert.notEqual(dom.getElementById('ictMain').style.display, 'none', 'legacy content shows again');
});

test('setMode reveals the hidden #inventoryView on a deep-link restore (refresh fix, §2)', () => {
    const dom = makeDom(['wmsApp', 'wmsSidebar', 'wmsMain', 'inventoryView', 'inventoryBtn']);
    let opened = 0;
    const win = { showInventoryView() { opened += 1; dom.getElementById('inventoryView').style.display = 'block'; } };
    const shell = Wms.createWms({
        document: dom, window: win, location: { hash: '' },
        fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, me: { wmsRole: 'viewer' }, matrix: [] }) })
    });
    shell.setMode('legacy');
    assert.equal(opened, 0, 'legacy mode never opens the inventory view');
    shell.setMode('wms');
    assert.equal(opened, 1, 'entering WMS reveals the host inventory view so a restored shell is visible (§2 deep link)');
    shell.setMode('wms');
    assert.equal(opened, 1, 'an already-open view is not reopened');
});

test('navigate() highlights the clicked route, not the previous one (off-by-one regression, §5)', () => {
    const dom = makeDom(['wmsSidebar', 'wmsMain']);
    const shell = Wms.createWms({ document: dom, location: { hash: '' }, fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) }) });
    shell.state.caps = ['count.run']; // sees Locations (any) + Stock counts
    shell.state.routeId = 'locations';
    shell.buildSidebar(shell.state.caps);   // Locations active first
    shell.navigate('counts');               // then jump to Stock counts
    const aside = dom.getElementById('wmsSidebar');
    const countsLink = find(aside, (n) => n.attrs && n.attrs['data-route'] === 'counts');
    const locLink = find(aside, (n) => n.attrs && n.attrs['data-route'] === 'locations');
    assert.match(countsLink.attrs.class, /is-active/, 'the newly opened screen is the highlighted one');
    assert.ok(!/is-active/.test(locLink.attrs.class), 'the previous screen is no longer highlighted');
    assert.equal(shell.state.routeId, 'counts');
});

test('tbl renders rows or an explanatory empty state (§16.4)', () => {
    const dom = makeDom(['wmsMain']);
    const shell = Wms.createWms({ document: dom, fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) }) });
    const empty = shell.tbl([{ key: 'a', label: 'A' }], [], { empty: 'Forecasts appear once SKUs exist.' });
    assert.match(find(empty, (n) => n.attrs && /wms-empty/.test(n.attrs.class || '')).textContent, /Forecasts appear once SKUs exist/);
    const filled = shell.tbl([{ key: 'sku', label: 'SKU' }, { key: 'qty', label: 'Qty', align: 'right' }], [{ sku: 'o197-black-m', qty: 4 }], {});
    assert.ok(find(filled, (n) => n.textContent === 'o197-black-m'), 'a row cell renders the value');
});

// ── I.12 asset pins + I.6 legacy preserved in the shipped markup ────────────

test('index.html pins the WMS assets and keeps the eight legacy tabs intact', () => {
    assert.match(INDEX, /shoppers-wms\.css\?v=/, 'the theme is loaded with a version pin');
    assert.match(INDEX, /shoppers-wms\.js\?v=/, 'the shell is loaded with a version pin');
    assert.match(INDEX, /shoppers-wms-scanner\.js\?v=/, 'the scanner module is pinned');
    assert.match(INDEX, /shoppers-wms-counts\.js\?v=/, 'the reused count screen is pinned');
    // css loads AFTER the hub css so equal-specificity wins (§16).
    assert.ok(INDEX.indexOf('shoppers-hub.css') < INDEX.indexOf('shoppers-wms.css'), 'wms theme loads after the hub theme');
    // the shell DOM is present.
    assert.match(INDEX, /id="wmsApp"/);
    assert.match(INDEX, /id="wmsToggle"/);
    assert.match(INDEX, /id="wmsSidebar"/);
    // the legacy eight tabs are untouched.
    const tabs = (INDEX.match(/class="ict-tab[ "]/g) || []).length;
    assert.equal(tabs, 8, 'all eight Inventory Control tabs remain mounted');
    assert.match(INDEX, /id="ictTabs"/);
    assert.match(INDEX, /id="ictMain"/);
});

// ── Phase 4B screens: dashboard + products render real data via the shared api ──

function flush() { return new Promise((r) => setTimeout(r, 0)); }
function collectClass(root, re, out) {
    out = out || [];
    if (root.attrs && re.test(root.attrs.class || '')) out.push(root);
    (root.children || []).forEach((c) => collectClass(c, re, out));
    return out;
}
function textOf(root, re) {
    return collectClass(root, re).map((n) => n.textContent);
}

test('dashboard screen renders ledger numbers and shows n/a (never a fake zero) for sourceless tiles (§I.8/§H)', async () => {
    const snapshot = {
        success: true, generatedAt: new Date().toISOString(),
        position: {
            uniqueSkus: { value: 3, unavailable: false }, sellable: { value: 12, unavailable: false },
            physicalUnits: { value: 15, unavailable: false }, inPacking: { value: 1, unavailable: false },
            qcHold: { value: 0, unavailable: false },
            availableToSell: { value: 9, unavailable: false }, reserved: { value: 3, unavailable: false },
            damaged: { value: 2, unavailable: false, bad: true },
            inventoryValueAtCost: { value: null, unavailable: true, note: 'no cost' },
            pendingInward: { value: null, unavailable: true, note: 'no PO table' }
        },
        flow: { packedToday: { value: 7, unavailable: false }, packingNow: { value: null, unavailable: true, note: 'p5' } },
        panels: {
            lowAndOut: [{ skuKey: 'a-m', available: 5, reorderLevel: 5 }, { skuKey: 'b-l', available: 0, reorderLevel: 4 }],
            ledgerCheck: { available: true, clean: true, movements: 42 }
        }
    };
    const dom = makeDom(['wmsSidebar', 'wmsMain']);
    let dashHits = 0;
    const shell = Wms.createWms({
        document: dom, location: { hash: '' }, storage: { getItem: () => 'tok' },
        fetch: (url) => {
            if (/\/dashboard/.test(url)) { dashHits += 1; return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(snapshot) }); }
            return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true }) });
        }
    });
    shell.state.caps = ['reports.view'];
    shell.renderRoute('dashboard');
    await flush(); await flush();
    const main = dom.getElementById('wmsMain');
    // Tear the live poll down up front so a later assertion failure cannot leak a
    // 30 s timer into the rest of the suite (the DOM is already rendered).
    if (shell.state._poll && shell.state._poll.stop) shell.state._poll.stop();
    assert.ok(dashHits >= 1, 'the dashboard hit the /dashboard endpoint through the shared api()');
    // §2 four-bucket band leads, then the §14.1 Position and Flow strips.
    assert.deepEqual(textOf(main, /wms-strip-title/), ['Stock buckets', 'Position', 'Flow · today']);
    // The four buckets are prominent cards showing the real figures (not the strip tiles).
    const bucketNames = textOf(main, /wms-bucket-name/);
    assert.deepEqual(bucketNames, ['Sellable', 'Packing', 'QC Hold', 'Damaged'], 'the four approved buckets, QC Hold spelled out (§2)');
    const bucketValues = textOf(main, /wms-bucket-value/);
    assert.deepEqual(bucketValues, ['12', '1', '0', '2'], 'each bucket card shows its real quantity');
    // A real ledger number is shown, not a placeholder.
    const kpiValues = textOf(main, /ict-kpi-value/);
    assert.ok(kpiValues.includes('12'), 'sellable 12 renders as a real figure');
    assert.ok(kpiValues.includes('7'), 'packed today 7 renders');
    // Sourceless tiles read n/a with a "not yet supported" label — never a 0 (§H).
    assert.ok(kpiValues.includes('n/a'), 'unavailable tiles render n/a');
    const labels = textOf(main, /ict-kpi-label/).join(' ');
    assert.match(labels, /Inventory value at cost — not yet supported/);
    // §14.1 requires a Short-orders panel; with no source it states so honestly.
    assert.match(textOf(main, /wms-panels h4|ict-card h4/).join(' ') + ' ' + (function t(n){return (n._text||'')+(n.children||[]).map(t).join(' ');})(main), /Short orders/);
    // Ledger-check footer states the clean result with the real movement count.
    const allText = []; (function walk(n) { if (n._text) allText.push(n._text); (n.children || []).forEach(walk); })(main);
    assert.match(allText.join(' '), /Clean[\s\S]*42[\s\S]*movements/);
    // Navigating away clears the stored poll handle.
    shell.renderRoute('labels');
    assert.equal(shell.state._poll, null, 'leaving the dashboard tears down its poll');
});

// ── §2/§4 dashboard drill-downs ─────────────────────────────────────────────

test('parseHash keeps the route id while parseHashQuery recovers the drill-down filter (§2)', () => {
    assert.equal(Wms.parseHash('#/exceptions?status=Open'), 'exceptions');
    assert.deepEqual(Wms.parseHashQuery('#/exceptions?status=Open'), { status: 'Open' });
    assert.deepEqual(Wms.parseHashQuery('#/products'), {}, 'no query is an empty filter set');
    assert.deepEqual(Wms.parseHashQuery('#/orders?status=pending&search=a+m'), { status: 'pending', search: 'a m' }, 'a plus decodes to a space');
});

test('navigate() carries a filter into the hash and the target screen sends it to the API (§2)', async () => {
    const dom = makeDom(['wmsSidebar', 'wmsMain']);
    const loc = { hash: '' };
    const urls = [];
    const shell = Wms.createWms({
        document: dom, location: loc, storage: { getItem: () => 'tok' },
        fetch: (u) => { urls.push(u); return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, rows: [], nextCursor: null }) }); }
    });
    shell.state.caps = ['adjustment.request'];
    shell.navigate('adjustments', { state: 'Pending' });
    assert.equal(loc.hash, '#/adjustments?state=Pending', 'route + filter land in the URL hash');
    assert.equal(shell.state.routeId, 'adjustments');
    assert.deepEqual(shell.state.routeQuery, { state: 'Pending' }, 'the active filter is recorded');
    const adj = find(dom.getElementById('wmsSidebar'), (n) => n.attrs && n.attrs['data-route'] === 'adjustments');
    assert.match(adj.attrs.class, /is-active/, 'the sidebar highlights the drilled screen (§5)');
    await flush(); await flush();
    assert.ok(urls.some((u) => /\/adjustments\?/.test(u) && /state=Pending/.test(u)), 'the seeded filter is applied to the list request (§2 records match)');
    // A filter-only change re-renders; a repeat does not double fire.
    const before = urls.length;
    shell.navigate('adjustments', { state: 'Pending' });
    await flush(); await flush();
    assert.ok(urls.length > before, 're-navigating still reloads the list (no stale rows)');
});

test('a Back/Forward hashchange re-renders the screen; the listener binds to window, not Location (§2)', async () => {
    const dom = makeDom(['wmsSidebar', 'wmsMain']);
    const loc = { hash: '#/products' };            // deep link the operator landed on
    const handlers = {};
    const win = { addEventListener: (t, fn) => { (handlers[t] = handlers[t] || []).push(fn); } };
    const matrix = [{ permission: 'reports.view', granted: ['admin'] }, { permission: 'catalog.view', granted: ['admin'] }];
    const shell = Wms.createWms({
        document: dom, window: win, location: loc, storage: { getItem: () => 'tok' },
        fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, me: { wmsRole: 'admin' }, matrix }) })
    });
    await shell.boot();
    assert.ok(handlers.hashchange && handlers.hashchange.length,
        'hashchange binds on the window (a Location is not an EventTarget, so binding location.addEventListener was silently a no-op)');
    // A Back to #/dashboard must re-render, not merely change the URL.
    loc.hash = '#/dashboard';
    handlers.hashchange.forEach((fn) => fn());
    await flush(); await flush();
    assert.equal(shell.state.routeId, 'dashboard', 'the Back event drove a re-render to the dashboard route');
    assert.ok(shell.state.booted, 'boot completed once, listener kept idempotent');
});

test('the Sellable bucket card is a clickable drill-down into Products; a gated bucket is not (§2/§17)', async () => {
    const snapshot = {
        success: true, generatedAt: new Date().toISOString(),
        position: {
            sellable: { value: 12, unavailable: false }, inPacking: { value: 1, unavailable: false },
            qcHold: { value: 0, unavailable: false }, damaged: { value: 2, unavailable: false }
        },
        flow: {}, panels: { lowAndOut: [], ledgerCheck: { available: true, clean: true, movements: 1 } }
    };
    const dom = makeDom(['wmsSidebar', 'wmsMain']);
    const loc = { hash: '' };
    const shell = Wms.createWms({
        document: dom, location: loc, storage: { getItem: () => 'tok' },
        fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(snapshot) })
    });
    shell.state.caps = ['reports.view', 'catalog.edit']; // no qc.decide
    shell.renderRoute('dashboard');
    await flush(); await flush();
    if (shell.state._poll && shell.state._poll.stop) shell.state._poll.stop();
    const sell = find(dom.getElementById('wmsMain'), (n) => n.attrs && /wms-bucket-card/.test(n.attrs.class || '') && n.attrs['data-nav'] === 'products');
    assert.ok(sell, 'the Sellable bucket is a link pointing at Products');
    sell.fire('click');
    assert.equal(loc.hash, '#/products', 'clicking the bucket updates the hash');
    assert.equal(shell.state.routeId, 'products');
    const prod = find(dom.getElementById('wmsSidebar'), (n) => n.attrs && n.attrs['data-route'] === 'products');
    assert.match(prod.attrs.class, /is-active/, 'Products is highlighted after the drill-down (§5)');
    // QC Hold / Damaged point at the QC screen, which this role cannot open → not links.
    const qc = find(dom.getElementById('wmsMain'), (n) => n.attrs && /wms-bucket-card/.test(n.attrs.class || '') && n.attrs['data-nav'] === 'qc');
    assert.equal(qc, null, 'a bucket whose destination the role cannot open is not a link (§17)');
});

test('products screen uses cursor pagination (appends, never OFFSET) and a Load more control (§I.11)', async () => {
    const dom = makeDom(['wmsSidebar', 'wmsMain']);
    const urls = [];
    const page1 = { success: true, items: [{ skuKey: 'a-m', productName: 'Alpha', size: 'M', buckets: { Sellable: 8 }, reserved: 3, available: 5 }, { skuKey: 'b-l', productName: 'Beta', size: 'L', buckets: { Sellable: 0 }, reserved: 0, available: 0 }], nextCursor: 'b-l' };
    const page2 = { success: true, items: [{ skuKey: 'c-s', productName: 'Gamma', size: 'S', buckets: { Sellable: 4 }, reserved: 0, available: 4 }], nextCursor: null };
    const shell = Wms.createWms({
        document: dom, location: { hash: '' }, storage: { getItem: () => 'tok' },
        fetch: (url) => {
            urls.push(url);
            const body = /cursor=/.test(url) ? page2 : page1;
            return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
        }
    });
    shell.state.caps = ['catalog.edit'];
    shell.renderRoute('products');
    await flush(); await flush();
    assert.ok(urls[0].includes('/skus?limit=50') && !/offset/i.test(urls[0]), 'first page requests no offset');
    assert.ok(urls[0].includes('limit=50'), 'the page size is fixed via limit');
    let main = dom.getElementById('wmsMain');
    assert.ok(find(main, (n) => n.textContent === 'a-m') && find(main, (n) => n.textContent === 'b-l'), 'first page rows are on screen');
    const more = find(dom.getElementById('wmsMain'), (n) => n.attrs && /ict-btn/.test(n.attrs.class || '') && n.textContent === 'Load more');
    assert.ok(more, 'a Load more button appears while a nextCursor is returned');
    more.fire('click');
    await flush(); await flush();
    assert.ok(urls[1] && /cursor=b-l/.test(urls[1]), 'the next page requests by cursor, not offset (§I.11)');
    assert.ok(!/offset/i.test(urls[1]), 'no OFFSET anywhere');
    main = dom.getElementById('wmsMain');
    // page 1 rows remain AND page 2 appended (cursor pagination accumulates).
    assert.ok(find(main, (n) => n.textContent === 'a-m'), 'earlier rows are preserved');
    assert.ok(find(main, (n) => n.textContent === 'c-s'), 'the next page appended without a reload');
    assert.equal(find(main, (n) => n.textContent === 'Load more'), null, 'the control disappears once nextCursor is null');
});

test('orders screen is open to every operator (any gate) and pages by cursor (§C/D/E)', async () => {
    const dom = makeDom(['wmsSidebar', 'wmsMain']);
    const urls = [];
    const page1 = { success: true, rows: [{ orderId: 'OFC-1001', name: 'Asha', status: 'confirmed', orderTotal: 1999, createdAt: new Date().toISOString() }, { orderId: 'OFC-1002', name: 'Bilal', status: 'pending', orderTotal: null, createdAt: new Date().toISOString() }], nextCursor: '16|OFC-1002' };
    const page2 = { success: true, rows: [{ orderId: 'OFC-1003', name: 'Chen', status: 'confirmed', orderTotal: 500, createdAt: new Date().toISOString() }], nextCursor: null };
    const shell = Wms.createWms({
        document: dom, location: { hash: '' }, storage: { getItem: () => 'tok' },
        fetch: (url) => {
            urls.push(url);
            const body = /cursor=/.test(url) ? page2 : page1;
            return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
        }
    });
    shell.state.caps = []; // even a capability-less operator may open Orders (gate 'any')
    shell.renderRoute('orders');
    await flush(); await flush();
    assert.ok(urls[0].includes('/orders?limit=50') && !/offset/i.test(urls[0]), 'orders list requests with cursor pagination, no offset');
    const main = dom.getElementById('wmsMain');
    assert.ok(find(main, (n) => n.textContent === 'OFC-1001'), 'a live order row renders');
    assert.ok(find(main, (n) => n.textContent === '₹1,999'), 'the order total renders as money');
    assert.ok(find(main, (n) => n.textContent === '—'), 'a null total renders an em dash, not a fabricated 0 (§H)');
    const more = find(main, (n) => n.attrs && /ict-btn/.test(n.attrs.class || '') && n.textContent === 'Load more');
    assert.ok(more, 'Load more shows while a nextCursor exists');
    more.fire('click');
    await flush(); await flush();
    assert.ok(/cursor=16%7COFC-1002|cursor=16\|OFC-1002/.test(urls[1]), 'page two carries the opaque cursor');
    assert.ok(find(dom.getElementById('wmsMain'), (n) => n.textContent === 'OFC-1003'), 'page two appended');
});

test('exchanges screen renders dispatch rows from the live table via the shared api (§E)', async () => {
    const dom = makeDom(['wmsSidebar', 'wmsMain']);
    const urls = [];
    const shell = Wms.createWms({
        document: dom, location: { hash: '' }, storage: { getItem: () => 'tok' },
        fetch: (url) => {
            urls.push(url);
            return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, rows: [{ id: '5', requestId: 'REQ-9', orderId: 'OFC-2001', carrier: 'delhivery', status: 'pickup_booked', awb: '42007', batch: '2026-12-05 · delhivery', labelState: 'ready' }], nextCursor: null }) });
        }
    });
    shell.state.caps = [];
    shell.renderRoute('exchanges');
    await flush(); await flush();
    assert.ok(urls[0].includes('/exchanges?'), 'the exchanges screen hits /exchanges through the shared api()');
    const main = dom.getElementById('wmsMain');
    assert.ok(find(main, (n) => n.textContent === 'REQ-9') && find(main, (n) => n.textContent === '42007'), 'dispatch request + AWB render');
    assert.equal(find(main, (n) => n.textContent === 'Load more'), null, 'no Load more when nextCursor is null');
});

test('forecast screen renders ledger-backed Available/Physical and gates planning until Phase 5 (§E/H)', async () => {
    const dom = makeDom(['wmsSidebar', 'wmsMain']);
    const urls = [];
    const shell = Wms.createWms({
        document: dom, location: { hash: '' }, storage: { getItem: () => 'tok' },
        fetch: (url) => {
            urls.push(url);
            return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({
                success: true, planningAvailable: false,
                reason: 'The demand series is imported in Phase 5.',
                rows: [{ skuKey: 'o197-black-m', productName: 'O197', available: 5, physical: 7, onOrder: null, dailyDemand: null, suggested: null, flag: null }],
                nextCursor: null
            }) });
        }
    });
    shell.state.caps = ['forecast.edit'];
    shell.renderRoute('forecast');
    await flush(); await flush();
    assert.ok(urls[0].includes('/forecast?limit=50') && !/offset/i.test(urls[0]), 'forecast pages by cursor, never OFFSET (§E)');
    const main = dom.getElementById('wmsMain');
    assert.ok(find(main, (n) => n.textContent === 'o197-black-m'), 'the SKU renders');
    assert.ok(find(main, (n) => n.textContent === '5') && find(main, (n) => n.textContent === '7'), 'Available/Physical are real ledger numbers');
    assert.ok(find(main, (n) => n.textContent === '—'), 'the un-sourced suggested figure reads an em dash, not a fabricated 0 (§H)');
    assert.match(shell.state._forecast.reason, /demand series is imported in Phase 5/, 'the pending reason surfaces');
    assert.equal(shell.state._forecast.planning, false);
});

test('reports screen builds a data-backed report and exports the same rows shown (§I.10)', async () => {
    const dom = makeDom(['wmsSidebar', 'wmsMain']);
    const urls = [];
    const R = (b) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(b) });
    const shell = Wms.createWms({
        document: dom, location: { hash: '' }, storage: { getItem: () => 'tok' },
        fetch: (url) => {
            urls.push(url);
            if (/\/reports\/sales-velocity/.test(url)) return R({ success: true, available: false, reason: 'Requires sales history (Phase 5).' });
            if (/\/reports\/current-inventory/.test(url)) return R({ success: true, available: true, name: 'Current inventory', columns: [{ key: 'skuKey', label: 'SKU' }, { key: 'available', label: 'Available', align: 'right' }], rows: [{ skuKey: 'a-m', available: 5 }, { skuKey: 'b-l', available: 0 }], totalRows: 2, generatedAt: new Date().toISOString() });
            if (/\/reports$/.test(url)) return R({ success: true, reports: [{ slug: 'current-inventory', label: 'Current inventory', group: 'Position', available: true }, { slug: 'sales-velocity', label: 'Sales velocity', group: 'Planning', available: false }] });
            return R({ success: true });
        }
    });
    shell.state.caps = ['reports.view'];
    shell.renderRoute('reports');
    await flush(); await flush(); await flush();
    assert.ok(urls.some((u) => /\/reports$/.test(u)), 'the screen first loads the report catalogue');
    const rep = shell.state._report;
    assert.ok(rep && rep.slug === 'current-inventory', 'the first available report is built');
    assert.equal(rep.csv, 'SKU,Available\na-m,5\nb-l,0', 'CSV holds exactly the on-screen rows/values (§I.10)');
    const main = dom.getElementById('wmsMain');
    assert.ok(find(main, (n) => n.textContent === 'a-m') && find(main, (n) => n.textContent === '5'), 'the report table renders the live rows');
    assert.ok(find(main, (n) => n.textContent === 'Export CSV') && find(main, (n) => n.textContent === 'Print'), 'export and print controls are present');
    // A Phase 5/6 report reads "not yet supported", never an empty fabricated table (§H).
    const picker = find(main, (n) => n.tagName === 'select');
    picker.value = 'sales-velocity'; picker.fire('change');
    await flush(); await flush();
    assert.equal(shell.state._report, null, 'an unavailable report stores no rows');
    assert.ok(find(dom.getElementById('wmsMain'), (n) => n.textContent === 'Not yet supported'), 'the unavailable panel shows');
});

test('settings screen displays the §18 values and production flags read-only (§H: no write UI)', async () => {
    const dom = makeDom(['wmsSidebar', 'wmsMain']);
    const urls = [];
    const shell = Wms.createWms({
        document: dom, location: { hash: '' }, storage: { getItem: () => 'tok' },
        fetch: (url) => {
            urls.push(url);
            return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, settings: { default_buffer: 2, scan_debounce_ms: 800, lead_time_days: 8, sigma_window_days: 60, wms_ledger_enabled: false, wms_mirror_enabled: false }, defaults: {} }) });
        }
    });
    shell.state.caps = ['config.edit'];
    shell.renderRoute('config');
    await flush(); await flush();
    assert.ok(urls[0].includes('/settings'), 'settings reads the existing /settings endpoint (no new auth)');
    const main = dom.getElementById('wmsMain');
    const allText = []; (function walk(n) { if (n._text) allText.push(n._text); (n.children || []).forEach(walk); })(main);
    const joined = allText.join(' ');
    assert.match(joined, /Default Shopify buffer/);
    assert.ok(find(main, (n) => n.textContent === '2'), 'the buffer value renders');
    assert.match(joined, /Production flags \(read-only\)/, 'flags are labelled read-only');
    assert.equal(find(main, (n) => n.tagName === 'input'), null, 'Phase 4 settings is display-only — no write fields (§H)');
    // Named, not counted: Phase 6 also displays the video gate, count mode and the
    // supervisor-email switch, so a raw "exactly two Off" would break on intent.
    // What must never change is that no flag on this screen claims production is live.
    assert.equal(allText.filter((t) => t === 'WMS ledger enabled' || t === 'Shadow mirror enabled').length, 2, 'both production flags are listed');
    assert.ok(!allText.includes('Enabled'), 'neither production flag reads Enabled — this build has not cut over (§H)');
});

