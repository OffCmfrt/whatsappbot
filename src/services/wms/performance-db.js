'use strict';

/**
 * WMS Phase 6 — Packer performance (§14 Insight). Read-only aggregate over the
 * packing sessions and scans. No writes, no new tables: it answers from
 * wms_pack_sessions / wms_pack_session_lines / wms_pack_scans, so it can never
 * drift from the transactional truth those tables hold.
 */

const { toWmsError } = require('./wmsDb');

/**
 * Per-packer summary: sessions completed, units packed, average pack seconds and
 * the wrong-scan total (WrongSku / Excess / UnknownBarcode). Optional from/to date
 * bounds on started_at.
 */
async function packerSummary(dbPool, { from = null, to = null } = {}) {
    const params = [];
    let where = '';
    if (from) { params.push(from); where += ` AND ps.started_at >= $${params.length}::timestamp`; }
    if (to) { params.push(to); where += ` AND ps.started_at <= $${params.length}::timestamp`; }
    const client = await dbPool.connect();
    try {
        const res = await client.query(
            `SELECT ps.started_by AS username,
                    COUNT(*) FILTER (WHERE ps.status = 'Completed')::int AS completed,
                    COUNT(*)::int AS started,
                    COALESCE(SUM(l.required_qty) FILTER (WHERE ps.status = 'Completed'), 0)::int AS units_packed,
                    COALESCE(ROUND(AVG(EXTRACT(EPOCH FROM (ps.completed_at - ps.started_at)))
                        FILTER (WHERE ps.completed_at IS NOT NULL)), 0)::int AS avg_seconds,
                    (SELECT COUNT(*)::int FROM wms_pack_scans sc
                       JOIN wms_pack_sessions s2 ON s2.id = sc.session_id
                      WHERE s2.started_by = ps.started_by AND sc.result <> 'Correct') AS warning_scans,
                    (SELECT COUNT(*)::int FROM wms_pack_scans sc
                       JOIN wms_pack_sessions s2 ON s2.id = sc.session_id
                      WHERE s2.started_by = ps.started_by AND sc.result = 'WrongSku') AS wrong_sku,
                    (SELECT COUNT(*)::int FROM wms_pack_scans sc
                       JOIN wms_pack_sessions s2 ON s2.id = sc.session_id
                      WHERE s2.started_by = ps.started_by AND sc.result = 'Excess') AS excess
               FROM wms_pack_sessions ps
               LEFT JOIN wms_pack_session_lines l ON l.session_id = ps.id
              WHERE 1 = 1 ${where}
              GROUP BY ps.started_by
              ORDER BY completed DESC, units_packed DESC`
            , params
        );
        return { items: (res.rows || []).map((r) => ({
            username: r.username, started: Number(r.started), completed: Number(r.completed),
            unitsPacked: Number(r.units_packed), avgSeconds: Number(r.avg_seconds),
            warningScans: Number(r.warning_scans), wrongSku: Number(r.wrong_sku), excess: Number(r.excess)
        })) };
    } catch (err) {
        throw toWmsError(err, 'Could not build the packer summary');
    } finally { client.release(); }
}

/** Drill-in: the wrong-scan history for one packer (what they scanned vs needed). */
async function wrongScansFor(dbPool, { username, limit = 100 } = {}) {
    const cap = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const client = await dbPool.connect();
    try {
        const res = await client.query(
            `SELECT sc.at, sc.order_ref, sc.barcode_value, sc.result, sc.sku_key, sc.ack_at, s.id AS session_id
               FROM wms_pack_scans sc
               JOIN wms_pack_sessions s ON s.id = sc.session_id
              WHERE s.started_by = $1 AND sc.result <> 'Correct'
              ORDER BY sc.at DESC LIMIT $2`, [String(username || ''), cap]);
        return { items: (res.rows || []).map((r) => ({
            at: r.at, orderRef: r.order_ref, barcode: r.barcode_value, result: r.result,
            scannedSku: r.sku_key, acknowledged: Boolean(r.ack_at)
        })) };
    } finally { client.release(); }
}

module.exports = { packerSummary, wrongScansFor };
