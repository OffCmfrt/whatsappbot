'use strict';

/**
 * WMS Phase 6 — supervisor step-up throttle and the §9.6 email attestation.
 *
 * WHY THIS EXISTS
 *   §9.6/§19 require a four-eyes approval to be proved by "another person's
 *   email and PIN". The PIN ceremony in exceptions-db verifies a bcrypt secret,
 *   and before this module nothing limited how many times a wrong secret could
 *   be tried: an authenticated packer could have guessed at a supervisor's
 *   credential forever. §19 also says a PIN is never logged and never returned —
 *   so this file stores counters and a lockout time only, never a hash.
 *
 *   The email half is deliberately NOT a login identity. hub_operators has no
 *   email column, Hub login authenticates on username + password_hash, and the
 *   user's standing constraint is "reuse existing Hub operator identities, do not
 *   create a second login system". So the email lives in the WMS-owned
 *   hub_operators.wms_contact_email column (added in add_wms_phase6.sql), is
 *   never read by any login path, and is used for exactly two things: an extra
 *   knowledge factor when wms_supervisor_email_required is on, and the
 *   "whose approval was this" value written to wms_supervisor_approvals.
 *
 * FAIL CLOSED
 *   A missing throttle table refuses the approval with a clear 503 rather than
 *   silently allowing unlimited attempts. Callers that only have a fake pool in
 *   tests are passed through — see the `connect` guard in each function.
 */

const { createWmsError } = require('./ledger');
const { withTransaction, isMissingTable } = require('./wmsDb');

const MAX_ATTEMPTS = 5;              // wrong secrets inside the window
const WINDOW_MINUTES = 15;           // rolling window the count is taken over
const LOCKOUT_MINUTES = 15;          // how long the ceremony stays shut
const EMAIL_MAX = 200;
// Deliberately permissive: the point is "a real-looking address that can be
// contacted", not RFC 5322 validation. Rejecting a legitimate corporate address
// would push supervisors to type a fake one.
const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]{2,}$/;

function usernameOf(username) { return String(username || '').trim().slice(0, 120); }

/** Trim + lowercase + length cap. Throws instead of storing junk. */
function normaliseEmail(value, { allowEmpty = false } = {}) {
    const raw = value == null ? '' : String(value).trim().toLowerCase();
    if (!raw) {
        if (allowEmpty) return null;
        throw createWmsError('WMS_INVALID_EMAIL', 'Enter the supervisor email address.', 422);
    }
    if (raw.length > EMAIL_MAX || !EMAIL_RE.test(raw)) {
        throw createWmsError('WMS_INVALID_EMAIL', 'That does not look like an email address.', 422);
    }
    return raw;
}

function throttleUnavailable(err) {
    if (err && err.code && String(err.code).startsWith('WMS_')) throw err;
    if (isMissingTable(err)) {
        throw createWmsError('WMS_STEP_UP_UNAVAILABLE',
            'The approval attempt counter is not installed yet, so supervisor step-up cannot be verified safely. Apply src/database/add_wms_phase6.sql.', 503);
    }
    throw createWmsError('WMS_STEP_UP_UNAVAILABLE', 'The approval attempt counter is unavailable; try again shortly.', 503);
}

/**
 * Throws WMS_STEP_UP_LOCKED (429) while a lockout is live. Returns the current
 * row otherwise so the caller can report attempts remaining.
 */
async function assertNotThrottled(dbPool, username, { now = new Date() } = {}) {
    if (!dbPool || typeof dbPool.connect !== 'function') return null;
    const u = usernameOf(username);
    if (!u) return null;
    const client = await dbPool.connect();
    try {
        const row = (await client.query(
            'SELECT attempts, window_started_at, locked_until FROM wms_stepup_throttle WHERE username = $1', [u])).rows[0];
        if (!row) return null;
        if (row.locked_until && new Date(row.locked_until) > now) {
            const secondsLeft = Math.max(1, Math.ceil((new Date(row.locked_until).getTime() - now.getTime()) / 1000));
            throw createWmsError('WMS_STEP_UP_LOCKED',
                `Too many failed approval attempts for ${u}. Try again in ${secondsLeft} second${secondsLeft === 1 ? '' : 's'}.`, 429);
        }
        return { attempts: Number(row.attempts) || 0, remaining: Math.max(0, MAX_ATTEMPTS - (Number(row.attempts) || 0)) };
    } catch (err) {
        if (err && err.code === 'WMS_STEP_UP_LOCKED') throw err;
        throttleUnavailable(err);
    } finally {
        client.release();
    }
    return null;
}

/**
 * Counts one rejected secret. The window restarts when it has aged out, and the
 * lockout is applied on the attempt that reaches MAX_ATTEMPTS. Returns the new
 * state so the caller can say how many tries are left.
 */
async function recordFailure(dbPool, username, { now = new Date(), actor = null } = {}) {
    if (!dbPool || typeof dbPool.connect !== 'function') return null;
    const u = usernameOf(username);
    if (!u) return null;
    const windowMs = WINDOW_MINUTES * 60 * 1000;
    try {
        return await withTransaction(dbPool, async (client) => {
            // §7 audit finding 7: create-then-lock. A `SELECT ... FOR UPDATE` over a
            // row that does not exist yet locks nothing, so N parallel first failures
            // each saw no row, each computed attempts = 1, and the ON CONFLICT write
            // OVERWROTE (not incremented) the count — an attacker firing attempts in
            // parallel could stay under MAX_ATTEMPTS forever and never lock out. Insert
            // a zero row first (ON CONFLICT DO NOTHING), then lock the now-present row
            // so every concurrent failure serialises and genuinely increments.
            await client.query(
                `INSERT INTO wms_stepup_throttle (username, attempts, window_started_at, last_failed_at, locked_until)
                 VALUES ($1, 0, $2, $2, NULL) ON CONFLICT (username) DO NOTHING`, [u, now]);
            const row = (await client.query(
                'SELECT attempts, window_started_at FROM wms_stepup_throttle WHERE username = $1 FOR UPDATE', [u])).rows[0];
            const expired = !row.window_started_at
                || (now.getTime() - new Date(row.window_started_at).getTime()) > windowMs;
            const attempts = expired ? 1 : Number(row.attempts || 0) + 1;
            const lockedUntil = attempts >= MAX_ATTEMPTS ? new Date(now.getTime() + LOCKOUT_MINUTES * 60 * 1000) : null;
            await client.query(
                `UPDATE wms_stepup_throttle
                    SET attempts = $2, window_started_at = $3, last_failed_at = $4, locked_until = $5
                  WHERE username = $1`,
                [u, attempts, expired ? now : row.window_started_at, now, lockedUntil]
            );
            return {
                attempts, remaining: Math.max(0, MAX_ATTEMPTS - attempts),
                lockedUntil: lockedUntil ? lockedUntil.toISOString() : null, max: MAX_ATTEMPTS
            };
        });
    } catch (err) {
        // A bookkeeping failure must never turn into an excuse to skip the
        // refusal the caller is about to raise, but it must also not be silent.
        console.error('⚠️ WMS step-up throttle could not record an attempt:', err.message);
        return null;
    }
}

/** A correct secret clears the counter, so one bad guess does not follow a supervisor around. */
async function resetThrottle(dbPool, username) {
    if (!dbPool || typeof dbPool.connect !== 'function') return 0;
    const u = usernameOf(username);
    if (!u) return 0;
    const client = await dbPool.connect();
    try {
        const res = await client.query('DELETE FROM wms_stepup_throttle WHERE username = $1', [u]);
        return Number(res.rowCount || 0);
    } catch (err) {
        if (!isMissingTable(err)) console.error('⚠️ WMS step-up throttle could not reset:', err.message);
        return 0;
    } finally {
        client.release();
    }
}

/**
 * Same delete for a caller that is already inside a transaction and therefore
 * holds a client rather than a pool (users-db clears the counter when it revokes
 * a credential). Missing table is ignored here: the revoke itself must stand.
 */
async function resetThrottleOn(client, username) {
    if (!client || typeof client.query !== 'function') return 0;
    const u = usernameOf(username);
    if (!u) return 0;
    try {
        const res = await client.query('DELETE FROM wms_stepup_throttle WHERE username = $1', [u]);
        return Number(res.rowCount || 0);
    } catch (err) {
        if (!isMissingTable(err)) console.error('⚠️ WMS step-up throttle could not reset:', err.message);
        return 0;
    }
}

/** Read-only state for the health endpoint and tests. */
async function getState(dbPool, username, { now = new Date() } = {}) {
    if (!dbPool || typeof dbPool.connect !== 'function') return null;
    const client = await dbPool.connect();
    try {
        const row = (await client.query(
            'SELECT attempts, window_started_at, last_failed_at, locked_until FROM wms_stepup_throttle WHERE username = $1',
            [usernameOf(username)])).rows[0];
        if (!row) return { username: usernameOf(username), attempts: 0, remaining: MAX_ATTEMPTS, locked: false, lockedUntil: null };
        const locked = Boolean(row.locked_until && new Date(row.locked_until) > now);
        return {
            username: usernameOf(username),
            attempts: Number(row.attempts) || 0,
            remaining: Math.max(0, MAX_ATTEMPTS - (Number(row.attempts) || 0)),
            locked,
            lockedUntil: locked ? new Date(row.locked_until).toISOString() : null
        };
    } finally {
        client.release();
    }
}

/** §9.6 email check. Only enforced when the setting is on — see settings.js. */
function assertEmailAcceptable({ required, onFile, supplied, supervisor }) {
    if (!required) return normaliseEmail(supplied, { allowEmpty: true });
    if (!onFile) {
        throw createWmsError('WMS_EMAIL_NOT_PROVISIONED',
            `${supervisor} has no WMS email on file, and supervisor email verification is switched on. The supervisor must save one under Users and roles first.`, 409);
    }
    const given = normaliseEmail(supplied);
    if (given !== onFile) {
        throw createWmsError('WMS_EMAIL_MISMATCH', 'The supervisor email does not match the one on file.', 401);
    }
    return given;
}

module.exports = {
    MAX_ATTEMPTS,
    WINDOW_MINUTES,
    LOCKOUT_MINUTES,
    normaliseEmail,
    assertNotThrottled,
    recordFailure,
    resetThrottle,
    resetThrottleOn,
    getState,
    assertEmailAcceptable
};
