const axios = require('axios');
const { dbAdapter } = require('../database/db');
const { getBreaker } = require('../utils/circuitBreaker');

// ============================================================
// ZOHO API CLIENT — OAuth2 + Books + Inventory
// Handles token refresh, rate limiting, and retry logic.
// ============================================================

// Books AND Inventory transactional APIs only accept the www.zohoapis.* domain
// (books.zoho.in / inventory.zoho.in return 400 "Use the zohoapis domain")
const tldOf = (d) => (d || '').split('.').slice(1).join('.') || 'in';
const BOOKS_BASE = () => `https://www.zohoapis.${tldOf(process.env.ZOHO_BOOKS_DOMAIN || 'zoho.in')}/books/v3`;
const INVENTORY_BASE = () => `https://www.zohoapis.${tldOf(process.env.ZOHO_INVENTORY_DOMAIN || 'zoho.in')}/inventory/v1`;
const ACCOUNTS_BASE = () => `https://accounts.${process.env.ZOHO_BOOKS_DOMAIN || 'zoho.in'}/oauth/v2/token`;

const ORG_ID = () => process.env.ZOHO_ORGANIZATION_ID || '';

// Token cache — refreshed automatically before expiry. Also mirrored to disk
// when possible: Zoho throttles the token endpoint itself ("too many requests
// continuously" for minutes), so every short-lived script run minting a new
// token is what triggers those blocks.
let tokenCache = {
    access_token: null,
    expires_at: 0
};

const TOKEN_CACHE_FILE = process.env.ZOHO_TOKEN_CACHE_FILE
    || require('path').join(__dirname, '..', '..', 'tmp', '.zoho_token.json');

function readTokenCache() {
    try {
        const saved = JSON.parse(require('fs').readFileSync(TOKEN_CACHE_FILE, 'utf8'));
        if (saved?.access_token && saved?.expires_at) tokenCache = { ...saved };
    } catch (e) { /* no cache — refresh normally */ }
}

function writeTokenCache() {
    try {
        const fs = require('fs');
        const path = require('path');
        fs.mkdirSync(path.dirname(TOKEN_CACHE_FILE), { recursive: true });
        fs.writeFileSync(TOKEN_CACHE_FILE, JSON.stringify(tokenCache));
    } catch (e) { /* read-only filesystem (Render) — memory cache is enough */ }
}

// Rate limiter — Books' org limit is ~100 req/min; pace well below it so
// concurrent workers never trigger 429 storms (Zoho's cooldowns cost minutes)
const rateBucket = {
    tokens: parseInt(process.env.ZOHO_RATE_BURST || '10', 10),
    max: parseInt(process.env.ZOHO_RATE_BURST || '10', 10),
    refillRate: parseFloat(process.env.ZOHO_RATE_PER_SEC || '0.85'),
    lastRefill: Date.now()
};

function refillTokens() {
    const now = Date.now();
    const elapsed = (now - rateBucket.lastRefill) / 1000;
    rateBucket.tokens = Math.min(rateBucket.max, rateBucket.tokens + elapsed * rateBucket.refillRate);
    rateBucket.lastRefill = now;
}

async function waitForSlot() {
    refillTokens();
    if (rateBucket.tokens >= 1) {
        rateBucket.tokens -= 1;
        return;
    }
    const waitMs = Math.ceil((1 - rateBucket.tokens) / rateBucket.refillRate * 1000);
    await new Promise(r => setTimeout(r, waitMs));
    refillTokens();
    rateBucket.tokens -= 1;
}

// ============================================================
// OAuth2 Token Management
// ============================================================

let tokenRefreshPromise = null;

async function getAccessToken(force = false) {
    // A token minted by an earlier run is still good — reuse it instead of
    // asking Zoho for another one.
    if (!tokenCache.access_token) readTokenCache();

    // Return cached token if still valid (with 60s buffer)
    if (!force && tokenCache.access_token && Date.now() < tokenCache.expires_at - 60000) {
        return tokenCache.access_token;
    }

    // Zoho invalidates the previously issued access token when a new one is
    // minted, so concurrent refreshes (parallel sync jobs) race each other and
    // leave the losers holding a dead token — every request then fails with
    // 400 "invalid oauth token". Collapse them into a single refresh.
    if (!tokenRefreshPromise) {
        tokenRefreshPromise = refreshAccessToken().finally(() => { tokenRefreshPromise = null; });
    }
    return tokenRefreshPromise;
}

async function refreshAccessToken() {
    const clientId = process.env.ZOHO_CLIENT_ID;
    const clientSecret = process.env.ZOHO_CLIENT_SECRET;
    const refreshToken = process.env.ZOHO_REFRESH_TOKEN;

    if (!clientId || !clientSecret || !refreshToken) {
        throw new Error('Zoho OAuth credentials not configured (ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET, ZOHO_REFRESH_TOKEN)');
    }

    const res = await getBreaker('zoho', 'MUTATE_UNKNOWN', 'refreshAccessToken', request => request())
        .fire(() => axios.post(ACCOUNTS_BASE(), new URLSearchParams({
            client_id: clientId,
            client_secret: clientSecret,
            refresh_token: refreshToken,
            grant_type: 'refresh_token'
        }).toString(), {
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
        }));

    if (!res.data.access_token) {
        throw new Error('Zoho token refresh failed: no access_token in response');
    }

    tokenCache.access_token = res.data.access_token;
    tokenCache.expires_at = Date.now() + (res.data.expires_in || 3600) * 1000;
    writeTokenCache();

    console.log('🔑 Zoho access token refreshed');
    return tokenCache.access_token;
}

// ============================================================
// Generic Request Helper
// ============================================================

async function zohoRequest(method, url, data = null, params = {}) {
    await waitForSlot();

    const maxRetries = 2;
    // Rate limits (429 / "too many requests") get their own, much larger
    // budget: Zoho imposes multi-minute cooldowns after a storm, so short
    // backoffs just burn retries. Wait it out instead.
    const rateLimitDelays = [10000, 20000, 30000, 45000, 60000, 60000];
    let rateLimitRetries = 0;
    let forceRefresh = false;
    let authRetried = false;
    let attempt = 0;

    // Retry with exponential backoff
    while (true) {
        // Fetched each iteration so an auth retry picks up the fresh token.
        // The token endpoint has its own throttle, so a refused refresh is a
        // wait-and-retry, not a failed operation.
        let token;
        try {
            token = await getAccessToken(forceRefresh);
        } catch (err) {
            const refreshLimited = /too many requests/i.test(
                `${err.response?.data?.error_description || ''} ${err.response?.data?.error || ''}`
            );
            if (refreshLimited && rateLimitRetries < rateLimitDelays.length) {
                const delay = rateLimitDelays[rateLimitRetries++];
                console.warn(`⚠️ Zoho token refresh throttled — cooling down ${delay / 1000}s (rate retry ${rateLimitRetries}/${rateLimitDelays.length})`);
                await new Promise(r => setTimeout(r, delay));
                continue;
            }
            throw new Error(`Zoho auth error: ${err.response?.data?.error_description || err.message}`);
        }
        forceRefresh = false;
        const config = {
            method,
            url,
            headers: {
                'Authorization': `Zoho-oauthtoken ${token}`,
                'X-composer-orgid': ORG_ID(),
                'Content-Type': 'application/json'
            },
            params,
            timeout: 30000
        };

        if (data && (method === 'post' || method === 'put' || method === 'patch')) {
            config.data = data;
        }

        try {
            const res = await axios(config);
            return res.data;
        } catch (err) {
            const status = err.response?.status;
            // Cached token was revoked server-side (Zoho caps active access
            // tokens per app — another process refreshing can invalidate
            // ours). Force a refresh and retry once.
            if (status === 401 && !authRetried) {
                authRetried = true;
                forceRefresh = true;
                console.warn('⚠️ Zoho API 401 — forcing token refresh and retrying');
                continue;
            }
            // A refresh by another process can also come back as a 400
            // "invalid oauth token" — same cure: mint a fresh token once.
            const tokenRejected = status === 400 && /invalid\s*(oauth|token)|access token/i.test(
                `${err.response?.data?.error || ''} ${err.response?.data?.message || ''} ${err.response?.data?.error_description || ''}`
            );
            if (tokenRejected && !authRetried) {
                authRetried = true;
                forceRefresh = true;
                console.warn('⚠️ Zoho API 400 invalid token — forcing token refresh and retrying');
                continue;
            }
            // Zoho signals rate limiting with a 400 "Access Denied / too many
            // requests" body (not 429) — treat it as retryable too
            const rateLimited = err.response?.data && /too many requests/i.test(
                `${err.response.data.error_description || ''} ${err.response.data.message || ''}`
            );
            if ((status === 429 || rateLimited) && rateLimitRetries < rateLimitDelays.length) {
                const delay = rateLimitDelays[rateLimitRetries++];
                console.warn(`⚠️ Zoho API ${status} rate limited — cooling down ${delay / 1000}s (rate retry ${rateLimitRetries}/${rateLimitDelays.length})`);
                await new Promise(r => setTimeout(r, delay));
                continue;
            }
            if (status >= 500 && attempt < maxRetries) {
                attempt++;
                const delay = Math.pow(2, attempt) * 2000;
                console.warn(`⚠️ Zoho API ${status}, retrying in ${delay}ms (attempt ${attempt})`);
                await new Promise(r => setTimeout(r, delay));
                continue;
            }
            const msg = err.response?.data?.message || err.message;
            throw new Error(`Zoho API error (${status || 'network'}): ${msg}`);
        }
    }
}

// ============================================================
// Zoho Books — Invoices
// ============================================================

async function createInvoice(invoicePayload) {
    const url = `${BOOKS_BASE()}/invoices`;
    const result = await zohoRequest('post', url, invoicePayload);
    return result.invoice;
}

async function getInvoice(invoiceId) {
    const url = `${BOOKS_BASE()}/invoices/${invoiceId}`;
    const result = await zohoRequest('get', url);
    return result.invoice;
}

async function searchInvoice(filters = {}) {
    const url = `${BOOKS_BASE()}/invoices`;
    const result = await zohoRequest('get', url, null, filters);
    return result.invoices || [];
}

async function voidInvoice(invoiceId) {
    const url = `${BOOKS_BASE()}/invoices/${invoiceId}/status/void`;
    const result = await zohoRequest('post', url);
    return result;
}

async function deleteInvoice(invoiceId) {
    const url = `${BOOKS_BASE()}/invoices/${invoiceId}`;
    return zohoRequest('delete', url);
}

async function bulkDeleteInvoices(invoiceIds) {
    const url = `${BOOKS_BASE()}/invoices`;
    return zohoRequest('delete', url, null, { invoice_ids: invoiceIds.join(',') });
}

async function markInvoiceSent(invoiceId) {
    const url = `${BOOKS_BASE()}/invoices/${invoiceId}/status/sent`;
    return zohoRequest('post', url);
}

/**
 * Add a comment/note to an invoice in Zoho Books.
 * Used to document exchanges, returns, etc. directly on the invoice.
 */
async function addInvoiceComment(invoiceId, commentText) {
    const url = `${BOOKS_BASE()}/invoices/${invoiceId}/comments`;
    const result = await zohoRequest('post', url, { description: commentText });
    return result;
}

async function deleteCreditNote(creditNoteId) {
    const url = `${BOOKS_BASE()}/creditnotes/${creditNoteId}`;
    return zohoRequest('delete', url);
}

async function deletePayment(paymentId) {
    const url = `${BOOKS_BASE()}/customerpayments/${paymentId}`;
    return zohoRequest('delete', url);
}

// ============================================================
// Zoho Books — Credit Notes (for returns/RTO)
// ============================================================

async function createCreditNote(creditNotePayload) {
    const url = `${BOOKS_BASE()}/creditnotes`;
    // Books links the credit note to the invoice ONLY when invoice_id is
    // passed as a QUERY PARAMETER — in the body it is ignored, which fails
    // with "Select the associated invoice number or invoice type".
    const { invoice_id, ...body } = creditNotePayload;
    const params = invoice_id ? { invoice_id } : {};
    const result = await zohoRequest('post', url, body, params);
    return result.creditnote;
}

async function getCreditNote(creditNoteId) {
    const url = `${BOOKS_BASE()}/creditnotes/${creditNoteId}`;
    const result = await zohoRequest('get', url);
    return result.creditnote;
}

/**
 * Re-line an existing credit note. Only needed to repair a note that was
 * booked without a size (so it links no catalog item and never restocks);
 * Books refuses the call once a note is settled, so callers must treat a
 * failure as "leave the document alone", not as a retryable error.
 */
async function updateCreditNote(creditNoteId, creditNotePayload) {
    const url = `${BOOKS_BASE()}/creditnotes/${creditNoteId}`;
    const result = await zohoRequest('put', url, creditNotePayload);
    return result.creditnote;
}

/**
 * Apply a credit note to the invoice it reverses, so the invoice's balance
 * actually drops. A credit note created "against" an invoice is not always
 * applied by Books — it can stay as unused customer credit, leaving the
 * invoice looking unpaid even though the return is booked.
 */
async function applyCreditNote(creditNoteId, invoiceId, amount) {
    const url = `${BOOKS_BASE()}/creditnotes/${creditNoteId}/invoices`;
    const result = await zohoRequest('post', url, {
        invoices: [{ invoice_id: invoiceId, amount_applied: amount }]
    });
    return result;
}

/**
 * Pay a credit note out instead of spending it.
 *
 * Applying is the right move while the invoice still owes money. Once the
 * invoice is settled the note can never be applied — the only thing that closes
 * it is sending the money back, which Books records as a refund against a
 * bank/cash account. `from_account_id` must be a real account id from the
 * organisation's chart of accounts; guessing one posts a false cash movement,
 * so callers have to supply it explicitly.
 */
async function refundCreditNote(creditNoteId, { amount, date, from_account_id, refund_mode = 'bank', reference_number, description }) {
    const url = `${BOOKS_BASE()}/creditnotes/${creditNoteId}/refunds`;
    const body = {
        amount,
        date: date || new Date().toISOString().split('T')[0],
        refund_mode,
        from_account_id
    };
    if (reference_number) body.reference_number = reference_number;
    if (description) body.description = description;
    return zohoRequest('post', url, body);
}

async function listCreditNoteRefunds(creditNoteId) {
    const url = `${BOOKS_BASE()}/creditnotes/${creditNoteId}/refunds`;
    const result = await zohoRequest('get', url);
    return result.creditnote_refunds || [];
}

/**
 * Void a credit note. Unlike an invoice, an unapplied note can be voided at any
 * time — but voiding removes the customer's claim on the money, so it is only
 * ever correct for a document that duplicates another one.
 */
async function voidCreditNote(creditNoteId) {
    const url = `${BOOKS_BASE()}/creditnotes/${creditNoteId}/status/void`;
    return zohoRequest('post', url);
}

/**
 * Search credit notes. Books filters `reference_number` and `search_text`
 * server-side (verified against production: reference_number=RTO-61484 returns
 * that one note, search_text=61484 returns every note naming the order), so a
 * duplicate lookup no longer has to page the whole ledger. The previous
 * implementation scanned only the 5 newest pages (~1,000 notes) and filtered
 * locally — with 2,400+ notes in the FY and ~100 created a day, an order's own
 * note fell out of that window within days, the dedupe check reported "no
 * existing note" and a second/third credit note was written against the same
 * invoice.
 */
async function searchCreditNotes({ reference_number, search_text, page_limit = 20 } = {}) {
    const filters = {};
    if (reference_number) filters.reference_number = String(reference_number).trim();
    else if (search_text) filters.search_text = String(search_text).trim();

    const all = [];
    for (let page = 1; page <= page_limit; page++) {
        const result = await zohoRequest('get', `${BOOKS_BASE()}/creditnotes`, null, { ...filters, page, per_page: 200 });
        const notes = result.creditnotes || [];
        all.push(...notes);
        if (notes.length < 200) break;
    }
    // Keep the exact-match guarantee: a server-side filter can also return
    // notes whose reference merely contains the value.
    if (reference_number) {
        const ref = String(reference_number).trim();
        return all.filter(cn => String(cn.reference_number || '').trim() === ref);
    }
    return all;
}

async function updateInvoice(invoiceId, invoicePayload, reason) {
    const url = `${BOOKS_BASE()}/invoices/${invoiceId}`;
    if (reason) invoicePayload.reason = reason;
    const result = await zohoRequest('put', url, invoicePayload);
    return result.invoice;
}

// ============================================================
// Zoho Books — Payments (COD reconciliation)
// ============================================================

async function recordPayment(paymentPayload) {
    const url = `${BOOKS_BASE()}/customerpayments`;
    try {
        const result = await zohoRequest('post', url, paymentPayload);
        return result.payment;
    } catch (err) {
        // A deposit account this org does not have (typo, an account merged
        // away, a scope change) must not cost the order its reconciliation.
        // "Invoice unpaid" is what the operator sees as broken; "invoice paid
        // but sitting in Undeposited Funds" is the old, fixable behaviour.
        if (paymentPayload && paymentPayload.account_id && isAccountRejection(err)) {
            const { account_id, ...withoutAccount } = paymentPayload;
            console.warn(`⚠️ Zoho: account_id ${account_id} rejected (${err.message}) — recording the payment without a deposit account`);
            const result = await zohoRequest('post', url, withoutAccount);
            return result.payment;
        }
        throw err;
    }
}

/**
 * Books answers a deposit account it will not accept with a 400 naming the
 * account — "Invalid account_id", "Account ... does not exist", "You are not
 * authorized to access the account". Deliberately narrow: a network error must
 * never trigger the retry, because the original POST may have landed and a
 * second one would record the money twice.
 */
function isAccountRejection(err) {
    const msg = String((err && err.message) || '');
    return /account/i.test(msg)
        && /invalid|not\s+(a\s+)?(valid|found)|does\s+not\s+exist|doesn'?t\s+exist|unauthoriz|not\s+authorized|permission|restricted/i.test(msg);
}

async function getPayments(invoiceId, invoiceNumber = null) {
    // If we have the invoice_id, use the direct endpoint — the list API's
    // invoice_number filter is silently ignored by Books
    if (invoiceId) {
        const url = `${BOOKS_BASE()}/invoices/${invoiceId}/payments`;
        try {
            const result = await zohoRequest('get', url);
            return result.payments || result.customerpayments || [];
        } catch (e) {
            // Fallback: some invoice statuses don't support this endpoint
            if (!invoiceNumber) return [];
        }
    }
    const url = `${BOOKS_BASE()}/customerpayments`;
    const params = invoiceNumber ? { invoice_number: invoiceNumber } : {};
    const result = await zohoRequest('get', url, null, params);
    let payments = result.customerpayments || result.payments || [];
    if (invoiceNumber) {
        payments = payments.filter(p => {
            const nums = p.invoice_numbers || p.invoices || '';
            return String(nums).includes(invoiceNumber);
        });
    }
    return payments;
}

// ============================================================
// Zoho Books — Customers
// ============================================================

async function createCustomer(customerPayload) {
    const url = `${BOOKS_BASE()}/contacts`;
    const result = await zohoRequest('post', url, customerPayload);
    return result.contact;
}

async function searchCustomer(filters = {}) {
    const url = `${BOOKS_BASE()}/contacts`;
    const result = await zohoRequest('get', url, null, filters);
    return result.contacts || [];
}

async function getOrCreateCustomer(contactName, email = '', phone = '', address = null) {
    // Search by email or phone first
    const searchFilters = {};
    if (email) searchFilters.email = email;
    else if (phone) searchFilters.contact_person_email = phone;

    if (Object.keys(searchFilters).length > 0) {
        const existing = await searchCustomer(searchFilters);
        if (existing.length > 0) {
            const customer = existing[0];
            // GST correctness: Books derives the invoice place of supply from
            // the CONTACT's billing address. Customers created without one
            // (old middleware runs, or skipped by the native integration)
            // force every invoice to intra-state CGST+SGST. Backfill it once.
            try {
                const full = await zohoRequest('get', `${BOOKS_BASE()}/contacts/${customer.contact_id}`);
                const billing = full?.contact?.billing_address || {};
                // Missing state OR missing state_code breaks place of supply
                const needsState = address && address.state && !billing.state && !billing.state_code;
                const needsCode = address && address.state_code && !billing.state_code;
                const needsTreatment = address && full?.contact?.gst_treatment === 'business_none';
                if (needsState || needsCode || needsTreatment) {
                    await zohoRequest('put', `${BOOKS_BASE()}/contacts/${customer.contact_id}`, {
                        contact_name: full?.contact?.contact_name || customer.contact_name,
                        gst_treatment: 'consumer',
                        billing_address: address,
                        shipping_address: address
                    });
                    console.log(`✅ Zoho customer ${customer.contact_id}: backfilled address state ${address.state} + gst_treatment consumer`);
                }
            } catch (e) {
                console.warn(`⚠️ Zoho customer address backfill failed: ${e.message}`);
            }
            return customer;
        }
    }

    // Create new customer. gst_treatment 'consumer' + billing address state
    // are required for Books to pick the correct place of supply (IGST for
    // inter-state, CGST+SGST for intra-state).
    const payload = {
        contact_name: contactName,
        contact_type: 'customer',
        gst_treatment: 'consumer',
        payment_terms: 0,
        contact_persons: []
    };
    if (email) payload.contact_persons.push({ email });
    if (phone) {
        if (payload.contact_persons.length === 0) {
            payload.contact_persons.push({});
        }
        payload.contact_persons[0].mobile = phone;
    }
    if (address && address.state) {
        payload.billing_address = address;
        payload.shipping_address = address;
    }

    return await createCustomer(payload);
}

// ============================================================
// Zoho Books — Items
// ============================================================

async function searchItem(filters = {}) {
    const url = `${BOOKS_BASE()}/items`;
    const result = await zohoRequest('get', url, null, filters);
    return result.items || [];
}

async function getItemByName(name) {
    const items = await searchItem({ name });
    return items.find(i => i.name === name) || null;
}

// ============================================================
// Zoho Inventory — Stock Adjustment
// ============================================================

async function adjustInventory(adjustmentPayload) {
    const url = `${INVENTORY_BASE()}/inventoryadjustments`;
    const result = await zohoRequest('post', url, adjustmentPayload);
    return result.inventory_adjustment;
}

async function getStockOnHand(itemId) {
    const url = `${INVENTORY_BASE()}/items/${itemId}`;
    const result = await zohoRequest('get', url);
    return result.item;
}

// ============================================================
// Zoho Inventory — Composite Items (Bundle management)
// ============================================================

async function getCompositeItems() {
    const url = `${INVENTORY_BASE()}/compositeitems`;
    const result = await zohoRequest('get', url);
    return result.composite_items || [];
}

// ============================================================
// Connection Test
// ============================================================

async function testConnection() {
    try {
        const token = await getAccessToken();
        if (!token) return { success: false, error: 'No access token received' };

        // Try a lightweight API call
        const url = `${BOOKS_BASE()}/organizations`;
        const result = await zohoRequest('get', url);
        const org = (result.organizations || [])[0] || {};
        return {
            success: true,
            organization: org.name || 'Connected',
            orgId: org.organization_id || ORG_ID()
        };
    } catch (err) {
        return { success: false, error: err.message };
    }
}

// ============================================================
// Initialize Zoho Tables (called from db.js)
// ============================================================

async function initializeZohoTables() {
    try {
        const { pool } = require('../database/db');

        // Create tables if they don't exist (run the SQL migration inline)
        await pool.query(`
            CREATE TABLE IF NOT EXISTS zoho_sync_log (
                id SERIAL PRIMARY KEY,
                shopify_order_id TEXT NOT NULL,
                zoho_invoice_id TEXT,
                status TEXT NOT NULL DEFAULT 'pending',
                transformation JSONB NOT NULL DEFAULT '{}',
                original_payload JSONB,
                error_message TEXT,
                retry_count INT DEFAULT 0,
                created_at TIMESTAMPTZ DEFAULT NOW(),
                updated_at TIMESTAMPTZ DEFAULT NOW()
            )
        `);

        await pool.query(`
            CREATE TABLE IF NOT EXISTS zoho_tax_corrections (
                id SERIAL PRIMARY KEY,
                shopify_order_id TEXT NOT NULL,
                original_tax JSONB,
                corrected_tax JSONB,
                correction_type TEXT,
                created_at TIMESTAMPTZ DEFAULT NOW()
            )
        `);

        await pool.query(`
            CREATE TABLE IF NOT EXISTS zoho_returns (
                id SERIAL PRIMARY KEY,
                shopify_order_id TEXT NOT NULL,
                shopify_return_id TEXT,
                zoho_credit_note_id TEXT,
                return_type TEXT,
                original_items JSONB,
                corrected_items JSONB,
                status TEXT DEFAULT 'pending',
                error_message TEXT,
                created_at TIMESTAMPTZ DEFAULT NOW(),
                updated_at TIMESTAMPTZ DEFAULT NOW()
            )
        `);

        // Exchange replacements log their zero-value invoice on the same
        // return row as the credit note (added after initial rollout)
        await pool.query(`
            ALTER TABLE zoho_returns ADD COLUMN IF NOT EXISTS zoho_exchange_invoice_id TEXT
        `).catch(() => { /* older adapters without ALTER support — table recreated below on fresh installs */ });

        // Credit-note sweep cursor. The hourly sweep re-reads rows it cannot
        // fix (open note, settled invoice), and without a stamp of its own those
        // rows stay the oldest in the table and monopolise every tick. Kept apart
        // from updated_at on purpose: updated_at is the sweep's age window, and a
        // re-check is not a change to what the ledger claims.
        await pool.query(`
            ALTER TABLE zoho_returns ADD COLUMN IF NOT EXISTS last_swept_at TIMESTAMPTZ
        `).catch(() => { /* the sweep falls back to ordering by updated_at */ });

        // Return-coupon code issued for this credit note. Populated by the
        // /send-notification handler when ERS sends the coupon WhatsApp template.
        // Enables the reconciliation script to join a credit note to the new
        // order that redeemed it without a Shopify query per row.
        await pool.query(`
            ALTER TABLE zoho_returns ADD COLUMN IF NOT EXISTS coupon_code TEXT
        `).catch(() => {});
        // Nominal Rupee value of a fixed_amount coupon (null for percentage
        // coupons, which have no single face value). Stored alongside the code
        // so the reconciliation table shows the expected discount without
        // needing to read the new order's payload.
        await pool.query(`
            ALTER TABLE zoho_returns ADD COLUMN IF NOT EXISTS coupon_value NUMERIC(12,2)
        `).catch(() => {});

        await pool.query(`
            CREATE TABLE IF NOT EXISTS zoho_cod_payments (
                id SERIAL PRIMARY KEY,
                shopify_order_id TEXT NOT NULL,
                zoho_invoice_id TEXT,
                zoho_payment_id TEXT,
                amount DECIMAL(12,2),
                payment_status TEXT DEFAULT 'pending',
                carrier TEXT,
                awb TEXT,
                created_at TIMESTAMPTZ DEFAULT NOW(),
                reconciled_at TIMESTAMPTZ
            )
        `);

        // Retry bookkeeping (added after the first rollout). Without these the
        // reconciler had no way to tell "never tried" from "tried and failed",
        // so a delivered COD order stuck on a transient Zoho error sat unpaid
        // for good — and the log kept a fresh duplicate row per attempt.
        await pool.query('ALTER TABLE zoho_cod_payments ADD COLUMN IF NOT EXISTS error_message TEXT');
        await pool.query('ALTER TABLE zoho_cod_payments ADD COLUMN IF NOT EXISTS attempts INT DEFAULT 0');
        await pool.query('ALTER TABLE zoho_cod_payments ADD COLUMN IF NOT EXISTS last_attempt_at TIMESTAMPTZ');
        // Stamp existing rows so the sweep's "already tried recently" test has
        // something to compare against instead of treating NULL as never tried.
        await pool.query('UPDATE zoho_cod_payments SET last_attempt_at = created_at WHERE last_attempt_at IS NULL')
            .catch(() => { /* non-critical: the reconciler falls back to created_at */ });
        // The reconciler keys every lookup on the bare order number; hub rows
        // arrive as "#45272", so every query now strips the prefix first.
        await pool.query(`CREATE INDEX IF NOT EXISTS idx_zoho_cod_order_bare ON zoho_cod_payments(REGEXP_REPLACE(shopify_order_id, '^#', ''))`);
        await pool.query('CREATE INDEX IF NOT EXISTS idx_zoho_cod_open ON zoho_cod_payments(payment_status, last_attempt_at DESC)');

        await pool.query(`
            CREATE TABLE IF NOT EXISTS zoho_bundle_map (
                id SERIAL PRIMARY KEY,
                bundle_sku TEXT NOT NULL,
                component_sku TEXT NOT NULL,
                component_qty INT NOT NULL DEFAULT 1,
                gst_rate DECIMAL(5,2) NOT NULL DEFAULT 5.0,
                created_at TIMESTAMPTZ DEFAULT NOW()
            )
        `);
        // A bundle has SEVERAL component rows — the original UNIQUE on
        // bundle_sku alone blocked multi-component mappings.
        await pool.query('ALTER TABLE zoho_bundle_map DROP CONSTRAINT IF EXISTS zoho_bundle_map_bundle_sku_key');
        await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS zoho_bundle_map_pair ON zoho_bundle_map(bundle_sku, component_sku)');

        // Indexes
        await pool.query('CREATE INDEX IF NOT EXISTS idx_zoho_sync_order ON zoho_sync_log(shopify_order_id)');
        await pool.query('CREATE INDEX IF NOT EXISTS idx_zoho_sync_status ON zoho_sync_log(status)');
        await pool.query('CREATE INDEX IF NOT EXISTS idx_zoho_sync_created ON zoho_sync_log(created_at DESC)');
        await pool.query('CREATE INDEX IF NOT EXISTS idx_zoho_returns_order ON zoho_returns(shopify_order_id)');
        await pool.query('CREATE INDEX IF NOT EXISTS idx_zoho_returns_status ON zoho_returns(status)');
        // Supports the coupon-code join in the reconciliation script and the
        // send-notification UPDATE (which matches on bare order_number WHERE
        // coupon_code IS NULL).
        await pool.query('CREATE INDEX IF NOT EXISTS idx_zoho_returns_coupon ON zoho_returns(coupon_code)');
        await pool.query('CREATE INDEX IF NOT EXISTS idx_zoho_cod_order ON zoho_cod_payments(shopify_order_id)');
        await pool.query('CREATE INDEX IF NOT EXISTS idx_zoho_cod_status ON zoho_cod_payments(payment_status)');
        await pool.query('CREATE INDEX IF NOT EXISTS idx_zoho_bundle_sku ON zoho_bundle_map(bundle_sku)');

        console.log('✅ Zoho sync tables initialized');
    } catch (err) {
        console.error('❌ Failed to initialize Zoho tables:', err.message);
    }
}

module.exports = {
    // Auth
    getAccessToken,
    testConnection,

    // Invoices
    createInvoice,
    getInvoice,
    searchInvoice,
    voidInvoice,
    deleteInvoice,
    bulkDeleteInvoices,
    markInvoiceSent,
    deleteCreditNote,
    deletePayment,

    // Credit Notes
    createCreditNote,
    getCreditNote,
    updateCreditNote,
    applyCreditNote,
    refundCreditNote,
    listCreditNoteRefunds,
    voidCreditNote,
    searchCreditNotes,

    // Invoice updates
    updateInvoice,
    addInvoiceComment,

    // Payments
    recordPayment,
    getPayments,

    // Customers
    createCustomer,
    searchCustomer,
    getOrCreateCustomer,

    // Items
    searchItem,
    getItemByName,

    // Inventory
    adjustInventory,
    getStockOnHand,
    getCompositeItems,

    // Init
    initializeZohoTables,

    // Helpers
    zohoRequest,
    BOOKS_BASE,
    INVENTORY_BASE
};
