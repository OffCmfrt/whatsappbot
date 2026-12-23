#!/usr/bin/env node
/**
 * Re-price Zoho Books invoices that do not bill the Shopify net.
 *
 * WHY THIS EXISTS
 * From Dec 05 2026 the sync wrote every line discount divided by (1 + GST%)
 * on the belief that Books subtracts a discount from the pre-tax part of an
 * inclusive rate. It does not (measured on twelve consecutive invoices: its
 * `total` equals Σ(rate*qty - discount) to the paisa), so each discounted
 * order billed MORE than the customer paid - ₹2,838.46 across 232 orders in
 * the first two days - and the auto-fix that should have caught it appended a
 * line whose rate equalled its discount, a row that nets to zero and changes
 * nothing but the look of a customer's PDF.
 *
 * WHAT IT DOES
 *   1. reads our own ledger for the affected window (no provider scan),
 *   2. re-reads each invoice and compares Books' REPORTED total against the
 *      Shopify net computed exactly the way the sync computes it,
 *   3. closes a real gap on the invoice's own lines (planRepriceCorrection),
 *   4. releases any payment that would block that write (Books refuses a total
 *      lower than a receipt already on the document),
 *   5. re-reads to PROVE the new total landed - a write that Books ignored is
 *      reported, never assumed,
 *   6. re-records the payment at the corrected figure, or restores it exactly
 *      as found when the write fails.
 *
 * READ-ONLY BY DEFAULT. Nothing is written without --apply.
 *
 * usage:
 *   node scripts/fix_zoho_invoice_price_parity.js                        # audit
 *   node scripts/fix_zoho_invoice_price_parity.js --since=2026-12-05     # window
 *   node scripts/fix_zoho_invoice_price_parity.js --orders=77516,77652   # named
 *   node scripts/fix_zoho_invoice_price_parity.js --apply --limit=1      # canary
 *   node scripts/fix_zoho_invoice_price_parity.js --apply                # whole run
 *   node scripts/fix_zoho_invoice_price_parity.js --apply --resume       # skip done
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const zohoService = require('../src/services/zohoService');
const { planRepriceCorrection, zohoLineTotal, buildCodPaymentPayload } = require('../src/services/zohoTransform');
const { isUndepositedReceipt } = require('../src/services/zohoClearingService');
const { dbAdapter } = require('../src/database/db');

const r2 = (n) => Math.round((parseFloat(n) || 0) * 100) / 100;
const ARGV = process.argv.slice(2);
const flag = (name, dflt) => {
    const hit = ARGV.find(a => a.startsWith(`--${name}=`));
    return hit ? hit.split('=').slice(1).join('=') : (ARGV.includes(`--${name}`) ? true : dflt);
};

const APPLY = flag('apply', false);
const RESUME = flag('resume', false);
const SINCE = flag('since', '2026-12-05 15:26:11');   // commit 5cdeb10
const UNTIL = flag('until', null);
const ORDERS = String(flag('orders', '')).split(',').map(s => s.trim()).filter(Boolean);
const LIMIT = Number(flag('limit', 0));               // cap on invoices to FIX
const CLEAN_ROWS = flag('clean-junk-rows', false);    // also strip net-zero Adjustment rows
const TOLERANCE = 0.05;                               // anything under 5 paisa is nothing
const MAX_GAP = Number(flag('max-gap', 200));         // bigger gaps go to review, not writes
const SLEEP_MS = Number(flag('sleep', 260));          // stay well under the org call rate

const REPORT_DIR = path.join(__dirname, '..', 'tmp');
const STAMP = new Date().toISOString().slice(0, 10);
const REPORT = path.join(REPORT_DIR, `price-parity-${APPLY ? 'apply' : 'audit'}-${STAMP}.jsonl`);

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/** The figure Step 4.2 of the sync treats as the truth. */
function shopifyNet(order) {
    const gross = r2((order.line_items || [])
        .reduce((s, li) => s + (parseFloat(li.price) || 0) * (parseInt(li.quantity) || 1), 0));
    const discounts = r2(parseFloat(order.total_discounts || 0));
    const shipping = r2((order.shipping_lines || [])
        .reduce((s, sl) => s + (parseFloat(sl.price) || 0), 0));
    return { gross, discounts, shipping, net: r2(gross - discounts + shipping) };
}

const isAdjustmentRow = (l) => /^(rounding )?adjustment$/i.test(String(l.name || '').trim());
const noopRows = (lines) => lines.filter(l => isAdjustmentRow(l) && Math.abs(zohoLineTotal(l.rate, l.quantity, l.discount)) < 0.005);

async function loadRows() {
    if (ORDERS.length) {
        return dbAdapter.query(
            `SELECT shopify_order_id, zoho_invoice_id, original_payload, created_at
               FROM zoho_sync_log
              WHERE status = 'synced' AND zoho_invoice_id IS NOT NULL
                AND shopify_order_id = ANY($1::text[])`,
            [ORDERS]
        );
    }
    const params = [SINCE];
    let where = `status = 'synced' AND zoho_invoice_id IS NOT NULL AND created_at >= $1`;
    if (UNTIL) { params.push(UNTIL); where += ` AND created_at <= $2`; }
    return dbAdapter.query(
        `SELECT shopify_order_id, zoho_invoice_id, original_payload, created_at
           FROM zoho_sync_log WHERE ${where} ORDER BY created_at ASC LIMIT 5000`,
        params
    );
}

function alreadyHandled(orderId) {
    if (!RESUME || !fs.existsSync(REPORT)) return false;
    const seen = new Set();
    for (const line of fs.readFileSync(REPORT, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try { const j = JSON.parse(line); if (j.order) seen.add(String(j.order)); } catch (_) { /* tail line */ }
    }
    return seen.has(String(orderId));
}

async function listLivePayments(invoiceId, log) {
    const payments = await zohoService.getPayments(invoiceId).catch(e => { log.payment_error = `list: ${e.message}`; return null; });
    if (!payments) return null;
    const live = payments.filter(p => p.status !== 'in_transit' && !p.error);
    return { live, paidSum: r2(live.reduce((s, p) => s + (parseFloat(p.amount) || 0), 0)) };
}

function paymentPayloadFor(invoiceId, invoice, amount, seed, label) {
    // The gap payment closes a receipt that already exists, so it goes wherever
    // that receipt went. A seed sitting in Undeposited Funds carries no account
    // forward — repeating the mistake would just deepen the backlog.
    const carriedAccount = seed && !isUndepositedReceipt(seed) ? seed.account_id : '';
    const payload = buildCodPaymentPayload(invoiceId, amount, seed && seed.date || invoice.date || new Date().toISOString(), invoice.customer_id, {
        paymentMode: (seed && seed.payment_mode) || 'online',
        accountId: carriedAccount
    });
    if (seed && seed.reference_number) payload.reference_number = seed.reference_number;
    payload.description = label || (seed && seed.description) || `Prepaid Payment ₹${r2(amount).toFixed(2)}`;
    return payload;
}

/**
 * A recorded payment is a floor on the invoice total. Zoho answers
 * "the payment entered is more than the total amount due" to any updateInvoice
 * that would drop the total below it, so re-pricing a paid invoice downward
 * means releasing the receipt FIRST - the canary on OFF/26-27/64328 failed
 * exactly there. Nothing is deleted before it is snapshotted, because that
 * receipt is the only proof the customer paid and a failed write has to leave
 * the books exactly as it found them.
 */
async function releaseBlockingPayments(invoiceId, invoice, newTotal, log) {
    const listed = await listLivePayments(invoiceId, log);
    if (!listed) {
        // Unreadable money on an invoice that clearly carries some: a partial
        // delete would be unrecoverable, so it is review, not a guess.
        const carriesMoney = /paid/i.test(String(invoice.status || ''))
            || (r2(invoice.total) - r2(invoice.balance)) > TOLERANCE;
        if (carriesMoney) {
            log.kind = 'review';
            log.reason = 'payment list unreadable on a paid invoice - refusing to re-price blind';
            return { blocked: true, snapshot: [] };
        }
        return { blocked: false, snapshot: [], paidSum: 0 };
    }
    log.paid_before = listed.paidSum;
    // Money at or under the corrected total cannot block the write.
    if (!listed.live.length) return { blocked: false, snapshot: [], paidSum: 0 };
    if (listed.paidSum <= newTotal + TOLERANCE) {
        return { blocked: false, snapshot: [], paidSum: listed.paidSum, seed: listed.live[0] };
    }

    const snapshot = listed.live.map(p => ({
        payment_id: p.payment_id, amount: r2(p.amount), date: p.date,
        payment_mode: p.payment_mode, reference_number: p.reference_number,
        description: p.description,
    }));
    const seed = snapshot.slice().sort((a, b) => b.amount - a.amount)[0];
    const gone = [];
    for (const p of snapshot) {
        try {
            await zohoService.deletePayment(p.payment_id);
            gone.push(p);
        } catch (e) {
            // Put back what was already taken before bailing out.
            for (const q of gone) {
                await zohoService.recordPayment(paymentPayloadFor(invoiceId, invoice, q.amount, q))
                    .catch(err => { log.payment_error = `restore ₹${q.amount}: ${err.message}`; });
                await sleep(SLEEP_MS);
            }
            log.kind = 'failed';
            log.reason = `payment delete refused (${e.message}) - total left untouched`;
            return { blocked: true, snapshot: [] };
        }
        await sleep(SLEEP_MS);
    }
    log.payments_released = r2(gone.reduce((s, q) => s + q.amount, 0));
    return { blocked: false, snapshot, paidSum: log.payments_released, seed };
}

/** Used only when the re-price failed: the receipt goes back as it was. */
async function restoreReleasedPayments(invoiceId, invoice, released, log) {
    let back = 0;
    for (const q of released.snapshot) {
        await zohoService.recordPayment(paymentPayloadFor(invoiceId, invoice, q.amount, q))
            .catch(e => { log.payment_error = `restore ₹${q.amount}: ${e.message}`; });
        back = r2(back + q.amount);
        await sleep(SLEEP_MS);
    }
    if (released.snapshot.length) log.payments_restored = back;
}

/**
 * Put the money back on the corrected total. One receipt replaces the set when
 * they were released: these are prepaid orders, the customer paid a single
 * amount, and a second receipt on an older invoice is itself an artefact of
 * the broken guard rather than a real transaction.
 */
async function settlePayment(invoiceId, invoice, expected, released, log) {
    const listed = await listLivePayments(invoiceId, log);
    if (!listed) { log.payment_error = `payments unreadable after re-price (was ₹${expected.toFixed(2)})`; return; }
    const gap = r2(expected - listed.paidSum);
    if (Math.abs(gap) <= TOLERANCE) { log.payments = `₹${listed.paidSum.toFixed(2)} already matches`; return; }
    if (listed.paidSum > expected + TOLERANCE) {
        log.payment_error = `₹${listed.paidSum.toFixed(2)} recorded against a ₹${expected.toFixed(2)} total - manual`;
        return;
    }
    const replaced = released.snapshot.length;
    const label = replaced
        ? `Prepaid Payment — corrected to Shopify net ₹${expected.toFixed(2)}`
        : `Adjustment payment — price parity backfill ₹${gap.toFixed(2)}`;
    try {
        const p = await zohoService.recordPayment(paymentPayloadFor(invoiceId, invoice, gap, released.seed || listed.live[0], label));
        log.payments = replaced
            ? `replaced ${replaced} payment(s) of ₹${released.paidSum.toFixed(2)} with ₹${expected.toFixed(2)} (${p && p.payment_id})`
            : `topped up ₹${gap.toFixed(2)} (${p && p.payment_id})`;
    } catch (e) { log.payment_error = `record: ${e.message}`; }
}

async function handle(row) {
    const order = typeof row.original_payload === 'string' ? JSON.parse(row.original_payload) : row.original_payload;
    const { gross, discounts, net: expected } = shopifyNet(order);
    const log = { order: row.shopify_order_id, invoice_id: row.zoho_invoice_id, created: String(row.created_at).slice(0, 16) };
    if (!order || !expected && !gross) { log.kind = 'skip'; log.reason = 'no shopify payload'; return log; }
    // A coupon that covers the basket is billed at list price on purpose and
    // settled by a coupon payment; re-lining it would undo that.
    if (gross > 0 && discounts >= gross - 0.01) { log.kind = 'skip'; log.reason = 'full-coupon order billed at list price'; return log; }

    const invoice = await zohoService.getInvoice(row.zoho_invoice_id);
    if (!invoice || !Array.isArray(invoice.line_items)) { log.kind = 'skip'; log.reason = 'invoice unreadable'; return log; }
    Object.assign(log, {
        invoice_number: invoice.invoice_number, status: invoice.status,
        expected, books_total: r2(invoice.total), balance: r2(invoice.balance),
        credits_applied: r2(invoice.credits_applied || 0),
        lines: invoice.line_items.map(l => `${(l.name || '').slice(0, 26)} q${l.quantity} @${r2(l.rate)} -${r2(l.discount)}`)
    });
    log.delta = r2(expected - log.books_total);
    log.noop_rows = noopRows(invoice.line_items).length;

    const status = String(invoice.status || '').toLowerCase();
    if (status === 'voided' || status === 'draft') { log.kind = 'skip'; log.reason = `status=${invoice.status}`; return log; }
    if (Math.abs(log.delta) <= TOLERANCE) {
        // Right money, wrong document: the old auto-fix left a row whose rate
        // equals its discount. Removing it is a write for appearance' sake, so
        // it only happens when asked for - and it must not move the total.
        if (!log.noop_rows) { log.kind = 'ok'; return log; }
        const plan0 = CLEAN_ROWS ? planRepriceCorrection(invoice.line_items, 0) : null;
        if (!plan0 || !APPLY) { log.kind = plan0 ? 'would_clean' : 'ok-with-junk-row'; return log; }
        try {
            await zohoService.updateInvoice(row.zoho_invoice_id, { line_items: plan0.line_items },
                'Backfill: removed a zero-value price-alignment row');
        } catch (e) { log.kind = 'failed'; log.reason = `updateInvoice: ${e.message}`; return log; }
        await sleep(SLEEP_MS);
        const after0 = await zohoService.getInvoice(row.zoho_invoice_id);
        log.after_total = r2(after0?.total);
        log.residual = r2(expected - log.after_total);
        log.rows_left = noopRows(after0?.line_items || []).length;
        log.kind = (Math.abs(log.residual) <= TOLERANCE && !log.rows_left) ? 'cleaned' : 'not_landed';
        if (log.kind === 'not_landed') log.reason = `row still present, or the total moved to ₹${log.after_total.toFixed(2)}`;
        return log;
    }
    if (log.credits_applied > 0.01) { log.kind = 'review'; log.reason = `₹${log.credits_applied.toFixed(2)} of credit notes applied`; return log; }
    if (Math.abs(log.delta) > MAX_GAP) { log.kind = 'review'; log.reason = `₹${log.delta.toFixed(2)} beyond the ₹${MAX_GAP} auto-repair band`; return log; }

    const plan = planRepriceCorrection(invoice.line_items, log.delta);
    if (!plan) { log.kind = 'review'; log.reason = 'no legal line change closes the gap'; return log; }
    log.planned_lines = plan.line_items.map(l => `${(l.name || '').slice(0, 26)} q${l.quantity} @${r2(l.rate)} -${r2(l.discount)}`);
    if (!APPLY) { log.kind = 'would_fix'; return log; }

    // The receipt comes off before the total goes down, and goes back on
    // whether or not the write succeeded.
    const released = await releaseBlockingPayments(row.zoho_invoice_id, invoice, expected, log);
    if (released.blocked) return log;

    try {
        await zohoService.updateInvoice(row.zoho_invoice_id, { line_items: plan.line_items },
            'Backfill: align invoice total with the Shopify net');
    } catch (e) {
        await restoreReleasedPayments(row.zoho_invoice_id, invoice, released, log);
        log.kind = 'failed';
        log.reason = `updateInvoice: ${e.message}${log.payments_restored ? ` (₹${log.payments_restored.toFixed(2)} restored)` : ''}`;
        return log;
    }

    // Prove it. Two eras of this pipeline recorded "auto_fixed" on documents
    // whose money never moved; a write is only a write until it is read back.
    await sleep(SLEEP_MS);
    const after = await zohoService.getInvoice(row.zoho_invoice_id);
    log.after_total = r2(after?.total);
    log.after_balance = r2(after?.balance);
    log.residual = r2(expected - log.after_total);
    if (Math.abs(log.residual) > TOLERANCE) {
        // Books kept its own total - the money goes back exactly as found.
        await restoreReleasedPayments(row.zoho_invoice_id, after || invoice, released, log);
        log.kind = 'not_landed';
        log.reason = `Books still reports ₹${log.after_total.toFixed(2)} against ₹${expected.toFixed(2)}${log.payments_restored ? ` (₹${log.payments_restored.toFixed(2)} restored)` : ''}`;
        return log;
    }
    log.kind = 'fixed';
    await settlePayment(row.zoho_invoice_id, after, expected, released, log);
    log.final_balance = r2((await zohoService.getInvoice(row.zoho_invoice_id))?.balance);
    return log;
}

(async () => {
    fs.mkdirSync(REPORT_DIR, { recursive: true });
    const rows = await loadRows();
    console.log(`\n🔎 ${APPLY ? 'RE-PRICING' : 'audit only'} ${rows.length} synced invoices from ${SINCE}${UNTIL ? ' to ' + UNTIL : ''}`);
    console.log(`   report -> ${path.relative(process.cwd(), REPORT)}\n`);

    const out = fs.createWriteStream(REPORT, { flags: RESUME ? 'a' : 'w' });
    const tally = {};
    let fixed = 0, money = 0;

    for (const row of rows) {
        if (alreadyHandled(row.shopify_order_id)) { tally.resumed = (tally.resumed || 0) + 1; continue; }
        if (APPLY && LIMIT && fixed >= LIMIT) { console.log(`\n✋ --limit=${LIMIT} reached, stopping`); break; }
        let log;
        try {
            log = await handle(row);
        } catch (e) {
            log = { order: row.shopify_order_id, kind: 'error', reason: e.message };
            if (/maximum call rate|429/i.test(e.message)) { console.error('\n🛑 Zoho call quota hit - re-run with --resume after it resets.'); break; }
        }
        tally[log.kind] = (tally[log.kind] || 0) + 1;
        out.write(JSON.stringify(log) + '\n');
        if (log.kind === 'fixed') { fixed++; money += Math.abs(log.delta); }

        const mark = { ok: '·', 'ok-with-junk-row': '·', skip: ' ', error: '!', not_landed: '✗', review: '?', would_fix: '→', would_clean: '⌫', cleaned: '✓', fixed: '✓', failed: '✗' }[log.kind] || '?';
        if (log.kind !== 'ok' && log.kind !== 'skip') {
            console.log(` ${mark} #${String(log.order).padEnd(7)} ${String(log.invoice_number || '-').padEnd(16)} paid ₹${String(log.expected ?? '?').padStart(9)}  books ₹${String(log.books_total ?? '?').padStart(9)}  Δ ₹${String(log.delta ?? 0).padStart(7)}${log.noop_rows ? `  [${log.noop_rows} junk row]` : ''}${log.reason ? `  ${log.reason}` : ''}${log.payments ? `  ${log.payments}` : ''}${log.payment_error ? `  PAYMENT ${log.payment_error}` : ''}`);
        }
        await sleep(SLEEP_MS);
    }
    out.end();

    console.log(`\n=== ${APPLY ? 'applied' : 'dry-run'} summary ===`);
    for (const [k, v] of Object.entries(tally)) console.log(`  ${k.padEnd(18)} ${v}`);
    if (APPLY) console.log(`  corrected ₹${money.toFixed(2)} of over/under-billing across ${fixed} invoices`);
    else console.log(`\n  Re-run with --apply --limit=1 to test one invoice end to end, then --apply for the rest.`);
})().catch(e => { console.error('FAILED', e.message, e.stack); process.exit(1); });
