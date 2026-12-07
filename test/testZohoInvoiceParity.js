// Offline regression test for Shopify -> Zoho invoice price parity.
//
// The invariant: what Books reports as the invoice `total` must equal the
// Shopify net (items gross - order discounts + shipping) to the paisa, and the
// document must carry no row that cannot move money.
//
// Books' own arithmetic is measured, not assumed (see zohoLineTotal): it
// reports Σ(rate*qty - discount) on tax-inclusive discounted lines as of
// Dec 2026, having reported the re-taxed figure until Dec 03. So this test
// asserts against the measured behaviour AND against the no-op line shape
// that hid the defect for two weeks.
//
// Run: node test/testZohoInvoiceParity.js

const assert = require('assert/strict');
const { dbAdapter } = require('../src/database/db');

// No bundles in this test - the map is a DB read.
dbAdapter.query = async () => [];

const {
    buildZohoInvoicePayload,
    zohoLineTotal,
    planRepriceCorrection
} = require('../src/services/zohoTransform');

const round2 = (n) => Math.round((parseFloat(n) || 0) * 100) / 100;
let passed = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); passed++; };
const eq = (a, b, msg) => { assert.equal(a, b, `${msg} (got ${a}, want ${b})`); passed++; };

const order = (o) => ({
    order_number: 1,
    created_at: '2026-12-07T03:23:00.000Z',
    currency: 'INR',
    financial_status: 'paid',
    total_discounts: 0,
    shipping_lines: [],
    line_items: [],
    customer: { first_name: 'San', last_name: 'Jan', email: 's@j.in' },
    shipping_address: { address1: 'JGNMC boys hostel', city: 'Hubli', province: 'Karnataka', province_code: '29', zip: '580028', name: 'SanJan K' },
    ...o
});

const line = (price, quantity = 1, title = 'HENLEY - 001 ( GREY ) - S') => ({
    title, price: String(price), quantity, sku: 'HENLEY-001-GREY-S',
    variant_title: 'S', tax_lines: [{ rate: 0.05 }]
});

const netOf = (o) => round2(
    (o.line_items || []).reduce((s, li) => s + parseFloat(li.price) * li.quantity, 0)
    - round2(parseFloat(o.total_discounts || 0))
    + (o.shipping_lines || []).reduce((s, sl) => s + parseFloat(sl.price || 0), 0)
);

/** Σ of what Books adds per line - the figure its `total` is built from. */
const booksTotalOf = (invoice) => round2(
    invoice.line_items.reduce((s, l) => s + zohoLineTotal(l.rate, l.quantity, l.discount), 0)
);

(async () => {
    // ============================================================
    // 1. The live case: order #77516 - ₹1,199 with a ₹59.95 PREPAID-DISCOUNT.
    //    Books billed ₹1,141.91 because ₹57.09 was written instead of ₹59.95.
    // ============================================================
    {
        const o = order({
            order_number: 77516, total_discounts: '59.95', total_price: '1139.05',
            discount_codes: [{ code: 'PREPAID-DISCOUNT', amount: '59.95' }],
            line_items: [line(1199)]
        });
        const { invoice } = await buildZohoInvoicePayload(o, 'Haryana');
        eq(invoice.line_items[0].discount, 59.95, '#77516 keeps Shopify\'s own discount figure');
        eq(invoice.line_items[0].rate, 1199, '#77516 rate untouched');
        eq(booksTotalOf(invoice), 1139.05, '#77516 bills the amount the customer paid');
        eq(invoice.line_items.length, 1, '#77516 carries no extra line');
    }

    // ============================================================
    // 2. Multi-line proration: #76201 - three ₹933 lines, ₹139.95 order
    //    discount. Shares must sum to the order's own figure, not a paisa off.
    // ============================================================
    {
        const o = order({
            order_number: 76201, total_discounts: '139.95', total_price: '2659.05',
            discount_codes: [{ code: 'PREPAID-DISCOUNT', amount: '139.95' }],
            line_items: [line(933, 1, 'HENLEY - 001 ( B ) - S'), line(933, 1, 'HENLEY - 001 ( GREY ) - S'), line(933, 1, 'HENLEY - 001 ( W ) - S')]
        });
        const { invoice } = await buildZohoInvoicePayload(o, 'Haryana');
        const sumDiscounts = round2(invoice.line_items.reduce((s, l) => s + l.discount, 0));
        eq(sumDiscounts, 139.95, '#76201 prorated shares add up to total_discounts');
        eq(booksTotalOf(invoice), 2659.05, '#76201 bills the amount the customer paid');
    }

    // ============================================================
    // 3. Shapes: shipping charged, qty > 1, no discount, odd rupee splits
    //    that used to leave proration drift.
    // ============================================================
    const shapes = [
        { name: 'shipping paid', o: order({ order_number: 1, total_discounts: '59.95', line_items: [line(1199)], shipping_lines: [{ price: '99' }], total_price: '1238.05' }), want: 1238.05 },
        { name: 'qty 3 one line', o: order({ order_number: 2, total_discounts: '179.85', line_items: [line(1199, 3)], total_price: '3417.15' }), want: 3417.15 },
        { name: 'no discount', o: order({ order_number: 3, line_items: [line(1299), line(899)], total_price: '2198' }), want: 2198 },
        { name: 'indivisible split', o: order({ order_number: 4, total_discounts: '100', line_items: [line(1199), line(799), line(399)], total_price: '2297' }), want: 2297 },
        { name: 'coupon covers all', o: order({ order_number: 5, total_discounts: '1199', line_items: [line(1199)], total_price: '0' }), want: 0 }
    ];
    for (const s of shapes) {
        const { invoice } = await buildZohoInvoicePayload(s.o, 'Haryana');
        eq(booksTotalOf(invoice), s.want, `${s.name}: bills the Shopify net`);
        eq(netOf(s.o), s.want, `${s.name}: the net under test is Shopify's own`);
    }

    // ============================================================
    // 4. No line may be written that cannot move money. This is the shape
    //    that hid the defect: rate == discount > 0 nets to zero under every
    //    arithmetic Books has ever used, so the gap survived the "auto-fix".
    // ============================================================
    for (const s of [...shapes]) {
        const { invoice } = await buildZohoInvoicePayload(s.o, 'Haryana');
        for (const l of invoice.line_items) {
            ok(!(l.discount > 0 && round2(l.rate * l.quantity - l.discount) === 0 && /adjustment/i.test(l.name)),
                `${s.name}: no net-zero adjustment row (${JSON.stringify(l)})`);
        }
    }

    // ============================================================
    // 5. planRepriceCorrection closes a gap in both directions, on the
    //    product lines, and refuses to invent a subtracting row.
    // ============================================================
    {
        const lines = [{ name: 'HENLEY - 001 ( GREY ) - S', quantity: 1, rate: 1199, discount: 57.09 }];
        const over = planRepriceCorrection(lines, -2.86);   // Books billed 2.86 too much
        ok(over, 'over-billing is closable on the line');
        eq(over.line_items.length, 1, 'closed without adding a row');
        eq(round2(over.line_items[0].discount), 59.95, 'the discount absorbed the gap');
        eq(zohoLineTotal(over.line_items[0].rate, 1, over.line_items[0].discount), 1139.05, 'now bills what was paid');
    }
    {
        const lines = [{ name: 'HENLEY - 001 ( GREY ) - S', quantity: 1, rate: 1199, discount: 59.95 }];
        const short = planRepriceCorrection(lines, 3.25);    // Books billed 3.25 too little
        ok(short, 'shortfall is closable');
        eq(round2(short.line_items[0].discount), 56.7, 'discount taken back before adding anything');
        eq(round2(short.line_items.reduce((s, l) => s + zohoLineTotal(l.rate, l.quantity, l.discount), 0)), 1142.3, 'bills the target');
    }
    {
        // Nothing left to take back and no discount headroom: the remainder
        // must be a real untaxed row, never a rate/discount pair.
        const lines = [{ name: 'HENLEY - 001 ( GREY ) - S', quantity: 1, rate: 1199, discount: 0 }];
        const r = planRepriceCorrection(lines, 6.99);
        eq(r.line_items.length, 2, 'appended one correction row');
        const adj = r.line_items[1];
        eq(round2(adj.rate), 6.99, 'correction carries the gap');
        eq(adj.discount, 0, 'correction is not cancelled by a discount');
        ok(!('igst_rate' in adj) && !('cgst_rate' in adj), 'correction carries no tax fields of its own');
    }
    {
        // A gap that cannot be subtracted anywhere (no line can absorb it)
        // is reported, not faked.
        const lines = [{ name: 'Adjustment', quantity: 1, rate: 2.86, discount: 2.86 }];
        const r = planRepriceCorrection(lines, -2.86);
        ok(r === null || round2(r.line_items.reduce((s, l) => s + zohoLineTotal(l.rate, l.quantity, l.discount), 0)) === -2.86 + 0,
            'un-closable gap returns null rather than a decorative row');
    }
    {
        // The leftover no-op rows from the old auto-fix get dropped.
        const lines = [
            { name: 'HENLEY - 001 ( GREY ) - S', quantity: 1, rate: 1199, discount: 57.09 },
            { name: 'Adjustment', quantity: 1, rate: 2.86, discount: 2.86 }
        ];
        const r = planRepriceCorrection(lines, -2.86);
        eq(r.line_items.length, 1, 'net-zero adjustment row removed');
        eq(round2(r.line_items[0].discount), 59.95, 'gap closed on the real line');
    }
    {
        // A re-line must not lose the GST identity of a tax invoice: HSN/SAC,
        // the catalog link and Books' own line id all travel through untouched.
        const lines = [{
            name: 'HENLEY - 001 ( GREY ) - S', quantity: 1, rate: 1199, discount: 57.09,
            line_item_id: 'LI-1', item_id: '3806639000000077741', account_id: 'ACCT-1',
            tax_id: 'TAX-1', hsn_or_sac: '61091000', unit: 'pcs'
        }];
        const r = planRepriceCorrection(lines, -2.86);
        const l = r.line_items[0];
        for (const f of ['line_item_id', 'item_id', 'account_id', 'tax_id', 'hsn_or_sac', 'unit']) {
            eq(l[f], lines[0][f], `re-line preserves ${f}`);
        }
    }

    // ============================================================
    // 6. Intra-state orders (CGST+SGST) must land the same way - the split
    //    used to be where a compensating line inherited tax and grew the gap.
    // ============================================================
    {
        const o = order({
            order_number: 9, total_discounts: '64.95', total_price: '1234.05',
            line_items: [line(1299, 1, 'HENLEY - 001 ( ACID WASH ) - M')],
            shipping_address: { address1: 'Sector 14', city: 'Gurugram', province: 'Haryana', province_code: '06', zip: '122001', name: 'Buyer' }
        });
        const { invoice } = await buildZohoInvoicePayload(o, 'Haryana');
        eq(invoice.line_items[0].discount, 64.95, 'CGST/SGST order keeps Shopify\'s discount');
        eq(booksTotalOf(invoice), 1234.05, 'CGST/SGST order bills the amount paid');
    }

    console.log(`✅ testZohoInvoiceParity: ${passed} checks passed`);
})().catch(e => { console.error('❌', e.message); process.exit(1); });
