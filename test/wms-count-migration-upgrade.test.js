'use strict';

/**
 * WMS Phase 4 (acceptance §I) — the count-scan idempotency MIGRATION UPGRADE path.
 *
 * The corrective block in add_wms_ledger.sql §14 must upgrade a database that
 * already holds HISTORICAL scans under the old per-value guard without losing a
 * single row, and it must be safe to replay (boot runs it every time). This
 * proves both, against a real Postgres, on an isolated scratch table so it never
 * disturbs the shared wms_count_scans used by the other live suite:
 *
 *   1. build the PRE-migration shape — no idempotency_key column, a UNIQUE
 *      (session_id, barcode_value) constraint carrying the exact legacy name
 *      wms_count_scans_session_id_barcode_value_key, plus historical rows;
 *   2. run the four corrective statements TWICE (idempotency);
 *   3. assert every historical row survives with NULL key, the column is added,
 *      the legacy constraint is retired, the partial per-event index exists;
 *   4. assert the semantic flip: two reads of the same barcode now coexist, but
 *      a replayed scan event (same idempotency_key) is still rejected.
 *
 * It SKIPS unless WMS_TEST_DB_URL points at loopback, reusing the hostile
 * production guard from the Phase 1 live suite.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const TEST_URL = process.env.WMS_TEST_DB_URL || '';

function hostOf(url) {
    try { return new URL(url).hostname.toLowerCase(); } catch (_) { return ''; }
}
function isLoopback(url) {
    const h = hostOf(url);
    return h === 'localhost' || h === '::1' || h === '0.0.0.0' || h === '127.0.0.1' || /^127\.\d+\.\d+\.\d+$/.test(h);
}
function guardError(url) {
    if (!url) return 'no url';
    const prod = process.env.SUPABASE_DB_URL || '';
    if (prod) {
        try {
            const a = new URL(prod), b = new URL(url);
            if (`${a.hostname}${a.pathname}`.toLowerCase() === `${b.hostname}${b.pathname}`.toLowerCase()) {
                return 'points at production';
            }
        } catch (_) { /* fall through */ }
    }
    if (!prod && !isLoopback(url) && process.env.WMS_TEST_DB_CONFIRM_NON_PROD !== 'true') {
        return 'cannot prove non-production';
    }
    return null;
}

const SKIP = TEST_URL ? (guardError(TEST_URL) || false)
    : 'set WMS_TEST_DB_URL to a local database to run the migration-upgrade suite';

let Pool;
try { Pool = require('pg').Pool; } catch (_) { Pool = null; }

const SCRATCH = 'wms_count_scans_upg_scratch';
const LEGACY_CONSTRAINT = 'wms_count_scans_session_id_barcode_value_key';
const IDX_EVENT = 'uq_wms_count_scan_idem_scratch';
const IDX_BARCODE = 'idx_wms_count_scans_barcode_scratch';

const pool = (TEST_URL && Pool && !SKIP) ? new Pool({
    connectionString: TEST_URL,
    ssl: /localhost|127\.0\.0\.1/.test(TEST_URL) ? false : { rejectUnauthorized: false },
    max: 2,
    application_name: 'wms-count-upgrade-test'
}) : null;

const exec = (sql, params) => pool.query(sql, params);

// The four corrective statements, verbatim in shape from §14, retargeted at the
// scratch table/index names so the shared schema is untouched.
function correctiveStatements() {
    return [
        `ALTER TABLE ${SCRATCH} ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(160);`,
        `ALTER TABLE ${SCRATCH} DROP CONSTRAINT IF EXISTS ${LEGACY_CONSTRAINT};`,
        `CREATE UNIQUE INDEX IF NOT EXISTS ${IDX_EVENT} ON ${SCRATCH}(session_id, idempotency_key) WHERE idempotency_key IS NOT NULL;`,
        `CREATE INDEX IF NOT EXISTS ${IDX_BARCODE} ON ${SCRATCH}(session_id, barcode_value);`
    ];
}

async function teardown() {
    if (!pool) return;
    await exec(`DROP TABLE IF EXISTS ${SCRATCH}`);
}

async function buildLegacyShape() {
    await exec(`DROP TABLE IF EXISTS ${SCRATCH}`);
    // The pre-migration table: no idempotency_key, the old per-value UNIQUE guard.
    await exec(`CREATE TABLE ${SCRATCH} (
        id            BIGSERIAL PRIMARY KEY,
        session_id    INTEGER      NOT NULL,
        barcode_value VARCHAR(13)  NOT NULL,
        sku_key       VARCHAR(255) NOT NULL,
        location_id   INTEGER      NOT NULL,
        actor         VARCHAR(120) NOT NULL,
        at            TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT ${LEGACY_CONSTRAINT} UNIQUE (session_id, barcode_value)
    )`);
    // Historical scans recorded before the fix: distinct barcodes per session
    // (the only thing the old guard allowed), a few sessions.
    const rows = [
        [7001, 'OFC0000000100', 'o197-black-m'],
        [7001, 'OFC0000000101', 'o197-black-l'],
        [7001, 'OFC0000000102', 'o198-white-m'],
        [7002, 'OFC0000000100', 'o197-black-m'], // same label, another session
        [7002, 'OFC0000000103', 'o199-blue-s']
    ];
    for (const [sid, bc, sku] of rows) {
        await exec(`INSERT INTO ${SCRATCH}(session_id, barcode_value, sku_key, location_id, actor)
                    VALUES ($1,$2,$3,$4,$5)`, [sid, bc, sku, 1, 'legacy-actor']);
    }
    return rows.length;
}

test('the count-scan migration upgrade preserves history and is replay-safe', { skip: SKIP }, async (t) => {
    const historicalCount = await buildLegacyShape();
    t.after(teardown);

    // Snapshot the exact historical rows so we can prove none are lost/changed.
    const before = await exec(`SELECT id, session_id, barcode_value, sku_key, location_id, actor
                               FROM ${SCRATCH} ORDER BY id`);
    assert.equal(before.rowCount, historicalCount, 'the legacy table starts with the historical scans');

    // Apply the corrective migration TWICE — boot runs it on every start.
    // Sequentially: the per-event index depends on the column the first
    // statement adds, so the four statements have a fixed order.
    const stmts = correctiveStatements();
    const applyOnce = async () => { for (const s of stmts) await exec(s); };
    await applyOnce();
    await applyOnce();

    // 1. The idempotency_key column now exists.
    const col = await exec(`SELECT 1 FROM information_schema.columns
                            WHERE table_name = $1 AND column_name = 'idempotency_key'`, [SCRATCH]);
    assert.equal(col.rowCount, 1, 'the additive column was applied');

    // 2. The legacy per-value constraint is retired.
    const con = await exec(`SELECT conname FROM pg_constraint
                            WHERE conrelid = $1::regclass AND conname = $2`, [SCRATCH, LEGACY_CONSTRAINT]);
    assert.equal(con.rowCount, 0, 'the old per-barcode UNIQUE guard was dropped');

    // 3. The partial per-event index exists.
    const idx = await exec(`SELECT indexname FROM pg_indexes WHERE tablename = $1 AND indexname = $2`, [SCRATCH, IDX_EVENT]);
    assert.equal(idx.rowCount, 1, 'the per-event idempotency index was created');

    // 4. Every historical row is intact, unchanged, and carries a NULL key.
    const after = await exec(`SELECT id, session_id, barcode_value, sku_key, location_id, actor, idempotency_key
                              FROM ${SCRATCH} ORDER BY id`);
    assert.equal(after.rowCount, historicalCount, 'no historical scan was deleted by the migration');
    const pick = (r) => ({ id: r.id, session_id: r.session_id, barcode_value: r.barcode_value, sku_key: r.sku_key, location_id: r.location_id, actor: r.actor });
    for (let i = 0; i < before.rowCount; i++) {
        assert.deepEqual(pick(after.rows[i]), pick(before.rows[i]), 'historical columns are byte-for-byte preserved');
        assert.equal(after.rows[i].idempotency_key, null, 'historical rows keep a NULL event key (§14)');
    }

    // 5. The semantic flip the fix was for.
    //    Two reads of the same label in one session now coexist (units of one SKU).
    await exec(`INSERT INTO ${SCRATCH}(session_id, barcode_value, sku_key, location_id, actor, idempotency_key)
                VALUES (7001,'OFC0000000100','o197-black-m',1,'new','ev-A')`);
    await exec(`INSERT INTO ${SCRATCH}(session_id, barcode_value, sku_key, location_id, actor, idempotency_key)
                VALUES (7001,'OFC0000000100','o197-black-m',1,'new','ev-B')`);
    const dupes = await exec(`SELECT count(*)::int AS n FROM ${SCRATCH}
                              WHERE session_id = 7001 AND barcode_value = 'OFC0000000100'`);
    assert.equal(dupes.rows[0].n, 3, 'a repeated label counts separate units after the upgrade');

    //    ...but a replayed scan EVENT (same idempotency_key) is still refused.
    await assert.rejects(
        () => exec(`INSERT INTO ${SCRATCH}(session_id, barcode_value, sku_key, location_id, actor, idempotency_key)
                    VALUES (7001,'OFC0000000100','o197-black-m',1,'new','ev-A')`),
        /duplicate key value/i,
        'a network replay of one read is stored exactly once (§7.2)'
    );
});

test('the migration never drops a historical row even when run on an already-upgraded schema', { skip: SKIP }, async (t) => {
    await buildLegacyShape();
    t.after(teardown);
    const stmts = correctiveStatements();
    const applyOnce = async () => { for (const s of stmts) await exec(s); };
    for (let round = 0; round < 3; round++) await applyOnce();
    const n = await exec(`SELECT count(*)::int AS n FROM ${SCRATCH}`);
    assert.equal(n.rows[0].n, 5, 'three applications still keep all five historical scans');
});

test.after(async () => { if (pool) await pool.end(); });
