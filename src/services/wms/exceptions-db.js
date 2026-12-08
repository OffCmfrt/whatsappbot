'use strict';

/**
 * WMS Phase 6 — packing exceptions and four-eyes supervisor approval (§9.6).
 *
 * A packer raises an exception; only a DIFFERENT person who holds pack.supervise
 * may resolve it, and only after proving knowledge of their own Hub credential
 * (step-up). The three resolution paths map onto real effects:
 *   Resume             → packing continues
 *   Abort              → units back on their EXACT shelves (reservations-db)
 *   ApproveWithoutVideo→ video ExceptionApproved (allowed only for the two
 *                        camera/upload types; also a DB CHECK)
 *
 * The supervisor's secret is verified through an injected `verifySupervisor`
 * callback (the route supplies a bcrypt check against hub_operators — no second
 * credential store, §17). The secret is NEVER stored, logged or returned; this
 * module only records that a step-up succeeded in wms_supervisor_approvals.
 */

const { createWmsError } = require('./ledger');
const identity = require('./identity');
const perms = require('./permissions');
const reservationsDb = require('./reservations-db');
const ledgerDb = require('./ledger-db');
const stepup = require('./stepup');
const { withTransaction, toWmsError } = require('./wmsDb');

const EXC_TYPES = Object.freeze([
    'Product missing from shelf', 'Barcode damaged', 'Product has no barcode',
    'Wrong SKU from manufacturer', 'Shopify order mismatch', 'Order changed during packing',
    'Camera failure', 'Video upload failure', 'Scanner failure', 'Duplicate order',
    'Inventory shortage', 'Product damaged', 'Wrong size discovered', 'Quantity discrepancy'
]);
const RESOLUTIONS = Object.freeze(['Resume', 'Abort', 'ApproveWithoutVideo']);
const NO_VIDEO_TYPES = new Set(['Camera failure', 'Video upload failure']);

function actorOf(actor) { return String(actor || 'system').slice(0, 120); }
function shape(row) {
    if (!row) return null;
    return {
        id: Number(row.id), orderRef: row.order_ref, sessionId: row.session_id == null ? null : Number(row.session_id),
        stationId: row.station_id == null ? null : Number(row.station_id), type: row.type, note: row.note,
        status: row.status, resolution: row.resolution, raisedBy: row.raised_by, raisedAt: row.raised_at,
        resolvedBy: row.resolved_by, resolvedAt: row.resolved_at
    };
}

async function raiseException(dbPool, { orderRef, sessionId = null, stationId = null, type, note = null, actor = 'system', now = new Date() } = {}) {
    if (!EXC_TYPES.includes(type)) throw createWmsError('WMS_UNKNOWN_EXCEPTION_TYPE', `"${type}" is not a recognised exception type.`, 422);
    const ref = identity.normalizeOrderRef(orderRef);
    return withTransaction(dbPool, async (client) => {
        const res = await client.query(
            `INSERT INTO wms_exceptions (order_ref, session_id, station_id, type, note, status, raised_by, raised_at)
             VALUES ($1,$2,$3,$4,$5,'Open',$6,$7) RETURNING *`,
            [ref, sessionId == null ? null : Number(sessionId), stationId == null ? null : Number(stationId),
                type, note ? String(note).slice(0, 2000) : null, actorOf(actor), now]);
        const row = res.rows[0];
        if (sessionId) {
            await client.query("UPDATE wms_pack_sessions SET status = 'Exception', updated_at = $2 WHERE id = $1 AND status = 'Open'", [Number(sessionId), now]);
        }
        await client.query(`INSERT INTO wms_order_events (order_ref, type, detail, actor) VALUES ($1,'Exception raised',$2,$3)`,
            [ref, type, actorOf(actor)]);
        await ledgerDb.writeAudit(client, { actor: actorOf(actor), action: 'wms.exception.raise', entity: 'exception', entityKey: String(row.id), detail: JSON.stringify({ type, orderRef: ref }) });
        return { exception: shape(row) };
    }).catch((err) => { if (err && err.code && String(err.code).startsWith('WMS_')) throw err; throw toWmsError(err, 'Could not raise exception'); });
}

/**
 * Listing for the Exceptions screen. It returns the shell's cursor-list contract
 * (§I.11 — `{rows, limit, nextCursor}`, the same shape Reports and the Audit log
 * use) because that is what mountCursorList consumes; an `items` payload would
 * render as an empty table. Paging is a keyset on (raised_at, id), never OFFSET.
 */
async function listExceptions(dbPool, { status = 'Open', limit = 100, cursor = null } = {}) {
    const cap = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const params = [];
    const where = [];
    if (status && status !== 'all') { params.push(String(status)); where.push(`status = $${params.length}`); }
    const cur = splitCursor(cursor);
    if (cur) {
        params.push(cur.ts, cur.id);
        where.push(`(raised_at, id) < ($${params.length - 1}, $${params.length})`);
    }
    params.push(cap);
    const client = await dbPool.connect();
    try {
        const res = await client.query(
            `SELECT * FROM wms_exceptions ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
              ORDER BY raised_at DESC, id DESC LIMIT $${params.length}`, params);
        const rows = (res.rows || []).map(shape);
        const last = rows[rows.length - 1];
        return { rows, limit: cap, nextCursor: (rows.length === cap && last) ? `${new Date(last.raisedAt).getTime()}:${last.id}` : null };
    } finally { client.release(); }
}

// Opaque "<epoch ms>:<id>" cursor. Junk is ignored rather than thrown, so a
// hand-edited URL falls back to the first page instead of erroring the screen.
function splitCursor(cursor) {
    if (cursor == null || cursor === '') return null;
    const m = /^(\d+):(\d+)$/.exec(String(cursor));
    if (!m) return null;
    return { ts: new Date(Number(m[1])), id: Number(m[2]) };
}

async function countOpen(dbPool) {
    const client = await dbPool.connect();
    try {
        const res = await client.query("SELECT COUNT(*)::int AS n FROM wms_exceptions WHERE status = 'Open'");
        return Number(res.rows[0].n);
    } finally { client.release(); }
}

/**
 * A refused four-eyes approval must leave a trace. The resolution itself runs in
 * a transaction that rolls back on refusal, so an audit row written there would
 * vanish with it — this writes on its own connection AFTER the rollback. It
 * records who was asked, why they were turned away and what they tried to
 * approve. It NEVER records the secret (§19: PINs are never logged).
 */
const DENIAL_CODES = new Set([
    'WMS_BAD_CREDENTIALS', 'WMS_SUPERVISOR_UNKNOWN', 'WMS_FORBIDDEN',
    'WMS_SELF_APPROVAL_FORBIDDEN', 'WMS_IDENTITY_REQUIRED',
    'WMS_SUPERVISOR_REQUIRED', 'WMS_STEP_UP_UNAVAILABLE',
    // Step-up abuse and the §9.6 email attestation are refusals too.
    'WMS_STEP_UP_LOCKED', 'WMS_EMAIL_MISMATCH', 'WMS_EMAIL_NOT_PROVISIONED', 'WMS_INVALID_EMAIL'
]);

async function recordDenial(dbPool, { exceptionId, supervisor, resolution, code, actor }) {
    // resolveException also runs against a caller's open client, which cannot
    // hand out a second connection; in that case the refusal is still returned.
    if (!dbPool || typeof dbPool.connect !== 'function') return;
    const client = await dbPool.connect();
    try {
        await ledgerDb.writeAudit(client, {
            actor: String(supervisor || actor || 'unknown').slice(0, 120),
            action: 'wms.exception.resolve_denied',
            entity: 'exception', entityKey: String(exceptionId == null ? '' : exceptionId),
            detail: JSON.stringify({ reason: code, resolution: resolution || null, attemptedBy: actor || null })
        });
    } catch (_err) {
        // A failure to record a refusal must never mask the refusal itself.
    } finally { client.release(); }
}

/**
 * Resolve an exception. The requester (session raiser) and the approver must be
 * different people, the approver must hold pack.supervise and pass step-up, and
 * ApproveWithoutVideo is reserved for the camera/upload types.
 *
 * Step-up is throttled: MAX_ATTEMPTS wrong secrets inside WINDOW_MINUTES shut
 * the ceremony for LOCKOUT_MINUTES (§19 must be provable, not guessable). When a
 * dedicated approval PIN exists it is the ONLY credential accepted; the Hub
 * password is used solely for accounts that have not provisioned one yet. When
 * settings.supervisor_email_required is on, §9.6's email is verified against the
 * WMS contact email and recorded on the approval row.
 *
 * @param {Function} verifySupervisor async (operatorRow, secret, {field}) => bool|'pin'|'password'.
 *        Injected so this module never touches bcrypt; when absent the resolution is refused.
 */
async function resolveException(dbPool, {
    exceptionId, resolution, note = null, actor = 'system',
    supervisorUsername, supervisorSecret, supervisorEmail = null, emailRequired = false,
    verifySupervisor, now = new Date()
} = {}) {
    if (!RESOLUTIONS.includes(resolution)) throw createWmsError('WMS_UNKNOWN_RESOLUTION', 'Resolution must be Resume, Abort or ApproveWithoutVideo.', 422);
    if (typeof verifySupervisor !== 'function') {
        throw createWmsError('WMS_STEP_UP_UNAVAILABLE', 'Supervisor verification is not configured; the exception cannot be resolved.', 503);
    }
    const supervisor = String(supervisorUsername || '').trim();
    if (!supervisor || !supervisorSecret) throw createWmsError('WMS_SUPERVISOR_REQUIRED', 'Supervisor username and secret are required.', 422);
    // §19 throttling runs BEFORE the transaction: the count has to survive the
    // rollback that a refusal causes. Being outside withTransaction also means the
    // .catch at the bottom cannot see it, so a locked ceremony is audited here —
    // "someone kept guessing until it shut" is precisely the event §19 wants on film.
    try {
        await stepup.assertNotThrottled(dbPool, supervisor, { now });
    } catch (err) {
        if (err && DENIAL_CODES.has(err.code)) {
            await recordDenial(dbPool, { exceptionId, supervisor, resolution, code: err.code, actor });
        }
        throw err;
    }

    return withTransaction(dbPool, async (client) => {
        const exc = (await client.query('SELECT * FROM wms_exceptions WHERE id = $1 FOR UPDATE', [Number(exceptionId)])).rows[0];
        if (!exc) throw createWmsError('WMS_EXCEPTION_NOT_FOUND', 'No such exception.', 404);
        if (exc.status !== 'Open') return { replayed: true, exception: shape(exc) };

        // Four-eyes: not yourself.
        perms.assertNotSelfApproval({ requester: exc.raised_by, approver: supervisor, what: 'exception' });

        // The approver must be a real, active Hub operator with pack.supervise.
        const op = (await client.query('SELECT id, username, wms_role, wms_status, is_active, approval_pin_hash, password_hash, wms_contact_email FROM hub_operators WHERE username = $1', [supervisor])).rows[0];
        if (!op || op.is_active === false) throw createWmsError('WMS_SUPERVISOR_UNKNOWN', 'That supervisor account does not exist or is inactive.', 403);
        if (!perms.roleHasPermission(perms.normalizeRole(op.wms_role), 'pack.supervise')) {
            throw createWmsError('WMS_FORBIDDEN', `Your role cannot approve packing exceptions: Release locks, approve exceptions.`, 403);
        }
        // §9.6: the email of the person approving. Optional until every
        // supervisor has one on file, then enforced by the setting.
        const emailOnFile = stepup.normaliseEmail(op.wms_contact_email, { allowEmpty: true });
        const emailSupplied = stepup.assertEmailAcceptable({
            required: emailRequired === true, onFile: emailOnFile, supplied: supervisorEmail, supervisor
        });
        // The attestation is the address that was PROVISIONED, not whichever string
        // was typed: while the gate is off a typed address is unverified, and an
        // evidence row must not launder a guess into a fact.
        const emailUsed = emailOnFile || emailSupplied || null;
        // Step-up: prove the secret belongs to THIS account (never logged).
        const proof = await verifySupervisor(op, supervisorSecret, { field: op.approval_pin_hash ? 'pin' : 'password' });
        if (!proof) throw createWmsError('WMS_BAD_CREDENTIALS', 'Supervisor credentials are incorrect.', 401);
        const credentialKind = proof === true ? 'secret' : String(proof);

        if (resolution === 'ApproveWithoutVideo' && !NO_VIDEO_TYPES.has(exc.type)) {
            throw createWmsError('WMS_NO_VIDEO_NOT_ALLOWED', 'Without-video approval is only for Camera failure or Video upload failure.', 409);
        }

        let newStatus;
        if (resolution === 'Resume') newStatus = 'Resume';
        else if (resolution === 'Abort') newStatus = 'Aborted';
        else newStatus = 'ApprovedNoVideo';

        await client.query(
            `UPDATE wms_exceptions SET status = $2, resolution = $3, resolution_note = $4, resolved_by = $5, resolved_at = $6, updated_at = $6
              WHERE id = $1`,
            [Number(exc.id), newStatus, resolution, note ? String(note).slice(0, 2000) : null, supervisor, now]
        );

        if (exc.session_id) {
            if (resolution === 'Abort') {
                await reservationsDb.abortPacking(client, { orderRef: exc.order_ref, actor: supervisor, reason: `Exception abort: ${exc.type}` });
                await client.query(`UPDATE wms_pack_sessions SET status = 'Cancelled', aborted_at = $2, abort_reason = $3, updated_at = $2 WHERE id = $1`,
                    [Number(exc.session_id), now, String(`Exception abort: ${exc.type}`).slice(0, 255)]);
            } else if (resolution === 'ApproveWithoutVideo') {
                await client.query("UPDATE wms_videos SET status = 'ExceptionApproved', updated_at = $2 WHERE order_ref = $1", [exc.order_ref, now]);
                await client.query("UPDATE wms_pack_sessions SET status = 'Open', video_status = 'ExceptionApproved', updated_at = $2 WHERE id = $1", [Number(exc.session_id), now]);
            } else { // Resume
                await client.query("UPDATE wms_pack_sessions SET status = 'Open', updated_at = $2 WHERE id = $1 AND status = 'Exception'", [Number(exc.session_id), now]);
            }
        }

        await client.query(
            `INSERT INTO wms_supervisor_approvals (exception_id, requestor, approver, approver_scope, step_up_ok, at, credential_kind, supervisor_email)
             VALUES ($1,$2,$3,'pack.supervise',TRUE,$4,$5,$6)`,
            [Number(exc.id), exc.raised_by, supervisor, now, credentialKind, emailUsed || null]
        );
        // A good secret clears the failure counter for this supervisor.
        await stepup.resetThrottleOn(client, supervisor);
        await client.query(`INSERT INTO wms_order_events (order_ref, type, detail, actor) VALUES ($1,'Exception resolved',$2,$3)`,
            [exc.order_ref, `${resolution}`, supervisor]);
        await ledgerDb.writeAudit(client, { actor: supervisor, action: 'wms.exception.resolve', entity: 'exception', entityKey: String(exc.id), detail: JSON.stringify({ resolution, raisedBy: exc.raised_by }) });

        const done = (await client.query('SELECT * FROM wms_exceptions WHERE id = $1', [Number(exc.id)])).rows[0];
        return { replayed: false, exception: shape(done) };
    }).catch(async (err) => {
        // §19 audit covers approvals — including the ones that were refused. A
        // brute-force attempt against a supervisor secret has to be visible even
        // though the resolution rolled back.
        if (err && DENIAL_CODES.has(err.code)) {
            if (err.code === 'WMS_BAD_CREDENTIALS') {
                const state = await stepup.recordFailure(dbPool, supervisorUsername, { now, actor });
                if (state) {
                    err.attemptsLeft = state.remaining;
                    err.lockedUntil = state.lockedUntil;
                    if (state.lockedUntil) {
                        err.message = `Supervisor credentials are incorrect, and the approval ceremony is now locked until ${state.lockedUntil}.`;
                    } else if (state.remaining > 0) {
                        err.message = `Supervisor credentials are incorrect. ${state.remaining} attempt${state.remaining === 1 ? '' : 's'} left before the ceremony is locked.`;
                    }
                }
            }
            await recordDenial(dbPool, { exceptionId, supervisor: supervisorUsername, resolution, code: err.code, actor });
        }
        if (err && err.code && String(err.code).startsWith('WMS_')) throw err;
        throw toWmsError(err, 'Could not resolve exception');
    });
}

module.exports = {
    EXC_TYPES,
    RESOLUTIONS,
    raiseException,
    listExceptions,
    countOpen,
    resolveException
};
