'use strict';

/**
 * WMS §22 job schedules.
 *
 * Thin on purpose: jobs.js holds the definitions and the run ledger, so this file
 * only turns those cadences into timers and hands every tick to jobs.tick(), which
 * swallows its own errors. Importing this module schedules nothing; init() does.
 *
 * `video_purge` is NOT scheduled here. It already has its own timer in
 * videoRetentionCron.js (shipped first, with its own tests), and scheduling the
 * same hourly purge twice would only make the audit trail ambiguous. jobs.js still
 * knows the job so the hub can report its last run.
 *
 * The pool is required lazily through jobs.tick() so importing this file in a test
 * cannot open a database connection by itself.
 */

const cron = require('node-cron');
const jobs = require('./jobs');

/** §22 jobs whose timer lives here rather than in videoRetentionCron.js. */
const SCHEDULED = jobs.JOB_NAMES.filter((name) => name !== 'video_purge');

const tasks = new Map();

/** Everything §22 asks for except the hourly purge, which is scheduled elsewhere. */
function schedules() {
    const out = {};
    for (const name of SCHEDULED) out[name] = jobs.JOBS[name].cron;
    return out;
}

function init() {
    if (tasks.size) return tasks;
    console.log('⏰ Initializing WMS job schedules (§22)...');
    for (const name of SCHEDULED) {
        const expr = jobs.JOBS[name].cron;
        if (!cron.validate(expr)) {
            console.error(`❌ WMS job ${name} has an invalid cron expression "${expr}" — not scheduled.`);
            continue;
        }
        const task = cron.schedule(expr, () => jobs.tick(name), { timezone: 'UTC' });
        tasks.set(name, task);
    }
    console.log(`✅ WMS jobs scheduled: ${[...tasks.keys()].join(', ')} (video purge runs hourly in videoRetentionCron)`);
    return tasks;
}

/** Release the timers (tests, graceful shutdown). */
function stop() {
    for (const task of tasks.values()) {
        if (task && typeof task.stop === 'function') task.stop();
    }
    tasks.clear();
}

module.exports = { init, stop, schedules, SCHEDULED };
