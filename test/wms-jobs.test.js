'use strict';

/**
 * WMS Phase 6 — plan §22 job suite and health endpoint (UNIT TIER, no database).
 *
 * What this file proves with the fake pool from wmsFakeDb.js:
 *   • all seven §22 rows exist, each with a real cadence and a valid cron;
 *   • the run ledger round-trips and still lists jobs that have never run;
 *   • a manual trigger of the hourly purge is refused BEFORE any statement is
 *     issued (§10.3 forbids an operator-triggered delete of evidence);
 *   • /wms/health returns exactly the §22 keys, reads its numbers from the run
 *     ledger instead of re-deriving them, and never overstates R2;
 *   • the manual_inventory mirror writes nothing at all while its flag is off,
 *     refuses an empty ledger, and refuses a run whose blast radius is too wide.
 *
 * The same flows against a real PostgreSQL (real SQL, real UPDATE) are in
 * test/wms-phase6.test.js under "§22 jobs against a real database".
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const jobs = require('../src/services/wms/jobs');
const mirror = require('../src/services/wms/mirror');
const settings = require('../src/services/wms/settings');
const jobsCron = require('../src/services/wms/wmsJobsCron');
const { createFakePool } = require('./wmsFakeDb');

const wmsCode = (code) => (err) => err && err.code === code;
const SELECT_RUNS = /FROM wms_job_runs/;
const INSERT_RUNS = /INSERT INTO wms_job_runs/;
const UPDATE_LEGACY = /UPDATE\s+manual_inventory/i;

/** A `wms_job_runs` table in memory, addressed by the statements jobs.js issues. */
function jobsPool(initialRuns = []) {
    const rows = new Map(initialRuns.map((r) => [r.job, Object.assign({}, r)]));
    const pool = createFakePool([
        { match: /SELECT 1 AS ok/, reply: { rows: [{ ok: 1 }] } },
        {
            match: INSERT_RUNS, reply: (sql, params) => {
                const [job, cadence, lastRunAt, lastStatus, lastDetail, lastCounters, lastError] = params;
                const prev = rows.get(job);
                rows.set(job, {
                    job, cadence, last_run_at: lastRunAt, last_status: lastStatus,
                    last_detail: lastDetail, last_counters: lastCounters, last_error: lastError,
                    runs: prev ? Number(prev.runs || 0) + 1 : 1
                });
                return { rows: [], rowCount: 1 };
            }
        },
        { match: SELECT_RUNS, reply: () => ({ rows: [...rows.values()].map((r) => Object.assign({}, r)) }) }
    ]);
    pool.rows = rows;
    return pool;
}

/** Temporarily pin WMS settings through the env override, then restore exactly. */
async function withEnv(values, work) {
    const saved = {};
    Object.keys(values).forEach((k) => { saved[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined; process.env[k] = values[k]; });
    settings.invalidateSettingsCache();
    try { return await work(); } finally {
        Object.keys(values).forEach((k) => { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; });
        settings.invalidateSettingsCache();
    }
}

/** One derived row in the shape mirror.js reads back from `WITH derived AS (…)`. */
function derivedRow(skuKey, current, derived) {
    return {
        sku_key: skuKey, current_qty: current, sellable: derived, reserved: 0, buffer: 0,
        derived_qty: derived, delta: derived - current
    };
}

// ── the §22 table ───────────────────────────────────────────────────────────

test('all seven §22 jobs are defined, each with a cadence and a runnable cron', () => {
    const expected = ['balance_reconcile', 'manual_inventory_mirror', 'video_purge', 'idle_session_sweep',
        'po_expected_date', 'failed_upload_retry', 'label_queue_check'];
    assert.deepEqual([...jobs.JOB_NAMES].sort(), expected.sort(), 'no §22 row is missing and nothing invented was added');
    const cron = require('node-cron');
    for (const name of jobs.JOB_NAMES) {
        const meta = jobs.JOBS[name];
        assert.ok(meta.title, `${name} has a human title for the hub`);
        assert.ok(meta.cadence, `${name} states its §22 cadence`);
        assert.ok(cron.validate(meta.cron), `${name} cron "${meta.cron}" is a real expression`);
    }
    // The plan's words survive into the data, not just into comments.
    assert.match(jobs.JOBS.balance_reconcile.cadence, /nightly/i);
    assert.match(jobs.JOBS.manual_inventory_mirror.cadence, /every write/i);
    assert.match(jobs.JOBS.video_purge.cadence, /hourly/i);
    assert.match(jobs.JOBS.idle_session_sweep.cadence, /idleMinutes/);
    assert.match(jobs.JOBS.failed_upload_retry.cadence, /5 min/);
    assert.equal(Object.isFrozen(jobs.JOBS), true, 'the table cannot be mutated at runtime');
});

test('the timers cover every job except the purge, which already has its own cron file', () => {
    const scheduled = jobsCron.schedules();
    assert.deepEqual(Object.keys(scheduled).sort(), jobs.JOB_NAMES.filter((n) => n !== 'video_purge').sort());
    assert.equal(jobsCron.SCHEDULED.includes('video_purge'), false,
        'videoRetentionCron.js owns the hourly purge; scheduling it twice would only make the audit trail ambiguous');
});

// ── the run ledger ──────────────────────────────────────────────────────────

test('listRuns reports every §22 job even when none has ever run', async () => {
    const list = await jobs.listRuns(jobsPool());
    assert.equal(list.length, jobs.JOB_NAMES.length);
    for (const row of list) {
        assert.equal(row.lastStatus, 'never');
        assert.equal(row.runs, 0);
        assert.equal(row.lastCounters, null);
        assert.equal(typeof row.manuallyRunnable, 'boolean');
    }
    const purge = list.find((r) => r.job === 'video_purge');
    assert.equal(purge.manuallyRunnable, false, 'the UI renders this row as "Schedule only"');
});

test('a missing wms_job_runs table degrades to "never", not an error page', async () => {
    const missing = createFakePool([{ match: SELECT_RUNS, reply: Object.assign(new Error('relation "wms_job_runs" does not exist'), { code: '42P01' }) }]);
    const list = await jobs.listRuns(missing);
    assert.equal(list.length, jobs.JOB_NAMES.length);
    assert.ok(list.every((r) => r.lastStatus === 'never'));
});

test('recordRun upserts one row per job and counts repeat runs', async () => {
    const pool = jobsPool();
    const now = new Date('2026-12-06T03:00:00.000Z');
    assert.equal(await jobs.recordRun(pool, { job: 'balance_reconcile', status: 'ok', detail: '0 differences', counters: { imbalances: 0, movements: 927 }, now }), true);
    assert.equal(await jobs.recordRun(pool, { job: 'balance_reconcile', status: 'warn', detail: '3 differences', counters: { imbalances: 3 }, now }), true);

    const row = pool.rows.get('balance_reconcile');
    assert.equal(row.runs, 2, 'the second run increments rather than replacing');
    assert.equal(row.last_status, 'warn');
    assert.equal(row.cadence, 'nightly', 'the cadence is written from the §22 table, not from the caller');

    const [listed] = (await jobs.listRuns(pool)).filter((r) => r.job === 'balance_reconcile');
    assert.equal(listed.runs, 2);
    assert.equal(listed.lastStatus, 'warn');
    assert.deepEqual(listed.lastCounters, { imbalances: 3 }, 'counters come back as JSON, not as prose to be re-parsed');
});

test('a corrupt counters blob reads back as null rather than throwing at the screen', async () => {
    const pool = jobsPool([{ job: 'label_queue_check', cadence: 'daily', runs: 1, last_status: 'ok', last_counters: '{not json' }]);
    const [row] = (await jobs.listRuns(pool)).filter((r) => r.job === 'label_queue_check');
    assert.equal(row.lastCounters, null);
    assert.equal(row.lastStatus, 'ok', 'the rest of the row is still usable');
});

test('recordRun never throws, even when the ledger cannot be written', async () => {
    const broken = createFakePool([{ match: INSERT_RUNS, reply: new Error('disk full') }]);
    const noise = [];
    const original = console.warn;
    console.warn = (...a) => noise.push(a.join(' '));
    try {
        assert.equal(await jobs.recordRun(broken, { job: 'po_expected_date', status: 'error', detail: 'x' }), false);
    } finally { console.warn = original; }
    assert.ok(noise.some((l) => /Could not record WMS job run/.test(l)), 'a failed bookkeeping write is logged but never fatal');
});

// ── manual triggering ───────────────────────────────────────────────────────

test('an unknown job name is refused with WMS_UNKNOWN_JOB before anything runs', async () => {
    const pool = jobsPool();
    await assert.rejects(() => jobs.runJob(pool, 'rm_production_cache'),
        (err) => err.code === 'WMS_UNKNOWN_JOB' && err.status === 422);
    assert.equal(pool.log.length, 0, 'the refusal costs the database nothing');
});

test('video_purge refuses a manual run and does so before issuing a single statement (§10.3)', async () => {
    const pool = jobsPool();
    await assert.rejects(() => jobs.runJob(pool, 'video_purge', { actor: 'sarvesh' }),
        (err) => err.code === 'WMS_JOB_SCHEDULE_ONLY' && err.status === 403 && /§10\.3|section 10\.3|schedule/i.test(err.message));
    assert.equal(pool.log.length, 0,
        'the button cannot delete evidence, not even by starting the query and failing later');
});

test('runAll touches every manual job and never the schedule-only one', async () => {
    const pool = jobsPool();
    const results = await jobs.runAll(pool, { actor: 'scheduler', now: new Date('2026-12-06T03:00:00.000Z') });
    assert.equal(results.length, jobs.JOB_NAMES.length - 1, 'six jobs, video_purge excluded');
    assert.equal(results.some((r) => r.job === 'video_purge'), false);
    assert.equal(pool.rows.has('video_purge'), false, 'and it is not even written into the run ledger');
    for (const r of results) {
        assert.ok(['ok', 'warn', 'error', 'skipped'].includes(r.status), `${r.job} returned "${r.status}"`);
        assert.equal(typeof r.detail, 'string', `${r.job} explains itself in one sentence`);
        assert.ok(!/null,|undefined/.test(r.detail), `${r.detail.slice(0, 120)} reads as English, not as a dump`);
    }
    assert.deepEqual([...pool.rows.keys()].sort(), results.map((r) => r.job).sort(), 'each run is recorded exactly once');
});

test('a job that blows up is recorded as an error and re-thrown as a WMS code', async () => {
    const exploding = createFakePool([
        { match: INSERT_RUNS, reply: { rows: [], rowCount: 1 } },
        { match: /FROM wms_job_runs/, reply: { rows: [] } },
        { match: /FROM wms_barcodes/, reply: new Error('connection reset by peer') }
    ]);
    await assert.rejects(() => jobs.runJob(exploding, 'label_queue_check', { now: new Date() }),
        (err) => String(err.code || '').startsWith('WMS_'));
    const insert = exploding.containing(INSERT_RUNS);
    assert.ok(insert.length, 'the failure reached the run ledger');
    assert.equal(insert[0].params[3], 'error');
    assert.match(String(insert[0].params[6]), /WMS_/, 'the stored error carries the WMS code and the message, not a stack');
});

// ── health (§22 payload) ────────────────────────────────────────────────────

const SECTION_22_KEYS = ['ok', 'db', 'r2', 'cache', 'lastReconcile', 'imbalances', 'failedUploads'];

test('healthSnapshot answers exactly the §22 keys plus extras, on a healthy database', async () => {
    const pool = jobsPool([
        { job: 'balance_reconcile', cadence: 'nightly', runs: 1, last_status: 'ok', last_run_at: '2026-12-06T03:00:00.000Z', last_counters: '{"imbalances":0,"movements":927}' },
        { job: 'failed_upload_retry', cadence: 'every 5 min', runs: 4, last_status: 'ok', last_counters: '{"stalled":0,"failed":0,"raised":0}' }
    ]);
    const health = await jobs.healthSnapshot(pool, { now: new Date('2026-12-06T09:00:00.000Z') });
    for (const key of SECTION_22_KEYS) assert.ok(key in health, `§22 key "${key}" is missing from /wms/health`);
    assert.equal(health.db, 'up');
    assert.equal(health.ok, true);
    assert.equal(health.lastReconcile, '2026-12-06T03:00:00.000Z');
    assert.equal(health.imbalances, 0);
    assert.equal(health.failedUploads, 0);
    assert.ok(['warm', 'stale', 'cold'].includes(health.cache), 'the settings cache is reported as one of three honest states');
});

test('healthSnapshot reports mock storage as mock — never as a verified bucket', async () => {
    const pool = jobsPool();
    const health = await jobs.healthSnapshot(pool);
    assert.equal(health.r2, 'mock', 'while the mock backend is in use, /health must not claim R2 works');
    assert.equal(health.storage.real, false);
    assert.match(health.storage.note, /mock/i);
    assert.ok(!('credentials' in health.storage), 'no secret ever rides along on an unauthenticated probe');
});

test('configured credentials still read as unverified until something actually probes them', async () => {
    const env = {
        WMS_VIDEO_STORAGE: 'r2', WMS_R2_ACCOUNT_ID: 'acct123', WMS_R2_BUCKET: 'pack-video',
        WMS_R2_ACCESS_KEY_ID: 'AKIDTEST', WMS_R2_SECRET_ACCESS_KEY: 'secret-not-real'
    };
    await withEnv(env, async () => {
        const health = await jobs.healthSnapshot(jobsPool());
        assert.equal(health.r2, 'configured_unverified',
            'credentials present is not the same claim as bytes round-tripping');
        assert.ok(!JSON.stringify(health).includes('secret-not-real'), 'the secret key is never echoed');
        assert.ok(!JSON.stringify(health).includes('AKIDTEST'), 'nor is the access key id');
    });
    await withEnv({ WMS_VIDEO_STORAGE: 'r2', WMS_R2_ACCOUNT_ID: '', WMS_R2_BUCKET: '' }, async () => {
        assert.equal((await jobs.healthSnapshot(jobsPool())).r2, 'not_configured');
    });
});

test('only a real probe can move r2 to up, and a failing probe drags ok down with it', async () => {
    const pool = jobsPool();
    const up = await jobs.healthSnapshot(pool, { probe: async () => ({ ok: true }) });
    assert.equal(up.r2, 'up', 'a caller that proves storage may report it');
    assert.equal(up.ok, true);

    const down = await jobs.healthSnapshot(pool, { probe: async () => { throw new Error('403 SignatureDoesNotMatch'); } });
    assert.equal(down.r2, 'down');
    assert.equal(down.ok, false);
    assert.match(down.r2Error, /SignatureDoesNotMatch/);
});

test('a dead database makes ok false without throwing at the caller', async () => {
    const dead = createFakePool([{ match: /SELECT 1 AS ok/, reply: new Error('connection refused') }]);
    const health = await jobs.healthSnapshot(dead);
    assert.equal(health.db, 'down');
    assert.equal(health.ok, false);
    assert.match(health.dbError, /connection refused/);
    assert.ok(Array.isArray(health.jobs), 'the job list still renders, empty rather than lying');
});

test('health reads its numbers from the run ledger instead of re-running the aggregates', async () => {
    const pool = jobsPool([
        { job: 'balance_reconcile', cadence: 'nightly', runs: 9, last_status: 'warn', last_run_at: '2026-12-06T03:00:00.000Z', last_counters: '{"imbalances":7,"worstSku":"o197-black-m"}' }
    ]);
    const health = await jobs.healthSnapshot(pool);
    assert.equal(health.imbalances, 7, 'the figure the nightly run recorded is the figure reported');
    assert.equal(health.ok, false, 'a live imbalance is not healthy, whatever the DB says');

    // The whole point of reading the ledger: polling /health must not cost a full
    // catalogue aggregate. Assert on the statements actually issued.
    assert.equal(pool.containing(/wms_movements/).length, 0, 'no movement scan');
    assert.equal(pool.containing(/wms_stock_balances/).length, 0, 'no balance scan');
    assert.equal(pool.containing(UPDATE_LEGACY).length, 0, 'and health never writes stock');
});

test('a failing job is named, and jobs that never ran are listed separately', async () => {
    const pool = jobsPool([
        { job: 'balance_reconcile', cadence: 'nightly', runs: 1, last_status: 'ok', last_counters: '{"imbalances":0}' },
        { job: 'failed_upload_retry', cadence: 'every 5 min', runs: 3, last_status: 'error', last_error: 'WMS_DB_ERROR: connection reset' }
    ]);
    const health = await jobs.healthSnapshot(pool);
    assert.deepEqual(health.failingJobs, ['failed_upload_retry']);
    assert.deepEqual(health.neverRun.sort(), jobs.JOB_NAMES.filter((n) => n !== 'balance_reconcile' && n !== 'failed_upload_retry').sort());
    assert.equal(health.ok, false, 'one errored tick is enough to make the endpoint unhealthy');
});

test('health surfaces the flags that decide whether a write is possible at all', async () => {
    const pool = jobsPool();
    const health = await jobs.healthSnapshot(pool);
    assert.deepEqual(health.flags, {
        ledger: false, mirror: false, countMode: false, requireVideo: true, supervisorEmailRequired: false
    }, 'the shipped defaults, so a reviewer can see the cutover has not happened');
});

// ── the mirror: guard order is the safety property ──────────────────────────

function mirrorPool(rows, movements = 1) {
    const pool = createFakePool([
        { match: UPDATE_LEGACY, reply: { rows: rows.map((r) => ({ sku_key: r.sku_key, derived_qty: r.derived_qty })), rowCount: rows.length } },
        { match: /COUNT\(\*\)::int AS total FROM wms_movements/, reply: { rows: [{ total: movements }] } },
        { match: /FROM manual_inventory/i, reply: { rows } },
        { match: /INSERT INTO wms_audit/, reply: { rows: [], rowCount: 1 } }
    ]);
    return pool;
}

const MIRROR_ON = { WMS_WMS_MIRROR_ENABLED: 'true', WMS_WMS_LEDGER_ENABLED: 'true' };

test('with the mirror flag off, a sync issues no statement of any kind to manual_inventory', async () => {
    const pool = mirrorPool([derivedRow('a', 50, 8)]);
    const report = await mirror.syncSellable(pool, { actor: 'scheduler' });
    assert.equal(report.enabled, false);
    assert.equal(report.written, 0);
    assert.match(report.note, /wms_mirror_enabled is off/);
    assert.equal(pool.containing(UPDATE_LEGACY).length, 0);
    assert.equal(pool.containing(/FROM manual_inventory/i).length, 0,
        'it returns before even reading the catalogue — live stock is not touched at all');
});

test('a dry run derives the delta without writing it, which is how staging inspects cutover', async () => {
    const pool = mirrorPool([derivedRow('a', 50, 8), derivedRow('b', 3, 1)]);
    const report = await mirror.syncSellable(pool, { dryRun: true });
    assert.equal(report.enabled, false, 'dryRun answers "what would happen if the flag were on"');
    assert.equal(report.rows.length, 2);
    assert.deepEqual(report.rows[0], { skuKey: 'a', before: 50, after: 8, delta: -42, sellable: 8, reserved: 0, buffer: 0 });
    assert.equal(report.written, 0);
    assert.equal(pool.containing(UPDATE_LEGACY).length, 0);
});

test('the ledger flag alone is not enough — the mirror needs BOTH (§24)', async () => {
    await withEnv({ WMS_WMS_LEDGER_ENABLED: 'true', WMS_WMS_MIRROR_ENABLED: 'false' }, async () => {
        assert.equal(await settings.isMirrorEnabled(mirrorPool([])), false);
    });
    await withEnv({ WMS_WMS_LEDGER_ENABLED: 'false', WMS_WMS_MIRROR_ENABLED: 'true' }, async () => {
        assert.equal(await settings.isMirrorEnabled(mirrorPool([])), false,
            'mirroring from an empty balance table would zero the catalogue');
    });
});

test('once enabled, the derivation formula is max(0, Sellable − reserved − buffer)', async () => {
    const pool = mirrorPool([derivedRow('a', 50, 8)]);
    await withEnv(MIRROR_ON, async () => {
        const rows = await mirror.deriveSellable(pool, { defaultBuffer: 2 });
        assert.equal(rows.length, 1);
        assert.equal(rows[0].after, 8);
    });
    // The buffer and the bucket arrive as bind parameters, never inside the text.
    const select = pool.containing(/FROM manual_inventory/i)[0];
    assert.equal(select.params[1], 2, 'default_buffer is $2');
    assert.equal(select.params[2], 'Sellable', 'the bucket is $3');

    const hostile = mirrorPool([]);
    await withEnv(MIRROR_ON, async () => {
        await mirror.deriveSellable(hostile, { skuKeys: ["x') ; DROP TABLE manual_inventory; --"] });
    });
    const dumped = JSON.stringify(hostile.log.map((e) => e.sql));
    assert.ok(!/DROP TABLE/i.test(dumped), 'a hostile SKU key is parameterised, never pasted into the statement');
    assert.equal(hostile.containing(/FROM manual_inventory/i)[0].params[0][0], "x') ; DROP TABLE manual_inventory; --");
});

test('an enabled mirror with no movements in the ledger refuses to overwrite the catalogue', async () => {
    const pool = mirrorPool([derivedRow('a', 50, 0)], 0);
    await withEnv(MIRROR_ON, async () => {
        const report = await mirror.syncSellable(pool, { actor: 'scheduler' });
        assert.equal(report.aborted, true);
        assert.match(report.note, /no movements/);
        assert.equal(report.written, 0);
    });
    assert.equal(pool.containing(UPDATE_LEGACY).length, 0, 'the UPDATE is never issued');
    const statements = pool.log.map((e) => e.sql.split(' ')[0].toUpperCase());
    assert.ok(statements.includes('BEGIN') && statements.includes('ROLLBACK'), 'the refusal is a rolled-back transaction');
    assert.ok(!statements.includes('COMMIT'), 'and nothing is committed');
});

test('a run that would move too many SKUs is refused outright (blast-radius guard)', async () => {
    const rows = [derivedRow('a', 50, 8), derivedRow('b', 40, 4), derivedRow('c', 30, 2)];
    const pool = mirrorPool(rows);
    await withEnv(MIRROR_ON, async () => {
        const report = await mirror.syncSellable(pool, { maxSkus: 2 });
        assert.equal(report.aborted, true);
        assert.match(report.note, /Refused: 3 SKUs differ, above the 2-SKU blast-radius limit/);
    });
    assert.equal(pool.containing(UPDATE_LEGACY).length, 0, 'refusing means refusing, not writing the first two');
});

test('an enabled mirror writes one UPDATE and one audit row, and never a secret', async () => {
    const pool = mirrorPool([derivedRow('a', 50, 8), derivedRow('b', 4, 3)]);
    await withEnv(MIRROR_ON, async () => {
        const report = await mirror.syncSellable(pool, { actor: 'sarvesh', reason: 'manual' });
        assert.equal(report.aborted, false);
        assert.equal(report.written, 2);
    });
    assert.equal(pool.containing(UPDATE_LEGACY).length, 1, 'one statement does the whole delta, so no read-then-write race exists');
    const audit = pool.containing(/INSERT INTO wms_audit/);
    assert.equal(audit.length, 1);
    assert.match(audit[0].sql, /'wms\.inventory\.mirror'/, 'the action is a fixed literal, never caller-controlled');
    assert.match(audit[0].sql, /'manual_inventory'/, 'and so is the entity');
    assert.equal(audit[0].params[0], 'sarvesh', 'the run is attributable');
    assert.equal(audit[0].params[1], 'manual', 'and says why it ran');
    assert.match(audit[0].params[2], /^2 SKUs: a→8, b→3/, 'the row names the SKUs and the numbers, not a secret');
    // The mirror only ever UPDATEs existing SKUs: no INSERT, no DELETE.
    assert.equal(pool.containing(/INSERT\s+INTO\s+manual_inventory/i).length, 0);
    assert.equal(pool.containing(/DELETE\s+FROM\s+manual_inventory/i).length, 0);
});

test('afterWrite is inert without keys and quiet when the mirror is off', async () => {
    const empty = mirrorPool([]);
    const res = await mirror.afterWrite(empty, { skuKeys: [], actor: 'x' });
    assert.equal(res.written, 0);
    assert.equal(empty.log.length, 0, 'a movement with no SKU costs the database nothing');

    const off = mirrorPool([derivedRow('a', 9, 1)]);
    const offRes = await mirror.afterWrite(off, { skuKeys: ['a'], actor: 'recv' });
    assert.equal(offRes.enabled, false);
    assert.equal(off.containing(UPDATE_LEGACY).length, 0);
});

test('afterWrite swallows its own failure — a ledger write already committed', async () => {
    const broken = createFakePool([
        { match: /FROM manual_inventory/i, reply: new Error('deadlock detected') },
        { match: /COUNT\(\*\)::int AS total FROM wms_movements/, reply: { rows: [{ total: 1 }] } }
    ]);
    const noise = [];
    const original = console.warn;
    console.warn = (...a) => noise.push(a.join(' '));
    let out = null;
    try {
        out = await withEnv(MIRROR_ON, () => mirror.afterWrite(broken, { skuKeys: ['a'], actor: 'recv' }));
    } finally { console.warn = original; }
    assert.equal(out.error !== undefined, true, 'the failure is reported to the caller');
    assert.equal(out.written, 0);
    assert.ok(noise.some((l) => /mirror after-write failed/.test(l)), 'and it is logged, not silently dropped');
});

// ── the run ledger must fit its own columns ─────────────────────────────────
// Both guards below came out of running the jobs against a real PostgreSQL, where
// the mirror's §22 cadence overflowed VARCHAR(48→24) and an oversized counters
// object was sliced into unparseable JSON. A report row that dies quietly is a
// health endpoint reporting "never run" about a job that ran perfectly.
test('recordRun keeps the §22 cadence inside the column it writes to', async () => {
    const pool = jobsPool();
    await jobs.recordRun(pool, { job: 'manual_inventory_mirror', status: 'skipped', detail: 'off', counters: { enabled: false } });
    const stored = pool.rows.get('manual_inventory_mirror');
    assert.ok(stored.cadence.length <= 48, `cadence must fit the column, got ${stored.cadence.length} characters`);
    assert.equal(stored.cadence, 'after every write + nightly', 'and §22 wording survives rather than being clipped');
});

test('recordRun never stores JSON it cannot read back', async () => {
    const pool = jobsPool();
    const swept = {
        marked: 400, idleMinutes: 10,
        sessions: Array.from({ length: 400 }, (_, i) => ({ id: i, orderRef: `ORD-${i}-${'pad'.repeat(8)}`, stationId: 1 }))
    };
    await jobs.recordRun(pool, { job: 'idle_session_sweep', status: 'warn', detail: 'a long list', counters: swept });
    const stored = pool.rows.get('idle_session_sweep').last_counters;
    assert.ok(stored.length <= 2000, `the payload fits the column (${stored.length})`);
    const back = JSON.parse(stored);        // a sliced string throws here
    assert.equal(back.marked, 400, 'the headline number survives the collapse');
    assert.equal(back.idleMinutes, 10);
});

test('packCounters stores what fits and collapses what does not', () => {
    assert.equal(jobs.packCounters(null), null, 'nothing to report is nothing to store');
    assert.equal(jobs.packCounters({}), null);
    const small = { purged: 2, failed: 0, skipped: 'none' };
    assert.deepEqual(JSON.parse(jobs.packCounters(small)), small, 'a payload that fits is kept verbatim');

    const big = { marked: 3, sessions: Array.from({ length: 300 }, (_, i) => `ORD-${i}-${'pad'.repeat(8)}`) };
    const packed = jobs.packCounters(big);
    assert.ok(packed && packed.length <= 2000, 'an oversized payload is shortened, never sliced');
    assert.deepEqual(JSON.parse(packed), { marked: 3, sessions: 300 }, 'oversized arrays collapse to their true count');
});
