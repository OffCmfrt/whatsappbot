'use strict';

/**
 * WMS Phase 1 — the persistent movement engine.
 *
 * These tests do not check arithmetic that ledger.js already covers. They check
 * the four things only the database layer can get wrong, using the recording
 * fake in wmsFakeDb.js:
 *
 *   1. statement ORDER   — lock, then read, then append the movement, then move
 *      the balance. A balance written before the movement row would let a crash
 *      create stock out of nothing (invariant 5).
 *   2. transaction SHAPE — one connection, one BEGIN, one COMMIT; ROLLBACK and no
 *      COMMIT on any failure.
 *   3. IDEMPOTENCY       — a replayed key must skip the balance writes entirely,
 *      otherwise a network retry doubles the movement.
 *   4. LEGACY ISOLATION  — no statement may touch manual_inventory.quantity.
 *
 * test/wms-db-live.test.js runs the same flows against a real Postgres.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const ledgerDb = require('../src/services/wms/ledger-db');
const { createFakePool, inventoryHandlers, sequence } = require('./wmsFakeDb');

const SQL = {
    begin: /^BEGIN$/,
    commit: /^COMMIT$/,
    rollback: /^ROLLBACK$/,
    advisory: /pg_advisory_xact_lock/,
    rowLock: /FROM manual_inventory WHERE sku_key = \$1 FOR UPDATE/,
    replay: /SELECT id, no, at FROM wms_movements WHERE idempotency_key = \$1/,
    readBal: /SELECT location_id, bucket, qty FROM wms_stock_balances WHERE sku_key = \$1/,
    balTotals: /SELECT bucket, COALESCE\(SUM\(qty\), 0\)::int AS qty FROM wms_stock_balances/,
    insMov: /INSERT INTO wms_movements/,
    // Both balance-write shapes: the additive INSERT ... ON CONFLICT upsert and
    // the removal's guarded UPDATE (see applyBalanceDelta). A removal can no
    // longer be an upsert whose candidate carries a negative qty, because
    // PostgreSQL checks the table's CHECK (qty >= 0) against the raw EXCLUDED row
    // before ON CONFLICT merges it, so every legitimate removal would fail.
    updBal: /INSERT INTO wms_stock_balances|UPDATE wms_stock_balances/,
    insAudit: /INSERT INTO wms_audit/,
    updLegacy: /UPDATE\s+manual_inventory/i
};

function idx(pool, re) {
    return pool.log.findIndex((e) => re.test(e.sql));
}

// Locations are answered from the requested id so one handler set covers every
// shelf a test names.
const LOCATION_HANDLERS = [
    {
        match: /FROM wms_locations WHERE id = \$1/,
        reply: (clean, params) => ({ rows: [{ id: Number(params[0]), code: `L${params[0]}`, status: 'Active' }] })
    },
    {
        match: /FROM wms_locations WHERE code = \$1/,
        reply: (clean, params) => ({ rows: [{ id: 3, code: params[0], kind: 'QC', status: 'Active' }] })
    }
];

function stdHandlers(balances, opts = {}) {
    return [
        inventoryHandlers({ id: 4171, sku_key: 'o197-black-m', product_name: 'Tee', size: 'M', quantity: 12 }),
        { match: SQL.replay, reply: opts.replayRow ? { rows: [opts.replayRow] } : { rows: [] } },
        ...LOCATION_HANDLERS,
        { match: SQL.readBal, reply: { rows: balances } },
        // getBucketTotals asks for a pivot, not the per-shelf rows.
        { match: SQL.balTotals, reply: { rows: pivot(balances) } },
        { match: SQL.insMov, reply: opts.movError || { rows: [{ id: 500, no: 8841, at: '2026-12-03T10:00:00.000Z' }] } },
        { match: SQL.updBal, reply: opts.deltaError || { rows: [{ qty: opts.afterQty ?? 4 }] } }
    ];
}

/** Collapse per-shelf balances into the {bucket, qty} rows the totals query returns. */
function pivot(balances) {
    const out = new Map();
    for (const row of balances) out.set(row.bucket, (out.get(row.bucket) || 0) + row.qty);
    return [...out.entries()].map(([bucket, qty]) => ({ bucket, qty }));
}

// ── 1. statement order ─────────────────────────────────────────────────────

test('a movement locks the SKU before it reads any balance', async () => {
    const pool = createFakePool(stdHandlers([{ location_id: 1, bucket: 'Sellable', qty: 10 }]));
    await ledgerDb.move(pool, {
        skuKey: 'O197-BLACK-M',
        type: 'TRANSFER',
        qty: 3,
        from: { location: 1, bucket: 'Sellable' },
        to: { location: 2, bucket: 'Sellable' },
        actor: 'sarvesh',
        idempotencyKey: 'transfer:1'
    });

    const lock = idx(pool, SQL.advisory);
    const rowLock = idx(pool, SQL.rowLock);
    const read = idx(pool, SQL.readBal);
    assert.ok(lock > 0 && rowLock > lock && read > rowLock,
        `expected BEGIN < advisory < FOR UPDATE < balance read, got ${lock}/${rowLock}/${read}`);
    assert.deepEqual(pool.containing(SQL.advisory)[0].params, ['wms:sku:o197-black-m']);
});

test('the movement row is appended BEFORE the balance delta is applied', async () => {
    const pool = createFakePool(stdHandlers([{ location_id: 1, bucket: 'Sellable', qty: 10 }]));
    await ledgerDb.move(pool, {
        skuKey: 'o197-black-m', type: 'RETURN_TO_MANUFACTURER', qty: 2,
        from: { location: 1, bucket: 'Sellable' }, to: null,
        actor: 'sarvesh', reason: 'damage', idempotencyKey: 'wo:1'
    });
    assert.ok(idx(pool, SQL.insMov) < idx(pool, SQL.updBal),
        'writing the balance first would create or destroy stock if the insert failed');
    assert.ok(idx(pool, SQL.insMov) < idx(pool, SQL.insAudit));
});

test('removals are applied before additions so a transfer cannot pass through negative', async () => {
    const pool = createFakePool(stdHandlers([
        { location_id: 1, bucket: 'Sellable', qty: 5 },
        { location_id: 2, bucket: 'Sellable', qty: 0 }
    ]));
    await ledgerDb.move(pool, {
        skuKey: 'o197-black-m', type: 'TRANSFER', qty: 5,
        from: { location: 1, bucket: 'Sellable' }, to: { location: 2, bucket: 'Sellable' },
        actor: 'sarvesh', idempotencyKey: 't:2'
    });
    const deltas = pool.containing(SQL.updBal).map((e) => e.params[3]);
    assert.deepEqual(deltas, [-5, 5], 'the outgoing leg must be written first');
});

// ── 2. transaction shape ───────────────────────────────────────────────────

test('one movement is one transaction on one connection', async () => {
    const pool = createFakePool(stdHandlers([{ location_id: 1, bucket: 'Sellable', qty: 10 }]));
    await ledgerDb.move(pool, {
        skuKey: 'o197-black-m', type: 'RETURN_TO_MANUFACTURER', qty: 1,
        from: { location: 1, bucket: 'Sellable' }, to: null,
        idempotencyKey: 'wo:3'
    });
    assert.equal(pool.state.connects, 1);
    assert.equal(pool.state.releases, 1);
    assert.equal(pool.state.txDepth, 0);
    assert.equal(idx(pool, SQL.begin), 0, 'BEGIN must be the first statement');
    assert.equal(pool.log[pool.log.length - 1].sql, 'COMMIT');
    assert.equal(pool.issued(SQL.rollback), 0);
});

test('a database failure rolls back and never commits', async () => {
    const boom = Object.assign(new Error('duplicate key value violates unique constraint "uq_wms_mov_idempotency"'), { code: '23505' });
    const pool = createFakePool(stdHandlers([{ location_id: 1, bucket: 'Sellable', qty: 10 }], { movError: boom }));

    await assert.rejects(() => ledgerDb.move(pool, {
        skuKey: 'o197-black-m', type: 'RETURN_TO_MANUFACTURER', qty: 1,
        from: { location: 1, bucket: 'Sellable' }, to: null, idempotencyKey: 'wo:4'
    }), (err) => {
        assert.equal(err.code, 'WMS_DUPLICATE');
        assert.equal(err.status, 409);
        return true;
    });

    assert.equal(idx(pool, SQL.rollback) > -1, true);
    assert.equal(pool.issued(SQL.commit), 0, 'a rolled-back movement must never commit');
    assert.equal(pool.issued(SQL.updBal), 0, 'no balance may be touched after a failed append');
    assert.equal(pool.state.txDepth, 0);
    assert.equal(pool.state.releases, 1, 'the connection must go back to the pool');
});

test('an unknown SKU is refused before anything is written', async () => {
    const pool = createFakePool([
        { match: SQL.rowLock, reply: { rows: [] } },
        ...stdHandlers([])
    ]);
    await assert.rejects(() => ledgerDb.move(pool, {
        skuKey: 'ghost-sku', type: 'RETURN_TO_MANUFACTURER', qty: 1,
        from: { location: 1, bucket: 'Sellable' }, to: null
    }), { code: 'WMS_UNKNOWN_SKU' });
    assert.equal(pool.issued(SQL.insMov), 0);
    assert.equal(pool.issued(SQL.updBal), 0);
});

// ── 3. idempotency ─────────────────────────────────────────────────────────

test('a replayed idempotency key returns the original movement and changes nothing', async () => {
    const pool = createFakePool(stdHandlers([{ location_id: 1, bucket: 'Sellable', qty: 8 }],
        { replayRow: { id: 500, no: 8841, at: '2026-12-03T10:00:00.000Z' } }));

    const out = await ledgerDb.move(pool, {
        skuKey: 'o197-black-m', type: 'RETURN_TO_MANUFACTURER', qty: 2,
        from: { location: 1, bucket: 'Sellable' }, to: null, idempotencyKey: 'wo:5'
    });

    assert.equal(out.replayed, true);
    assert.equal(out.movement.no, 8841);
    assert.deepEqual(out.changed, []);
    assert.equal(pool.issued(SQL.insMov), 0, 'a retry must not append a second ledger row');
    assert.equal(pool.issued(SQL.updBal), 0, 'a retry must not move stock twice');
    assert.equal(pool.issued(SQL.insAudit), 0, 'a no-op must not pollute the audit log');
});

test('losing the insert race reads the winner back instead of failing', async () => {
    // ON CONFLICT DO NOTHING returns no row. The engine must then re-read the
    // winning movement and report a replay, never a balance write.
    const pool = createFakePool([
        inventoryHandlers({ id: 1, sku_key: 'o197-black-m', quantity: 5 }),
        // Same statement is used for the fast path and the read-back: first miss,
        // second hit, which is exactly what a lost race looks like.
        { match: SQL.replay, reply: sequence([{ rows: [] }, { rows: [{ id: 7, no: 900, at: 'x' }] }]) },
        ...LOCATION_HANDLERS,
        { match: SQL.readBal, reply: { rows: [{ location_id: 1, bucket: 'Sellable', qty: 5 }] } },
        { match: SQL.insMov, reply: { rows: [] } }
    ]);
    const out = await ledgerDb.move(pool, {
        skuKey: 'o197-black-m', type: 'RETURN_TO_MANUFACTURER', qty: 1,
        from: { location: 1, bucket: 'Sellable' }, to: null, idempotencyKey: 'race:1'
    });
    assert.equal(out.replayed, true);
    assert.equal(out.movement.no, 900);
    assert.equal(pool.issued(SQL.updBal), 0);
    assert.equal(pool.issued(SQL.commit), 1, 'the no-op still commits cleanly');
});

test('moveMany runs a multi-SKU batch in one transaction with sorted locks', async () => {
    const pool = createFakePool(stdHandlers([{ location_id: 1, bucket: 'Sellable', qty: 10 }]));
    await ledgerDb.moveMany(pool, [
        { skuKey: 'z-sku', type: 'RETURN_TO_MANUFACTURER', qty: 1, from: { location: 1, bucket: 'Sellable' }, to: null },
        { skuKey: 'a-sku', type: 'RETURN_TO_MANUFACTURER', qty: 1, from: { location: 1, bucket: 'Sellable' }, to: null }
    ], { actor: 'sarvesh' });

    assert.equal(pool.state.connects, 1, 'a batch must not take one connection per movement');
    const locked = pool.containing(SQL.advisory).map((e) => e.params[0]);
    assert.deepEqual(locked, [...locked].sort(), 'unsorted lock order is a deadlock waiting to happen');
    assert.equal(pool.issued(SQL.begin), 1);
    assert.equal(pool.issued(SQL.commit), 1);
});

// ── 4. legacy isolation ────────────────────────────────────────────────────

test('no ledger write ever touches the legacy quantity column', async () => {
    const pool = createFakePool(stdHandlers([
        { location_id: 1, bucket: 'Sellable', qty: 10 },
        { location_id: 1, bucket: 'QCHold', qty: 2 }
    ]));
    await ledgerDb.move(pool, {
        skuKey: 'o197-black-m', type: 'QC_PASS', qty: 2,
        from: { location: 1, bucket: 'QCHold' }, to: { location: 1, bucket: 'Sellable' },
        idempotencyKey: 'qc:1'
    });
    await ledgerDb.move(pool, {
        skuKey: 'o197-black-m', type: 'RETURN_IN', qty: 1,
        from: null, to: { location: 3, bucket: 'QCHold' }, idempotencyKey: 'ret:1'
    });

    assert.equal(pool.issued(SQL.updLegacy), 0,
        'Phase 1 is shadow-only: manual_inventory.quantity belongs to the legacy writers');
    assert.equal(pool.issued(/INSERT INTO manual_inventory/i), 0);
});

test('the balance write sends a delta with a non-negative guard, never an absolute qty', async () => {
    // REMOVAL leg (RETURN_TO_MANUFACTURER drains Sellable): the engine must issue
    // a guarded UPDATE, NOT an INSERT whose candidate carries a negative qty.
    const remPool = createFakePool(stdHandlers([{ location_id: 1, bucket: 'Sellable', qty: 10 }]));
    await ledgerDb.move(remPool, {
        skuKey: 'o197-black-m', type: 'RETURN_TO_MANUFACTURER', qty: 3,
        from: { location: 1, bucket: 'Sellable' }, to: null, idempotencyKey: 'wo:6'
    });
    const removal = remPool.containing(SQL.updBal)[0];
    assert.match(removal.sql, /UPDATE wms_stock_balances SET qty = qty \+ \$4/);
    assert.match(removal.sql, /AND qty \+ \$4 >= 0/);
    assert.doesNotMatch(removal.sql, /INSERT INTO wms_stock_balances/);
    // The delta, not a JS-computed total, is what goes to the database.
    assert.equal(removal.params[3], -3);

    // ADDITIVE leg (RETURN_IN fills QCHold): an INSERT ... ON CONFLICT upsert is
    // safe here because the candidate qty is non-negative on both branches.
    const addPool = createFakePool(stdHandlers([{ location_id: 3, bucket: 'QCHold', qty: 0 }]));
    await ledgerDb.move(addPool, {
        skuKey: 'o197-black-m', type: 'RETURN_IN', qty: 2,
        from: null, to: { location: 3, bucket: 'QCHold' }, idempotencyKey: 'ret:6'
    });
    const addition = addPool.containing(SQL.updBal)[0];
    assert.match(addition.sql, /INSERT INTO wms_stock_balances/);
    assert.match(addition.sql, /ON CONFLICT \(sku_key, location_id, bucket\) DO UPDATE SET qty = wms_stock_balances\.qty \+ EXCLUDED\.qty/);
    assert.equal(addition.params[3], 2);
});

test('the JavaScript pre-check refuses a short shelf before anything is appended', async () => {
    const pool = createFakePool(stdHandlers([{ location_id: 1, bucket: 'Sellable', qty: 2 }]));
    await assert.rejects(() => ledgerDb.move(pool, {
        skuKey: 'o197-black-m', type: 'RETURN_TO_MANUFACTURER', qty: 5,
        from: { location: 1, bucket: 'Sellable' }, to: null, idempotencyKey: 'wo:7'
    }), (err) => {
        assert.equal(err.code, 'WMS_SHORT_STOCK');
        assert.equal(err.status, 409);
        assert.match(err.message, /only 2 unit\(s\) available/);
        return true;
    });
    assert.equal(pool.issued(SQL.insMov), 0, 'no ledger row for a movement that cannot land');
    assert.equal(pool.issued(SQL.updBal), 0);
    assert.equal(pool.issued(SQL.rollback), 1);
    assert.equal(pool.issued(SQL.commit), 0);
});

test('the database guard clause is the backstop when a concurrent writer wins', async () => {
    // The JS pre-check passed, yet the row had already drained. The WHERE guard
    // on the upsert turns that into a readable 409 rather than a negative qty.
    const pool = createFakePool([
        { match: SQL.updBal, reply: { rows: [] } },
        { match: /SELECT qty FROM wms_stock_balances/, reply: { rows: [{ qty: 2 }] } }
    ]);
    const client = await pool.connect();
    await assert.rejects(() => ledgerDb.applyBalanceDelta(client, {
        skuKey: 'o197-black-m', locationId: 1, bucket: 'Sellable', delta: -5, nowIso: new Date().toISOString()
    }), (err) => {
        assert.equal(err.code, 'WMS_SHORT_STOCK');
        assert.equal(err.status, 409);
        assert.match(err.message, /1\|Sellable holds only 2 unit\(s\); cannot remove 5/);
        return true;
    });
    client.release();
});

// ── moveOnClient: the composition contract ─────────────────────────────────

test('moveOnClient assumes the caller owns the transaction and takes no new connection', async () => {
    const pool = createFakePool(stdHandlers([{ location_id: 1, bucket: 'Sellable', qty: 9 }]));
    const client = await pool.connect();
    await client.query('BEGIN');
    const out = await ledgerDb.moveOnClient(client, {
        skuKey: 'o197-black-m', type: 'RETURN_TO_MANUFACTURER', qty: 1,
        from: { location: 1, bucket: 'Sellable' }, to: null,
        inventoryRow: { id: 4171, sku_key: 'o197-black-m', quantity: 9 },
        idempotencyKey: 'nested:1'
    });
    await client.query('COMMIT');
    client.release();

    assert.equal(pool.state.connects, 1, 'a nested move() would have taken a second pool slot');
    assert.equal(out.movement.no, 8841);
    assert.equal(pool.issued(SQL.rowLock), 0,
        'the caller already holds the row lock; re-locking hides a sequencing bug');
});

// ── input shape ────────────────────────────────────────────────────────────

test('bad movement shapes are rejected before any SQL runs', async () => {
    const pool = createFakePool(stdHandlers([]));
    const cases = [
        [{ type: 'NOT_A_TYPE' }, 'WMS_ILLEGAL_MOVE'],
        [{ type: 'RETURN_TO_MANUFACTURER', qty: 0 }, 'WMS_INVALID_QTY'],
        [{ type: 'RETURN_TO_MANUFACTURER', qty: 1.5 }, 'WMS_INVALID_QTY'],
        [{ type: 'RETURN_TO_MANUFACTURER', qty: '3' }, 'WMS_INVALID_QTY'],
        [{ type: 'TRANSFER', qty: 1, idempotencyKey: '   ' }, 'WMS_INVALID_IDEMPOTENCY_KEY']
    ];
    for (const [extra, code] of cases) {
        await assert.rejects(() => ledgerDb.move(pool, Object.assign({
            skuKey: 'o197-black-m', from: { location: 1, bucket: 'Sellable' }, to: null
        }, extra)), (err) => {
            assert.equal(err.code, code, `${JSON.stringify(extra)} gave ${err.code}`);
            return true;
        });
    }
    assert.equal(pool.log.length, 0, 'a rejected shape must not reach the database at all');
});

test('a bucket without a location and a location without a bucket are both refused', () => {
    assert.throws(() => ledgerDb.normaliseSide({ bucket: 'Sellable' }, 'from'), { code: 'WMS_ILLEGAL_MOVE' });
    assert.throws(() => ledgerDb.normaliseSide({ location: 3 }, 'to'), { code: 'WMS_ILLEGAL_MOVE' });
    assert.deepEqual(ledgerDb.normaliseSide(null, 'to'), { location: null, bucket: null });
});

// ── reads ──────────────────────────────────────────────────────────────────

test('the stock view is derived with the mandated formulas, never stored', async () => {
    const rows = [
        { location_id: 1, bucket: 'Sellable', qty: 20 },
        { location_id: 2, bucket: 'Packing', qty: 4 },
        { location_id: 1, bucket: 'QCHold', qty: 3 },
        { location_id: 4, bucket: 'Damaged', qty: 1 }
    ];
    const pool = createFakePool([
        { match: SQL.readBal, reply: { rows } },
        { match: SQL.balTotals, reply: { rows: pivot(rows) } }
    ]);
    const view = await ledgerDb.getStockView(pool, 'o197-black-m', { reserved: 6, buffer: 2 });
    assert.equal(view.physical, 28, 'Physical = Sellable + Packing + QCHold + Damaged');
    assert.equal(view.available, 14, 'Available = Sellable − Reserved');
    assert.equal(view.shopify, 12, 'Shopify = max(0, Available − Buffer)');
    assert.equal(pool.issued(SQL.updBal), 0);
    assert.equal(pool.issued(/BEGIN/), 0, 'a read must not open a transaction');
});

test('the Shopify number never goes negative', async () => {
    const rows = [{ location_id: 1, bucket: 'Sellable', qty: 1 }];
    const pool = createFakePool([
        { match: SQL.readBal, reply: { rows } },
        { match: SQL.balTotals, reply: { rows: pivot(rows) } }
    ]);
    const view = await ledgerDb.getStockView(pool, 'o197-black-m', { reserved: 0, buffer: 5 });
    assert.equal(view.available, 1);
    assert.equal(view.shopify, 0);
});

test('the ledger page computes a running physical balance in SQL', async () => {
    const pool = createFakePool([
        { match: /WITH mv AS/, reply: { rows: [] } },
        { match: /COUNT\(\*\)::int AS total/, reply: { rows: [{ total: 0 }] } }
    ]);
    await ledgerDb.getLedgerPage(pool, 'o197-black-m', { limit: 50, type: 'PACK_START' });
    const sql = pool.log[0].sql;
    assert.match(sql, /SUM\(inn - out\) OVER \(ORDER BY at ASC, id ASC/);
    assert.match(sql, /ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW/);
    // Units that leave the building count as out; a bucket-to-bucket move does not.
    assert.match(sql, /CASE WHEN m\.from_bucket IS NULL THEN m\.qty ELSE 0 END AS inn/);
    assert.match(sql, /CASE WHEN m\.to_bucket IS NULL THEN m\.qty ELSE 0 END AS out/);
});

test('openingBaseline is strictly read-only', async () => {
    const pool = createFakePool([
        { match: /FROM manual_inventory/i, reply: { rows: [] } }
    ]);
    await ledgerDb.openingBaseline(pool, { limit: 10 });
    for (const entry of pool.log) {
        assert.equal(/^\s*(INSERT|UPDATE|DELETE)/i.test(entry.sql), false,
            `the baseline probe issued a write: ${entry.sql.slice(0, 60)}`);
    }
});
