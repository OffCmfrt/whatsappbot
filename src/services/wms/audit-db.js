
'use strict';

/**
 * WMS Phase 5 — audit log read (plan §14 Insight).
 *
 * wms_audit is append-only (a Phase 1 trigger blocks UPDATE/DELETE). Every
 * warehouse action already writes into it through the ledger and the per-feature
 * services; this only surfaces it. Keyset-paged on id DESC (never OFFSET, §E.11)
 * so a long-lived log stays cheap to page through.
 */

const { createWmsError } = require('./ledger');
const identity = require('./identity');

function toAudit(row) {
    let detail = row.detail;
    if (typeof detail === 'string' && detail) {
        try { detail = JSON.parse(detail); } catch (_) { /* keep the raw string */ }
    }
    return {
        id: Number(row.id), at: row.at, actor: row.actor, role: row.role,
        action: row.action, entity: row.entity, entityKey: row.entity_key,
        detail, ip: row.ip
    };
}

async function listAudit(dbPool, { actor = null, entity = null, action = null, from = null, to = null, limit = 100, cursor = null } = {}) {
    const cap = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const params = [];
    const where = [];
    if (actor) { params.push(String(actor).slice(0, 120)); where.push(`actor = $${params.length}`); }
    if (entity) { params.push(String(entity).slice(0, 32)); where.push(`entity = $${params.length}`); }
    if (action) { params.push(String(action).slice(0, 64)); where.push(`action = $${params.length}`); }
    if (from) { params.push(from); where.push(`at >= $${params.length}`); }
    if (to) { params.push(to); where.push(`at <= $${params.length}`); }
    if (cursor != null && cursor !== '') { params.push(Number(cursor)); where.push(`id < $${params.length}`); }
    params.push(cap);
    const client = await dbPool.connect();
    try {
        const res = await client.query(
            `SELECT * FROM wms_audit ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
              ORDER BY id DESC LIMIT $${params.length}`, params);
        const rows = (res.rows || []).map(toAudit);
        const last = rows[rows.length - 1];
        return { rows, limit: cap, nextCursor: (rows.length === cap && last) ? String(last.id) : null };
    } finally {
        client.release();
    }
}

module.exports = { listAudit };
