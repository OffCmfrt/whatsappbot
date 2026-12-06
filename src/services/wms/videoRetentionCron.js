'use strict';

/**
 * WMS Video Retention Cron (plan §22 — "Video purge | hourly | delete expired
 * parts unless `legal_hold`", and §10.3 for what may never be purged).
 *
 * WHY IT EXISTS
 *   Packing footage is evidence, not media: it may be watched only through the
 *   Videos screen and it must not accumulate forever. §10.3 forbids a DELETE
 *   ENDPOINT so no operator can destroy evidence, and §22 requires the schedule
 *   to do it instead. This module is that schedule — the only caller of
 *   videos-db.purgeExpired().
 *
 * WHAT IT DOES
 *   Once an hour it asks videos-db for videos where the retention clock has run
 *   out (`retain_until = delivered_at + retentionHours`, default 72), no legal
 *   hold is set and nothing has been purged yet, destroys their objects through
 *   the storage adapter, then tombstones the row and writes a `wms.video.purge`
 *   audit entry. Undelivered and RTO footage has `retain_until IS NULL` and is
 *   therefore never in scope; legal-held footage is skipped even mid-run.
 *
 * WHAT IT NEVER DOES
 *   It never purges on demand from a browser, never follows a retain_until that
 *   is in the future, and on the mock backend never claims bytes were destroyed
 *   (the adapter answers `real: false`, which is logged as such).
 *
 * The pool is required lazily so importing this file (in tests, for example)
 * cannot open a database connection by itself.
 */

const cron = require('node-cron');
const videosDb = require('./videos-db');

const SCHEDULE = '0 * * * *'; // top of every hour, UTC (§22: hourly)
const BATCH = 200;            // videos per tick; leftovers wait for the next hour
let _scheduled = false;
let _task = null;

/**
 * One purge pass. Exported so it can be run by hand, by a test or by an operator.
 * `record: false` is for jobs.js, which writes the run ledger around its own call —
 * the same tick must not be counted twice.
 */
async function runOnce({ now = new Date(), pool = null, limit = BATCH, fetchImpl = null, record = true } = {}) {
    // Lazy on purpose: a caller that supplies its own pool must not load the app pool.
    const target = pool || require('../../database/db').pool;
    const res = await videosDb.purgeExpired(target, { now, limit, fetchImpl, actor: 'scheduler' });
    if (res.purged || res.failed) {
        console.log(`[WMS VIDEO PURGE] purged ${res.purged}, failed ${res.failed}, skipped ${res.skipped} of ${res.scanned} due (${res.objects} objects).`);
    }
    if (record) {
        // §22 wants the purge listed beside the other jobs. Its timer lives here (a
        // second scheduler would only make the audit trail ambiguous), so it reports
        // its own outcome into the shared run ledger.
        try {
            const jobs = require('./jobs');
            await jobs.recordRun(target, {
                job: 'video_purge', now,
                status: res.failed ? 'warn' : 'ok',
                detail: `Purged ${res.purged} video(s) (${res.objects} objects), skipped ${res.skipped}, `
                    + `failed ${res.failed}, scanned ${res.scanned}.`,
                counters: { purged: res.purged, failed: res.failed, skipped: res.skipped, objects: res.objects }
            });
        } catch (err) {
            console.warn('⚠️ Could not record the WMS video purge run:', err.message);
        }
    }
    return res;
}

function init() {
    if (_scheduled) return _task;
    _scheduled = true;
    console.log('⏰ Initializing WMS Video Retention Cron (hourly)...');
    _task = cron.schedule(SCHEDULE, async () => {
        try {
            await runOnce();
        } catch (error) {
            // A tick that cannot run (schema not applied, DB blip) must never kill
            // the process; the next hour retries the same rows.
            console.error('❌ Error in WMS video retention cron:', error.message);
        }
    }, { timezone: 'UTC' });
    console.log('✅ WMS Video Retention Cron scheduled (hourly, expired footage only)');
    return _task;
}

/** Release the timer (tests, graceful shutdown). */
function stop() {
    if (_task && typeof _task.stop === 'function') _task.stop();
    _task = null;
    _scheduled = false;
}

module.exports = { init, stop, runOnce, SCHEDULE, BATCH };
