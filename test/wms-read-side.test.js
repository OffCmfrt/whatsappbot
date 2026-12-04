'use strict';

/**
 * WMS Phase 4B — the Dashboard read side (plan §14.1).
 *
 * Two layers of proof:
 *   1. a fake-database unit run that drives every branch of dashboardSnapshot —
 *      the ledger-derived tiles come back as real numbers, the tiles whose data
 *      source is a Phase 5/6 feature come back `{ unavailable: true }` (NEVER a
 *      fabricated zero, §H), and a satellite table that does not exist yet is
 *      reported unavailable rather than crashing the whole dashboard;
 *   2. a live-Postgres run (skipped unless WMS_TEST_DB_URL is loopback) proving
 *      the aggregate SQL actually executes and reconciles against a real schema.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const readSide = require('../src/services/wms/readSide');

// ── fake pool: route each SQL statement to a canned result ──────────────────

function fakePool(handlers) {
    return {
        connect: async () => ({
            query: async (sql) => {
                for (const h of handlers) {
                    if (h.match.test(sql)) {
                        if (h.throws) throw h.throws;
                        return { rows: h.rows || [], rowCount: (h.rows || []).length };
                    }
                }
                return { rows: [], rowCount: 0 };
            },
            release() {}
        })
    };
}

const CATALOGUE_ROWS = [
    // sku, product, size, reorder, legacy, sellable, packing, qc, damaged, reserved
    { sku_key: 'a-m', product_name: 'Alpha', size: 'M', reorder_level: 5, legacy_quantity: 10, sellable: 8, packing: 1, qc_hold: 0, damaged: 2, reserved: 3 },
    { sku_key: 'b-l', product_name: 'Beta', size: 'L', reorder_level: 4, legacy_quantity: 0, sellable: 0, packing: 0, qc_hold: 0, damaged: 0, reserved: 0 }, // available 0 → stocked out
    { sku_key: 'c-s', product_name: 'Gamma', size: 'S', reorder_level: 6, legacy_quantity: 2, sellable: 4, packing: 0, qc_hold: 0, damaged: 0, reserved: 0 }  // available 4 ≤ reorder 6 → low
];

function standardHandlers() {
    return [
        { match: /FROM manual_inventory i/, rows: CATALOGUE_ROWS },
        { match: /type = 'PACK_COMPLETE'/, rows: [{ n: 7 }] },
        { match: /wms_adjustments WHERE state = 'Pending'/, rows: [{ n: 3 }] },
        { match: /wms_adjustments WHERE created_at::date/, rows: [{ n: 5 }] },
        { match: /COUNT\(DISTINCT order_id\)/, rows: [{ n: 11 }] }
    ];
}

const FAKE_RECONCILE = {
    reconcile: async () => ({
        ok: true, differences: [],
        checked: { ledgerCombinations: 3, cachedRows: 3, differenceCount: 0, movements: 42, lastMovementAt: '2026-12-05T10:00:00Z' }
    })
};

test('dashboardSnapshot derives the position tiles from the buckets (real numbers, not stubs)', async () => {
    const snap = await readSide.dashboardSnapshot(fakePool(standardHandlers()), { reconcile: FAKE_RECONCILE });
    // sellable total = 8+0+4 = 12; reserved 3+0+0 = 3; physical 11+0+4 = 15.
    assert.equal(snap.position.uniqueSkus.value, 3);
    assert.equal(snap.position.sellable.value, 12);
    assert.equal(snap.position.reserved.value, 3);
    assert.equal(snap.position.physicalUnits.value, 15);
    // available-to-sell = (8-3)+(0-0)+(4-0) = 9.
    assert.equal(snap.position.availableToSell.value, 9);
    assert.equal(snap.position.qcHold.value, 0);
    assert.equal(snap.position.damaged.value, 2);
    assert.equal(snap.position.damaged.bad, true, 'a non-zero damaged tile is severe (§14.1)');
});

test('stocked-out and low-stock counts agree with the per-SKU available figures', async () => {
    const snap = await readSide.dashboardSnapshot(fakePool(standardHandlers()), { reconcile: FAKE_RECONCILE });
    // b-l available 0 → stocked out (the only one).
    assert.equal(snap.position.stockedOut.value, 1);
    // Low stock is inclusive at the reorder point: a-m available 5 ≤ reorder 5 and
    // c-s available 4 ≤ reorder 6 both qualify; b-l is stocked out, not "low".
    assert.equal(snap.position.lowStock.value, 2);
    const low = snap.panels.lowAndOut.map((r) => r.skuKey);
    assert.ok(low.includes('b-l') && low.includes('c-s'), 'the worst-off SKUs surface in the panel');
});

test('tiles with no Phase 4 data source are unavailable, never a fabricated zero (§H)', async () => {
    const snap = await readSide.dashboardSnapshot(fakePool(standardHandlers()), { reconcile: FAKE_RECONCILE });
    for (const key of ['inventoryValueAtCost', 'pendingInward']) {
        assert.equal(snap.position[key].unavailable, true, key + ' must read unavailable');
        assert.equal(snap.position[key].value, null, 'no invented number');
        assert.ok(snap.position[key].note, 'with an explanation');
    }
    for (const key of ['packingNow', 'wrongScansToday', 'openExceptions', 'shortOrders']) {
        assert.equal(snap.flow[key].unavailable, true, key + ' is a Phase 5 source');
    }
});

test('flow tiles read the movement/adjustment/reservation tables for real', async () => {
    const snap = await readSide.dashboardSnapshot(fakePool(standardHandlers()), { reconcile: FAKE_RECONCILE });
    assert.equal(snap.flow.packedToday.value, 7);
    assert.equal(snap.flow.adjustmentsAwaitingApproval.value, 3);
    assert.equal(snap.flow.adjustmentsToday.value, 5);
    assert.equal(snap.flow.ordersAwaitingPacking.value, 11);
});

test('a satellite table that does not exist yet degrades that tile to unavailable, not a crash', async () => {
    const handlers = standardHandlers();
    // Make the adjustments count query fail as a missing relation would.
    handlers[2] = { match: /wms_adjustments WHERE state = 'Pending'/, throws: Object.assign(new Error('relation "wms_adjustments" does not exist'), { code: '42P01' }) };
    const snap = await readSide.dashboardSnapshot(fakePool(handlers), { reconcile: FAKE_RECONCILE });
    assert.equal(snap.flow.adjustmentsAwaitingApproval.unavailable, true);
    assert.equal(snap.flow.packedToday.value, 7, 'the other tiles still render');
});

test('the ledger-check panel reflects reconcile() (clean vs mismatch)', async () => {
    const snap = await readSide.dashboardSnapshot(fakePool(standardHandlers()), { reconcile: FAKE_RECONCILE });
    assert.equal(snap.panels.ledgerCheck.available, true);
    assert.equal(snap.panels.ledgerCheck.clean, true);
    assert.equal(snap.panels.ledgerCheck.movements, 42);

    const dirty = await readSide.dashboardSnapshot(fakePool(standardHandlers()), {
        reconcile: { reconcile: async () => ({ ok: false, differences: [{ skuKey: 'x' }, { skuKey: 'y' }], checked: { movements: 9 } }) }
    });
    assert.equal(dirty.panels.ledgerCheck.clean, false);
    assert.equal(dirty.panels.ledgerCheck.differences, 2);
});

// ── live Postgres: the aggregate SQL must actually run against a real schema ──

const TEST_URL = process.env.WMS_TEST_DB_URL || '';
function isLoopback(u) { try { const h = new URL(u).hostname; return h === 'localhost' || h === '127.0.0.1' || h === '::1'; } catch (_) { return false; } }
const LIVE_SKIP = !TEST_URL ? 'set WMS_TEST_DB_URL' : (!isLoopback(TEST_URL) && process.env.WMS_TEST_DB_CONFIRM_NON_PROD !== 'true' ? 'non-loopback and unconfirmed' : false);

let Pool; try { Pool = require('pg').Pool; } catch (_) { Pool = null; }
const livePool = (TEST_URL && Pool) ? new Pool({ connectionString: TEST_URL, ssl: isLoopback(TEST_URL) ? false : { rejectUnauthorized: false }, max: 2 }) : null;

test('live: dashboardSnapshot runs its SQL on a real schema and reconciles', { skip: LIVE_SKIP }, async () => {
    const wmsSchema = require('../src/database/wmsSchema');
    await livePool.query(`CREATE TABLE IF NOT EXISTS manual_inventory (
        id SERIAL PRIMARY KEY, product_name VARCHAR(255) NOT NULL, category VARCHAR(100),
        size VARCHAR(10) NOT NULL, sku_key VARCHAR(255) UNIQUE NOT NULL, quantity INTEGER DEFAULT 0,
        reorder_level INTEGER DEFAULT 0, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
    await livePool.query(`CREATE TABLE IF NOT EXISTS hub_operators (
        id SERIAL PRIMARY KEY, username VARCHAR(120) UNIQUE NOT NULL, password_hash TEXT,
        permissions TEXT, is_active BOOLEAN DEFAULT TRUE, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
    const report = await wmsSchema.initializeWmsTables(livePool);
    assert.ok(report.ok, 'the WMS schema applied for the live dashboard check');

    const snap = await readSide.dashboardSnapshot(livePool, {});
    assert.equal(typeof snap.generatedAt, 'string');
    // Every ledger-backed tile is a real finite number on a real (even empty) DB.
    for (const key of ['uniqueSkus', 'physicalUnits', 'sellable', 'availableToSell', 'reserved', 'inPacking', 'qcHold', 'damaged', 'stockedOut', 'lowStock']) {
        assert.equal(snap.position[key].unavailable, false, key + ' has a real source');
        assert.ok(Number.isFinite(snap.position[key].value), key + ' is a number, not null');
    }
    // The genuinely source-less tiles are unavailable even against the real DB.
    assert.equal(snap.position.inventoryValueAtCost.unavailable, true);
    assert.equal(snap.position.pendingInward.unavailable, true);
    assert.equal(snap.flow.packingNow.unavailable, true);
    // reconcile() ran for real.
    assert.equal(snap.panels.ledgerCheck.available, true);
    assert.ok(Number.isFinite(snap.panels.ledgerCheck.movements));
});

test.after(async () => { if (livePool) await livePool.end(); });
