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
        { match: /COUNT\(DISTINCT order_id\)/, rows: [{ n: 11 }] },
        // Phase 5/6 sources are live now — each answers with a real figure.
        { match: /wms_sku_planning p/, rows: [{ value: '48000', priced: 2 }] },
        { match: /wms_purchase_order_lines l/, rows: [{ n: 12 }] },
        { match: /wms_pack_sessions WHERE status/, rows: [{ n: 2 }] },
        { match: /wms_pack_scans WHERE result/, rows: [{ n: 3 }] },
        { match: /wms_exceptions WHERE status = 'Open'/, rows: [{ n: 5 }] }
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

test('Phase 5/6 tiles now read real sources; only short orders stays honestly unavailable (§H)', async () => {
    const snap = await readSide.dashboardSnapshot(fakePool(standardHandlers()), { reconcile: FAKE_RECONCILE });
    // Pending inward, packing now, wrong scans and open exceptions are now real numbers.
    assert.equal(snap.position.pendingInward.unavailable, false, 'open-PO pipeline is built (§11)');
    assert.equal(snap.position.pendingInward.value, 12);
    assert.equal(snap.flow.packingNow.value, 2, 'live pack sessions are counted');
    assert.equal(snap.flow.wrongScansToday.value, 3, 'non-Correct scans today are counted');
    assert.equal(snap.flow.openExceptions.value, 5, 'the exception queue is built (§12)');
    // Inventory value reads wms_sku_planning.cost once a stocked SKU carries one.
    assert.equal(snap.position.inventoryValueAtCost.unavailable, false, 'a per-unit cost exists in the fixture');
    assert.equal(snap.position.inventoryValueAtCost.value, 48000);
    // Short orders remains honest: nothing produces a "Short" status yet.
    assert.equal(snap.flow.shortOrders.unavailable, true);
    assert.equal(snap.flow.shortOrders.value, null, 'no invented number');
    assert.ok(snap.flow.shortOrders.note, 'with an explanation');
});

test('inventory value at cost stays unavailable (never ₹0) while no stocked SKU has a cost (§H)', async () => {
    const handlers = standardHandlers().map((h) => (/wms_sku_planning p/.test(h.match)
        ? { match: h.match, rows: [{ value: '0', priced: 0 }] } : h));
    const snap = await readSide.dashboardSnapshot(fakePool(handlers), { reconcile: FAKE_RECONCILE });
    assert.equal(snap.position.inventoryValueAtCost.unavailable, true);
    assert.equal(snap.position.inventoryValueAtCost.value, null, 'a missing cost is not shown as worthless stock');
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

// ── Phase 4C: the orders / exchanges read side (live hub tables) ─────────────

test('ordersOverview reads store_shoppers, dedupes to one row per order and paginates by keyset cursor (§E)', async () => {
    const base = new Date('2026-12-05T10:00:00Z').getTime();
    const orderRows = [
        { order_id: 'OFC-3', name: 'Chen', status: 'confirmed', order_total: '500.00', created_at: new Date(base - 3000).toISOString() },
        { order_id: 'OFC-2', name: 'Bilal', status: 'pending', order_total: null, created_at: new Date(base - 2000).toISOString() }
    ];
    const pool = fakePool([{ match: /FROM store_shoppers s/, rows: orderRows }]);
    const page = await readSide.ordersOverview(pool, { limit: 2 });
    assert.equal(page.rows.length, 2);
    assert.equal(page.rows[0].orderId, 'OFC-3');
    assert.equal(page.rows[0].orderTotal, 500, 'a numeric total is coerced');
    assert.equal(page.rows[1].orderTotal, null, 'a null total stays null (never a fabricated 0, §H)');
    // A full page returns a nextCursor; the last row's created_at|order_id.
    assert.ok(page.nextCursor && /\|OFC-2$/.test(page.nextCursor), 'keyset cursor carries the boundary');
    // No OFFSET is used anywhere in the statement.
    let sawOffset = false;
    const spy = { connect: async () => ({ query: async (sql, params) => { if (/OFFSET/i.test(sql)) sawOffset = true; return { rows: orderRows, rowCount: orderRows.length }; }, release() {} }) };
    await readSide.ordersOverview(spy, { limit: 2 });
    assert.equal(sawOffset, false, 'orders list never issues OFFSET (§E)');
});

test('ordersOverview keyset stops on a partial page and forwards status/search filters', async () => {
    const orderRows = [{ order_id: 'OFC-9', status: 'confirmed', created_at: new Date().toISOString() }];
    let seenParams = null;
    const pool = { connect: async () => ({ query: async (sql, params) => { seenParams = params; return { rows: orderRows, rowCount: orderRows.length }; }, release() {} }) };
    const page = await readSide.ordersOverview(pool, { limit: 50, status: 'confirmed', search: 'OFC' });
    assert.equal(page.nextCursor, null, 'a short page means there is no further cursor');
    assert.deepEqual([seenParams[0], seenParams[1]], ['confirmed', 'OFC'], 'filters are bound as parameters, not interpolated');
});

test('exchangesOverview reads exchange_dispatches and pages by id DESC (BIGSERIAL keyset, §E)', async () => {
    const exRows = [
        { id: '12', request_id: 'REQ-12', active: true, label_state: 'ready', snapshot_order: undefined, order_number: 'OFC-500', carrier: 'delhivery', status: 'pickup_booked', awb: '42007', batch_code: 'EXB-AAA', created_at: new Date().toISOString() },
        { id: '11', request_id: 'REQ-11', active: true, label_state: 'unchecked', order_number: 'OFC-499', carrier: 'ekart', status: 'scheduled', awb: '', batch_code: 'EXB-AAA', created_at: new Date().toISOString() }
    ];
    let sqlSeen = '';
    const pool = { connect: async () => ({ query: async (sql) => { sqlSeen = sql; return { rows: exRows, rowCount: exRows.length }; }, release() {} }) };
    const page = await readSide.exchangesOverview(pool, { limit: 2 });
    assert.equal(page.rows[0].orderId, 'OFC-500', 'the snapshot order_number is unpacked');
    assert.equal(page.rows[0].awb, '42007');
    assert.ok(/FROM exchange_dispatches d/.test(sqlSeen) && !/OFFSET/i.test(sqlSeen), 'dispatches are read with keyset, never OFFSET');
    assert.ok(/ORDER BY d\.id DESC/.test(sqlSeen), 'ordered by id DESC for the keyset');
    assert.equal(page.nextCursor, '11', 'a full page yields the lowest id as the next cursor');
});

test('forecastOverview returns real Available/Physical but gates planning until wms_sales_history exists (§E/H)', async () => {
    // catalogue read + the to_regclass('wms_sales_history') probe answering "no table".
    const pool = fakePool([
        { match: /FROM manual_inventory i/, rows: CATALOGUE_ROWS },
        { match: /to_regclass/, rows: [{ reg: null }] }
    ]);
    const page = await readSide.forecastOverview(pool, { limit: 50 });
    assert.equal(page.planningAvailable, false, 'no demand series table yet → planning gated');
    assert.ok(page.reason, 'with an honest reason, never a fabricated suggestion (§H)');
    assert.equal(page.rows.length, 3);
    const am = page.rows.find((r) => r.skuKey === 'a-m');
    assert.equal(am.available, 5, 'a-m sellable 8 − reserved 3 = available 5 (real ledger figure)');
    assert.equal(am.physical, 11, 'physical = 8+1+0+2 (real)');
    assert.equal(am.suggested, null, 'the reorder suggestion is null, not a made-up 0');
    assert.equal(am.flag, null);
    // Keyset on sku_key ASC (never OFFSET): a cursor drops everything at or before it.
    const next = await readSide.forecastOverview(pool, { limit: 50, cursor: 'a-m' });
    assert.deepEqual(next.rows.map((r) => r.skuKey), ['b-l', 'c-s'], 'rows after the sku_key cursor');
    // A full page yields the last sku_key as the next cursor.
    const p1 = await readSide.forecastOverview(pool, { limit: 2 });
    assert.equal(p1.nextCursor, 'b-l', 'a full page emits the sku_key cursor');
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
    // The Phase 5/6 subsystem tables exist, so these tiles are real numbers on a
    // live schema (0 when nothing is pending), never unavailable.
    assert.equal(snap.position.pendingInward.unavailable, false);
    assert.ok(Number.isFinite(snap.position.pendingInward.value), 'pending inward is a real count');
    assert.equal(snap.flow.packingNow.unavailable, false);
    assert.ok(Number.isFinite(snap.flow.packingNow.value));
    assert.equal(snap.flow.openExceptions.unavailable, false);
    assert.ok(Number.isFinite(snap.flow.openExceptions.value));
    assert.equal(snap.flow.shortOrders.unavailable, true, 'no producer assigns a Short status (§H)');
    // Inventory value legitimately stays unavailable until a stocked SKU carries a
    // planning cost; when one does, it is a real number. Both are honest.
    if (!snap.position.inventoryValueAtCost.unavailable) {
        assert.ok(Number.isFinite(snap.position.inventoryValueAtCost.value));
    }
    // reconcile() ran for real.
    assert.equal(snap.panels.ledgerCheck.available, true);
    assert.ok(Number.isFinite(snap.panels.ledgerCheck.movements));
});

test('live: ordersOverview and exchangesOverview run their real SQL against the hub tables (§E keyset, no OFFSET)', { skip: LIVE_SKIP }, async () => {
    // Minimal mirrors of the two production tables these screens read. Neither is
    // written to — Phase 4 is read-only (§H); these fixtures just prove the SQL.
    await livePool.query(`CREATE TABLE IF NOT EXISTS store_shoppers (
        id TEXT PRIMARY KEY, order_id TEXT NOT NULL, phone VARCHAR(20), name VARCHAR(255),
        email VARCHAR(255), status VARCHAR(50), order_total NUMERIC(12,2), payment_method VARCHAR(50),
        delivery_type VARCHAR(50), source VARCHAR(50), items_json TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
    await livePool.query(`CREATE TABLE IF NOT EXISTS exchange_dispatch_batches (
        id BIGSERIAL PRIMARY KEY, batch_code VARCHAR(60) UNIQUE, custom_name VARCHAR(160),
        kind VARCHAR(40), created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
    await livePool.query(`CREATE TABLE IF NOT EXISTS exchange_dispatches (
        id BIGSERIAL PRIMARY KEY, request_id TEXT, booking_key TEXT, identity VARCHAR(80),
        snapshot JSONB, batch_id BIGINT REFERENCES exchange_dispatch_batches(id),
        active BOOLEAN DEFAULT TRUE, label_state VARCHAR(30), seen_scan BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
    await livePool.query('DROP TABLE IF EXISTS _rs_live_probe'); // no-op guard

    await livePool.query('BEGIN');
    try {
        await livePool.query('DELETE FROM exchange_dispatches');
        await livePool.query('DELETE FROM exchange_dispatch_batches');
        await livePool.query('DELETE FROM store_shoppers');
        // OFC-DUP has two rows; the newest updated_at must win (dedup).
        const seed = [
            ['s1', 'OFC-2001', 'Asha', 'confirmed', 1999.5, '2026-12-01 10:00', '2026-12-01 12:00'],
            ['s2', 'OFC-DUP', 'stale', 'pending', 100, '2026-12-02 09:00', '2026-12-02 09:00'],
            ['s3', 'OFC-DUP', 'fresh', 'confirmed', 500, '2026-12-02 09:00', '2026-12-02 18:00'],
            ['s4', 'OFC-2002', 'Bala', 'pending', null, '2026-12-03 09:00', '2026-12-03 09:00']
        ];
        for (const r of seed) {
            await livePool.query(
                `INSERT INTO store_shoppers (id, order_id, name, status, order_total, created_at, updated_at)
                 VALUES ($1,$2,$3,$4,$5,$6,$7)`,
                [r[0], r[1], r[2], r[3], r[4], r[5], r[6]]);
        }
        const batch = await livePool.query(
            `INSERT INTO exchange_dispatch_batches (batch_code, custom_name, kind) VALUES ('EXB-LIVE','Live batch','replacement') RETURNING id`);
        const batchId = batch.rows[0].id;
        for (let i = 1; i <= 3; i++) {
            await livePool.query(
                `INSERT INTO exchange_dispatches (request_id, snapshot, batch_id, label_state, created_at)
                 VALUES ($1, $2::jsonb, $3, $4, CURRENT_TIMESTAMP)`,
                ['REQ-L' + i, JSON.stringify({ order_number: 'OFC-300' + i, carrier: 'delhivery', status: 'pickup_booked', awb: '4200' + i }), batchId, i === 2 ? 'ready' : 'unchecked']);
        }
        await livePool.query('COMMIT');
    } catch (e) { await livePool.query('ROLLBACK'); throw e; }

    // Orders: dedup collapses OFC-DUP to the fresh row; nothing is fabricated.
    const all = await readSide.ordersOverview(livePool, { limit: 50 });
    const dup = all.rows.filter((r) => r.orderId === 'OFC-DUP');
    assert.equal(dup.length, 1, 'duplicate order rows collapse to one');
    assert.equal(dup[0].status, 'confirmed', 'the latest updated_at wins');
    const nullTotal = all.rows.find((r) => r.orderId === 'OFC-2002');
    assert.equal(nullTotal.orderTotal, null, 'a null total stays null, never 0 (§H)');

    // Keyset: a full page yields a cursor; the next page must not repeat the boundary row.
    const p1 = await readSide.ordersOverview(livePool, { limit: 2 });
    assert.equal(p1.rows.length, 2);
    assert.ok(p1.nextCursor && /\|/.test(p1.nextCursor), 'real keyset cursor emitted');
    const p2 = await readSide.ordersOverview(livePool, { limit: 2, cursor: p1.nextCursor });
    const overlap = p2.rows.filter((r) => p1.rows.some((q) => q.orderId === r.orderId));
    assert.equal(overlap.length, 0, 'the next page never repeats a row');

    // Status filter is applied for real (bound, not interpolated).
    const confirmed = await readSide.ordersOverview(livePool, { status: 'confirmed', limit: 50 });
    assert.ok(confirmed.rows.every((r) => r.status === 'confirmed'), 'status filter works on live data');

    // Exchanges: snapshot unpacked, id-DESC keyset, no OFFSET.
    const ex = await readSide.exchangesOverview(livePool, { limit: 2 });
    assert.equal(ex.rows.length, 2);
    assert.equal(ex.rows[0].orderId, 'OFC-3003', 'highest id first, snapshot order unpacked');
    assert.equal(ex.rows[0].batch, 'Live batch', 'the batch join resolves');
    assert.ok(ex.nextCursor && /^\d+$/.test(ex.nextCursor), 'id-DESC cursor emitted');
    const ex2 = await readSide.exchangesOverview(livePool, { limit: 2, cursor: ex.nextCursor });
    const exOverlap = ex2.rows.filter((r) => ex.rows.some((q) => q.id === r.id));
    assert.equal(exOverlap.length, 0, 'dispatch keyset never repeats');

    // Cleanup so a rerun starts from a known state.
    await livePool.query('DELETE FROM exchange_dispatches');
    await livePool.query('DELETE FROM exchange_dispatch_batches');
    await livePool.query('DELETE FROM store_shoppers');
});

test('live: forecastOverview reads real Available/Physical and real planning figures now the Phase 5 series exists (§E/§11)', { skip: LIVE_SKIP }, async () => {
    // manual_inventory + the ledger + the Phase 5 planning tables were provisioned
    // by the earlier live tests in this file (sequential, same pool).
    await livePool.query(`CREATE TABLE IF NOT EXISTS manual_inventory (
        id SERIAL PRIMARY KEY, product_name VARCHAR(255) NOT NULL, category VARCHAR(100),
        size VARCHAR(10) NOT NULL, sku_key VARCHAR(255) UNIQUE NOT NULL, quantity INTEGER DEFAULT 0,
        reorder_level INTEGER DEFAULT 0, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
    await livePool.query(`INSERT INTO manual_inventory (product_name, size, sku_key, quantity, reorder_level)
        VALUES ('Live Prod', 'M', 'live-fc-m', 3, 5) ON CONFLICT (sku_key) DO NOTHING`);

    const page = await readSide.forecastOverview(livePool, { limit: 100 });
    // Phase 5: wms_sales_history + the planning tables now exist → the real forecast
    // engine runs; planning is no longer gated.
    assert.equal(page.planningAvailable, true, 'Phase 5 planning tables present → the planner is live, not gated');
    assert.equal(page.reason, null);
    const row = page.rows.find((r) => r.skuKey === 'live-fc-m');
    assert.ok(row, 'the live catalogue SKU is listed');
    assert.ok(Number.isInteger(row.available) && Number.isInteger(row.physical), 'Available/Physical are real integers off the ledger');
    // A SKU with no demand series still computes real figures (dailyDemand 0 → 'No
    // sales yet'), never the fabricated null of Phase 4 — the numbers are derived.
    assert.ok(typeof row.flag === 'string' && row.flag, 'the flag is a computed value, not a null placeholder');
    assert.ok(Number.isFinite(row.dailyDemand), 'dailyDemand is a computed number off the series');
    assert.ok(Number.isInteger(row.suggested), 'suggested is a computed whole number, never null now the engine runs');
    assert.ok(page.nextCursor === null || typeof page.nextCursor === 'string', 'keyset cursor (sku_key) or null — never an OFFSET');
    await livePool.query(`DELETE FROM manual_inventory WHERE sku_key = 'live-fc-m'`);
});

test.after(async () => { if (livePool) await livePool.end(); });
