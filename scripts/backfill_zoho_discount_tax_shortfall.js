/**
 * Backfill: Zoho invoices short by the tax-on-discount amount
 * -----------------------------------------------------------
 * Root cause (fixed in src/services/zohoSyncService.js Step 4.2): with
 * is_inclusive_tax=true, Zoho Books subtracts a line discount from the
 * PRE-TAX part of the inclusive rate and re-taxes the result, so a ₹64.95
 * discount on a 5% line lowers the invoice total by ₹68.20 (discount + its
 * own GST) instead of ₹64.95. The old price check re-derived the net as
 * Σ(rate×qty − discount) — which equals the Shopify net — so it saw delta 0
 * and left the invoice short (order #76375: Shopify ₹1,234.05, Zoho ₹1,230.80).
 *
 * This script re-checks already-synced invoices against the ground truth
 * (Shopify's total_price, the amount the customer actually paid) and, for the
 * ones whose shortfall is explained by discount × GST, patches them:
 *   1. adds a "Rounding Adjustment" line for the shortfall (total → Shopify),
 *   2. records a matching payment so a previously-paid invoice stays paid.
 *
 * Writes to accounting records are opt-in: it runs as a dry report unless you
 * pass --apply.
 *
 * Usage:
 *   node scripts/backfill_zoho_discount_tax_shortfall.js                     # dry-run, all synced
 *   node scripts/backfill_zoho_discount_tax_shortfall.js --start=2026-11-01  # limit window
 *   node scripts/backfill_zoho_discount_tax_shortfall.js --orders=76375      # specific order(s)
 *   node scripts/backfill_zoho_discount_tax_shortfall.js --apply             # actually write
 *   node scripts/backfill_zoho_discount_tax_shortfall.js --apply --max=50 --pace=400
 */

require('dotenv').config();
const { dbAdapter } = require('../src/database/db');
const zohoService = require('../src/services/zohoService');
const { buildCodPaymentPayload } = require('../src/services/zohoTransform');
const { resolveClearingAccount, orderGatewayText } = require('../src/services/zohoClearingService');

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const DRY_RUN = !APPLY;
const START_DATE = (args.find(a => a.startsWith('--start=')) || '').split('=')[1] || '2026-09-01';
const END_DATE = (args.find(a => a.startsWith('--end=')) || '').split('=')[1] || null;
const LIMIT = parseInt((args.find(a => a.startsWith('--limit=')) || '').split('=')[1] || '0', 10) || 0;
// Max invoices to actually WRITE in apply mode (safety cap; 0 = no cap).
const MAX_APPLY = parseInt((args.find(a => a.startsWith('--max=')) || '').split('=')[1] || '0', 10) || 0;
const PACE_MS = parseInt((args.find(a => a.startsWith('--pace=')) || '').split('=')[1] || '400', 10);
const ONLY_ORDERS = (args.find(a => a.startsWith('--orders=')) || '').split('=')[1]
    ? (args.find(a => a.startsWith('--orders=')).split('=')[1]).split(',').map(s => s.trim().replace(/^#/, ''))
    : null;

const r2 = (n) => Math.round((parseFloat(n) || 0) * 100) / 100;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Parse the stored Shopify payload (JSONB or text). Only used for the
// targeted --orders path; the bulk scan reads total_price straight out of the
// JSONB column so it never has to drag whole payloads across the wire.
function parsePayload(raw) {
    if (!raw) return null;
    if (typeof raw === 'object') return raw;
    try { return JSON.parse(raw); } catch (e) { return null; }
}

// The largest single discount a Zoho line reports — Zoho returns the same
// discount both as a flat field and inside discounts[], so never sum them.
function lineDiscountOf(li) {
    const fromArray = (li.discounts || [])
        .reduce((s, d) => s + (parseFloat(d.discount_amount ?? d.amount) || 0), 0);
    const flat = Math.max(parseFloat(li.discount_amount) || 0, parseFloat(li.discount) || 0);
    return r2(Math.max(fromArray, flat));
}

// Total GST percentage on a Zoho line (sum of its tax components).
function lineTaxPctOf(li) {
    let pct = 0;
    for (const t of li.taxes || []) {
        pct += parseFloat(t.tax_percentage ?? t.rate) || 0;
    }
    if (!pct) pct = parseFloat(li.tax_percentage) || 0;
    return pct;
}

// Expected shortfall if every discount got taxed: Σ lineDiscount × lineTaxPct.
function predictedDiscountTaxShortfall(invoice) {
    return (invoice.line_items || []).reduce((s, li) => {
        const disc = lineDiscountOf(li);
        const pct = lineTaxPctOf(li);
        return s + (disc * pct / 100);
    }, 0);
}

// Pull one month of synced rows at a time, selecting only total_price out of
// the payload — a full original_payload read across the whole history trips
// the DB read timeout.
async function loadSyncLogsChunk(startIso, endIso) {
    const where = [`created_at >= $1`, `created_at < $2`, `status = 'synced'`, `zoho_invoice_id IS NOT NULL`];
    const params = [startIso, endIso];
    let idx = 3;
    if (ONLY_ORDERS) { where.push(`regexp_replace(shopify_order_id, '^#', '') = ANY($${idx}::text[])`); params.push(ONLY_ORDERS); idx++; }
    return await dbAdapter.query(
        `SELECT shopify_order_id, zoho_invoice_id, created_at,
                original_payload ->> 'total_price' AS total_price
         FROM zoho_sync_log
         WHERE ${where.join(' AND ')}
         ORDER BY created_at DESC`,
        params
    ) || [];
}

// Month windows from START_DATE up to END_DATE (or now), newest first.
function monthWindows() {
    const start = new Date(START_DATE);
    const end = END_DATE ? new Date(END_DATE) : new Date();
    const windows = [];
    let cursor = new Date(start);
    while (cursor < end) {
        const next = new Date(cursor.getFullYear(), cursor.getMonth() + 1, cursor.getDate());
        const stop = next > end ? end : next;
        windows.push([cursor.toISOString(), stop.toISOString()]);
        cursor = next;
    }
    return windows.reverse();
}

async function classify(log) {
    // Targeted --orders runs read the full payload; the bulk path uses the
    // lightweight total_price column already on the row.
    const expected = r2(log.total_price !== undefined ? log.total_price : (parsePayload(log.original_payload) || {}).total_price);
    if (!expected) return { kind: 'skip', reason: 'no total_price' };

    const invoice = await zohoService.getInvoice(log.zoho_invoice_id);
    if (!invoice || !Array.isArray(invoice.line_items)) return { kind: 'skip', reason: 'invoice unreadable' };

    const status = String(invoice.status || '').toLowerCase();
    if (status === 'voided' || status === 'draft') {
        return { kind: 'skip', reason: `status=${invoice.status}` };
    }
    const zohoTotal = r2(invoice.total);
    const delta = r2(expected - zohoTotal);
    if (Math.abs(delta) <= 0.01) return { kind: 'ok' };

    const predicted = r2(predictedDiscountTaxShortfall(invoice));
    const tolerance = Math.max(0.05, 0.02 * (invoice.line_items.length || 1));
    const matchesSignature = delta > 0
        && !!invoice.is_inclusive_tax
        && Math.abs(delta - predicted) <= tolerance;

    // A previously-paid invoice has ~zero balance; the fix must also re-zero it.
    const wasPaid = r2(invoice.balance ?? 0) <= 0.01;

    // Quarantine, never touch, any doc carrying applied credit notes (exchange/
    // RTO invoices). Adding a line to a credit-settled invoice would reopen the
    // settlement — money-applied documents go to the manual-review list instead.
    const creditsApplied = r2(invoice.credits_applied || 0);
    if (creditsApplied > 0.01) {
        return { kind: 'review', invoice, expected, zohoTotal, delta, predicted, reason: `credits applied ₹${creditsApplied.toFixed(2)}` };
    }

    if (!matchesSignature) {
        return { kind: 'review', invoice, expected, zohoTotal, delta, predicted, reason: 'not discount-tax signature' };
    }
    return { kind: 'fix', invoice, expected, zohoTotal, delta, predicted, wasPaid };
}

async function applyFix(log, res) {
    const { invoice, delta, wasPaid } = res;

    // 1) Re-send the existing lines unchanged and append a Rounding Adjustment.
    //    Keeping rate/discount/item_id identical means the discounted line
    //    recomputes to the same short value; the new line lifts the total to
    //    what Shopify billed. Lines are rebuilt from the fields the detail
    //    endpoint returns (verified 2026-11-30: Books ignores the per-line
    //    IGST/CGST/SGST split and resolves the tax head from the linked item +
    //    place_of_supply, so we carry account/tax ids, not a taxes[] array).
    //    Zoho requires a reason on sent invoices.
    const existingLines = (invoice.line_items || []).map(li => {
        const line = {
            line_item_id: li.line_item_id,
            name: li.name,
            description: li.description || li.name,
            quantity: parseFloat(li.quantity || 1) || 1,
            rate: parseFloat(li.rate || 0),
            discount: lineDiscountOf(li)
        };
        if (li.item_id) line.item_id = li.item_id;
        if (li.account_id) line.account_id = li.account_id;
        if (li.tax_id) line.tax_id = li.tax_id;
        if (li.tax_percentage !== undefined) line.tax_percentage = li.tax_percentage;
        if (li.hsn_or_sac) line.hsn_or_sac = li.hsn_or_sac;
        if (li.unit) line.unit = li.unit;
        return line;
    });
    existingLines.push({
        name: 'Rounding Adjustment',
        description: 'Price alignment with Shopify (tax-on-discount correction)',
        quantity: 1,
        rate: delta,
        discount: 0
    });

    await zohoService.updateInvoice(log.zoho_invoice_id, {
        line_items: existingLines,
        reason: 'Backfill: align invoice total with Shopify (tax-on-discount shortfall)'
    });

    // 2) If it was paid, the new line leaves a ₹delta balance — record a
    //    matching payment so the invoice returns to Paid / balance 0. A failed
    //    payment is reported separately: the total is already right, so only
    //    the ₹delta payment needs re-recording (a re-run sees delta 0 and skips).
    let paymentFailed = null;
    if (wasPaid) {
        // The shortfall payment tops up a receipt that already cleared, so it
        // belongs in the same clearing account the order's gateway uses —
        // otherwise Books files it under Undeposited Funds like every
        // payment this middleware used to write.
        const payloadOrder = parsePayload(log.original_payload) || {};
        const clearing = resolveClearingAccount({
            gateway: orderGatewayText(payloadOrder)
        });
        const payload = buildCodPaymentPayload(
            log.zoho_invoice_id, delta, invoice.date || new Date().toISOString(), invoice.customer_id,
            { paymentMode: 'online', accountId: clearing?.accountId }
        );
        payload.description = 'Adjustment payment — tax-on-discount shortfall backfill';
        try {
            await zohoService.recordPayment(payload);
        } catch (payErr) {
            paymentFailed = payErr.message;
        }
    }

    // 3) Verify.
    const after = await zohoService.getInvoice(log.zoho_invoice_id);
    const newTotal = r2(after?.total);
    const aligned = Math.abs(newTotal - res.expected) <= 0.01;
    return { aligned, newTotal, newBalance: r2(after?.balance), paymentFailed };
}

async function main() {
    console.log(`\n🔎 ${DRY_RUN ? 'Scanning' : 'FIXING (writing)'} synced Zoho invoices for tax-on-discount shortfall (from ${START_DATE}${END_DATE ? ' to ' + END_DATE : ''})\n`);

    const logs = [];
    for (const [chunkStart, chunkEnd] of monthWindows()) {
        try {
            logs.push(...await loadSyncLogsChunk(chunkStart, chunkEnd));
        } catch (chunkErr) {
            console.warn(`  ⚠️  chunk ${chunkStart.slice(0, 10)}–${chunkEnd.slice(0, 10)} skipped (${chunkErr.message})`);
        }
    }
    console.log(`Found ${logs.length} synced invoice(s) to check${ONLY_ORDERS ? ` (filtered to ${ONLY_ORDERS.join(', ')})` : ''}\n`);

    const stats = { checked: 0, ok: 0, fixable: 0, reviewed: 0, skipped: 0, fixed: 0, failed: 0 };
    const shortfallSum = { }; // delta -> count, for the summary histogram
    const fixableRows = [];
    const reviewRows = [];
    let wrote = 0;

    for (const log of logs) {
        if (LIMIT > 0 && stats.checked >= LIMIT) { console.log(`\n⏸️  Reached --limit=${LIMIT}`); break; }
        stats.checked++;
        if (stats.checked % 50 === 0) console.log(`Progress: ${stats.checked}/${logs.length}`);

        try {
            const res = await classify(log);

            if (res.kind === 'ok') { stats.ok++; continue; }
            if (res.kind === 'skip') { stats.skipped++; continue; }

            if (res.kind === 'review') {
                stats.reviewed++;
                reviewRows.push({ order: log.shopify_order_id, invoice: log.zoho_invoice_id, expected: res.expected, zoho: res.zohoTotal, delta: res.delta, predicted: res.predicted, reason: res.reason });
                continue;
            }

            // res.kind === 'fix'
            stats.fixable++;
            shortfallSum[res.delta] = (shortfallSum[res.delta] || 0) + 1;
            fixableRows.push({ order: log.shopify_order_id, invoice: log.zoho_invoice_id, expected: res.expected, zoho: res.zohoTotal, delta: res.delta, wasPaid: res.wasPaid });

            console.log(`  ⚠️  #${log.shopify_order_id}  invoice ${log.zoho_invoice_id}: Shopify ₹${res.expected.toFixed(2)}  Zoho ₹${res.zohoTotal.toFixed(2)}  short ₹${res.delta.toFixed(2)}${res.wasPaid ? '  (paid → will add ₹' + res.delta.toFixed(2) + ' payment)' : ''}`);

            if (DRY_RUN) continue;
            if (MAX_APPLY > 0 && wrote >= MAX_APPLY) { console.log(`  ⏸️  reached --max=${MAX_APPLY}, stopping writes`); break; }

            const out = await applyFix(log, res);
            wrote++;
            if (out.aligned) {
                stats.fixed++;
                console.log(`      ✅ aligned → ₹${out.newTotal.toFixed(2)} (balance ₹${out.newBalance.toFixed(2)})`);
                if (out.paymentFailed) {
                    console.log(`      ⚠️  total fixed but ₹${res.delta.toFixed(2)} payment NOT recorded (${out.paymentFailed}) — re-record it manually; a re-run sees delta 0 and will skip this invoice`);
                }
            } else {
                stats.failed++;
                console.log(`      ❌ after patch total ₹${out.newTotal.toFixed(2)} ≠ expected ₹${res.expected.toFixed(2)} — manual review`);
            }
            await sleep(PACE_MS);
        } catch (err) {
            console.error(`  ❌ #${log.shopify_order_id} (${log.zoho_invoice_id}): ${err.message}`);
            stats.failed++;
        }
    }

    const totalShortfall = fixableRows.reduce((s, r) => s + r.delta, 0);
    console.log(`\n${'═'.repeat(64)}`);
    console.log(DRY_RUN ? '📋 DRY-RUN report (no writes — rerun with --apply)' : `✅ Apply complete (${wrote} written)`);
    console.log(`   Checked: ${stats.checked}   Aligned already: ${stats.ok}   Unreadable/skipped: ${stats.skipped}`);
    console.log(`   Fixable (discount-tax shortfall): ${stats.fixable}   Σ ₹${totalShortfall.toFixed(2)}`);
    console.log(`   Needs manual review (other mismatch): ${stats.reviewed}`);
    if (stats.fixable) {
        console.log(`   Shortfall sizes: ${Object.entries(shortfallSum).sort((a, b) => b[0] - a[0]).map(([d, n]) => `₹${(+d).toFixed(2)}×${n}`).join(', ')}`);
    }
    if (APPLY) console.log(`   Fixed: ${stats.fixed}   Failed: ${stats.failed}`);

    if (reviewRows.length) {
        console.log(`\n   ⚠️  Mismatches NOT matching the discount-tax signature (left untouched):`);
        for (const r of reviewRows.slice(0, 40)) {
            console.log(`      #${r.order} inv ${r.invoice}: Shopify ₹${r.expected.toFixed(2)} vs Zoho ₹${r.zoho.toFixed(2)} (Δ ₹${r.delta.toFixed(2)}, predicted ₹${r.predicted.toFixed(2)})`);
        }
        if (reviewRows.length > 40) console.log(`      …and ${reviewRows.length - 40} more`);
    }
    console.log(`${'═'.repeat(64)}\n`);

    process.exit(0);
}

main().catch((err) => { console.error('Fatal error:', err); process.exit(1); });
