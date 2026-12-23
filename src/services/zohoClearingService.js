// ============================================================
// ZOHO CLEARING ACCOUNT MAP
// A Books customer payment written without `account_id` is deposited into
// "Undeposited Funds" — the holding ledger that sits between "the customer
// paid" and "the money reached the bank". Every payment this middleware
// records used to omit it, so the whole sales ledger accumulated there and
// finance had to move it by hand.
//
// Two independent axes decide where a rupee lands:
//   prepaid → which GATEWAY took the money (Easebuzz, Razorpay)
//   COD     → which PLATFORM collects and remits it (Shiprocket, Delhivery)
// COD deliberately keys off shipments.carrier (who the parcel was booked
// with) and NOT courier_name: a Delhivery waybill bought through Shiprocket
// is settled on Shiprocket's COD cycle, so it belongs in Shiprocket COD
// Clearing even though the tracking page says Delhivery.
//
// Account ids are read from the environment (see .env.example). They are
// deliberately not hard-coded: they are per-organisation numbers, and a
// wrong one books real money into the wrong ledger.
// ============================================================

// Placeholders people paste into env without changing them.
const PLACEHOLDER = /^(change_?me|todo|fix_?me|xxx+|none|null|your_.*|)$/i;

// Gateway/carrier text that means "the customer pays the courier".
const COD_TEXT = /\b(cod|cash[- _]on[- _]delivery|cash[- _]ondelivery|cash on delivery|cash)\b/i;

// ── Channels ────────────────────────────────────────────────
// `match` is tested against the free-text the caller has (Shopify gateway
// names, or the hub's carrier string). Order matters: the first hit wins.
const PREPAID_CHANNELS = [
    { key: 'easebuzz', label: 'Prepaid (Easebuzz)', env: 'ZOHO_EASEBUZZ_CLEARING_ACCOUNT_ID', match: /ease\s*-?\s*buzz/i },
    { key: 'razorpay', label: 'Prepaid (Razorpay)', env: 'ZOHO_RAZORPAY_CLEARING_ACCOUNT_ID', match: /razor\s*-?\s*pay/i }
];

const COD_CHANNELS = [
    { key: 'shiprocket', label: 'COD (Shiprocket)', env: 'ZOHO_SHIPROCKET_COD_CLEARING_ACCOUNT_ID', match: /ship\s*-?\s*rocket/i },
    { key: 'delhivery', label: 'COD (Delhivery)', env: 'ZOHO_DELHIVERY_COD_CLEARING_ACCOUNT_ID', match: /delhivery/i }
];

// Anything else finance wants split out, without a code change:
//   ZOHO_PAYMENT_ACCOUNT_MAP={"gokwik":"380663900000xxxxxxx","paytm":"380663900000yyyyyyy"}
// Extra keys apply to both axes (matched against gateway for prepaid,
// carrier for COD) and are tried after the named channels.
function loadExtraChannels() {
    const raw = String(process.env.ZOHO_PAYMENT_ACCOUNT_MAP || '').trim();
    if (!raw || raw.startsWith('{') === false) return [];
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        console.warn(`⚠️ Zoho clearing: ZOHO_PAYMENT_ACCOUNT_MAP is not valid JSON (${e.message}) — ignored`);
        return [];
    }
    return Object.entries(parsed || {}).map(([name, id]) => ({
        key: String(name).toLowerCase(),
        label: `Mapped (${name})`,
        env: 'ZOHO_PAYMENT_ACCOUNT_MAP',
        accountId: String(id || '').trim(),
        match: new RegExp(String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
    })).filter(c => c.accountId && !PLACEHOLDER.test(c.accountId));
}

function envAccountId(name) {
    const value = String(process.env[name] || '').trim().replace(/^["']|["']$/g, '');
    return (!value || PLACEHOLDER.test(value)) ? '' : value;
}

/**
 * The Books account that "no deposit account" resolves to, when known. Used
 * only to recognise an already-undeposited receipt so an exchange payment
 * move can fix the deposit instead of faithfully copying the mistake.
 * Observed live in this organisation as account_id 3806639000000000456.
 */
function undepositedAccountId() {
    return envAccountId('ZOHO_UNDEPOSITED_ACCOUNT_ID');
}

function isUndeposited(accountId) {
    const known = undepositedAccountId();
    return !accountId || (!!known && String(accountId) === known);
}

/**
 * Is this recorded receipt sitting in the holding account?
 *
 * The name is the reliable half: Books returns `account_name` on every payment
 * row, while the Undeposited Funds account id is a per-organisation number no
 * code should assume. A payment whose name we cannot read is judged on its
 * account id alone, so an unset env never turns a real ledger into "unmapped".
 */
function isUndepositedReceipt(payment) {
    if (!payment) return true;
    if (/undeposited/i.test(String(payment.account_name || ''))) return true;
    return isUndeposited(payment.account_id);
}

/**
 * The text a channel is matched against, straight off a Shopify order.
 *
 * `payment_gateway_names` records the CHECKOUT, not the rail. Verified live on
 * org 60070763594: a prepaid order reads "Gokwik UPI" there while the actual
 * processor sits in note_attributes as `Payment_Provider_Name = easebuzz`
 * (alongside `Payment_Provider_Payment_ID`, e.g. "E2612231DEE8BH"). Matching the
 * gateway name alone left 266 of 268 recent prepaid orders unresolved, so the
 * provider notes are part of the text. Payment_Method / Payment_Sub_Method are
 * deliberately excluded — they say "UPI" or "@okhdfcbank", which is the customer's
 * instrument, not where the money settles.
 */
const PROVIDER_NOTE = /payment[_\s-]?provider|payment[_\s-]?gateway|processor|payment[_\s-]?rail/i;

function orderGatewayText(order) {
    if (!order) return '';
    const names = Array.isArray(order.payment_gateway_names)
        ? order.payment_gateway_names.join(' ')
        : String(order.payment_gateway_names || '');
    const notes = (order.note_attributes || [])
        .filter(n => n && PROVIDER_NOTE.test(String(n.name || '')))
        .map(n => String(n.value || ''))
        .join(' ');
    return `${names} ${order.gateway || ''} ${notes}`.replace(/\s+/g, ' ').trim();
}

/**
 * Which Books account should receive this payment?
 *
 * @param {object}  o
 * @param {string} [o.mode]      'cod' | 'prepaid'; inferred from the text when absent
 * @param {string} [o.gateway]   Shopify payment_gateway_names / gateway / payment_mode
 * @param {string} [o.carrier]   shipments.carrier — the booking platform, not the courier
 * @returns {{ accountId: string, channel: string, label: string, source: string }|null}
 */
function resolveClearingAccount({ mode, gateway = '', carrier = '' } = {}) {
    const gatewayText = String(gateway || '');
    const carrierText = String(carrier || '');
    const isCod = mode === 'cod' || (!mode && COD_TEXT.test(`${gatewayText} ${carrierText}`));

    if (isCod) {
        // Carrier first: COD is remitted by whoever the parcel was booked with.
        const hit = [...COD_CHANNELS, ...loadExtraChannels()]
            .find(c => c.match.test(carrierText) || c.match.test(gatewayText));
        const accountId = hit ? (hit.accountId || envAccountId(hit.env)) : '';
        if (accountId) {
            return { accountId, channel: hit.key, label: hit.label, source: hit.env };
        }
        const fallback = envAccountId('ZOHO_COD_DEFAULT_CLEARING_ACCOUNT_ID');
        if (fallback) {
            return { accountId: fallback, channel: 'cod_default', label: 'COD (default)', source: 'ZOHO_COD_DEFAULT_CLEARING_ACCOUNT_ID' };
        }
        return null;
    }

    const hit = [...PREPAID_CHANNELS, ...loadExtraChannels()]
        .find(c => c.match.test(gatewayText) || c.match.test(carrierText));
    const accountId = hit ? (hit.accountId || envAccountId(hit.env)) : '';
    if (accountId) {
        return { accountId, channel: hit.key, label: hit.label, source: hit.env };
    }
    const fallback = envAccountId('ZOHO_PREPAID_DEFAULT_CLEARING_ACCOUNT_ID');
    if (fallback) {
        return { accountId: fallback, channel: 'prepaid_default', label: 'Prepaid (default)', source: 'ZOHO_PREPAID_DEFAULT_CLEARING_ACCOUNT_ID' };
    }
    return null;
}

/**
 * Return-coupon settlements (a 100%-discount order billed at list price and
 * zeroed by a coupon payment) collect no cash through any gateway, so they
 * must not be deposited into Easebuzz/Razorpay clearing — that would report
 * settlements the gateway never made. Finance can give them their own ledger;
 * without it the receipt stays where it belongs, in the holding account.
 */
function resolveCouponSettlementAccount() {
    const accountId = envAccountId('ZOHO_COUPON_SETTLEMENT_ACCOUNT_ID');
    if (!accountId) return null;
    return { accountId, channel: 'coupon', label: 'Return Coupon Settlement', source: 'ZOHO_COUPON_SETTLEMENT_ACCOUNT_ID' };
}

// One-line ops notice: the mapping being half-configured is the whole bug,
// and it is invisible until someone reads a Books payment.
let mapAnnounced = false;
function announceMappingOnce() {
    if (mapAnnounced) return;
    mapAnnounced = true;
    const { channels, ready } = clearingMapStatus();
    if (ready === channels.length) {
        console.log(`💳 Zoho clearing: all ${channels.length} deposit accounts mapped`);
    } else {
        const missing = channels.filter(c => !c.accountId).map(c => `${c.label} → ${c.env}`).join(', ');
        console.warn(`⚠️ Zoho clearing: ${ready}/${channels.length} deposit accounts mapped — unmapped payments still land in Undeposited Funds (missing: ${missing})`);
    }
}

/** What is configured right now — for the dashboard and the discovery script. */
function clearingMapStatus() {
    const channels = [...PREPAID_CHANNELS, ...COD_CHANNELS].map(c => {
        const accountId = envAccountId(c.env);
        return { key: c.key, label: c.label, env: c.env, accountId, configured: !!accountId };
    });
    const extras = loadExtraChannels().map(c => ({ key: c.key, label: c.label, env: c.env, accountId: c.accountId, configured: true }));
    const defaults = {
        prepaid: envAccountId('ZOHO_PREPAID_DEFAULT_CLEARING_ACCOUNT_ID'),
        cod: envAccountId('ZOHO_COD_DEFAULT_CLEARING_ACCOUNT_ID')
    };
    return {
        channels: [...channels, ...extras],
        ready: channels.filter(c => c.configured).length + extras.length,
        total: channels.length,
        defaults,
        undepositedAccountId: undepositedAccountId()
    };
}

module.exports = {
    resolveClearingAccount,
    resolveCouponSettlementAccount,
    clearingMapStatus,
    announceMappingOnce,
    isUndeposited,
    isUndepositedReceipt,
    undepositedAccountId,
    // Exported so callers and read-only scripts classify COD with the SAME test
    // the resolver uses. A local /\b(cod|cash)\b/ misses "cash_on_delivery",
    // because \b does not hold before an underscore.
    COD_TEXT,
    orderGatewayText,
    // exported for tests
    PREPAID_CHANNELS,
    COD_CHANNELS
};
