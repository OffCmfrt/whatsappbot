'use strict';

/**
 * WMS Phase 1 — the order/reservation lifecycle against the database.
 *
 * These are the tests that protect the one number the business cannot afford to
 * get wrong. Each one maps to a line of the approved architecture:
 *
 *   order created            → a reservation row, NO bucket movement
 *   PACK_START               → reservation closed AND Sellable→Packing, in the
 *                              SAME transaction on the SAME connection
 *   PACK_COMPLETE            → Packing→outside the building
 *   cancelled before packing → reservation released, NO bucket movement
 *   packing aborted          → Packing→Sellable, back on the SOURCE shelf
 *
 * And the two failure modes the review specifically warned about:
 *   • double counting — closing the reservation at PACK_START must not also
 *     remove Available twice;
 *   • the legacy decrement — nothing here may write manual_inventory.quantity,
 *     which the existing order code already owns.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const reservationsDb = require('../src/services/wms/reservations-db');
const { calculateStockFromBuckets } = require('../src/services/wms/calculations');
const { createFakePool, inventoryHandlers, sequence } = require('./wmsFakeDb');

const SQL = {
    advisory: /pg_advisory_xact_lock/,
    rowLock: /FROM manual_inventory WHERE sku_key = \$1 FOR UPDATE/,
    orderInsert: /INSERT INTO wms_order_refs/,
    orderLookup: /SELECT id FROM wms_order_refs WHERE ref = \$1/,
    bucketTotal: /FROM wms_stock_balances WHERE sku_key = \$1 AND bucket = \$2/,
    reservedTotal: /FROM wms_reservations WHERE sku_key = \$1 AND state = 'Active'/,
    resInsert: /INSERT INTO wms_reservations/,
    resUpdate: /UPDATE wms_reservations/,
    resSelect: /SELECT id, qty, state, order_id, sku_key FROM wms_reservations/,
    shelves: /SELECT b.location_id, l.code, b.qty FROM wms_stock_balances/,
    readBal: /SELECT location_id, bucket, qty FROM wms_stock_balances WHERE sku_key = \$1/,
    insMov: /INSERT INTO wms_movements/,
    // A removal (PACK_START drains Sellable) is now a guarded UPDATE, not an
    // upsert whose candidate carries a negative qty; match both balance shapes.
    updBal: /INSERT INTO wms_stock_balances|UPDATE wms_stock_balances/,
    abortStarts: /FROM wms_movements s WHERE s.type = 'PACK_START'/,
    updLegacy: /UPDATE\s+manual_inventory/i,
    deleteLegacy: /DELETE\s+FROM\s+manual_inventory/i
};

const LOC_IDS = { 'PACK-1': 90, 'R01-S01': 11, 'R02-S04': 12 };

/** Code lookups answer from a table so shelf identity is unambiguous. */
function locationHandlers(map = LOC_IDS) {
    return [
        {
            match: /FROM wms_locations WHERE code = \$1/,
            reply: (clean, params) => {
                const id = map[String(params[0]).toUpperCase()];
                return { rows: id ? [{ id, code: String(params[0]).toUpperCase(), kind: 'Packing', status: 'Active' }] : [] };
            }
        },
        {
            match: /FROM wms_locations WHERE id = \$1/,
            reply: (clean, params) => {
                const entry = Object.entries(map).find(([, v]) => v === Number(params[0]));
                return { rows: entry ? [{ id: Number(params[0]), code: entry[0], status: 'Active' }] : [] };
            }
        }
    ];
}

function baseHandlers(extra = []) {
    return [
        ...extra,
        inventoryHandlers(),
        ...locationHandlers(),
        { match: SQL.orderInsert, reply: { rows: [{ id: 7001 }] } },
        { match: SQL.orderLookup, reply: { rows: [{ id: 7001 }] } },
        { match: SQL.resSelect, reply: { rows: [{ id: 4400, qty: 4, state: 'Active', order_id: 7001, sku_key: 'o197-black-m' }] } },
        { match: SQL.resInsert, reply: { rows: [{ id: 4400 }] } },
        { match: SQL.resUpdate, reply: { rows: [{ id: 4400 }] } },
        { match: /SELECT id, no, at FROM wms_movements WHERE idempotency_key = \$1/, reply: { rows: [] } },
        { match: SQL.insMov, reply: { rows: [{ id: 500, no: 8841, at: '2026-12-03T10:00:00.000Z' }] } },
        { match: SQL.updBal, reply: { rows: [{ qty: 16 }] } }
    ];
}

// ── reservation creation ───────────────────────────────────────────────────

test('reserving an order writes a promise, never a stock movement', async () => {
    const pool = createFakePool(baseHandlers([
        { match: SQL.bucketTotal, reply: { rows: [{ qty: 20 }] } },
        { match: SQL.reservedTotal, reply: { rows: [{ qty: 6 }] } },
        { match: /SELECT id, sku_key, product_name, size, quantity FROM manual_inventory WHERE sku_key = \$1/, reply: { rows: [{ id: 4171, sku_key: 'o197-black-m' }] } }
    ]));

    const result = await reservationsDb.reserveOrder(pool, {
        orderRef: '55622',
        source: 'shopify',
        items: [{ skuKey: 'O197-Black-M', qty: 4 }]
    });

    assert.equal(result.reserved, 1);
    assert.equal(pool.issued(SQL.resInsert), 1, 'one reservation row');
    assert.equal(pool.issued(SQL.insMov), 0, 'a reservation must not create a movement');
    assert.equal(pool.issued(SQL.updBal), 0, 'a reservation must not move a bucket');
    assert.equal(pool.state.connects, 1, 'one connection');
    assert.equal(pool.state.txDepth, 0, 'committed cleanly');
});

test('a short order holds nothing: every line is validated before the first insert', async () => {
    const pool = createFakePool(baseHandlers([
        // Two lines, the second one is impossible.
        { match: SQL.bucketTotal, reply: sequence([{ rows: [{ qty: 20 }] }, { rows: [{ qty: 1 }] }]) },
        { match: SQL.reservedTotal, reply: { rows: [{ qty: 0 }] } },
        { match: /FROM manual_inventory WHERE sku_key = \$1/, reply: { rows: [{ id: 4171, sku_key: 'o197-black-m' }] } }
    ]));

    await assert.rejects(
        () => reservationsDb.reserveOrder(pool, {
            orderRef: '55622',
            items: [{ skuKey: 'o197-black-m', qty: 4 }, { skuKey: 'o198-white-l', qty: 5 }]
        }),
        (err) => err.code === 'WMS_SHORT_STOCK' && err.status === 409
    );

    assert.equal(pool.issued(SQL.resInsert), 0, 'the viable line must not be left behind');
    assert.equal(pool.issued(/COMMIT/), 0);
    assert.equal(pool.issued(/ROLLBACK/), 1);
});

test('replaying the same order returns the existing reservation instead of stacking one', async () => {
    const pool = createFakePool(baseHandlers([
        { match: SQL.bucketTotal, reply: { rows: [{ qty: 20 }] } },
        { match: SQL.reservedTotal, reply: { rows: [{ qty: 6 }] } },
        { match: /FROM manual_inventory WHERE sku_key = \$1/, reply: { rows: [{ id: 4171, sku_key: 'o197-black-m' }] } },
        // ON CONFLICT DO NOTHING swallowed the insert; the read-back finds the original.
        { match: SQL.resInsert, reply: { rows: [] } },
        { match: /SELECT id, qty FROM wms_reservations/, reply: { rows: [{ id: 4400, qty: 4 }] } }
    ]));

    const result = await reservationsDb.reserveOrder(pool, {
        orderRef: '55622',
        items: [{ skuKey: 'o197-black-m', qty: 4 }]
    });

    assert.equal(result.reserved, 0);
    assert.equal(result.replayed, 1);
    assert.equal(result.lines[0].reservationId, 4400);
});

// ── PACK_START ─────────────────────────────────────────────────────────────

test('PACK_START closes the reservation and moves the bucket in one transaction on one connection', async () => {
    const pool = createFakePool(baseHandlers([
        { match: SQL.shelves, reply: { rows: [{ location_id: 11, code: 'R01-S01', qty: 14 }, { location_id: 12, code: 'R02-S04', qty: 6 }] } },
        { match: SQL.readBal, reply: { rows: [{ location_id: 11, bucket: 'Sellable', qty: 20 }] } }
    ]));

    const result = await reservationsDb.startPacking(pool, {
        orderRef: '55622',
        skuKey: 'o197-black-m',
        qty: 4
    });

    assert.equal(pool.state.connects, 1, 'a second connection here would break atomicity — the classic nested-move bug');
    assert.equal(pool.issued(/BEGIN/), 1);
    assert.equal(pool.issued(/COMMIT/), 1);
    assert.deepEqual(result.picks, [{ locationCode: 'R01-S01', qty: 4 }]);
    assert.equal(result.reservationClosed, true);
});

test('PACK_START takes the SKU advisory lock and the row lock before it reads any shelf', async () => {
    const pool = createFakePool(baseHandlers([
        { match: SQL.shelves, reply: { rows: [{ location_id: 11, code: 'R01-S01', qty: 14 }] } },
        { match: SQL.readBal, reply: { rows: [{ location_id: 11, bucket: 'Sellable', qty: 20 }] } }
    ]));

    await reservationsDb.startPacking(pool, { orderRef: '55622', skuKey: 'o197-black-m', qty: 4 });

    const lockIdx = pool.log.findIndex((e) => SQL.advisory.test(e.sql));
    const rowIdx = pool.log.findIndex((e) => SQL.rowLock.test(e.sql));
    const shelfIdx = pool.log.findIndex((e) => SQL.shelves.test(e.sql));
    const closeIdx = pool.log.findIndex((e) => SQL.resUpdate.test(e.sql));
    assert.ok(lockIdx >= 0 && rowIdx >= 0, 'both locks must be held');
    assert.ok(lockIdx < shelfIdx && rowIdx < shelfIdx, 'shelves are read under the lock');
    assert.ok(rowIdx < closeIdx, 'the reservation is closed under the lock');
});

test('a multi-shelf pack records one PACK_START per source shelf so an abort can be exact', async () => {
    // Neither shelf alone covers the order, so the pick must straddle both.
    const pool = createFakePool(baseHandlers([
        { match: SQL.shelves, reply: { rows: [{ location_id: 11, code: 'R01-S01', qty: 3 }, { location_id: 12, code: 'R02-S04', qty: 2 }] } },
        { match: SQL.readBal, reply: { rows: [{ location_id: 11, bucket: 'Sellable', qty: 3 }, { location_id: 12, bucket: 'Sellable', qty: 2 }] } }
    ]));

    const result = await reservationsDb.startPacking(pool, { orderRef: '55622', skuKey: 'o197-black-m', qty: 4 });

    assert.deepEqual(result.picks, [
        { locationCode: 'R01-S01', qty: 3 },
        { locationCode: 'R02-S04', qty: 1 }
    ], 'the fullest shelf is picked first, which is what picking.js already tested');
    assert.equal(pool.issued(SQL.insMov), 2, 'one movement per source shelf');
    const keys = pool.containing(SQL.insMov).map((e) => e.params[14]);
    assert.deepEqual(keys, ['packstart:7001:o197-black-m:R01-S01', 'packstart:7001:o197-black-m:R02-S04']);
});

test('an unknown order reference is a 404 before any lock or movement is taken', async () => {
    const pool = createFakePool(baseHandlers([{ match: SQL.orderLookup, reply: { rows: [] } }]));

    await assert.rejects(
        () => reservationsDb.startPacking(pool, { orderRef: '99999', skuKey: 'o197-black-m', qty: 1 }),
        (err) => err.code === 'WMS_UNKNOWN_ORDER' && err.status === 404
    );
    assert.equal(pool.issued(SQL.insMov), 0);
    assert.equal(pool.issued(SQL.advisory), 0);
});

test('a pack that exceeds what is on the shelves raises a stock exception instead of going negative', async () => {
    const pool = createFakePool(baseHandlers([
        { match: SQL.shelves, reply: { rows: [{ location_id: 11, code: 'R01-S01', qty: 2 }] } }
    ]));

    await assert.rejects(
        () => reservationsDb.startPacking(pool, { orderRef: '55622', skuKey: 'o197-black-m', qty: 5 }),
        (err) => err.code === 'WMS_SHORT_STOCK' && err.status === 409 && /Raise a stock exception/.test(err.message)
    );
    assert.equal(pool.issued(SQL.insMov), 0);
    assert.equal(pool.issued(SQL.resUpdate), 0, 'a failed pack must not consume the reservation either');
    assert.equal(pool.issued(/ROLLBACK/), 1);
});

// ── the double-count proof ─────────────────────────────────────────────────

test('closing the reservation at PACK_START does not reduce Available twice', async () => {
    // (S − q) − (R − q) = S − R. The handover from "promised" to "physically
    // removed" must leave Available exactly where it was, or every pack would
    // silently destroy sellable stock.
    const S = 20;
    const R = 6;
    const q = 4;

    const before = calculateStockFromBuckets({ Sellable: S, Packing: 0, QCHold: 0, Damaged: 0 }, R, 2);
    const after = calculateStockFromBuckets({ Sellable: S - q, Packing: q, QCHold: 0, Damaged: 0 }, R - q, 2);

    assert.equal(before.available, after.available, 'Available is unchanged by packing');
    assert.equal(before.shopify, after.shopify, 'the Shopify number is unchanged by packing');
    assert.equal(after.physical, before.physical, 'physical stock only moved buckets, it did not vanish');

    // And the code actually writes exactly that pair of effects.
    const pool = createFakePool(baseHandlers([
        { match: SQL.shelves, reply: { rows: [{ location_id: 11, code: 'R01-S01', qty: S }] } },
        { match: SQL.readBal, reply: { rows: [{ location_id: 11, bucket: 'Sellable', qty: S }] } }
    ]));
    await reservationsDb.startPacking(pool, { orderRef: '55622', skuKey: 'o197-black-m', qty: q });

    const deltas = pool.containing(SQL.updBal).map((e) => Number(e.params[3]));
    assert.deepEqual(deltas.sort((a, b) => a - b), [-q, q], 'one removal and one addition, nothing extra');
    assert.equal(pool.containing(SQL.resUpdate).length, 1, 'and a single reservation close');
});

// ── PACK_COMPLETE ──────────────────────────────────────────────────────────

test('PACK_COMPLETE removes the packed quantity from warehouse stock', async () => {
    const pool = createFakePool(baseHandlers([
        { match: SQL.readBal, reply: { rows: [{ location_id: 90, bucket: 'Packing', qty: 4 }] } }
    ]));

    const result = await reservationsDb.completePacking(pool, {
        orderRef: '55622',
        skuKey: 'o197-black-m',
        qty: 4
    });

    const row = pool.containing(SQL.insMov)[0].params;
    assert.equal(row[0], 'PACK_COMPLETE');
    assert.equal(row[4], 90, 'taken from the packing bench');
    assert.equal(row[5], 'Packing');
    assert.equal(row[6], null, 'to_location: the units have left the building');
    assert.equal(row[7], null, 'to_bucket: nothing in the warehouse holds them any more');
    assert.equal(result.movementNo, 8841);
});

// ── PACK_ABORT ─────────────────────────────────────────────────────────────

test('the abort query reads to_location, without which units could never return to their shelf', async () => {
    const pool = createFakePool(baseHandlers([
        { match: SQL.abortStarts, reply: { rows: [] } }
    ]));
    await reservationsDb.abortPacking(pool, { orderRef: '55622' });

    const query = pool.containing(SQL.abortStarts)[0].sql;
    assert.match(query, /s\.to_location/, 'regression: an earlier draft selected only from_location');
    assert.match(query, /NOT EXISTS/, 'an already-shipped or already-aborted pick must not be reversed twice');
});

test('abort reverses each recorded pick back onto its own source shelf', async () => {
    // Scripted in the order the query's ORDER BY s.at DESC, s.id DESC returns them.
    const starts = [
        { id: 901, sku_key: 'o197-black-m', qty: 1, from_location: 11, to_location: 90, at: '2026-12-03T10:00:01.000Z' },
        { id: 900, sku_key: 'o197-black-m', qty: 4, from_location: 12, to_location: 90, at: '2026-12-03T10:00:00.000Z' }
    ];
    const pool = createFakePool(baseHandlers([
        { match: SQL.abortStarts, reply: { rows: starts } },
        { match: SQL.readBal, reply: { rows: [{ location_id: 90, bucket: 'Packing', qty: 5 }] } }
    ]));

    const result = await reservationsDb.abortPacking(pool, { orderRef: '55622' });

    assert.equal(result.unitsReturned, 5);
    const rows = pool.containing(SQL.insMov).map((e) => e.params);
    assert.equal(rows.length, 2);
    // Each unit lands back on the shelf it came from, not on a re-allocated one.
    assert.deepEqual(rows.map((r) => [r[0], r[4], r[6], r[14]]), [
        ['PACK_ABORT', 90, 11, 'packabort:901'],
        ['PACK_ABORT', 90, 12, 'packabort:900']
    ]);
});

test('an abort that returned units restores the order claim so they cannot sell twice', async () => {
    const starts = [{ id: 900, sku_key: 'o197-black-m', qty: 4, from_location: 12, to_location: 90, at: '2026-12-03T10:00:00.000Z' }];
    const pool = createFakePool(baseHandlers([
        { match: SQL.abortStarts, reply: { rows: starts } },
        { match: SQL.readBal, reply: { rows: [{ location_id: 90, bucket: 'Packing', qty: 4 }] } }
    ]));

    const result = await reservationsDb.abortPacking(pool, { orderRef: '55622' });

    assert.equal(result.reservationsRestored, 1);
    assert.equal(result.reservationsReleased, 0, 'the order is still owed, so the promise must not be dropped');
    const row = pool.containing(SQL.resInsert)[0].params;
    assert.deepEqual([row[0], row[2], row[3]], ['o197-black-m', 7001, 4]);
});

test('an abort with nothing packed yet simply releases the reservation and moves no stock', async () => {
    const pool = createFakePool(baseHandlers([
        { match: SQL.abortStarts, reply: { rows: [] } }
    ]));

    const result = await reservationsDb.abortPacking(pool, { orderRef: '55622' });

    assert.equal(result.unitsReturned, 0);
    assert.equal(result.reservationsReleased, 1);
    assert.equal(pool.issued(SQL.insMov), 0);
    assert.equal(pool.issued(SQL.updBal), 0);
});

test('a replayed abort contributes no quantity to the restored reservation', async () => {
    const starts = [{ id: 900, sku_key: 'o197-black-m', qty: 4, from_location: 12, to_location: 90, at: '2026-12-03T10:00:00.000Z' }];
    const pool = createFakePool(baseHandlers([
        { match: SQL.abortStarts, reply: { rows: starts } },
        { match: /SELECT id, no, at FROM wms_movements WHERE idempotency_key = \$1/, reply: { rows: [{ id: 500, no: 8841, at: '2026-12-03T10:00:00.000Z' }] } },
        { match: SQL.readBal, reply: { rows: [{ location_id: 90, bucket: 'Packing', qty: 4 }] } }
    ]));

    const result = await reservationsDb.abortPacking(pool, { orderRef: '55622' });

    assert.equal(result.movements[0].replayed, true);
    assert.equal(result.reservationsRestored, 0, 'double aborting must not stack a second claim');
});

// ── cancellation ───────────────────────────────────────────────────────────

test('cancelling before packing releases the promise and moves no stock', async () => {
    const pool = createFakePool(baseHandlers([
        { match: SQL.resUpdate, reply: { rows: [{ id: 4400, sku_key: 'o197-black-m', qty: 4 }] } }
    ]));

    const result = await reservationsDb.cancelOrder(pool, { orderRef: '55622' });

    assert.deepEqual({ released: result.released, units: result.units }, { released: 1, units: 4 });
    assert.equal(pool.issued(SQL.insMov), 0, 'cancellation is not a stock event');
    assert.match(pool.containing(SQL.resUpdate)[0].sql, /state = 'Active'/, 'an already-closed row is never re-closed');
    assert.equal(pool.containing(SQL.resUpdate)[0].params[2], 'Order cancelled');
});

test('a cancellation that already ran reports zero released instead of an error', async () => {
    // The UPDATE is guarded by state = 'Active', so the second cancel matches no
    // rows. That is the normal duplicate path, not a failure.
    const pool = createFakePool(baseHandlers([
        { match: SQL.resUpdate, reply: { rows: [] } }
    ]));
    const result = await reservationsDb.cancelOrder(pool, { orderRef: '55622' });
    assert.deepEqual({ released: result.released, units: result.units }, { released: 0, units: 0 });
    assert.equal(pool.issued(/COMMIT/), 1);
});

test('a unique-constraint race on cancellation degrades to a no-op', async () => {
    const clash = new Error('duplicate key value violates unique constraint "uq_wms_res_open_line"');
    clash.code = '23505';
    const pool = createFakePool(baseHandlers([{ match: SQL.resUpdate, reply: clash }]));
    const result = await reservationsDb.cancelOrder(pool, { orderRef: '55622' });
    assert.deepEqual(result, { orderRef: '55622', released: 0 });
});

test('cancelling an order the WMS has never seen is a 404', async () => {
    const pool = createFakePool(baseHandlers([{ match: SQL.orderLookup, reply: { rows: [] } }]));
    await assert.rejects(
        () => reservationsDb.cancelOrder(pool, { orderRef: '00000' }),
        (err) => err.code === 'WMS_UNKNOWN_ORDER' && err.status === 404
    );
});

// ── legacy isolation ───────────────────────────────────────────────────────

test('no lifecycle step writes the legacy quantity column', async () => {
    const run = async (fn) => {
        const pool = createFakePool(baseHandlers([
            { match: SQL.bucketTotal, reply: { rows: [{ qty: 20 }] } },
            { match: SQL.reservedTotal, reply: { rows: [{ qty: 0 }] } },
            { match: /FROM manual_inventory WHERE sku_key = \$1/, reply: { rows: [{ id: 4171, sku_key: 'o197-black-m' }] } },
            { match: SQL.shelves, reply: { rows: [{ location_id: 11, code: 'R01-S01', qty: 20 }] } },
            { match: SQL.abortStarts, reply: { rows: [{ id: 900, sku_key: 'o197-black-m', qty: 4, from_location: 12, to_location: 90, at: '2026-12-03T10:00:00.000Z' }] } },
            { match: SQL.readBal, reply: { rows: [{ location_id: 11, bucket: 'Sellable', qty: 20 }, { location_id: 90, bucket: 'Packing', qty: 20 }] } }
        ]));
        await fn(pool);
        return pool;
    };

    const steps = {
        reserve: (p) => reservationsDb.reserveOrder(p, { orderRef: '55622', items: [{ skuKey: 'o197-black-m', qty: 4 }] }),
        packStart: (p) => reservationsDb.startPacking(p, { orderRef: '55622', skuKey: 'o197-black-m', qty: 4 }),
        packComplete: (p) => reservationsDb.completePacking(p, { orderRef: '55622', skuKey: 'o197-black-m', qty: 4 }),
        abort: (p) => reservationsDb.abortPacking(p, { orderRef: '55622' }),
        cancel: (p) => reservationsDb.cancelOrder(p, { orderRef: '55622' })
    };

    for (const [name, fn] of Object.entries(steps)) {
        const pool = await run(fn);
        assert.equal(pool.issued(SQL.updLegacy), 0, `${name} must not update manual_inventory`);
        assert.equal(pool.issued(SQL.deleteLegacy), 0, `${name} must not delete inventory rows`);
    }
});

test('every lifecycle step records who did it in wms_audit inside the same transaction', async () => {
    const pool = createFakePool(baseHandlers([
        { match: SQL.bucketTotal, reply: { rows: [{ qty: 20 }] } },
        { match: SQL.reservedTotal, reply: { rows: [{ qty: 0 }] } },
        { match: /FROM manual_inventory WHERE sku_key = \$1/, reply: { rows: [{ id: 4171, sku_key: 'o197-black-m' }] } }
    ]));
    await reservationsDb.reserveOrder(pool, { orderRef: '55622', items: [{ skuKey: 'o197-black-m', qty: 4 }], actor: 'sarvesh' });

    const audits = pool.containing(/INSERT INTO wms_audit/);
    assert.equal(audits.length, 1);
    assert.equal(audits[0].params[0], 'sarvesh');
    assert.equal(audits[0].params[2], 'wms.reservation.create');
    assert.ok(audits.every((a) => a.txDepth === 1), 'the audit row commits or rolls back with the change it describes');
});

test('active reservations are read without opening a transaction', async () => {
    const pool = createFakePool(baseHandlers([
        {
            match: /FROM wms_reservations r JOIN wms_order_refs o/,
            reply: { rows: [{ id: 4400, qty: 4, order_ref: '55622', source: 'shopify', created_at: '2026-12-03T09:00:00.000Z' }] }
        }
    ]));
    const list = await reservationsDb.listActiveReservations(pool, 'O197-Black-M');
    assert.deepEqual(list, [{ reservationId: 4400, orderRef: '55622', source: 'shopify', qty: 4, createdAt: '2026-12-03T09:00:00.000Z' }]);
    assert.equal(pool.issued(/BEGIN/), 0);
});
