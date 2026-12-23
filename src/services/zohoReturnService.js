const zohoService = require('./zohoService');
const zohoCodService = require('./zohoCodService');
const {
    buildCreditNotePayload,
    buildCreditNoteFromInvoice,
    creditNoteReference,
    breakBundleLineItems,
    loadBundleMap,
    determineTaxType
} = require('./zohoTransform');
const { createItemResolver } = require('./zohoItemResolver');
const { taxFromInvoiceLine, extractSizeFromTitle } = require('./zohoTransform');
const { resolveClearingAccount, isUndepositedReceipt, orderGatewayText, COD_TEXT } = require('./zohoClearingService');
const { dbAdapter } = require('../database/db');

// One resolver per process. A catalog miss costs up to three Zoho searches, so
// rebuilding the cache for every invoice throws that work away — a bulk run
// resolves the same few hundred style/size names over and over.
let sharedResolver = null;
function getItemResolver() {
    if (!sharedResolver) sharedResolver = createItemResolver();
    return sharedResolver;
}

// Bundle map is a small static table; don't hit Postgres once per invoice.
let bundleMapCache = { value: null, at: 0 };
const BUNDLE_MAP_TTL_MS = 5 * 60 * 1000;
async function getBundleMap() {
    if (bundleMapCache.value && Date.now() - bundleMapCache.at < BUNDLE_MAP_TTL_MS) {
        return bundleMapCache.value;
    }
    const map = await loadBundleMap();
    bundleMapCache = { value: map, at: Date.now() };
    return map;
}

// Append " - SIZE" to a product title when the size is provided separately
// and not already present in the title. Zoho Books catalog uses the format
// "PRODUCT ( COLOR ) - SIZE" so the item resolver can match and deduct stock.
function withSizeInTitle(title, variant) {
    if (!title) title = '';
    if (!variant || variant === 'Same') return title;
    if (/\s-\s\S+\s*$/.test(title)) return title;
    return title + ' - ' + variant;
}

// ============================================================
// ZOHO RETURN / RTO HANDLER
// Creates credit notes in Zoho when returns or RTOs happen.
// ============================================================

/**
 * Shopify refund webhooks deliver the INTERNAL order id (7048440381684),
 * but the sync log + Zoho reference numbers use the display order number
 * (#46015). Resolve the display number from the sync log (matches both).
 */
async function resolveOrderNumber(orderId) {
    const key = String(orderId || '').replace(/^#/, '');
    if (!key) return key;
    try {
        const rows = await dbAdapter.query(
            `SELECT shopify_order_id FROM zoho_sync_log
             WHERE shopify_order_id = ? OR original_payload->>'id' = ?
             ORDER BY created_at DESC LIMIT 1`,
            [key, key]
        );
        if (rows.length > 0) return rows[0].shopify_order_id;
    } catch (e) { /* keep the incoming key */ }
    return key;
}

/**
 * Find the Zoho invoice for an order; auto-syncs the order from Shopify
 * first when it was never invoiced (reuses the COD self-heal helper).
 * Prefers a non-void invoice — some legacy orders have a duplicate from
 * the old native integration.
 */
async function findInvoiceForOrder(orderId) {
    const invoices = await zohoCodService.ensureInvoiceExists(orderId);
    if (!invoices || invoices.length === 0) return null;
    return invoices.find(i => i.status !== 'void' && i.status !== 'deleted') || invoices[0];
}

/**
 * Fetch the FULL invoice (with line items, discounts and applied taxes)
 * — the list API only returns totals, which is not enough to mirror the
 * original tax treatment and discount on a credit note.
 */
async function fetchFullInvoice(listInvoice) {
    try {
        const full = await zohoService.getInvoice(listInvoice.invoice_id);
        if (full) return full;
    } catch (e) {
        console.warn(`⚠️ Zoho: full invoice fetch failed for ${listInvoice.invoice_id}: ${e.message}`);
    }
    return listInvoice;
}

/**
 * Tax decision fallback for credit lines that don't match any invoice
 * line — derived from seller vs customer state, never hardcoded.
 */
function fallbackTaxDecisionFor(shopifyOrder) {
    const customerState = shopifyOrder?.shipping_address?.province || shopifyOrder?.billing_address?.province || '';
    return determineTaxType(process.env.ZOHO_SELLER_STATE || 'Haryana', customerState);
}

/** Calendar day on the server clock — Books dates are plain yyyy-MM-dd, so
 *  the UTC day would be wrong for IST returns processed after midnight UTC. */
function todayYmd() {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

function addDaysYmd(ymd, days) {
    const d = new Date(`${ymd}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
}

/**
 * Credit note date Books will accept for this invoice.
 *
 * No date was ever sent, so Books defaulted the note to today — and rejected
 * it with 400 "The credit note date should be later than the invoice date"
 * whenever the return landed on the day the invoice was raised. The rule is
 * strictly later-than, so the earliest valid date is invoice date + 1; keep
 * today when it is already past that (a normal, later return), and only step
 * forward for the same-day case.
 */
function creditNoteDateFor(invoiceDate) {
    const today = todayYmd();
    const inv = String(invoiceDate || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(inv)) return today;
    const earliest = addDaysYmd(inv, 1);
    return today >= earliest ? today : earliest;
}

// Charge lines (shipping, COD) are never part of an exchange swap: they stay
// on the original invoice and are never billed a second time. Full returns and
// RTOs use the same matcher to reverse them once every product is credited.
const isChargeLine = (l) => /shipping|cod|cash on delivery/i.test(`${l?.name || ''} ${l?.description || ''}`);

/**
 * Credit note payload that MIRRORS the invoice it reverses: same rate, same
 * discount proportion, same tax basis (CGST+SGST vs IGST, inclusive vs
 * exclusive) and item-linked lines so the stock returns. Falls back to the
 * state-derived payload when the invoice has no usable lines.
 */
async function buildMirroredCreditNotePayload({
    shopifyOrder, orderId, returnItems, returnType, fullInvoice, reference, extraNotes = '', customerId = null
}) {
    const fallbackTaxDecision = fallbackTaxDecisionFor(shopifyOrder);
    const payload = (fullInvoice?.line_items || []).length > 0
        ? await buildCreditNoteFromInvoice({
            shopifyOrder, returnItems, returnType,
            originalInvoice: fullInvoice,
            extraNotes,
            referenceNumber: reference,
            fallbackTaxDecision
        })
        : buildCreditNotePayload(shopifyOrder, returnItems, returnType, extraNotes, fallbackTaxDecision);

    // Books requires the credit note's customer to be EXACTLY the invoice's
    // customer (400 "You cannot change the customer..."). The invoice's own
    // customer_id is authoritative; the Shopify-resolved customer is only a
    // fallback for the rare case the invoice has none.
    payload.customer_id = fullInvoice?.customer_id || customerId || null;
    payload.invoice_id = fullInvoice?.invoice_id;
    // Must be later than the invoice date, or Books rejects the note outright
    payload.date = creditNoteDateFor(fullInvoice?.date || fullInvoice?.issued_date);
    return payload;
}

/**
 * What a payload would credit, measured the same way Books will: tax-
 * inclusive lines already contain their GST, exclusive lines need it added.
 */
function estimatePayloadTotal(payload) {
    const inclusive = !!payload?.is_inclusive_tax;
    return (payload?.line_items || []).reduce((sum, l) => {
        const net = (parseFloat(l.rate) || 0) * (parseFloat(l.quantity) || 1) - (parseFloat(l.discount) || 0);
        const pct = (parseFloat(l.cgst_rate) || 0) + (parseFloat(l.sgst_rate) || 0)
            + (parseFloat(l.igst_rate) || 0);
        return sum + (inclusive ? net : net * (1 + pct / 100));
    }, 0);
}

/**
 * Books rejects a credit note whose total would exceed the invoice total or
 * fall below zero ("credit notes balance isn't negative") — cap the lines at
 * the remaining creditable amount, proportionally, instead of failing. Runs
 * whether or not credits were already applied, and also catches negative line
 * totals from bad discount mirroring.
 */
function capCreditNoteToBalance(payload, fullInvoice, reference, returnType) {
    try {
        const invoiceTotal = parseFloat(fullInvoice?.total);
        const alreadyCredited = parseFloat(fullInvoice?.credits_applied) || 0;
        if (Number.isFinite(invoiceTotal) && invoiceTotal > 0) {
            const remaining = invoiceTotal - alreadyCredited;
            const estTotal = estimatePayloadTotal(payload);

            if (remaining <= 0.02) {
                console.log(`ℹ️ Zoho ${returnType}: invoice ${fullInvoice.invoice_id} already fully credited (₹${alreadyCredited.toFixed(2)} of ₹${invoiceTotal.toFixed(2)}) — skipping ${reference}`);
                return {
                    fullyCredited: true,
                    estTotal,
                    reason: `invoice ${fullInvoice.invoice_number || fullInvoice.invoice_id} is already fully credited (₹${alreadyCredited.toFixed(2)} of ₹${invoiceTotal.toFixed(2)})`
                };
            }
            // A note for less than ₹1 is accounting dust: it costs a document,
            // needs applying, and is what the "RTO-ROUND" notes were. Leave the
            // paise on the invoice instead of issuing another credit note.
            if (remaining <= 1) {
                console.log(`ℹ️ Zoho ${returnType}: only ₹${remaining.toFixed(2)} creditable on invoice ${fullInvoice.invoice_number || fullInvoice.invoice_id} — skipping ${reference} (rounding dust, no document issued)`);
                return {
                    fullyCredited: true,
                    estTotal,
                    reason: `only ₹${remaining.toFixed(2)} was creditable on ${fullInvoice.invoice_number || fullInvoice.invoice_id} — rounding dust`
                };
            }
            if (estTotal < -0.02) {
                throw new Error(`Credit note ${reference} built a negative total (₹${estTotal.toFixed(2)}) — discount mirroring bug, aborting before Zoho rejects it`);
            }
            if (estTotal > remaining + 0.02) {
                const factor = remaining / estTotal;
                console.warn(`⚠️ Zoho ${returnType}: capping ${reference} from ₹${estTotal.toFixed(2)} to remaining creditable ₹${remaining.toFixed(2)}`);
                for (const l of payload.line_items || []) {
                    l.rate = Math.round((parseFloat(l.rate) || 0) * factor * 100) / 100;
                    l.discount = Math.round((parseFloat(l.discount) || 0) * factor * 100) / 100;
                }
            }
        }
    } catch (capErr) {
        // Negative-total abort is a real bug — surface it instead of
        // proceeding with a payload Zoho will reject anyway
        if (/negative total/.test(capErr.message)) throw capErr;
        console.warn(`⚠️ Zoho ${returnType}: balance-cap check failed (${capErr.message}) — attempting full amount`);
    }
    return { fullyCredited: false, estTotal: 0 };
}

/**
 * Amount already credited on this invoice by notes raised for the same order
 * under ANY reference prefix. Each trigger names its own reference (RTO-,
 * RET-, RETP-, EXCH-, and the RTO-MISC-/RTO-ROUND- remediation notes), so the
 * per-reference dedupe cannot see that the order has already been reversed —
 * that blindness is what left three or four credit notes on one invoice.
 */
async function creditedForOrderOnInvoice({ orderId, fullInvoice }) {
    const orderNum = String(orderId || '').replace(/^#/, '').trim();
    const invoiceNumber = String(fullInvoice?.invoice_number || '').trim();
    if (!orderNum || !invoiceNumber) return { notes: [], total: 0, openUsable: 0, openNotes: [] };
    const notes = await zohoService.searchCreditNotes({ search_text: orderNum });
    const onThisInvoice = notes.filter(cn => {
        const ref = String(cn.reference_number || '');
        if (!ref.includes(orderNum)) return false;
        const linked = String(cn.invoice_number || '') || JSON.stringify(cn.applied_invoices || '');
        return linked.includes(invoiceNumber) || linked.includes(orderNum);
    });
    // An OPEN note is credit that has been RAISED but not yet APPLIED. Books
    // does not count it against the invoice, so capCreditNoteToBalance cannot
    // see it — and a second trigger would then raise the full amount again on
    // top of the unapplied one (seen in production on 9–10 Nov: an RTO note of
    // ₹1,423.86 left open, a refund trigger raised the whole ₹1,899.05 invoice
    // as a second note; the same on ₹1,618.10 + ₹1,699.00). Track it so the
    // request can be reduced to what the ledger has not already committed.
    const openNotes = onThisInvoice.filter(cn => String(cn.status) !== 'closed');
    return {
        notes: onThisInvoice,
        total: onThisInvoice.reduce((s, cn) => s + (parseFloat(cn.total) || 0), 0),
        openNotes,
        openUsable: openNotes.reduce((s, cn) => s + (parseFloat(cn.balance_amount ?? cn.balance) || 0), 0)
    };
}

/**
 * Reaches the wanted total by scaling every line proportionally, keeping each
 * line's own tax basis — used when the ledger has already committed part of the
 * credit and only the difference should become a document.
 */
function scalePayloadToTotal(payload, target) {
    const est = estimatePayloadTotal(payload);
    if (!(est > 0) || !(target > 0) || Math.abs(est - target) < 0.02) return;
    const factor = target / est;
    for (const l of payload.line_items || []) {
        l.rate = Math.round((parseFloat(l.rate) || 0) * factor * 100) / 100;
        if (l.discount !== undefined) l.discount = Math.round((parseFloat(l.discount) || 0) * factor * 100) / 100;
    }
}

/**
 * Shared credit note flow for returns, RTOs and exchanges:
 *  1. Zoho-side duplicate check (reference convention)
 *  2. customer resolution
 *  3. original invoice lookup (auto-syncs when missing) + full fetch
 *  4. payload that mirrors the invoice (rate, discount share, tax basis)
 *  5. creation linked to the invoice via invoice_id query param
 * Never deletes the original invoice — reversal happens via credit note.
 */
async function prepareAndCreateCreditNote({ shopifyOrder, orderId, returnItems, returnType, reference, extraNotes = '' }) {
    // Zoho-side dedupe: one credit note per reference (req: no duplicates)
    try {
        const existing = await zohoService.searchCreditNotes({ reference_number: reference });
        if (existing.length > 0) {
            // The note is there; whether it did anything is a separate question.
            const verdict = await settlementVerdictForExistingNote(existing[0], { reference, returnType });
            console.log(`✅ Zoho ${returnType}: credit note for reference ${reference} already exists in Zoho (${existing[0].creditnote_id}) — ${verdict.creditNoteApplied ? 'applied' : `NOT applied: ${verdict.creditNoteSettlement}`}`);
            return {
                success: true,
                alreadyProcessed: true,
                creditNoteId: existing[0].creditnote_id,
                creditNoteTotal: parseFloat(existing[0].total) || 0,
                customerId: existing[0].customer_id || null,
                creditNoteApplied: verdict.creditNoteApplied,
                creditNoteSettlement: verdict.creditNoteSettlement
            };
        }
    } catch (dedupeErr) {
        console.warn(`⚠️ Zoho ${returnType}: credit note dedupe check failed (${dedupeErr.message}) — DB dedupe still applies`);
    }

    // Resolve customer in Zoho
    const customerName = `${shopifyOrder.customer?.first_name || ''} ${shopifyOrder.customer?.last_name || ''}`.trim();
    let customerId = null;
    try {
        const zohoCustomer = await zohoService.getOrCreateCustomer(customerName, shopifyOrder.email || '', shopifyOrder.phone || '');
        customerId = zohoCustomer?.contact_id || null;
    } catch (custErr) {
        console.warn(`⚠️ Zoho customer lookup failed for ${returnType}: ${custErr.message}`);
    }

    // Find the original invoice (auto-syncs the order first if it was never
    // invoiced). Books links credit notes ONLY via the invoice_id query
    // parameter — see zohoService.createCreditNote.
    const originalInvoice = await findInvoiceForOrder(orderId);
    if (!originalInvoice) {
        throw new Error(`No Zoho invoice found for order #${orderId} even after on-demand sync — cannot create credit note`);
    }
    const fullInvoice = await fetchFullInvoice(originalInvoice);

    // A cancelled order's invoice is voided by the cancellation path (with its
    // receipt removed if it had one), so there is nothing left to credit —
    // raising a note here would reverse the same sale twice, and Books rejects
    // documents pointed at a void invoice anyway.
    const invoiceStatus = String(fullInvoice.status || originalInvoice.status || '');
    if (invoiceStatus === 'void' || invoiceStatus === 'deleted') {
        console.log(`ℹ️ Zoho ${returnType}: invoice for order #${orderId} is ${invoiceStatus} — the cancellation already reversed it, no credit note raised (${reference})`);
        return {
            success: true,
            creditNoteId: null,
            invoiceVoided: true,
            creditNoteTotal: 0,
            customerId,
            invoiceNumber: fullInvoice.invoice_number || originalInvoice.invoice_number || null
        };
    }

    const creditNotePayload = await buildMirroredCreditNotePayload({
        shopifyOrder, orderId, returnItems, returnType, fullInvoice, reference, extraNotes,
        customerId: customerId || originalInvoice.customer_id
    });

    // For full returns and RTOs, include shipping and COD charges in the credit
    // note so the invoice balances to zero. Shopify refunds used to take the
    // product-only path and leave the original shipping charge outstanding.
    // Exchanges keep charge lines on the original invoice; the replacement is
    // billed separately and must not reverse the original shipping a second time.
    if (returnType !== 'exchange' && fullInvoice?.line_items?.length > 0) {
        const invoiceItemLines = fullInvoice.line_items.filter(l => !isChargeLine(l));
        const nonProductLines = fullInvoice.line_items.filter(l => isChargeLine(l));

        // Check if all invoice product items are being returned. The count has
        // to come from the lines actually built into the note, not from the
        // incoming returnItems: a returned BUNDLE arrives as one unit but is
        // credited as its components, so comparing raw return qty (1) against
        // invoice product qty (2) failed the test and left shipping/COD on the
        // invoice — the residual that later needed its own credit note.
        const totalInvoiceQty = invoiceItemLines.reduce((sum, l) => sum + parseFloat(l.quantity || 0), 0);
        const totalCreditedQty = (creditNotePayload.line_items || [])
            .reduce((sum, l) => sum + (parseFloat(l.quantity) || 0), 0);

        if (totalCreditedQty >= totalInvoiceQty && totalInvoiceQty > 0) {
            // All items returned — add shipping/COD lines to credit note
            const reversalLabel = returnType === 'rto' ? 'RTO' : 'Return';
            for (const extraLine of nonProductLines) {
                const creditLine = {
                    name: extraLine.name,
                    description: `${reversalLabel} ${extraLine.name} Reversal`,
                    quantity: parseFloat(extraLine.quantity || 1),
                    rate: parseFloat(extraLine.rate || 0),
                    discount: parseFloat(extraLine.discount || 0)
                };

                // Preserve tax treatment from original line
                if (extraLine.taxes) {
                    for (const t of extraLine.taxes) {
                        const tName = String(t.tax_name || '').toUpperCase();
                        const tRate = parseFloat(t.rate || 0);
                        if (tName.includes('IGST')) creditLine.igst_rate = tRate;
                        else if (tName.includes('CGST')) creditLine.cgst_rate = tRate;
                        else if (tName.includes('SGST')) creditLine.sgst_rate = tRate;
                    }
                } else if (extraLine.tax_percentage) {
                    creditLine.tax_percentage = parseFloat(extraLine.tax_percentage || 0);
                }

                creditNotePayload.line_items.push(creditLine);
                console.log(`📦 Zoho ${returnType}: all items returned, added ${extraLine.name} (₹${creditLine.rate.toFixed(2)}) to credit note`);
            }
        }
    }

    const cap = capCreditNoteToBalance(creditNotePayload, fullInvoice, reference, returnType);
    if (cap.fullyCredited) {
        return {
            success: true,
            creditNoteId: null,
            fullyCredited: true,
            creditNoteTotal: 0,
            customerId,
            creditNoteSkipped: cap.reason || 'invoice has nothing left to credit',
            invoiceNumber: fullInvoice.invoice_number || fullInvoice.invoice_id || null
        };
    }

    // Ledger rule for this order + invoice. Each trigger names its own
    // reference (RTO hook, Shopify refund, returns portal, exchange, and the
    // RTO-MISC-/RTO-ROUND- remediation notes), so the per-reference check above
    // cannot see the earlier note and a later trigger used to raise the FULL
    // amount again on top of it — the 2nd/3rd/4th credit note on one invoice.
    //
    // The invariant is the INVOICE TOTAL, not this request: notes raised for the
    // order may add up to the invoice, never past it. Capping against the
    // request instead would be wrong, because a customer who returns the second
    // unit of a two-unit order legitimately needs a second note.
    const wantToCredit = Math.round(estimatePayloadTotal(creditNotePayload) * 100) / 100;
    try {
        const invoiceTotal = Math.round((parseFloat(fullInvoice?.total) || 0) * 100) / 100;
        const already = await creditedForOrderOnInvoice({ orderId, fullInvoice });
        if (already.notes.length > 0 && invoiceTotal > 0) {
            const raised = Math.round(already.total * 100) / 100;
            if (raised >= invoiceTotal - 1) {
                // Nothing is left to credit. When part of it is still sitting on
                // the ledger as an UNAPPLIED open note, apply that note instead
                // of documenting the same money a second time.
                const openNote = already.openNotes
                    .find(cn => (parseFloat(cn.balance_amount ?? cn.balance) || 0) > 0.01);
                // `raised` counts every note's TOTAL, applied or not, so an
                // invoice can look fully credited while the money is still
                // sitting on an open note. Re-driving that note is the only
                // honest way to call this a success — and its verdict is what
                // the ledger gets to say.
                const settlement = {};
                let reapplyVerdict = true;
                if (openNote) {
                    reapplyVerdict = await ensureCreditNoteApplied({
                        creditNote: openNote, fullInvoice,
                        reference: openNote.reference_number || reference, returnType, settlement
                    });
                }
                console.log(`✅ Zoho ${returnType}: order #${String(orderId).replace(/^#/, '')} is already reversed on ${fullInvoice.invoice_number || fullInvoice.invoice_id} by ${already.notes.length} credit note(s) totalling ₹${raised.toFixed(2)} of ₹${invoiceTotal.toFixed(2)} — no new document${openNote ? ` (re-applied ${openNote.creditnote_number}: ${reapplyVerdict ? 'landed' : settlement.reason || 'refused'})` : ''}`);
                return {
                    success: true,
                    alreadyProcessed: true,
                    creditNoteId: (openNote || already.notes[0]).creditnote_id,
                    creditNoteTotal: raised,
                    customerId,
                    creditNoteApplied: reapplyVerdict,
                    creditNoteSettlement: settlement.reason || 'already credited'
                };
            }
            const headroom = Math.round((invoiceTotal - raised) * 100) / 100;
            if (wantToCredit > headroom + 0.02) {
                console.warn(`⚠️ Zoho ${returnType}: order #${String(orderId).replace(/^#/, '')} already has ${already.notes.length} credit note(s) worth ₹${raised.toFixed(2)} on ${fullInvoice.invoice_number || fullInvoice.invoice_id} of ₹${invoiceTotal.toFixed(2)} — this request of ₹${wantToCredit.toFixed(2)} is reduced to the remaining ₹${headroom.toFixed(2)} instead of stacking a second full-amount note`);
                scalePayloadToTotal(creditNotePayload, headroom);
            }
        }
    } catch (guardErr) {
        console.warn(`⚠️ Zoho ${returnType}: invoice-level credit note dedupe failed (${guardErr.message}) — continuing with the per-reference result`);
    }

    const creditNote = await zohoService.createCreditNote(creditNotePayload);
    const creditNoteTotal = parseFloat(creditNote?.total) || 0;
    // Returned so an exchange caller can retry once the payment move has
    // opened the invoice — see handleExchange step 3a. `settlement` is filled
    // in on the way out so the caller can tell WHY it came back false.
    const settlement = {};
    const creditNoteApplied = await ensureCreditNoteApplied({ creditNote, fullInvoice, reference, returnType, settlement });
    return {
        success: true,
        creditNoteId: creditNote?.creditnote_id || null,
        creditNoteTotal,
        creditNoteApplied,
        creditNoteSettlement: settlement.reason || (creditNoteApplied ? 'applied' : 'unknown'),
        customerId
    };
}

/**
 * True when an invoice has no outstanding balance left to apply against.
 *
 * "Zero" arrives two opposite ways — the customer paid, or earlier credit notes
 * covered the invoice — and this predicate deliberately does not care which:
 * neither case is fixed by sending an apply request, because Books rejects an
 * application against a settled document. Telling them apart needs the note
 * arithmetic (see scripts/register_unapplied_credit_notes.js), not the status.
 *
 * A missing balance field reads as NOT settled: the apply is cheap and the
 * invoice may simply have been fetched from an endpoint that omits it.
 */
function invoiceIsSettled(invoice) {
    if (!invoice) return false;
    const status = String(invoice.status || '').toLowerCase();
    if (status === 'void' || status === 'deleted' || status === 'cancelled') return true;
    if (invoice.balance === undefined || invoice.balance === null || invoice.balance === '') return false;
    return Math.round((parseFloat(invoice.balance) || 0) * 100) / 100 <= 0.01;
}

/**
 * Make sure the credit note is actually APPLIED to the invoice it reverses.
 *
 * Books does not always apply a credit note created against an invoice — it
 * can leave it as unused customer credit, so the invoice keeps showing the
 * returned amount as due even though the return is booked. The invoice is
 * re-read after creation (Books has by then applied it if it was going to) and
 * only the difference is applied. Failure is non-fatal: the credit note itself
 * is valid and merely sits as customer credit.
 *
 * `settlement` is an optional plain object the caller passes to learn the
 * reason (`applied` / `invoice_settled` / `apply_failed` / `unread`). The
 * return value stays a plain boolean so the existing exchange retries are
 * unaffected.
 */
async function ensureCreditNoteApplied({ creditNote, fullInvoice, reference, returnType, settlement }) {
    const creditNoteId = creditNote?.creditnote_id;
    const invoiceId = fullInvoice?.invoice_id;
    const amount = Math.round((parseFloat(creditNote?.total) || 0) * 100) / 100;
    if (!creditNoteId || !invoiceId || !(amount > 0)) return false;

    const before = Math.round((parseFloat(fullInvoice?.credits_applied) || 0) * 100) / 100;
    let after = before;
    let fresh = null;
    try {
        fresh = await zohoService.getInvoice(invoiceId);
        after = Math.round((parseFloat(fresh?.credits_applied) || 0) * 100) / 100;
    } catch (e) {
        // State unknown — an over-application is rejected by Books rather than
        // double-crediting the invoice, so attempting it is still safe.
    }

    const pending = Math.round(Math.max(0, amount - Math.max(0, after - before)) * 100) / 100;
    if (pending <= 0.01) {
        if (settlement) settlement.reason = 'applied';
        return true;
    }

    // The common portal case, and the reason "the return never shows in Zoho":
    // the order was paid before it came back, so there is no balance to credit.
    // Books answers this call with a rejection, the note stays open forever and
    // the invoice looks untouched. Saying so costs nothing and saves a doomed
    // write against a throttled API — but it is NOT a silent success either:
    // the note is still unapplied, so the row has to carry that reason.
    if (invoiceIsSettled(fresh || fullInvoice)) {
        const invoiceNumber = (fresh || fullInvoice)?.invoice_number || invoiceId;
        console.log(`ℹ️ Zoho ${returnType}: credit note ${reference} cannot be applied to ${invoiceNumber} — the invoice is already at zero balance (${(fresh || fullInvoice).status || 'settled'}), so ₹${pending.toFixed(2)} stays as open credit and the invoice stays paid. Nothing is paid out from here. Note left open.`);
        if (settlement) settlement.reason = 'invoice_settled';
        return false;
    }

    try {
        await zohoService.applyCreditNote(creditNoteId, invoiceId, pending);
        console.log(`✅ Zoho ${returnType}: credit note ${reference} applied to invoice ${fullInvoice.invoice_number || invoiceId} (₹${pending.toFixed(2)})`);
        if (settlement) settlement.reason = 'applied';
        return true;
    } catch (e) {
        console.warn(`⚠️ Zoho ${returnType}: credit note ${reference} could not be applied to invoice ${fullInvoice.invoice_number || invoiceId} (${e.message}) — it remains as customer credit`);
        if (settlement) settlement.reason = 'apply_failed';
        return false;
    }
}

/**
 * Verdict for a credit note that ALREADY existed in Books when this trigger ran
 * (either dedupe branch: found by exact reference, or found by order+invoice
 * while the invoice was already fully credited).
 *
 * "It exists" is not "it landed". An open note has credited nothing, and both
 * dedupe branches used to return without any settlement field, so
 * creditNoteLedgerOutcome could only see "nothing threw" and wrote `synced` —
 * while the invoice kept its full balance and the return was invisible in Books.
 * That is the whole of the "returns still aren't updating" report: verified on
 * orders #74935 / #71784 / #71518 / #70732, where a repeat notification adopted
 * an older open note and recorded it as a success. A row left claiming `synced`
 * is also invisible to the hourly sweep, which walks `credit_unapplied` only, so
 * the one case that was trivially fixable (an OVERDUE invoice with a matching
 * note) never got its apply.
 *
 * Costs nothing when the note is closed. Reports in the same shape the create
 * path already returns so the ledger helper needs no new branch.
 *
 * Never throws: a caller reaches it from inside the dedupe `try`, and a throw
 * there is caught as "dedupe check failed" and falls through to creating a
 * SECOND credit note for the same return. A throttled read therefore reports
 * `false` with its reason, which the sweeper re-drives next tick.
 */
async function settlementVerdictForExistingNote(note, { reference, returnType, fullInvoice = null }) {
    if (!note || !note.creditnote_id) {
        return { creditNoteApplied: false, creditNoteSettlement: 'the existing note could not be read' };
    }
    const listedBalance = parseFloat(note.balance_amount ?? note.balance ?? note.total) || 0;
    if (String(note.status || '').toLowerCase() === 'closed' || listedBalance <= 0.01) {
        return { creditNoteApplied: true, creditNoteSettlement: 'already applied' };
    }

    // Open with money still unapplied: re-read it, because a list payload can
    // lag an apply that happened since, then do the thing the first attempt
    // either skipped or was refused.
    let fresh = note;
    try {
        fresh = await zohoService.getCreditNote(note.creditnote_id) || note;
    } catch (e) {
        return { creditNoteApplied: false, creditNoteSettlement: `still open and could not be re-read (${e.message})` };
    }
    const balance = parseFloat(fresh.balance_amount ?? fresh.balance ?? fresh.total) || 0;
    if (String(fresh.status || '').toLowerCase() === 'closed' || balance <= 0.01) {
        return { creditNoteApplied: true, creditNoteSettlement: 'already applied' };
    }

    const invoiceId = fresh.invoice_id || note.invoice_id;
    if (!invoiceId) {
        return { creditNoteApplied: false, creditNoteSettlement: 'open and linked to no invoice' };
    }
    const target = (fullInvoice && fullInvoice.invoice_id === invoiceId)
        ? fullInvoice
        : await zohoService.getInvoice(invoiceId).catch(() => null);
    if (!target) {
        return { creditNoteApplied: false, creditNoteSettlement: 'open and its invoice could not be read' };
    }

    const settlement = {};
    const applied = await ensureCreditNoteApplied({
        creditNote: fresh, fullInvoice: target,
        reference: fresh.reference_number || reference, returnType, settlement
    });
    return {
        creditNoteApplied: applied,
        creditNoteSettlement: settlement.reason || (applied ? 'applied' : 'unknown')
    };
}

/**
 * What the returns ledger should claim after a credit note was raised.
 *
 * `synced` used to mean only "we called Zoho and nothing threw", which covered
 * both a reversed invoice and a note nobody could ever apply — so the second
 * group was invisible on purpose. It now has its own status, which keeps it
 * findable and re-drivable: if the invoice later grows a balance again (a
 * payment refunded, a chargeback, a manual credit) the same apply that failed
 * here becomes the fix, and the sweeper is what notices.
 *
 * A `synced` row that raised no document now says why. Usually nothing was owed
 * (a cancelled order's invoice is void; an earlier note already reversed the
 * sale), but a bare 'synced' could not be told apart from a return that quietly
 * booked nothing, and 31 ledger rows were unreadable for exactly that reason.
 */
function creditNoteLedgerOutcome(result) {
    if (!result || result.success === false) {
        return { status: 'failed', message: (result && result.error) || 'credit note creation failed' };
    }
    // Only a note we actually created can be "unapplied" — an already-credited
    // or voided invoice returns creditNoteApplied as undefined, not false.
    if (result.creditNoteId && result.creditNoteApplied === false) {
        const reason = result.creditNoteSettlement === 'invoice_settled'
            ? 'invoice already settled — a credit cannot be applied to it and nothing is paid out from here'
            : (result.creditNoteSettlement || 'apply rejected');
        // A dedupe hit adopts a note an earlier trigger raised. Naming it keeps
        // the row readable: nobody should have to guess why a "new" return has
        // a credit note dated before it.
        const what = result.alreadyProcessed
            ? `existing credit note ${result.creditNoteId} still not applied`
            : 'credit note raised but not applied';
        return { status: 'credit_unapplied', message: `${what}: ${reason}` };
    }
    if (!result.creditNoteId && result.invoiceVoided) {
        return {
            status: 'synced',
            message: `no credit note raised: invoice ${result.invoiceNumber || 'unknown'} is void — the cancellation already reversed it`
        };
    }
    if (!result.creditNoteId && result.fullyCredited) {
        return {
            status: 'synced',
            message: `no credit note raised: ${result.creditNoteSkipped || 'invoice already fully credited'}`
        };
    }
    return { status: 'synced', message: null };
}

// A rendered line carries its GST split as flat rates (that is what Books
// accepts on a POST/PUT). The credit-note builder reads the split from the
// `taxes[]` array Zoho returns, so rebuild that shape for lines we built.
function taxesArrayFromRates(line) {
    const taxes = [];
    if (parseFloat(line.igst_rate)) taxes.push({ tax_name: 'IGST', rate: parseFloat(line.igst_rate) });
    if (parseFloat(line.cgst_rate)) taxes.push({ tax_name: 'CGST', rate: parseFloat(line.cgst_rate) });
    if (parseFloat(line.sgst_rate)) taxes.push({ tax_name: 'SGST', rate: parseFloat(line.sgst_rate) });
    return taxes;
}

/** The invoice's dominant product tax split (used by lines built without one). */
function dominantInvoiceTax(invoiceLines) {
    let best = null;
    for (const line of invoiceLines || []) {
        if (isChargeLine(line)) continue;
        const tax = taxFromInvoiceLine(line);
        if (!tax.tax_percentage) continue;
        const gross = (parseFloat(line.rate) || 0) * (parseFloat(line.quantity) || 1);
        if (!best || gross > best.gross) best = { ...tax, gross };
    }
    return best;
}

/**
 * Cap a rendered document to an exact total.
 *
 * An exchange is a SWAP, not a further sale: what the customer paid for the
 * returned item is what buys the replacement, and the credit note releases
 * exactly that amount. Billing the replacement at a catalogue price above it
 * (₹1,299 billed against a ₹1,234.05 credit note) opens a ₹64.95 due the
 * customer never agreed to on a like-for-like swap. Rates are therefore scaled
 * down proportionally and the last line absorbs the rounding, so the document
 * lands exactly on the credit note total.
 *
 * The comparison is made on the amount the document actually bills, which
 * depends on the line's tax basis: on an is_inclusive_tax line Books lifts the
 * GST out of the rate, so the rate itself is the gross amount, while a
 * tax-exclusive line bills rate + tax. The ceiling is a credit note total,
 * which is always tax-inclusive, so comparing it against a pre-tax rate leaves
 * the tax behind as a phantom due: a ₹1,234.05 note against a ₹1,234.05
 * tax-exclusive rate still bills ₹1,295.75.
 *
 * Only ever scales DOWN: a cheaper replacement keeps its own price and the
 * difference stays as unused customer credit (refundable), which is correct.
 * `growToo` lifts that restriction for callers that know the ceiling — not the
 * price — was the wrong number (see applyExchangePlan, where Books has just
 * said what the credit note it created is really worth).
 */
const lineTaxPct = (l) => {
    const split = (parseFloat(l.cgst_rate) || 0) + (parseFloat(l.sgst_rate) || 0) + (parseFloat(l.igst_rate) || 0);
    if (split > 0) return split;
    const flat = parseFloat(l.tax_percentage);
    return Number.isFinite(flat) ? flat : 0;
};

function capLinesToTotal(lines, capTotal, growToo = false) {
    if (!lines?.length) return lines;
    const qtyOf = (l) => parseFloat(l.quantity) || 1;
    // An inclusive line already bills its own rate — grossing it up again here
    // would make the cap shrink a rate that never needed shrinking.
    const multOf = (l) => (l.is_inclusive_tax ? 1 : 1 + lineTaxPct(l) / 100);
    const gross = (l) => money(money(l.rate) * qtyOf(l) * multOf(l));
    const total = money(lines.reduce((s, l) => s + gross(l), 0));
    const target = money(capTotal);
    if (!(target > 0) || !(total > 0)) return lines;
    if (!growToo && total <= target + 0.01) return lines;
    if (growToo && Math.abs(total - target) <= 0.01) return lines;

    const factor = target / total;
    let allocated = 0;
    return lines.map((l, i) => {
        const qty = qtyOf(l);
        const mult = multOf(l);
        if (i === lines.length - 1) {
            // Last line takes the remainder so the total is exact, not rounded
            return { ...l, rate: money(money(target - allocated) / (qty * mult)) };
        }
        const rate = money(money(l.rate) * factor);
        allocated = money(allocated + money(rate * qty * mult));
        return { ...l, rate };
    });
}

/**
 * Lines for the standalone replacement invoice: the exchanged items in the
 * shape the ORIGINAL invoice bills, priced from the exchange record
 * (`replacementPrice`, prorated across bundle components). A record without a
 * price falls back to what the customer paid for the item it replaces, so a
 * same-product swap never moves money. `capTotal` (the credit note) is the
 * hard ceiling — see capLinesToTotal.
 */
async function buildReplacementInvoiceLines({ invoiceLines = [], originalItems = [], exchangedItems = [], capTotal = 0 }) {
    if (!exchangedItems?.length) return [];
    // The price on an exchange record is the PRE-TAX amount, while every line
    // written here is marked is_inclusive_tax — Books then lifts the GST out of
    // the rate instead of adding it on top (verified on OFF/26-27/55894: rate
    // ₹1,175.29 → total ₹1,175.29, sub_total ₹1,119.32). Billing the recorded
    // price as it comes therefore drops the tax the customer already paid: a
    // ₹1,234.05 credit note against a ₹1,175.29 replacement, the ₹58.76
    // difference stranded as unused customer credit, and revenue understated by
    // it. That was happening on 674 of the 751 backfilled swaps. Gross the
    // recorded price by the tax split of the line it replaces, so the two
    // documents mirror each other and a like-for-like swap nets to zero.
    const recordedPct = dominantInvoiceTax(invoiceLines)?.tax_percentage || 0;
    const toGross = (price, origLine) => money(price * (1
        + (origLine ? taxFromInvoiceLine(origLine).tax_percentage : recordedPct) / 100));

    const lines = await buildSwapLines({
        invoiceLines,
        fromItems: originalItems,
        toItems: exchangedItems,
        useRecordedPrice: true,
        newDocument: true,
        rateFor: (exItem, inheritedRate, origLine) => {
            const explicit = parseFloat(exItem.price) || 0;
            if (explicit > 0) return toGross(explicit, origLine);
            // No price on the exchange record: bill what the customer ACTUALLY
            // paid for the item being replaced, net of its line discount. The
            // replacement line carries no discount of its own, so inheriting
            // the gross rate would leave a balance on a like-for-like swap.
            const net = Math.round(Math.max(0, inheritedRate - (parseFloat(origLine?.discount) || 0)) * 100) / 100;
            if (net > 0) {
                console.warn(`⚠️ Zoho exchange: no replacement price for "${exItem.name}" — billing the amount paid (₹${net})`);
            }
            return net;
        }
    });

    // A replacement that matched no invoice line (renamed style, extra piece)
    // inherits no GST split. Give it the invoice's dominant one, otherwise the
    // new document is billed untaxed while the credit note reverses tax.
    const tax = dominantInvoiceTax(invoiceLines);
    if (tax) {
        for (const line of lines) {
            if (line.cgst_rate || line.sgst_rate || line.igst_rate || line.tax_percentage) continue;
            if (tax.cgst_rate) line.cgst_rate = tax.cgst_rate;
            if (tax.sgst_rate) line.sgst_rate = tax.sgst_rate;
            if (tax.igst_rate) line.igst_rate = tax.igst_rate;
            if (tax.tax_percentage) line.tax_percentage = tax.tax_percentage;
        }
    }
    return capLinesToTotal(lines, capTotal);
}

/**
 * Exchange replacement invoice — the NEW items the customer received, billed
 * on their own document (EXCH-INV-<order>) at the exchange record's price.
 * The returned items are reversed by the EXCH-<order> credit note on the
 * original invoice, so the two documents settle the exchange between them.
 *
 * One document per order: an existing one (including the ₹0 stock-only
 * artifact the old flow left behind) is re-lined in place instead of a second
 * invoice being created.
 */
async function createExchangeReplacementInvoice({
    orderId, exchangedItems, originalItems = [], originalInvoice = null,
    invoiceLines = [], existingInvoiceId = null, creditNoteTotal = 0
}) {
    if (!exchangedItems?.length) return null;
    const ref = `EXCH-INV-${String(orderId).replace(/^#/, '')}`;
    const zohoLines = await buildReplacementInvoiceLines({
        invoiceLines, originalItems, exchangedItems, capTotal: creditNoteTotal
    });
    if (zohoLines.length === 0) return null;

    // Dedupe — one replacement invoice per order. A VOID document is not a
    // usable invoice (Books refuses to re-line it and no payment can settle
    // it), so it never counts as "already booked".
    const usable = (inv) => inv && inv.status !== 'void' && inv.status !== 'deleted';
    let invoiceId = existingInvoiceId || null;
    if (invoiceId) {
        // Callers may pass an id from a list scan; only trust it when the
        // document can still be written to.
        try {
            if (!usable(await zohoService.getInvoice(invoiceId))) invoiceId = null;
        } catch (e) { invoiceId = null; }
    }
    if (!invoiceId) {
        try {
            const existing = await zohoService.searchInvoice({ reference_number: ref });
            invoiceId = existing.find(usable)?.invoice_id || null;
            if (existing.length && !invoiceId) {
                console.warn(`⚠️ Zoho exchange: order #${orderId} has a void ${ref} — creating a usable one instead`);
            }
        } catch (e) { /* create a fresh document */ }
    }

    let invoice;
    if (invoiceId) {
        invoice = await zohoService.updateInvoice(
            invoiceId,
            { line_items: zohoLines, is_inclusive_tax: true },
            `Exchange: replacement items billed (order #${orderId})`
        );
    } else {
        const payload = {
            customer_id: originalInvoice?.customer_id || undefined,
            date: new Date().toISOString().split('T')[0],
            payment_terms: 0,
            line_items: zohoLines,
            notes: `Exchange replacement for Shopify Order #${orderId}`,
            reference_number: ref,
            is_inclusive_tax: true,
            // Same GST basis as the invoice the credit note reverses
            gst_treatment: originalInvoice?.gst_treatment || 'consumer'
        };
        if (originalInvoice?.place_of_supply) payload.place_of_supply = originalInvoice.place_of_supply;
        if (originalInvoice?.shipping_address) payload.shipping_address = originalInvoice.shipping_address;
        invoice = await zohoService.createInvoice(payload);
    }

    // Mark sent so the stock deduction actually happens
    try {
        await zohoService.markInvoiceSent(invoice.invoice_id);
    } catch (sentErr) {
        console.warn(`⚠️ Zoho exchange: replacement invoice mark-sent failed (${sentErr.message})`);
    }
    return invoice;
}

/**
 * Move the customer's money onto the replacement invoice.
 *
 * The payment is recorded against the ORIGINAL invoice, which the exchange
 * credit note just reduced — left alone the invoice ends up overpaid while the
 * replacement shows as unpaid. Only payments applied to this invoice ALONE are
 * moved: deleting a payment that also settles other invoices would unbalance
 * documents this flow knows nothing about, so those are reported instead.
 *
 * Split rule: the original invoice keeps what it is still owed after the
 * credit note, the replacement invoice receives up to its own total, and any
 * remainder (a cheaper replacement) is reported as an unused/refundable amount.
 */
async function moveExchangePayments({ originalInvoice, replacementInvoice, creditNoteTotal = 0 }) {
    const result = { moved: 0, stayed: 0, leftover: 0, warnings: [] };
    const invoiceId = originalInvoice?.invoice_id;
    if (!invoiceId || !replacementInvoice?.invoice_id) {
        result.warnings.push('missing invoice document — payments not moved');
        return result;
    }

    let payments = [];
    try {
        payments = await zohoService.getPayments(invoiceId, originalInvoice.invoice_number);
    } catch (e) {
        result.warnings.push(`payment lookup failed: ${e.message}`);
        return result;
    }
    if (!payments.length) return result;

    const invoiceNumber = String(originalInvoice.invoice_number || '');
    const appliesOnlyHere = (p) => {
        const applied = Array.isArray(p.invoices) ? p.invoices : [];
        if (applied.length > 1) return false;
        if (applied.length === 1 && applied[0]?.invoice_id && String(applied[0].invoice_id) !== String(invoiceId)) return false;
        const numbers = String(p.invoice_numbers || '');
        if (numbers.includes(',')) return false;
        if (numbers && invoiceNumber && !numbers.includes(invoiceNumber)) return false;
        return true;
    };
    const movable = payments.filter(appliesOnlyHere);
    if (movable.length < payments.length) {
        result.warnings.push(`${payments.length - movable.length} payment(s) also settle other invoices — left untouched`);
    }
    const round = (n) => Math.round((parseFloat(n) || 0) * 100) / 100;
    const paid = round(movable.reduce((s, p) => s + (parseFloat(p.amount) || 0), 0));
    if (paid <= 0.01) return result;

    const oldTarget = Math.min(paid, Math.max(0, round((parseFloat(originalInvoice.total) || 0) - round(creditNoteTotal))));
    // The replacement is settled by its outstanding BALANCE, not its total: a
    // document that already took money must not be paid twice.
    const replacementDue = round(
        parseFloat(replacementInvoice.balance) >= 0 ? replacementInvoice.balance : replacementInvoice.total
    );
    const newTarget = Math.min(round(paid - oldTarget), Math.max(0, replacementDue));

    const sample = movable[0];
    // The money follows the goods, and so does the ledger it was deposited in:
    // a receipt already sitting in a gateway clearing account must be
    // re-recorded into that same account. Only a receipt with no account of
    // its own — the Undeposited Funds backlog this flow used to create — gets
    // its channel resolved from the order.
    let depositAccount = isUndepositedReceipt(sample) ? '' : sample.account_id;
    if (!depositAccount) {
        depositAccount = (await clearingForOrder(originalInvoice.reference_number))?.accountId || '';
    }
    const recordOn = (targetInvoiceId, amount, description) => zohoService.recordPayment({
        customer_id: sample.customer_id || originalInvoice.customer_id,
        amount,
        date: sample.date || new Date().toISOString().split('T')[0],
        payment_mode: sample.payment_mode || 'cash',
        invoices: [{ invoice_id: targetInvoiceId, amount_applied: amount }],
        description,
        ...(depositAccount ? { account_id: depositAccount } : {})
    });

    const deleted = [];
    for (const p of movable) {
        try {
            await zohoService.deletePayment(p.payment_id);
            deleted.push(p);
        } catch (e) {
            // Never leave money unrecorded: put back what was already removed.
            const removed = round(deleted.reduce((s, d) => s + (parseFloat(d.amount) || 0), 0));
            const back = Math.min(removed, oldTarget);
            if (back > 0) {
                await recordOn(invoiceId, back, 'Exchange: payment restored after a failed transfer').catch(() => {});
            }
            result.warnings.push(`payment ${p.payment_id} could not be moved: ${e.message}`);
            return result;
        }
    }

    if (oldTarget > 0) {
        try {
            await recordOn(invoiceId, oldTarget, 'Exchange: payment re-recorded after the exchange credit note');
            result.stayed = oldTarget;
        } catch (e) {
            result.warnings.push(`₹${oldTarget} not recorded back on the original invoice: ${e.message}`);
        }
    }
    if (newTarget > 0) {
        try {
            await recordOn(replacementInvoice.invoice_id, newTarget, 'Exchange: payment transferred from the original invoice');
            result.moved = newTarget;
        } catch (e) {
            result.warnings.push(`₹${newTarget} not recorded on the replacement invoice: ${e.message}`);
        }
    }
    result.leftover = Math.max(0, round(paid - result.moved - result.stayed));
    if (result.leftover > 0) {
        result.warnings.push(`₹${result.leftover} of recorded payment is now unused (refund/advance) — settle manually`);
    }
    return result;
}

/**
 * Which Books account should a receipt for this order sit in?
 *
 * The sync payload is the only place the gateway survives once the Shopify
 * order is out of reach, so the channel is read from zoho_sync_log. COD needs
 * the booking platform as well, which lives on shipments.carrier. Nothing here
 * is fatal — an order with no recorded payload simply gets no account and
 * Books holds the receipt in Undeposited Funds, exactly as before.
 */
async function clearingForOrder(rawOrderId) {
    const key = String(rawOrderId || '').replace(/^#/, '').trim();
    if (!key) return null;
    let gateway = '';
    try {
        const rows = await dbAdapter.query(
            `SELECT original_payload FROM zoho_sync_log WHERE shopify_order_id = ? ORDER BY created_at DESC LIMIT 1`,
            [key]
        );
        const payload = rows[0]?.original_payload;
        if (payload) {
            const o = typeof payload === 'string' ? JSON.parse(payload) : payload;
            gateway = orderGatewayText(o);
        }
    } catch (e) {
        return null;
    }
    if (COD_TEXT.test(gateway)) {
        const carrier = await zohoCodService.bookingPlatformForOrder(key).catch(() => '');
        return resolveClearingAccount({ mode: 'cod', carrier, gateway });
    }
    return resolveClearingAccount({ mode: 'prepaid', gateway });
}

/**
 * Was this order actually paid? The Zoho documents cannot answer that once a
 * cleanup flow has deleted the payment, so ask the source that recorded the
 * order: the Shopify payload in the sync log.
 */
async function orderPaidFromSyncLog(orderId) {
    const key = String(orderId || '').replace(/^#/, '');
    if (!key) return false;
    try {
        const rows = await dbAdapter.query(
            `SELECT original_payload->>'financial_status' AS financial_status
             FROM zoho_sync_log WHERE shopify_order_id = ? ORDER BY created_at DESC LIMIT 1`,
            [key]
        );
        const status = String(rows[0]?.financial_status || '').toLowerCase();
        return status === 'paid' || status === 'partially_paid';
    } catch (e) {
        return false;
    }
}

/**
 * Settle the replacement invoice.
 *
 * The customer's money follows the goods: when the order was paid, what they
 * paid is what funds the product they now hold, and the credit note released
 * exactly that amount on the original invoice. Moving recorded payments already
 * covers the usual case — this covers the ones where nothing is left to move
 * (an old cleanup flow deleted the payment, or it never reached this invoice),
 * which is what leaves a paid exchange showing as overdue.
 *
 * Unpaid (COD) orders are deliberately left alone: their money is still to be
 * collected, so the warning says so instead of inventing a receipt.
 */
async function settleReplacementInvoice({ replacementInvoiceId, creditNoteTotal = 0, orderPaid = false, orderId = '', paymentMode = 'cash', gateway = '' }) {
    const out = { settled: 0, balance: 0, warnings: [] };
    if (!replacementInvoiceId) return out;

    const round = (n) => Math.round((parseFloat(n) || 0) * 100) / 100;
    let invoice;
    try {
        invoice = await zohoService.getInvoice(replacementInvoiceId);
    } catch (e) {
        out.warnings.push(`replacement invoice re-read failed: ${e.message}`);
        return out;
    }

    out.balance = round(invoice?.balance);
    if (out.balance <= 0.02) return out; // already settled

    if (!orderPaid) {
        out.warnings.push(`replacement invoice ${invoice.invoice_number || replacementInvoiceId} carries ₹${out.balance} — the order is not marked paid, so COD/collection settles it`);
        return out;
    }

    const credit = round(creditNoteTotal);
    const amount = credit > 0 ? Math.min(out.balance, credit) : out.balance;
    if (!(amount > 0)) return out;

    try {
        // Same rule as every other receipt: name the account the money is in,
        // or Books parks it in Undeposited Funds. A caller holding the live
        // Shopify order passes its gateway; otherwise read it off the sync log.
        const clearing = gateway
            ? resolveClearingAccount({ mode: paymentMode === 'cash' ? 'cod' : 'prepaid', gateway })
            : await clearingForOrder(orderId);
        await zohoService.recordPayment({
            customer_id: invoice.customer_id,
            amount,
            date: new Date().toISOString().split('T')[0],
            payment_mode: paymentMode,
            invoices: [{ invoice_id: replacementInvoiceId, amount_applied: amount }],
            description: `Exchange: settles the replacement invoice (order #${String(orderId).replace(/^#/, '')})`,
            ...(clearing?.accountId ? { account_id: clearing.accountId } : {})
        });
        out.settled = amount;
        out.clearingAccount = clearing?.accountId || null;
        console.log(`✅ Zoho exchange: replacement invoice ${invoice.invoice_number || replacementInvoiceId} settled with ₹${amount}${clearing?.label ? ` → ${clearing.label}` : ''} (the customer already paid for the replacement)`);
    } catch (e) {
        out.warnings.push(`₹${amount} could not be recorded on the replacement invoice: ${e.message}`);
    }
    return out;
}

/**
 * Handle a Shopify refund event (customer return).
 * Called from the Shopify webhook when refunds/create fires.
 */
async function handleShopifyRefund(shopifyOrder, refundData) {
    // Refund webhooks carry Shopify's INTERNAL order id — resolve the
    // display number used in the sync log and Zoho reference numbers.
    const rawOrderId = shopifyOrder.order_number?.toString() || shopifyOrder.id?.toString();
    const orderId = await resolveOrderNumber(rawOrderId);
    if (orderId !== rawOrderId && shopifyOrder) shopifyOrder.order_number = orderId;

    if (!orderId) {
        return { success: false, error: 'No order identifier' };
    }

    const refundId = refundData?.id?.toString() || '';

    // Idempotency: same Shopify refund delivered twice → one credit note only
    if (refundId) {
        const dup = await dbAdapter.query(
            `SELECT id FROM zoho_returns WHERE shopify_return_id = ? AND return_type = 'return' AND status IN ('pending', 'synced', 'credit_unapplied')`,
            [refundId]
        );
        if (dup.length > 0) {
            console.log(`✅ Zoho return: refund ${refundId} already processed, skipping duplicate`);
            return { success: true, alreadyProcessed: true, logId: dup[0].id };
        }
    }

    // refunds/create delivers refund_line_items where the product details
    // live on the nested line_item object
    const returnItems = (refundData?.refund_line_items || refundData?.line_items || []).map(entry => {
        const item = entry.line_item || entry;
        return {
            title: item.title || entry.title || '',
            sku: item.sku || entry.sku || '',
            quantity: entry.quantity || item.quantity || entry.restock_quantity || 1,
            price: parseFloat(item.price || entry.price || 0)
        };
    });

    if (returnItems.length === 0) {
        console.log(`ℹ️ Zoho return: order #${orderId} refund has no line items, skipping`);
        return { success: false, error: 'No return items' };
    }

    // Log the return
    const logResult = await dbAdapter.run(
        `INSERT INTO zoho_returns (shopify_order_id, shopify_return_id, return_type, original_items, corrected_items, status)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [orderId, refundId, 'return', JSON.stringify(returnItems), JSON.stringify(returnItems), 'pending']
    );

    try {
        // Credit note mirroring the original invoice — same tax basis,
        // discount reversed proportionally, item-linked for stock return.
        const reference = creditNoteReference(orderId, 'return', refundId);
        const result = await prepareAndCreateCreditNote({
            shopifyOrder,
            orderId,
            returnItems,
            returnType: 'return',
            reference
        });

        if (result.alreadyProcessed) {
            // A Books-side dedupe hit used to be recorded as plain `synced` here,
            // past the outcome helper entirely — so a re-delivered notification
            // that adopted a still-open note retired the return as done. Same
            // authority as the fresh-creation path below; only the message adds
            // nothing when the note really did land.
            const outcome = creditNoteLedgerOutcome(result);
            await dbAdapter.run(
                `UPDATE zoho_returns SET status = ?, zoho_credit_note_id = ?, error_message = ?, updated_at = NOW() WHERE id = ?`,
                [outcome.status, result.creditNoteId || null, outcome.message, logResult.lastInsertRowid]
            );
            return {
                success: true,
                alreadyProcessed: true,
                logId: logResult.lastInsertRowid,
                creditNoteId: result.creditNoteId,
                status: outcome.status,
                statusDetail: outcome.message
            };
        }

        // Update return log
        const outcome = creditNoteLedgerOutcome(result);
        await dbAdapter.run(
            `UPDATE zoho_returns SET status = ?, zoho_credit_note_id = ?, error_message = ?, updated_at = NOW() WHERE id = ?`,
            [outcome.status, result.creditNoteId || null, outcome.message, logResult.lastInsertRowid]
        );

        console.log(`✅ Zoho return: order #${orderId} → credit note ${result.creditNoteId || 'created'}${outcome.message ? ` — ${outcome.message}` : ''}`);
        return {
            success: true,
            logId: logResult.lastInsertRowid,
            creditNoteId: result.creditNoteId,
            status: outcome.status,
            statusDetail: outcome.message
        };

    } catch (err) {
        await dbAdapter.run(
            `UPDATE zoho_returns SET status = ?, error_message = ?, updated_at = NOW() WHERE id = ?`,
            ['failed', err.message, logResult.lastInsertRowid]
        );

        console.error(`❌ Zoho return failed for order #${orderId}: ${err.message}`);
        return { success: false, error: err.message, logId: logResult.lastInsertRowid };
    }
}

/**
 * Handle an RTO event (package returned to sender by carrier).
 * Called from carrier webhooks (Delhivery/Shiprocket) when status = RTO.
 */
async function handleRTO(shopifyOrder, carrierInfo = {}) {
    const rawOrderId = shopifyOrder.order_number?.toString() || shopifyOrder.id?.toString();
    const orderId = await resolveOrderNumber(rawOrderId);
    if (orderId !== rawOrderId && shopifyOrder) shopifyOrder.order_number = orderId;

    if (!orderId) {
        return { success: false, error: 'No order identifier' };
    }

    // Idempotency: one active RTO credit note per order
    const dup = await dbAdapter.query(
        `SELECT id FROM zoho_returns WHERE shopify_order_id = ? AND return_type = 'rto' AND status IN ('pending', 'synced', 'credit_unapplied')`,
        [orderId]
    );
    if (dup.length > 0) {
        console.log(`✅ Zoho RTO: order #${orderId} already has an RTO credit note, skipping duplicate`);
        return { success: true, alreadyProcessed: true, logId: dup[0].id };
    }

    // Get original order items for the credit note
    const returnItems = (shopifyOrder.line_items || []).map(item => ({
        title: item.title || '',
        sku: item.sku || '',
        quantity: item.quantity || 1,
        price: parseFloat(item.price || 0)
    }));

    if (returnItems.length === 0) {
        return { success: false, error: 'No items to return for RTO' };
    }

    // Log the RTO
    const logResult = await dbAdapter.run(
        `INSERT INTO zoho_returns (shopify_order_id, shopify_return_id, return_type, original_items, corrected_items, status)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
            orderId,
            carrierInfo.awb || carrierInfo.tracking_id || '',
            'rto',
            JSON.stringify(returnItems),
            JSON.stringify(returnItems),
            'pending'
        ]
    );

    try {
        const reference = creditNoteReference(orderId, 'rto');
        const result = await prepareAndCreateCreditNote({
            shopifyOrder,
            orderId,
            returnItems,
            returnType: 'rto',
            reference
        });

        const outcome = creditNoteLedgerOutcome(result);
        await dbAdapter.run(
            `UPDATE zoho_returns SET status = ?, zoho_credit_note_id = ?, error_message = ?, updated_at = NOW() WHERE id = ?`,
            [outcome.status, result.creditNoteId || null, outcome.message, logResult.lastInsertRowid]
        );

        console.log(`✅ Zoho RTO: order #${orderId} → credit note ${result.creditNoteId || 'created'}${outcome.message ? ` — ${outcome.message}` : ''}`);
        return {
            success: true,
            logId: logResult.lastInsertRowid,
            creditNoteId: result.creditNoteId,
            status: outcome.status,
            statusDetail: outcome.message
        };

    } catch (err) {
        await dbAdapter.run(
            `UPDATE zoho_returns SET status = ?, error_message = ?, updated_at = NOW() WHERE id = ?`,
            ['failed', err.message, logResult.lastInsertRowid]
        );

        console.error(`❌ Zoho RTO failed for order #${orderId}: ${err.message}`);
        return { success: false, error: err.message, logId: logResult.lastInsertRowid };
    }
}

/**
 * Pass a non-exchanged invoice line through untouched — same name, quantity,
 * rate, discount and GST split (shipping, COD, items outside the exchange).
 */
function preserveInvoiceLine(line) {
    const preserved = {
        name: line.name,
        description: line.description || line.name,
        quantity: parseFloat(line.quantity || 1),
        rate: parseFloat(line.rate || 0),
        discount: parseFloat(line.discount || 0),
        is_inclusive_tax: true
    };
    if (line.item_id) preserved.item_id = line.item_id;
    // Preserve tax treatment from the original line
    const tax = taxFromInvoiceLine(line);
    if (tax.cgst_rate) preserved.cgst_rate = tax.cgst_rate;
    if (tax.sgst_rate) preserved.sgst_rate = tax.sgst_rate;
    if (tax.igst_rate) preserved.igst_rate = tax.igst_rate;
    if (tax.tax_percentage) preserved.tax_percentage = tax.tax_percentage;
    return preserved;
}

/**
 * Turn one exchange item into the form the INVOICE uses. Bundle mappings are
 * keyed without a size ("HENLEY - 001 ( TRIPLE )") and the invoice usually
 * bills the components, so look the bundle up size-free and hand the size over
 * as the variant — the components come back as "... ( B ) - L".
 * Items that are not bundles come back as themselves.
 */
async function expandItem(item, bundleMap) {
    const title = String(item?.title || '');
    const size = item?.variant || extractSizeFromTitle(title);
    let base = title;
    if (size) {
        const sizeRe = String(size).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        base = base
            .replace(new RegExp(`\\s*-\\s*${sizeRe}\\s*$`, 'i'), '')
            .replace(new RegExp(`\\(\\s*${sizeRe}\\s*\\)\\s*$`, 'i'), '')
            .trim();
    }
    const raw = [{
        title: base,
        sku: item?.sku || '',
        quantity: parseInt(item?.quantity || 1) || 1,
        price: parseFloat(item?.price || 0) || 0,
        variant: size
    }];
    const { lineItems } = breakBundleLineItems(raw, bundleMap);
    return lineItems.map(li => {
        // breakBundleLineItems strips a size-suffixed title back to the base
        // name — re-attach it so it equals the invoice line name.
        const name = withSizeInTitle(li.name, li.variant || '');
        return {
            title: name,
            name,
            sku: li.sku || '',
            variant: li.variant || '',
            quantity: li.quantity,
            // For a bundle this is the prorated per-component price, the same
            // math the original invoice used; for a plain item it is the price
            // paid.
            price: parseFloat(li.rate) || 0,
            isBundleComponent: !!li.is_bundle_component
        };
    });
}

// Size tokens as they appear at the END of a product name. Deliberately an
// explicit list rather than "any short trailing word": a single letter can also
// be a colourway ("HENLEY - 001 ( W )"), and folding that into a size would
// point a credit note at the wrong stock item.
const SIZE_TOKEN_RE = /^(?:\d?(?:XS|S|M|L|XL|XXL|XXXL|XXXXL)|FREE|OS|OSFM)$/;

/**
 * Name key used for every invoice-line comparison.
 *
 * Whitespace is dropped entirely: the catalog and the dashboard disagree on
 * spacing around parens ("( ACID WASH)" vs "( ACID WASH )") while meaning the
 * same variant.
 *
 * The trailing size is then folded into one notation. Zoho invoices exist in
 * two shapes for the SAME variant — the canonical "PRODUCT ( COLOR ) - SIZE"
 * our sync writes today, and the older "PRODUCT ( COLOR ) (SIZE)" left by the
 * pre-convention backfills (~14% of the exchanged orders). Compared as they
 * come, a legacy line matches nothing and the exchange is quarantined as
 * needs_review, so the fold is what keeps real matches explicit: identical
 * style, identical colourway, identical size token — no fuzzy containment.
 */
const tightName = (s) => {
    const tight = String(s || '').replace(/\s+/g, '').toUpperCase();
    return tight.replace(/\(([A-Z0-9]{1,5})\)$/, (group, token) =>
        (SIZE_TOKEN_RE.test(token) ? `-${token}` : group));
};

// An older backfill appended the replacement as an extra ₹0 line ("Exchange
// replacement - S") instead of re-lining the original. It is never a real
// billed line: it must not decide the invoice's shape nor satisfy a match.
const isObsoleteLine = (l) => !(parseFloat(l.rate) > 0)
    && /^exchange replacement/i.test(String(l.description || ''));

/**
 * Pair every item the invoice bills with the item that takes its place, in the
 * shape the invoice itself uses: when the invoice bills a bundle as one line
 * ("WAFFLE-001 (BUNDLE) - S") both sides stay whole, when it bills the
 * components both sides are expanded so each keeps its own colourway and
 * price. Without this a component invoice would be rewritten as a single line
 * (total changes) or a bundle line would be rewritten as several.
 *
 * Directional on purpose: forwards (original → replacement) to bill what the
 * customer received, backwards (replacement → original) to undo a correction
 * made by the old in-place flow.
 */
async function pairExchangeItems({ fromItems, toItems, invoiceLines }) {
    const bundleMap = await getBundleMap();
    const billedNames = new Set((invoiceLines || [])
        .filter(l => !isObsoleteLine(l))
        .map(l => tightName(l.name)));
    const originals = [];
    const replacements = [];
    const count = Math.max((fromItems || []).length, (toItems || []).length);

    for (let i = 0; i < count; i++) {
        const fromItem = (fromItems || [])[i];
        const toItem = (toItems || [])[i];
        const origPlain = await expandItem(fromItem, {});          // no expansion
        const origExpanded = await expandItem(fromItem, bundleMap);
        const replPlain = await expandItem(toItem, {});
        const replExpanded = await expandItem(toItem, bundleMap);

        // Does the invoice bill this item whole, or as its components?
        const billedWhole = origPlain.some(o => billedNames.has(tightName(o.title)));
        const useWhole = billedWhole || origExpanded.length === 1;
        originals.push(...(useWhole ? origPlain : origExpanded));
        replacements.push(...(useWhole ? replPlain : replExpanded));
    }

    return { originals, replacements };
}

/**
 * Swap the invoice lines that were returned/exchanged for their replacement.
 * Each replacement inherits the rate, discount and GST split of the line it
 * replaces, so the invoice total — and the payments already recorded against
 * it — stay balanced. Bundles are expanded into size-wise singles like
 * everywhere else.
 *
 * Directional: `fromItems` are what the invoice currently bills, `toItems`
 * what takes their place. The same call therefore reverses a correction.
 *
 * `newDocument` renders the swap for a STANDALONE document (the replacement
 * invoice): charge lines are not carried over, the line discount is dropped,
 * and `rateFor` may override the price of each replacement.
 */
async function buildSwapLines({
    invoiceLines, fromItems, toItems, useRecordedPrice = false, newDocument = false, rateFor = null
}) {
    const resolver = getItemResolver();
    const { originals, replacements: brokenExchanged } = await pairExchangeItems({ fromItems, toItems, invoiceLines });

    let lines = (invoiceLines || []).map(l => ({ ...l, _matched: false }));
    // Same key as everywhere else: whitespace-free, uppercase, size notation
    // folded ("( M )" ≡ " - M") so a legacy invoice line still matches.
    const norm = tightName;
    const isProductLine = (l) => !isChargeLine(l);

    // An older backfill appended the replacement as an extra ₹0 line
    // ("Exchange replacement - S") instead of re-lining the original. That line
    // is superseded below, and keeping it would book the replacement twice.
    if (lines.some(l => isProductLine(l) && !isObsoleteLine(l))) {
        const before = lines.length;
        lines = lines.filter(l => !isObsoleteLine(l));
        if (lines.length !== before) {
            console.log(`🔁 Zoho exchange: dropping ${before - lines.length} zero-value replacement line(s) superseded by the correction`);
        }
    }

    // Find the invoice line a returned/exchanged item came from
    const findOrigLine = (item) => {
        const keys = [item.sku, item.title].filter(Boolean);
        for (const key of keys) {
            const hit = lines.find(l =>
                !l._matched && (
                    norm(l.sku || '') === norm(key) ||
                    norm(l.name || '') === norm(key) ||
                    (key.length > 3 && (norm(l.name || '').includes(norm(key)) || norm(key).includes(norm(l.name || ''))))
                )
            );
            if (hit) return hit;
        }
        return null;
    };

    for (const orig of originals) {
        const line = findOrigLine(orig);
        if (line) {
            line._matched = true;
            line._origItem = orig;
        }
    }

    // Catalog renames make SKU/title matching drift — fall back to positional
    // matching against the invoice's product lines so the swap still happens.
    if (!lines.some(l => l._matched)) {
        const productLines = lines.filter(isProductLine);
        const wanted = Math.max(originals.length, 1);
        for (let i = 0; i < Math.min(wanted, productLines.length); i++) {
            productLines[i]._matched = true;
            productLines[i]._origItem = originals[i] || null;
        }
    }

    const buildLine = async (exItem, origLine) => {
        // The pairing already produced invoice-shaped names (size included) —
        // keep them so the Zoho catalog item stays size-specific.
        const lineName = withSizeInTitle(exItem.name, exItem.variant);
        let rate = parseFloat(origLine?.rate || 0);
        if (!(rate > 0) && useRecordedPrice) {
            // Backfill case: an invoice recreated by the old flow carries the
            // replacement at ₹0 — fall back to the price on the exchange record.
            rate = parseFloat(origLine?._origItem?.price || 0) || 0;
        }
        // A standalone replacement invoice bills the price on the exchange
        // record; an in-place re-line keeps the amount already paid.
        if (rateFor) rate = rateFor(exItem, rate, origLine);
        const line = {
            name: lineName,
            description: `Exchange replacement — ${lineName}`,
            quantity: exItem.quantity,
            rate,
            discount: newDocument ? 0 : parseFloat(origLine?.discount || 0),
            is_inclusive_tax: true
        };
        if (origLine) {
            const tax = taxFromInvoiceLine(origLine);
            if (tax.cgst_rate) line.cgst_rate = tax.cgst_rate;
            if (tax.sgst_rate) line.sgst_rate = tax.sgst_rate;
            if (tax.igst_rate) line.igst_rate = tax.igst_rate;
            if (tax.tax_percentage) line.tax_percentage = tax.tax_percentage;
        }
        // Name is authoritative: the exchange SKU can still be the ORIGINAL
        // item's SKU (and this store's SKUs are junk values that collide with
        // unrelated Zoho items), which would move the wrong colourway's stock.
        const { item, via, conflict } = await resolver.resolveLine({ name: lineName, sku: exItem.sku });
        if (item?.item_id) line.item_id = item.item_id;
        else if (via === 'sku-conflict') console.warn(`⚠️ Zoho exchange: "${lineName}" NOT linked — sku "${exItem.sku}" belongs to catalog item "${conflict?.name}" (different style/colourway), so no stock movement`);
        else console.warn(`⚠️ Zoho exchange: no catalog item for "${lineName}" — line created without item_id (no stock movement)`);
        return line;
    };

    // Pair every replaced line with its own replacement: same product/colourway,
    // different size ("HENLEY - 001 ( B ) - L" ↔ "HENLEY - 001 ( B ) - M").
    // A bundle expands into several components, so line order alone would put
    // the wrong colourway on the wrong stock item.
    const baseKey = (name) => tightName(name)
        .replace(/-([A-Z0-9]{1,5})$/, (group, token) => (SIZE_TOKEN_RE.test(token) ? '' : group));
    const taken = new Array(brokenExchanged.length).fill(false);
    const takeReplacement = (lineName) => {
        const key = baseKey(lineName);
        let idx = brokenExchanged.findIndex((ex, i) =>
            !taken[i] && baseKey(withSizeInTitle(ex.name, ex.variant)) === key);
        // No name match (renamed style, unexpected component) — keep the old
        // positional behaviour rather than dropping the replacement.
        if (idx < 0) idx = taken.indexOf(false);
        if (idx < 0) return null;
        taken[idx] = true;
        return brokenExchanged[idx];
    };

    const corrected = [];
    for (const line of lines) {
        if (!line._matched) {
            // A standalone replacement invoice carries only the swapped items.
            if (!newDocument) corrected.push(preserveInvoiceLine(line));
            continue;
        }
        const exItem = takeReplacement(line.name);
        if (!exItem) continue; // fewer replacement items than original lines
        corrected.push(await buildLine(exItem, line));
    }
    // More replacement items than matched originals (a swap that turned into
    // two pieces) — append the remainder rather than dropping them.
    for (let i = 0; i < brokenExchanged.length; i++) {
        if (!taken[i]) corrected.push(await buildLine(brokenExchanged[i], null));
    }
    return corrected;
}

// NOTE: an exchange is never booked by re-billing the original invoice.
// The returned product is reversed with a credit note on that invoice and the
// product the customer received is billed on its own replacement invoice
// (createExchangeReplacementInvoice) — see handleExchange.

const money = (n) => Math.round((parseFloat(n) || 0) * 100) / 100;
const lineFingerprint = (l) => `${l.name} x${money(l.quantity)} @${money(l.rate).toFixed(2)}`;

/**
 * Plan the exchange documents for an order — read-only.
 *
 * Target state (what applyExchangePlan writes):
 *   original invoice  bills what the customer ORDERED, with the returned
 *                     items reversed by the EXCH-<order> credit note
 *   EXCH-INV-<order>  bills what the customer RECEIVED, priced from the
 *                     exchange record
 *
 * Orders booked by the OLD flow need repairs: that flow deleted the credit
 * note and re-lined the invoice in place, and its fallback left a ₹0
 * "stock only" EXCH-INV document behind. The plan therefore also carries the
 * lines needed to revert such an invoice, and re-lines an existing EXCH-INV
 * instead of creating a second document.
 *
 * The plan is serialisable and carries every payload apply needs, so a bulk
 * run can review every order first and then execute the writes without
 * re-reading anything from Zoho.
 *
 * `invoice`, `creditNoteId` and `replacementInvoiceId` may be passed in by a
 * bulk caller that already resolved them from paged list scans — that removes
 * up to three calls per order. Pass `null` for "known absent"; leave them
 * undefined to let this function look them up.
 */
async function planExchangeInvoice({
    orderId, originalItems, exchangedItems,
    invoice = null, creditNoteId, replacementInvoiceId, orderPaid,
    requireMatch = false, withPayments = false
}) {
    const ref = String(orderId || '').replace(/^#/, '').trim();
    const out = { orderId: ref, status: 'skipped', invoiceId: null, invoiceNumber: '', before: [], after: [], notes: [] };
    if (!ref) return { ...out, status: 'invalid_order' };
    if (!exchangedItems?.length) return { ...out, status: 'no_exchanged_items' };

    // 1. Locate the original invoice. The EXCH-INV document carries its own
    //    reference, so searching the bare order number never returns it.
    if (!invoice) {
        try {
            const found = await zohoService.searchInvoice({ reference_number: ref });
            invoice = found.find(i => i.status !== 'void' && i.status !== 'deleted') || null;
        } catch (e) {
            return { ...out, status: 'invoice_lookup_failed', notes: [e.message] };
        }
    }
    if (!invoice) return { ...out, status: 'no_invoice' };
    out.invoiceId = invoice.invoice_id;
    out.invoiceNumber = invoice.invoice_number || '';
    if (invoice.status === 'void' || invoice.status === 'deleted') {
        return { ...out, status: 'invoice_void' };
    }

    // 2. Read the current lines — the only per-order detail call.
    let full = invoice;
    if (!Array.isArray(invoice.line_items) || invoice.line_items.length === 0) {
        try {
            full = await zohoService.getInvoice(invoice.invoice_id);
        } catch (e) {
            return { ...out, status: 'invoice_fetch_failed', notes: [e.message] };
        }
    }
    if (!full?.line_items?.length) return { ...out, status: 'no_invoice_lines' };

    const keyOf = tightName;
    const lineMatches = (l, item) => {
        const name = keyOf(l.name);
        return [item?.sku, item?.title].filter(Boolean).map(keyOf).some(k =>
            name === k || (k.length > 3 && (name.includes(k) || k.includes(name)))
        );
    };
    // ₹0 lines the old backfill appended are not real invoice lines.
    const productLines = full.line_items.filter(l => !isChargeLine(l) && !isObsoleteLine(l));
    const billsAll = (items) => (items || []).length > 0
        && items.every(it => productLines.some(l => lineMatches(l, it)));

    // 2a. An invoice that bills EVERY product line at ₹0 was never priced — the
    // sync wrote the catalogue item without a rate (legacy unresolved items).
    // There is no money on it to reverse, so the credit note caps to nothing,
    // and capLinesToTotal bails out when its ceiling is not positive — which
    // leaves the replacement billing a real due against a ₹0 invoice. These
    // need the product-price backfill, not exchange documents, so they are
    // reported here; guard 7a catches the rest of the no-ceiling shape (an
    // invoice whose priced line was never matched) on the way through.
    if (productLines.length && !productLines.some(l => parseFloat(l.rate) > 0)) {
        return {
            ...out,
            status: 'needs_review',
            before: full.line_items.map(lineFingerprint),
            notes: [...out.notes,
                'original invoice bills every line at ₹0 — prices never synced, so there is nothing to credit; needs a product-price backfill']
        };
    }

    // 3. Safety gate for bulk runs: only touch an order whose returned items
    //    can be tied to a real invoice line by name/SKU. Anything ambiguous is
    //    reported instead of written.
    const billsReplacement = billsAll(exchangedItems) && !billsAll(originalItems);
    if (requireMatch) {
        const { originals: matchedItems } = await pairExchangeItems({
            fromItems: originalItems, toItems: exchangedItems, invoiceLines: full.line_items
        });
        const unmatched = matchedItems.filter(it => !productLines.some(l => lineMatches(l, it)));
        if (unmatched.length && !billsReplacement) {
            return {
                ...out,
                status: 'needs_review',
                before: full.line_items.map(lineFingerprint),
                notes: [
                    ...out.notes,
                    `no invoice line for returned item(s): ${unmatched.map(u => u.title || u.sku || '?').join(', ')}`
                ]
            };
        }
    }

    // 4. Existing exchange documents for this order.
    if (creditNoteId === undefined) {
        creditNoteId = null;
        try {
            const cns = await zohoService.searchCreditNotes({ reference_number: `EXCH-${ref}` });
            creditNoteId = cns[0]?.creditnote_id || null;
        } catch (e) {
            out.notes.push(`credit note lookup failed: ${e.message}`);
        }
    }

    let replacementRow = null;
    if (replacementInvoiceId === undefined) {
        replacementInvoiceId = null;
        try {
            const reps = await zohoService.searchInvoice({ reference_number: `EXCH-INV-${ref}` });
            // A VOID document cannot be re-lined or paid, so it never counts as
            // "the replacement invoice already exists" — a usable one is made.
            replacementRow = reps.find(i => i.status !== 'void' && i.status !== 'deleted') || null;
            replacementInvoiceId = replacementRow?.invoice_id || null;
            if (!replacementRow && reps.length) {
                out.notes.push(`${reps.length} void EXCH-INV document(s) — a usable one will be created`);
            }
        } catch (e) {
            out.notes.push(`EXCH-INV lookup failed: ${e.message}`);
        }
    }

    // 5. An invoice re-lined by the old flow bills the replacement — restore
    //    the original items first, or the credit note would reverse the wrong
    //    product (and stock).
    const revertLineItems = billsReplacement
        ? await buildSwapLines({
            invoiceLines: full.line_items,
            fromItems: exchangedItems,
            toItems: originalItems,
            useRecordedPrice: true
        })
        : null;
    const baseLines = revertLineItems || full.line_items;

    // 6. Credit note for the returned items, mirroring the invoice lines they
    //    came from (rate, discount share, GST split, item linkage).
    let creditNotePayload = null;
    let creditNoteTotal = 0;
    // Why the ceiling ended up at ₹0 when it does — guard 7a reports the real
    // reason instead of guessing, because the ways it happens need different
    // humans (a price backfill, a manual credit reconciliation, or a repair of
    // the empty note already on file).
    let ceilingGap = '';
    if (!creditNoteId) {
        const creditReference = creditNoteReference(ref, 'exchange');
        const baseInvoice = {
            ...full,
            line_items: revertLineItems
                ? revertLineItems.map(l => ({ ...l, taxes: taxesArrayFromRates(l) }))
                : full.line_items,
            // Reverting the re-line removes the credits applied against it.
            credits_applied: billsReplacement ? 0 : full.credits_applied
        };
        creditNotePayload = await buildMirroredCreditNotePayload({
            shopifyOrder: { order_number: ref, id: ref },
            orderId: ref,
            returnItems: originalItems,
            returnType: 'exchange',
            fullInvoice: baseInvoice,
            reference: creditReference
        });
        const cap = capCreditNoteToBalance(creditNotePayload, baseInvoice, creditReference, 'exchange');
        if (cap.fullyCredited) creditNotePayload = null;
        // Measured the way Books measures the document it is about to create.
        // Summing rate × quantity − discount gives the NET of the note, while
        // the note's own total carries GST whenever the invoice is
        // tax-exclusive — and this number is the ceiling the replacement is
        // capped to. On a ₹1,199 exclusive invoice that meant a ₹1,199
        // replacement against a ₹1,258.95 credit note: the GST the customer had
        // already paid stayed on their account as unused credit instead of
        // buying the replacement.
        creditNoteTotal = money(estimatePayloadTotal(creditNotePayload));
        if (cap.fullyCredited) {
            const credited = parseFloat(baseInvoice.credits_applied) || 0;
            ceilingGap = `only ₹${money(parseFloat(baseInvoice.total) - credited).toFixed(2)} of the ₹${money(baseInvoice.total).toFixed(2)} invoice is still creditable (₹${credited.toFixed(2)} already credited)`;
        } else if (!(creditNoteTotal > 0)) {
            ceilingGap = 'the returned item(s) mirror only ₹0 lines on the invoice, so the credit note comes out empty';
        }
    } else {
        // The credit note already exists — its total is the ceiling the
        // replacement must respect, so read it once instead of guessing.
        try {
            const cn = await zohoService.getCreditNote(creditNoteId);
            creditNoteTotal = money(cn?.total);
            if (!(creditNoteTotal > 0)) {
                ceilingGap = `the credit note on file (${cn?.creditnote_number || creditNoteId}) totals ₹${creditNoteTotal.toFixed(2)}`;
            }
        } catch (e) {
            out.notes.push(`credit note total lookup failed: ${e.message}`);
            ceilingGap = 'the credit note on file could not be read';
        }
    }

    // 7. The replacement product on its own invoice, priced from the exchange
    //    record (the old flow billed it at ₹0), capped at the credit note so a
    //    swap never opens a due of its own.
    const replacementInvoiceLines = await buildReplacementInvoiceLines({
        invoiceLines: baseLines, originalItems, exchangedItems, capTotal: creditNoteTotal
    });
    const replacementTotal = money(replacementInvoiceLines.reduce(
        (s, l) => s + money(l.rate) * (parseFloat(l.quantity) || 1), 0));
    // 7a. Nothing to credit means nothing to bill either. The replacement
    // invoice is capped at the credit note precisely so a swap never opens a
    // due of its own, and capLinesToTotal deliberately returns its lines
    // unscaled when the ceiling is not positive — so with no credit note the
    // replacement would bill its full price against an invoice that owes
    // nothing. That is a fabricated receivable, not an exchange: 98 orders in
    // the all-time plan, ₹1,53,737. Report them with the reason the ceiling is
    // missing; the price backfill or a human decides, the run writes nothing.
    if (replacementInvoiceLines.length && !(creditNoteTotal > 0) && replacementTotal > 0) {
        return {
            ...out,
            status: 'needs_review',
            before: full.line_items.map(lineFingerprint),
            notes: [...out.notes, `no credit note to bill against${ceilingGap ? ` — ${ceilingGap}` : ''} — the replacement would bill ₹${replacementTotal.toFixed(2)} against it, which is a due nobody owes. Needs a human, not a document`]
        };
    }

    // Re-line when the document is missing, carries no price (the old ₹0
    // artifact), or is priced differently from what the swap now calls for —
    // that last case is how an overstated replacement stops showing a due.
    const existingTotal = replacementRow ? money(replacementRow.total) : null;
    const replacementNeedsLines = replacementInvoiceLines.length > 0 && (replacementRow
        ? !(existingTotal > 0) || Math.abs(existingTotal - replacementTotal) > 0.01
        : !replacementInvoiceId);

    out.before = full.line_items.map(lineFingerprint);
    out.after = replacementInvoiceLines.map(lineFingerprint);
    out.creditNoteId = creditNoteId;
    out.creditNotePayload = creditNotePayload;
    out.creditNoteTotal = creditNoteTotal;
    out.replacementInvoiceId = replacementInvoiceId;
    out.replacementInvoiceLines = replacementInvoiceLines;
    out.replacementNeedsLines = replacementNeedsLines;
    out.replacementTotal = replacementTotal;
    out.revertLineItems = revertLineItems;
    out.customerId = full.customer_id || null;
    out.gstTreatment = full.gst_treatment || 'consumer';
    out.placeOfSupply = full.place_of_supply || null;
    // Credits already on the invoice once the revert is written — the apply
    // pass uses it to tell an applied credit note from an unapplied one.
    out.creditsApplied = money(billsReplacement ? 0 : full.credits_applied);
    out.totalBefore = money(full.total);
    out.totalAfter = replacementTotal;
    out.withPayments = !!withPayments;

    // 8. Money: a paid order must end with the replacement invoice settled, and
    //    a COD one must not be paid before the cash arrives.
    out.orderPaid = orderPaid !== undefined
        ? !!orderPaid
        : (await orderPaidFromSyncLog(ref))
            || /paid|partially_paid/.test(String(full.status || '').toLowerCase())
            || !!(full.payments && full.payments.length);
    out.replacementBalance = replacementRow ? money(replacementRow.balance) : null;
    out.replacementNeedsSettlement = !!(withPayments && out.orderPaid && replacementInvoiceId
        && (replacementNeedsLines || (out.replacementBalance || 0) > 0.02));

    out.changed = !!(revertLineItems || creditNotePayload || replacementNeedsLines || out.replacementNeedsSettlement);
    return { ...out, status: out.changed ? 'would_fix' : 'already_correct' };
}

/**
 * Execute a plan produced by planExchangeInvoice: revert an old in-place
 * re-line, book the credit note for the returned items, then write the
 * replacement invoice. Payments move only when the plan asked for it. Safe to
 * call twice — a second pass finds the documents already in place.
 */
async function applyExchangePlan(plan) {
    const out = { ...plan, notes: [...(plan.notes || [])] };
    const ref = String(out.orderId || '').replace(/^#/, '');
    if (!out.invoiceId) return { ...out, status: 'invalid_plan' };

    // 0. Write-time backstop for guard 7a. The planner refuses to park an
    // exchange with nothing to credit, but a plan is a serialisable snapshot:
    // a queue built before that guard existed still holds entries whose credit
    // note totals ₹0 while the replacement carries a real price, and replaying
    // one books a receivable the customer never owed. Nothing here can be
    // trusted to have been re-planned, so the same rule is enforced again on
    // the way out — before step 1, so a blocked plan writes no document at all.
    const noteOnFile = money(out.creditNoteTotal);
    const noteToWrite = money(estimatePayloadTotal(out.creditNotePayload));
    const ceiling = out.creditNoteId ? noteOnFile : noteToWrite;
    const willBill = (out.replacementInvoiceLines || [])
        .reduce((s, l) => s + money(l.rate) * (parseFloat(l.quantity) || 1), 0);
    if (!(ceiling > 0) && willBill > 0.01) {
        return {
            ...out,
            status: 'needs_review',
            notes: [...out.notes, `plan carries no credit note to bill against (ceiling ₹${money(ceiling).toFixed(2)}) while the replacement would bill ₹${money(willBill).toFixed(2)} — nothing was written; re-plan this order instead of replaying it`]
        };
    }

    // 1. Undo an old in-place re-line: the invoice must bill what the customer
    //    ordered before the credit note can reverse the returned item.
    if (Array.isArray(out.revertLineItems) && out.revertLineItems.length > 0) {
        try {
            await zohoService.updateInvoice(
                out.invoiceId,
                { line_items: out.revertLineItems, is_inclusive_tax: true },
                `Exchange: restore the originally invoiced items (order #${ref})`
            );
        } catch (e) {
            return { ...out, status: 'revert_failed', notes: [...out.notes, e.message] };
        }
    }

    // 2. Credit note on the ORIGINAL invoice for the returned item(s).
    let creditNeedsReapply = false;
    if (out.creditNotePayload?.line_items?.length && !out.creditNoteId) {
        try {
            const cn = await zohoService.createCreditNote(out.creditNotePayload);
            out.creditNoteId = cn?.creditnote_id || null;
            out.creditNoteTotal = money(cn?.total ?? out.creditNoteTotal);
            out.notes.push(`credit note ${out.creditNoteId} booked`);
            // Books can leave the new note as unused customer credit; apply it
            // so the original invoice actually drops by the returned amount.
            if (out.creditNoteId) {
                creditNeedsReapply = !(await ensureCreditNoteApplied({
                    creditNote: { creditnote_id: out.creditNoteId, total: out.creditNoteTotal },
                    fullInvoice: {
                        invoice_id: out.invoiceId,
                        invoice_number: out.invoiceNumber,
                        credits_applied: out.creditsApplied || 0
                    },
                    reference: creditNoteReference(ref, 'exchange'),
                    returnType: 'exchange'
                }));
            }
        } catch (e) {
            return { ...out, status: 'credit_note_failed', notes: [...out.notes, e.message] };
        }
    }

    // 2b. Books has now said what the note it created is worth, so a plan that
    // estimated that number differently must not bill the replacement short.
    // The stale shape is exact: an older plan measured the note as the SUM OF
    // ITS LINES, which on a tax-exclusive invoice is the amount net of GST, so
    // the replacement was capped at net while the note Books applied totals
    // net + GST — the tax the customer already paid would have stranded on
    // their account as unused credit (₹59.95 on a ₹1,199 swap). Anything that
    // is not that ratio is a real price difference, and a cheaper replacement
    // keeps its own price.
    if (out.creditNoteTotal > 0 && out.replacementInvoiceLines?.length) {
        const amountOf = (l) => money(l.rate) * (parseFloat(l.quantity) || 1);
        const planned = money(out.replacementInvoiceLines.reduce((s, l) => s + amountOf(l), 0));
        const pct = planned > 0 ? money(
            out.replacementInvoiceLines.reduce((s, l) => s + amountOf(l) * lineTaxPct(l), 0) / planned) : 0;
        if (planned > 0 && out.creditNoteTotal > planned + 0.02
            && Math.abs(money(planned * (1 + pct / 100)) - out.creditNoteTotal) <= 0.05) {
            out.replacementInvoiceLines = capLinesToTotal(out.replacementInvoiceLines, out.creditNoteTotal, true);
            out.replacementTotal = money(out.replacementInvoiceLines.reduce((s, l) => s + amountOf(l), 0));
            out.totalAfter = out.replacementTotal;
            out.notes.push(`replacement re-based from ₹${planned.toFixed(2)} onto the credit note's ₹${out.creditNoteTotal.toFixed(2)} (the plan had the note net of GST)`);
        }
    }

    // 3. The replacement product on its own invoice.
    if (out.replacementNeedsLines && out.replacementInvoiceLines?.length) {
        try {
            if (out.replacementInvoiceId) {
                await zohoService.updateInvoice(
                    out.replacementInvoiceId,
                    { line_items: out.replacementInvoiceLines, is_inclusive_tax: true },
                    `Exchange: replacement items billed (order #${ref})`
                );
            } else {
                const payload = {
                    customer_id: out.customerId || undefined,
                    date: new Date().toISOString().split('T')[0],
                    payment_terms: 0,
                    line_items: out.replacementInvoiceLines,
                    notes: `Exchange replacement for Shopify Order #${ref}`,
                    reference_number: `EXCH-INV-${ref}`,
                    is_inclusive_tax: true,
                    gst_treatment: out.gstTreatment || 'consumer'
                };
                if (out.placeOfSupply) payload.place_of_supply = out.placeOfSupply;
                const created = await zohoService.createInvoice(payload);
                out.replacementInvoiceId = created?.invoice_id || null;
            }
            if (out.replacementInvoiceId) {
                try {
                    await zohoService.markInvoiceSent(out.replacementInvoiceId);
                } catch (e) {
                    out.notes.push(`mark-sent failed: ${e.message}`);
                }
            }
        } catch (e) {
            return { ...out, status: 'replacement_invoice_failed', notes: [...out.notes, e.message] };
        }
    }

    // 4. Payments are only re-allocated on request: a bulk run over historical
    //    orders leaves the money where it already sits.
    if (out.withPayments && out.replacementInvoiceId) {
        try {
            const moved = await moveExchangePayments({
                originalInvoice: {
                    invoice_id: out.invoiceId,
                    invoice_number: out.invoiceNumber,
                    total: out.totalBefore,
                    customer_id: out.customerId
                },
                replacementInvoice: { invoice_id: out.replacementInvoiceId, total: out.replacementTotal },
                creditNoteTotal: out.creditNoteTotal || 0
            });
            out.paymentMove = moved;
            out.notes.push(...moved.warnings);

            // A fully paid invoice sits in Books' "closed" status, and Books
            // refuses to apply a credit note to a closed invoice — the move
            // above is what takes the payment off and opens it, so the credit
            // can only land afterwards. Without this retry every paid exchange
            // (726 of the 751 backfilled) leaves the note as stranded customer
            // credit while the original invoice shows the returned amount as
            // due. Verified on the 2026-11-09 canary: 3 of 3 rejected.
            if (creditNeedsReapply && out.creditNoteId) {
                const reapplied = await ensureCreditNoteApplied({
                    creditNote: { creditnote_id: out.creditNoteId, total: out.creditNoteTotal },
                    fullInvoice: {
                        invoice_id: out.invoiceId,
                        invoice_number: out.invoiceNumber,
                        credits_applied: 0
                    },
                    reference: creditNoteReference(ref, 'exchange'),
                    returnType: 'exchange'
                });
                out.notes.push(reapplied
                    ? 'credit note applied once the payment move opened the invoice'
                    : 'credit note could not be applied even after the payment move');
            }
        } catch (e) {
            out.notes.push(`payment move failed: ${e.message}`);
        }

        // Whatever the move could not cover (the payment was destroyed by an
        // old cleanup, or never landed on this document) is settled here when
        // the order was paid — the replacement must not stay overdue.
        const settled = await settleReplacementInvoice({
            replacementInvoiceId: out.replacementInvoiceId,
            creditNoteTotal: out.creditNoteTotal || 0,
            orderPaid: out.orderPaid !== undefined ? out.orderPaid : await orderPaidFromSyncLog(ref),
            orderId: ref
        });
        out.paymentSettle = settled;
        out.notes.push(...settled.warnings);
    }

    return { ...out, status: out.notes.length ? 'fixed_with_warnings' : 'fixed' };
}

/** Plan + optionally apply in one call, for a single order. */
async function backfillExchangeInvoice(opts) {
    const plan = await planExchangeInvoice(opts);
    if (!opts.apply || plan.status !== 'would_fix') return plan;
    return applyExchangePlan(plan);
}

// The register stores each side of a swap as JSONB, but writers have passed
// both an array and a stringified array, so readers must accept either.
const asItemList = (items) => {
    if (Array.isArray(items)) return items;
    if (typeof items !== 'string') return [];
    try { const parsed = JSON.parse(items); return Array.isArray(parsed) ? parsed : []; } catch (e) { return []; }
};

/**
 * How much of one side of a swap the register actually identifies: items that
 * name a product, and items that carry a size (in `variant` or baked into the
 * title). Deliberately NOT price or sku — those drift between the two writers
 * on every re-notification and must never be read as a correction.
 */
function identityOfSwapSide(items) {
    const list = asItemList(items);
    let named = 0;
    let sized = 0;
    for (const i of list) {
        const title = String(i?.title || i?.name || '');
        if (title.trim()) named++;
        if (String(i?.variant || '').trim() || extractSizeFromTitle(title)) sized++;
    }
    return { count: list.length, named, sized };
}

/**
 * True when a repeat notification says something the booked one does not: the
 * same number of items, more of them identified. The case that motivated this
 * is the size — an exchange resolved before the dashboard knew the replacement
 * size books a line named after the product alone, which matches no catalog
 * item, so the invoice shows no size and no stock ever moves (#64622: the 18
 * Nov intake wrote "HENLEY - 001 ( ACID WASH )" with no item_id; the 28 Nov
 * re-resolve carried "- XL" and was discarded as a duplicate).
 */
function knowsSwapBetter(storedItems, incomingItems) {
    const was = identityOfSwapSide(storedItems);
    const now = identityOfSwapSide(incomingItems);
    if (!now.count || now.count !== was.count) return false;
    return now.named > was.named || now.sized > was.sized;
}

/**
 * Re-book only the replacement half of an already-logged exchange.
 *
 * A better-identified repeat notification changes WHICH catalog item the
 * replacement line points at and how it prints — never the amount. The credit
 * note is deduped by reference and the money is already on these documents, so
 * the reversal and payment steps are skipped on purpose: re-running them would
 * move a payment that is already where it belongs and add a second comment to
 * both invoices. The existing log row is refreshed in place so the register
 * still holds exactly one active exchange per order.
 */
async function rebookExchangeReplacement({ orderId, logId, stored, originalItems, exchangedItems }) {
    console.log(`🔁 Zoho exchange: order #${orderId} re-notified with a better-identified replacement `
        + `(${identityOfSwapSide(stored.corrected_items).sized} → ${identityOfSwapSide(exchangedItems).sized} sized of `
        + `${identityOfSwapSide(exchangedItems).count}) — re-lining against log ${logId}`);

    await dbAdapter.run(
        `UPDATE zoho_returns SET original_items = ?, corrected_items = ?, status = 'pending', error_message = NULL, updated_at = NOW() WHERE id = ?`,
        [JSON.stringify(originalItems), JSON.stringify(exchangedItems), logId]
    );

    const written = { success: false, rebooked: true, logId, replacementInvoiceId: null, error: null };
    try {
        const originalInvoice = await findInvoiceForOrder(orderId);
        const fullInvoice = originalInvoice ? await fetchFullInvoice(originalInvoice) : null;
        if (!fullInvoice?.line_items?.length) {
            throw new Error(`original invoice for order #${orderId} not found — nothing to pair the replacement with`);
        }
        // The swap stays money-neutral: the replacement is capped at what the
        // credit note released, exactly as the first booking capped it. The
        // ceiling must be read, not assumed — buildReplacementInvoiceLines
        // grosses the recorded price by the line's GST, so without a cap the
        // re-lined document bills the tax on top and opens a due nobody owes
        // (seen on #64622: a paid ₹1,299 became ₹1,363.95 overdue).
        const reference = creditNoteReference(orderId, 'exchange');
        let creditNoteTotal = 0;
        let bookedNote = null;
        try {
            const existingNotes = await zohoService.searchCreditNotes({ reference_number: reference });
            bookedNote = existingNotes[0] || null;
            creditNoteTotal = parseFloat(bookedNote?.total) || 0;
        } catch (cnErr) {
            console.warn(`⚠️ Zoho exchange: credit note ${reference} could not be read (${cnErr.message}) — re-lining without a ceiling`);
        }
        const replacementInvoice = await createExchangeReplacementInvoice({
            orderId,
            exchangedItems,
            originalItems,
            originalInvoice: fullInvoice,
            invoiceLines: fullInvoice.line_items,
            creditNoteTotal
        });
        if (!replacementInvoice?.invoice_id) throw new Error('replacement invoice was not written');
        written.replacementInvoiceId = replacementInvoice.invoice_id;
        written.success = true;
        // Re-lining the replacement says nothing about the ORIGINAL invoice, and
        // this row was set to 'pending' on the way in — so an unconditional
        // 'synced' here retired a swap whose credit note is still open, exactly
        // the erase the dedupe guard was fixed to prevent. Ask the note.
        const verdict = bookedNote
            ? await settlementVerdictForExistingNote(bookedNote, {
                reference, returnType: 'exchange', fullInvoice
            })
            : { creditNoteApplied: true, creditNoteSettlement: 'no booked note to check' };
        const outcome = creditNoteLedgerOutcome({
            success: true,
            alreadyProcessed: !!bookedNote,
            creditNoteId: bookedNote?.creditnote_id || null,
            creditNoteApplied: verdict.creditNoteApplied,
            creditNoteSettlement: verdict.creditNoteSettlement
        });
        written.status = outcome.status;
        await dbAdapter.run(
            `UPDATE zoho_returns SET status = ?, zoho_exchange_invoice_id = ?, error_message = ?, updated_at = NOW() WHERE id = ?`,
            [outcome.status, replacementInvoice.invoice_id, outcome.message, logId]
        );
        console.log(`✅ Zoho exchange: order #${orderId} replacement invoice ${replacementInvoice.invoice_id} re-lined with the size${outcome.status === 'synced' ? '' : ` — credit note still unapplied (${outcome.message})`}`);
    } catch (err) {
        written.error = err.message;
        await dbAdapter.run(
            `UPDATE zoho_returns SET status = 'failed', error_message = ?, updated_at = NOW() WHERE id = ?`,
            [err.message, logId]
        ).catch(() => {});
        console.error(`❌ Zoho exchange: re-booking the replacement for order #${orderId} failed: ${err.message}`);
    }
    return written;
}

/**
 * Handle an exchange (customer returns product A, gets product B).
 *
 * Books is kept as two documents, like a real exchange:
 *   1. a CREDIT NOTE on the original invoice for the product coming back
 *      (item-linked → the old variant returns to stock)
 *   2. a NEW INVOICE for the product going out (EXCH-INV-<order>), priced from
 *      the exchange record → the replacement variant leaves stock
 *   3. the customer's payment is moved onto the new invoice, so neither
 *      document is left over- or under-paid
 */
async function handleExchange(shopifyOrder, originalItems, exchangedItems) {
    const rawOrderId = shopifyOrder.order_number?.toString() || shopifyOrder.id?.toString();
    const orderId = await resolveOrderNumber(rawOrderId);
    if (orderId !== rawOrderId && shopifyOrder) shopifyOrder.order_number = orderId;

    if (!orderId) {
        return { success: false, error: 'No order identifier' };
    }

    // Idempotency: one active exchange record per order.
    // credit_unapplied belongs in this list like it does in the other three
    // writers: the note exists, so a repeat notification must not log a second
    // row for the same swap. Without it a re-delivered exchange event passes
    // this guard, gets `alreadyProcessed` from the Books-side dedupe, and lands
    // as `synced` — quietly erasing the honest flag the settlement fix writes.
    const dupEx = await dbAdapter.query(
        `SELECT id, original_items, corrected_items FROM zoho_returns WHERE shopify_order_id = ? AND return_type = 'exchange' AND status IN ('pending', 'synced', 'credit_unapplied')`,
        [orderId]
    );
    if (dupEx.length > 0 && knowsSwapBetter(dupEx[0].corrected_items, exchangedItems)) {
        return rebookExchangeReplacement({
            orderId, logId: dupEx[0].id, stored: dupEx[0], originalItems, exchangedItems
        });
    }
    if (dupEx.length > 0) {
        console.log(`✅ Zoho exchange: order #${orderId} already processed, skipping duplicate`);
        return { success: true, alreadyProcessed: true, logId: dupEx[0].id };
    }

    // Log the exchange with both original and exchanged items
    const logResult = await dbAdapter.run(
        `INSERT INTO zoho_returns (shopify_order_id, return_type, original_items, corrected_items, status)
         VALUES (?, ?, ?, ?, ?)`,
        [orderId, 'exchange', JSON.stringify(originalItems), JSON.stringify(exchangedItems), 'pending']
    );

    try {
        const summarise = (items) => (items || [])
            .map(i => `${i.quantity || 1}x ${i.title || i.sku || 'item'}${i.variant ? ' (' + i.variant + ')' : ''}`)
            .join(', ');
        const exchangedSummary = summarise(exchangedItems);

        // 1. Reverse the returned items on the ORIGINAL invoice. It keeps its
        //    lines, number, date and payments — the credit note is what
        //    reverses the old product (and returns its stock).
        const reference = creditNoteReference(orderId, 'exchange');
        const result = await prepareAndCreateCreditNote({
            shopifyOrder,
            orderId,
            returnItems: originalItems,
            returnType: 'exchange',
            reference,
            extraNotes: exchangedSummary ? `Exchanged for: ${exchangedSummary}` : ''
        });

        // 2. Bill what the customer actually received on its own invoice, at
        //    the price on the exchange record.
        const originalInvoice = await findInvoiceForOrder(orderId);
        const fullInvoice = originalInvoice ? await fetchFullInvoice(originalInvoice) : null;
        let replacementInvoice = null;
        if (fullInvoice?.line_items?.length) {
            try {
                replacementInvoice = await createExchangeReplacementInvoice({
                    orderId,
                    exchangedItems,
                    originalItems,
                    originalInvoice: fullInvoice,
                    invoiceLines: fullInvoice.line_items,
                    // A swap is money-neutral: the replacement cannot exceed what
                    // the credit note released on the returned item.
                    creditNoteTotal: result.creditNoteTotal || 0
                });
            } catch (invErr) {
                console.error(`❌ Zoho exchange: replacement invoice failed for order #${orderId}: ${invErr.message}`);
            }
        }

        // 3. The money follows the order, not one document: the part that pays
        //    for the replacement moves onto the replacement invoice.
        let paymentMove = null;
        let paymentSettle = null;
        // Step 3a is the only chance an exchange note gets on a paid order, so
        // step 5 has to know whether it landed. Without this the flag stays
        // invisible to the ledger write below.
        let noteReappliedAfterMove = false;
        if (replacementInvoice?.invoice_id && fullInvoice) {
            try {
                paymentMove = await moveExchangePayments({
                    originalInvoice: fullInvoice,
                    replacementInvoice,
                    creditNoteTotal: result.creditNoteTotal || 0
                });
                for (const warning of paymentMove.warnings) {
                    console.warn(`⚠️ Zoho exchange: order #${orderId} — ${warning}`);
                }
            } catch (pmErr) {
                console.warn(`⚠️ Zoho exchange: payment move failed for #${orderId}: ${pmErr.message}`);
            }

            // 3a. A fully paid invoice sits in Books' "closed" status and Books
            // refuses to apply a credit note to a closed invoice, so step 1
            // cannot land the credit on exactly the orders that need it. The
            // move above takes the payment off and opens the invoice, which is
            // the only moment the note can be applied. Skipping this leaves
            // every paid exchange with its credit note as stranded customer
            // credit while the original invoice shows the returned amount as
            // due — verified on the 2026-11-09 bulk canary (3 of 3 paid orders).
            if (result.creditNoteId && result.creditNoteApplied === false) {
                const reopened = await fetchFullInvoice(originalInvoice).catch(() => fullInvoice);
                const applied = await ensureCreditNoteApplied({
                    creditNote: { creditnote_id: result.creditNoteId, total: result.creditNoteTotal },
                    fullInvoice: reopened,
                    reference,
                    returnType: 'exchange'
                });
                noteReappliedAfterMove = applied;
                console.log(`🔁 Zoho exchange: order #${orderId} — credit note ${reference} `
                    + (applied ? 'applied once the payment move opened the invoice'
                        : 'still unapplied after the payment move'));
            }

            // 3b. Settle what the move could not cover. Without this the
            // replacement invoice stays OVERDUE on an exchange the customer
            // already paid for (their payment was often removed by an older
            // cleanup flow that deleted it together with a duplicate invoice).
            try {
                const financial = String(shopifyOrder?.financial_status || '').toLowerCase();
                paymentSettle = await settleReplacementInvoice({
                    replacementInvoiceId: replacementInvoice.invoice_id,
                    creditNoteTotal: result.creditNoteTotal || 0,
                    orderPaid: financial === 'paid' || financial === 'partially_paid'
                        || await orderPaidFromSyncLog(orderId),
                    orderId,
                    // Mirror the sync path: a gateway order is not a cash receipt.
                    paymentMode: (shopifyOrder?.payment_gateway_names || []).length ? 'online' : 'cash',
                    gateway: (shopifyOrder?.payment_gateway_names || []).join(' ')
                });
                for (const warning of paymentSettle.warnings) {
                    console.warn(`⚠️ Zoho exchange: order #${orderId} — ${warning}`);
                }
            } catch (stErr) {
                console.warn(`⚠️ Zoho exchange: settle failed for #${orderId}: ${stErr.message}`);
            }
        }

        // 4. Document the exchange on both documents.
        const replacementInvoiceId = replacementInvoice?.invoice_id || null;
        const noteText = `EXCHANGE — ${new Date().toISOString().split('T')[0]}\n`
            + `Original: ${summarise(originalItems)}\n`
            + `Exchanged for: ${exchangedSummary}\n`
            + 'Processed via returns server.';
        for (const docId of [fullInvoice?.invoice_id, replacementInvoiceId]) {
            if (!docId) continue;
            try {
                await zohoService.addInvoiceComment(docId, noteText);
                console.log(`📝 Zoho exchange: note added to invoice ${docId}`);
            } catch (noteErr) {
                console.warn(`⚠️ Zoho exchange: failed to add note to invoice ${docId}: ${noteErr.message}`);
            }
        }

        // 5. Persist what Zoho now holds for this exchange. An exchange with no
        //    replacement invoice is only half booked — record it as a failure so
        //    retryReturn (or the bulk backfill) picks the order up again.
        const partialFailure = (exchangedItems || []).length > 0 && !replacementInvoiceId;
        // The same lie the return paths used to tell lived here too: this wrote
        // `synced` whenever a replacement invoice existed, whether or not the
        // credit note ever reached the invoice. Exchanges are the single
        // biggest population in the register for exactly that reason.
        const outcome = noteReappliedAfterMove
            ? { status: 'synced', message: null }
            : creditNoteLedgerOutcome(result);
        const savedStatus = partialFailure ? 'failed' : outcome.status;
        const savedError = partialFailure
            ? `replacement invoice not created for order #${orderId}`
            : outcome.message;
        if (partialFailure) {
            console.error(`❌ Zoho exchange: order #${orderId} has no replacement invoice — flagged for retry`);
        }
        try {
            await dbAdapter.run(
                `UPDATE zoho_returns SET status = ?, zoho_credit_note_id = ?, zoho_exchange_invoice_id = ?, error_message = ?, updated_at = NOW() WHERE id = ?`,
                [savedStatus, result.creditNoteId || null, replacementInvoiceId, savedError, logResult.lastInsertRowid]
            );
        } catch (colErr) {
            // Column added post-rollout — fall back without it
            await dbAdapter.run(
                `UPDATE zoho_returns SET status = ?, zoho_credit_note_id = ?, error_message = ?, updated_at = NOW() WHERE id = ?`,
                [savedStatus, result.creditNoteId || null, savedError, logResult.lastInsertRowid]
            );
        }

        console.log(`✅ Zoho exchange: order #${orderId} → credit note ${result.creditNoteId || 'created'} + replacement invoice ${replacementInvoiceId || 'not created'}`
            + (savedError ? ` — ${savedError}` : ''));
        return {
            success: true,
            partialFailure,
            logId: logResult.lastInsertRowid,
            creditNoteId: result.creditNoteId,
            replacementInvoiceId,
            paymentMove,
            paymentSettle,
            status: savedStatus,
            statusDetail: savedError,
            originalItems,
            exchangedItems
        };

    } catch (err) {
        await dbAdapter.run(
            `UPDATE zoho_returns SET status = ?, error_message = ?, updated_at = NOW() WHERE id = ?`,
            ['failed', err.message, logResult.lastInsertRowid]
        );

        console.error(`❌ Zoho exchange failed for order #${orderId}: ${err.message}`);
        return { success: false, error: err.message, logId: logResult.lastInsertRowid };
    }
}

/**
 * Handle a return notification from the external returns server.
 * Called when a return request is approved/completed on the returns portal.
 * Creates a credit note in Zoho mirroring the original invoice.
 */
async function handleReturnsServerReturn(orderId, returnItems) {
    const rawOrderId = String(orderId || '').replace(/^#/, '');
    const resolvedOrderId = await resolveOrderNumber(rawOrderId);

    if (!resolvedOrderId) {
        return { success: false, error: 'No order identifier' };
    }

    // Idempotency: one credit note per order for returns-server returns
    const dup = await dbAdapter.query(
        `SELECT id FROM zoho_returns WHERE shopify_order_id = ? AND return_type = 'return_portal' AND status IN ('pending', 'synced', 'credit_unapplied')`,
        [resolvedOrderId]
    );
    if (dup.length > 0) {
        console.log(`✅ Zoho return (portal): order #${resolvedOrderId} already processed, skipping duplicate`);
        return { success: true, alreadyProcessed: true, logId: dup[0].id };
    }

    // Parse items if they come as JSON string
    let items = returnItems;
    if (typeof items === 'string') {
        try { items = JSON.parse(items); } catch (e) { items = []; }
    }

    const parsedItems = (items || []).map(i => ({
        title: i.title || i.name || '',
        sku: i.sku || '',
        quantity: parseInt(i.quantity || 1),
        price: parseFloat(i.paidPrice || i.price || 0)
    }));

    if (parsedItems.length === 0) {
        return { success: false, error: 'No return items provided' };
    }

    // Look up the original Shopify order from the sync log
    const syncLog = await dbAdapter.query(
        'SELECT original_payload FROM zoho_sync_log WHERE shopify_order_id = ? ORDER BY created_at DESC LIMIT 1',
        [resolvedOrderId]
    );

    let shopifyOrder = null;
    if (syncLog.length > 0) {
        shopifyOrder = typeof syncLog[0].original_payload === 'string'
            ? JSON.parse(syncLog[0].original_payload)
            : syncLog[0].original_payload;
    }
    if (!shopifyOrder) {
        shopifyOrder = { order_number: resolvedOrderId, id: resolvedOrderId, line_items: parsedItems };
    }

    // Log the return
    const logResult = await dbAdapter.run(
        `INSERT INTO zoho_returns (shopify_order_id, shopify_return_id, return_type, original_items, corrected_items, status)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [resolvedOrderId, 'portal-return', 'return_portal', JSON.stringify(parsedItems), JSON.stringify(parsedItems), 'pending']
    );

    try {
        const reference = creditNoteReference(resolvedOrderId, 'return_portal');
        const result = await prepareAndCreateCreditNote({
            shopifyOrder,
            orderId: resolvedOrderId,
            returnItems: parsedItems,
            returnType: 'return',
            reference,
            extraNotes: 'Return processed via returns portal'
        });

        const outcome = creditNoteLedgerOutcome(result);
        await dbAdapter.run(
            `UPDATE zoho_returns SET status = ?, zoho_credit_note_id = ?, error_message = ?, updated_at = NOW() WHERE id = ?`,
            [outcome.status, result.creditNoteId || null, outcome.message, logResult.lastInsertRowid]
        );

        console.log(`✅ Zoho return (portal): order #${resolvedOrderId} → credit note ${result.creditNoteId || 'created'}${outcome.message ? ` — ${outcome.message}` : ''}`);
        return {
            success: true,
            logId: logResult.lastInsertRowid,
            creditNoteId: result.creditNoteId,
            status: outcome.status,
            statusDetail: outcome.message
        };

    } catch (err) {
        await dbAdapter.run(
            `UPDATE zoho_returns SET status = ?, error_message = ?, updated_at = NOW() WHERE id = ?`,
            ['failed', err.message, logResult.lastInsertRowid]
        );

        console.error(`❌ Zoho return (portal) failed for order #${resolvedOrderId}: ${err.message}`);
        return { success: false, error: err.message, logId: logResult.lastInsertRowid };
    }
}

/**
 * RTO by order ID — looks up the original Shopify payload from the sync log.
 * Used by the shipment status cron (no carrier webhook needed).
 */
async function handleRTOByOrderId(orderId, carrierInfo = {}) {
    if (!orderId) return { success: false, error: 'No order identifier' };

    const rows = await dbAdapter.query(
        'SELECT original_payload FROM zoho_sync_log WHERE shopify_order_id = ? ORDER BY created_at DESC LIMIT 1',
        [orderId]
    );
    if (rows.length === 0) {
        console.warn(`⚠️ Zoho RTO: no sync log entry for order #${orderId} — skipping`);
        return { success: false, error: 'Order not found in sync log' };
    }

    const shopifyOrder = typeof rows[0].original_payload === 'string'
        ? JSON.parse(rows[0].original_payload)
        : rows[0].original_payload;

    return handleRTO(shopifyOrder, carrierInfo);
}

/**
 * Retry a failed return/RTO.
 */
async function retryReturn(returnId) {
    // 'credit_unapplied' rows belong here too: the document exists but the
    // invoice refused it, and if the invoice has since grown a balance (payment
    // reversed, chargeback, manual credit) this retry is what finally lands it.
    // A 'pending' row older than an hour is one whose handler died mid-flight
    // (the catch below never ran) — it has no document and no second chance
    // unless somebody drives it, which is how the 29 Sep rows are still sitting
    // there. A young pending row is simply in flight and must not be retried.
    const rows = await dbAdapter.query(
        `SELECT * FROM zoho_returns
         WHERE id = ?
           AND (status IN ('failed', 'credit_unapplied')
                OR (status = 'pending' AND created_at < NOW() - INTERVAL '1 hour'))`,
        [returnId]
    );
    if (rows.length === 0) return { success: false, error: 'Return not found or not in a retryable state' };

    const row = rows[0];
    const originalItems = typeof row.original_items === 'string' ? JSON.parse(row.original_items) : row.original_items;
    const correctedItems = typeof row.corrected_items === 'string' ? JSON.parse(row.corrected_items) : row.corrected_items;

    // Mark as retrying for the duration: the retried call logs its OWN new row,
    // so leaving this one in 'pending' made its duplicate guard skip the retry.
    await dbAdapter.run(
        `UPDATE zoho_returns SET status = ?, error_message = NULL, updated_at = NOW() WHERE id = ?`,
        ['retrying', returnId]
    );

    let result;
    if (row.return_type === 'rto') {
        result = await handleRTO({ order_number: row.shopify_order_id, line_items: originalItems }, { awb: row.shopify_return_id });
    } else if (row.return_type === 'exchange') {
        result = await handleExchange({ order_number: row.shopify_order_id }, originalItems, correctedItems);
    } else if (row.return_type === 'return_portal') {
        // Must not fall through to handleShopifyRefund: that names the note
        // RET-<order> and dedupes on a refund id the portal never had, so a
        // retried portal return documented itself under a second reference.
        result = await handleReturnsServerReturn(row.shopify_order_id, originalItems);
    } else {
        result = await handleShopifyRefund({ order_number: row.shopify_order_id }, { id: row.shopify_return_id, line_items: originalItems });
    }

    // Resolve this row's state from the outcome: a successful retry is no longer
    // a failure (the fresh row carries the document ids). A retry that raised
    // the note but still could not apply it is NOT a success either — that is
    // the very state this row was in, and writing 'synced' would hide it again.
    const stillUnapplied = result?.status === 'credit_unapplied';
    await dbAdapter.run(
        `UPDATE zoho_returns SET status = ?, error_message = ?, updated_at = NOW() WHERE id = ?`,
        [
            result?.success ? (stillUnapplied ? 'credit_unapplied' : 'synced') : 'failed',
            result?.success
                ? (stillUnapplied
                    ? (result?.statusDetail || 'credit note still cannot be applied — invoice is settled')
                    : (result?.statusDetail || null))
                : (result?.error || 'retry failed'),
            returnId
        ]
    );
    return result;
}

// ============================================================
// UNAPPLIED CREDIT NOTE SWEEP
// ============================================================

const CREDIT_SWEEP_LIMIT = parseInt(process.env.ZOHO_CREDIT_SWEEP_LIMIT || '40', 10);
const CREDIT_SWEEP_DAILY_BUDGET = parseInt(process.env.ZOHO_CREDIT_SWEEP_DAILY_BUDGET || '150', 10);
const CREDIT_SWEEP_WINDOW_DAYS = parseInt(process.env.ZOHO_CREDIT_SWEEP_WINDOW_DAYS || '120', 10);
const CREDIT_SWEEP_ENABLED = process.env.ZOHO_CREDIT_SWEEP_ENABLED !== 'false';

// Per-process, because no column records "the sweeper re-applied this". The
// candidate set is already bounded by status; the budget exists only so a
// restart loop cannot keep writing to Zoho all day.
let sweepBudgetDay = null;
let sweepBudgetUsed = 0;
function sweepBudgetRemaining() {
    const today = new Date().toISOString().split('T')[0];
    if (sweepBudgetDay !== today) { sweepBudgetDay = today; sweepBudgetUsed = 0; }
    return Math.max(0, CREDIT_SWEEP_DAILY_BUDGET - sweepBudgetUsed);
}

// A throttled read must never be mistaken for "this note does not exist": the
// sweep would then mark the whole backlog as lost and an operator would go
// hunting documents that are sitting in Books just fine.
function isZohoRateLimit(err) {
    return /rate limit|429|exponential backoff|exceeded/i.test((err && err.message) || '');
}

// The queue rotates on last_swept_at when the column is there, and on
// updated_at when it is not. The rotation exists because the sweep cannot fix
// most of what it is pointed at: a note on a settled invoice stays exactly as
// it was, and if nothing stamps the row, those rows keep the oldest timestamp in
// the table and every tick re-reads the same unfixable pile while a fresh
// return waits a full pass for its first look.
let sweepRotates = true;

const sweepCandidateSql = (queueColumn, want) => `
    SELECT id, shopify_order_id, shopify_return_id, return_type, zoho_credit_note_id, status, error_message
    FROM zoho_returns
    WHERE status = 'credit_unapplied'
      AND zoho_credit_note_id IS NOT NULL
      AND ${queueColumn} <= NOW() - INTERVAL '5 minutes'
      AND updated_at >= NOW() - ${CREDIT_SWEEP_WINDOW_DAYS} * INTERVAL '1 day'
    ORDER BY ${queueColumn} ASC LIMIT ${want}`;

/**
 * Retry the credit-note applications the invoice refused.
 *
 * A return on a PAID order books a perfectly good credit note that can never be
 * applied — there is no outstanding balance to apply it against — so the note
 * sits `open`, `credits_applied` stays ₹0 and the invoice reads as though the
 * return never happened. That is the whole of "returns aren't registering in
 * Zoho", and the ledger made it invisible by writing `synced` for it.
 *
 * This sweep does NOT refund anybody. It only ever does the thing the original
 * flow tried to do (link an existing note to its invoice), and it re-checks the
 * live invoice first, because an invoice only becomes applicable after the
 * money comes off it: a reversed payment, a chargeback, a corrected bill or a
 * manual unapply. Those are real, they happen days after the return, and nobody
 * ever looked again. Everything still settled goes out as `refundOwed` - a
 * label, not a to-do. Business policy is that this system never pays a refund:
 * a cancellation is refunded where it was taken, and a return is settled with a
 * compensation coupon. The open note stays as the Books record of the return;
 * whether to void it is a finance call, never an automated one.
 *
 * Dry run by default, mirroring the COD sweep: all the reads, none of the writes.
 */
async function sweepUnappliedCreditNotes({ limit = CREDIT_SWEEP_LIMIT, dryRun = true, orderIds = null } = {}) {
    if (!CREDIT_SWEEP_ENABLED) return { skipped: 'disabled' };
    if (process.env.ZOHO_AUTO_SYNC === 'false') return { skipped: 'auto-sync disabled' };

    const budget = sweepBudgetRemaining();
    if (!dryRun && budget <= 0) {
        console.log(`⏸️ Zoho credit-note sweep: daily budget spent (${sweepBudgetUsed}/${CREDIT_SWEEP_DAILY_BUDGET} writes today) — next tick tomorrow`);
        return { skipped: 'daily_budget', writes_today: sweepBudgetUsed };
    }
    const want = Math.max(1, Math.min(limit, dryRun ? limit : budget));

    let candidates;
    if (Array.isArray(orderIds) && orderIds.length) {
        // Operator-driven: feed it the rows a register scan flagged, including
        // historical ones still claiming `synced`.
        const cleaned = orderIds.map(o => String(o).replace(/^#/, '')).filter(Boolean);
        const placeholders = cleaned.map(() => '?').join(',');
        candidates = await dbAdapter.query(
            `SELECT id, shopify_order_id, shopify_return_id, return_type, zoho_credit_note_id, status, error_message
             FROM zoho_returns
             WHERE zoho_credit_note_id IS NOT NULL
               AND REGEXP_REPLACE(shopify_order_id, '^#', '') IN (${placeholders})
             ORDER BY updated_at ASC`,
            cleaned
        );
    } else {
        try {
            candidates = await dbAdapter.query(sweepCandidateSql(
                sweepRotates ? 'COALESCE(last_swept_at, updated_at)' : 'updated_at', want));
        } catch (e) {
            // An install whose ALTER never ran must keep sweeping, not throw
            // every hour. Degrade to the pre-rotation ordering and say so once.
            if (!sweepRotates || !/last_swept_at/.test(e.message)) throw e;
            sweepRotates = false;
            console.warn(`⚠️ Zoho credit-note sweep: no last_swept_at column (${e.message}) — rotating on updated_at`);
            candidates = await dbAdapter.query(sweepCandidateSql('updated_at', want));
        }
    }

    const stats = {
        checked: 0, applied: 0, alreadySettled: 0, refundOwed: 0, invoiceVoid: 0,
        noNote: 0, failed: 0, twinRows: 0, rateLimited: false, dryRun,
        wouldApply: [], errors: []
    };

    // Several ledger rows can name ONE credit note — every retry logs its own
    // row and keeps the document id, so order #64133 turns up twice on
    // CN/26-27/09826. Applying the same note twice is not a second credit:
    // Books refuses the repeat and the sweep reports a phantom error. So each
    // note is worked once and its verdict is carried across its twins.
    const queue = [];
    const byNote = new Map();
    for (const row of candidates) {
        const key = String(row.zoho_credit_note_id);
        const seen = byNote.get(key);
        if (seen) { seen.twins.push(row); stats.twinRows++; continue; }
        const entry = { row, twins: [] };
        byNote.set(key, entry);
        queue.push(entry);
    }

    // One place decides what the ledger may claim, so a row and its twin can
    // never disagree. Two unrelated things get written, and only the one that
    // actually moved is sent:
    //   · the verdict — status plus the sentence explaining it. Rewritten when
    //     either differs, because "same status, better reason" is news while
    //     re-sending the identical sentence every hour is churn.
    //   · the rotation stamp — every row that STAYS unapplied goes to the tail
    //     of the queue. Deliberately not the same as updated_at: that column
    //     doubles as the sweep's age window, and a note nobody can apply has to
    //     be able to grow old and drop out.
    async function mark(rows, status, message, noteId) {
        if (dryRun) return;
        for (const r of rows) {
            const changed = r.status !== status
                || String(r.error_message || '') !== String(message || '');
            const rotate = sweepRotates && status === 'credit_unapplied';
            if (!changed && !rotate) continue;

            const build = (withStamp) => {
                const sets = [], params = [];
                if (changed) {
                    sets.push('status = ?', 'error_message = ?');
                    params.push(status, message);
                    if (noteId) { sets.push('zoho_credit_note_id = ?'); params.push(String(noteId)); }
                    sets.push('updated_at = NOW()');
                }
                if (withStamp) sets.push('last_swept_at = NOW()');
                params.push(r.id);
                return { sql: `UPDATE zoho_returns SET ${sets.join(', ')} WHERE id = ?`, params };
            };

            try {
                const write = build(rotate);
                await dbAdapter.run(write.sql, write.params);
            } catch (e) {
                if (!rotate || !/last_swept_at/.test(e.message)) throw e;
                sweepRotates = false;
                console.warn(`⚠️ Zoho credit-note sweep: cannot stamp last_swept_at (${e.message}) — rotating on updated_at`);
                const write = build(false);
                await dbAdapter.run(write.sql, write.params);
            }
        }
    }

    for (const { row, twins } of queue) {
        const orderId = String(row.shopify_order_id).replace(/^#/, '');
        const rows = [row, ...twins];
        stats.checked++;
        try {
            let note = null;
            try {
                note = await zohoService.getCreditNote(row.zoho_credit_note_id);
            } catch (e) {
                if (isZohoRateLimit(e)) throw e;
                // The id may be stale (note deleted/recreated in Books). Retry
                // through the reference, which is the durable key — RET- rows
                // carry the Shopify refund id, the others are exact.
                const wanted = creditNoteReference(orderId, row.return_type, row.shopify_return_id || '');
                const found = await zohoService.searchCreditNotes({ reference_number: wanted });
                note = found[0] || null;
                if (!note) {
                    // Nothing under the exact name (a note renamed by hand, or a
                    // row logged before the naming rule settled). Widen to the
                    // order and take one of our own prefixes.
                    const loose = await zohoService.searchCreditNotes({ search_text: orderId });
                    const prefix = wanted.split('-')[0];
                    note = loose.find(cn => String(cn.reference_number || '').startsWith(`${prefix}-${orderId}`)) || null;
                }
            }
            if (!note) {
                stats.noNote++;
                stats.errors.push(`#${orderId}: ledger has note id ${row.zoho_credit_note_id} but Books has nothing under that reference`);
                continue;
            }

            const noteBalance = Math.round((parseFloat(note.balance_amount ?? note.balance) || 0) * 100) / 100;
            if (String(note.status) === 'closed' || noteBalance <= 0.01) {
                // Already consumed — someone applied it by hand, or the exchange
                // flow's payment move let a later retry land it. The claim was
                // just never written back here.
                stats.alreadySettled++;
                await mark(rows, 'synced', null, note.creditnote_id);
                continue;
            }

            const invoiceId = note.invoice_id;
            if (!invoiceId) {
                stats.failed++;
                stats.errors.push(`#${orderId}: credit note ${note.creditnote_number || note.creditnote_id} is not linked to any invoice`);
                continue;
            }
            const inv = await zohoService.getInvoice(invoiceId);
            if (!inv) {
                stats.failed++;
                stats.errors.push(`#${orderId}: invoice ${invoiceId} unreadable`);
                continue;
            }
            if (['void', 'deleted'].includes(String(inv.status))) {
                stats.invoiceVoid++;
                await mark(rows, 'synced', `invoice ${inv.invoice_number || invoiceId} is void — the cancellation already reversed this`, note.creditnote_id);
                continue;
            }

            const invBalance = Math.round((parseFloat(inv.balance) || 0) * 100) / 100;
            if (invBalance <= 0.01) {
                // Nothing to apply against and the note is still worth its full
                // amount: the customer paid, the money came back as credit and
                // no document moves it from here, and nothing is paid out: the
                // customer was already settled (coupon, or the cancellation's
                // refund). The note stays open as the Books record of the return.
                stats.refundOwed++;
                await mark(rows, 'credit_unapplied', `₹${noteBalance.toFixed(2)} unapplied on settled invoice ${inv.invoice_number || invoiceId} — no payout issued, invoice stays paid`, note.creditnote_id);
                continue;
            }

            const amount = Math.min(noteBalance, invBalance);
            if (dryRun) {
                stats.wouldApply.push({
                    order_id: orderId, id: row.id, note: note.creditnote_number || String(note.creditnote_id),
                    invoice: inv.invoice_number || String(invoiceId), amount, duplicate_rows: twins.length
                });
                continue;
            }

            await zohoService.applyCreditNote(note.creditnote_id, invoiceId, amount);
            stats.applied++;
            sweepBudgetUsed++;
            await mark(rows, 'synced', null, note.creditnote_id);
            console.log(`✅ Zoho credit sweep: applied ${note.creditnote_number || note.creditnote_id} (₹${amount.toFixed(2)}) to ${inv.invoice_number || invoiceId} for order #${orderId}${twins.length ? ` (${twins.length} duplicate row(s) synced too)` : ''}`);
        } catch (err) {
            stats.failed++;
            stats.errors.push(`#${orderId}: ${err.message}`);
            if (isZohoRateLimit(err)) {
                console.warn(`⏳ Zoho credit-note sweep: rate limited at order #${orderId} after ${stats.applied} application(s) — resuming next tick`);
                stats.rateLimited = true;
                break;
            }
        }
    }

    console.log(`🧾 Zoho credit-note sweep${dryRun ? ' [DRY RUN]' : ''}: ${stats.checked} notes checked (${stats.twinRows} duplicate rows), ${stats.applied} applied, ` +
        `${stats.alreadySettled} already settled, ${stats.refundOwed} left open, ${stats.invoiceVoid} on void invoices, ` +
        `${stats.noNote} missing in Books, ${stats.failed} errors`);
    if (stats.refundOwed) {
        console.warn(`   ${stats.refundOwed} note(s) are open credit on a paid invoice. Nothing is refunded from this system - a cancellation is refunded where it was taken and a return is settled with a coupon, so the note stays as the record and the invoice stays paid.`);
    }
    if (dryRun && stats.wouldApply.length) {
        console.log(`   would apply: ${stats.wouldApply.slice(0, 20).map(w => `#${w.order_id} ${w.note} ₹${w.amount.toFixed(2)} → ${w.invoice}`).join(', ')}` +
            (stats.wouldApply.length > 20 ? ` … (+${stats.wouldApply.length - 20} more)` : ''));
    }
    return stats;
}

// ============================================================
// CREDIT NOTE REFUNDS (money out — not credit applied)
// ============================================================

const CREDIT_REFUND_LIMIT = parseInt(process.env.ZOHO_CREDIT_REFUND_LIMIT || '20', 10);
const CREDIT_REFUND_DAILY_BUDGET = parseInt(process.env.ZOHO_CREDIT_REFUND_DAILY_BUDGET || '25', 10);
const CREDIT_REFUND_WINDOW_DAYS = parseInt(process.env.ZOHO_CREDIT_REFUND_WINDOW_DAYS || '180', 10);
// Deliberately off unless switched on by hand: applying a note corrects a
// document, refunding one moves cash. Two independent env vars have to be set
// before a single rupee leaves, and the payout account cannot be guessed. Read
// per call rather than captured at load, so a plan run and a paid run can never
// disagree about which switches were on.
function creditRefundEnabled() {
    return process.env.ZOHO_CREDIT_REFUND_ENABLED === 'true';
}

let refundBudgetDay = null;
let refundBudgetUsed = 0;
function refundBudgetRemaining() {
    const today = new Date().toISOString().split('T')[0];
    if (refundBudgetDay !== today) { refundBudgetDay = today; refundBudgetUsed = 0; }
    return Math.max(0, CREDIT_REFUND_DAILY_BUDGET - refundBudgetUsed);
}

/**
 * Close the credit notes that no invoice can absorb.
 *
 * The sweep hands back everything it cannot apply as `credit_unapplied` — that
 * is money the business owes the customer, sitting in Books as an open document
 * with a `synced`-looking ledger row. This plans that population, and only pays
 * it when an operator has said so twice: `ZOHO_CREDIT_REFUND_ENABLED=true` and a
 * real `ZOHO_REFUND_FROM_ACCOUNT_ID` (the account the cash leaves). Without the
 * account id the run refuses rather than inventing a bank entry, because our
 * token cannot even read the chart of accounts (`/accounts` answers 401 here).
 *
 * Reads live state per note before deciding: an invoice that has become payable
 * since (payment reversed, order corrected) belongs to the sweep, not here.
 * Dry run by default.
 */
async function settleCreditNotesByRefund({ limit = CREDIT_REFUND_LIMIT, dryRun = true, orderIds = null } = {}) {
    if (process.env.ZOHO_AUTO_SYNC === 'false') return { skipped: 'auto-sync disabled' };
    const fromAccountId = process.env.ZOHO_REFUND_FROM_ACCOUNT_ID || '';
    const refundMode = process.env.ZOHO_REFUND_MODE || 'bank';
    if (!dryRun && !creditRefundEnabled()) return { skipped: 'refunds_disabled', hint: 'policy: this system does not pay refunds - set ZOHO_CREDIT_REFUND_ENABLED=true only with a written finance decision' };
    if (!dryRun && !fromAccountId) return { skipped: 'no_payout_account', hint: 'set ZOHO_REFUND_FROM_ACCOUNT_ID to a Books bank/cash account' };

    const budget = refundBudgetRemaining();
    if (!dryRun && budget <= 0) {
        console.log(`⏸️ Zoho credit-note refunds: daily budget spent (${refundBudgetUsed}/${CREDIT_REFUND_DAILY_BUDGET} refunds today)`);
        return { skipped: 'daily_budget', refunds_today: refundBudgetUsed };
    }
    const want = Math.max(1, Math.min(limit, dryRun ? limit : budget));

    let candidates;
    if (Array.isArray(orderIds) && orderIds.length) {
        const cleaned = orderIds.map(o => String(o).replace(/^#/, '')).filter(Boolean);
        const placeholders = cleaned.map(() => '?').join(',');
        candidates = await dbAdapter.query(
            `SELECT id, shopify_order_id, shopify_return_id, return_type, zoho_credit_note_id, status, error_message
             FROM zoho_returns
             WHERE zoho_credit_note_id IS NOT NULL
               AND REGEXP_REPLACE(shopify_order_id, '^#', '') IN (${placeholders})
             ORDER BY updated_at ASC`,
            cleaned
        );
    } else {
        candidates = await dbAdapter.query(
            `SELECT id, shopify_order_id, shopify_return_id, return_type, zoho_credit_note_id, status, error_message
             FROM zoho_returns
             WHERE status = 'credit_unapplied'
               AND zoho_credit_note_id IS NOT NULL
               AND updated_at >= NOW() - ${CREDIT_REFUND_WINDOW_DAYS} * INTERVAL '1 day'
             ORDER BY updated_at ASC LIMIT ${want}`
        );
    }

    const stats = {
        checked: 0, refunded: 0, alreadyClosed: 0, invoiceStillDue: 0, noNote: 0,
        twinRows: 0, failed: 0, rateLimited: false, dryRun,
        payout_account: fromAccountId || null, refund_mode: refundMode,
        wouldRefund: [], errors: []
    };

    const queue = [];
    const byNote = new Map();
    for (const row of candidates) {
        const key = String(row.zoho_credit_note_id);
        const seen = byNote.get(key);
        if (seen) { seen.twins.push(row); stats.twinRows++; continue; }
        const entry = { row, twins: [] };
        byNote.set(key, entry);
        queue.push(entry);
    }

    async function markRefund(rows, status, message, noteId) {
        if (dryRun) return;
        for (const r of rows) {
            // Handing a note back to the sweep keeps the same status, so a
            // status-only check would either never report the change or report
            // it every hour. The verdict text is what changed, so that's what
            // has to differ before a row is rewritten.
            if (r.status === status && String(r.error_message || '') === String(message || '')) continue;
            await dbAdapter.run(
                `UPDATE zoho_returns SET status = ?, error_message = ?, zoho_credit_note_id = ?, updated_at = NOW() WHERE id = ?`,
                [status, message, String(noteId), r.id]
            );
        }
    }

    for (const { row, twins } of queue) {
        const orderId = String(row.shopify_order_id).replace(/^#/, '');
        const rows = [row, ...twins];
        stats.checked++;
        try {
            const note = await zohoService.getCreditNote(row.zoho_credit_note_id);
            if (!note) {
                stats.noNote++;
                stats.errors.push(`#${orderId}: note ${row.zoho_credit_note_id} not readable`);
                continue;
            }
            const noteBalance = Math.round((parseFloat(note.balance_amount ?? note.balance) || 0) * 100) / 100;
            if (String(note.status) === 'closed' || noteBalance <= 0.01) {
                stats.alreadyClosed++;
                await markRefund(rows, 'synced', null, note.creditnote_id);
                continue;
            }
            // Partly spent credit is not a refund: only the remainder is owed,
            // and paying the face value would over-refund the customer.
            const alreadyRefunded = parseFloat(note.total_refunded_amount) || 0;
            const inv = note.invoice_id ? await zohoService.getInvoice(note.invoice_id) : null;
            const invBalance = inv ? Math.round((parseFloat(inv.balance) || 0) * 100) / 100 : NaN;
            if (inv && invBalance > 0.01) {
                // The invoice can take the credit after all — that is the
                // sweeper's job and cheaper for everybody.
                stats.invoiceStillDue++;
                await markRefund(rows, 'credit_unapplied', `₹${noteBalance.toFixed(2)} now applicable to ${inv.invoice_number || note.invoice_id} (balance ₹${invBalance.toFixed(2)}) — handed to the sweep`, note.creditnote_id);
                continue;
            }

            const amount = Math.min(noteBalance, Math.round(((parseFloat(note.total) || 0) - alreadyRefunded) * 100) / 100);
            const entry = {
                order_id: orderId, id: row.id, return_type: row.return_type,
                note: note.creditnote_number || String(note.creditnote_id),
                invoice: inv ? (inv.invoice_number || note.invoice_id) : null,
                amount, cash_collected_on_invoice: inv ? Math.max(0, Math.round(((parseFloat(inv.amount ?? inv.total) || 0) - invBalance - (parseFloat(inv.credits_applied) || 0)) * 100) / 100) : null,
                duplicate_rows: twins.length
            };
            if (dryRun) {
                stats.wouldRefund.push(entry);
                continue;
            }

            await zohoService.refundCreditNote(note.creditnote_id, {
                amount,
                from_account_id: fromAccountId,
                refund_mode: refundMode,
                reference_number: note.reference_number || `REF-${orderId}`,
                description: `Return settlement for order #${orderId} — credit note could not be applied to a settled invoice`
            });
            stats.refunded++;
            refundBudgetUsed++;
            await markRefund(rows, 'refunded', `₹${amount.toFixed(2)} refunded from account ${fromAccountId}`, note.creditnote_id);
            console.log(`✅ Zoho credit refund: ₹${amount.toFixed(2)} paid out on ${entry.note} for order #${orderId}`);
        } catch (err) {
            stats.failed++;
            stats.errors.push(`#${orderId}: ${err.message}`);
            if (isZohoRateLimit(err)) {
                console.warn(`⏳ Zoho credit refunds: rate limited at order #${orderId} after ${stats.refunded} refund(s) — stopping for this run`);
                stats.rateLimited = true;
                break;
            }
        }
    }

    console.log(`💸 Zoho credit-note refunds${dryRun ? ' [DRY RUN]' : ''}: ${stats.checked} notes checked (${stats.twinRows} duplicate rows), ${stats.refunded} refunded, ` +
        `${stats.alreadyClosed} already closed, ${stats.invoiceStillDue} handed back to the sweep, ${stats.noNote} unreadable, ${stats.failed} errors`);
    if (dryRun && stats.wouldRefund.length) {
        const total = stats.wouldRefund.reduce((s, w) => s + w.amount, 0);
        console.log(`   would refund: ${stats.wouldRefund.slice(0, 20).map(w => `#${w.order_id} ${w.note} ₹${w.amount.toFixed(2)}`).join(', ')}` +
            (stats.wouldRefund.length > 20 ? ` … (+${stats.wouldRefund.length - 20} more)` : '') + ` — total ₹${total.toFixed(2)}`);
    }
    return stats;
}

/**
 * Get return stats for the dashboard.
 */
async function getReturnStats() {
    const today = new Date().toISOString().split('T')[0];

    const [returnsToday, rtosToday, exchangesToday, creditNotesCreated, failedReturns, unappliedCredits] = await Promise.all([
        dbAdapter.query(`SELECT COUNT(*) as count FROM zoho_returns WHERE return_type = ? AND created_at >= ?`, ['return', today]),
        dbAdapter.query(`SELECT COUNT(*) as count FROM zoho_returns WHERE return_type = ? AND created_at >= ?`, ['rto', today]),
        dbAdapter.query(`SELECT COUNT(*) as count FROM zoho_returns WHERE return_type = ? AND created_at >= ?`, ['exchange', today]),
        dbAdapter.query(`SELECT COUNT(*) as count FROM zoho_returns WHERE status = ? AND zoho_credit_note_id IS NOT NULL`, ['synced']),
        dbAdapter.query(`SELECT COUNT(*) as count FROM zoho_returns WHERE status = ?`, ['failed']),
        dbAdapter.query(`SELECT COUNT(*) as count FROM zoho_returns WHERE status = ?`, ['credit_unapplied'])
    ]);

    return {
        today: {
            returns: returnsToday[0]?.count || 0,
            rtos: rtosToday[0]?.count || 0,
            exchanges: exchangesToday[0]?.count || 0
        },
        creditNotesCreated: creditNotesCreated[0]?.count || 0,
        failedReturns: failedReturns[0]?.count || 0,
        // Notes that exist but the invoice refused: the return IS booked, the
        // customer has not been settled. What "the return never registered in
        // Zoho" turns out to mean in almost every case.
        unappliedCreditNotes: unappliedCredits[0]?.count || 0
    };
}

/**
 * Get returns log with pagination.
 */
async function getReturnLog({ page = 1, limit = 50, status, returnType, search } = {}) {
    let where = [];
    let params = [];
    let paramIdx = 1;

    if (status) {
        where.push(`status = $${paramIdx++}`);
        params.push(status);
    }
    if (returnType) {
        where.push(`return_type = $${paramIdx++}`);
        params.push(returnType);
    }
    if (search) {
        where.push(`(shopify_order_id ILIKE $${paramIdx} OR zoho_credit_note_id ILIKE $${paramIdx})`);
        params.push(`%${search.trim()}%`);
        paramIdx++;
    }

    const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const offset = (page - 1) * limit;

    const [rows, countResult] = await Promise.all([
        dbAdapter.query(
            `SELECT * FROM zoho_returns ${whereClause} ORDER BY created_at DESC LIMIT $${paramIdx++} OFFSET $${paramIdx++}`,
            [...params, limit, offset]
        ),
        dbAdapter.query(`SELECT COUNT(*) as total FROM zoho_returns ${whereClause}`, params)
    ]);

    const total = parseInt(countResult[0]?.total || 0, 10);
    return {
        data: rows,
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit)
    };
}

module.exports = {
    handleShopifyRefund,
    handleRTO,
    handleRTOByOrderId,
    handleExchange,
    planExchangeInvoice,
    applyExchangePlan,
    backfillExchangeInvoice,
    handleReturnsServerReturn,
    prepareAndCreateCreditNote,
    creditNoteReference,
    // exported for the date-rule test (tmp/test-zoho-cancel-and-cn-date.js):
    // same-day returns used to fail with 400 "credit note date should be later
    // than the invoice date", and the rule is a boundary condition.
    creditNoteDateFor,
    retryReturn,
    sweepUnappliedCreditNotes,
    settleCreditNotesByRefund,
    // exported for the settled-invoice test (tmp/test-credit-note-settlement.js):
    // a paid invoice must not receive a doomed apply call, and must not be
    // reported as synced either.
    invoiceIsSettled,
    creditNoteLedgerOutcome,
    ensureCreditNoteApplied,
    // exported for the dedupe-hit test: a note that merely EXISTS in Books is
    // not a note that credited anything.
    settlementVerdictForExistingNote,
    getReturnStats,
    getReturnLog,
    // exported for the name-comparator test (tmp/test-tightname.js) — the fold
    // of "( SIZE )" into " - SIZE" is the one matching rule with no safe
    // fallback, so it needs a regression test rather than eyeballing.
    tightName
};
