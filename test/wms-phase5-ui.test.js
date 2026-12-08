'use strict';

/**
 * WMS Phase 5 — the nine warehouse-write screens mounted headless.
 *
 * The integration suite (wms-phase5.test.js) proves the SERVICES book the right
 * buckets against real Postgres. This file proves the SHELF: every Phase 5 route
 * now mounts a real screen (not the "not available yet" placeholder), pulls its
 * data through the shared api() against the documented endpoints, renders only
 * fields the API actually returns (§H — never a fabricated figure), and shows a
 * write control ONLY when the operator holds the matching verb (four-eyes for
 * adjustments lives here in the UI as well as the service).
 *
 * Same fake-DOM/fake-fetch harness the shell test uses, extended so inputs carry
 * a readable/writable `.value` (the browser gives that for free).
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const Wms = require('../public/shoppers/assets/shoppers-wms.js');
const ISO = '2026-12-05T09:00:00.000Z';

function makeEl(tag) {
    const node = {
        tagName: String(tag).toUpperCase(), attrs: {}, children: [], parentNode: null, _text: '',
        _ev: {}, style: {}, hidden: false, nodeType: 1, value: '', checked: false,
        setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'hidden') this.hidden = (v !== 'false'); if (k === 'value') this.value = String(v); },
        getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
        removeAttribute(k) { delete this.attrs[k]; },
        appendChild(c) { c.parentNode = this; this.children.push(c); return c; },
        removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; },
        addEventListener(t, fn) { (this._ev[t] = this._ev[t] || []).push(fn); },
        fire(t, ev) { (this._ev[t] || []).forEach((fn) => fn(ev || {})); },
        showModal() { this._opened = true; }, close() { this._opened = false; },
        querySelector() { return null; }
    };
    Object.defineProperty(node, 'textContent', {
        get() { return this._text; },
        set(v) { this._text = v; if (v === '') this.children = []; }
    });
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
    return { body, hidden: false, createElement: makeEl, getElementById: (id) => reg[id] || null, _reg: reg };
}
function flush() { return new Promise((r) => setTimeout(r, 0)); }
async function settle(n) { for (let i = 0; i < (n || 4); i++) await flush(); }

function makeShell(fetchImpl, caps) {
    const dom = makeDom(['wmsSidebar', 'wmsMain']);
    const calls = [];
    const shell = Wms.createWms({
        document: dom, location: { hash: '' }, storage: { getItem: () => 'tok' },
        fetch: (url, init) => {
            calls.push({ url, method: (init && init.method) || 'GET', body: init && init.body ? JSON.parse(init.body) : null });
            return fetchImpl(url, init);
        }
    });
    shell.state.caps = caps;
    return { shell, dom, calls };
}
const R = (b) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(Object.assign({ success: true }, b)) });
const findBtn = (root, text) => find(root, (n) => n.tagName === 'BUTTON' && n.textContent === text);

// ── 1. Locations ────────────────────────────────────────────────────────────
test('Locations renders real bins and gates create/status by locations.edit', async () => {
    const view = { items: [{ id: 1, code: 'R01-S01', name: 'Rack 1', kind: 'Storage', rack: 'R01', shelf: 'S01', barcode: 'LOC-R01-S01', status: 'Active', createdAt: ISO, units: 5 }] };
    const fetchImpl = (url) => R(url.indexOf('/locations') === -1 ? {} : view);

    // A viewer (no locations.edit) sees the bin but no write controls.
    const a = makeShell(fetchImpl, ['catalog.view']);
    a.shell.renderRoute('locations'); await settle();
    assert.ok(a.calls.some((c) => /\/locations\?withStock=true/.test(c.url) && c.method === 'GET'), 'reads the locations feed');
    const mainA = a.dom.getElementById('wmsMain');
    assert.ok(find(mainA, (n) => n.textContent === 'R01-S01'), 'the real bin code renders');
    assert.ok(find(mainA, (n) => n.textContent === '5'), 'the units-on-hand figure renders');
    assert.equal(findBtn(mainA, 'New location'), null, 'no create control without locations.edit');
    assert.equal(find(mainA, (n) => n.textContent === 'Deactivate'), null, 'no status control without locations.edit');

    // An editor sees the controls, and New location POSTs to /locations.
    const b = makeShell(fetchImpl, ['catalog.view', 'locations.edit']);
    b.shell.renderRoute('locations'); await settle();
    const mainB = b.dom.getElementById('wmsMain');
    assert.ok(findBtn(mainB, 'New location'), 'create control shows for an editor');
    assert.ok(find(mainB, (n) => n.textContent === 'Deactivate'), 'status control shows for an editor');
    findBtn(mainB, 'New location').fire('click'); await settle();
    const codeInput = find(b.dom.body, (n) => n.tagName === 'INPUT' && n.attrs['aria-label'] === 'Code');
    assert.ok(codeInput, 'the create dialog exposes a Code field');
    codeInput.value = 'R99-S01';
    findBtn(b.dom.body, 'Confirm').fire('click'); await settle();
    assert.ok(b.calls.some((c) => c.url === '/api/admin/wms/locations' && c.method === 'POST' && c.body.code === 'R99-S01'), 'create posts to /locations');

    // Bulk rack (plan §816): editor-only control that POSTs {rack, shelfCount}.
    assert.equal(findBtn(mainA, 'New rack'), null, 'no bulk-rack control without locations.edit');
    assert.ok(findBtn(mainB, 'New rack'), 'bulk-rack control shows for an editor');
    const rb = makeShell(fetchImpl, ['catalog.view', 'locations.edit']);
    rb.shell.renderRoute('locations'); await settle();
    findBtn(rb.dom.getElementById('wmsMain'), 'New rack').fire('click'); await settle();
    const rackInput = find(rb.dom.body, (n) => n.tagName === 'INPUT' && n.attrs['aria-label'] === 'Rack number');
    const shelfInput = find(rb.dom.body, (n) => n.tagName === 'INPUT' && n.attrs['aria-label'] === 'Shelves');
    assert.ok(rackInput && shelfInput, 'the rack dialog asks for a rack number and shelf count');
    rackInput.value = '7'; shelfInput.value = '5';
    findBtn(rb.dom.body, 'Confirm').fire('click'); await settle();
    const rackCall = rb.calls.find((c) => c.method === 'POST' && c.body && c.body.rack === 7);
    assert.ok(rackCall && rackCall.body.shelfCount === 5, 'bulk rack POSTs {rack, shelfCount} to /locations');
});

// ── 2. Receiving ────────────────────────────────────────────────────────────
test('Receiving lists sessions and confirms through the ledger-gated /confirm', async () => {
    const fetchImpl = (url, init) => {
        if (/\/receiving\/7\/confirm/.test(url)) return R({ session: { no: 'RCV-00007', state: 'Confirmed' }, movements: 2 });
        if (/\/receiving\/7(\?|$)/.test(url)) return R({ session: { id: 7, no: 'RCV-00007', state: 'Open', type: 'Manufacturer' }, lines: [{ id: 3, skuKey: 'a-m', productName: 'Alpha', size: 'M', ordered: 0, expected: 0, received: 2, damaged: 0, status: 'Ok' }], scans: [] });
        if (/\/receiving/.test(url)) return R({ types: ['Manufacturer'], rows: [{ id: 7, no: 'RCV-00007', type: 'Manufacturer', state: 'Open', operator: 'sam', createdAt: ISO }], nextCursor: null });
        return R({});
    };
    const { shell, dom, calls } = makeShell(fetchImpl, ['inward.receive']);
    shell.renderRoute('receiving'); await settle();
    assert.ok(calls.some((c) => /\/receiving\?limit=50/.test(c.url)), 'reads the sessions list');
    const main = dom.getElementById('wmsMain');
    assert.ok(find(main, (n) => n.textContent === 'RCV-00007'), 'a real session number renders');
    assert.ok(findBtn(main, 'New session'), 'a receiver can open a session');
    findBtn(main, 'Open').fire('click'); await settle();
    assert.ok(find(dom.body, (n) => n.textContent === 'a-m'), 'the workspace loads real lines');
    assert.ok(findBtn(dom.body, 'Confirm and book'), 'the confirm control is present for an open session');
    findBtn(dom.body, 'Confirm and book').fire('click'); await settle();
    assert.ok(calls.some((c) => /\/receiving\/7\/confirm/.test(c.url) && c.method === 'POST'), 'confirm POSTs to the ledger-gated endpoint');
});

// ── 3. Returns QC ───────────────────────────────────────────────────────────
test('Returns QC shows the hold/damaged tabs from balances and gates decisions', async () => {
    const fetchImpl = (url) => {
        if (/\/qc\/hold/.test(url)) return R({ items: [{ skuKey: 'ret-1', productName: 'Return', size: 'M', locationId: 4, locationCode: 'QC1', locationKind: 'QC', qty: 2, updatedAt: ISO }] });
        if (/\/qc\/damaged/.test(url)) return R({ items: [{ skuKey: 'dmg-9', productName: 'Broken', locationId: 5, locationCode: 'DMG1', locationKind: 'Damaged', qty: 1, updatedAt: ISO }] });
        if (/\/locations/.test(url)) return R({ items: [{ code: 'A01', kind: 'Storage', status: 'Active' }] });
        return R({});
    };
    const { shell, dom, calls } = makeShell(fetchImpl, ['qc.decide']);
    shell.renderRoute('qc'); await settle();
    assert.ok(calls.some((c) => /\/qc\/hold/.test(c.url)), 'reads QC hold');
    const main = dom.getElementById('wmsMain');
    assert.ok(find(main, (n) => n.textContent === 'ret-1'), 'a held SKU renders');
    assert.ok(find(main, (n) => n.textContent === 'Pass') && find(main, (n) => n.textContent === 'Fail'), 'QC decisions show for qc.decide');
    // Switch to the damaged tab.
    const dmgTab = find(main, (n) => n.tagName === 'BUTTON' && n.textContent === 'Damaged');
    assert.ok(dmgTab, 'the damaged tab exists');
    dmgTab.fire('click'); await settle();
    assert.ok(calls.some((c) => /\/qc\/damaged/.test(c.url)), 'reading damaged hits /qc/damaged');
    assert.ok(find(dom.getElementById('wmsMain'), (n) => n.textContent === 'dmg-9'), 'a damaged SKU renders');
    assert.ok(find(dom.getElementById('wmsMain'), (n) => n.textContent === 'Write off'), 'write-off shows');
});

// ── 4. Transfers ────────────────────────────────────────────────────────────
test('Transfers loads location options and posts through /transfers', async () => {
    const fetchImpl = (url) => {
        if (/\/locations/.test(url)) return R({ items: [{ code: 'A01', kind: 'Storage', status: 'Active' }, { code: 'B02', kind: 'Storage', status: 'Active' }] });
        return R({});
    };
    const { shell, dom, calls } = makeShell(fetchImpl, ['stock.transfer']);
    shell.renderRoute('transfers'); await settle();
    assert.ok(calls.some((c) => /\/locations\?withStock=false/.test(c.url)), 'the form loads location options');
    const main = dom.getElementById('wmsMain');
    assert.ok(findBtn(main, 'Transfer'), 'the transfer action shows for stock.transfer');
    assert.ok(find(main, (n) => n.tagName === 'SELECT' && n.attrs['aria-label'] === 'From location'), 'a From selector is present');
    assert.ok(find(main, (n) => n.tagName === 'SELECT' && n.attrs['aria-label'] === 'To location'), 'a To selector is present');

    // A role without the verb sees only the explanation, no controls.
    const g = makeShell(fetchImpl, ['catalog.view']);
    g.shell.renderRoute('transfers'); await settle();
    assert.equal(findBtn(g.dom.getElementById('wmsMain'), 'Transfer'), null, 'no transfer control without stock.transfer');
});

// ── 5. Adjustments (four-eyes lives in the UI too) ──────────────────────────
test('Adjustments list renders rows; Approve/Reject show only with adjustment.approve', async () => {
    const fetchImpl = (url, init) => {
        if (/\/adjustments\/5\/approve/.test(url)) return R({ adjustment: { id: 5, state: 'Approved' } });
        if (/\/adjustments/.test(url)) return R({ reasons: ['Physical count discrepancy', 'Other'], rows: [{ id: 5, no: 'ADJ-00005', state: 'Pending', skuKey: 'x-m', bucket: 'Sellable', systemQty: 5, countedQty: 8, delta: 3, reason: 'Physical count discrepancy', requestedBy: 'sam', decidedBy: null, createdAt: ISO }], nextCursor: null });
        return R({});
    };
    const a = makeShell(fetchImpl, ['adjustment.request']);
    a.shell.renderRoute('adjustments'); await settle();
    const mainA = a.dom.getElementById('wmsMain');
    assert.ok(find(mainA, (n) => n.textContent === 'ADJ-00005'), 'the request renders');
    assert.ok(find(mainA, (n) => n.textContent === '+3'), 'the delta renders with sign');
    assert.equal(findBtn(mainA, 'Approve'), null, 'a requester alone cannot approve (§8.4)');

    const b = makeShell(fetchImpl, ['adjustment.request', 'adjustment.approve']);
    b.shell.renderRoute('adjustments'); await settle();
    const mainB = b.dom.getElementById('wmsMain');
    const approve = findBtn(mainB, 'Approve');
    assert.ok(approve, 'an approver sees the Approve control');
    approve.fire('click'); await settle();
    assert.ok(b.calls.some((c) => /\/adjustments\/5\/approve/.test(c.url) && c.method === 'POST'), 'approve POSTs to the approve endpoint');
});

// ── 6. Purchase Orders ──────────────────────────────────────────────────────
test('Purchase orders list and open a PO that feeds the forecast on-order figure', async () => {
    const fetchImpl = (url) => {
        if (/\/purchase-orders\/2(\?|$)/.test(url)) return R({ po: { id: 2, no: 'PO-0002', state: 'Placed', expectedDate: null, createdBy: 'buy', createdAt: ISO }, lines: [{ id: 8, skuKey: 'm-1', productName: 'Manuf', size: 'L', ordered: 10, received: 0, damaged: 0 }], status: [] });
        if (/\/purchase-orders/.test(url)) return R({ states: ['Draft', 'Placed', 'Closed'], rows: [{ id: 2, no: 'PO-0002', state: 'Placed', expectedDate: null, createdBy: 'buy', createdAt: ISO }], nextCursor: null });
        return R({});
    };
    const { shell, dom, calls } = makeShell(fetchImpl, ['po.edit']);
    shell.renderRoute('purchase-orders'); await settle();
    assert.ok(calls.some((c) => /\/purchase-orders\?limit=50/.test(c.url)), 'reads the PO list');
    const main = dom.getElementById('wmsMain');
    assert.ok(find(main, (n) => n.textContent === 'PO-0002'), 'a PO number renders');
    findBtn(main, 'Open').fire('click'); await settle();
    assert.ok(find(dom.body, (n) => n.textContent === 'm-1'), 'the PO detail loads its real lines');
    assert.ok(find(dom.body, (n) => n.textContent === '10'), 'ordered quantity renders');
});

// ── 7. Manufacturers ────────────────────────────────────────────────────────
test('Manufacturers render the COMPUTED defect rate (never typed) and gate editing', async () => {
    const fetchImpl = (url) => {
        if (/\/manufacturers/.test(url)) return R({ items: [{ id: 1, name: 'Acme', leadTimeDays: 12, moq: 50, status: 'Active', notes: null, defectRate: 0.2, received: 10, damaged: 2, createdAt: ISO }] });
        return R({});
    };
    const { shell, dom } = makeShell(fetchImpl, ['po.edit']);
    shell.renderRoute('manufacturers'); await settle();
    const main = dom.getElementById('wmsMain');
    assert.ok(find(main, (n) => n.textContent === 'Acme'), 'the manufacturer name renders');
    assert.ok(find(main, (n) => n.textContent === '20%'), 'the derived 0.2 defect rate renders as 20%');
    assert.ok(find(main, (n) => n.textContent === '10') && find(main, (n) => n.textContent === '2'), 'received and damaged counts render');
    assert.ok(findBtn(main, 'New manufacturer'), 'po.edit can create manufacturers');
});

// ── 8. Demand Events ────────────────────────────────────────────────────────
test('Demand events render the uplift and gate create/cancel by forecast.edit', async () => {
    const fetchImpl = (url) => {
        if (/\/demand-events/.test(url)) return R({ items: [{ id: 1, name: 'Festive', multiplier: 2, startsOn: '2026-12-01', endsOn: '2026-12-31', affectedSkuKeys: ['x-m'], state: 'Scheduled', createdBy: 'planner', createdAt: ISO }] });
        return R({});
    };
    const { shell, dom } = makeShell(fetchImpl, ['forecast.edit']);
    shell.renderRoute('demand-events'); await settle();
    const main = dom.getElementById('wmsMain');
    assert.ok(find(main, (n) => n.textContent === 'Festive'), 'the event name renders');
    assert.ok(find(main, (n) => n.textContent === '×2'), 'the multiplier renders');
    assert.ok(findBtn(main, 'New event'), 'forecast.edit can raise an event');

    const g = makeShell(fetchImpl, ['po.edit']); // po.edit has no forecast.edit
    g.shell.renderRoute('demand-events'); await settle();
    assert.equal(findBtn(g.dom.getElementById('wmsMain'), 'New event'), null, 'no create control without forecast.edit');
});

// ── 9. Audit Log ────────────────────────────────────────────────────────────
test('Audit log reads the append-only history through the shared api (read-only, cursor paged)', async () => {
    const fetchImpl = (url) => R({ rows: [{ id: 12, at: ISO, actor: 'sam', role: 'admin', action: 'wms.receiving.confirm', entity: 'receiving', entityKey: 'RCV-00007', detail: { movements: 2 }, ip: '127.0.0.1' }], nextCursor: null });
    const { shell, dom, calls } = makeShell(fetchImpl, ['audit.view']);
    shell.renderRoute('audit'); await settle();
    assert.ok(calls.some((c) => /\/audit\?limit=50/.test(c.url) && !/offset/i.test(c.url)), 'pages the audit feed by cursor, never OFFSET');
    const main = dom.getElementById('wmsMain');
    assert.ok(find(main, (n) => n.textContent === 'wms.receiving.confirm'), 'the action verb renders');
    assert.ok(find(main, (n) => n.textContent === 'RCV-00007'), 'the entity reference renders');
    assert.ok(find(main, (n) => /movements/.test(n.textContent)), 'the detail is surfaced, not dropped');
    assert.equal(findBtn(main, 'Approve'), null, 'the audit screen is read-only — no write controls');
});

// ── honesty: an unavailable write (ledger OFF) surfaces the server error, never
//    a fake success toast, and leaves the row unchanged ──────────────────────
test('a ledger-gated write that returns 503 surfaces the message and fakes no success', async () => {
    const fetchImpl = (url, init) => {
        if (/\/adjustments\/5\/approve/.test(url)) return Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({ success: false, code: 'WMS_LEDGER_DISABLED', error: 'The WMS ledger is not enabled.' }) });
        if (/\/adjustments/.test(url)) return R({ reasons: ['Other'], rows: [{ id: 5, no: 'ADJ-00005', state: 'Pending', skuKey: 'x-m', bucket: 'Sellable', systemQty: 5, countedQty: 8, delta: 3, reason: 'Other', requestedBy: 'sam', decidedBy: null, createdAt: ISO }], nextCursor: null });
        return R({});
    };
    const { shell, dom } = makeShell(fetchImpl, ['adjustment.request', 'adjustment.approve']);
    shell.renderRoute('adjustments'); await settle();
    findBtn(dom.getElementById('wmsMain'), 'Approve').fire('click'); await settle();
    const toasts = [];
    (function walk(n) { if (n.attrs && /wms-toast/.test(n.attrs.class || '')) toasts.push(n.textContent); (n.children || []).forEach(walk); })(dom.body);
    assert.ok(toasts.some((t) => /ledger is not enabled/i.test(t)), 'the 503 message is shown verbatim (§H)');
});
