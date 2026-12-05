/**
 * One-shot (re-runnable) audit of the FROZEN RTO backlog in the Shopper Hub.
 *
 * Rows sitting in 'rto' / 'rto_initiated' / 'untrackable' older than the 30-day
 * self-heal window were never re-polled, so they keep whatever classification the
 * rules of their day produced. This script asks each carrier what is true NOW and
 * reports — then optionally writes — the correction:
 *
 *   • a return the carrier has since completed   → rto_delivered
 *   • a parcel the carrier can no longer trace    → untrackable
 *   • a parcel that resumed forward movement      → in_transit / out_for_delivery
 *   • a carrier answer that contradicts RTO only  → reported, not written
 *     ('delivered' cannot exit RTO: DTO is a failure case by design)
 *
 * Writes go straight to the DB (shipments + the orders mirror) instead of
 * through the sync pipeline, so no Zoho credit note re-fires, no Stock Room
 * restock happens and no WhatsApp template goes out during a correction.
 *
 * Usage:
 *   node audit-rto-backlog.js --dry-run                # report only (default)
 *   node audit-rto-backlog.js --dry-run --limit 250
 *   node audit-rto-backlog.js --apply                  # write everything found
 *   node audit-rto-backlog.js --apply --carrier delhivery
 */
// A Supabase pooler connection can drop mid-script (idle timeout, pooler
// restart). pg emits an unhandled 'error' that kills Node. For a one-shot
// script that's unacceptable after 20 minutes of writes, so swallow it here
// and let the next query reconnect.
process.on('uncaughtException', (e) => {
    console.warn(`⚠️ Uncaught (survived): ${e.message}`);
});

require('dotenv').config();
const { dbAdapter } = require('./src/database/db');
const {
    mapCarrierStatus,
    resolveTransition,
    confirmsMissingParcel,
    RTO_RECHECK_DAYS,
    STALE_AUDIT_DAYS
} = require('./src/services/shipmentSyncService');
const { getAdapter } = require('./src/services/carriers');

const argv = process.argv.slice(2);
const DRY_RUN = !argv.includes('--apply');
const LIMIT = argv.includes('--limit') ? parseInt(argv[argv.indexOf('--limit') + 1], 10) : 0;
const CARRIER = argv.includes('--carrier') ? argv[argv.indexOf('--carrier') + 1] : null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PACING_MS = 400;

async function trackWithRetry(adapter, awb) {
    let result = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
        try {
            result = await adapter.track(awb);
            if (result && result.success) return result;
        } catch (e) {
            result = { success: false, error: e.message };
        }
        await sleep(900 * attempt);
    }
    return result;
}

(async () => {
    const params = [String(RTO_RECHECK_DAYS), String(STALE_AUDIT_DAYS)];
    let sql = `
        SELECT id, order_id, awb, carrier, status, created_at, updated_at
        FROM shipments
        WHERE status IN ('rto', 'rto_initiated', 'untrackable')
          AND awb IS NOT NULL AND awb <> ''
          AND created_at <= NOW() - (? || ' days')::interval
          AND created_at >  NOW() - (? || ' days')::interval
        ORDER BY updated_at ASC`;
    if (CARRIER) { sql += ` AND carrier = ?`; params.push(CARRIER); }
    if (LIMIT > 0) sql += ` LIMIT ${LIMIT}`;

    const rows = await dbAdapter.query(sql, params);
    console.log(`auditing ${rows.length} frozen RTO-section rows` +
        `${DRY_RUN ? ' (DRY RUN — nothing is written)' : ' (WRITE MODE)'}` +
        `${CARRIER ? ` [carrier=${CARRIER}]` : ''}...`);

    const byAction = {};
    const held = [];
    let written = 0, ordersMirrored = 0, trackFailed = 0, noAdapter = 0;

    let queryTimeouts = 0;
    for (const row of rows) {
      try {
        const adapter = getAdapter(row.carrier);
        if (!adapter) { noAdapter++; continue; }

        const res = await trackWithRetry(adapter, row.awb);
        let mapped = null;
        let liveLabel;

        if (res && res.success) {
            const live = res.data.currentStatus || '';
            liveLabel = `"${live}"${res.data.statusType ? ` type=${res.data.statusType}` : ''}`;
            mapped = mapCarrierStatus(live, res.data.statusType);
        } else if (res && res.noRecord) {
            liveLabel = 'carrier has NO RECORD of this AWB';
            // Same twice-confirmed, age-bounded rule the cron uses. Rows here are
            // older than 30 days, so only the 30-45d tail can ever qualify.
            mapped = (await confirmsMissingParcel(row, res, adapter)) ? 'untrackable' : null;
        } else {
            liveLabel = `TRACK FAILED: ${res && res.error}`;
            trackFailed++;
        }

        const target = resolveTransition(row.status, mapped);

        if (target) {
            const key = `${row.status} → ${target}`;
            byAction[key] = (byAction[key] || 0) + 1;
            console.log(`#${row.id} ${row.order_id} ${row.carrier} ${String(row.created_at).slice(0, 10)} | ${liveLabel} => ${target}`);
            if (!DRY_RUN) {
                await dbAdapter.query(
                    `UPDATE shipments SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
                    [target, row.id]
                );
                const mirrored = await dbAdapter.query(
                    `UPDATE orders SET status = ?, updated_at = CURRENT_TIMESTAMP
                     WHERE order_id = ? AND awb = ? AND (status LIKE 'rto%' OR status = 'untrackable')
                     RETURNING order_id`,
                    [target, row.order_id, row.awb]
                );
                if (mirrored && mirrored.length) ordersMirrored++;
            }
            written++;
        } else if (mapped && mapped !== row.status) {
            // The carrier disagrees but the transition gate refuses the write.
            // 'rto' → 'delivered' is the known case (DTO stays a failure).
            const key = `HELD ${row.status} (carrier says ${mapped})`;
            byAction[key] = (byAction[key] || 0) + 1;
            held.push(`#${row.id} ${row.order_id} ${row.carrier} ${liveLabel} => ${mapped}`);
        } else {
            const key = `unchanged (${row.status})`;
            byAction[key] = (byAction[key] || 0) + 1;
        }
      } catch (rowErr) {
        // A transient pg timeout or network blip must not kill a 1-hour run.
        queryTimeouts++;
        console.warn(`⚠️ Row #${row.id} skipped (${rowErr.message})`);
      }

      await sleep(PACING_MS);
    }

    console.log('\n===== ACTION SUMMARY =====');
    Object.entries(byAction).sort((a, b) => b[1] - a[1])
        .forEach(([k, n]) => console.log(`${String(n).padStart(5)}  ${k}`));
    if (held.length) {
        console.log('\n--- held back (transition gate refuses, needs a product call) ---');
        held.slice(0, 25).forEach(h => console.log('  ' + h));
        if (held.length > 25) console.log(`  ... and ${held.length - 25} more`);
    }
    console.log(`\ndone. candidates=${written} written=${DRY_RUN ? 0 : written} ordersMirrored=${ordersMirrored} ` +
        `trackFailed=${trackFailed} noAdapter=${noAdapter} timeouts=${queryTimeouts}${DRY_RUN ? ' (dry run)' : ''}`);
    process.exit(0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
