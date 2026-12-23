const zohoService = require('./zohoService');
const { buildZohoInvoicePayload, buildCodPaymentPayload, zohoLineTotal, planRepriceCorrection } = require('./zohoTransform');
const { resolveClearingAccount, resolveCouponSettlementAccount, announceMappingOnce, orderGatewayText } = require('./zohoClearingService');
const { createItemResolver } = require('./zohoItemResolver');
const { dbAdapter } = require('../database/db');
const { caches } = require('../utils/cache');

// ============================================================
// ZOHO SYNC ORCHESTRATOR
// Pipeline: Shopify webhook → transform → push to Zoho → log
// ============================================================

const MAX_RETRIES = 3;
const SELLER_STATE = () => process.env.ZOHO_SELLER_STATE || 'Haryana';

// One resolver per process: a catalog lookup miss costs up to three Zoho
// searches, and every order repeats the same few hundred style/size names.
let sharedResolver = null;
function getItemResolver() {
    if (!sharedResolver) sharedResolver = createItemResolver();
    return sharedResolver;
}

// In-process guard: prevents duplicate invoices when Shopify redelivers a
// webhook while the first processing is still running
const inFlightSyncs = new Set();

/**
 * Main entry point — called from the Shopify webhook handler
 * when an order is created or updated.
 *
 * `repairMissingInvoice` is only for callers that have already verified the
 * invoice is absent in Zoho. It bypasses the local synced-row shortcut, not the
 * cancellation guards or the Zoho-side dedupe check below.
 */
async function syncOrderToZoho(shopifyOrder, { repairMissingInvoice = false } = {}) {
    const orderId = shopifyOrder.order_number?.toString() || shopifyOrder.id?.toString();

    if (!orderId) {
        console.warn('⚠️ Zoho sync: order has no order_number or id, skipping');
        return { success: false, error: 'No order identifier' };
    }

    // Shopify sets cancelled_at when an order is cancelled — never create a
    // Zoho invoice for a cancelled order (the cancel webhook may have fired
    // before we got here, or the sync_log guard row may not have been seen).
    if (shopifyOrder.cancelled_at) {
        console.log(`🚫 Zoho sync: order #${orderId} is cancelled (cancelled_at=${shopifyOrder.cancelled_at}) — skipping invoice creation`);
        return { success: true, skipped: 'order_cancelled_on_shopify' };
    }

    // Check if auto-sync is enabled
    if (process.env.ZOHO_AUTO_SYNC === 'false') {
        console.log(`⏸️ Zoho auto-sync disabled, logging order #${orderId} as pending`);
        await logSync(orderId, shopifyOrder, null, 'pending', 'Auto-sync disabled');
        return { success: false, error: 'Auto-sync disabled' };
    }

    // Check if already synced (idempotency)
    const existing = await dbAdapter.query(
        'SELECT id, status FROM zoho_sync_log WHERE shopify_order_id = ? AND status = ?',
        [orderId, 'synced']
    );
    if (existing.length > 0 && !repairMissingInvoice) {
        console.log(`✅ Zoho sync: order #${orderId} already synced (id=${existing[0].id})`);
        return { success: true, alreadySynced: true, logId: existing[0].id };
    }

    // Race-condition guard: if the cancel webhook fired before we got here,
    // the sync_log will already be 'cancelled' — creating an invoice now
    // would leave a live Zoho invoice for a Shopify-cancelled order.
    const cancelled = await dbAdapter.query(
        'SELECT id, status FROM zoho_sync_log WHERE shopify_order_id = ? AND status = ?',
        [orderId, 'cancelled']
    );
    if (cancelled.length > 0) {
        console.log(`🚫 Zoho sync: order #${orderId} was cancelled before sync — skipping invoice creation`);
        return { success: true, skipped: 'order_cancelled', logId: cancelled[0].id };
    }

    // Concurrency guard: another webhook delivery for this order is in progress
    if (inFlightSyncs.has(orderId)) {
        console.log(`⏳ Zoho sync: order #${orderId} is already being processed, skipping duplicate`);
        return { success: true, skipped: 'in_progress' };
    }

    // Zoho-side dedupe: if an invoice with this reference already exists in
    // Zoho (log lost, manual sync ran twice, retry after partial failure),
    // never create a second one
    try {
        const existingInvoices = await zohoService.searchInvoice({ reference_number: orderId });
        if (existingInvoices.length > 0) {
            console.log(`✅ Zoho sync: invoice for order #${orderId} already exists in Zoho (${existingInvoices[0].invoice_id})`);
            await logSync(orderId, shopifyOrder, existingInvoices[0].invoice_id, 'synced');
            return { success: true, alreadySynced: true, zohoInvoiceId: existingInvoices[0].invoice_id };
        }
    } catch (dedupeErr) {
        console.warn(`⚠️ Zoho dedupe check failed for #${orderId}: ${dedupeErr.message}`);
    }

    inFlightSyncs.add(orderId);

    // Log as pending
    const logResult = await logSync(orderId, shopifyOrder, null, 'pending');
    const logId = logResult.lastInsertRowid;

    try {
        // Step 1: Build the transformed invoice payload
        const { invoice, customer, transformations } = await buildZohoInvoicePayload(
            shopifyOrder,
            SELLER_STATE()
        );

        // Detect 100%-discount orders (return coupon covers full price). A
        // fully discounted line bills ₹0, so the document Books would create
        // has no value to record and the call fails. The invoice is written at
        // full price instead and the coupon amount recorded as a payment, which
        // moves stock and leaves the dispatch in the ledger.
        // The payment is taken from the invoice's own total, so the coupon
        // figure must never be re-applied as a discount afterwards.
        const _r2 = (n) => Math.round((parseFloat(n) || 0) * 100) / 100;
        const _itemsGross = _r2((shopifyOrder.line_items || [])
            .reduce((s, li) => s + (parseFloat(li.price || 0) * (parseInt(li.quantity || 1))), 0));
        const _totalDiscounts = _r2(parseFloat(shopifyOrder.total_discounts || 0));
        const isFullCoupon = _itemsGross > 0 && _totalDiscounts >= _itemsGross - 0.01;

        if (isFullCoupon) {
            const couponCode = (shopifyOrder.discount_codes || [])[0]?.code || '';
            console.log(`🎟️ Zoho sync #${orderId}: 100% coupon order — building invoice at full price (₹${_itemsGross}), coupon: ${couponCode}`);
            invoice.line_items.forEach(li => { li.discount = 0; });
            invoice.line_items = invoice.line_items.filter(
                li => li.name !== 'Rounding Adjustment' && li.name !== 'Adjustment');
            if (couponCode) invoice.notes = `Shopify Order #${orderId} — Coupon: ${couponCode}`;
        }

        // Step 2: Resolve or create the customer in Zoho. The shipping
        // address (incl. state) is passed so the contact gets a billing
        // address state + gst_treatment 'consumer' — Books derives the
        // invoice place of supply (IGST vs CGST+SGST) from the contact.
        let zohoCustomer;
        try {
            zohoCustomer = await zohoService.getOrCreateCustomer(
                customer.name,
                customer.email,
                customer.phone,
                invoice.shipping_address
            );
        } catch (custErr) {
            console.warn(`⚠️ Zoho customer create failed for #${orderId}: ${custErr.message}`);
            // Continue with a placeholder — invoice can still be created
            zohoCustomer = null;
        }

        // Step 2.5: Link every line to a real Zoho catalog item. That linkage is
        // the ONLY thing that makes Books deduct stock, and an unlinked line
        // still invoices perfectly — so a miss has to be logged loudly here.
        // The name is authoritative: li.item_id is the SHOPIFY sku, and this
        // store's SKUs are hand-typed ("0", "6", "7") values that also exist as
        // the sku of unrelated Zoho items, which used to bill one colourway's
        // sales against another's stock.
        const resolver = getItemResolver();
        for (const li of invoice.line_items) {
            const { item, via, conflict } = await resolver.resolveLine({ name: li.name, sku: li.item_id });
            li.resolved_item_id = item?.item_id || null;
            if (li.resolved_item_id || via === 'charge-line') continue;
            if (via === 'sku-conflict') {
                console.warn(`⚠️ Zoho sync #${orderId}: "${li.name}" NOT linked — shopify sku "${li.item_id}" belongs to catalog item "${conflict?.name}" (different style/colourway), so stock will not move`);
            } else {
                console.warn(`⚠️ Zoho sync #${orderId}: no Zoho catalog item for "${li.name}" — invoice will bill it without deducting stock`);
            }
        }

        // Step 3: Build the final Zoho invoice payload
        const invoicePayload = {
            customer_id: zohoCustomer?.contact_id,
            date: invoice.date,
            payment_terms: 0,
            line_items: invoice.line_items.map(li => {
                const line = {
                    name: li.name,
                    description: li.description,
                    quantity: li.quantity,
                    rate: li.rate,
                    // Order-level Shopify discounts prorated onto each line
                    // (mirrored proportionally on credit notes)
                    discount: li.discount || 0
                };
                if (li.resolved_item_id) line.item_id = li.resolved_item_id;
                // GST split computed by correctTax() — must reach Zoho or
                // the invoice is created with zero tax
                if ((li.cgst_rate || 0) > 0 || (li.sgst_rate || 0) > 0) {
                    line.cgst_rate = li.cgst_rate;
                    line.sgst_rate = li.sgst_rate;
                    line.tax_percentage = (li.cgst_rate || 0) + (li.sgst_rate || 0);
                } else if ((li.igst_rate || 0) > 0) {
                    line.igst_rate = li.igst_rate;
                    line.tax_percentage = li.igst_rate;
                }
                return line;
            }),
            notes: invoice.notes,
            reference_number: invoice.reference_number,
            is_inclusive_tax: true
        };

        // Log the line item names being sent to Zoho for debugging
        console.log(`📝 Zoho sync #${orderId}: Line items being sent:`);
        invoicePayload.line_items.forEach((li, idx) => {
            console.log(`  ${idx + 1}. Name: "${li.name}" | Item ID: ${li.item_id || 'UNRESOLVED'} | Qty: ${li.quantity} | Rate: ₹${li.rate}`);
        });

        // Ship-to address with state — together with the contact's billing
        // state this is what Zoho Books uses for the place of supply.
        // Zoho rejects empty-string fields (misleading "address < 100 chars"
        // error) and caps each field at 100 chars — drop empties, truncate.
        if (invoice.shipping_address) {
            const clean = {};
            for (const [k, v] of Object.entries(invoice.shipping_address)) {
                if (v !== null && v !== undefined && String(v).trim() !== '') clean[k] = String(v).slice(0, 100);
            }
            if (Object.keys(clean).length > 0) invoicePayload.shipping_address = clean;
        }
        // B2C: gst_treatment consumer lets Books honour the inter-state IGST
        // we computed (the native integration does the same)
        invoicePayload.gst_treatment = 'consumer';
        // Place of supply = customer's GST state code. This (not the address
        // fields) decides IGST vs CGST+SGST in Books.
        if (invoice.place_of_supply) invoicePayload.place_of_supply = invoice.place_of_supply;

        // Step 4: Create invoice in Zoho Books
        // Re-check cancel status right before the API call — the cancel
        // webhook may have arrived while we were resolving items/customer.
        const cancelCheck = await dbAdapter.query(
            'SELECT id FROM zoho_sync_log WHERE shopify_order_id = ? AND status = ?',
            [orderId, 'cancelled']
        );
        if (cancelCheck.length > 0) {
            console.log(`🚫 Zoho sync: order #${orderId} cancelled during processing — aborting invoice creation`);
            inFlightSyncs.delete(orderId);
            return { success: true, skipped: 'order_cancelled_mid_flow' };
        }

        let zohoInvoice;
        try {
            zohoInvoice = await zohoService.createInvoice(invoicePayload);
        } catch (invoiceErr) {
            // Purchase-only items cannot appear on invoices — retry once with
            // those lines unlinked (name suffixed so Zoho doesn't auto-match)
            if (/purchase information/i.test(invoiceErr.message)) {
                console.warn(`⚠️ Zoho sync #${orderId}: purchase-only item matched, retrying with unlinked lines`);
                invoicePayload.line_items = invoicePayload.line_items.map(l => l.item_id
                    ? { ...l, item_id: undefined, name: `${l.name} *` }
                    : l);
                try {
                    zohoInvoice = await zohoService.createInvoice(invoicePayload);
                } catch (retryErr) {
                    throw new Error(`Invoice creation failed: ${retryErr.message}`);
                }
            } else {
                throw new Error(`Invoice creation failed: ${invoiceErr.message}`);
            }
        }

        // Step 4.1: Tax verification — same-state orders must show
        // CGST+SGST only. If Books applied IGST anyway (contact POS
        // drift), flag it so the backfill/correction run can fix it.
        if (transformations.tax_decision?.taxType === 'cgst_sgst') {
            const lines = Array.isArray(zohoInvoice?.line_items) ? zohoInvoice.line_items : [];
            const igstApplied = lines.some(l => (l.taxes || []).some(t => /igst/i.test(t.tax_name || '')));
            if (igstApplied) {
                transformations.tax_decision.zoho_misapplied_igst = true;
                console.warn(`⚠️ Zoho sync #${orderId}: same-state order but Zoho applied IGST — flagged for GST correction`);
            }
        }

        // Step 4.2: Price parity against the SERVER-REPORTED total.
        // Books' own arithmetic on a tax-inclusive discounted line has measured
        // two different ways in this workspace (see zohoLineTotal in
        // zohoTransform.js), so nothing here assumes one: the document is
        // written with Shopify's own figures, re-read, and any real gap is
        // closed on its lines. This used to append a line at `rate = |delta|`
        // with `discount = |delta|` whenever Books billed MORE than the
        // customer paid — a pair that nets to zero, so it added a row to the
        // PDF and left the over-billing untouched (every discounted order
        // synced Dec 06-07 carries one).
        // Skipped for full-coupon orders: the Zoho invoice is intentionally at
        // list price (not the Shopify ₹0 net), so the delta check would undo
        // the correction by re-applying the discount.
        if (!isFullCoupon) try {
            const freshInvoice = await zohoService.getInvoice(zohoInvoice.invoice_id);
            if (freshInvoice) {
                const r2 = (n) => Math.round((parseFloat(n) || 0) * 100) / 100;
                // Shopify canonical net: items gross - discounts + shipping
                const itemsGross = r2((shopifyOrder.line_items || [])
                    .reduce((s, li) => s + (parseFloat(li.price) || 0) * (parseInt(li.quantity) || 1), 0));
                const totalDiscounts = r2(parseFloat(shopifyOrder.total_discounts || 0));
                const shipping = r2((shopifyOrder.shipping_lines || [])
                    .reduce((s, sl) => s + (parseFloat(sl.price) || 0), 0));
                const shopifyNet = r2(itemsGross - totalDiscounts + shipping);

                // Books' reported grand total is the only trustworthy figure:
                // re-deriving Σ(rate*qty − discount) locally is the assumption
                // being tested, so it can never catch its own error.
                const zohoNet = (freshInvoice.total !== undefined && freshInvoice.total !== null)
                    ? r2(freshInvoice.total)
                    : r2((freshInvoice.line_items || []).reduce((s, l) =>
                        s + zohoLineTotal(l.rate, l.quantity, l.discount), 0));

                const delta = r2(shopifyNet - zohoNet);

                if (Math.abs(delta) < 0.05) {
                    transformations.price_validation = { delta, shopify_net: shopifyNet, zoho_net: zohoNet, flagged: false };
                } else {
                    const plan = planRepriceCorrection(freshInvoice.line_items || [], delta);
                    const addsRow = plan && plan.line_items
                        .some(l => /^adjustment$/i.test(String(l.name || '').trim()));

                    if (!plan) {
                        console.warn(`⚠️ Zoho sync #${orderId}: ₹${Math.abs(delta).toFixed(2)} off the Shopify net and no legal line change closes it — flagged for review`);
                        transformations.price_validation = {
                            delta, shopify_net: shopifyNet, zoho_net: zohoNet,
                            flagged: true, needs_review: 'no_legal_reprice'
                        };
                    } else if (Math.abs(delta) < 1 && addsRow) {
                        // Paisa Books rounded away, and the only way to write it
                        // is a row a customer reads as an accounting error. Step
                        // 4.6 pays the reported total anyway, so this still
                        // settles to zero — flag it, do not print it.
                        console.log(`ℹ️ Zoho sync #${orderId}: ₹${Math.abs(delta).toFixed(2)} rounding dust — left as-is, invoice still settles to zero`);
                        transformations.price_validation = { delta, rounding_dust: true };
                    } else {
                        try {
                            await zohoService.updateInvoice(zohoInvoice.invoice_id, { line_items: plan.line_items });
                            const after = await zohoService.getInvoice(zohoInvoice.invoice_id);
                            const afterNet = r2(after && after.total);
                            const residual = r2(shopifyNet - afterNet);
                            if (Math.abs(residual) > 0.05) {
                                // Books kept its own total — the re-line did not
                                // take. Never pretend this is fixed.
                                console.warn(`⚠️ Zoho sync #${orderId}: re-priced but Books still reports ₹${afterNet.toFixed(2)} against a ₹${shopifyNet.toFixed(2)} net — flagged`);
                                transformations.price_validation = {
                                    delta, shopify_net: shopifyNet, zoho_net: zohoNet,
                                    relined_to: afterNet, residual,
                                    flagged: true, needs_review: 'reprice_did_not_land'
                                };
                            } else {
                                console.log(`✅ Zoho sync #${orderId}: re-priced ₹${zohoNet.toFixed(2)} → ₹${afterNet.toFixed(2)} to match the Shopify net`);
                                transformations.price_validation = {
                                    delta: residual, shopify_net: shopifyNet, zoho_net: zohoNet,
                                    corrected: true, original_delta: delta
                                };
                            }
                        } catch (fixErr) {
                            console.warn(`⚠️ Zoho sync #${orderId}: re-price failed (${fixErr.message}) — flagged for review`);
                            transformations.price_validation = {
                                delta, shopify_net: shopifyNet, zoho_net: zohoNet,
                                flagged: true, auto_fix_failed: fixErr.message
                            };
                        }
                    }
                }
            }
        } catch (valErr) {
            console.warn(`⚠️ Zoho sync #${orderId}: price validation skipped (${valErr.message})`);
        } else if (isFullCoupon) {
            transformations.price_validation = { skipped: true, reason: 'full_coupon_order_billed_at_list_price' };
        }

        // Step 4.5: Mark sent — activates stock deduction and allows payments
        try {
            await zohoService.markInvoiceSent(zohoInvoice.invoice_id);
        } catch (sentErr) {
            console.warn(`⚠️ Zoho sync #${orderId}: mark-sent failed (${sentErr.message}) — invoice left as draft`);
        }

        // Step 4.6: Prepaid orders — record payment immediately so the invoice
        // shows as "Paid" in Zoho. COD orders are handled later by the shipment
        // hook when the carrier confirms delivery + COD collection.
        // Full-coupon orders are also settled here: the coupon represents credit
        // already given for a return, so the invoice is paid in full immediately.
        const financialStatus = (shopifyOrder.financial_status || '').toLowerCase();
        if (financialStatus === 'paid' || financialStatus === 'partially_paid' || isFullCoupon) {
            try {
                const existingPayments = await zohoService.getPayments(zohoInvoice.invoice_id);
                if (existingPayments.length === 0) {
                    // Re-fetch to get customer_id and accurate total after mark-sent
                    const paidInvoice = await zohoService.getInvoice(zohoInvoice.invoice_id);
                    const paidAmount = parseFloat(paidInvoice?.total || shopifyOrder.total_price || 0);
                    if (paidAmount > 0) {
                        announceMappingOnce();
                        // Which ledger the money actually sits in. A payment with
                        // no account_id is filed under Undeposited Funds, so an
                        // Easebuzz settlement and a Razorpay settlement and a
                        // coupon write-off all look identical there and none of
                        // them can be tied back to a bank statement.
                        const gatewayText = orderGatewayText(shopifyOrder);
                        const clearing = isFullCoupon
                            ? resolveCouponSettlementAccount()
                            : resolveClearingAccount({ mode: 'prepaid', gateway: gatewayText });
                        if (!clearing && !isFullCoupon) {
                            // A coupon settlement without its own account is the
                            // intended state — no gateway cash moved, so nothing
                            // is missing. Only a real gateway deserves a warning.
                            console.warn(`⚠️ Zoho sync #${orderId}: no clearing account mapped for gateway "${gatewayText.trim() || 'unknown'}" — Books will hold this receipt in Undeposited Funds`);
                        }
                        const paymentPayload = buildCodPaymentPayload(
                            zohoInvoice.invoice_id,
                            paidAmount,
                            shopifyOrder.created_at || new Date().toISOString(),
                            paidInvoice?.customer_id || zohoCustomer?.contact_id,
                            {
                                // Payment mode has to match the actual gateway
                                paymentMode: 'online',
                                accountId: clearing?.accountId,
                                description: isFullCoupon
                                    ? `Return Coupon Settlement — ${(shopifyOrder.discount_codes || [])[0]?.code || 'coupon'}`
                                    : `Prepaid Payment — ${((shopifyOrder.payment_gateway_names || []).join('/') || 'online')}`
                            }
                        );
                        const payment = await zohoService.recordPayment(paymentPayload);
                        console.log(`✅ Zoho sync #${orderId}: ${isFullCoupon ? 'coupon settlement' : 'prepaid payment'} recorded ${payment?.payment_id || ''} (₹${paidAmount}${clearing ? ` → ${clearing.label}` : ''})`);
                    }
                }
            } catch (payErr) {
                console.warn(`⚠️ Zoho sync #${orderId}: prepaid payment recording failed (${payErr.message}) — invoice left unpaid`);
            }
        }

        // Step 5: Log tax corrections to the tax_corrections table
        if (transformations.tax_corrections && transformations.tax_corrections.length > 0) {
            await dbAdapter.run(
                `INSERT INTO zoho_tax_corrections (shopify_order_id, original_tax, corrected_tax, correction_type)
                 VALUES (?, ?, ?, ?)`,
                [
                    orderId,
                    JSON.stringify(transformations.tax_corrections.map(c => ({ sku: c.sku, rate: c.original_rate }))),
                    JSON.stringify(transformations.tax_corrections.map(c => ({ sku: c.sku, rate: c.corrected_rate, type: c.tax_type }))),
                    transformations.tax_decision.reason
                ]
            );
        }

        // Step 6: Update sync log as successful
        await dbAdapter.run(
            `UPDATE zoho_sync_log SET status = ?, zoho_invoice_id = ?, transformation = ?, updated_at = NOW()
             WHERE id = ?`,
            [
                'synced',
                zohoInvoice?.invoice_id || null,
                JSON.stringify(transformations),
                logId
            ]
        );

        // Step 7: Native-integration duplicate sweep — the native Zoho ↔ Shopify
        // integration may create a second invoice with the same reference_number.
        // Run an immediate sweep AND a delayed sweep (60s later) to catch both
        // timing cases: native faster than middleware, and native slower.
        //
        // A "duplicate" is only a document created ALONGSIDE this invoice. An
        // older invoice with the same reference is the order's real document
        // (re-syncs happen), and voiding it — with its payments — is how an
        // exchange ended up with a void original and an unpaid replacement.
        const TWIN_WINDOW_MS = 30 * 60 * 1000;
        const sweepDuplicates = async (label) => {
            try {
                const allRefs = await zohoService.searchInvoice({ reference_number: orderId });
                const keeperTime = Date.parse(zohoInvoice?.created_time || '') || Date.now();
                const others = [];
                for (const candidate of allRefs) {
                    if (candidate.invoice_id === zohoInvoice?.invoice_id) continue;
                    // The list API omits created_time/credits_applied, so decide
                    // on the document itself — a listing must never be a reason
                    // to void the order's real invoice.
                    let inv;
                    try {
                        inv = await zohoService.getInvoice(candidate.invoice_id);
                    } catch (e) {
                        continue;
                    }
                    if (!inv || inv.status === 'void' || inv.status === 'deleted') continue;
                    const created = Date.parse(inv.created_time || inv.date || '');
                    // Older document → the order's own invoice, not a twin
                    if (Number.isFinite(created) && created < keeperTime - TWIN_WINDOW_MS) {
                        console.log(`ℹ️ Zoho sync #${orderId} [${label}]: keeping ${inv.invoice_number} — it predates this sync, not a duplicate`);
                        continue;
                    }
                    // Anything already carrying credit notes is referenced by
                    // other documents (an exchange reversal lives there).
                    if ((parseFloat(inv.credits_applied) || 0) > 0) {
                        console.warn(`⚠️ Zoho sync #${orderId} [${label}]: ${inv.invoice_number} has credits applied — left untouched`);
                        continue;
                    }
                    // A document holding a payment is not a duplicate: it either
                    // is the real invoice or a genuine second collection. Both
                    // mean money, and money is never deleted to tidy a listing.
                    const pmts = await zohoService.getPayments(inv.invoice_id, inv.invoice_number);
                    if (pmts.length > 0) {
                        console.warn(`⚠️ Zoho sync #${orderId} [${label}]: ${inv.invoice_number} holds ${pmts.length} payment(s) — left untouched`);
                        continue;
                    }
                    others.push(inv);
                }
                if (others.length > 0) {
                    console.warn(`⚠️ Zoho sync #${orderId} [${label}]: found ${others.length} duplicate(s) — removing`);
                    for (const dup of others) {
                        try {
                            if (dup.status !== 'void') await zohoService.voidInvoice(dup.invoice_id);
                            await zohoService.deleteInvoice(dup.invoice_id);
                            console.log(`✅ Zoho sync #${orderId} [${label}]: removed empty duplicate ${dup.invoice_number}`);
                        } catch (dupErr) {
                            console.warn(`⚠️ Zoho sync #${orderId} [${label}]: failed to remove ${dup.invoice_number}: ${dupErr.message}`);
                        }
                    }
                }
            } catch (sweepErr) {
                console.warn(`⚠️ Zoho sync #${orderId} [${label}]: sweep failed (${sweepErr.message}) — non-critical`);
            }
        };

        // Immediate sweep (catches native integration that was already faster)
        await sweepDuplicates('immediate');
        // Delayed sweep at 60s and 180s (catches native integration that's slower)
        setTimeout(() => sweepDuplicates('60s-delayed'), 60_000).unref();
        setTimeout(() => sweepDuplicates('180s-delayed'), 180_000).unref();

        console.log(`✅ Zoho sync: order #${orderId} → invoice ${zohoInvoice?.invoice_id || 'created'}`);
        return {
            success: true,
            logId,
            zohoInvoiceId: zohoInvoice?.invoice_id,
            transformations
        };

    } catch (err) {
        // Update sync log as failed
        await dbAdapter.run(
            `UPDATE zoho_sync_log SET status = ?, error_message = ?, retry_count = retry_count + 1, updated_at = NOW()
             WHERE id = ?`,
            ['failed', err.message, logId]
        );

        console.error(`❌ Zoho sync failed for order #${orderId}: ${err.message}`);
        return { success: false, error: err.message, logId };
    } finally {
        inFlightSyncs.delete(orderId);
    }
}

/**
 * Retry failed syncs (called from cron or manually).
 */
async function retryFailedSyncs() {
    const failed = await dbAdapter.query(
        `SELECT * FROM zoho_sync_log
         WHERE status = ? AND retry_count < ?
         ORDER BY created_at ASC
         LIMIT 50`,
        ['failed', MAX_RETRIES]
    );

    let retried = 0;
    let succeeded = 0;

    for (const row of failed) {
        retried++;
        try {
            // Re-fetch the original payload
            const originalPayload = typeof row.original_payload === 'string'
                ? JSON.parse(row.original_payload)
                : row.original_payload;

            if (!originalPayload) {
                await dbAdapter.run(
                    `UPDATE zoho_sync_log SET status = ?, error_message = ? WHERE id = ?`,
                    ['failed', 'No original payload available for retry', row.id]
                );
                continue;
            }

            // Mark as retry
            await dbAdapter.run(
                `UPDATE zoho_sync_log SET status = ?, updated_at = NOW() WHERE id = ?`,
                ['retry', row.id]
            );

            const result = await syncOrderToZoho(originalPayload);
            if (result.success) succeeded++;
        } catch (err) {
            console.error(`❌ Zoho retry failed for sync log ${row.id}: ${err.message}`);
        }
    }

    console.log(`🔄 Zoho retry: ${retried} attempted, ${succeeded} succeeded`);
    return { retried, succeeded };
}

/**
 * Log a sync attempt to the database.
 */
async function logSync(orderId, shopifyOrder, zohoInvoiceId, status, error = null) {
    const result = await dbAdapter.run(
        `INSERT INTO zoho_sync_log (shopify_order_id, zoho_invoice_id, status, original_payload, error_message)
         VALUES (?, ?, ?, ?, ?)`,
        [orderId, zohoInvoiceId, status, JSON.stringify(shopifyOrder), error]
    );
    
    // Invalidate stats cache when new sync log is added
    caches.stats.delete('zoho_sync_stats');
    
    return result;
}

/**
 * Get sync stats for the dashboard.
 * Cached for 60 seconds to reduce COUNT query frequency.
 */
async function getSyncStats() {
    const cacheKey = 'zoho_sync_stats';
    
    return await caches.stats.getOrLoad(cacheKey, async () => {
        const today = new Date().toISOString().split('T')[0];

        const [totalToday, syncedToday, failedToday, pendingRetry, totalSynced, totalFailed] = await Promise.all([
            dbAdapter.query(`SELECT COUNT(*) as count FROM zoho_sync_log WHERE created_at >= ?`, [today]),
            dbAdapter.query(`SELECT COUNT(*) as count FROM zoho_sync_log WHERE status = ? AND created_at >= ?`, ['synced', today]),
            dbAdapter.query(`SELECT COUNT(*) as count FROM zoho_sync_log WHERE status = ? AND created_at >= ?`, ['failed', today]),
            dbAdapter.query(`SELECT COUNT(*) as count FROM zoho_sync_log WHERE status = ? AND retry_count < ?`, ['failed', MAX_RETRIES]),
            dbAdapter.query(`SELECT COUNT(*) as count FROM zoho_sync_log WHERE status = ?`, ['synced']),
            dbAdapter.query(`SELECT COUNT(*) as count FROM zoho_sync_log WHERE status = ?`, ['failed'])
        ]);

        return {
            today: {
                total: totalToday[0]?.count || 0,
                synced: syncedToday[0]?.count || 0,
                failed: failedToday[0]?.count || 0,
                pendingRetry: pendingRetry[0]?.count || 0
            },
            allTime: {
                synced: totalSynced[0]?.count || 0,
                failed: totalFailed[0]?.count || 0
            }
        };
    }, 60000); // 60 second TTL
}

/**
 * Get sync log with pagination and filters.
 */
async function getSyncLog({ page = 1, limit = 50, status, search, dateFrom, dateTo } = {}) {
    let where = [];
    let params = [];
    let paramIdx = 1;

    if (status) {
        where.push(`status = $${paramIdx++}`);
        params.push(status);
    }
    if (search) {
        where.push(`(shopify_order_id ILIKE $${paramIdx} OR zoho_invoice_id ILIKE $${paramIdx})`);
        params.push(`%${search}%`);
        paramIdx++;
    }
    if (dateFrom) {
        where.push(`created_at >= $${paramIdx++}`);
        params.push(dateFrom);
    }
    if (dateTo) {
        where.push(`created_at <= $${paramIdx++}`);
        params.push(dateTo + 'T23:59:59Z');
    }

    const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const offset = (page - 1) * limit;

    const [rows, countResult] = await Promise.all([
        dbAdapter.query(
            `SELECT * FROM zoho_sync_log ${whereClause} ORDER BY created_at DESC LIMIT $${paramIdx++} OFFSET $${paramIdx++}`,
            [...params, limit, offset]
        ),
        dbAdapter.query(
            `SELECT COUNT(*) as total FROM zoho_sync_log ${whereClause}`,
            params
        )
    ]);

    return {
        data: rows,
        total: countResult[0]?.total || 0,
        page,
        limit,
        totalPages: Math.ceil((countResult[0]?.total || 0) / limit)
    };
}

module.exports = {
    syncOrderToZoho,
    retryFailedSyncs,
    getSyncStats,
    getSyncLog
};
