'use strict';

/**
 * WMS §7 — the Stock Counting screen logic, unit-tested headless.
 *
 * The screen's job is to render the count honestly and to enforce the two-panel
 * rule at the edge. These tests cover the pure helpers (the numbers that decide
 * anything) and a mount() driven through a minimal DOM + fake API so the
 * shelf-before-unit ordering and the blind/ghost/recount display rules are proven
 * as behaviour, not comments. No real browser or network is involved.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const WmsCounts = require('../public/shoppers/assets/shoppers-wms-counts.js');
const Scanner = require('../public/shoppers/assets/shoppers-wms-scanner.js');

// ── pure helpers ───────────────────────────────────────────────────────────

test('final is the recount when one exists, otherwise the count (§7.3)', () => {
    assert.equal(WmsCounts.finalQty({ counted: 5, recount: null }), 5);
    assert.equal(WmsCounts.finalQty({ counted: 5, recount: 4 }), 4, 'a recount corrects without erasing the count');
    assert.equal(WmsCounts.finalQty({ counted: 5, recount: 0 }), 0, 'a recount of zero is still a recount');
});

test('blind suppresses the system figure only while the count is open (§7.3)', () => {
    assert.equal(WmsCounts.revealsExpected({ state: 'Open', blind: true }), false);
    assert.equal(WmsCounts.revealsExpected({ state: 'Open', blind: false }), true);
    assert.equal(WmsCounts.revealsExpected({ state: 'Submitted', blind: true }), true);
    assert.equal(WmsCounts.revealsExpected({ state: 'Approved', blind: true }), true);
});

test('an open blind build shows counts only — no expected, no difference, no ghosts', () => {
    const rows = WmsCounts.buildRows(
        { state: 'Open', blind: true, kind: 'Cycle' },
        [{ skuKey: 'a', locationId: 1, counted: 2, recount: null, expected: 5 }],
        [{ skuKey: 'z', locationId: 1, expected: 3 }]
    );
    assert.equal(rows.length, 1, 'ghosts are withheld until the count leaves Open');
    assert.equal('expected' in rows[0], false, 'the system number is hidden while blind');
    assert.equal('difference' in rows[0], false);
});

test('a submitted cycle reveals differences and surfaces ghost rows (§7.3)', () => {
    const rows = WmsCounts.buildRows(
        { state: 'Submitted', blind: true, kind: 'Cycle' },
        [{ skuKey: 'a', locationId: 1, counted: 2, recount: null, expected: 5 }],
        [{ skuKey: 'z', locationId: 1, expected: 3 }]
    );
    const countedRow = rows.find((r) => r.skuKey === 'a');
    assert.equal(countedRow.difference, -3, 'counted 2 against system 5 is a -3 difference');
    const ghost = rows.find((r) => r.skuKey === 'z');
    assert.ok(ghost, 'an uncounted SKU that the system expects appears as a ghost');
    assert.equal(ghost.missing, true);
    assert.equal(ghost.counted, 0);
    assert.equal(ghost.difference, -3);
});

test('a go-live build never invents ghosts — only cycle counts do (§7.3)', () => {
    const rows = WmsCounts.buildRows(
        { state: 'Submitted', blind: false, kind: 'GoLive' },
        [{ skuKey: 'a', locationId: 1, counted: 1, recount: null, expected: 0 }],
        [{ skuKey: 'z', locationId: 1, expected: 3 }]
    );
    assert.equal(rows.length, 1, 'a GoLive opening has no system figure to be missing against');
});

test('the two-panel rule: a shelf sets, a unit needs a shelf first (§7.2)', () => {
    assert.deepEqual(WmsCounts.planScanRead(Scanner.ROUTES.LOCATION, 'LOC-A1', false), { kind: 'shelf', code: 'LOC-A1' });
    assert.deepEqual(WmsCounts.planScanRead(Scanner.ROUTES.SKU, 'OFC0000001234', true), { kind: 'unit', code: 'OFC0000001234' });
    const refused = WmsCounts.planScanRead(Scanner.ROUTES.SKU, 'OFC0000001234', false);
    assert.equal(refused.kind, 'refused');
    assert.match(refused.reason, /shelf/i);
    assert.deepEqual(WmsCounts.planScanRead(Scanner.ROUTES.UNKNOWN, 'nope', true), { kind: 'ignored' });
});

// ── mount() drives the API in the right order ──────────────────────────────

function makeEl(tag) {
    return {
        tagName: tag, attrs: {}, children: [], _text: '',
        setAttribute(k, v) { this.attrs[k] = String(v); },
        getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
        appendChild(c) { this.children.push(c); return c; },
        addEventListener() { },
        set textContent(v) { this._text = v; if (v === '') this.children = []; },
        get textContent() { return this._text; },
        querySelector(sel) {
            const m = /^\[data-role="(.+)"\]$/.exec(sel);
            if (!m) return null;
            const walk = (n) => {
                for (const c of n.children) {
                    if (c.getAttribute && c.getAttribute('data-role') === m[1]) return c;
                    const hit = walk(c);
                    if (hit) return hit;
                }
                return null;
            };
            return walk(this);
        }
    };
}

let clock = 0;
function burst(scanner, code) {
    const base = clock;
    let t = base;
    for (const ch of code) { scanner.press(ch, t); t += 2; }
    scanner.press('Enter', t);
    clock = t + 1000; // step past the debounce window between deliberate reads
}
const drain = () => new Promise((r) => setImmediate(r));

test('mount opens a session and refuses a unit scan before a shelf is set', async () => {
    const calls = [];
    const api = (path, opts) => {
        const method = (opts && opts.method) || 'GET';
        calls.push({ path, method, body: opts && opts.body });
        if (path === '/counts' && method === 'POST') {
            return Promise.resolve({ session: { id: 1, no: 'CNT-00001', kind: 'Cycle', state: 'Open', blind: true } });
        }
        if (path === '/counts/1') {
            return Promise.resolve({ session: { id: 1, no: 'CNT-00001', kind: 'Cycle', state: 'Open', blind: true }, lines: [], ghosts: [] });
        }
        if (path === '/counts/1/shelf') return Promise.resolve({ location: { id: 9, code: 'TST-A' } });
        if (path === '/counts/1/scan') return Promise.resolve({ skuKey: 'o197-black-m', line: { counted: 1 } });
        return Promise.resolve({});
    };
    const container = makeEl('div');
    const res = await WmsCounts.mount(container, { api, document: { createElement: makeEl }, kind: 'Cycle' });
    assert.equal(res.session.no, 'CNT-00001', 'a count session was opened on mount');

    // Scan a unit before any shelf — the edge must refuse and never hit /scan.
    burst(res.scanner, 'OFC0000001234');
    await drain();
    assert.equal(calls.filter((c) => c.path.endsWith('/scan')).length, 0, 'a unit before a shelf is refused at the edge (§7.2)');

    // Set the shelf, then a unit is finally posted.
    burst(res.scanner, 'LOC-TST-A');
    await drain();
    assert.ok(calls.some((c) => c.path.endsWith('/shelf')), 'a shelf read selects the location');
    burst(res.scanner, 'OFC0000001234');
    await drain();
    assert.ok(calls.some((c) => c.path.endsWith('/scan')), 'after a shelf the unit scan reaches the API');
});
