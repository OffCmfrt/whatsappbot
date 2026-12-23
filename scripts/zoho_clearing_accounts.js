#!/usr/bin/env node
/**
 * Zoho Books clearing-account report — READ ONLY, writes nothing.
 *
 * Answers the three questions that block the mapping:
 *   1. which deposit accounts are configured in env right now;
 *   2. what Books actually did with the payments this middleware recorded
 *      (the account_id on real receipts — the Undeposited Funds pile is
 *      measurable here, and any account finance already uses shows up with
 *      its id, which is how an id gets discovered when /accounts is blocked);
 *   3. which account a given order WOULD be deposited into, once mapped.
 *
 * Usage:
 *   node scripts/zoho_clearing_accounts.js                    mapping + 5 pages of payments
 *   node scripts/zoho_clearing_accounts.js --pages=20         scan more receipts
 *   node scripts/zoho_clearing_accounts.js --orders=77516,45272   resolve specific orders
 *   node scripts/zoho_clearing_accounts.js --chart            try the chart of accounts
 */
require('dotenv').config();

const zohoService = require('../src/services/zohoService');
const clearing = require('../src/services/zohoClearingService');
const { dbAdapter } = require('../src/database/db');

const ARGV = process.argv.slice(2);
const flag = (name, dflt) => {
    const hit = ARGV.find(a => a.startsWith(`--${name}=`));
    return hit ? hit.split('=').slice(1).join('=') : (ARGV.includes(`--${name}`) ? true : dflt);
};
const PAGES = Math.max(1, parseInt(flag('pages', 5), 10));
const ORDERS = String(flag('orders', '')).split(',').map(s => s.trim().replace(/^#/, '')).filter(Boolean);

const bare = id => String(id || '').replace(/^#/, '').trim();

function printMapping() {
    const status = clearing.clearingMapStatus();
    console.log('\n── Env mapping ──');
    for (const c of status.channels) {
        console.log(`${c.configured ? '✅' : '⭕'} ${c.label.padEnd(20)} ${String(c.accountId || 'NOT SET').padEnd(22)} (${c.env})`);
    }
    console.log(`${status.defaults.prepaid ? '✅' : '⭕'} ${'Prepaid (fallback)'.padEnd(20)} ${status.defaults.prepaid || 'NOT SET'}`);
    console.log(`${status.defaults.cod ? '✅' : '⭕'} ${'COD (fallback)'.padEnd(20)} ${status.defaults.cod || 'NOT SET'}`);
    console.log(`   Undeposited id known: ${status.undepositedAccountId || '(unset — payments are judged on their account_name)'}`);
    if (status.ready < status.total) {
        console.log(`   ⚠️ ${status.ready}/${status.total} channels mapped — the rest still file under Undeposited Funds`);
    }
}

/** What account_id do the receipts Books already holds sit in? */
async function scanPayments() {
    const byAccount = new Map();
    let scanned = 0;
    for (let page = 1; page <= PAGES; page++) {
        let rows = [];
        try {
            const res = await zohoService.zohoRequest('get', `${zohoService.BOOKS_BASE()}/customerpayments`, null, { limit: 200, page });
            rows = res.customerpayments || [];
        } catch (err) {
            console.log(`   page ${page} failed: ${err.message}`);
            break;
        }
        if (!rows.length) break;
        scanned += rows.length;
        for (const p of rows) {
            const key = `${p.account_id || '(none)'}|${p.account_name || '(none)'}`;
            const hit = byAccount.get(key) || { count: 0, amount: 0, modes: new Set() };
            hit.count++;
            hit.amount += parseFloat(p.amount) || 0;
            hit.modes.add(p.payment_mode || '?');
            byAccount.set(key, hit);
        }
        if (rows.length < 200) break;
    }

    console.log(`\n── Deposit accounts seen on the last ${scanned} receipts ──`);
    if (!byAccount.size) return console.log('   nothing scanned');
    [...byAccount.entries()]
        .sort((a, b) => b[1].count - a[1].count)
        .forEach(([key, v]) => {
            const [id, name] = key.split('|');
            console.log(`   ${id.padEnd(22)} ${name.padEnd(28)} ${String(v.count).padStart(5)} receipts  ₹${v.amount.toFixed(2)}  modes: ${[...v.modes].join(',')}`);
        });
    console.log('   (an id listed here is a real account this org can write to — the unmapped clearing accounts have to come from finance or the Books UI)');
}

/** Per-order resolution preview, straight off the hub tables. */
async function resolveOrders() {
    if (!ORDERS.length) return;
    console.log('\n── How these orders would be deposited ──');
    for (const order of ORDERS) {
        let gateway = '';
        try {
            const rows = await dbAdapter.query(
                `SELECT original_payload FROM zoho_sync_log WHERE shopify_order_id = ? ORDER BY created_at DESC LIMIT 1`,
                [order]
            );
            const payload = rows[0]?.original_payload;
            const o = payload ? (typeof payload === 'string' ? JSON.parse(payload) : payload) : {};
            gateway = clearing.orderGatewayText(o);
        } catch (e) { /* no sync row */ }

        let carrier = '';
        try {
            const rows = await dbAdapter.query(
                `SELECT carrier, courier_name FROM shipments WHERE REGEXP_REPLACE(order_id, '^#', '') = ? ORDER BY COALESCE(delivered_at, updated_at, created_at) DESC LIMIT 1`,
                [order]
            );
            carrier = rows[0]?.carrier || '';
        } catch (e) { /* no shipment row */ }

        const isCod = clearing.COD_TEXT.test(gateway);
        const hit = clearing.resolveClearingAccount(isCod
            ? { mode: 'cod', carrier, gateway }
            : { mode: 'prepaid', gateway });
        console.log(`   #${order}: ${isCod ? 'COD' : 'prepaid'} gateway="${gateway || '?'}" platform="${carrier || '?'}" → ` +
            (hit ? `${hit.label} (${hit.accountId})` : 'UNMAPPED — Books holds it in Undeposited Funds'));
    }
}

/**
 * The chart lives at /chartofaccounts — /accounts is not a Books route and
 * answers 404 "Invalid URL Passed". Probing it still beats assuming it: the
 * scope this org's refresh token was minted with (ZohoBooks.invoices/creditnotes/
 * customerpayments/contacts/settings) excludes ZohoBooks.accountants.READ, so it
 * answers 401 today. scripts/zoho_list_chart.js carries the full behaviour.
 */
async function tryChart() {
    try {
        const res = await zohoService.zohoRequest('get', `${zohoService.BOOKS_BASE()}/chartofaccounts`, null, { per_page: 200, filter_by: 'AccountType.All' });
        console.log('\n── Chart of accounts (now readable!) ──');
        for (const a of res.accounts || []) {
            console.log(`   ${String(a.account_id).padEnd(22)} ${a.name} (${a.account_type}/${a.account_subtype || ''})`);
        }
    } catch (err) {
        console.log(`\n   /chartofaccounts still unreadable: ${err.message}`);
        console.log('   → ids must come from the Books UI (open the account, copy the number in the address bar) or from the receipt scan above');
    }
}

(async () => {
    console.log(`Zoho clearing accounts · org ${process.env.ZOHO_ORGANIZATION_ID || '(unset)'} · ${bare(new Date().toISOString())}`);
    printMapping();
    await scanPayments();
    await resolveOrders();
    if (flag('chart')) await tryChart();
    console.log('');
    process.exit(0);
})().catch(err => {
    console.error(`❌ ${err.message}`);
    process.exit(1);
});
