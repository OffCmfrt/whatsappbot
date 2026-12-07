/**
 * Offline regression test for the settled-invoice credit-note path.
 * Run: node test/testZohoCreditNoteSettlement.js
 *
 * What it locks down — the actual meaning of "returns aren't registering in
 * Zoho": a return on a PAID order produces a correct credit note that Books can
 * never apply, because the invoice has no balance left to apply it against.
 *
 *  1. an invoice with nothing outstanding must not receive a doomed apply call;
 *  2. the note must not be reported as `synced` either — it gets its own
 *     `credit_unapplied` status so it stays findable and re-drivable;
 *  3. an invoice that still owes money must be applied exactly as before;
 *  4. the sweeper must fix case 3, leave case 1 alone as refund-owed, and must
 *     never write to the ledger or move money during a dry run.
 *
 * No network: zohoService, zohoCodService and dbAdapter are stubbed.
 */

const assert = require('assert/strict');
const zohoService = require('../src/services/zohoService');
const zohoCodService = require('../src/services/zohoCodService');
const { dbAdapter } = require('../src/database/db');
const zohoReturnService = require('../src/services/zohoReturnService');

const round2 = (n) => Math.round((parseFloat(n) || 0) * 100) / 100;

let invoice;
let notes;
let calls;

function makeInvoice({ settled = false, quantity = 1, rate = 1199, charge = 99 } = {}) {
    const total = round2(rate * quantity + charge);
    return {
        invoice_id: 'INV-66628',
        invoice_number: 'OFF/26-27/66628',
        reference_number: '66628',
        customer_id: 'CUST-1',
        date: '2026-10-20',
        // A paid order's invoice arrives here as `paid` with a zero balance;
        // a due one as `overdue`/`sent` with the money still outstanding.
        status: settled ? 'paid' : 'overdue',
        is_inclusive_tax: true,
        total,
        credits_applied: 0,
        balance: settled ? 0 : total,
        line_items: [
            {
                item_id: 'ITEM-HENLEY',
                name: 'HENLEY - 001 (GREY) - M',
                sku: 'HENLEY-001-GREY-M',
                quantity,
                rate,
                discount: 0,
                item_total: round2(rate * quantity / 1.05),
                taxes: [{ tax_name: 'IGST', rate: 5 }]
            },
            {
                item_id: 'ITEM-SHIPPING',
                name: 'Shipping',
                description: 'Shipping for Order #66628',
                quantity: 1,
                rate: charge,
                discount: 0,
                item_total: round2(charge / 1.05),
                taxes: [{ tax_name: 'IGST', rate: 5 }]
            }
        ]
    };
}

function reset(options = {}) {
    invoice = makeInvoice(options);
    notes = [];
    calls = { apply: [], update: [], refunds: [], recorded: [], writes: 0 };

    zohoCodService.ensureInvoiceExists = async () => [{ ...invoice }];
    zohoService.getInvoice = async () => ({ ...invoice });
    // Every stub a check is allowed to override has to be restored here. The
    // throttling checks below deliberately break getCreditNote; if reset()
    // leaves that behind, the next section runs against a dead connection and
    // reports a working feature as broken.
    zohoService.getCreditNote = async (creditNoteId) => {
        const note = notes.find(n => String(n.creditnote_id) === String(creditNoteId));
        if (!note) throw new Error('HTTP 404: Credit note not found');
        return { ...note };
    };
    zohoService.getOrCreateCustomer = async () => ({ contact_id: 'CUST-1' });
    zohoService.searchCreditNotes = async ({ reference_number, search_text } = {}) => {
        if (reference_number) return notes.filter(n => n.reference_number === reference_number);
        if (search_text) return notes.filter(n => `${n.reference_number} ${n.invoice_number}`.includes(search_text));
        return notes.slice();
    };
    // Books does NOT auto-apply a note against an invoice with no balance left,
    // so the stub mirrors reality: created `open` with its full amount unpaid.
    zohoService.createCreditNote = async (payload) => {
        const total = round2((payload.line_items || []).reduce((sum, line) => {
            const net = round2((parseFloat(line.rate) || 0) * (parseFloat(line.quantity) || 1)
                - (parseFloat(line.discount) || 0));
            const tax = (parseFloat(line.cgst_rate) || 0) + (parseFloat(line.sgst_rate) || 0)
                + (parseFloat(line.igst_rate) || 0);
            return sum + (payload.is_inclusive_tax ? net : net * (1 + tax / 100));
        }, 0));
        const note = {
            creditnote_id: `CN-${notes.length + 1}`,
            creditnote_number: `CN/26-27/${String(notes.length + 1).padStart(5, '0')}`,
            reference_number: payload.reference_number,
            invoice_number: invoice.invoice_number,
            invoice_id: invoice.invoice_id,
            status: 'open',
            total,
            balance: total,
            balance_amount: total
        };
        notes.push(note);
        return note;
    };
    zohoService.applyCreditNote = async (creditNoteId, invoiceId, amount) => {
        calls.apply.push({ creditNoteId, invoiceId, amount });
        const note = notes.find(n => String(n.creditnote_id) === String(creditNoteId));
        if (!note) throw new Error('HTTP 400: credit note not found');
        if (round2(invoice.balance) <= 0.01) {
            // What production actually answers on a settled invoice.
            throw new Error('HTTP 400: The invoice is already paid. No amount can be applied.');
        }
        const applied = Math.min(round2(amount), round2(invoice.balance), round2(note.balance));
        invoice.credits_applied = round2(invoice.credits_applied + applied);
        invoice.balance = round2(invoice.total - invoice.credits_applied);
        note.balance = round2(note.balance - applied);
        note.balance_amount = note.balance;
        if (note.balance <= 0.01) note.status = 'closed';
        return { code: 0 };
    };
    dbAdapter.query = async (sql) => (/zoho_bundle_map/.test(sql) ? [] : []);
    dbAdapter.run = async (sql, params) => {
        calls.writes++;
        if (/UPDATE zoho_returns/.test(sql)) calls.update.push({ sql, params });
        return { lastInsertRowid: 1 };
    };
    // Books only lets a credit note be refunded against a real account, and a
    // refund closes the note — the stub keeps both of those consequences honest.
    zohoService.refundCreditNote = async (creditNoteId, payload) => {
        calls.refunds.push({ creditNoteId, ...payload });
        const note = notes.find(n => String(n.creditnote_id) === String(creditNoteId));
        if (!note) throw new Error('HTTP 404: credit note not found');
        if (!payload.from_account_id) throw new Error('HTTP 400: from_account_id is required');
        if (round2(invoice.balance) > 0.01) throw new Error('HTTP 400: the invoice is still payable — apply the credit instead');
        note.total_refunded_amount = round2((note.total_refunded_amount || 0) + payload.amount);
        note.balance = round2(note.balance - payload.amount);
        note.balance_amount = note.balance;
        if (note.balance <= 0.01) note.status = 'closed';
        return { code: 0, creditnote_refund: { creditnote_refund_id: 'REF-1' } };
    };
    zohoService.listCreditNoteRefunds = async () => [];
}

function seedNote({ id = 'CN-1', total = 1298 } = {}) {
    const note = {
        creditnote_id: id, creditnote_number: `CN/26-27/00001`, reference_number: 'RETP-66628',
        invoice_id: invoice.invoice_id, status: 'open', total, balance: total, balance_amount: total
    };
    notes.push(note);
    return note;
}

const shopifyOrder = {
    order_number: '66628',
    email: 'buyer@example.com',
    phone: '+919000000000',
    customer: { first_name: 'Test', last_name: 'Buyer' },
    shipping_address: { province: 'West Bengal' },
    total_price: 2373.10
};

let failures = 0;
async function check(name, fn) {
    try {
        await fn();
        console.log(`PASS ${name}`);
    } catch (error) {
        failures++;
        console.error(`FAIL ${name}: ${error.message}`);
    }
}

(async () => {
    const { invoiceIsSettled, creditNoteLedgerOutcome, ensureCreditNoteApplied } = zohoReturnService;

    console.log('\n1️⃣ invoiceIsSettled — which invoices can take a credit at all');
    await check('paid invoice at zero balance is settled', async () => {
        assert.equal(invoiceIsSettled({ status: 'paid', balance: 0 }), true);
        assert.equal(invoiceIsSettled({ status: 'closed', balance: 0 }), true);
    });
    await check('overdue invoice with a balance is not settled', async () => {
        assert.equal(invoiceIsSettled({ status: 'overdue', balance: 1298 }), false);
        assert.equal(invoiceIsSettled({ status: 'sent', balance: 0.5 }), false);
    });
    await check('void invoice is settled', async () => {
        assert.equal(invoiceIsSettled({ status: 'void', balance: 1298 }), true);
    });
    await check('MISSING balance field is not settled (attempt anyway)', async () => {
        // The list endpoint omites nothing here, but conflating "absent" with
        // "zero" is the bug that turned settled documents into failed queues.
        assert.equal(invoiceIsSettled({ status: 'overdue' }), false);
        assert.equal(invoiceIsSettled({ status: 'overdue', balance: null }), false);
        assert.equal(invoiceIsSettled({ status: 'overdue', balance: '' }), false);
    });
    await check('dust balance under a rupee counts as settled', async () => {
        assert.equal(invoiceIsSettled({ status: 'paid', balance: 0.01 }), true);
        assert.equal(invoiceIsSettled({ status: 'open', balance: 1 }), false);
    });

    console.log('\n2️⃣ ensureCreditNoteApplied — no doomed write, honest answer');
    await check('settled invoice: apply is never attempted', async () => {
        reset({ settled: true });
        const note = seedNote();
        const settlement = {};
        const applied = await ensureCreditNoteApplied({
            creditNote: note, fullInvoice: { ...invoice }, reference: 'RETP-66628', returnType: 'return_portal', settlement
        });
        assert.equal(applied, false);
        assert.equal(settlement.reason, 'invoice_settled');
        assert.equal(calls.apply.length, 0, `applyCreditNote was called ${calls.apply.length}× on a paid invoice`);
    });
    await check('due invoice: applied once for the full amount', async () => {
        reset({ settled: false });
        const note = seedNote();
        const settlement = {};
        const applied = await ensureCreditNoteApplied({
            creditNote: note, fullInvoice: { ...invoice }, reference: 'RETP-66628', returnType: 'return_portal', settlement
        });
        assert.equal(applied, true);
        assert.equal(settlement.reason, 'applied');
        assert.equal(calls.apply.length, 1);
        assert.equal(calls.apply[0].amount, 1298);
    });
    await check('invoice Books already auto-applied: no second write', async () => {
        reset({ settled: false });
        invoice.credits_applied = 1298;
        invoice.balance = 0;
        invoice.status = 'paid';
        const settlement = {};
        const applied = await ensureCreditNoteApplied({
            creditNote: { creditnote_id: 'CN-1', total: 1298 },
            fullInvoice: { ...invoice, credits_applied: 0 },
            reference: 'RETP-66628', returnType: 'return_portal', settlement
        });
        assert.equal(applied, true, 'an applied note must read as success, not as stranded');
        assert.equal(settlement.reason, 'applied');
        assert.equal(calls.apply.length, 0);
    });
    await check('rejected apply reports apply_failed, not a silent success', async () => {
        reset({ settled: false });
        zohoService.applyCreditNote = async () => { throw new Error('HTTP 400: something else'); };
        const settlement = {};
        const applied = await ensureCreditNoteApplied({
            creditNote: { creditnote_id: 'CN-1', total: 1298 },
            fullInvoice: { ...invoice },
            reference: 'RETP-66628', returnType: 'return_portal', settlement
        });
        assert.equal(applied, false);
        assert.equal(settlement.reason, 'apply_failed');
    });
    await check('callers without a settlement object still get a boolean', async () => {
        reset({ settled: true });
        const out = await ensureCreditNoteApplied({
            creditNote: { creditnote_id: 'CN-1', total: 1298 },
            fullInvoice: { ...invoice }, reference: 'X', returnType: 'exchange'
        });
        assert.equal(typeof out, 'boolean');
    });

    console.log('\n3️⃣ creditNoteLedgerOutcome — what the ledger is allowed to claim');
    await check('note created but unapplied is NOT synced', async () => {
        const o = creditNoteLedgerOutcome({
            success: true, creditNoteId: 'CN-1', creditNoteApplied: false, creditNoteSettlement: 'invoice_settled'
        });
        assert.equal(o.status, 'credit_unapplied');
        assert.match(o.message, /cannot be applied/);
    });
    await check('apply rejected is also flagged, with its own reason', async () => {
        const o = creditNoteLedgerOutcome({
            success: true, creditNoteId: 'CN-1', creditNoteApplied: false, creditNoteSettlement: 'apply_failed'
        });
        assert.equal(o.status, 'credit_unapplied');
        assert.match(o.message, /apply_failed/);
    });
    await check('applied note is synced', async () => {
        const o = creditNoteLedgerOutcome({ success: true, creditNoteId: 'CN-1', creditNoteApplied: true });
        assert.deepEqual(o, { status: 'synced', message: null });
    });
    await check('already-processed / void / fully-credited outcomes stay synced', async () => {
        // These never ran an apply, so creditNoteApplied is absent — reading it
        // as falsy would have flagged every duplicate notification as broken.
        assert.equal(creditNoteLedgerOutcome({ success: true, alreadyProcessed: true, creditNoteId: 'CN-0' }).status, 'synced');
        assert.equal(creditNoteLedgerOutcome({ success: true, invoiceVoided: true, creditNoteId: null }).status, 'synced');
        assert.equal(creditNoteLedgerOutcome({ success: true, fullyCredited: true, creditNoteId: null }).status, 'synced');
        assert.equal(creditNoteLedgerOutcome({ success: true, creditNoteId: null, creditNoteApplied: false }).status, 'synced');
    });
    await check('a synced row that raised no document names the reason', async () => {
        // 31 ledger rows were `synced` with no credit note and no message, so a
        // reader could not tell "nothing was owed" from "we booked nothing".
        const voided = creditNoteLedgerOutcome({
            success: true, creditNoteId: null, invoiceVoided: true, invoiceNumber: 'OFF/26-27/66628'
        });
        assert.equal(voided.status, 'synced');
        assert.match(voided.message, /invoice OFF\/26-27\/66628 is void/);

        const credited = creditNoteLedgerOutcome({
            success: true, creditNoteId: null, fullyCredited: true,
            creditNoteSkipped: 'invoice OFF/26-27/66628 is already fully credited (₹1199.00 of ₹1199.00)'
        });
        assert.equal(credited.status, 'synced');
        assert.match(credited.message, /already fully credited/);

        // A note that was created and applied still carries no message.
        assert.equal(creditNoteLedgerOutcome({ success: true, creditNoteId: 'CN-1', creditNoteApplied: true }).message, null);
    });
    await check('failure is failure', async () => {
        assert.equal(creditNoteLedgerOutcome({ success: false, error: 'boom' }).status, 'failed');
        assert.equal(creditNoteLedgerOutcome(null).status, 'failed');
    });

    console.log('\n4️⃣ end to end through prepareAndCreateCreditNote');
    await check('paid order: note raised, reported unapplied, zero apply calls', async () => {
        reset({ settled: true });
        const result = await zohoReturnService.prepareAndCreateCreditNote({
            shopifyOrder,
            orderId: '66628',
            returnItems: [{ title: 'HENLEY - 001 (GREY) - M', sku: 'HENLEY-001-GREY-M', quantity: 1, price: 1199 }],
            returnType: 'return',
            reference: 'RETP-66628'
        });
        assert.equal(result.success, true);
        assert.equal(result.creditNoteApplied, false);
        assert.equal(result.creditNoteSettlement, 'invoice_settled');
        assert.equal(calls.apply.length, 0);
        assert.equal(creditNoteLedgerOutcome(result).status, 'credit_unapplied');
    });
    await check('due order: note raised and applied, ledger says synced', async () => {
        reset({ settled: false });
        const result = await zohoReturnService.prepareAndCreateCreditNote({
            shopifyOrder,
            orderId: '66628',
            returnItems: [{ title: 'HENLEY - 001 (GREY) - M', sku: 'HENLEY-001-GREY-M', quantity: 1, price: 1199 }],
            returnType: 'return',
            reference: 'RETP-66628'
        });
        assert.equal(result.creditNoteApplied, true);
        assert.equal(calls.apply.length, 1);
        assert.equal(creditNoteLedgerOutcome(result).status, 'synced');
        assert.equal(invoice.balance, 0);
    });

    console.log('\n4b️⃣ a dedupe hit must report whether the note actually credited anything');
    // The production shape this section locks down: an earlier trigger raised a
    // note that never landed, a repeat notification found it by reference, and
    // the row was written `synced` — so the invoice kept its full balance and
    // the sweep (which walks credit_unapplied) never looked again. #74935.
    function seedOpenNote({ ref, total, status = 'open' }) {
        const note = {
            creditnote_id: 'CN-OLD', creditnote_number: 'CN/26-27/09974', reference_number: ref,
            invoice_id: invoice.invoice_id, invoice_number: invoice.invoice_number,
            status, total, balance: status === 'closed' ? 0 : total,
            balance_amount: status === 'closed' ? 0 : total
        };
        notes.push(note);
        return note;
    }

    await check('verdict helper: closed note costs no apply call', async () => {
        reset({ settled: false });
        const note = seedOpenNote({ ref: 'RET-66628-1', total: 1298, status: 'closed' });
        const v = await zohoReturnService.settlementVerdictForExistingNote(note, { reference: 'RET-66628-1', returnType: 'return' });
        assert.equal(v.creditNoteApplied, true);
        assert.equal(calls.apply.length, 0, 'a settled note must not be re-applied');
    });
    await check('verdict helper: open note on a due invoice gets applied', async () => {
        reset({ settled: false });
        const note = seedOpenNote({ ref: 'RET-66628-1', total: 1298 });
        const v = await zohoReturnService.settlementVerdictForExistingNote(note, { reference: 'RET-66628-1', returnType: 'return' });
        assert.equal(v.creditNoteApplied, true, 'the invoice owed the money, so the credit lands');
        assert.equal(calls.apply.length, 1);
        assert.equal(invoice.balance, 0);
        assert.equal(notes[0].status, 'closed');
    });
    await check('verdict helper: open note on a settled invoice says so', async () => {
        reset({ settled: true });
        const note = seedOpenNote({ ref: 'RET-66628-1', total: 1298 });
        const v = await zohoReturnService.settlementVerdictForExistingNote(note, { reference: 'RET-66628-1', returnType: 'return' });
        assert.equal(v.creditNoteApplied, false);
        assert.equal(v.creditNoteSettlement, 'invoice_settled');
        assert.equal(calls.apply.length, 0, 'Books would reject it; do not send a doomed write');
    });
    await check('verdict helper: note linked to no invoice is not a success', async () => {
        reset({ settled: false });
        const note = seedOpenNote({ ref: 'RET-66628-1', total: 1298 });
        delete note.invoice_id;
        notes[0] = note;
        zohoService.getCreditNote = async () => ({ ...note });
        const v = await zohoReturnService.settlementVerdictForExistingNote(note, { reference: 'RET-66628-1', returnType: 'return' });
        assert.equal(v.creditNoteApplied, false);
        assert.match(v.creditNoteSettlement, /no invoice/);
    });

    await check('reference dedupe on a DUE invoice returns the applied verdict', async () => {
        reset({ settled: false });
        seedOpenNote({ ref: 'RETP-66628', total: 1298 });
        const result = await zohoReturnService.prepareAndCreateCreditNote({
            shopifyOrder, orderId: '66628',
            returnItems: [{ title: 'HENLEY - 001 (GREY) - M', sku: 'HENLEY-001-GREY-M', quantity: 1, price: 1199 }],
            returnType: 'return', reference: 'RETP-66628'
        });
        assert.equal(result.alreadyProcessed, true);
        assert.equal(result.creditNoteApplied, true);
        assert.equal(notes.length, 1, 'no second note for the same reference');
        assert.equal(invoice.balance, 0, 'and the existing one actually credited the invoice');
        assert.equal(creditNoteLedgerOutcome(result).status, 'synced');
    });
    await check('reference dedupe on a SETTLED invoice is credit_unapplied, not synced', async () => {
        reset({ settled: true });
        seedOpenNote({ ref: 'RETP-66628', total: 1298 });
        const result = await zohoReturnService.prepareAndCreateCreditNote({
            shopifyOrder, orderId: '66628',
            returnItems: [{ title: 'HENLEY - 001 (GREY) - M', sku: 'HENLEY-001-GREY-M', quantity: 1, price: 1199 }],
            returnType: 'return', reference: 'RETP-66628'
        });
        assert.equal(result.alreadyProcessed, true);
        assert.equal(result.creditNoteApplied, false);
        const outcome = creditNoteLedgerOutcome(result);
        assert.equal(outcome.status, 'credit_unapplied');
        assert.match(outcome.message, /existing credit note CN-OLD still not applied/);
    });

    await check('order-level dedupe cannot call open notes a completed credit', async () => {
        reset({ settled: true });
        // Different reference, so only the order+invoice guard can see it. Its
        // total alone already "covers" the invoice even though nothing landed.
        seedOpenNote({ ref: 'RET-66628-1004540592372', total: 1298 });
        const result = await zohoReturnService.prepareAndCreateCreditNote({
            shopifyOrder, orderId: '66628',
            returnItems: [{ title: 'HENLEY - 001 (GREY) - M', sku: 'HENLEY-001-GREY-M', quantity: 1, price: 1199 }],
            returnType: 'return', reference: 'RET-66628-999'
        });
        assert.equal(result.alreadyProcessed, true);
        assert.equal(result.creditNoteId, 'CN-OLD', 'the row adopts the older note');
        assert.equal(result.creditNoteApplied, false, 'adopting it does not mean it credited anything');
        assert.equal(notes.length, 1, 'and it must not stack a second full-amount note');
        assert.equal(creditNoteLedgerOutcome(result).status, 'credit_unapplied');
    });

    await check('handleShopifyRefund no longer hard-writes synced for a dedupe hit', async () => {
        reset({ settled: true });
        seedOpenNote({ ref: 'RET-66628-777', total: 1298 });
        await zohoReturnService.handleShopifyRefund(
            { ...shopifyOrder },
            { id: '777', refund_line_items: [{ line_item: { title: 'HENLEY - 001 (GREY) - M', sku: 'HENLEY-001-GREY-M', price: 1199 }, quantity: 1 }] }
        );
        const update = calls.update.find(u => /UPDATE zoho_returns/.test(u.sql));
        assert.ok(update, 'the row is written back');
        assert.equal(update.params[0], 'credit_unapplied');
        assert.match(String(update.params[2]), /still not applied/);
    });

    console.log('\n5️⃣ sweep — repairs what can be repaired, reports the rest');
    function stubCandidates(rows) {
        dbAdapter.query = async (sql) => {
            if (/zoho_bundle_map/.test(sql)) return [];
            if (/FROM zoho_returns/.test(sql)) return rows;
            return [];
        };
    }

    await check('dry run changes nothing and lists what it would apply', async () => {
        reset({ settled: false });
        stubCandidates([{
            id: 1, shopify_order_id: '64133', shopify_return_id: 'portal-return', return_type: 'return_portal',
            zoho_credit_note_id: 'CN-1', status: 'credit_unapplied', error_message: 'x'
        }]);
        notes.push({
            creditnote_id: 'CN-1', creditnote_number: 'CN/26-27/09826', reference_number: 'RETP-64133',
            status: 'open', total: 3098, balance: 3098, balance_amount: 3098, invoice_id: 'INV-66628'
        });
        invoice.total = 3098;
        invoice.balance = 3098;

        const stats = await zohoReturnService.sweepUnappliedCreditNotes({ dryRun: true, orderIds: ['64133'] });
        assert.equal(stats.checked, 1);
        assert.equal(stats.wouldApply.length, 1);
        assert.equal(stats.wouldApply[0].amount, 3098);
        assert.equal(stats.applied, 0);
        assert.equal(calls.apply.length, 0, 'a dry run must not write to Books');
        assert.equal(calls.writes, 0, 'a dry run must not touch the ledger');
    });

    await check('live run applies and marks the row synced', async () => {
        reset({ settled: false });
        stubCandidates([{
            id: 1, shopify_order_id: '64133', shopify_return_id: 'portal-return', return_type: 'return_portal',
            zoho_credit_note_id: 'CN-1', status: 'credit_unapplied', error_message: 'x'
        }]);
        notes.push({
            creditnote_id: 'CN-1', creditnote_number: 'CN/26-27/09826', reference_number: 'RETP-64133',
            status: 'open', total: 3098, balance: 3098, balance_amount: 3098, invoice_id: 'INV-66628'
        });
        invoice.total = 3098;
        invoice.balance = 3098;

        const stats = await zohoReturnService.sweepUnappliedCreditNotes({ dryRun: false, orderIds: ['64133'] });
        assert.equal(stats.applied, 1);
        assert.equal(calls.apply.length, 1);
        assert.equal(calls.update.length, 1, 'exactly one ledger update for one applied note');
        assert.equal(notes[0].status, 'closed');
        assert.equal(invoice.balance, 0);
    });

    await check('settled invoice is reported as refund-owed, never retried', async () => {
        reset({ settled: true });
        stubCandidates([{
            id: 2, shopify_order_id: '66628', shopify_return_id: 'portal-return', return_type: 'return_portal',
            zoho_credit_note_id: 'CN-1', status: 'credit_unapplied', error_message: 'x'
        }]);
        notes.push({
            creditnote_id: 'CN-1', creditnote_number: 'CN/26-27/08542', reference_number: 'RETP-66628',
            status: 'open', total: 2373.10, balance: 2373.10, balance_amount: 2373.10, invoice_id: 'INV-66628'
        });
        invoice.total = 2373.10;
        invoice.balance = 0;

        const stats = await zohoReturnService.sweepUnappliedCreditNotes({ dryRun: false, orderIds: ['66628'] });
        assert.equal(stats.refundOwed, 1);
        assert.equal(stats.applied, 0);
        assert.equal(calls.apply.length, 0);
        assert.equal(stats.wouldApply.length, 0);
    });

    await check('a note already closed upstream syncs the row without writing to Books', async () => {
        reset({ settled: true });
        stubCandidates([{
            id: 3, shopify_order_id: '69592', shopify_return_id: 'portal-return', return_type: 'return_portal',
            zoho_credit_note_id: 'CN-1', status: 'credit_unapplied', error_message: 'x'
        }]);
        notes.push({
            creditnote_id: 'CN-1', creditnote_number: 'CN/26-27/09260', reference_number: 'RETP-69592',
            status: 'closed', total: 3892.15, balance: 0, balance_amount: 0, invoice_id: 'INV-66628'
        });
        const stats = await zohoReturnService.sweepUnappliedCreditNotes({ dryRun: false, orderIds: ['69592'] });
        assert.equal(stats.alreadySettled, 1);
        assert.equal(calls.apply.length, 0);
        assert.equal(calls.update.length, 1, 'the stale claim should still be corrected');
    });

    await check('void invoice closes the row instead of retrying forever', async () => {
        reset({ settled: false });
        stubCandidates([{
            id: 4, shopify_order_id: '70001', shopify_return_id: 'portal-return', return_type: 'return_portal',
            zoho_credit_note_id: 'CN-1', status: 'credit_unapplied', error_message: 'x'
        }]);
        notes.push({
            creditnote_id: 'CN-1', creditnote_number: 'CN/26-27/09999', reference_number: 'RETP-70001',
            status: 'open', total: 999, balance: 999, balance_amount: 999, invoice_id: 'INV-66628'
        });
        invoice.status = 'void';
        const stats = await zohoReturnService.sweepUnappliedCreditNotes({ dryRun: false, orderIds: ['70001'] });
        assert.equal(stats.invoiceVoid, 1);
        assert.equal(calls.apply.length, 0);
        assert.equal(calls.update.length, 1);
    });

    await check('a note missing in Books is reported, not guessed at', async () => {
        reset({ settled: false });
        stubCandidates([{
            id: 5, shopify_order_id: '70002', shopify_return_id: 'portal-return', return_type: 'return_portal',
            zoho_credit_note_id: 'CN-GONE', status: 'credit_unapplied', error_message: 'x'
        }]);
        zohoService.getCreditNote = async () => { throw new Error('HTTP 404: not found'); };
        const stats = await zohoReturnService.sweepUnappliedCreditNotes({ dryRun: false, orderIds: ['70002'] });
        assert.equal(stats.noNote, 1);
        assert.equal(calls.apply.length, 0);
        assert.match(stats.errors[0], /Books has nothing/);
    });

    await check('two ledger rows on one note apply it once and sync both', async () => {
        reset({ settled: false });
        // Exactly what production looks like: a retried return keeps logging its
        // own row against the same document (ids 8018 and 8024 on CN/26-27/09826).
        stubCandidates([
            { id: 8018, shopify_order_id: '64133', shopify_return_id: 'portal-return', return_type: 'return_portal', zoho_credit_note_id: 'CN-9', status: 'synced' },
            { id: 8024, shopify_order_id: '64133', shopify_return_id: 'portal-return', return_type: 'return_portal', zoho_credit_note_id: 'CN-9', status: 'credit_unapplied' }
        ]);
        notes.push({
            creditnote_id: 'CN-9', creditnote_number: 'CN/26-27/09826', reference_number: 'RETP-64133',
            status: 'open', total: 3098, balance: 3098, balance_amount: 3098, invoice_id: 'INV-66628'
        });
        invoice.total = 3098;
        invoice.balance = 3098;

        const stats = await zohoReturnService.sweepUnappliedCreditNotes({ dryRun: false, orderIds: ['64133'] });
        assert.equal(stats.checked, 1, 'one note, one work unit');
        assert.equal(stats.twinRows, 1);
        assert.equal(calls.apply.length, 1, `the note was applied ${calls.apply.length}× — a repeat is a phantom error, not a second credit`);
        assert.equal(stats.applied, 1);
        // 8018 already claimed synced and was right, so only the row that was
        // lying gets a write — a verdict is not a reason to touch every twin.
        assert.equal(calls.update.length, 1, 'only the row whose claim changed is rewritten');
    });

    await check('a row already carrying the verdict is re-queued, not rewritten', async () => {
        reset({ settled: true });
        // The exact sentence the sweep writes for this shape. Carrying it in the
        // row is what makes this a no-change tick rather than a new verdict.
        const verdict = '₹2373.10 unapplied on settled invoice OFF/26-27/66628 — no payout issued, invoice stays paid';
        stubCandidates([{
            id: 9, shopify_order_id: '66628', shopify_return_id: 'portal-return', return_type: 'return_portal',
            zoho_credit_note_id: 'CN-9', status: 'credit_unapplied', error_message: verdict
        }]);
        notes.push({
            creditnote_id: 'CN-9', creditnote_number: 'CN/26-27/08542', reference_number: 'RETP-66628',
            status: 'open', total: 2373.10, balance: 2373.10, balance_amount: 2373.10, invoice_id: 'INV-66628'
        });
        const stats = await zohoReturnService.sweepUnappliedCreditNotes({ dryRun: false, orderIds: ['66628'] });
        assert.equal(stats.refundOwed, 1);
        assert.equal(calls.update.length, 1, 'one write, and it is the queue stamp');
        assert.match(calls.update[0].sql, /last_swept_at = NOW\(\)/,
            'a row the sweep cannot fix must move to the tail, or it pins the head forever');
        assert.doesNotMatch(calls.update[0].sql, /status = \?/, 'the verdict did not change, so it is not rewritten');
        assert.doesNotMatch(calls.update[0].sql, /updated_at/,
            'updated_at is the sweep age window — a re-check must not renew it');
    });

    await check('the hourly tick walks the queue by the sweep stamp', async () => {
        reset({ settled: true });
        let sql = '';
        dbAdapter.query = async (q) => {
            if (/FROM zoho_returns/.test(q)) { sql = q; return []; }
            return [];
        };
        const stats = await zohoReturnService.sweepUnappliedCreditNotes({ dryRun: true });
        assert.equal(stats.checked, 0);
        assert.match(sql, /COALESCE\(last_swept_at, updated_at\)/);
        assert.match(sql, /ORDER BY COALESCE\(last_swept_at, updated_at\) ASC/);
    });

    await check('a verdict with a new reason is written even when the status matches', async () => {
        reset({ settled: true });
        stubCandidates([{
            id: 11, shopify_order_id: '66628', shopify_return_id: 'portal-return', return_type: 'return_portal',
            zoho_credit_note_id: 'CN-9', status: 'credit_unapplied', error_message: 'Credit note raised but not applied: apply rejected'
        }]);
        notes.push({
            creditnote_id: 'CN-9', creditnote_number: 'CN/26-27/08542', reference_number: 'RETP-66628',
            status: 'open', total: 2373.10, balance: 2373.10, balance_amount: 2373.10, invoice_id: 'INV-66628'
        });
        await zohoReturnService.sweepUnappliedCreditNotes({ dryRun: false, orderIds: ['66628'] });
        // The live path blamed the apply; the sweep has read the invoice and knows
        // it is a settled one. Losing that sentence would send an operator back to
        // square one, so a changed message counts as a changed verdict.
        assert.equal(calls.update.length, 1);
        assert.match(calls.update[0].sql, /status = \?/);
        assert.match(String(calls.update[0].params[1]), /no payout issued/);
    });

    await check('rate limited stops the sweep for the tick', async () => {
        reset({ settled: false });
        stubCandidates([
            { id: 6, shopify_order_id: '64133', shopify_return_id: 'portal-return', return_type: 'return_portal', zoho_credit_note_id: 'CN-1', status: 'credit_unapplied' },
            { id: 7, shopify_order_id: '64134', shopify_return_id: 'portal-return', return_type: 'return_portal', zoho_credit_note_id: 'CN-2', status: 'credit_unapplied' }
        ]);
        zohoService.getCreditNote = async () => { throw new Error('HTTP 429: Exponential backoff wait time exceeded'); };
        zohoService.searchCreditNotes = async () => { throw new Error('HTTP 429: Exponential backoff wait time exceeded'); };
        const stats = await zohoReturnService.sweepUnappliedCreditNotes({ dryRun: false, orderIds: ['64133', '64134'] });
        assert.equal(stats.checked, 1, 'the sweep must break on the first rate limit, not grind through the list');
        assert.equal(stats.rateLimited, true);
    });

    await check('a throttled read is never reported as a missing note', async () => {
        reset({ settled: false });
        stubCandidates([{
            id: 10, shopify_order_id: '70009', shopify_return_id: 'portal-return', return_type: 'return_portal',
            zoho_credit_note_id: 'CN-1', status: 'credit_unapplied'
        }]);
        zohoService.getCreditNote = async () => { throw new Error('429 Too Many Requests'); };
        zohoService.searchCreditNotes = async () => { throw new Error('429 Too Many Requests'); };
        const stats = await zohoReturnService.sweepUnappliedCreditNotes({ dryRun: false, orderIds: ['70009'] });
        assert.equal(stats.noNote, 0, 'throttling must not be misread as "this credit note does not exist"');
        assert.equal(stats.rateLimited, true);
    });

    console.log('\n5️⃣ settleCreditNotesByRefund — cash leaves only when told twice');
    const refundRow = (over = {}) => ({
        id: 11, shopify_order_id: '66628', shopify_return_id: 'portal-return',
        return_type: 'return_portal', zoho_credit_note_id: 'CN-11', status: 'credit_unapplied', ...over
    });
    const openRefundNote = (over = {}) => notes.push({
        creditnote_id: 'CN-11', creditnote_number: 'CN/26-27/09001', reference_number: 'RETP-66628',
        status: 'open', total: 1298, balance: 1298, balance_amount: 1298, invoice_id: 'INV-66628', ...over
    });

    await check('a write is refused while the feature is off', async () => {
        reset({ settled: true });
        delete process.env.ZOHO_CREDIT_REFUND_ENABLED;
        delete process.env.ZOHO_REFUND_FROM_ACCOUNT_ID;
        stubCandidates([refundRow()]);
        openRefundNote();
        const stats = await zohoReturnService.settleCreditNotesByRefund({ dryRun: false, orderIds: ['66628'] });
        assert.equal(stats.skipped, 'refunds_disabled');
        assert.equal(calls.refunds.length, 0);
    });
    await check('enabled without a payout account still refuses', async () => {
        reset({ settled: true });
        process.env.ZOHO_CREDIT_REFUND_ENABLED = 'true';
        delete process.env.ZOHO_REFUND_FROM_ACCOUNT_ID;
        stubCandidates([refundRow()]);
        openRefundNote();
        const stats = await zohoReturnService.settleCreditNotesByRefund({ dryRun: false, orderIds: ['66628'] });
        assert.equal(stats.skipped, 'no_payout_account', 'inventing a bank account would post a false cash movement');
        assert.equal(calls.refunds.length, 0);
    });
    await check('dry run lists the refund and writes nothing', async () => {
        reset({ settled: true });
        process.env.ZOHO_CREDIT_REFUND_ENABLED = 'true';
        process.env.ZOHO_REFUND_FROM_ACCOUNT_ID = 'ACC-BANK-1';
        stubCandidates([refundRow()]);
        openRefundNote();
        const stats = await zohoReturnService.settleCreditNotesByRefund({ dryRun: true, orderIds: ['66628'] });
        assert.equal(stats.wouldRefund.length, 1);
        assert.equal(stats.wouldRefund[0].amount, 1298);
        assert.equal(calls.refunds.length, 0);
        assert.equal(calls.update.length, 0, 'a plan must not touch the ledger');
    });
    await check('an invoice that became payable goes back to the sweep', async () => {
        reset({ settled: false });
        process.env.ZOHO_CREDIT_REFUND_ENABLED = 'true';
        process.env.ZOHO_REFUND_FROM_ACCOUNT_ID = 'ACC-BANK-1';
        stubCandidates([refundRow()]);
        openRefundNote();
        const stats = await zohoReturnService.settleCreditNotesByRefund({ dryRun: false, orderIds: ['66628'] });
        assert.equal(stats.invoiceStillDue, 1);
        assert.equal(calls.refunds.length, 0, 'refunding cash while the invoice still owes credit pays twice');
        assert.equal(calls.update.length, 1, 'the row keeps the status the sweeper picks up');
    });
    await check('with both switches the refund posts to the configured account', async () => {
        reset({ settled: true });
        process.env.ZOHO_CREDIT_REFUND_ENABLED = 'true';
        process.env.ZOHO_REFUND_FROM_ACCOUNT_ID = 'ACC-BANK-1';
        stubCandidates([refundRow()]);
        openRefundNote();
        const stats = await zohoReturnService.settleCreditNotesByRefund({ dryRun: false, orderIds: ['66628'] });
        assert.equal(stats.refunded, 1);
        assert.equal(calls.refunds.length, 1);
        assert.equal(calls.refunds[0].from_account_id, 'ACC-BANK-1');
        assert.equal(calls.refunds[0].amount, 1298);
        assert.equal(notes[0].status, 'closed', 'the note must not stay open after being paid out');
        assert.equal(calls.update.length, 1);
    });
    await check('partly spent credit refunds only the remainder', async () => {
        reset({ settled: true });
        process.env.ZOHO_CREDIT_REFUND_ENABLED = 'true';
        process.env.ZOHO_REFUND_FROM_ACCOUNT_ID = 'ACC-BANK-1';
        stubCandidates([refundRow()]);
        openRefundNote({ balance: 300, balance_amount: 300 });
        const stats = await zohoReturnService.settleCreditNotesByRefund({ dryRun: false, orderIds: ['66628'] });
        assert.equal(calls.refunds[0].amount, 300, 'paying the face value would over-refund a partly used note');
        assert.equal(stats.refunded, 1);
    });

    console.log('\n6️⃣ handleExchange — the swap path told the same lie, on the biggest population');
    const exOriginal = [{ title: 'HENLEY - 001 (GREY) - M', sku: 'HENLEY-001-GREY-M', quantity: 1, price: 1199 }];
    const exReplacement = [{ title: 'HENLEY - 001 (GREY) - L', sku: 'HENLEY-001-GREY-L', quantity: 1, price: 1199 }];

    // The exchange flow touches four documents the return flow never sees. Only
    // the behaviour under test is simulated: totals are the stub's, not the
    // tax-builder's, so no check below asserts on a rupee amount.
    function stubExchangePlumbing({ payments = [] } = {}) {
        const replacement = {
            invoice_id: 'INV-EXCH-66628',
            invoice_number: 'EXCH-INV-66628',
            customer_id: 'CUST-1',
            status: 'open',
            total: 1199,
            credits_applied: 0,
            balance: 1199,
            line_items: []
        };
        calls.recorded = [];
        zohoService.searchInvoice = async () => [];
        zohoService.createInvoice = async () => ({ ...replacement });
        zohoService.updateInvoice = async () => ({ ...replacement });
        zohoService.markInvoiceSent = async () => ({ status: 'sent' });
        zohoService.addInvoiceComment = async () => ({ code: 0 });
        zohoService.getPayments = async () => payments.map(p => ({ ...p }));
        // Deleting the receipt is what opens a paid invoice — the only moment
        // Books accepts the exchange credit note.
        zohoService.deletePayment = async () => {
            invoice.balance = round2(invoice.total);
            invoice.status = 'overdue';
            return { code: 0 };
        };
        zohoService.recordPayment = async (payload) => {
            calls.recorded.push(payload);
            const target = payload.invoices?.[0]?.invoice_id;
            const doc = String(target) === String(replacement.invoice_id) ? replacement : invoice;
            doc.balance = round2((parseFloat(doc.balance) || 0) - round2(payload.amount));
            if (doc.balance <= 0.01) doc.status = 'paid';
            return { code: 0 };
        };
        // getInvoice now has to answer per document: step 3a re-reads the
        // ORIGINAL invoice, step 3b re-reads the replacement.
        zohoService.getInvoice = async (id) => String(id) === String(replacement.invoice_id)
            ? { ...replacement }
            : { ...invoice };
        return replacement;
    }

    await check('paid exchange whose note never lands reports credit_unapplied, not synced', async () => {
        reset({ settled: true });
        stubExchangePlumbing();
        const res = await zohoReturnService.handleExchange(
            { ...shopifyOrder, financial_status: 'paid' }, exOriginal, exReplacement);
        assert.equal(res.success, true);
        assert.equal(res.status, 'credit_unapplied', 'a note that settles nothing is not a finished sync');
        assert.match(res.statusDetail, /invoice already settled/);
        assert.equal(calls.apply.length, 0, 'nothing opened the invoice, so step 3a must not retry the doomed apply');
        // The return value is only half the story — the ledger row is what the
        // sweeper and the worklist read.
        const lastWrite = calls.update[calls.update.length - 1];
        assert.equal(lastWrite.params[0], 'credit_unapplied', 'the row has to carry the same verdict');
        assert.match(String(lastWrite.params[3]), /invoice already settled/);
    });
    await check('the payment move that opens the invoice lands the note, and it is synced', async () => {
        reset({ settled: true });
        stubExchangePlumbing({
            payments: [{
                payment_id: 'PAY-9', amount: 1298, customer_id: 'CUST-1', payment_mode: 'cash',
                invoices: [{ invoice_id: 'INV-66628', amount_applied: 1298 }]
            }]
        });
        const res = await zohoReturnService.handleExchange(
            { ...shopifyOrder, financial_status: 'paid' }, exOriginal, exReplacement);
        assert.equal(calls.apply.length, 1, 'step 3a is the only chance an exchange note gets');
        assert.equal(notes[0].status, 'closed', 'the credit has to sit on the invoice, not as customer credit');
        assert.equal(res.status, 'synced');
        assert.equal(res.replacementInvoiceId, 'INV-EXCH-66628');
        assert.equal(calls.update[calls.update.length - 1].params[0], 'synced');
    });
    await check('a swap with no replacement invoice stays failed', async () => {
        reset({ settled: false });
        stubExchangePlumbing();
        zohoService.createInvoice = async () => { throw new Error('HTTP 400: the line item could not be found'); };
        const res = await zohoReturnService.handleExchange(
            { ...shopifyOrder, financial_status: 'paid' }, exOriginal, exReplacement);
        // Half-booked outranks the credit-note verdict: retryReturn must pick it up.
        assert.equal(res.status, 'failed');
        assert.match(res.statusDetail, /replacement invoice not created/);
    });
    await check('a repeat exchange notification cannot erase the unapplied flag', async () => {
        reset({ settled: true });
        stubExchangePlumbing();
        // The exchange idempotency guard used to list only pending/synced, so a
        // re-delivered event walked straight past it, logged a second row and
        // reported the duplicate note as a fresh success.
        let sawFlag = false;
        dbAdapter.query = async (sql) => {
            if (/return_type = 'exchange'/.test(sql)) {
                sawFlag = sql.includes('credit_unapplied');
                return sawFlag ? [{ id: 741 }] : [];
            }
            return [];
        };
        const res = await zohoReturnService.handleExchange(
            { ...shopifyOrder, financial_status: 'paid' }, exOriginal, exReplacement);
        assert.equal(sawFlag, true, 'the exchange dedupe must recognise credit_unapplied');
        assert.equal(res.alreadyProcessed, true);
        assert.equal(res.logId, 741, 'the existing row is the answer, not a new one');
        assert.equal(notes.length, 0, 'no second credit note for the same swap');
        assert.equal(calls.update.length, 0, 'nothing rewrites the flagged row');
    });

    delete process.env.ZOHO_CREDIT_REFUND_ENABLED;
    delete process.env.ZOHO_REFUND_FROM_ACCOUNT_ID;

    console.log(failures ? `\n${failures} FAILURE(S)` : '\nAll credit-note settlement checks passed.');
    process.exit(failures ? 1 : 0);
})().catch(err => { console.error('FATAL', err); process.exit(1); });
