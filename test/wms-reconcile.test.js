'use strict';

/**
 * WMS Phase 1 — reconciliation (invariant 4) and shadow mode.
 *
 * This module is the evidence for the cutover decision, so the tests care about
 * three things above all:
 *
 *   1. it recomputes from wms_movements and compares — it never fixes anything
 *      silently, and it never opens a transaction to read;
 *   2. shadow mode writes ONLY wms_stock_snapshot. manual_inventory.quantity is
 *      the live number and must be untouched, provable from the statement log;
 *   3. a hostile LIMIT cannot be interpolated into SQL.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const reconcile = require('../src/services/wms/reconcile');
const { createFakePool } = require('./wmsFakeDb');

const SQL = {
    diff: /AS drift/,
    counts: /SELECT \(SELECT COUNT\(\*\) FROM ledger\)::int AS ledger_rows/,
    movements: /SELECT COUNT\(\*\)::int AS total, MAX\(at\) AS last_at FROM wms_movements/,
    shadowTotals: /FROM manual_inventory i/,
    snapshotInsert: /INSERT INTO wms_stock_snapshot/,
    auditInsert: /INSERT INTO wms_audit/,
    divergences: /FROM wms_stock_snapshot WHERE diff_vs_legacy/,
    divergenceTotals: /COUNT\(\*\) FILTER \(WHERE diff_vs_legacy <> 0\)/,
    staleRes: /WHERE r\.state = 'Active'/,
    resTotals: /COUNT\(\*\) FILTER \(WHERE state = 'Active'\)/,
    legacyWrite: /(UPDATE|INSERT INTO|DELETE FROM)\s+manual_inventory/i
};

/**
 * A real Postgres treats an unparseable LIMIT as an error. The fake accepts
 * anything, so an injection attempt has to be caught by asserting on the SQL
 * text that was actually built.
 */
function driftRows(rows) {
    return rows.map((r) => ({
        sku_key: r.skuKey, location_id: r.locationId, bucket: r.bucket,
        ledger_qty: r.ledgerQty, cached_qty: r.cachedQty, drift: r.cachedQty - r.ledgerQty
    }));
}

// ── the ledger check ───────────────────────────────────────────────────────

test('a clean ledger reports ok with no differences', async () => {
    const pool = createFakePool([
        { match: SQL.diff, reply: { rows: [] } },
        { match: SQL.counts, reply: { rows: [{ ledger_rows: 412, cached_rows: 412, difference_count: 0 }] } },
        { match: SQL.movements, reply: { rows: [{ total: 1980, last_at: '2026-12-03T10:00:00.000Z' }] } }
    ]);

    const result = await reconcile.reconcile(pool);

    assert.equal(result.ok, true);
    assert.deepEqual(result.differences, []);
    assert.equal(result.checked.movements, 1980);
    assert.equal(result.checked.lastMovementAt, '2026-12-03T10:00:00.000Z');
});

test('a cached balance that no movement explains is surfaced as drift, never repaired', async () => {
    const pool = createFakePool([
        { match: SQL.diff, reply: { rows: driftRows([{ skuKey: 'o197-black-m', locationId: 1, bucket: 'Sellable', ledgerQty: 18, cachedQty: 20 }]) } },
        { match: SQL.counts, reply: { rows: [{ ledger_rows: 2, cached_rows: 3, difference_count: 1 }] } },
        { match: SQL.movements, reply: { rows: [{ total: 40, last_at: null }] } }
    ]);

    const result = await reconcile.reconcile(pool);

    assert.equal(result.ok, false);
    assert.equal(result.checked.differenceCount, 1);
    assert.deepEqual(result.differences[0], {
        skuKey: 'o197-black-m', locationId: 1, bucket: 'Sellable',
        ledgerQty: 18, cachedQty: 20, drift: 2
    });
    // Invariant 4 says report, do not guess.
    assert.equal(pool.issued(SQL.snapshotInsert), 0);
    assert.equal(pool.issued(/UPDATE wms_stock_balances/), 0);
    assert.equal(pool.issued(/INSERT INTO wms_movements/), 0);
});

test('the drift list is ordered by magnitude so the worst problem is first', () => {
    const query = reconcile.reconcile.toString();
    assert.match(query, /ORDER BY ABS\(COALESCE\(b\.qty, 0\) - COALESCE\(l\.qty, 0\)\) DESC/);
});

test('the recomputation reads both directions of every movement', () => {
    // A one-sided CTE would "find" drift on every transfer.
    assert.match(reconcile.LEDGER_CTE, /to_bucket IS NOT NULL/);
    assert.match(reconcile.LEDGER_CTE, /from_bucket IS NOT NULL/);
    assert.match(reconcile.LEDGER_CTE, /-qty AS delta/);
});

test('reconciliation is read-only: one connection, no transaction, no writes', async () => {
    const pool = createFakePool([
        { match: SQL.diff, reply: { rows: [] } },
        { match: SQL.counts, reply: { rows: [{ ledger_rows: 0, cached_rows: 0, difference_count: 0 }] } },
        { match: SQL.movements, reply: { rows: [{ total: 0, last_at: null }] } }
    ]);
    await reconcile.reconcile(pool);

    assert.equal(pool.issued(/BEGIN/), 0, 'a long read transaction would hold locks against the warehouse');
    assert.equal(pool.issued(SQL.legacyWrite), 0);
    assert.equal(pool.issued(/INSERT|UPDATE|DELETE/), 0);
    assert.equal(pool.state.txDepth, 0);
});

test('a hostile limit cannot be interpolated into the SQL', async () => {
    const pool = createFakePool([
        { match: SQL.diff, reply: { rows: [] } },
        { match: SQL.counts, reply: { rows: [{ ledger_rows: 0, cached_rows: 0, difference_count: 0 }] } },
        { match: SQL.movements, reply: { rows: [{ total: 0, last_at: null }] } }
    ]);
    await reconcile.reconcile(pool, { limit: '5; DROP TABLE wms_movements; --' });

    const query = pool.containing(SQL.diff)[0].sql;
    assert.match(query, /LIMIT 200$/, 'the injection string is discarded, not concatenated');
    assert.doesNotMatch(query, /DROP TABLE/i);
});

test('the difference list is capped so a corrupt table cannot hang the dashboard', async () => {
    const pool = createFakePool([
        { match: SQL.diff, reply: { rows: [] } },
        { match: SQL.counts, reply: { rows: [{ ledger_rows: 0, cached_rows: 0, difference_count: 0 }] } },
        { match: SQL.movements, reply: { rows: [{ total: 0, last_at: null }] } }
    ]);
    await reconcile.reconcile(pool, { limit: 999999 });
    assert.match(pool.containing(SQL.diff)[0].sql, /LIMIT 2000$/);
});

// ── shadow mode ────────────────────────────────────────────────────────────

const SHADOW_ROWS = [
    // Ledger agrees with legacy.
    { sku_key: 'o197-black-m', legacy_quantity: 12, sellable: 20, packing: 4, qc_hold: 3, damaged: 1, reserved: 6 },
    // Ledger says 4 are sellable, the shop says 9. The dangerous direction.
    { sku_key: 'o198-white-l', legacy_quantity: 9, sellable: 8, packing: 0, qc_hold: 0, damaged: 0, reserved: 4 }
];

test('the shadow snapshot compares the derived number with the live one', async () => {
    const pool = createFakePool([
        { match: SQL.shadowTotals, reply: { rows: SHADOW_ROWS } }
    ]);

    const result = await reconcile.computeShadowSnapshot(pool, { defaultBuffer: 2 });

    assert.equal(result.skus, 2);
    assert.equal(result.agreeing, 1);
    assert.equal(result.diverging, 1);

    const first = result.rows[0];
    assert.equal(first.physical, 28, 'Sellable + Packing + QCHold + Damaged');
    assert.equal(first.available, 14, 'Sellable − Reserved');
    assert.equal(first.shopify, 12, 'max(0, Available − Buffer)');
    assert.equal(first.diffVsLegacy, 0, 'this SKU is ready to cut over');

    const second = result.rows[1];
    assert.equal(second.shopify, 2);
    assert.equal(second.diffVsLegacy, -7, 'the shop is advertising seven units the ledger cannot back');
});

test('the Shopify number never dips below zero on a divergence', async () => {
    const pool = createFakePool([
        { match: SQL.shadowTotals, reply: { rows: [{ sku_key: 'o199-navy-s', legacy_quantity: 30, sellable: 2, packing: 0, qc_hold: 0, damaged: 0, reserved: 5 }] } }
    ]);
    const result = await reconcile.computeShadowSnapshot(pool, { defaultBuffer: 2 });
    assert.equal(result.rows[0].shopify, 0);
    assert.equal(result.rows[0].diffVsLegacy, -30);
});

test('shadow mode writes the snapshot table and nothing else that holds stock', async () => {
    const pool = createFakePool([
        { match: SQL.shadowTotals, reply: { rows: SHADOW_ROWS } }
    ]);
    await reconcile.computeShadowSnapshot(pool, { defaultBuffer: 2, actor: 'sarvesh' });

    assert.equal(pool.issued(SQL.snapshotInsert), 2, 'one row per SKU');
    assert.equal(pool.issued(SQL.legacyWrite), 0, 'manual_inventory.quantity is still owned by the legacy code path');
    assert.equal(pool.issued(/INSERT INTO wms_stock_balances/), 0, 'shadow mode must not create balances');
    assert.equal(pool.issued(/INSERT INTO wms_movements/), 0, 'shadow mode must not invent history');
});

test('the snapshot upserts per SKU, so repeated runs do not pile up rows', async () => {
    const pool = createFakePool([
        { match: SQL.shadowTotals, reply: { rows: SHADOW_ROWS } }
    ]);
    await reconcile.computeShadowSnapshot(pool);
    const insert = pool.containing(SQL.snapshotInsert)[0].sql;
    assert.match(insert, /ON CONFLICT \(sku_key\) DO UPDATE SET/);
});

test('a shadow run is one transaction and leaves an audit trail naming the operator', async () => {
    const pool = createFakePool([
        { match: SQL.shadowTotals, reply: { rows: SHADOW_ROWS } }
    ]);
    await reconcile.computeShadowSnapshot(pool, { actor: 'sarvesh' });

    assert.equal(pool.state.connects, 1);
    assert.equal(pool.issued(/BEGIN/), 1);
    assert.equal(pool.issued(/COMMIT/), 1);
    const audit = pool.containing(SQL.auditInsert)[0];
    assert.equal(audit.params[0], 'sarvesh');
    // The action is a SQL literal here, not a bind parameter, so the payload
    // cannot masquerade as a different event.
    assert.match(audit.sql, /'wms\.shadow\.snapshot'/);
    assert.equal(audit.params[1], JSON.stringify({ skus: 2 }));
});

test('if the snapshot write fails, nothing is committed', async () => {
    const pool = createFakePool([
        { match: SQL.shadowTotals, reply: { rows: SHADOW_ROWS } },
        { match: SQL.snapshotInsert, reply: new Error('permission denied for table wms_stock_snapshot') }
    ]);
    await assert.rejects(() => reconcile.computeShadowSnapshot(pool));
    assert.equal(pool.issued(/COMMIT/), 0);
    assert.equal(pool.issued(/ROLLBACK/), 1);
});

// ── the cutover question ───────────────────────────────────────────────────

test('divergences are listed worst-first with a total unit drift', async () => {
    const pool = createFakePool([
        {
            match: SQL.divergences,
            reply: { rows: [{ sku_key: 'o198-white-l', shopify_computed: 2, legacy_quantity: 9, diff_vs_legacy: -7 }] }
        },
        {
            match: SQL.divergenceTotals,
            reply: { rows: [{ skus: 480, diverging: 1, unit_drift: '7', computed_at: '2026-12-03T10:00:00.000Z' }] }
        }
    ]);
    const result = await reconcile.getShadowDivergences(pool);

    assert.equal(result.rows.length, 1);
    assert.equal(result.totals.diverging, 1);
    assert.equal(result.totals.skus, 480);
    assert.match(pool.containing(SQL.divergences)[0].sql, /ORDER BY ABS\(diff_vs_legacy\) DESC/);
    assert.equal(pool.issued(/BEGIN/), 0, 'a read of the evidence is read-only');
});

test('a reservation that outlived its order is reported as a leak', async () => {
    const pool = createFakePool([
        {
            match: SQL.staleRes,
            reply: { rows: [{ sku_key: 'o197-black-m', order_id: 7001, ref: '55622', qty: 4, created_at: '2026-11-28T09:00:00.000Z', state: 'Active' }] }
        },
        { match: SQL.resTotals, reply: { rows: [{ active: 12, closed: 340 }] } }
    ]);

    const result = await reconcile.reconcileReservations(pool, { staleHours: 48 });

    assert.deepEqual(result.stale, [{ skuKey: 'o197-black-m', orderRef: '55622', qty: 4, createdAt: '2026-11-28T09:00:00.000Z' }]);
    assert.deepEqual(result.totals, { active: 12, closed: 340 });
    assert.equal(pool.issued(SQL.legacyWrite), 0);
});

test('the stale window is bounded and passed as a parameter, never concatenated', async () => {
    const pool = createFakePool([
        { match: SQL.staleRes, reply: { rows: [] } },
        { match: SQL.resTotals, reply: { rows: [{ active: 0, closed: 0 }] } }
    ]);
    await reconcile.reconcileReservations(pool, { staleHours: "-1 OR 1=1" });

    const call = pool.containing(SQL.staleRes)[0];
    assert.deepEqual(call.params, ['48'], 'junk falls back to the default and stays in the bind parameter');
    assert.doesNotMatch(call.sql, /-1 OR 1=1/);
});

test('a leaked reservation matters because it silently reduces Available', () => {
    // The reason this report exists, pinned as an assertion so nobody deletes it.
    const sellable = 20;
    const phantom = 4;
    assert.equal(sellable - phantom, 16, 'four phantom units hold four real units off the shop');
});
