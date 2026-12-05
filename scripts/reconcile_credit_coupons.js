#!/usr/bin/env node
/**
 * Return-Coupon ↔ Credit-Note Reconciliation
 * ------------------------------------------------------------------
 * Read-only. Nothing here writes to Zoho Books or to the database.
 *
 * Purpose: show the full settlement chain for every return coupon issued
 * since the coupon_code column was populated. For each credit note raised
 * by this system, the script joins to the new Shopify order that redeemed
 * the coupon and reports whether the invoice was built at list price (full-
 * coupon order → coupon-settlement payment) or at a net price (partial
 * discount → the coupon is already built into the invoice total).
 *
 * "No double deduction" check:
 *   full-coupon order  → coupon recorded as a payment, invoice at list price,
 *                        credit note represents the same settlement → OK.
 *   partial-discount   → coupon already deducted from invoice total, credit
 *                        note is redundant → flag for manual review.
 *
 * Prerequisite: the coupon_code column must exist in zoho_returns (added by
 * initializeZohoTables on the next deploy, or hand-run add_zoho_coupon_link.sql).
 *
 * Usage:
 *   node scripts/reconcile_credit_coupons.js
 *   node scripts/reconcile_credit_coupons.js --since=2026-11-01
 *   node scripts/reconcile_credit_coupons.js --status=unreconciled
 *   node scripts/reconcile_credit_coupons.js --csv=/tmp/coupon-recon.csv
 *
 * Flags:
 *   --since=YYYY-MM-DD   earliest return date to include (default: 90 days ago)
 *   --status=open        only show coupons not yet redeemed (no new order found)
 *   --status=used        only show coupons that have a matching new order
 *   --status=unreconciled  same as open (alias)
 *   --csv=path           write output as CSV to the given path
 *   --limit=N            max rows returned (default: 500)
 */
require('dotenv').config();

const { dbAdapter } = require('../src/database/db');

// ── CLI args ────────────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const argVal = (flag) => (args.find(a => a.startsWith(`--${flag}=`)) || '').split('=')[1] || '';
const hasFlag = (flag) => args.includes(`--${flag}`);

const SINCE = argVal('since')
    || new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10);
const STATUS_FILTER = (argVal('status') || 'all').toLowerCase();
// accepts 'open' | 'unreconciled' → unredeemed only
//         'used' | 'redeemed'     → redeemed only
//         'all' (default)         → everything
const CSV_PATH = argVal('csv') || null;
const LIMIT = Math.min(parseInt(argVal('limit') || '500', 10) || 500, 5000);

// ── helpers ─────────────────────────────────────────────────────────────────────
const fmt = (v) => v !== null && v !== undefined ? `₹${parseFloat(v).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '—';
const pad = (s, w) => String(s ?? '—').padEnd(w);
const padL = (s, w) => String(s ?? '—').padStart(w);

// Full-coupon orders carry a coupon-settlement payment; partial-discount orders
// have the coupon built into the invoice line discount. Detect from the sync-log
// transformation JSON written in the previous session's fix (price_validation.skippe
// d flag) or from the discount amount equal to items gross.
function classifyOrder(row) {
    if (!row.new_order) return 'open';   // no new order found = coupon not used
    const gross = parseFloat(row.new_order_total) || 0;
    const disc = parseFloat(row.discount_on_new_order) || 0;
    // A full-coupon order has disc >= gross (or within 1 paisa).
    // Our fix also writes price_validation.skipped in the transformation JSON.
    if (disc > 0 && gross > 0 && disc >= gross - 0.01) return 'used_full';
    if (disc > 0) return 'used_partial';
    return 'used_zero_disc';  // coupon appears in sync-log but no discount visible — investigate
}

function buildFlag(status, couponVal, discAmt) {
    if (status === 'open') return '⏳ UNREDEEMED';
    if (status === 'used_full') return '✅ FULL (no double)';
    if (status === 'used_partial') {
        // partial coupon: credit note may still be open in Books while the
        // new invoice already carries the discount. Flag for manual review.
        const cVal = parseFloat(couponVal) || 0;
        const dAmt = parseFloat(discAmt) || 0;
        if (cVal > 0 && Math.abs(dAmt - cVal) > 1) return `⚠️ AMT MISMATCH (CN ${fmt(cVal)} vs disc ${fmt(dAmt)})`;
        return '🔶 PARTIAL (review CN)';
    }
    if (status === 'used_zero_disc') return '❓ ZERO-DISC (check invoice)';
    return '';
}

// ── main ────────────────────────────────────────────────────────────────────────
(async () => {
    let rows;
    try {
        // LEFT JOIN LATERAL: the discount_codes array is in original_payload JSONB.
        // We take the most recent synced order that carries this coupon code as the
        // first discount. If no row matches the coupon is still unredeemed.
        rows = await dbAdapter.query(`
            SELECT
                r.id,
                REGEXP_REPLACE(r.shopify_order_id, '^#', '') AS original_order,
                r.zoho_credit_note_id,
                r.coupon_code,
                r.coupon_value,
                r.return_type,
                r.status              AS return_status,
                r.created_at          AS return_date,
                s.shopify_order_id    AS new_order,
                s.zoho_invoice_id     AS new_zoho_invoice,
                (s.original_payload->>'total_price')::numeric     AS new_order_total,
                (s.original_payload->>'total_discounts')::numeric AS discount_on_new_order,
                s.created_at          AS new_order_date
            FROM zoho_returns r
            LEFT JOIN LATERAL (
                SELECT s2.shopify_order_id, s2.zoho_invoice_id, s2.original_payload, s2.created_at
                FROM zoho_sync_log s2
                WHERE s2.status = 'synced'
                  AND s2.original_payload->'discount_codes'->0->>'code' = r.coupon_code
                ORDER BY s2.created_at DESC
                LIMIT 1
            ) s ON true
            WHERE r.coupon_code IS NOT NULL
              AND r.created_at >= ?::timestamptz
            ORDER BY r.created_at DESC
            LIMIT ?
        `, [SINCE, LIMIT]);
    } catch (e) {
        if (e.message && (e.message.includes('coupon_code') || e.message.includes('does not exist'))) {
            console.error('\n❌ coupon_code column not found in zoho_returns.');
            console.error('   Deploy whatsappbot-main (initializeZohoTables adds it on boot),');
            console.error('   or run src/database/add_zoho_coupon_link.sql in the Supabase SQL Editor.\n');
            process.exit(1);
        }
        throw e;
    }

    if (!rows.length) {
        console.log(`\nNo coupon-linked credit notes found since ${SINCE}.`);
        console.log('This script reads zoho_returns.coupon_code — populated automatically when');
        console.log('ERS sends the return_approved_discount WhatsApp template via /send-notification.');
        console.log('Run it again after the next return-coupon approval.\n');
        process.exit(0);
    }

    // Classify each row
    const enriched = rows.map(row => {
        const orderStatus = classifyOrder(row);
        return { ...row, _status: orderStatus, _flag: buildFlag(orderStatus, row.coupon_value, row.discount_on_new_order) };
    });

    // Apply status filter
    let filtered = enriched;
    if (STATUS_FILTER === 'open' || STATUS_FILTER === 'unreconciled') {
        filtered = enriched.filter(r => r._status === 'open');
    } else if (STATUS_FILTER === 'used' || STATUS_FILTER === 'redeemed') {
        filtered = enriched.filter(r => r._status !== 'open');
    }

    // ── terminal table ──────────────────────────────────────────────────────────
    console.log(`\nReturn-Coupon Reconciliation — since ${SINCE}`);
    console.log(`${filtered.length} of ${rows.length} rows (status filter: ${STATUS_FILTER})\n`);

    const COLS = [
        { label: 'Return Date', width: 12 },
        { label: 'Original Order', width: 15 },
        { label: 'Credit Note', width: 18 },
        { label: 'Coupon Code', width: 22 },
        { label: 'CN Value', width: 12 },
        { label: 'New Order', width: 12 },
        { label: 'New Invoice', width: 20 },
        { label: 'Order Total', width: 12 },
        { label: 'Disc on New', width: 13 },
        { label: 'Status', width: 26 },
    ];

    const header = COLS.map(c => pad(c.label, c.width)).join('');
    const sep = COLS.map(c => '─'.repeat(c.width)).join('');
    console.log(header);
    console.log(sep);

    let totalOpen = 0, totalFull = 0, totalPartial = 0, totalMismatch = 0;
    let sumOpen = 0, sumFull = 0, sumPartial = 0;

    for (const r of filtered) {
        const retDate = r.return_date ? new Date(r.return_date).toISOString().slice(0, 10) : '—';
        const newOrder = r.new_order ? `#${r.new_order}` : '—';
        const newInv = r.new_zoho_invoice || '—';

        console.log(
            pad(retDate, 12) +
            pad(`#${r.original_order}`, 15) +
            pad(r.zoho_credit_note_id || '—', 18) +
            pad(r.coupon_code, 22) +
            padL(fmt(r.coupon_value), 12) +
            pad(newOrder, 12) +
            pad(newInv, 20) +
            padL(fmt(r.new_order_total), 12) +
            padL(fmt(r.discount_on_new_order), 13) +
            pad(r._flag, 26)
        );

        if (r._status === 'open') { totalOpen++; sumOpen += parseFloat(r.coupon_value) || 0; }
        if (r._status === 'used_full') { totalFull++; sumFull += parseFloat(r.coupon_value) || 0; }
        if (r._status === 'used_partial') { totalPartial++; sumPartial += parseFloat(r.discount_on_new_order) || 0; }
        if (r._flag.startsWith('⚠️')) totalMismatch++;
    }

    console.log(sep);
    console.log(
        `\nSummary  (${filtered.length} rows shown)` +
        `\n  ⏳ Unredeemed:  ${String(totalOpen).padStart(4)}  ${padL(fmt(sumOpen), 14)}` +
        `\n  ✅ Full used:   ${String(totalFull).padStart(4)}  ${padL(fmt(sumFull), 14)}` +
        `\n  🔶 Partial:     ${String(totalPartial).padStart(4)}  ${padL(fmt(sumPartial), 14)}` +
        (totalMismatch ? `\n  ⚠️  Mismatch:    ${String(totalMismatch).padStart(4)}` : '') +
        '\n'
    );

    // ── CSV export ──────────────────────────────────────────────────────────────
    if (CSV_PATH) {
        const fs = require('fs');
        const esc = (v) => {
            const s = v === null || v === undefined ? '' : String(v);
            return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        };
        const csvCols = [
            'return_date', 'original_order', 'credit_note_id', 'coupon_code', 'coupon_value',
            'new_order', 'new_zoho_invoice_id', 'new_order_total', 'discount_on_new_order',
            'reconciliation_status', 'flag',
        ];
        const csvRows = filtered.map(r => [
            r.return_date ? new Date(r.return_date).toISOString().slice(0, 10) : '',
            r.original_order,
            r.zoho_credit_note_id || '',
            r.coupon_code,
            r.coupon_value ?? '',
            r.new_order || '',
            r.new_zoho_invoice || '',
            r.new_order_total ?? '',
            r.discount_on_new_order ?? '',
            r._status,
            r._flag,
        ].map(esc).join(','));

        fs.writeFileSync(CSV_PATH, [csvCols.join(','), ...csvRows].join('\n') + '\n', 'utf8');
        console.log(`CSV written → ${CSV_PATH}\n`);
    }
})().catch(err => {
    console.error('❌ Unexpected error:', err.message);
    process.exit(1);
});
