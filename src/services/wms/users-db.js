'use strict';

/**
 * WMS Phase 6 — Users and Roles (§17, §14 Admin).
 *
 * NO SECOND LOGIN. This module manages the SAME hub_operators rows the whole
 * Hub authenticates against; the WMS role lives on hub_operators.wms_role and
 * the WMS account status on wms_status (both added in add_wms_ledger.sql and
 * read on every request by wmsRoutes.loadWmsIdentity, so a revoke is instant).
 *
 * It never reads, writes or returns a password / hash. Role grants live in code
 * (permissions.js), so this screen PRINTS the matrix and assigns roles — it does
 * not edit permissions. The last active admin can never be demoted or disabled.
 */

const { createWmsError } = require('./ledger');
const perms = require('./permissions');
const { withTransaction, toWmsError } = require('./wmsDb');

function actorOf(actor) { return String(actor || 'system').slice(0, 120); }
function shape(row) {
    return {
        id: Number(row.id), username: row.username, name: row.name || null,
        role: perms.normalizeRole(row.wms_role), roleLabel: perms.ROLE_LABELS[perms.normalizeRole(row.wms_role)],
        status: row.wms_status || 'Active', isActive: row.is_active !== false
    };
}

async function listOperators(dbPool) {
    const client = await dbPool.connect();
    try {
        const res = await client.query(
            `SELECT id, username, name, wms_role, wms_status, is_active
               FROM hub_operators ORDER BY is_active DESC NULLS LAST, username`);
        return { items: (res.rows || []).map(shape) };
    } finally { client.release(); }
}

async function loadOperatorList(client) {
    const res = await client.query('SELECT id, username, wms_role, wms_status FROM hub_operators');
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
        const ops = await loadOperatorList(client);
        const target = ops.find((o) => (operatorId ? Number(o.id) === Number(operatorId) : String(o.username) === String(username)));
        if (!target) throw createWmsError('WMS_OPERATOR_NOT_FOUND', 'No such operator.', 404);
        perms.assertLastAdminRemains({ operators: ops, targetUsername: target.username, nextRole: next });
        const res = await client.query(
            `UPDATE hub_operators SET wms_role = $2, updated_at = CURRENT_TIMESTAMP
              WHERE id = $1 RETURNING id, username, name, wms_role, wms_status, is_active`,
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
        const ops = await loadOperatorList(client);
        const target = ops.find((o) => (operatorId ? Number(o.id) === Number(operatorId) : String(o.username) === String(username)));
        if (!target) throw createWmsError('WMS_OPERATOR_NOT_FOUND', 'No such operator.', 404);
        if (next === 'Inactive') {
            perms.assertLastAdminRemains({ operators: ops, targetUsername: target.username, nextStatus: 'Inactive' });
        }
        const res = await client.query(
            `UPDATE hub_operators SET wms_status = $2, updated_at = CURRENT_TIMESTAMP
              WHERE id = $1 RETURNING id, username, name, wms_role, wms_status, is_active`,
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

module.exports = { listOperators, setRole, setStatus, matrix };
