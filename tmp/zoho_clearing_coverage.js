/**
 * zoho_clearing_coverage.js — does the clearing map actually cover the orders
 * this middleware records, and what rail do the "Gokwik" orders settle on?
 *
 * Read-only: Supabase only, zero Zoho calls. Classification uses the production
 * resolver and the production COD test (clearing.COD_TEXT) — an inline
 * /\b(cod|cash)\b/ here once mislabelled "cash_on_delivery" as prepaid, because
 * \b does not hold before an underscore.
 *
 * Usage: node tmp/zoho_clearing_coverage.js [rows]
 */
require('dotenv').config();

const { dbAdapter } = require('../src/database/db');
const clearing = require('../src/services/zohoClearingService');

const LIMIT = parseInt(process.argv[2] || '1500', 10);
const RAIL = /ease\s*-?\s*buzz|razor\s*-?\s*pay|payu|cashfree|paytm|gokwik|boss|stripe|billdesk|sbipay|worldpay/i;

/** Every path in the payload whose key or value names a payment processor. */
function findRailPaths(node, path = '', hits = [], depth = 0) {
    if (depth > 6 || !node || typeof node !== 'object') return hits;
    for (const [key, value] of Object.entries(node)) {
        const here = path ? `${path}.${key}` : key;
        if (typeof value === 'string' && RAIL.test(value)) hits.push(`${here}=${value}`);
        else if (value && typeof value === 'object') findRailPaths(value, here, hits, depth + 1);
    }
    return hits;
}

(async () => {
    const rows = await dbAdapter.query(
        `SELECT shopify_order_id, status, original_payload
           FROM zoho_sync_log
          ORDER BY created_at DESC
          LIMIT ${LIMIT}`
    );
    console.log(`\nscanning the last ${rows.length} synced orders`);

    const gatewayFreq = new Map();
    const orders = [];
    for (const row of rows) {
        let payload = row.original_payload;
        try { if (typeof payload === 'string') payload = JSON.parse(payload); } catch (e) { payload = {}; }
        payload = payload || {};
        const text = clearing.orderGatewayText(payload) || '(none)';
        gatewayFreq.set(text, (gatewayFreq.get(text) || 0) + 1);
        orders.push({ id: row.shopify_order_id, text, payload });
    }

    console.log('\n── gateway strings on file ──');
    for (const [g, n] of [...gatewayFreq].sort((a, b) => b[1] - a[1])) {
        console.log(`   ${String(n).padStart(5)}  ${g}`);
    }

    // One query for every COD booking platform rather than one per order.
    const codIds = orders.filter(o => clearing.COD_TEXT.test(o.text)).map(o => String(o.id).replace(/^#/, ''));
    const carrierByOrder = new Map();
    if (codIds.length) {
        const marks = codIds.map(() => '?').join(',');
        const shipRows = await dbAdapter.query(
            `SELECT REGEXP_REPLACE(order_id, '^#', '') AS oid, carrier,
                    COALESCE(delivered_at, updated_at, created_at) AS at
               FROM shipments
              WHERE REGEXP_REPLACE(order_id, '^#', '') IN (${marks}) AND carrier IS NOT NULL AND carrier <> ''`,
            codIds
        );
        for (const s of shipRows) {
            const prev = carrierByOrder.get(s.oid);
            if (!prev || new Date(s.at) > new Date(prev.at)) carrierByOrder.set(s.oid, s);
        }
    }

    const outcome = new Map();
    const unmapped = new Map();
    let prepaid = 0, cod = 0;
    for (const o of orders) {
        const isCod = clearing.COD_TEXT.test(o.text);
        let hit, axis;
        if (isCod) {
            cod++;
            const carrier = carrierByOrder.get(String(o.id).replace(/^#/, ''))?.carrier || '';
            axis = `carrier:${carrier || '(no shipment row)'}`;
            hit = clearing.resolveClearingAccount({ mode: 'cod', carrier, gateway: o.text });
        } else {
            prepaid++;
            axis = 'gateway';
            hit = clearing.resolveClearingAccount({ mode: 'prepaid', gateway: o.text });
        }
        const key = hit ? `${isCod ? 'COD' : 'PREPAID'} → ${hit.label}` : `${isCod ? 'COD' : 'PREPAID'} → UNMAPPED`;
        outcome.set(key, (outcome.get(key) || 0) + 1);
        if (!hit) {
            const label = `${isCod ? 'COD' : 'PREPAID'} "${o.text}" ${axis}`;
            unmapped.set(label, (unmapped.get(label) || 0) + 1);
        }
    }

    console.log(`\n── where those payments would be deposited (${prepaid} prepaid, ${cod} COD) ──`);
    for (const [k, v] of [...outcome].sort((a, b) => b[1] - a[1])) {
        console.log(`   ${String(v).padStart(5)}  ${k}  (${((v / (prepaid + cod)) * 100).toFixed(0)}%)`);
    }
    if (unmapped.size) {
        console.log('\n── still Undeposited Funds ──');
        for (const [k, v] of [...unmapped].sort((a, b) => b[1] - a[1]).slice(0, 15)) {
            console.log(`   ${String(v).padStart(5)}  ${k}`);
        }
    }

    // Are the COD misses just orders that have not been booked yet (the live
    // path resolves the platform at delivery), or shipped parcels whose carrier
    // column is empty / unmapped? Different problem, different fix.
    const missIds = orders
        .filter(o => clearing.COD_TEXT.test(o.text))
        .filter(o => !carrierByOrder.get(String(o.id).replace(/^#/, '')))
        .map(o => String(o.id).replace(/^#/, ''));
    if (missIds.length) {
        const marks = missIds.map(() => '?').join(',');
        // Column is `status`; shipments has no shipment_status. Thrown here on
        // purpose — a swallowed error would look like "no rows" below.
        const anyRow = await dbAdapter.query(
            `SELECT REGEXP_REPLACE(order_id, '^#', '') AS oid, carrier, courier_name, status, payment_mode
               FROM shipments WHERE REGEXP_REPLACE(order_id, '^#', '') IN (${marks})`,
            missIds
        );
        const withRow = new Set(anyRow.map(r => r.oid));
        const blankCarrier = anyRow.filter(r => !r.carrier).map(r => `${r.oid}:${r.courier_name || '?'}`);
        console.log(`\n── the ${missIds.length} COD misses, at sync time ──`);
        console.log(`   ${missIds.length - withRow.size} have no shipment row at all (not booked yet)`);
        console.log(`   ${withRow.size} have a row but no carrier${blankCarrier.length ? `, courier_name: ${[...new Set(blankCarrier)].slice(0, 8).join(', ')}` : ''}`);
        const statuses = new Map();
        for (const r of anyRow) statuses.set(r.status || '(null)', (statuses.get(r.status || '(null)') || 0) + 1);
        if (statuses.size) console.log(`   their shipment statuses: ${[...statuses].map(([k, v]) => `${k}=${v}`).join(', ')}`);
    }

    // Which platforms actually ship COD parcels, measured on shipments rather
    // than on sync rows — this is the population the COD payment path sees.
    console.log('\n── booking platforms on recent COD shipments ──');
    const mix = await dbAdapter.query(
        `SELECT carrier, COUNT(*)::int AS n, MAX(COALESCE(delivered_at, updated_at, created_at)) AS latest
           FROM shipments
          WHERE COALESCE(payment_mode, '') ILIKE '%cod%'
             OR REGEXP_REPLACE(order_id, '^#', '') IN (${orders.filter(o => clearing.COD_TEXT.test(o.text)).map(() => '?').join(',') || "''"})
          GROUP BY carrier ORDER BY n DESC LIMIT 12`,
        orders.filter(o => clearing.COD_TEXT.test(o.text)).map(o => String(o.id).replace(/^#/, ''))
    );
    for (const m of mix) {
        const hit = clearing.resolveClearingAccount({ mode: 'cod', carrier: m.carrier });
        console.log(`   ${String(m.n).padStart(5)}  carrier=${String(m.carrier).padEnd(16)} → ${hit ? hit.label : 'UNMAPPED'}`);
    }

    console.log('\n── processor names found inside stored payloads ──');
    const gokwik = orders.filter(o => /gokwik/i.test(o.text)).slice(0, 6);
    if (!gokwik.length) console.log('   no Gokwik orders in this window');
    for (const o of gokwik) {
        const hits = findRailPaths(o.payload);
        console.log(`   #${o.id} "${o.text}"`);
        console.log(`      ${hits.length ? [...new Set(hits)].slice(0, 8).join('  |  ') : '(nothing but the gateway name)'}`);
    }
    console.log('');
    process.exit(0);
})().catch(e => { console.error(`❌ ${e.stack}`); process.exit(1); });
