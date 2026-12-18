
'use strict';

/**
 * WMS Phase 1 — settings and production flags.
 *
 * Both flags fail CLOSED. If wms_settings is missing, unreachable or holds an
 * unparseable value, the answer is `false` and the ledger refuses writes. A
 * schema problem must never be a reason to start writing to live stock.
 *
 * A short in-process cache keeps a 3-second polling screen from turning into a
 * query per request; env vars override the table so a single deploy can be
 * pinned without a SQL edit.
 */

const { createWmsError } = require('./ledger');

const CACHE_TTL_MS = 15000;

const DEFAULTS = Object.freeze({
    wms_ledger_enabled: false,
    wms_mirror_enabled: false,
    default_buffer: 2,
    scan_debounce_ms: 800,
    idle_minutes: 10,
    heartbeat_seconds: 15,
    retention_hours: 72,
    lead_time_days: 8,
    review_days: 7,
    safety_z: 1.65,
    sigma_window_days: 60,
    // Phase 6 packing gates (§18). require_video drives the §9.4 completion
    // gate; count_mode defers reservations while a physical count runs.
    require_video: true,
    count_mode: false,
    // §9.6 asks for the supervisor's email as well as their PIN. hub_operators
    // has no email column, so it is captured in the WMS-owned
    // hub_operators.wms_contact_email. Off by default: approvals keep working on
    // PIN alone until every supervisor has saved one, then it is switched on.
    supervisor_email_required: false,
    // §9.7 short-order queue. Off by default and fail-closed: with it off,
    // reserveOrder still returns its 409 shortage and NOTHING is written to the
    // WMS-owned projection or replayed. Turn on only once the order feed is live.
    wms_short_orders_enabled: false
});

const BOOLEAN_KEYS = new Set(['wms_ledger_enabled', 'wms_mirror_enabled', 'require_video', 'count_mode', 'supervisor_email_required', 'wms_short_orders_enabled']);

let cache = { at: 0, values: null };

function toTyped(kind, raw) {
    if (raw === null || raw === undefined) return undefined;
    if (kind === 'boolean') return String(raw).trim().toLowerCase() === 'true';
    if (kind === 'number') {
        const n = Number(raw);
        return Number.isFinite(n) ? n : undefined;
    }
    if (kind === 'json') {
        try { return JSON.parse(raw); } catch (_) { return undefined; }
    }
    return String(raw);
}

function envOverride(key) {
    const envName = `WMS_${String(key).toUpperCase()}`;
    if (Object.prototype.hasOwnProperty.call(process.env, envName) && process.env[envName] !== '') {
        return process.env[envName];
    }
    return undefined;
}

/** Force the next read to hit the database (used by tests and by saves). */
function invalidateSettingsCache() {
    cache = { at: 0, values: null };
}

/**
 * §22 health: is the settings read served from memory or from a fresh query?
 * `warm` means a screen polling every few seconds is not costing one query per
 * request; `cold` means the next read hits the database (first call after boot,
 * or the TTL has expired). Reports the cache truthfully without forcing a query.
 */
function cacheState() {
    if (!cache.values) return 'cold';
    return Date.now() - cache.at < CACHE_TTL_MS ? 'warm' : 'stale';
}

async function loadSettings(dbPool, { fresh = false } = {}) {
    const now = Date.now();
    if (!fresh && cache.values && now - cache.at < CACHE_TTL_MS) return cache.values;

    const values = { ...DEFAULTS };
    try {
        const client = await dbPool.connect();
        let rows = [];
        try {
            const res = await client.query('SELECT key, value, kind FROM wms_settings');
            rows = res.rows || [];
        } finally {
            client.release();
        }
        for (const row of rows) {
            const typed = toTyped(row.kind, row.value);
            if (typed !== undefined) values[row.key] = typed;
        }
    } catch (err) {
        // Missing table or a transient pool failure: keep the safe defaults.
        // Log once per cache window so a broken schema is visible but not noisy.
        if (now - cache.at > CACHE_TTL_MS) {
            console.warn('⚠️ WMS settings unavailable, using safe defaults:', err.message);
        }
    }

    for (const key of Object.keys(DEFAULTS)) {
        const fromEnv = envOverride(key);
        if (fromEnv !== undefined) {
            const typed = toTyped(BOOLEAN_KEYS.has(key) ? 'boolean' : (typeof DEFAULTS[key] === 'number' ? 'number' : 'string'), fromEnv);
            if (typed !== undefined) values[key] = typed;
        }
    }

    cache = { at: now, values };
    return values;
}

async function isLedgerEnabled(dbPool) {
    const s = await loadSettings(dbPool);
    return s.wms_ledger_enabled === true;
}

async function isMirrorEnabled(dbPool) {
    const s = await loadSettings(dbPool);
    // Mirroring without a live ledger would write a number derived from an
    // empty balance table — refuse that combination outright.
    return s.wms_mirror_enabled === true && s.wms_ledger_enabled === true;
}

/**
 * §9.7 short-order queue. Fail-closed like every other flag: if wms_settings is
 * unreachable the default (false) wins and nothing is projected or replayed.
 */
async function isShortOrdersEnabled(dbPool) {
    const s = await loadSettings(dbPool);
    return s.wms_short_orders_enabled === true;
}

async function setSetting(dbPool, { key, value, kind, label, hint, actor = 'system', ip = null }) {
    if (typeof key !== 'string' || !key.trim() || key.length > 48) {
        throw createWmsError('WMS_INVALID_SETTING', 'Setting key must be 1-48 characters.', 422);
    }
    const allowedKinds = ['number', 'boolean', 'string', 'json'];
    const resolvedKind = allowedKinds.includes(kind)
        ? kind
        : (BOOLEAN_KEYS.has(key) ? 'boolean' : (typeof DEFAULTS[key] === 'number' ? 'number' : 'string'));

    const normalised = resolvedKind === 'boolean'
        ? String(value === true || String(value).trim().toLowerCase() === 'true')
        : String(value);

    if (resolvedKind === 'number' && !Number.isFinite(Number(normalised))) {
        throw createWmsError('WMS_INVALID_SETTING', `"${key}" must be a number.`, 422);
    }
    if (resolvedKind === 'number' && Number(normalised) < 0) {
        throw createWmsError('WMS_INVALID_SETTING', `"${key}" must not be negative.`, 422);
    }
    if (key === 'sigma_window_days' && Number(normalised) < 7) {
        throw createWmsError('WMS_INVALID_SETTING', 'Demand window must be at least 7 days.', 422);
    }

    const { withTransaction } = require('./wmsDb');
    const result = await withTransaction(dbPool, async (client) => {
        const res = await client.query(
            `INSERT INTO wms_settings (key, value, kind, label, hint, updated_at, updated_by)
             VALUES ($1,$2,$3,$4,$5,CURRENT_TIMESTAMP,$6)
             ON CONFLICT (key) DO UPDATE SET
                value = EXCLUDED.value,
                kind = EXCLUDED.kind,
                label = COALESCE(EXCLUDED.label, wms_settings.label),
                hint  = COALESCE(EXCLUDED.hint, wms_settings.hint),
                updated_at = CURRENT_TIMESTAMP,
                updated_by = EXCLUDED.updated_by
             RETURNING key, value, kind`,
            [key.trim(), normalised, resolvedKind, label || null, hint || null, String(actor).slice(0, 120)]
        );
        await client.query(
            `INSERT INTO wms_audit (actor, action, entity, entity_key, detail, ip)
             VALUES ($1, 'wms.setting.update', 'setting', $2, $3, $4)`,
            [String(actor).slice(0, 120), key.trim(), `${resolvedKind} = ${normalised}`,
                ip ? String(ip).slice(0, 45) : null]
        );
        return res.rows[0];
    });

    invalidateSettingsCache();
    return result;
}

module.exports = {
    DEFAULTS,
    BOOLEAN_KEYS,
    CACHE_TTL_MS,
    loadSettings,
    isLedgerEnabled,
    isMirrorEnabled,
    isShortOrdersEnabled,
    setSetting,
    invalidateSettingsCache,
    cacheState,
    toTyped
};
