'use strict';

/**
 * WMS Phase 6 — Integrations status (§14 Admin, §19).
 *
 * Reports the TRUTH about each external connection. It distinguishes three
 * states and never collapses the first into the second:
 *   not_configured      the credentials are absent from the environment
 *   credentials_present the required environment variables are all set
 *   live_verified       an optional injected probe actually reached the service
 *
 * By default there is NO probe, so nothing here ever claims a live handshake it
 * did not perform — an integration with credentials reports
 * "credentials_present (not live-verified)", which is honest. A real probe can be
 * injected per integration for a staging check; it must fail closed and is never
 * faked. R2 uses the storage adapter's own status so a mock backend is loud.
 *
 * Credentials are read from process.env only and are never returned or logged —
 * only a boolean "is it set" per key.
 */

const videoStorage = require('./videoStorage');

function present(name) {
    const v = process.env[name];
    return typeof v === 'string' && v.trim() !== '';
}
function allPresent(names) { return names.every(present); }

function describe(name, keys, { note }) {
    const configured = allPresent(keys);
    return {
        name,
        requiredEnv: keys,
        missingEnv: keys.filter((k) => !present(k)),
        configured,
        state: configured ? 'credentials_present' : 'not_configured',
        liveVerified: false, // never asserted without a probe
        note
    };
}

/**
 * @param {object} [opts.probes] optional { name: async fn => {ok, detail} } for a
 *        real staging check. A probe that throws is reported as failed, never as
 *        a success. Absent a probe the state stays credentials_present.
 */
async function integrationStatus(dbPool, { probes = null } = {}) {
    const rows = [
        describe('Shopify', ['SHOPIFY_SHOP_URL', 'SHOPIFY_ACCESS_TOKEN'],
            { note: 'Storefront order + inventory sync. Credentials presence only unless a probe is supplied.' }),
        describe('Zoho Books', ['ZOHO_CLIENT_ID', 'ZOHO_CLIENT_SECRET', 'ZOHO_REFRESH_TOKEN'],
            { note: 'Invoicing / credit notes. OAuth tokens are environment-only, never stored in wms_settings.' }),
        describe('Shiprocket', ['SHIPROCKET_EMAIL', 'SHIPROCKET_PASSWORD'],
            { note: 'Courier aggregation.' }),
        describe('Delhivery', ['DELHIVERY_API_KEY'],
            { note: 'Direct courier label + tracking.' }),
        describe('Ekart', ['EKART_CLIENT_ID', 'EKART_PASSWORD'],
            { note: 'Flipkart logistics.' })
    ];

    // Packing-video storage reflects the adapter's real selection + config.
    const r2 = videoStorage.status();
    rows.push({
        name: 'Cloudflare R2 (video)',
        requiredEnv: r2.backend === 'r2' ? ['WMS_R2_ACCOUNT_ID', 'WMS_R2_BUCKET', 'WMS_R2_ACCESS_KEY_ID', 'WMS_R2_SECRET_ACCESS_KEY'] : [],
        missingEnv: r2.missingEnv,
        configured: r2.configured,
        state: r2.backend === 'mock' ? 'mock_backend' : (r2.configured ? 'credentials_present' : 'not_configured'),
        liveVerified: false,
        backend: r2.backend,
        real: r2.real,
        note: r2.note
    });

    if (probes) {
        for (const row of rows) {
            const probe = probes[row.name];
            if (typeof probe !== 'function') continue;
            try {
                const result = await probe();
                if (result && result.ok === true) {
                    row.state = 'live_verified';
                    row.liveVerified = true;
                    row.detail = String(result.detail || '').slice(0, 200);
                } else {
                    row.state = 'probe_failed';
                    row.detail = String((result && result.detail) || 'probe failed').slice(0, 200);
                }
            } catch (err) {
                row.state = 'probe_failed';
                row.detail = String((err && err.message) || err).slice(0, 200);
            }
            row.probedAt = new Date().toISOString();
        }
    }

    return { checkedAt: new Date().toISOString(), items: rows };
}

module.exports = { integrationStatus };
