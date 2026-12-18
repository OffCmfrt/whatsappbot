'use strict';

/**
 * WMS Phase 6 — Users and Roles (§17, §14 Admin).
 *
 * NO SECOND LOGIN. This module manages the SAME hub_operators rows the whole
 * Hub authenticates against; the WMS role lives on hub_operators.wms_role and
 * the WMS account status on wms_status (both added in add_wms_ledger.sql and
 * read on every request by wmsRoutes.loadWmsIdentity, so a revoke is instant).
 *
 * It never reads, writes or returns a login password. The one secret it can
 * write is approval_pin_hash — the separate step-up credential add_wms_ledger.sql
 * provisioned and Hub login never consults — and it is written only as a bcrypt
 * hash the operator chose themselves, after proving the old credential.
 * Role grants live in code (permissions.js), so this screen PRINTS the matrix and
 * assigns roles — it does not edit permissions. The last active admin can never
 * be demoted or disabled.
 */

const bcrypt = require('bcryptjs');
const { createWmsError } = require('./ledger');
const perms = require('./permissions');
const stepup = require('./stepup');
const { withTransaction, toWmsError } = require('./wmsDb');

// §19: a PIN, not a password. Long enough to resist guessing, short enough that
// a supervisor can type it on a shared packing terminal.
const PIN_MIN = 6;
const PIN_MAX = 128;

function actorOf(actor) { return String(actor || 'system').slice(0, 120); }
function shape(row) {
    return {
        id: Number(row.id), username: row.username, name: row.name || null,
        role: perms.normalizeRole(row.wms_role), roleLabel: perms.ROLE_LABELS[perms.normalizeRole(row.wms_role)],
        status: row.wms_status || 'Active', isActive: row.is_active !== false,
        // Presence and date only. The hash itself is never selected, never
        // returned and never logged (§19).
        hasApprovalPin: row.has_pin === undefined ? null : row.has_pin === true,
        pinSetAt: row.approval_pin_set_at || null,
        contactEmail: row.wms_contact_email || null
    };
}

const OPERATOR_COLS = `id, username, name, wms_role, wms_status, is_active,
                       approval_pin_hash IS NOT NULL AS has_pin,
                       approval_pin_set_at, wms_contact_email`;

async function listOperators(dbPool) {
    const client = await dbPool.connect();
    try {
        const res = await client.query(
            `SELECT ${OPERATOR_COLS}
               FROM hub_operators ORDER BY is_active DESC NULLS LAST, username`);
        return { items: (res.rows || []).map(shape) };
    } finally { client.release(); }
}

async function loadOperatorList(client, { forUpdate = false } = {}) {
    // §7 audit finding 6: role/status changes must be serialised or two concurrent
    // transactions can each read "two admins remain" and both demote/disable, leaving
    // zero. A FOR UPDATE over the operator rows takes row locks on every admin, so
    // the assertLastAdminRemains check runs against a snapshot no other writer can
    // change until this transaction commits.
    const res = await client.query(`SELECT id, username, wms_role, wms_status FROM hub_operators${forUpdate ? ' FOR UPDATE' : ''}`);
    return res.rows || [];
}

/**
 * Assign a WMS role to an operator. Guarded so the last active admin cannot be
 * quietly removed. Writes an audit row (before/after), never a credential.
 */
async function setRole(dbPool, { operatorId = null, username = null, role, actor = 'system' } = {}) {
    const next = perms.normalizeRole(role);
    if (!perms.ROLES.includes(role) && role !== next) {
        // Reject an unknown role rather than silently downgrading to viewer.
        throw createWmsError('WMS_UNKNOWN_ROLE', `Unknown WMS role "${role}".`, 422);
    }
    if (!operatorId && !username) throw createWmsError('WMS_OPERATOR_REQUIRED', 'An operator is required.', 422);
    return withTransaction(dbPool, async (client) => {
        const ops = await loadOperatorList(client, { forUpdate: true });
        const target = ops.find((o) => (operatorId ? Number(o.id) === Number(operatorId) : String(o.username) === String(username)));
        if (!target) throw createWmsError('WMS_OPERATOR_NOT_FOUND', 'No such operator.', 404);
        perms.assertLastAdminRemains({ operators: ops, targetUsername: target.username, nextRole: next });
        const res = await client.query(
            `UPDATE hub_operators SET wms_role = $2, updated_at = CURRENT_TIMESTAMP
              WHERE id = $1 RETURNING ${OPERATOR_COLS}`,
            [Number(target.id), next]
        );
        await client.query(
            `INSERT INTO wms_audit (actor, action, entity, entity_key, detail)
             VALUES ($1,'wms.user.role','operator',$2,$3)`,
            [actorOf(actor), target.username, JSON.stringify({ from: target.wms_role || 'viewer', to: next })]
        );
        return { operator: shape(res.rows[0]) };
    }).catch((err) => { if (err && err.code && String(err.code).startsWith('WMS_')) throw err; throw toWmsError(err, 'Could not assign role'); });
}

/** Activate / deactivate an operator's WMS access. Takes effect on next request. */
async function setStatus(dbPool, { operatorId = null, username = null, status, actor = 'system' } = {}) {
    const next = String(status).trim().toLowerCase() === 'active' ? 'Active' : 'Inactive';
    if (!operatorId && !username) throw createWmsError('WMS_OPERATOR_REQUIRED', 'An operator is required.', 422);
    return withTransaction(dbPool, async (client) => {
        const ops = await loadOperatorList(client, { forUpdate: true });
        const target = ops.find((o) => (operatorId ? Number(o.id) === Number(operatorId) : String(o.username) === String(username)));
        if (!target) throw createWmsError('WMS_OPERATOR_NOT_FOUND', 'No such operator.', 404);
        if (next === 'Inactive') {
            perms.assertLastAdminRemains({ operators: ops, targetUsername: target.username, nextStatus: 'Inactive' });
        }
        const res = await client.query(
            `UPDATE hub_operators SET wms_status = $2, updated_at = CURRENT_TIMESTAMP
              WHERE id = $1 RETURNING ${OPERATOR_COLS}`,
            [Number(target.id), next]
        );
        await client.query(
            `INSERT INTO wms_audit (actor, action, entity, entity_key, detail)
             VALUES ($1,'wms.user.status','operator',$2,$3)`,
            [actorOf(actor), target.username, JSON.stringify({ from: target.wms_status || 'Active', to: next })]
        );
        return { operator: shape(res.rows[0]) };
    }).catch((err) => { if (err && err.code && String(err.code).startsWith('WMS_')) throw err; throw toWmsError(err, 'Could not change status'); });
}

/** The matrix the screen renders (printed, never editable). */
function matrix() {
    return { roles: perms.ROLES, labels: perms.ROLE_LABELS, matrix: perms.permissionMatrix() };
}

// ── §9.6/§19 supervisor step-up credential ──────────────────────────────────

function defaultHasher(secret) { return bcrypt.hash(String(secret), 10); }
function defaultVerifier(row, secret, { field = 'any' } = {}) {
    const pin = row && row.approval_pin_hash;
    const password = row && row.password_hash;
    const hash = field === 'pin' ? pin : (field === 'password' ? password : (pin || password));
    if (!hash) return false;
    return bcrypt.compare(String(secret || ''), hash);
}

/**
 * Issue (or rotate) an operator's own approval PIN, and optionally save the
 * §9.6 WMS contact email. Self-service only: nobody, not even an admin, may
 * choose another person's approval secret, because a secret someone else set is
 * not evidence that the person approved.
 *
 * Proof of the current credential is required first (the dedicated PIN when one
 * exists, otherwise the Hub password) and the new PIN must not simply be the
 * login password again — otherwise the "separate credential" of §19 is a lie.
 * The plaintext never reaches a column, an audit row or a response.
 */
async function setApprovalCredential(dbPool, {
    username, actor = 'system', secret = null, currentSecret = null, email = null,
    verifySecret = defaultVerifier, hashSecret = defaultHasher
} = {}) {
    const target = String(username || '').trim();
    if (!target) throw createWmsError('WMS_OPERATOR_REQUIRED', 'An operator is required.', 422);
    if (String(actor || '').trim() !== target) {
        throw createWmsError('WMS_PIN_SELF_ONLY', 'Only the operator themselves can set an approval PIN. An admin can revoke one.', 403);
    }
    if (typeof verifySecret !== 'function' || typeof hashSecret !== 'function') {
        throw createWmsError('WMS_STEP_UP_UNAVAILABLE', 'Credential hashing is not available on this server.', 503);
    }
    const changingPin = secret !== null && secret !== undefined && String(secret) !== '';
    if (changingPin) {
        const len = String(secret).trim().length;
        if (len < PIN_MIN || len > PIN_MAX) {
            throw createWmsError('WMS_PIN_TOO_SHORT', `An approval PIN must be ${PIN_MIN}-${PIN_MAX} characters.`, 422);
        }
    }
    // Validated up front so a bad address cannot half-apply.
    const normalisedEmail = email === null || email === undefined || email === ''
        ? null : stepup.normaliseEmail(email);

    return withTransaction(dbPool, async (client) => {
        const row = (await client.query(
            `SELECT id, username, is_active, approval_pin_hash, password_hash, wms_contact_email
               FROM hub_operators WHERE username = $1 FOR UPDATE`, [target])).rows[0];
        if (!row) throw createWmsError('WMS_OPERATOR_NOT_FOUND', 'No such operator.', 404);
        if (row.is_active === false) throw createWmsError('WMS_OPERATOR_INACTIVE', 'This account is inactive.', 403);

        const proof = await verifySecret(row, currentSecret, { field: 'any' });
        if (!proof) {
            throw createWmsError('WMS_BAD_CREDENTIALS', 'Your current password or approval PIN is incorrect.', 401);
        }
        if (changingPin && row.password_hash) {
            const sameAsLogin = await verifySecret(row, String(secret).trim(), { field: 'password' });
            if (sameAsLogin) {
                throw createWmsError('WMS_PIN_SAME_AS_PASSWORD',
                    'The approval PIN must be different from your Hub login password — that is what makes an approval provable.', 422);
            }
        }

        let hash = row.approval_pin_hash || null;
        if (changingPin) hash = await hashSecret(String(secret).trim());
        // $2 is cast to text because it is reused in the CASE predicate: PostgreSQL
        // cannot infer a parameter's type from an UPDATE target alone once the same
        // parameter also appears in `CASE WHEN $2 IS NULL`, and answers 42P08
        // ("could not determine data type of parameter $2"). A revoke therefore
        // passes an explicit NULL rather than letting the driver guess.
        const res = await client.query(
            `UPDATE hub_operators
                SET approval_pin_hash = $2::text,
                    approval_pin_set_at = CASE WHEN $2::text IS NULL THEN approval_pin_set_at ELSE CURRENT_TIMESTAMP END,
                    wms_contact_email = COALESCE($3, wms_contact_email),
                    updated_at = CURRENT_TIMESTAMP
              WHERE id = $1
              RETURNING ${OPERATOR_COLS}`,
            [Number(row.id), hash, normalisedEmail]
        );
        await client.query(
            `INSERT INTO wms_audit (actor, action, entity, entity_key, detail)
             VALUES ($1,$2,'operator',$3,$4)`,
            [actorOf(actor), changingPin ? 'wms.user.pin_set' : 'wms.user.contact_set', target,
                // Presence, not the secret and not the hash (§19).
                JSON.stringify({ pinChanged: changingPin, hasPin: Boolean(hash), email: normalisedEmail || null })]
        );
        return { operator: shape(res.rows[0]), pinChanged: changingPin };
    }).catch((err) => { if (err && err.code && String(err.code).startsWith('WMS_')) throw err; throw toWmsError(err, 'Could not save approval credentials'); });
}

/**
 * Revoke a dedicated PIN so step-up falls back to the Hub password (or, with
 * supervisor_email_required on, refuses until a new one is issued). An admin may
 * revoke anyone's — a departing supervisor's credential must be killable.
 */
async function clearApprovalCredential(dbPool, { username, actor = 'system', byAdmin = false } = {}) {
    const target = String(username || '').trim();
    if (!target) throw createWmsError('WMS_OPERATOR_REQUIRED', 'An operator is required.', 422);
    if (!byAdmin && String(actor || '').trim() !== target) {
        throw createWmsError('WMS_FORBIDDEN', 'Only an admin can revoke another operator\'s approval PIN.', 403);
    }
    return withTransaction(dbPool, async (client) => {
        const res = await client.query(
            `UPDATE hub_operators
                SET approval_pin_hash = NULL, approval_pin_set_at = NULL, updated_at = CURRENT_TIMESTAMP
              WHERE username = $1
              RETURNING ${OPERATOR_COLS}`,
            [target]
        );
        if (!res.rows.length) throw createWmsError('WMS_OPERATOR_NOT_FOUND', 'No such operator.', 404);
        await client.query(
            `INSERT INTO wms_audit (actor, action, entity, entity_key, detail)
             VALUES ($1,'wms.user.pin_clear','operator',$2,$3)`,
            [actorOf(actor), target, JSON.stringify({ byAdmin: Boolean(byAdmin) })]
        );
        // A revoked credential must not stay usable behind an active lockout either.
        await stepup.resetThrottleOn(client, target);
        return { operator: shape(res.rows[0]) };
    }).catch((err) => { if (err && err.code && String(err.code).startsWith('WMS_')) throw err; throw toWmsError(err, 'Could not revoke approval PIN'); });
}

module.exports = { listOperators, setRole, setStatus, matrix, setApprovalCredential, clearApprovalCredential, PIN_MIN, PIN_MAX };
