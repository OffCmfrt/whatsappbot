'use strict';

/**
 * WMS Phase 1 — the real Postgres suite.
 *
 * Everything the injected fake in wmsFakeDb.js can only *assert about the SQL
 * text*, this file proves against an actual server: advisory-lock serialisation,
 * CHECK constraints, the append-only trigger, the ON CONFLICT guard clause and
 * the partial unique index.
 *
 * IT SKIPS UNLESS WMS_TEST_DB_URL IS SET, and it refuses to run if that variable
 * points at production:
 *
 *   $env:WMS_TEST_DB_URL = 'postgres://wms_test:pw@127.0.0.1:5432/wms_test'
 *   node --test test/wms-db-live.test.js
 *
 * Phase 1 must never be exercised against the live database, so the guard below
 * is deliberately hostile: it compares host and database name against
 * SUPABASE_DB_URL and aborts on a match.
 *
 * The guard fails CLOSED. If SUPABASE_DB_URL is not present there is nothing to
 * compare against, so a non-loopback WMS_TEST_DB_URL is refused outright unless
 * WMS_TEST_DB_CONFIRM_NON_PROD=true is also set. A loopback URL always runs.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const TEST_URL = process.env.WMS_TEST_DB_URL || '';

// ── the production guard ───────────────────────────────────────────────────

function identityOf(url) {
    try {
        const parsed = new URL(url);
        return `${parsed.hostname.toLowerCase()}${parsed.pathname.toLowerCase()}`;
    } catch (_) {
        return String(url).toLowerCase();
    }
}

function hostOf(url) {
    try {
        return new URL(url).hostname.toLowerCase();
    } catch (_) {
        return '';
    }
}

function isProductionUrl(url) {
    const prod = process.env.SUPABASE_DB_URL || '';
    if (!prod) return false;
    return identityOf(prod) === identityOf(url);
}

// Loopback is the only case this file can certify as non-production on its own.
function isLoopback(url) {
    const host = hostOf(url);
    return host === 'localhost' || host === '::1' || host === '0.0.0.0'
        || host === '127.0.0.1' || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/**
 * Fail CLOSED. Comparing against SUPABASE_DB_URL is only a real guard when that
 * variable is actually present; with it unset, isProductionUrl() would answer
 * "not production" for any URL whatsoever, which is the worst possible default
 * for a suite that INSERTs and UPDATEs manual_inventory fixtures. So when there
 * is nothing to compare against, a non-loopback host needs an explicit, loud
 * acknowledgement that it is not production.
 */
function guardError(url) {
    if (!url) return null;
    if (isProductionUrl(url)) {
        return 'WMS_TEST_DB_URL points at the production database (it matches SUPABASE_DB_URL).'
            + ' Phase 1 must be tested on a local or staging database.';
    }
    if (!process.env.SUPABASE_DB_URL && !isLoopback(url)
        && process.env.WMS_TEST_DB_CONFIRM_NON_PROD !== 'true') {
        return `WMS_TEST_DB_URL host "${hostOf(url)}" is not loopback and SUPABASE_DB_URL is unset,`
            + ' so this suite cannot prove the target is not production. Run against a local database'
            + ' or set WMS_TEST_DB_CONFIRM_NON_PROD=true if you are certain this is a staging database.';
    }
    return null;
}

const GUARD_ERROR = guardError(TEST_URL);
const SKIP = TEST_URL ? (GUARD_ERROR || false)
    : 'set WMS_TEST_DB_URL to a local or staging database to run the real-Postgres suite';

test('the suite refuses a production connection string', () => {
    assert.ok(!GUARD_ERROR, GUARD_ERROR || 'guard passed');
});

test('the production guard itself works', () => {
    const had = Object.prototype.hasOwnProperty.call(process.env, 'SUPABASE_DB_URL');
    const previous = process.env.SUPABASE_DB_URL;
    process.env.SUPABASE_DB_URL = 'postgres://user:pw@db.example.supabase.co:5432/postgres';
    try {
        assert.equal(isProductionUrl('postgres://other:pw@db.example.supabase.co:6543/postgres'), true,
            'the same database on the session pooler must still read as production');
        assert.equal(isProductionUrl('postgres://user:pw@127.0.0.1:5432/wms_test'), false);
        assert.equal(isProductionUrl('postgres://user:pw@db.example.supabase.co:5432/other'), false);
        // A production URL must produce a guard error, and loopback must not.
        assert.match(guardError('postgres://x@db.example.supabase.co:5432/postgres'), /production/);
        assert.equal(guardError('postgres://wms_test:pw@127.0.0.1:5432/wms_test'), null);
    } finally {
        if (had) process.env.SUPABASE_DB_URL = previous;
        else delete process.env.SUPABASE_DB_URL;
    }
});

test('with no SUPABASE_DB_URL to compare against, a remote host is still refused', () => {
    const had = Object.prototype.hasOwnProperty.call(process.env, 'SUPABASE_DB_URL');
    const previous = process.env.SUPABASE_DB_URL;
    const hadAck = Object.prototype.hasOwnProperty.call(process.env, 'WMS_TEST_DB_CONFIRM_NON_PROD');
    const previousAck = process.env.WMS_TEST_DB_CONFIRM_NON_PROD;
    delete process.env.SUPABASE_DB_URL;
    delete process.env.WMS_TEST_DB_CONFIRM_NON_PROD;
    try {
        assert.match(
            guardError('postgres://wms_test:pw@staging.internal:5432/wms_test'),
            /cannot prove the target is not production/,
            'an un-comparable remote host must fail closed, not open'
        );
        // The explicit acknowledgement is the only way past it.
        process.env.WMS_TEST_DB_CONFIRM_NON_PROD = 'true';
        assert.equal(guardError('postgres://wms_test:pw@staging.internal:5432/wms_test'), null);
        // Loopback never needs the acknowledgement.
        delete process.env.WMS_TEST_DB_CONFIRM_NON_PROD;
        assert.equal(guardError('postgres://wms_test:pw@localhost:5432/wms_test'), null);
    } finally {
        if (had) process.env.SUPABASE_DB_URL = previous;
        if (hadAck) process.env.WMS_TEST_DB_CONFIRM_NON_PROD = previousAck;
        else delete process.env.WMS_TEST_DB_CONFIRM_NON_PROD;
    }
});

// ── everything below runs only against a real server ───────────────────────

const ledgerDb = require('../src/services/wms/ledger-db');
const wmsSchema = require('../src/database/wmsSchema');
const identity = require('../src/services/wms/identity');
const { createWmsError } = require('../src/services/wms/ledger');

let Pool;
try {
    Pool = require('pg').Pool;
} catch (_) {
    Pool = null;
}

const pool = (TEST_URL && Pool) ? new Pool({
    connectionString: TEST_URL,
    ssl: /localhost|127\.0\.0\.1/.test(TEST_URL) ? false : { rejectUnauthorized: false },
    max: 4,
    application_name: 'wms-phase1-test'
}) : null;

// Every fixture name and idempotency key carries the process id, so a second
// execution of this file cannot replay the first one's movements and read a
// stale balance.
const SKU = `wms-test-${process.pid}-o197-black-m`;
const SKU_B = `wms-test-${process.pid}-o198-white-l`;

async function exec(sql, params) {
    return pool.query(sql, params);
}

/**
 * The scratch database may not have the app's tables yet, so create exactly the
 * slice of manual_inventory the WMS adapter reads. Mirrors
 * src/database/db.js → initializeManualInventoryTables.
 */
async function ensureFixtures() {
    await exec(`CREATE TABLE IF NOT EXISTS manual_inventory (
        id SERIAL PRIMARY KEY,
        product_name VARCHAR(255) NOT NULL,
        category VARCHAR(100),
        size VARCHAR(10) NOT NULL,
        sku_key VARCHAR(255) UNIQUE NOT NULL,
        quantity INTEGER DEFAULT 0,
        reorder_level INTEGER DEFAULT 0,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`);
    await exec(`INSERT INTO manual_inventory (product_name, size, sku_key, quantity)
                VALUES ('WMS Test Tee', 'M', $1, 42), ('WMS Test Tee L', 'L', $2, 7)
                ON CONFLICT (sku_key) DO UPDATE SET quantity = EXCLUDED.quantity`, [SKU, SKU_B]);

    // Step 9 ALTERs hub_operators. It exists in production (the operator login
    // table); the scratch database needs the same slice so the migration can
    // apply cleanly, exactly as it would on a real boot.
    await exec(`CREATE TABLE IF NOT EXISTS hub_operators (
        id SERIAL PRIMARY KEY,
        username VARCHAR(120) UNIQUE NOT NULL,
        is_active BOOLEAN DEFAULT TRUE
    )`);

    const report = await wmsSchema.initializeWmsTables(pool);
    assert.ok(report.ok, `WMS schema did not apply cleanly: ${JSON.stringify(report.steps.filter(s => !s.ok))}`);

    // Deterministic working areas for this run.
    await exec(`INSERT INTO wms_locations (code, kind, status, name)
                VALUES ('TST-A', 'Storage', 'Active', 'Test shelf A'),
                       ('TST-B', 'Storage', 'Active', 'Test shelf B'),
                       ('TST-P', 'Packing',  'Active', 'Test bench')
                ON CONFLICT (code) DO NOTHING`);
}

async function locId(code) {
    const res = await exec('SELECT id FROM wms_locations WHERE code = $1', [code]);
    return Number(res.rows[0].id);
}

async function qty(locationId, bucket) {
    const res = await exec('SELECT qty FROM wms_stock_balances WHERE sku_key = $1 AND location_id = $2 AND bucket = $3', [SKU, locationId, bucket]);
    return res.rows.length ? Number(res.rows[0].qty) : 0;
}

const move = (input) => ledgerDb.move(pool, Object.assign({ actor: 'wms-test' }, input));

// Every test is written to be runnable on a dirty schema, so order them.
test('real database: schema applies and re-applies cleanly', { skip: SKIP }, async () => {
    // manual_inventory + hub_operators must exist first, mirroring the real boot
    // order in db.js (initializeManualInventoryTables runs before WMS), because
    // the ledger carries live foreign keys into them.
    await ensureFixtures();
    const second = await wmsSchema.initializeWmsTables(pool);
    assert.ok(second.ok, `re-apply on an installed schema failed: ${JSON.stringify(second.steps.filter((s) => !s.ok))}`);
    const third = await wmsSchema.initializeWmsTables(pool);
    assert.ok(third.ok, 'the migration must be safe to run on every boot');
    assert.ok(await wmsSchema.wmsSchemaReady(pool));
});

test('real database: all four buckets are storable and nothing else is', { skip: SKIP }, async () => {
    await ensureFixtures();
    const a = await locId('TST-A');
    for (const bucket of ['Sellable', 'Packing', 'QCHold', 'Damaged']) {
        await exec('INSERT INTO wms_stock_balances (sku_key, location_id, bucket, qty) VALUES ($1,$2,$3,1) ON CONFLICT DO NOTHING', [SKU, a, bucket]);
    }
    // The retired three-bucket design and the lowercase spellings must be refused.
    for (const bad of ['Available', 'InTransit', 'sellable', 'packing', 'qc_hold', 'reserved']) {
        await assert.rejects(
            () => exec('INSERT INTO wms_stock_balances (sku_key, location_id, bucket, qty) VALUES ($1,$2,$3,1)', [SKU, a, bad]),
            /violates check constraint/,
            `"${bad}" was accepted as a bucket`
        );
    }
});

test('real database: the legacy quantity column is untouched by ledger writes', { skip: SKIP }, async () => {
    await ensureFixtures();
    await exec('UPDATE manual_inventory SET quantity = 42 WHERE sku_key = $1', [SKU]);
    const before = await exec('SELECT quantity, md5(sku_key || quantity::text) AS checksum FROM manual_inventory WHERE sku_key = $1', [SKU]);

    const a = await locId('TST-A');
    await move({ skuKey: SKU, type: 'INITIAL_STOCK', qty: 10, to: { location: a, bucket: 'Sellable' }, idempotencyKey: `live:seed:${process.pid}` });
    await move({ skuKey: SKU, type: 'PACK_START', qty: 4, from: { location: a, bucket: 'Sellable' }, to: { location: await locId('TST-P'), bucket: 'Packing' }, idempotencyKey: `live:pack:${process.pid}` });
    await move({ skuKey: SKU, type: 'PACK_COMPLETE', qty: 4, from: { location: await locId('TST-P'), bucket: 'Packing' }, to: null, idempotencyKey: `live:done:${process.pid}` });

    const after = await exec('SELECT quantity, md5(sku_key || quantity::text) AS checksum FROM manual_inventory WHERE sku_key = $1', [SKU]);
    assert.equal(after.rows[0].quantity, before.rows[0].quantity);
    assert.equal(after.rows[0].checksum, before.rows[0].checksum);
});

test('real database: an unknown sku_key is refused by the foreign key', { skip: SKIP }, async () => {
    await ensureFixtures();
    const a = await locId('TST-A');
    await assert.rejects(
        () => exec('INSERT INTO wms_stock_balances (sku_key, location_id, bucket, qty) VALUES ($1,$2,$3,1)', ['no-such-sku-xyz', a, 'Sellable']),
        /foreign key constraint|violates foreign key/
    );
});

test('real database: the ledger refuses to remove more than a bucket holds', { skip: SKIP }, async () => {
    await ensureFixtures();
    const a = await locId('TST-A');
    await exec('DELETE FROM wms_stock_balances WHERE sku_key = $1', [SKU]);
    await move({ skuKey: SKU, type: 'INITIAL_STOCK', qty: 3, to: { location: a, bucket: 'Sellable' }, idempotencyKey: `live:tiny:${process.pid}` });

    await assert.rejects(
        () => move({ skuKey: SKU, type: 'DAMAGE_FOUND', qty: 5, from: { location: a, bucket: 'Sellable' }, to: { location: a, bucket: 'Damaged' }, idempotencyKey: `live:over:${process.pid}` }),
        (err) => err.code === 'WMS_SHORT_STOCK' && err.status === 409
    );
    assert.equal(await qty(a, 'Sellable'), 3, 'the failed movement left the balance alone');
});

test('real database: an illegal transition is refused by the table CHECK as well as the code', { skip: SKIP }, async () => {
    await ensureFixtures();
    const a = await locId('TST-A');
    // The semantic transition matrix (which bucket a given movement type may
    // read from / write to) lives in ledger.js isLegalTransition and is covered
    // by the fake-pool suite; the table only enforces the STRUCTURAL invariants
    // documented on wms_movements (valid type, valid bucket label, and that a
    // bucket never exists without its matching location). So the SQL-layer guard
    // we can actually prove when the code is bypassed is wms_mov_from_consistent:
    // a from_bucket with no from_location is rejected by a table CHECK.
    await assert.rejects(
        () => exec(`INSERT INTO wms_movements (type, sku_key, qty, from_bucket, to_location, to_bucket, at)
                    VALUES ('PACK_START', $1, 1, 'Damaged', $2, 'Sellable', now())`, [SKU, a]),
        /check constraint/,
        'a from_bucket with no from_location violates wms_mov_from_consistent even if the code is bypassed'
    );
    await assert.rejects(
        () => exec(`INSERT INTO wms_movements (type, sku_key, qty, at) VALUES ('NOT_A_REAL_MOVE', $1, 1, now())`, [SKU]),
        /check constraint/
    );
    // The retired lowercase spellings must be refused on the history table too.
    await assert.rejects(
        () => exec(`INSERT INTO wms_movements (type, sku_key, qty, to_location, to_bucket, at)
                    VALUES ('INWARD', $1, 1, $2, 'sellable', now())`, [SKU, a]),
        /check constraint/
    );
});

test('real database: the movement log is append-only at the server', { skip: SKIP }, async () => {
    await ensureFixtures();
    const a = await locId('TST-A');
    await move({ skuKey: SKU, type: 'INWARD', qty: 6, to: { location: a, bucket: 'Sellable' }, idempotencyKey: `live:inward:${process.pid}` });
    const row = await exec('SELECT id FROM wms_movements WHERE sku_key = $1 AND type = $2 ORDER BY id DESC LIMIT 1', [SKU, 'INWARD']);
    const id = Number(row.rows[0].id);

    await assert.rejects(() => exec('UPDATE wms_movements SET qty = 999 WHERE id = $1', [id]), /append[- ]only|cannot (update|modify)/i);
    await assert.rejects(() => exec('DELETE FROM wms_movements WHERE id = $1', [id]), /append[- ]only|cannot (delete|modify)/i);
    const still = await exec('SELECT qty FROM wms_movements WHERE id = $1', [id]);
    assert.equal(Number(still.rows[0].qty), 6, 'the original row survived the attempt');
});

test('real database: a duplicate idempotency key cannot create a second movement', { skip: SKIP }, async () => {
    await ensureFixtures();
    const a = await locId('TST-A');
    const key = `live:dup:${process.pid}`;
    await exec('DELETE FROM wms_stock_balances WHERE sku_key = $1', [SKU]);
    await move({ skuKey: SKU, type: 'INWARD', qty: 5, to: { location: a, bucket: 'Sellable' }, idempotencyKey: key });
    const replay = await move({ skuKey: SKU, type: 'INWARD', qty: 5, to: { location: a, bucket: 'Sellable' }, idempotencyKey: key });

    assert.equal(replay.replayed, true);
    assert.equal(await qty(a, 'Sellable'), 5, 'a retry must not double the shelf');
    const count = await exec('SELECT COUNT(*)::int AS n FROM wms_movements WHERE idempotency_key = $1', [key]);
    assert.equal(count.rows[0].n, 1);
});

test('real database: concurrent transfers on one SKU serialise and never go negative', { skip: SKIP }, async () => {
    await ensureFixtures();
    const a = await locId('TST-A');
    const b = await locId('TST-B');
    await exec('DELETE FROM wms_stock_balances WHERE sku_key = $1', [SKU]);
    await move({ skuKey: SKU, type: 'INITIAL_STOCK', qty: 10, to: { location: a, bucket: 'Sellable' }, idempotencyKey: `live:race-seed:${process.pid}` });

    // Ten concurrent transfers of three units each against ten in stock: at most
    // three can succeed, and the loser must fail cleanly rather than corrupt.
    const attempts = await Promise.allSettled(
        Array.from({ length: 10 }, (_, i) => move({
            skuKey: SKU, type: 'TRANSFER', qty: 3,
            from: { location: a, bucket: 'Sellable' }, to: { location: b, bucket: 'Sellable' },
            idempotencyKey: `live:race:${process.pid}:${i}`
        }))
    );
    const ok = attempts.filter((r) => r.status === 'fulfilled').length;
    const failed = attempts.filter((r) => r.status === 'rejected');

    assert.equal(ok, 3, 'exactly three transfers fit in ten units');
    assert.ok(failed.every((r) => r.reason.code === 'WMS_SHORT_STOCK'), 'every loser failed as a clean conflict');
    assert.equal(await qty(a, 'Sellable'), 1, '10 − 9 = 1, no negative and no lost unit');
    assert.equal(await qty(b, 'Sellable'), 9);
});

test('real database: multi-SKU batches roll back completely on the second failure', { skip: SKIP }, async () => {
    await ensureFixtures();
    const a = await locId('TST-A');
    await exec('DELETE FROM wms_stock_balances WHERE sku_key IN ($1,$2)', [SKU, SKU_B]);
    await move({ skuKey: SKU, type: 'INITIAL_STOCK', qty: 2, to: { location: a, bucket: 'Sellable' }, idempotencyKey: `live:b1:${process.pid}` });

    await assert.rejects(() => ledgerDb.moveMany(pool, [
        { skuKey: SKU, type: 'INWARD', qty: 5, to: { location: a, bucket: 'Sellable' }, idempotencyKey: `live:b2:${process.pid}` },
        { skuKey: SKU_B, type: 'PACK_START', qty: 1, from: { location: a, bucket: 'Sellable' }, to: { location: a, bucket: 'Packing' }, idempotencyKey: `live:b3:${process.pid}` }
    ]));

    assert.equal(await qty(a, 'Sellable'), 2, 'the first movement was rolled back with the second');
    const movements = await exec("SELECT COUNT(*)::int AS n FROM wms_movements WHERE idempotency_key = $1", [`live:b2:${process.pid}`]);
    assert.equal(movements.rows[0].n, 0, 'a rolled-back batch leaves no history either');
});

test('real database: reconciliation finds a hand-corrupted balance and only that', { skip: SKIP }, async () => {
    await ensureFixtures();
    const a = await locId('TST-A');
    // Earlier tests deliberately hand-edit wms_stock_balances (resetting a
    // balance without replaying its movements, or seeding a bucket directly), so
    // this SKU's cached balances no longer match its movement log when we get
    // here. reconcile() checks the invariant pool-wide, so first drive this SKU
    // back to a state where ledger == cache by clearing BOTH sides (the
    // append-only trigger is bypassed for the scratch reset, exactly as a
    // migration teardown would be) and re-seeding through the real ledger, which
    // writes a matching movement and balance atomically.
    await exec('SET session_replication_role = replica');
    await exec('DELETE FROM wms_stock_balances WHERE sku_key = $1', [SKU]);
    await exec('DELETE FROM wms_movements WHERE sku_key = $1', [SKU]);
    await exec('RESET session_replication_role');
    await move({ skuKey: SKU, type: 'INITIAL_STOCK', qty: 12, to: { location: a, bucket: 'Sellable' }, idempotencyKey: `live:recon-seed:${process.pid}:${Date.now()}` });
    const reconcile = require('../src/services/wms/reconcile');
    const before = await reconcile.reconcile(pool);
    assert.equal(before.ok, true, `the fixture ledger was already inconsistent: ${JSON.stringify(before.differences.slice(0, 3))}`);

    await exec('UPDATE wms_stock_balances SET qty = qty + 7 WHERE sku_key = $1 AND bucket = $2', [SKU, 'Sellable']);
    const after = await reconcile.reconcile(pool);
    assert.equal(after.ok, false);
    assert.ok(after.differences.some((d) => d.skuKey === SKU && d.drift === 7));

    await exec('UPDATE wms_stock_balances SET qty = qty - 7 WHERE sku_key = $1 AND bucket = $2', [SKU, 'Sellable']);
    assert.equal((await reconcile.reconcile(pool)).ok, true);
});

test('real database: the shadow snapshot writes its own table and nothing else', { skip: SKIP }, async () => {
    await ensureFixtures();
    const reconcile = require('../src/services/wms/reconcile');
    const before = await exec('SELECT quantity FROM manual_inventory WHERE sku_key = $1', [SKU]);
    const result = await reconcile.computeShadowSnapshot(pool, { defaultBuffer: 2, actor: 'wms-test' });

    assert.ok(result.skus >= 2);
    const after = await exec('SELECT quantity FROM manual_inventory WHERE sku_key = $1', [SKU]);
    assert.equal(after.rows[0].quantity, before.rows[0].quantity, 'shadow mode must not touch the live number');

    const snap = await exec('SELECT legacy_quantity, shopify_computed, diff_vs_legacy FROM wms_stock_snapshot WHERE sku_key = $1', [SKU]);
    assert.equal(Number(snap.rows[0].diff_vs_legacy), Number(snap.rows[0].shopify_computed) - Number(snap.rows[0].legacy_quantity));
});

test('real database: a reservation cannot be stacked for the same open order line', { skip: SKIP }, async () => {
    await ensureFixtures();
    const reservationsDb = require('../src/services/wms/reservations-db');
    const a = await locId('TST-A');
    await exec('DELETE FROM wms_reservations WHERE sku_key = $1', [SKU]);
    await move({ skuKey: SKU, type: 'INITIAL_STOCK', qty: 20, to: { location: a, bucket: 'Sellable' }, idempotencyKey: `live:res:${process.pid}` });

    const first = await reservationsDb.reserveOrder(pool, { orderRef: `LIVE-${process.pid}`, items: [{ skuKey: SKU, qty: 3 }] });
    const replay = await reservationsDb.reserveOrder(pool, { orderRef: `LIVE-${process.pid}`, items: [{ skuKey: SKU, qty: 3 }] });

    assert.equal(first.reserved, 1);
    assert.equal(replay.replayed, 1, 'the partial unique index made the retry a no-op');
    assert.equal(replay.lines[0].reservationId, first.lines[0].reservationId);

    const total = await exec("SELECT COALESCE(SUM(qty),0)::int AS n FROM wms_reservations WHERE sku_key = $1 AND state = 'Active'", [SKU]);
    assert.equal(Number(total.rows[0].n), 3, 'the order holds three units, not six');
});

test('real database: the packing lifecycle round-trips back to the original shelf', { skip: SKIP }, async () => {
    await ensureFixtures();
    const reservationsDb = require('../src/services/wms/reservations-db');
    const a = await locId('TST-A');
    const p = await locId('TST-P');
    const ref = `ABORT-${process.pid}`;

    await exec('DELETE FROM wms_stock_balances WHERE sku_key = $1', [SKU]);
    await exec('DELETE FROM wms_reservations WHERE sku_key = $1', [SKU]);
    await move({ skuKey: SKU, type: 'INITIAL_STOCK', qty: 15, to: { location: a, bucket: 'Sellable' }, idempotencyKey: `live:abort-seed:${process.pid}:${Date.now()}` });
    await reservationsDb.reserveOrder(pool, { orderRef: ref, items: [{ skuKey: SKU, qty: 5 }] });

    const start = await reservationsDb.startPacking(pool, { orderRef: ref, skuKey: SKU, qty: 5, packingLocationCode: 'TST-P' });
    assert.equal(await qty(a, 'Sellable'), 10);
    assert.equal(await qty(p, 'Packing'), 5);
    assert.deepEqual(start.picks, [{ locationCode: 'TST-A', qty: 5 }]);

    const abort = await reservationsDb.abortPacking(pool, { orderRef: ref, skuKey: SKU });
    assert.equal(abort.unitsReturned, 5);
    assert.equal(await qty(a, 'Sellable'), 15, 'every unit is back on the shelf it left from');
    assert.equal(await qty(p, 'Packing'), 0);
    assert.equal(abort.reservationsRestored, 1, 'the order still owes the customer, so the claim came back');

    // A second abort must not return the units again.
    const again = await reservationsDb.abortPacking(pool, { orderRef: ref, skuKey: SKU });
    assert.equal(again.unitsReturned, 0);
    assert.equal(await qty(a, 'Sellable'), 15);
});

test('real database: the opening seed is idempotent, which is the cutover bug', { skip: SKIP }, async () => {
    await ensureFixtures();
    const code = `TST-${process.pid}-OPEN`;
    await exec("INSERT INTO wms_locations (code, kind, status, name) VALUES ($1, 'Storage', 'Active', 'Seed target') ON CONFLICT (code) DO NOTHING", [code]);

    // A dedicated SKU so the shared fixture cannot confuse the count.
    const solo = `${SKU}-seed-probe`;
    await exec(`INSERT INTO manual_inventory (product_name, size, sku_key, quantity) VALUES ('Seed Probe', 'M', $1, 9) ON CONFLICT (sku_key) DO UPDATE SET quantity = 9`, [solo]);
    await exec('DELETE FROM wms_stock_balances WHERE sku_key = $1', [solo]);
    await exec('DELETE FROM wms_movements WHERE sku_key = $1', [solo]);

    const first = await ledgerDb.seedOpeningSellable(pool, { items: [{ skuKey: solo, qty: 9 }], locationCode: code, actor: 'wms-test', dryRun: false, acknowledge: 'SEED_OPENING_BALANCES' });
    assert.equal(first.written, 1);
    const seedLoc = await exec('SELECT id FROM wms_locations WHERE code = $1', [code]);
    const after = await exec('SELECT qty FROM wms_stock_balances WHERE sku_key = $1 AND bucket = $2', [solo, 'Sellable']);
    assert.equal(Number(after.rows[0].qty), 9);

    const again = await ledgerDb.seedOpeningSellable(pool, { items: [{ skuKey: solo, qty: 9 }], locationCode: code, actor: 'wms-test', dryRun: false, acknowledge: 'SEED_OPENING_BALANCES' });
    assert.equal(again.written, 1);
    const stillThere = await exec('SELECT qty FROM wms_stock_balances WHERE sku_key = $1 AND bucket = $2', [solo, 'Sellable']);
    assert.equal(Number(stillThere.rows[0].qty), 9, 're-running the seed must not double the opening balance');
    assert.equal(again.plan[0].replayed, true);
    assert.equal(Number(seedLoc.rows[0].id) > 0, true);

    // An unacknowledged live seed is refused before a pool slot is even taken.
    await assert.rejects(
        () => ledgerDb.seedOpeningSellable(pool, { items: [{ skuKey: solo, qty: 9 }], locationCode: code, dryRun: false }),
        (err) => err.code === 'WMS_SEED_NOT_ACKNOWLEDGED' && err.status === 409
    );
});

test('real database: settings rows and flags survive a round trip', { skip: SKIP }, async () => {
    await ensureFixtures();
    const settings = require('../src/services/wms/settings');
    settings.invalidateSettingsCache();
    const stored = await exec('SELECT value FROM wms_settings WHERE key = $1', ['wms_ledger_enabled']);
    assert.equal(stored.rows[0].value, 'false', 'the migration must ship both flags OFF');

    await settings.setSetting(pool, { key: 'default_buffer', value: 3, actor: 'wms-test' });
    settings.invalidateSettingsCache();
    assert.equal((await settings.loadSettings(pool, { fresh: true })).default_buffer, 3);

    await settings.setSetting(pool, { key: 'default_buffer', value: 2, actor: 'wms-test' });
    settings.invalidateSettingsCache();
});

test('real database: locations persistence honours the tested validator', { skip: SKIP }, async () => {
    await ensureFixtures();
    const locationsDb = require('../src/services/wms/locations-db');
    const created = await locationsDb.createLocation(pool, { code: `TST-${process.pid}-S01`, type: 'Storage', rack: 9 }, { actor: 'wms-test' });
    assert.equal(created.created, true);

    const again = await locationsDb.createLocation(pool, { code: `TST-${process.pid}-S01`, type: 'Storage', rack: 9 }, { actor: 'wms-test' });
    assert.equal(again.existing, true, 'a repeated create reports the clash instead of a 500');

    await assert.rejects(
        () => locationsDb.createLocation(pool, { code: 'bad code!!', type: 'Storage' }, { actor: 'wms-test' }),
        (err) => err.message.length > 0
    );
});

test('real database: an inactive location blocks a movement into it', { skip: SKIP }, async () => {
    await ensureFixtures();
    const code = `TST-${process.pid}-OFF`;
    await exec("INSERT INTO wms_locations (code, kind, status, name) VALUES ($1, 'Storage', 'Active', 'To be retired') ON CONFLICT (code) DO NOTHING", [code]);
    await exec("UPDATE wms_locations SET status = 'Inactive' WHERE code = $1", [code]);

    await assert.rejects(
        () => move({ skuKey: SKU, type: 'INWARD', qty: 1, to: { location: code, bucket: 'Sellable' }, idempotencyKey: `live:inactive:${process.pid}` }),
        (err) => err.code === 'WMS_LOCATION_INACTIVE' || err.code === 'WMS_UNKNOWN_LOCATION'
    );
});

test('real database: sku_key remains the join key across an id change', { skip: SKIP }, async () => {
    await ensureFixtures();
    const a = await locId('TST-A');
    const key = `live:identity:${process.pid}`;
    await move({ skuKey: SKU, type: 'INWARD', qty: 1, to: { location: a, bucket: 'Sellable' }, idempotencyKey: key });

    // The surrogate id is never stored as the join key, so the history is readable
    // by sku alone no matter what manual_inventory.id does later.
    const byKey = await exec('SELECT COUNT(*)::int AS n FROM wms_movements WHERE sku_key = $1', [SKU]);
    assert.ok(byKey.rows[0].n > 0);
    const noOrphans = await exec(`SELECT COUNT(*)::int AS n FROM wms_movements m
                                   WHERE m.sku_key = $1
                                     AND m.sku_id IS NOT NULL
                                     AND NOT EXISTS (SELECT 1 FROM manual_inventory i WHERE i.id = m.sku_id)`, [SKU]);
    assert.equal(noOrphans.rows[0].n, 0, 'a stored sku_id must still resolve to a live catalogue row');
});

test('real database: identity helpers agree with the stored mapping', { skip: SKIP }, async () => {
    await ensureFixtures();
    const client = await pool.connect();
    try {
        const id = await identity.resolveSkuId(client, SKU);
        assert.ok(Number.isSafeInteger(id) && id > 0, 'the surrogate is a real integer');
        assert.equal(await identity.resolveSkuKey(client, id), SKU, 'and the mapping round-trips');
    } finally {
        client.release();
    }
});

test('real database: the batch endpoint moves two SKUs in one transaction', { skip: SKIP }, async () => {
    await ensureFixtures();
    const a = await locId('TST-A');
    await exec('DELETE FROM wms_stock_balances WHERE sku_key IN ($1,$2)', [SKU, SKU_B]);
    await ledgerDb.moveMany(pool, [
        { skuKey: SKU, type: 'INWARD', qty: 4, to: { location: a, bucket: 'Sellable' }, idempotencyKey: `live:mm1:${process.pid}` },
        { skuKey: SKU_B, type: 'INWARD', qty: 6, to: { location: a, bucket: 'Sellable' }, idempotencyKey: `live:mm2:${process.pid}` }
    ], { actor: 'wms-test' });

    const totals = await exec('SELECT sku_key, SUM(qty)::int AS qty FROM wms_stock_balances WHERE sku_key IN ($1,$2) GROUP BY sku_key', [SKU, SKU_B]);
    const map = Object.fromEntries(totals.rows.map((r) => [r.sku_key, r.qty]));
    assert.equal(map[SKU], 4);
    assert.equal(map[SKU_B], 6);
});

test('real database: no WMS table holds a foreign key into a second catalogue', { skip: SKIP }, async () => {
    await ensureFixtures();
    const res = await exec(`SELECT tc.table_name, kcu.column_name, ccu.table_name AS foreign_table
                              FROM information_schema.table_constraints tc
                              JOIN information_schema.key_column_usage kcu ON tc.constraint_name = kcu.constraint_name
                              JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = tc.constraint_name
                             WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = current_schema()`);
    const wmsFks = res.rows.filter((r) => String(r.table_name).startsWith('wms_'));
    assert.ok(wmsFks.length > 0, 'the WMS tables should be linked to the catalogue by real foreign keys');
    for (const fk of wmsFks) {
        // A wms_* table may legally reference another wms_* table (balances and
        // movements both point at wms_locations). The invariant under test is
        // that no WMS table reaches into a SECOND external product catalogue:
        // the only non-WMS foreign key target allowed is manual_inventory.
        if (String(fk.foreign_table).startsWith('wms_')) continue;
        assert.equal(fk.foreign_table, 'manual_inventory', `wms table ${fk.table_name} points at ${fk.foreign_table} instead of the canonical catalogue`);
    }
});

test('real database: barcode mint is idempotent, resolves and replaces (plan §6.2)', { skip: SKIP }, async () => {
    await ensureFixtures();
    const bc = require('../src/services/wms/barcodes-db');
    const { validateBarcode } = require('../src/services/wms/barcodes');
    const sku = `wms-test-${process.pid}-bc-single`;
    await exec(`INSERT INTO manual_inventory (product_name, size, sku_key, quantity)
                VALUES ('BC Test Tee', 'M', $1, 5)
                ON CONFLICT (sku_key) DO NOTHING`, [sku]);
    // wms_barcodes has no append-only trigger, but clear any prior run's rows so
    // the idempotency assertion below reads this run alone.
    await exec('DELETE FROM wms_label_prints WHERE sku_key = $1', [sku]);
    await exec('DELETE FROM wms_barcodes WHERE sku_key = $1', [sku]);

    const first = await bc.ensureBarcode(pool, { skuKey: sku, actor: 'wms-test' });
    assert.equal(first.minted, true, 'the first call mints');
    assert.ok(validateBarcode(first.barcode.value), 'the minted code passes the Luhn check');

    const second = await bc.ensureBarcode(pool, { skuKey: sku, actor: 'wms-test' });
    assert.equal(second.minted, false, 'ensureBarcode is idempotent');
    assert.equal(second.barcode.value, first.barcode.value, 'the same live code is returned');

    const resolved = await bc.resolveBarcode(pool, first.barcode.value);
    assert.equal(resolved.skuKey, sku);

    await assert.rejects(
        () => bc.replaceBarcode(pool, { skuKey: sku, actor: 'wms-test' }),
        (e) => e.code === 'WMS_REASON_REQUIRED',
        'a replacement must carry a reason'
    );

    const rep = await bc.replaceBarcode(pool, { skuKey: sku, actor: 'wms-test', reason: 'damaged label' });
    assert.equal(rep.previous, first.barcode.value);
    assert.notEqual(rep.current.value, first.barcode.value, 'a replacement is a brand-new code');
    assert.ok(validateBarcode(rep.current.value));

    await assert.rejects(
        () => bc.resolveBarcode(pool, first.barcode.value),
        (e) => e.code === 'WMS_RETIRED_BARCODE',
        'the retired code is reported distinctly, never silently resolved (§6.6.6)'
    );

    const active = await exec("SELECT value FROM wms_barcodes WHERE sku_key = $1 AND status = 'Active'", [sku]);
    assert.equal(active.rows.length, 1, 'exactly one Active barcode remains');
    assert.equal(active.rows[0].value, rep.current.value);

    const history = await bc.listBarcodes(pool, sku);
    assert.equal(history.length, 2, 'the retired row is retained — nothing is deleted (§4.6)');

    // Tear the whole fixture down: the barcode rows first (they carry the FK into
    // manual_inventory), then the catalogue row, so a later pool-wide assertion
    // such as the opening baseline never sees this test's SKU.
    await exec('DELETE FROM wms_label_prints WHERE sku_key = $1', [sku]);
    await exec('DELETE FROM wms_barcodes WHERE sku_key = $1', [sku]);
    await exec('DELETE FROM manual_inventory WHERE sku_key = $1', [sku]);
});

test('real database: 1,000 concurrent mints yield 1,000 distinct valid codes (§6.2/§20)', { skip: SKIP }, async () => {
    await ensureFixtures();
    const bc = require('../src/services/wms/barcodes-db');
    const { validateBarcode } = require('../src/services/wms/barcodes');
    const N = 1000;
    const prefix = `wms-test-${process.pid}-bcx-`;
    await exec('DELETE FROM wms_label_prints WHERE sku_key LIKE $1', [prefix + '%']);
    await exec('DELETE FROM wms_barcodes WHERE sku_key LIKE $1', [prefix + '%']);
    await exec(`INSERT INTO manual_inventory (product_name, size, sku_key, quantity)
                SELECT 'BC Concurrency', 'M', $1 || g, 1
                  FROM generate_series(1, $2::int) g
                ON CONFLICT (sku_key) DO NOTHING`, [prefix, N]);

    const skus = Array.from({ length: N }, (_, i) => prefix + (i + 1));
    const results = await Promise.all(skus.map((s) => bc.ensureBarcode(pool, { skuKey: s, actor: 'wms-test-concurrent' })));
    const values = results.map((r) => r.barcode.value);

    assert.equal(new Set(values).size, N, 'the sequence gave no two concurrent mints the same code');
    assert.ok(values.every((v) => validateBarcode(v)), 'every minted code passes the Luhn check');

    const dupes = await exec(`SELECT sku_key FROM wms_barcodes
                               WHERE sku_key LIKE $1 AND status = 'Active'
                               GROUP BY sku_key HAVING COUNT(*) > 1`, [prefix + '%']);
    assert.equal(dupes.rows.length, 0, 'the partial-unique-active index held under concurrency');

    // Remove the entire footprint. Leaving 1,000 unsynced catalogue rows behind
    // would push the fixtures out of the opening baseline's limit 500 window in a
    // later test — a cross-test pollution the suite must not tolerate.
    await exec('DELETE FROM wms_label_prints WHERE sku_key LIKE $1', [prefix + '%']);
    await exec('DELETE FROM wms_barcodes WHERE sku_key LIKE $1', [prefix + '%']);
    await exec('DELETE FROM manual_inventory WHERE sku_key LIKE $1', [prefix + '%']);
});

// ── Phase 3: stock counts (plan §7) ────────────────────────────────────────
//
// The count lifecycle is the one place a physical reading becomes a number that
// either queues a correction (Cycle) or writes opening stock (GoLive). These run
// against the same schema/fixtures as the rest of the file.
//
// Barcodes are SKU-level labels (§6.2 / uq_wms_barcode_active_sku): one live
// label per sku_key, shared by every identical unit. Counting N units therefore
// means reading that ONE label N times, each read a distinct scan event with its
// own idempotency key, and counted rises to N. A repeated EVENT id — a network
// retry of one physical read — must never raise counted again; that is exactly
// what UNIQUE (session_id, idempotency_key) guarantees. The reviewer's recount
// stays a supervised correction after submit, never the ordinary way to enter a
// quantity.

const countsDb = require('../src/services/wms/counts-db');
const barcodesDb = require('../src/services/wms/barcodes-db');
const { randomUUID } = require('node:crypto');

// The SKU's single live label, minted on first use through the Phase 2 module so
// the code is valid, unique and Active by construction (no blind probing).
async function liveLabel(skuKey, actor) {
    const res = await barcodesDb.ensureBarcode(pool, { skuKey, actor: actor || 'counter' });
    return res.barcode.value;
}

async function clearCountFootprint(skuKeys) {
    // Movements are append-only, so a scratch reset lowers the trigger exactly the
    // way the migration and the final cleanup test do.
    await exec('SET session_replication_role = replica');
    try {
        for (const s of skuKeys) {
            await exec('DELETE FROM wms_count_scans WHERE sku_key = $1', [s]);
            await exec('DELETE FROM wms_count_lines WHERE sku_key = $1', [s]);
            await exec('DELETE FROM wms_adjustments WHERE sku_key = $1', [s]);
            await exec('DELETE FROM wms_stock_balances WHERE sku_key = $1', [s]);
            await exec('DELETE FROM wms_movements WHERE sku_key = $1', [s]);
            await exec('DELETE FROM wms_barcodes WHERE sku_key = $1', [s]);
            await exec('DELETE FROM manual_inventory WHERE sku_key = $1', [s]);
        }
    } finally {
        await exec('RESET session_replication_role');
    }
}

async function sellable(skuKey, locationId) {
    const res = await exec("SELECT COALESCE(SUM(qty),0)::int AS n FROM wms_stock_balances WHERE sku_key = $1 AND location_id = $2 AND bucket = 'Sellable'", [skuKey, locationId]);
    return res.rows[0].n;
}

// Scan one physical read: a fresh event id unless one is supplied (used to replay
// the same id on a network retry).
async function scanUnit(sessionId, code, actor, idempotencyKey) {
    return countsDb.scan(pool, { sessionId, barcode: code, actor: actor || 'counter', idempotencyKey: idempotencyKey || randomUUID() });
}

test('real database: repeated scans of one SKU label count units; a replayed event id does not (§7.2)', { skip: SKIP }, async () => {
    await ensureFixtures();
    await locId('TST-A');
    const sc = `wms-test-${process.pid}-cycle-1`;
    await exec(`INSERT INTO manual_inventory (product_name, size, sku_key, quantity) VALUES ('Cycle Tee', 'M', $1, 0) ON CONFLICT (sku_key) DO NOTHING`, [sc]);
    const label = await liveLabel(sc);

    const s0 = await countsDb.createSession(pool, { kind: 'Cycle', actor: 'counter', blind: true });
    assert.equal(s0.blind, true, 'a count is blind by default (§7.3)');
    // §7.2 panel 2 before panel 1: nothing counts until a shelf is set.
    await assert.rejects(() => scanUnit(s0.id, label), (e) => e.code === 'WMS_LOCATION_REQUIRED');
    await countsDb.selectShelf(pool, { sessionId: s0.id, code: 'TST-A', actor: 'counter' });
    await assert.rejects(() => scanUnit(s0.id, 'OFC9999999990'), (e) => e.code === 'WMS_UNKNOWN_BARCODE');

    // Requirement 1 — one label, two DISTINCT accepted events → counted 2.
    const one = await scanUnit(s0.id, label);
    assert.equal(one.line.counted, 1);
    const two = await scanUnit(s0.id, label);
    assert.equal(two.line.counted, 2, 'a second physical unit of one SKU increments the same line (§7.2)');
    assert.equal((await countsDb.getCount(pool, s0.id)).lines.length, 1, 'both units share one sku×shelf line');

    // Requirement 2 — replay the SAME event id → counted holds, one scan row only.
    const replayKey = randomUUID();
    const third = await scanUnit(s0.id, label, 'counter', replayKey);
    assert.equal(third.line.counted, 3);
    const replay = await scanUnit(s0.id, label, 'counter', replayKey);
    assert.equal(replay.duplicate, true, 'a replay is recognised, not a rejection');
    assert.equal(replay.line.counted, 3, 'replaying one read must never increment again');
    const scanRows = await exec('SELECT COUNT(*)::int AS n FROM wms_count_scans WHERE session_id = $1 AND idempotency_key = $2', [s0.id, replayKey]);
    assert.equal(scanRows.rows[0].n, 1, 'the retried event is stored exactly once (§7.2)');

    // Every scan needs an event id.
    await assert.rejects(() => countsDb.scan(pool, { sessionId: s0.id, barcode: label, actor: 'counter' }), (e) => e.code === 'WMS_SCAN_KEY_REQUIRED');
    // A count with no lines cannot be submitted.
    const empty = await countsDb.createSession(pool, { kind: 'Cycle', actor: 'counter' });
    await countsDb.selectShelf(pool, { sessionId: empty.id, code: 'TST-A', actor: 'counter' });
    await assert.rejects(() => countsDb.submit(pool, { sessionId: empty.id, actor: 'counter' }), (e) => e.code === 'WMS_EMPTY_COUNT');

    await clearCountFootprint([sc]);
});

test('real database: one SKU at two shelves stays separate and a cycle recount stays supervised (§7.2/§7.3)', { skip: SKIP }, async () => {
    await ensureFixtures();
    const a = await locId('TST-A');
    const b = await locId('TST-B');
    const sc = `wms-test-${process.pid}-cycle-2`;
    const gh = `wms-test-${process.pid}-cycle-ghost`;
    for (const s of [sc, gh]) {
        await exec(`INSERT INTO manual_inventory (product_name, size, sku_key, quantity) VALUES ('Cycle Tee', 'M', $1, 0) ON CONFLICT (sku_key) DO NOTHING`, [s]);
    }
    const label = await liveLabel(sc);
    await move({ skuKey: gh, type: 'INITIAL_STOCK', qty: 3, to: { location: a, bucket: 'Sellable' }, idempotencyKey: `live:cyc2-ghost:${process.pid}` });

    const s0 = await countsDb.createSession(pool, { kind: 'Cycle', actor: 'counter', blind: true });
    // Requirement 4 — the SAME label counted at two shelves yields two lines.
    await countsDb.selectShelf(pool, { sessionId: s0.id, code: 'TST-A', actor: 'counter' });
    await scanUnit(s0.id, label);
    await scanUnit(s0.id, label); // 2 at shelf A
    await countsDb.selectShelf(pool, { sessionId: s0.id, code: 'TST-B', actor: 'counter' });
    const atB = await scanUnit(s0.id, label);
    assert.equal(atB.line.locationId, b);
    assert.equal(atB.line.counted, 1, 'shelf B has its own line starting at one');
    const view = await countsDb.getCount(pool, s0.id);
    assert.equal(view.lines.length, 2, 'one SKU × two shelves is two lines');
    assert.equal('expected' in view.lines[0], false, 'blind hides the system number while Open (§7.3)');

    await countsDb.submit(pool, { sessionId: s0.id, actor: 'counter' });
    const done = await countsDb.getCount(pool, s0.id);
    assert.equal(done.lines.find((l) => l.locationId === a).expected, 0, 'no stock was seeded for the scanned sku');
    const ghost = done.ghosts.find((g) => g.skuKey === gh);
    assert.ok(ghost, 'an expected-but-uncounted sku surfaces as a ghost row (§7.3)');
    assert.equal(ghost.difference, -3);

    // Recount is a supervisor correction after submit: it never overwrites counted.
    const rc = await countsDb.recount(pool, { sessionId: s0.id, skuKey: sc, locationId: a, recount: 5, actor: 'manager' });
    assert.equal(rc.counted, 2, 'recount leaves the counter\'s scanned number intact');
    assert.equal(rc.recount, 5);
    assert.equal(rc.final, 5);

    // Approving a cycle raises Pending adjustments and moves no live stock (§7.1).
    const before = await sellable(sc, a);
    const appr = await countsDb.approve(pool, { sessionId: s0.id, actor: 'manager' });
    assert.equal(appr.session.state, 'Approved');
    assert.ok(appr.adjustmentsQueued >= 1, 'the counted-vs-system difference is queued for §8.4');
    assert.equal(await sellable(sc, a), before, 'a cycle approval moves no stock itself');

    await clearCountFootprint([sc, gh]);
});

test('real database: a go-live count writes opening stock only through a second person (§7.1/§7.5)', { skip: SKIP }, async () => {
    await ensureFixtures();
    const b = await locId('TST-B');
    const gs = `wms-test-${process.pid}-golive-1`;
    await exec(`INSERT INTO manual_inventory (product_name, size, sku_key, quantity) VALUES ('GoLive Tee', 'M', $1, 0) ON CONFLICT (sku_key) DO NOTHING`, [gs]);

    // A go-live is the one count that needs the count-mode flag raised (§7.4).
    await assert.rejects(() => countsDb.createSession(pool, { kind: 'GoLive', actor: 'auditor', countMode: false }), (e) => e.code === 'WMS_COUNT_MODE_REQUIRED');
    // It cannot run twice once one has been approved.
    await assert.rejects(() => countsDb.createSession(pool, { kind: 'GoLive', actor: 'auditor', countMode: true, goLiveAlreadyApproved: true }), (e) => e.code === 'WMS_GOLIVE_ALREADY_APPROVED');

    const label = await liveLabel(gs, 'auditor');
    const sess = await countsDb.createSession(pool, { kind: 'GoLive', actor: 'auditor', countMode: true, goLiveAlreadyApproved: false });
    await countsDb.selectShelf(pool, { sessionId: sess.id, code: 'TST-B', actor: 'auditor' });
    // Three identical units are three distinct scans of the one label (§7.5)...
    await scanUnit(sess.id, label, 'auditor');
    await scanUnit(sess.id, label, 'auditor');
    const replayKey = randomUUID();
    await scanUnit(sess.id, label, 'auditor', replayKey);
    // ...and a network retry of the last read must not add a phantom fourth unit.
    await scanUnit(sess.id, label, 'auditor', replayKey);
    await countsDb.submit(pool, { sessionId: sess.id, actor: 'auditor' });

    // The auditor who ran the count cannot approve their own go-live (§7.1).
    await assert.rejects(() => countsDb.approve(pool, { sessionId: sess.id, actor: 'auditor' }), (e) => e.code === 'WMS_GOLIVE_SELF_APPROVAL' && e.status === 403);

    // A second person approves; the opening balance equals the three counted units.
    assert.equal(await sellable(gs, b), 0, 'nothing is written before approval');
    const appr = await countsDb.approve(pool, { sessionId: sess.id, actor: 'manager' });
    assert.equal(appr.movements, 1, 'one INITIAL_STOCK for the one counted line');
    assert.equal(await sellable(gs, b), 3, 'the three accepted scans became the opening sellable balance');
    const mv = await exec("SELECT qty FROM wms_movements WHERE sku_key = $1 AND type = 'INITIAL_STOCK'", [gs]);
    assert.equal(Number(mv.rows[0].qty), 3, 'the replayed retry did not inflate opening stock');

    await clearCountFootprint([gs]);
});

test('real database: cleanup leaves the scratch schema usable', { skip: SKIP }, async () => {
    await ensureFixtures();
    // This is the teardown of the scratch data, not a business operation. The
    // movements table is append-only by design (invariant 2, proven by the
    // append-only test above), so a scratch reset must disable the trigger the
    // way the migration itself does rather than pretend the DELETE is legal.
    await exec('SET session_replication_role = replica');
    await exec('DELETE FROM wms_reservations WHERE sku_key IN ($1,$2)', [SKU, SKU_B]);
    await exec('DELETE FROM wms_stock_balances WHERE sku_key IN ($1,$2)', [SKU, SKU_B]);
    await exec('DELETE FROM wms_movements WHERE sku_key IN ($1,$2)', [SKU, SKU_B]);
    await exec('DELETE FROM wms_stock_snapshot WHERE sku_key IN ($1,$2)', [SKU, SKU_B]);
    await exec('RESET session_replication_role');
    const leftover = await exec('SELECT COUNT(*)::int AS n FROM wms_stock_balances WHERE sku_key IN ($1,$2)', [SKU, SKU_B]);
    assert.equal(leftover.rows[0].n, 0, 'the scratch balances were cleared');
});

// The pool must outlive every test, so close it once, after the whole run.
test.after(async () => {
    if (pool) await pool.end();
});

/** Also proves the baseline read a cutover decision has to be made on. */
test('real database: the opening baseline compares legacy against the buckets', { skip: SKIP }, async () => {
    await ensureFixtures();
    // This scratch database is shared by every suite, and the baseline is ordered by
    // sku_key. The fixture SKUs start with "wms-", which sorts after the p5-/p6- peers,
    // so a 500-row read used to cut them off entirely and the fixture disappeared from
    // its own assertion. Read the whole catalogue instead — openingBaseline caps itself.
    const baseline = await ledgerDb.openingBaseline(pool, { limit: 5000 });
    const mine = baseline.rows.find((r) => r.skuKey === SKU);
    assert.ok(mine, 'the fixture SKU must appear in the baseline');
    assert.equal(mine.legacyQuantity, 42, 'the legacy number is reported as-is, never corrected');
    assert.ok(Number.isInteger(mine.wmsSellable));
    assert.equal(baseline.unsynced, baseline.rows.filter((r) => r.needsOpeningBalance).length);
});

/** Keep the unused-import contract honest. */
test('the error helper is exercised by the fake-pool suite too', () => {
    assert.equal(typeof createWmsError, 'function');
});
