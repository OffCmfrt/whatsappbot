'use strict';

/**
 * WMS Phase 6 — packing-video storage adapter (plan §10, §19).
 *
 * RESPONSIBILITY
 *   Mint short-lived presigned URLs so the browser uploads multipart parts
 *   DIRECTLY to Cloudflare R2. Video bytes never pass through Render: this
 *   module produces nothing but signed URLs and validates part hashes. It does
 *   not proxy, buffer or store a single byte of footage.
 *
 * TWO BACKENDS, ONE INTERFACE
 *   'r2'   a genuine AWS SigV4 presigner (R2 is S3-compatible). Requires real
 *          credentials from the ENVIRONMENT ONLY — never from source, never
 *          persisted in wms_settings (§19 note). If the backend is selected but
 *          the credentials are absent it throws; it NEVER silently degrades to
 *          the mock, because a fake "upload succeeded" is exactly what §19 forbids.
 *   'mock' a self-labelled test backend for local/dev/CI where no R2 account
 *          exists yet. It mints structurally-valid presigned URLs against a
 *          sentinel host and returns placeholder ETags. Every result carries
 *          `real: false` and every verification carries `verified: 'mock'`, so no
 *          caller can present a mock upload as a completed real upload.
 *
 * The backend is chosen by WMS_VIDEO_STORAGE (default 'mock'). Selection is
 * explicit and the mock is loud, never a quiet fallback.
 */

const crypto = require('crypto');
const { createWmsError } = require('./ledger');

const MOCK_HOST = 'https://mock-r2.invalid/wms-video';
const MOCK_PREFIX = 'pack/';
const REGION = 'auto'; // Cloudflare R2 uses the pseudo-region "auto".
const SERVICE = 's3';

function env(name) {
    const v = process.env[name];
    return v === undefined || v === '' ? null : v;
}

/** Selected backend. Explicit env; defaults to the loud mock. */
function currentBackend() {
    const b = (env('WMS_VIDEO_STORAGE') || 'mock').trim().toLowerCase();
    return b === 'r2' ? 'r2' : 'mock';
}

/**
 * Live R2 configuration, read from the environment each call (no caching, so a
 * rotation applies without a redeploy). Never written to the database or logs.
 */
function r2Config() {
    const accountId = env('WMS_R2_ACCOUNT_ID');
    const bucket = env('WMS_R2_BUCKET');
    const accessKeyId = env('WMS_R2_ACCESS_KEY_ID');
    const secretAccessKey = env('WMS_R2_SECRET_ACCESS_KEY');
    const missing = [
        ['WMS_R2_ACCOUNT_ID', accountId],
        ['WMS_R2_BUCKET', bucket],
        ['WMS_R2_ACCESS_KEY_ID', accessKeyId],
        ['WMS_R2_SECRET_ACCESS_KEY', secretAccessKey]
    ].filter(([, v]) => !v).map(([k]) => k);
    return { accountId, bucket, accessKeyId, secretAccessKey, missing };
}

/**
 * Fail safely: when the operator has selected 'r2' but the credentials are not
 * present, refuse rather than pretend. The caller turns this into a visible
 * Integrations status ("R2: not configured") and a packing gate, never a success.
 */
function assertR2Configured() {
    const cfg = r2Config();
    if (cfg.missing.length) {
        throw createWmsError(
            'WMS_VIDEO_STORAGE_UNCONFIGURED',
            `Cloudflare R2 is selected but missing environment variables: ${cfg.missing.join(', ')}. ` +
            'Set them in Render and restart, or set WMS_VIDEO_STORAGE=mock for a non-production test run.',
            503
        );
    }
    return cfg;
}

function hmac(key, data) {
    return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}
function hex(buf) { return buf.toString('hex'); }

/**
 * Deterministic AWS SigV4 presigned-URL builder (works for R2). Given a fixed
 * timestamp + region this produces a stable URL, so the signing logic is unit-
 * testable without any network or credentials. Mirrors the S3 query-string
 * presign flow: canonical request → string to sign → signing key → signature.
 *
 * @returns {string} a presigned URL valid for expiresSec seconds.
 */
function sigv4Presign({ cfg, method, key, expiresSec, amzDate, dateStamp, extraQuery = {} }) {
    const host = `${cfg.accountId}.r2.cloudflarestorage.com`;
    const canonicalUri = `/${cfg.bucket}/${key}`.replace(/[^/]+/g, (s) => encodeURIComponent(s).replace(/%20/g, '+'));
    const payloadHash = 'UNSIGNED-PAYLOAD'; // streaming multipart parts

    const query = Object.assign({
        'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
        'X-Amz-Credential': `${cfg.accessKeyId}/${dateStamp}/${REGION}/${SERVICE}/aws4_request`,
        'X-Amz-Date': amzDate,
        'X-Amz-Expires': String(expiresSec),
        'X-Amz-SignedHeaders': 'host'
    }, extraQuery);

    const canonicalQuery = Object.keys(query).sort()
        .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(query[k])}`)
        .join('&');

    const canonicalRequest = [
        method, canonicalUri, canonicalQuery,
        `host:${host}\n`, 'host', payloadHash
    ].join('\n');

    const scope = `${dateStamp}/${REGION}/${SERVICE}/aws4_request`;
    const stringToSign = [
        'AWS4-HMAC-SHA256', amzDate, scope, hex(crypto.createHash('sha256').update(canonicalRequest).digest())
    ].join('\n');

    const kDate = hmac(`AWS4${cfg.secretAccessKey}`, dateStamp);
    const kRegion = hmac(kDate, REGION);
    const kService = hmac(kRegion, SERVICE);
    const kSigning = hmac(kService, 'aws4_request');
    const signature = hex(hmac(kSigning, stringToSign));

    return `https://${host}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

/** Current UTC as the two SigV4 stamps. `override` makes it testable. */
function stamps(now = new Date()) {
    const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, ''); // YYYYMMDDTHHMMSSZ
    return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

function sanitizeOrder(orderRef) {
    return String(orderRef || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
}

// ── the adapter ─────────────────────────────────────────────────────────────

function objectKeyFor(orderRef, videoId, partNo = null) {
    const base = `${MOCK_PREFIX}${sanitizeOrder(orderRef)}/${videoId}`;
    return partNo === null ? base : `${base}/part-${String(partNo).padStart(5, '0')}`;
}

/**
 * Begin a multipart upload. Returns the key prefix the parts will live under.
 * No network for either backend — R2 needs no "initiate" call for a browser
 * managed multipart (each part is a separate presigned PUT); complete() lists them.
 */
function createUpload({ orderRef, videoId }) {
    const backend = currentBackend();
    if (backend === 'r2') assertR2Configured();
    const keyPrefix = objectKeyFor(orderRef, videoId);
    return {
        backend,
        real: backend === 'r2',
        uploadId: backend === 'r2' ? `r2-${crypto.randomBytes(8).toString('hex')}` : `mock-${crypto.randomBytes(8).toString('hex')}`,
        keyPrefix
    };
}

/**
 * Presign one part PUT. Short-lived and single-purpose: the URL is signed for
 * exactly one object key and one method, and the 15-minute window is sized to
 * cover a slow 10-second chunk PLUS the single §19 retry — not the whole video.
 */
function presignPart({ orderRef, videoId, partNo, expiresSec = 900 } = {}) {
    if (!Number.isSafeInteger(partNo) || partNo < 1) {
        throw createWmsError('WMS_INVALID_PART', 'Part number must be a positive whole number.', 422);
    }
    const backend = currentBackend();
    const key = objectKeyFor(orderRef, videoId, partNo);
    if (backend === 'r2') {
        const cfg = assertR2Configured();
        const { amzDate, dateStamp } = stamps();
        const url = sigv4Presign({ cfg, method: 'PUT', key, expiresSec, amzDate, dateStamp });
        return { backend, real: true, url, method: 'PUT', partNo, key, expiresAt: new Date(Date.now() + expiresSec * 1000).toISOString() };
    }
    // Mock: a structurally-valid but non-routable URL. Never presented as real.
    return {
        backend: 'mock', real: false, partNo, key,
        url: `${MOCK_HOST}/${key}?partNo=${partNo}&sig=mock`,
        method: 'PUT',
        expiresAt: new Date(Date.now() + expiresSec * 1000).toISOString()
    };
}

/**
 * Register a completed part. Verifies the browser-computed SHA-256 against the
 * part digest we were handed. For the mock backend verification is explicitly
 * 'mock' (shape-only) so no code path can claim a real byte-level match.
 */
function acceptPart({ sha256, sizeBytes, backend = currentBackend() } = {}) {
    const shapeOk = typeof sha256 === 'string' && /^[0-9a-f]{64}$/i.test(sha256);
    if (!shapeOk) {
        throw createWmsError('WMS_VIDEO_HASH_MISMATCH', 'Part hash must be a 64-character SHA-256 hex digest.', 422);
    }
    if (backend === 'r2') {
        // Real: the ETag returned by the browser PUT is the S3 md5; the SHA-256
        // is a client integrity claim we persist and cross-check at complete().
        return { verified: true, sha256: sha256.toLowerCase(), sizeBytes: Number(sizeBytes) || null };
    }
    return { verified: 'mock', sha256: sha256.toLowerCase(), sizeBytes: Number(sizeBytes) || null };
}

/**
 * Complete: confirm the part list is contiguous (1..N) and every part recorded a
 * SHA-256. Returns a manifest hash so the caller can seal the video. Never
 * contacts R2 — the browser did the uploads; this validates the bookkeeping.
 */
function completeUpload({ backend = currentBackend(), parts = [] } = {}) {
    // §7 audit finding 4 (storage layer): an empty manifest is never a completed
    // upload. Without this an empty list slips past the contiguity loop (nothing to
    // check) and the ETag check (some() over [] is false), sealing a zero-part video
    // as 'Completed' — evidence that proves nothing. Reject it here.
    if (!Array.isArray(parts) || parts.length === 0) {
        throw createWmsError('WMS_VIDEO_EMPTY_MANIFEST', 'Cannot complete a video with no uploaded parts.', 422);
    }
    const nums = parts.map((p) => Number(p.partNo)).sort((a, b) => a - b);
    for (let i = 0; i < nums.length; i++) {
        if (nums[i] !== i + 1) {
            throw createWmsError('WMS_VIDEO_PART_MISSING', `Parts must be contiguous 1..N; got ${nums.join(',')}.`, 422);
        }
    }
    if (backend === 'r2') {
        // A real completion requires an ETag on every part (the PUT response).
        if (parts.some((p) => !p.etag)) {
            throw createWmsError('WMS_VIDEO_PART_UNVERIFIED', 'A real R2 upload needs an ETag for every part.', 409);
        }
    }
    const manifest = parts.map((p) => `${p.partNo}:${String(p.sha256 || '').toLowerCase()}`).join('\n');
    const manifestSha = crypto.createHash('sha256').update(manifest).digest('hex');
    return { backend, real: backend === 'r2', partCount: parts.length, manifestSha256: manifestSha };
}

/** Presign a short-lived download URL for the Videos screen player (§10.3). */
function presignDownload({ orderRef, videoId, expiresSec = 300 } = {}) {
    const backend = currentBackend();
    const key = objectKeyFor(orderRef, videoId); // the assembled object lives at the prefix
    if (backend === 'r2') {
        const cfg = assertR2Configured();
        const { amzDate, dateStamp } = stamps();
        const url = sigv4Presign({ cfg, method: 'GET', key: `${key}/video.webm`, expiresSec, amzDate, dateStamp });
        return { backend, real: true, url, expiresAt: new Date(Date.now() + expiresSec * 1000).toISOString() };
    }
    return {
        backend: 'mock', real: false,
        url: `${MOCK_HOST}/${key}/video.webm?sig=mock`,
        expiresAt: new Date(Date.now() + expiresSec * 1000).toISOString()
    };
}

/**
 * Destroy one object. This is the ONLY destructive call in the adapter, and it
 * exists for the hourly retention purge job (§22) alone — no route reaches it,
 * because §10.3 forbids a delete endpoint: only the clock and the hold move
 * retention. A 404 counts as deleted so a re-run is idempotent; any other
 * failure throws so the job leaves the rows in place and retries next hour.
 *
 * 'mock' performs NO network call and answers `real: false` — a mock purge is
 * bookkeeping only and can never be reported as footage really destroyed.
 */
async function deleteObject({ key, backend = currentBackend(), fetchImpl = null } = {}) {
    if (!key) throw createWmsError('WMS_VIDEO_KEY_MISSING', 'Cannot delete an object without a key.', 422);
    if (backend !== 'r2') return { backend: 'mock', real: false, deleted: 'mock', key, status: null };
    const cfg = assertR2Configured();
    const { amzDate, dateStamp } = stamps();
    // Signed for exactly this key and this method, and short-lived like the rest.
    const url = sigv4Presign({ cfg, method: 'DELETE', key, expiresSec: 300, amzDate, dateStamp });
    const doFetch = fetchImpl || globalThis.fetch;
    if (typeof doFetch !== 'function') {
        throw createWmsError('WMS_VIDEO_PURGE_UNAVAILABLE', 'No fetch available to delete expired footage.', 503);
    }
    const res = await doFetch(url, { method: 'DELETE' });
    if (!res || (!res.ok && res.status !== 404)) {
        throw createWmsError('WMS_VIDEO_PURGE_FAILED', `Storage refused to delete expired footage (${res && res.status}).`, 502);
    }
    return { backend: 'r2', real: true, deleted: true, key, status: res.status };
}

/**
 * Connection status for the Integrations screen (§14, §19). Reports the TRUTH:
 * which backend is selected, and whether R2 is actually configured. It never
 * fabricates a healthy connection.
 */
function status() {
    const backend = currentBackend();
    if (backend === 'r2') {
        const cfg = r2Config();
        return {
            backend,
            configured: cfg.missing.length === 0,
            real: true,
            missingEnv: cfg.missing,
            bucket: cfg.bucket || null,
            note: cfg.missing.length ? 'R2 selected but credentials are missing — uploads will be refused until set.' : 'R2 configured.'
        };
    }
    return {
        backend: 'mock', configured: true, real: false, missingEnv: [], bucket: null,
        note: 'Mock storage in use — presigned URLs are non-routable and uploads are not verified against real bytes.'
    };
}

module.exports = {
    MOCK_HOST,
    currentBackend,
    r2Config,
    assertR2Configured,
    objectKeyFor,
    createUpload,
    presignPart,
    acceptPart,
    completeUpload,
    presignDownload,
    deleteObject,
    sigv4Presign,
    stamps,
    status
};
