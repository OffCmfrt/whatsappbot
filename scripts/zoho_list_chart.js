/**
 * zoho_list_chart.js — print the chart of accounts and the clearing candidates
 *
 * Zoho Books serves the chart at GET /chartofaccounts (NOT /accounts, which is
 * why earlier probes reported "Invalid URL Passed"). Measured live: the route
 * answers 401 for the refresh token in .env, because it was minted without
 * ZohoBooks.accountants.READ (see scripts/zoho_get_refresh_token.js). Once the
 * token carries that scope, this prints every account id and the env lines to
 * paste; until then the ids have to be read off the Books UI or off an existing
 * receipt (scripts/zoho_clearing_accounts.js).
 *
 * READ ONLY. No writes.
 *
 * Usage:
 *   node scripts/zoho_list_chart.js                 every account, grouped
 *   node scripts/zoho_list_chart.js --grep=cod      only names matching text
 */
require('dotenv').config();

const zohoService = require('../src/services/zohoService');
const clearing = require('../src/services/zohoClearingService');

const ARGV = process.argv.slice(2);
const flag = (name, dflt) => {
    const hit = ARGV.find(a => a.startsWith(`--${name}=`));
    return hit ? hit.split('=').slice(1).join('=') : (ARGV.includes(`--${name}`) ? true : dflt);
};
const GREP = String(flag('grep', '')).toLowerCase().trim();

(async () => {
    const all = [];
    for (let page = 1; page <= 10; page++) {
        const res = await zohoService.zohoRequest('get', `${zohoService.BOOKS_BASE()}/chartofaccounts`, null, {
            per_page: 200, page, filter_by: 'AccountType.All'
        });
        const rows = res.accounts || res.chartofaccounts || [];
        all.push(...rows);
        if (rows.length < 200) break;
    }

    if (!all.length) {
        console.log('endpoint answered but returned no rows — check the response shape');
        process.exit(0);
    }

    console.log(`\n${all.length} accounts in org ${process.env.ZOHO_ORGANIZATION_ID}\n`);
    const wanted = ['easebuzz', 'razorpay', 'shiprocket', 'delhivery', 'cod', 'clearing', 'settlement', 'undeposited', 'gateway', 'payment'];
    const isClearing = a => wanted.some(w => String(a.name).toLowerCase().includes(w) || String(a.account_type || '').toLowerCase().includes(w));

    const matches = all.filter(a => !GREP || String(a.name).toLowerCase().includes(GREP) || isClearing(a));
    for (const a of matches.sort((x, y) => String(x.account_type).localeCompare(String(y.account_type)) || String(x.name).localeCompare(String(y.name)))) {
        const mapped = clearing.clearingMapStatus().channels.find(c => String(c.accountId) === String(a.account_id));
        console.log(`   ${String(a.account_id).padEnd(22)} ${String(a.name).padEnd(34)} ${(a.account_type || '').padEnd(20)} ${(a.account_code || '').padEnd(6)} ${mapped ? `◀ already mapped as ${mapped.label}` : (a.is_system_account ? '(system)' : '')}`);
    }

    console.log('\n── Copy these into env ──');
    const pick = (namePart) => all.filter(a => String(a.name).toLowerCase().includes(namePart));
    const report = (envName, part) => {
        const hits = pick(part);
        console.log(`${envName}=${hits.length === 1 ? hits[0].account_id : ''}   ${hits.length ? `candidates: ${hits.map(h => h.name).join(' | ')}` : `no account named "*${part}*" found`}`);
    };
    report('ZOHO_EASEBUZZ_CLEARING_ACCOUNT_ID', 'easebuzz');
    report('ZOHO_RAZORPAY_CLEARING_ACCOUNT_ID', 'razorpay');
    report('ZOHO_SHIPROCKET_COD_CLEARING_ACCOUNT_ID', 'shiprocket');
    report('ZOHO_DELHIVERY_COD_CLEARING_ACCOUNT_ID', 'delhivery');
    console.log('');
    process.exit(0);
})().catch(err => {
    console.error(`❌ ${err.message}`);
    if (/not authorized/i.test(err.message)) {
        console.error(`
This token cannot read the chart of accounts. Two ways forward:

  A. No setup — read each id in the Books UI:
     Settings (gear) > Chart of Accounts > open the account > the long 19-digit
     number in the browser's address bar is the account_id. Do not use the short
     "Account Code" column; that is not it.

  B. One-time — give the token the scope, then this script prints all of them:
     1. node scripts/zoho_get_refresh_token.js      (already lists the scope)
     2. open the printed URL, Accept, copy code= from the address bar
     3. node scripts/zoho_get_refresh_token.js <code>
     4. set the new ZOHO_REFRESH_TOKEN in .env AND on Render
     5. delete tmp/.zoho_token.json (locally) — a cached access token is reused
        until it expires, so the OLD scopes would keep answering 401 for up to
        an hour and the change would look like it never happened. On Render a
        restart clears it. Then re-run me.
`);
    }
    process.exit(1);
});
