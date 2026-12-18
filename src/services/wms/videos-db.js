'use strict';

/**
 * WMS Phase 6 — packing video evidence (§10).
 *
 * Owns the wms_videos / wms_video_parts bookkeeping and the §10.3 state machine
 *   NotStarted → Recording → Uploading → Completed   (+ Failed, ExceptionApproved)
 * and the retention clock. It delegates ALL presign/verification to the storage
 * adapter (videoStorage.js) so bytes never touch this process, and mirrors the
 * video status onto wms_pack_sessions so the packing gate reads one column.
 *
 * Retention is per video: retain_until = delivered_at + retentionHours (§18
 * default 72). RTO footage is held until restock (a later delivered_at reset).
 * legal_hold overrides the purge. There is no delete ENDPOINT (§10.3) — no
 * operator, however senior, can destroy evidence. The §22 hourly purge job is the
 * only thing that removes footage, and it acts on the clock and the hold alone.
 * purgeExpired() below is that job's body; it is reached from
 * src/services/wms/videoRetentionCron.js and from no route.
 *
 * Every view and download is written to the canonical append-only wms_audit.
 */

const { createWmsError } = require('./ledger');
const identity = require('./identity');
const ledgerDb = require('./ledger-db');
const storage = require('./videoStorage');
const settings = require('./settings');
const { withTransaction, toWmsError } = require('./wmsDb');

const VIDEO_STATES = Object.freeze(['NotStarted', 'Recording', 'Uploading', 'Completed', 'Failed', 'ExceptionApproved']);
const ADVANCE = new Set(['Recording', 'Uploading']);

function actorOf(actor) { return String(actor || 'system').slice(0, 120); }

function shapeVideo(row, extra = {}) {
    if (!row) return null;
    return {
        id: Number(row.id), orderRef: row.order_ref, sessionId: row.session_id == null ? null : Number(row.session_id),
        stationId: row.station_id == null ? null : Number(row.station_id), status: row.status,
        backend: row.storage_backend, real: row.storage_backend === 'r2', objectKeyPrefix: row.object_key_prefix,
        partDurationMs: Number(row.part_duration_ms), codec: row.codec, width: row.width, height: row.height,
        totalParts: Number(row.total_parts), uploadedParts: Number(row.uploaded_parts), manifestSha256: row.manifest_sha256,
        failureReason: row.failure_reason, recordedAt: row.recorded_at, completedAt: row.completed_at,
        deliveredAt: row.delivered_at, retainUntil: row.retain_until, legalHold: row.legal_hold === true,
        purgedAt: row.purged_at || null,
        legalHoldBy: row.legal_hold_by, createdAt: row.created_at, ...extra
    };
}

async function syncSessionVideoStatus(client, video) {
    if (video.session_id == null) return;
    await client.query('UPDATE wms_pack_sessions SET video_status = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1',
        [Number(video.session_id), video.status]);
}

/** Begin recording for an order: create/reset the row, capture the presign prefix. */
async function startVideo(dbPool, { orderRef, sessionId = null, stationId = null, actor = 'system', codec = null, width = null, height = null, bitRateKbps = null, partDurationMs = 10000 } = {}) {
    const ref = identity.normalizeOrderRef(orderRef);
    const upload = storage.createUpload({ orderRef: ref, videoId: sessionId || 'pending' });
    return withTransaction(dbPool, async (client) => {
        const res = await client.query(
            `INSERT INTO wms_videos (order_ref, session_id, station_id, status, storage_backend, object_key_prefix, part_duration_ms, codec, width, height, bit_rate_kbps, recorded_at, created_by)
             VALUES ($1,$2,$3,'Recording',$4,$5,$6,$7,$8,$9,$10,CURRENT_TIMESTAMP,$11)
             ON CONFLICT (order_ref) DO UPDATE SET
                status = 'Recording', session_id = COALESCE(EXCLUDED.session_id, wms_videos.session_id),
                station_id = COALESCE(EXCLUDED.station_id, wms_videos.station_id),
                storage_backend = EXCLUDED.storage_backend, object_key_prefix = EXCLUDED.object_key_prefix,
                codec = COALESCE(EXCLUDED.codec, wms_videos.codec), recorded_at = CURRENT_TIMESTAMP,
                uploaded_parts = 0, failure_reason = NULL, completed_at = NULL, updated_at = CURRENT_TIMESTAMP
             RETURNING *`,
            [ref, sessionId == null ? null : Number(sessionId), stationId == null ? null : Number(stationId),
                upload.backend, upload.keyPrefix, Math.max(1000, Number(partDurationMs) || 10000),
                codec ? String(codec).slice(0, 64) : null, width || null, height || null, bitRateKbps || null, actorOf(actor)]
        );
        const video = res.rows[0];
        await syncSessionVideoStatus(client, video);
        await ledgerDb.writeAudit(client, { actor: actorOf(actor), action: 'wms.video.start', entity: 'video', entityKey: ref, detail: JSON.stringify({ backend: upload.backend }) });
        return { video: shapeVideo(video, { uploadId: upload.uploadId, real: upload.real }) };
    }).catch((err) => { if (err && err.code && String(err.code).startsWith('WMS_')) throw err; throw toWmsError(err, 'Could not start video'); });
}

async function findVideo(client, { videoId, orderRef }) {
    if (videoId) return (await client.query('SELECT * FROM wms_videos WHERE id = $1', [Number(videoId)])).rows[0];
    return (await client.query('SELECT * FROM wms_videos WHERE order_ref = $1', [identity.normalizeOrderRef(orderRef)])).rows[0];
}

/**
 * Register an uploaded part. Returns a presigned URL for the NEXT part when the
 * caller does not know it yet, so the recorder can stream part-by-part.
 */
async function uploadPart(dbPool, { videoId = null, orderRef = null, partNo, sha256, etag = null, sizeBytes = null, offsetMs = null, actor = 'system' } = {}) {
    if (!Number.isSafeInteger(Number(partNo)) || Number(partNo) < 1) throw createWmsError('WMS_INVALID_PART', 'Part number must be a positive whole number.', 422);
    return withTransaction(dbPool, async (client) => {
        const video = await findVideo(client, { videoId, orderRef });
        if (!video) throw createWmsError('WMS_VIDEO_NOT_STARTED', 'Start the packing video before uploading parts.', 409);
        if (!ADVANCE.has(video.status)) throw createWmsError('WMS_VIDEO_STATE', `A ${video.status} video cannot accept parts.`, 409);
        const accepted = storage.acceptPart({ sha256, sizeBytes, backend: video.storage_backend });
        const key = storage.objectKeyFor(video.order_ref, video.id, Number(partNo));
        await client.query(
            `INSERT INTO wms_video_parts (video_id, part_no, object_key, sha256, etag, size_bytes, offset_ms, uploaded_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,CURRENT_TIMESTAMP)
             ON CONFLICT (video_id, part_no) DO UPDATE SET
                sha256 = EXCLUDED.sha256, etag = COALESCE(EXCLUDED.etag, wms_video_parts.etag),
                size_bytes = EXCLUDED.size_bytes, offset_ms = EXCLUDED.offset_ms, uploaded_at = CURRENT_TIMESTAMP`,
            [Number(video.id), Number(partNo), key, accepted.sha256, etag ? String(etag).slice(0, 160) : null,
                accepted.sizeBytes, offsetMs == null ? null : Number(offsetMs)]
        );
        if (video.status === 'Recording') {
            await client.query("UPDATE wms_videos SET status = 'Uploading', updated_at = CURRENT_TIMESTAMP WHERE id = $1", [video.id]);
            await syncSessionVideoStatus(client, { ...video, status: 'Uploading' });
        }
        return { partNo: Number(partNo), verified: accepted.verified, real: video.storage_backend === 'r2', key };
    }).catch((err) => { if (err && err.code && String(err.code).startsWith('WMS_')) throw err; throw toWmsError(err, 'Part upload rejected'); });
}

/** Finalise: seal the manifest, mark Completed, start the (still-stopped) clock. */
async function completeVideo(dbPool, { videoId = null, orderRef = null, parts = [], actor = 'system' } = {}) {
    return withTransaction(dbPool, async (client) => {
        const video = await findVideo(client, { videoId, orderRef });
        if (!video) throw createWmsError('WMS_VIDEO_NOT_STARTED', 'No video to complete.', 409);
        const stored = (await client.query('SELECT part_no, etag, sha256 FROM wms_video_parts WHERE video_id = $1 ORDER BY part_no', [video.id])).rows;
        // completeUpload reads camelCase partNo; the stored rows are snake_case.
        // Normalise both sources to one shape so the contiguity check is correct.
        const merged = stored.length
            ? stored.map((p) => ({ partNo: Number(p.part_no), etag: p.etag, sha256: p.sha256 }))
            : (parts || []).map((p) => ({ partNo: Number(p.partNo), etag: p.etag, sha256: p.sha256 }));
        // §7 audit finding 4 (database layer): the source of truth for "a part was
        // uploaded" is wms_video_parts. A video may only reach Completed when it has
        // registered parts; a caller cannot seal an empty (or fabricated) manifest.
        // storage.completeUpload also rejects empties, so the two layers agree.
        if (!merged.length) {
            throw createWmsError('WMS_VIDEO_EMPTY_MANIFEST', 'No parts have been uploaded for this video, so it cannot be marked Completed.', 409);
        }
        const result = storage.completeUpload({ backend: video.storage_backend, parts: merged });
        const res = await client.query(
            `UPDATE wms_videos SET status = 'Completed', uploaded_parts = $2, total_parts = $2, manifest_sha256 = $3,
                    uploaded_at = CURRENT_TIMESTAMP, completed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
              WHERE id = $1 RETURNING *`,
            [Number(video.id), result.partCount, result.manifestSha256]
        );
        const done = res.rows[0];
        await syncSessionVideoStatus(client, done);
        await ledgerDb.writeAudit(client, { actor: actorOf(actor), action: 'wms.video.complete', entity: 'video', entityKey: done.order_ref, detail: JSON.stringify({ parts: result.partCount, backend: result.backend, real: result.real }) });
        return { video: shapeVideo(done), verified: result.backend === 'r2' ? true : 'mock' };
    }).catch((err) => { if (err && err.code && String(err.code).startsWith('WMS_')) throw err; throw toWmsError(err, 'Could not complete video'); });
}

async function failVideo(dbPool, { videoId = null, orderRef = null, reason = 'Upload failed', actor = 'system' } = {}) {
    return withTransaction(dbPool, async (client) => {
        const video = await findVideo(client, { videoId, orderRef });
        if (!video) throw createWmsError('WMS_VIDEO_NOT_STARTED', 'No video to fail.', 409);
        const res = await client.query(
            `UPDATE wms_videos SET status = 'Failed', failure_reason = $2, updated_at = CURRENT_TIMESTAMP
              WHERE id = $1 RETURNING *`, [Number(video.id), String(reason).slice(0, 255)]);
        const done = res.rows[0];
        await syncSessionVideoStatus(client, done);
        await ledgerDb.writeAudit(client, { actor: actorOf(actor), action: 'wms.video.failed', entity: 'video', entityKey: done.order_ref, detail: reason });
        return { video: shapeVideo(done) };
    }).catch((err) => { throw toWmsError(err, 'Could not fail video'); });
}

/**
 * Mark a delivery: starts the retention clock. Called when the customer receives
 * the parcel, NOT at pack time (§10.3). retain_until = delivered_at + retentionHours.
 */
async function markDelivered(dbPool, { orderRef, deliveredAt = new Date(), actor = 'system' } = {}) {
    const s = await settings.loadSettings(dbPool);
    const hours = Number(s.retention_hours) || 72;
    const when = deliveredAt instanceof Date ? deliveredAt : new Date(deliveredAt);
    const retain = new Date(when.getTime() + hours * 3600 * 1000);
    const ref = identity.normalizeOrderRef(orderRef);
    const client = await dbPool.connect();
    try {
        const res = await client.query(
            `UPDATE wms_videos SET delivered_at = $2, retain_until = $3, updated_at = CURRENT_TIMESTAMP
              WHERE order_ref = $1 RETURNING *`, [ref, when, retain]);
        const row = res.rows[0];
        if (!row) throw createWmsError('WMS_VIDEO_NOT_STARTED', 'No video for that order.', 404);
        return { video: shapeVideo(row), retentionHours: hours };
    } finally { client.release(); }
}

/** Legal hold overrides the purge; cleared only by someone with video.view (route). */
async function setLegalHold(dbPool, { orderRef, hold, actor = 'system', reason = null } = {}) {
    const ref = identity.normalizeOrderRef(orderRef);
    return withTransaction(dbPool, async (client) => {
        const res = await client.query(
            `UPDATE wms_videos SET legal_hold = $2, legal_hold_by = $3,
                    legal_hold_at = CASE WHEN $2 THEN CURRENT_TIMESTAMP ELSE legal_hold_at END,
                    updated_at = CURRENT_TIMESTAMP
              WHERE order_ref = $1 RETURNING *`, [ref, hold === true, actorOf(actor)]);
        const row = res.rows[0];
        if (!row) throw createWmsError('WMS_VIDEO_NOT_STARTED', 'No video for that order.', 404);
        await ledgerDb.writeAudit(client, { actor: actorOf(actor), action: hold ? 'wms.video.legal_hold' : 'wms.video.legal_hold_clear', entity: 'video', entityKey: ref, detail: reason ? String(reason).slice(0, 200) : null });
        return { video: shapeVideo(row) };
    }).catch((err) => { throw toWmsError(err, 'Could not change legal hold'); });
}

/**
 * A short-lived download URL, audited. The caller must hold video.view. There is
 * no public object and no long-lived URL: the signature expires within the
 * session and the act of fetching it is an audit row (§10.3, §19).
 */
async function presignView(dbPool, { orderRef, kind = 'view', actor = 'system', ip = null, expiresSec = 300 } = {}) {
    const ref = identity.normalizeOrderRef(orderRef);
    const client = await dbPool.connect();
    try {
        const video = (await client.query('SELECT * FROM wms_videos WHERE order_ref = $1', [ref])).rows[0];
        if (!video) throw createWmsError('WMS_VIDEO_NOT_STARTED', 'No video for that order.', 404);
        // Purged footage is gone; handing out a URL to a deleted object would be a
        // dead link dressed up as evidence (§10.3).
        if (video.purged_at) {
            throw createWmsError('WMS_VIDEO_PURGED', 'This footage passed its retention window and was purged by the schedule.', 410);
        }
        if (video.status !== 'Completed' && video.status !== 'ExceptionApproved') {
            throw createWmsError('WMS_VIDEO_NOT_READY', `A ${video.status} video is not playable.`, 409);
        }
        const signed = storage.presignDownload({ orderRef: ref, videoId: video.id, expiresSec });
        await ledgerDb.writeAudit(client, {
            actor: actorOf(actor), action: kind === 'download' ? 'wms.video.download' : 'wms.video.view',
            entity: 'video', entityKey: ref, detail: JSON.stringify({ backend: signed.backend, real: signed.real }), ip
        });
        return { url: signed.url, expiresAt: signed.expiresAt, real: signed.real, backend: signed.backend };
    } finally { client.release(); }
}

/**
 * Listing for the Videos screen. Same cursor contract as the shell's other
 * lists (§I.11 — `{rows, limit, nextCursor}`, which is what mountCursorList
 * reads); keyset on (created_at, id) so a growing feed never repeats or skips a
 * row, which OFFSET would do. `markers` counts the scans that carry a video
 * offset, i.e. the frames a reviewer can jump to (§10.2).
 */
async function listVideos(dbPool, { search = null, status = null, limit = 50, cursor = null } = {}) {
    const cap = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const cur = splitCursor(cursor);
    const params = [search ? `%${String(search).slice(0, 80)}%` : null, status ? String(status) : null,
        cur ? cur.ts : null, cur ? cur.id : null];
    params.push(cap);
    const client = await dbPool.connect();
    try {
        const res = await client.query(
            `SELECT v.*, (SELECT COUNT(*)::int FROM wms_pack_scans sc WHERE sc.session_id = v.session_id AND sc.offset_ms IS NOT NULL) AS markers
               FROM wms_videos v
              WHERE ($1::text IS NULL OR v.order_ref ILIKE $1)
                AND ($2::text IS NULL OR v.status = $2)
                AND ($3::timestamp IS NULL OR (v.created_at, v.id) < ($3, $4))
              ORDER BY v.created_at DESC, v.id DESC LIMIT $${params.length}`, params);
        const rows = (res.rows || []).map((r) => shapeVideo(r, { markers: Number(r.markers) }));
        const last = rows[rows.length - 1];
        return { rows, limit: cap, nextCursor: (rows.length === cap && last) ? `${new Date(last.createdAt).getTime()}:${last.id}` : null };
    } finally { client.release(); }
}

// Opaque "<epoch ms>:<id>" cursor; unparseable input means "first page".
function splitCursor(cursor) {
    if (cursor == null || cursor === '') return null;
    const m = /^(\d+):(\d+)$/.exec(String(cursor));
    if (!m) return null;
    return { ts: new Date(Number(m[1])), id: Number(m[2]) };
}

async function getVideo(dbPool, { orderRef }) {
    const client = await dbPool.connect();
    try {
        const video = (await client.query('SELECT * FROM wms_videos WHERE order_ref = $1', [identity.normalizeOrderRef(orderRef)])).rows[0];
        if (!video) throw createWmsError('WMS_VIDEO_NOT_STARTED', 'No video for that order.', 404);
        const parts = (await client.query('SELECT part_no, sha256, etag, size_bytes, offset_ms, uploaded_at FROM wms_video_parts WHERE video_id = $1 ORDER BY part_no', [video.id])).rows;
        const markers = (await client.query("SELECT offset_ms, sku_key, result FROM wms_pack_scans WHERE session_id = $1 AND offset_ms IS NOT NULL ORDER BY offset_ms", [video.session_id || -1])).rows;
        return { video: shapeVideo(video), parts, markers };
    } finally { client.release(); }
}

/**
 * The retention purge job (report + eligible list). Deletion itself lives in
 * purgeExpired() below, which only the §22 schedule calls.
 */
async function purgeEligible(dbPool, { now = new Date() } = {}) {
    const client = await dbPool.connect();
    try {
        const res = await client.query(
            `SELECT order_ref, retain_until FROM wms_videos
              WHERE legal_hold = FALSE AND purged_at IS NULL
                AND retain_until IS NOT NULL AND retain_until < $1
              ORDER BY retain_until`, [now]);
        return { eligible: (res.rows || []).map((r) => ({ orderRef: r.order_ref, retainUntil: r.retain_until })) };
    } finally { client.release(); }
}

/**
 * §22 "Failed-upload retry | every 5 min | re-drive interrupted multipart
 * uploads" — the read half of that job.
 *
 * What the server CAN and cannot re-drive: §10.2 puts the bytes on the wire from
 * the browser straight to R2, so a stalled upload has no server-side copy to
 * push. Re-driving therefore means (a) noticing that a recording stopped making
 * progress, (b) keeping the row resumable (the station asks for fresh presigned
 * part URLs on reload — nothing here has to be unblocked), and (c) telling a
 * supervisor, because §9.4 will not let that order complete without a video.
 * The exception row is the actionable half, and §9.6 already has the exact type
 * for it: "Video upload failure". This function only reports; jobs.js raises the
 * exception once per video so a five-minute cadence cannot spam the queue.
 *
 * A video is "interrupted" when it is still Recording/Uploading/Failed and has
 * not been touched for olderThanMinutes. Completed footage never appears here.
 */
async function interruptedUploads(dbPool, { now = new Date(), olderThanMinutes = 10, limit = 100 } = {}) {
    const window = Math.max(Number(olderThanMinutes) || 10, 1);
    const cutoff = new Date(now.getTime() - window * 60 * 1000);
    const cap = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const client = await dbPool.connect();
    try {
        const res = await client.query(
            `SELECT v.id, v.order_ref, v.session_id, v.station_id, v.status, v.uploaded_parts, v.total_parts,
                    v.failure_reason, v.updated_at,
                    EXISTS (SELECT 1 FROM wms_exceptions e
                             WHERE e.order_ref = v.order_ref AND e.type = 'Video upload failure'
                               AND e.status = 'Open') AS has_open_exception
               FROM wms_videos v
              WHERE v.status IN ('Recording','Uploading','Failed')
                AND v.updated_at < $1
              ORDER BY v.updated_at ASC
              LIMIT $2`, [cutoff, cap]);
        const rows = (res.rows || []).map((r) => ({
            id: Number(r.id), orderRef: r.order_ref,
            sessionId: r.session_id == null ? null : Number(r.session_id),
            stationId: r.station_id == null ? null : Number(r.station_id),
            status: r.status, uploadedParts: Number(r.uploaded_parts), totalParts: Number(r.total_parts),
            reason: r.failure_reason || null, stalledAt: r.updated_at,
            hasOpenException: r.has_open_exception === true
        }));
        return {
            windowMinutes: window,
            total: rows.length,
            failed: rows.filter((r) => r.status === 'Failed').length,
            awaitingException: rows.filter((r) => !r.hasOpenException).length,
            rows
        };
    } finally { client.release(); }
}

/**
 * The §22 hourly purge: destroy every object for footage whose retention clock
 * has run out, then tombstone the row so the audit trail still shows a video
 * existed. Nothing else can delete evidence — there is no route to this.
 *
 * Three guards, all re-checked inside the transaction so a hold set while the
 * job was running still wins:
 *   • legal_hold = TRUE              → never purged, whatever the clock says;
 *   • retain_until IS NULL           → never delivered (or an RTO awaiting
 *     restock), so the clock never started: never purged;
 *   • purged_at IS NOT NULL          → already done; the job is idempotent.
 *
 * A video whose object deletion fails keeps its rows untouched and is retried on
 * the next hourly run — a partial purge is never tombstoned as complete.
 */
async function purgeExpired(dbPool, { now = new Date(), limit = 50, fetchImpl = null, actor = 'scheduler' } = {}) {
    const cap = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const listClient = await dbPool.connect();
    let due = [];
    try {
        const res = await listClient.query(
            `SELECT id, order_ref FROM wms_videos
              WHERE legal_hold = FALSE AND purged_at IS NULL
                AND retain_until IS NOT NULL AND retain_until < $1
              ORDER BY retain_until LIMIT $2`, [now, cap]);
        due = res.rows || [];
    } finally { listClient.release(); }

    const out = { scanned: due.length, purged: 0, skipped: 0, failed: 0, objects: 0, orders: [] };
    for (const v of due) {
        try {
            const result = await withTransaction(dbPool, async (client) => {
                const row = (await client.query(
                    'SELECT legal_hold, purged_at, retain_until, storage_backend, object_key_prefix FROM wms_videos WHERE id = $1 FOR UPDATE',
                    [Number(v.id)])).rows[0];
                if (!row || row.legal_hold === true || row.purged_at) return { skipped: true };
                // §7 audit finding 5: re-read retain_until UNDER the lock. The list
                // pass above ran without one, so a markDelivered that extended this
                // video's retention after listing (an RTO restock, a late delivery)
                // must not be purged on the strength of a stale due-check. Only purge
                // if the clock still reads expired against the same `now`.
                if (!row.retain_until || new Date(row.retain_until) >= now) return { skipped: true };
                const parts = (await client.query(
                    'SELECT object_key FROM wms_video_parts WHERE video_id = $1 AND object_key IS NOT NULL ORDER BY part_no',
                    [Number(v.id)])).rows;
                const keys = parts.map((p) => p.object_key);
                // The assembled object lives at the prefix (§10.2), not just the parts.
                if (row.object_key_prefix) keys.push(`${row.object_key_prefix}/video.webm`);
                let real = 0;
                for (const key of keys) {
                    const del = await storage.deleteObject({ key, backend: row.storage_backend, fetchImpl });
                    if (del.real) real += 1;
                }
                await client.query('DELETE FROM wms_video_parts WHERE video_id = $1', [Number(v.id)]);
                await client.query(
                    "UPDATE wms_videos SET purged_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $1",
                    [Number(v.id)]);
                await ledgerDb.writeAudit(client, {
                    actor: actorOf(actor), action: 'wms.video.purge', entity: 'video', entityKey: row.order_ref || v.order_ref,
                    detail: JSON.stringify({ objects: keys.length, backend: row.storage_backend, real: row.storage_backend === 'r2' })
                });
                return { skipped: false, objects: keys.length, real };
            });
            if (result && result.skipped) { out.skipped += 1; continue; }
            out.purged += 1;
            out.objects += (result && result.objects) || 0;
            out.orders.push(v.order_ref);
        } catch (_err) {
            // Rows stay as they were, so the next run retries this video.
            out.failed += 1;
        }
    }
    return out;
}

module.exports = {
    VIDEO_STATES,
    startVideo,
    uploadPart,
    completeVideo,
    failVideo,
    markDelivered,
    setLegalHold,
    presignView,
    listVideos,
    getVideo,
    purgeEligible,
    interruptedUploads,
    purgeExpired
};
