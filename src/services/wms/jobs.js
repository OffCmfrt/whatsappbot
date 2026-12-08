'use strict';

/**
 * WMS Phase 6 — the §22 job suite: one place that knows every scheduled job, its
 * cadence, whether a person may run it by hand, and what it last did.
 *
 * WHY A SEPARATE MODULE FROM THE CRON
 *   videoRetentionCron.js owns a timer and nothing else. The plan lists seven jobs
 *   plus a health endpoint, and the hub needs to SHOW them (a schedule nobody can
 *   see is indistinguishable from a schedule nobody installed). So the definitions,
 *   the run ledger and the manual entry point live here, and wmsJobsCron.js is a
 *   thin layer that calls runJob() on a timer.
 *
 * THE §22 TABLE, MAPPED (§22 is the authority; this is the mapping)
 *   Balance reconcile        nightly      → reconcile + reservation leak check
 *   manual_inventory sync    every write  → five-minute tick of mirror.js (see that
 *                              + nightly    file's header for why a movement hook is
 *                                           the wrong shape here)
 *   Video purge              hourly       → already shipped in videoRetentionCron,
 *                                           which reports its hourly outcome into
 *                                           wms_job_runs itself; listed here for the
 *                                           report and NOT manually runnable (§10.3:
 *                                           no delete endpoint — an operator button
 *                                           would be exactly what that rule forbids)
 *   Idle session sweep       idleMinutes  → per-minute tick, threshold read from
 *                                           settings so a flag change needs no deploy
 *   PO expected-date check   daily        → derived overdue list (never stamped)
 *   Failed-upload retry      every 5 min  → detect + one exception per stalled video
 *   Label queue check        daily        → units still wearing retired codes
 *   Health ping              —            → healthSnapshot(), the §22 JSON shape
 *
 * EVERY JOB FAILS SOFT. A tick that cannot run (schema not applied yet, a blip)
 * records an error row and waits for the next tick; it must never take the process
 * down, because the same database also serves order processing.
 */

const { createWmsError } = require('./ledger');
const { isMissingTable, toWmsError } = require('./wmsDb');

/** §22 rows, keyed by the name used in the run ledger and the API. */
const JOBS = Object.freeze({
    balance_reconcile: { cadence: 'nightly', cron: '0 3 * * *', title: 'Balance reconcile', manual: true },
    manual_inventory_mirror: { cadence: 'after every write + nightly', cron: '*/5 * * * *', title: 'manual_inventory sync', manual: true },
    video_purge: { cadence: 'hourly', cron: '0 * * * *', title: 'Video purge', manual: false },
    idle_session_sweep: { cadence: 'every idleMinutes', cron: '* * * * *', title: 'Idle session sweep', manual: true },
    po_expected_date: { cadence: 'daily', cron: '15 6 * * *', title: 'PO expected-date check', manual: true },
    failed_upload_retry: { cadence: 'every 5 min', cron: '*/5 * * * *', title: 'Failed-upload retry', manual: true },
    label_queue_check: { cadence: 'daily', cron: '30 6 * * *', title: 'Label queue check', manual: true }
});

const JOB_NAMES = Object.keys(JOBS);
const MAX_DETAIL = 900;

function clip(value) {
    return String(value == null ? '' : value).slice(0, MAX_DETAIL);
}

const MAX_COUNTERS = 2000;

/**
 * Serialise a job's counters for last_counters (a JSON TEXT column).
 *
 * This must never be `JSON.stringify(x).slice(0, n)`: cutting a JSON string in the
 * middle produces text that cannot be parsed back, and listRuns would then report
 * "no counters" for a job that ran perfectly — the failure is silent and looks like
 * an idle database. Instead an oversized payload is collapsed to its summary
 * numbers, which is what the ledger is for anyway (§22: one row per job, never a
 * history table).
 */
function packCounters(counters) {
    if (!counters || !Object.keys(counters).length) return null;
    const attempt = (value) => {
        try { const s = JSON.stringify(value); return s.length <= MAX_COUNTERS ? s : null; } catch (_) { return null; }
    };
    const full = attempt(counters);
    if (full) return full;
    const summary = {};
    for (const [key, value] of Object.entries(counters)) {
        if (Array.isArray(value)) summary[key] = value.length;
        else if (value === null || ['number', 'boolean', 'string'].includes(typeof value)) summary[key] = value;
        // Nested objects carry no headline number; dropping them keeps the rest readable.
    }
    return attempt(summary) || null;
}

// ── job bodies ───────────────────────────────────────────────────────────────

async function runReconcile(dbPool, { now } = {}) {
    const reconcile = require('./reconcile');
    const res = await reconcile.reconcile(dbPool, { limit: 200 });
    const leaks = await reconcile.reconcileReservations(dbPool, { staleHours: 48 });
    const differences = Number(res.checked.differenceCount || 0);
    const stale = (leaks.stale || []).length;
    return {
        status: res.ok ? 'ok' : 'warn',
        detail: `${differences} balance difference(s) across ${res.checked.ledgerCombinations} ledger `
            + `combinations and ${res.checked.cachedRows} cached rows; ${stale} stale reservation(s). `
            + `Last movement ${res.checked.lastMovementAt ? new Date(res.checked.lastMovementAt).toISOString() : 'never'}.`,
        counters: {
            imbalances: differences,
            staleReservations: stale,
            movements: res.checked.movements,
            lastMovementAt: res.checked.lastMovementAt || null,
            worstSku: res.differences.length ? res.differences[0].skuKey : null
        }
    };
}

async function runMirror(dbPool, { actor = 'scheduler' } = {}) {
    const mirror = require('./mirror');
    const settings = require('./settings');
    const enabled = await settings.isMirrorEnabled(dbPool);
    if (!enabled) {
        // The honest answer while the flags are off is "did nothing", not "wrote zero".
        const report = await mirror.syncSellable(dbPool, { dryRun: true });
        return {
            status: 'skipped',
            detail: `Mirror off — ${report.rows.length} SKU(s) would change on cutover (largest: `
                + `${report.rows.length ? `${report.rows[0].skuKey} ${report.rows[0].before}→${report.rows[0].after}` : 'none'}).`,
            counters: { enabled: false, wouldChange: report.rows.length, preview: report.rows.slice(0, 10) }
        };
    }
    const report = await mirror.syncSellable(dbPool, { actor, reason: 'tick' });
    if (report.aborted) {
        return { status: 'error', detail: clip(`Mirror refused: ${report.note}`), counters: { enabled: true, aborted: true, differences: report.rows.length } };
    }
    return {
        status: 'ok',
        detail: `Wrote ${report.written} SKU(s) into manual_inventory (${report.rows.length} still differ, capped at ${mirror.DEFAULT_MAX_SKUS}).`,
        counters: { enabled: true, written: report.written, differences: report.rows.length, changed: report.rows.slice(0, 10) }
    };
}

async function runIdleSweep(dbPool, { now = new Date() } = {}) {
    const packingDb = require('./packing-db');
    const res = await packingDb.sweepIdleSessions(dbPool, { now });
    return {
        status: res.marked ? 'warn' : 'ok',
        detail: `${res.marked} session(s) marked Idle after ${res.idleMinutes} min without a heartbeat`
            + (res.marked ? `: ${res.sessions.map((s) => s.orderRef).join(', ')}`.slice(0, 300) : '.'),
        // A bounded summary, not the full session table: /wms/health only reads
        // `marked`, and the Sessions screen is the place to see all of them. Order
        // references are kept for the first few so the ledger can name what it found.
        counters: {
            marked: res.marked, idleMinutes: res.idleMinutes,
            sessions: res.sessions.slice(0, 10).map((s) => s.orderRef),
            truncated: res.sessions.length > 10
        }
    };
}

async function runPoCheck(dbPool, { now = new Date() } = {}) {
    const planningDb = require('./planning-db');
    const res = await planningDb.overduePurchaseOrders(dbPool, { now });
    return {
        status: res.overdue ? 'warn' : 'ok',
        detail: `${res.overdue} open PO(s) past their expected date`
            + (res.rows.length ? `; worst: ${res.rows[0].no} (+${res.rows[0].daysLate}d, ${res.rows[0].outstandingUnits} units out)` : '.'),
        // Identifiers, not whole records: the ledger holds one small summary per job
        // (§22), and the PO screen is where the full rows are read. `overdue` is the
        // number /wms/health reports, so it is always the true total.
        counters: { overdue: res.overdue, pos: res.rows.slice(0, 10).map((r) => r.no) }
    };
}

/**
 * §22 "Failed-upload retry | every 5 min | re-drive interrupted multipart uploads".
 *
 * The bytes go browser→R2, so there is no server-side copy to push again; what the
 * server can do is notice the stall and make it someone's problem. A supervisor
 * cannot complete that order without footage (§9.4), so the actionable move is one
 * `Video upload failure` exception per stalled video — deduplicated by the open
 * exception the row already reports, so a five-minute cadence cannot flood the
 * queue. The station re-requests presigned part URLs on reload, which resumes the
 * upload without any help from here.
 */
async function runUploadRetry(dbPool, { now = new Date(), actor = 'scheduler' } = {}) {
    const videosDb = require('./videos-db');
    const exceptionsDb = require('./exceptions-db');
    const res = await videosDb.interruptedUploads(dbPool, { now });
    const raised = [];
    for (const row of res.rows) {
        if (row.hasOpenException || !row.orderRef) continue;
        await exceptionsDb.raiseException(dbPool, {
            orderRef: row.orderRef,
            sessionId: row.sessionId,
            stationId: row.stationId,
            type: 'Video upload failure',
            note: `Scheduler: upload stalled in ${row.status} at ${row.uploadedParts}/${row.totalParts} parts`
                + `${row.reason ? ` (${row.reason})` : ''}. The station can resume by reloading; this order cannot `
                + 'complete without footage.',
            actor
        });
        raised.push(row.orderRef);
        if (raised.length >= 20) break; // one tick must not become a mass-raise
    }
    return {
        status: res.total ? 'warn' : 'ok',
        detail: `${res.total} stalled upload(s) in the last ${res.windowMinutes} min window`
            + ` (${res.failed} failed); ${raised.length} exception(s) raised${raised.length ? `: ${raised.join(', ')}`.slice(0, 240) : ''}.`,
        // Same rule as the idle sweep: a stalled video row has a dozen columns and a
        // Date each, and 10 of them overflowed the counters column. The order
        // references are the actionable part.
        counters: {
            stalled: res.total, failed: res.failed, raised: raised.length,
            stalledOrders: res.rows.slice(0, 10).map((r) => r.orderRef).filter(Boolean)
        }
    };
}

async function runLabelQueue(dbPool) {
    const barcodesDb = require('./barcodes-db');
    const res = await barcodesDb.retiredCodeQueue(dbPool, { limit: 100 });
    return {
        status: res.needsReprint ? 'warn' : 'ok',
        detail: `${res.needsReprint} SKU(s) still hold stock wearing a retired code (${res.unitsAffected} unit(s))`
            + (res.unlabelled ? `; ${res.unlabelled} SKU(s) have stock but no active label` : '') + '.',
        counters: {
            needsReprint: res.needsReprint, unitsAffected: res.unitsAffected, unlabelled: res.unlabelled,
            rows: res.rows.slice(0, 10)
        }
    };
}

const RUNNERS = {
    balance_reconcile: runReconcile,
    manual_inventory_mirror: runMirror,
    video_purge: async (dbPool, { now } = {}) => {
        const retention = require('./videoRetentionCron');
        // record:false — runJob() below writes this row; the cron's own tick records
        // its own, and one hourly pass must not end up counted twice.
        const res = await retention.runOnce({ now, pool: dbPool, record: false });
        return {
            status: res.failed ? 'warn' : 'ok',
            detail: `Purged ${res.purged} video(s) (${res.objects} objects), skipped ${res.skipped}, failed ${res.failed}, scanned ${res.scanned}.`,
            counters: { purged: res.purged, failed: res.failed, skipped: res.skipped, objects: res.objects }
        };
    },
    idle_session_sweep: runIdleSweep,
    po_expected_date: runPoCheck,
    failed_upload_retry: runUploadRetry,
    label_queue_check: runLabelQueue
};

// ── run ledger ───────────────────────────────────────────────────────────────

/** Upsert the last outcome of a job. Never throws: the ledger is a report, not a gate. */
async function recordRun(dbPool, { job, status, detail = null, error = null, counters = null, now = new Date() }) {
    // Clamped to the column widths in add_wms_phase6.sql. A run ledger that cannot
    // fit its own description is worse than a shortened one — it disappears, and §22
    // then reports a job as never run. Clipping here means that can never happen.
    const cadence = String((JOBS[job] && JOBS[job].cadence) || '—').slice(0, 48);
    const jobKey = String(job).slice(0, 48);
    const runStatus = String(status).slice(0, 16);
    let packed = packCounters(counters);
    try {
        await dbPool.query(
            `INSERT INTO wms_job_runs (job, cadence, last_run_at, last_status, last_detail, last_counters, last_error, runs, updated_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,1,$3)
             ON CONFLICT (job) DO UPDATE SET
                cadence = EXCLUDED.cadence,
                last_run_at = EXCLUDED.last_run_at,
                last_status = EXCLUDED.last_status,
                last_detail = EXCLUDED.last_detail,
                last_counters = EXCLUDED.last_counters,
                last_error = EXCLUDED.last_error,
                runs = wms_job_runs.runs + 1,
                updated_at = EXCLUDED.updated_at`,
            [jobKey, cadence, now, runStatus, clip(detail), packed, error ? clip(error) : null]
        );
        return true;
    } catch (err) {
        if (!isMissingTable(err)) console.warn('⚠️ Could not record WMS job run:', err.message);
        return false;
    }
}

/** Every §22 job, whether or not it has ever run, with its last outcome. */
async function listRuns(dbPool) {
    let rows = [];
    try {
        const res = await dbPool.query(
            'SELECT job, cadence, last_run_at, last_status, last_detail, last_counters, last_error, runs FROM wms_job_runs'
        );
        rows = res.rows || [];
    } catch (err) {
        // No ledger table yet means the WMS schema has not been applied here — the
        // job list is still answerable from the definitions, with "never" statuses.
        if (!isMissingTable(err)) throw toWmsError(err, 'Job runs unavailable');
    }
    const byName = new Map(rows.map((r) => [r.job, r]));
    return JOB_NAMES.map((name) => {
        const row = byName.get(name) || {};
        const meta = JOBS[name];
        let counters = null;
        if (row.last_counters) {
            try { counters = JSON.parse(row.last_counters); } catch (_) { counters = null; }
        }
        return {
            job: name,
            title: meta.title,
            cadence: meta.cadence,
            cron: meta.cron,
            manuallyRunnable: meta.manual !== false,
            runs: Number(row.runs || 0),
            lastRunAt: row.last_run_at || null,
            lastStatus: row.last_status || 'never',
            lastDetail: row.last_detail || null,
            lastCounters: counters,
            lastError: row.last_error || null
        };
    });
}

/**
 * Run one job and record the outcome. `video_purge` refuses a manual call: §10.3
 * forbids an endpoint that deletes evidence, and a button is that endpoint.
 */
async function runJob(dbPool, name, { actor = 'scheduler', now = new Date(), allowRestricted = false } = {}) {
    const meta = JOBS[name];
    if (!meta || !RUNNERS[name]) {
        throw createWmsError('WMS_UNKNOWN_JOB', `"${name}" is not one of the §22 jobs.`, 422);
    }
    if (meta.manual === false && allowRestricted !== true) {
        throw createWmsError('WMS_JOB_SCHEDULE_ONLY',
            `${meta.title} runs only on its ${meta.cadence} schedule — footage may never be deleted on demand (§10.3).`, 403);
    }
    const started = Date.now();
    try {
        const out = await RUNNERS[name](dbPool, { now: now || new Date(), actor });
        const result = {
            job: name, title: meta.title, status: out.status || 'ok',
            detail: out.detail, counters: out.counters || {}, durationMs: Date.now() - started
        };
        await recordRun(dbPool, {
            job: name, status: result.status,
            detail: result.detail, counters: result.counters,
            now: now || new Date()
        });
        return result;
    } catch (err) {
        const coded = toWmsError(err, `${meta.title} failed`);
        await recordRun(dbPool, {
            job: name, status: 'error',
            detail: `${meta.title} failed`, error: `${coded.code || 'WMS_JOB_FAILED'}: ${coded.message}`,
            now: now || new Date()
        });
        throw coded;
    }
}

/** Cron entry point: run one job, swallow everything, log like the video cron. */
async function tick(name, { pool = null, now = new Date() } = {}) {
    const db = require('../../database/db');
    const target = pool || db.pool;
    try {
        const res = await runJob(target, name, { actor: 'scheduler', now });
        if (res.status !== 'ok') console.log(`⏰ [WMS ${name}] ${res.status}: ${res.detail}`);
        return res;
    } catch (err) {
        // Missing schema means the WMS is not deployed here yet — that is not an outage.
        if (isMissingTable(err) || err.code === 'WMS_SCHEMA_MISSING') return null;
        console.error(`❌ Error in WMS job ${name}:`, err.message);
        return null;
    }
}

// ── health (§22: `/wms/health` returns DB, R2, cache and last-reconcile status) ──

/**
 * The §22 payload:
 *   { "ok": true, "db": "up", "r2": "up", "cache": "warm", "lastReconcile": "…",
 *     "imbalances": 0, "failedUploads": 0 }
 *
 * `r2` is reported truthfully and never overstates: while the mock backend is in
 * use it says `mock`, and a real bucket whose credentials were never exercised says
 * `configured_unverified`. Only an explicit probe (or a job that actually talked to
 * storage) can move it to `up`.
 */
async function healthSnapshot(dbPool, { now = new Date(), probe = null } = {}) {
    const settings = require('./settings');
    const videoStorage = require('./videoStorage');

    // Reachability only. Whether the WMS TABLES exist is /wms/status's job; an
    // environment where the schema has not been applied yet is a healthy database.
    let db = 'up';
    let dbError = null;
    try {
        const res = await dbPool.query('SELECT 1 AS ok');
        if (!res || !res.rows || !res.rows.length) db = 'down';
    } catch (err) {
        db = 'down';
        dbError = String(err && err.message || err).slice(0, 200);
    }

    const storage = videoStorage.status();
    let r2 = storage.backend === 'mock' ? 'mock' : (storage.configured ? 'configured_unverified' : 'not_configured');
    let r2Error = null;
    if (typeof probe === 'function') {
        try {
            const verdict = await probe();
            r2 = verdict && verdict.ok === true ? 'up' : 'down';
        } catch (err) {
            r2 = 'down';
            r2Error = String(err && err.message || err).slice(0, 200);
        }
    }

    let runs = [];
    try {
        runs = await listRuns(dbPool);
    } catch (_) { runs = []; }
    const byName = new Map(runs.map((r) => [r.job, r]));
    const reconcile = byName.get('balance_reconcile') || {};
    const uploads = byName.get('failed_upload_retry') || {};
    const idle = byName.get('idle_session_sweep') || {};
    const pos = byName.get('po_expected_date') || {};
    const labels = byName.get('label_queue_check') || {};
    const mirror = byName.get('manual_inventory_mirror') || {};

    // Numbers come from what the job actually recorded, never re-derived here: an
    // unauthenticated endpoint must not run a full ledger aggregate on every hit.
    const imbalances = pick(reconcile, 'imbalances');
    const failedUploads = pick(uploads, 'stalled');
    const errored = runs.filter((r) => r.lastStatus === 'error').map((r) => r.job);

    let flags = null;
    try {
        const s = await settings.loadSettings(dbPool);
        flags = {
            ledger: s.wms_ledger_enabled === true,
            mirror: s.wms_mirror_enabled === true && s.wms_ledger_enabled === true,
            countMode: s.count_mode === true,
            requireVideo: s.require_video === true,
            supervisorEmailRequired: s.supervisor_email_required === true
        };
    } catch (_) { flags = null; }

    return {
        ok: db === 'up' && r2 !== 'down' && !errored.length && (!imbalances || imbalances === 0),
        db,
        r2,
        cache: settings.cacheState(),
        lastReconcile: reconcile.lastRunAt || null,
        imbalances: imbalances == null ? 0 : imbalances,
        failedUploads: failedUploads == null ? 0 : failedUploads,
        // ── extras beside the §22 shape (the seven keys above are unchanged) ──
        reconcileStatus: reconcile.lastStatus || 'never',
        idleSessions: pick(idle, 'marked') || 0,
        overduePos: pick(pos, 'overdue') || 0,
        labelQueue: pick(labels, 'needsReprint') || 0,
        mirrorEnabled: Boolean(mirror.lastCounters && mirror.lastCounters.enabled),
        mirrorWouldChange: pick(mirror, 'wouldChange'),
        flags,
        jobs: runs.map((r) => ({ job: r.job, title: r.title, cadence: r.cadence, lastStatus: r.lastStatus, lastRunAt: r.lastRunAt, runs: r.runs })),
        failingJobs: errored,
        neverRun: runs.filter((r) => r.lastStatus === 'never').map((r) => r.job),
        storage: { backend: storage.backend, real: storage.real, note: storage.note, bucket: storage.bucket || null },
        checkedAt: now.toISOString(),
        dbError: dbError || undefined,
        r2Error: r2Error || undefined
    };
}

/** The recorded number for a job, or null when it has never run. */
function pick(run, key) {
    const c = run && run.lastCounters;
    if (!c || c[key] === undefined || c[key] === null) return null;
    return Number(c[key]);
}

/**
 * Everything a person would want in one shot after a deploy. Skips schedule-only
 * jobs (video_purge) so this can never be used to delete evidence.
 */
async function runAll(dbPool, { actor = 'scheduler', now = new Date(), only = null } = {}) {
    const names = only && only.length
        ? only.filter((n) => JOBS[n] && JOBS[n].manual !== false)
        : JOB_NAMES.filter((n) => JOBS[n].manual !== false);
    const out = [];
    for (const name of names) {
        try {
            out.push(await runJob(dbPool, name, { actor, now }));
        } catch (err) {
            out.push({ job: name, status: 'error', detail: err.message });
        }
    }
    return out;
}

module.exports = {
    JOBS,
    JOB_NAMES,
    runJob,
    runAll,
    tick,
    listRuns,
    recordRun,
    packCounters,
    healthSnapshot
};
