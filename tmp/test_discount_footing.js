const { buildZohoInvoicePayload } = require('../src/services/zohoTransform');

const round2 = (n) => Math.round((parseFloat(n) || 0) * 100) / 100;
// Books' own arithmetic, re-implemented independently of the module for checking
const booksAmount = (rate, qty, disc, pct) => {
    const f = 1 + pct / 100;
    return round2(round2(round2((rate * qty) / f) - disc) * f);
};

let pass = 0, fail = 0;
const check = (label, cond, detail) => {
    if (cond) { pass++; } else { fail++; console.log('  FAIL:', label, detail); }
};

function order(o) {
    return {
        id: o.id, order_number: o.id, created_at: '2026-12-01T10:00:00Z',
        customer: { first_name: 'T', last_name: 'U', email: 't@u.com', phone: '911111111111' },
        shipping_address: { address1: 'X', city: 'Mumbai', state: 'MH', zip: '400067',
            province: o.customerState || 'Maharashtra', province_code: o.customerCode || '27', name: 'T U' },
        line_items: o.items.map(i => ({ title: i.t, variant_title: i.v || '', sku: i.s || 'SKU1',
            price: i.p, quantity: i.q || 1, tax_lines: [{ rate: 0.05 }], discount_allocations: [] })),
        total_discounts: o.disc || 0, total_price: o.total, total_tax: 0, tax_lines: [],
        shipping_lines: o.ship ? [{ price: o.ship }] : [],
        financial_status: 'paid', payment_gateway_names: ['upi'], discount_codes: []
    };
}

async function run(label, o, expectedTotal, pct) {
    const { invoice, transformations } = await buildZohoInvoicePayload(order(o), 'Haryana');
    const lines = invoice.line_items;
    // simulate what Books will report as the grand total
    const sim = round2(lines.reduce((s, l) => {
        const p = round2((l.cgst_rate || 0) + (l.sgst_rate || 0) + (l.igst_rate || 0)) || (l.gst_rate || 0);
        return s + booksAmount(l.rate, l.quantity, l.discount || 0, p);
    }, 0));
    const phantom = lines.filter(l => l.name === 'Rounding Adjustment' || l.name === 'Adjustment');
    console.log(`\n${label}`);
    console.log(`  lines: ${lines.map(l => `${l.name} r=${l.rate} d=${l.discount}`).join(' | ')}`);
    console.log(`  simulated Books total = ${sim}  (expect ${expectedTotal})  phantom lines = ${phantom.length}`);
    check(`${label}: total exact`, sim === expectedTotal, `got ${sim}`);
    check(`${label}: no phantom line`, phantom.length === 0, JSON.stringify(phantom));
    return { lines, transformations };
}

(async () => {
    // 1. The reported invoice: 3 x 933 with 139.95 order discount, IGST 5%
    await run('76201 — 3x933, disc 139.95 (the reported case)',
        { id: '76201', items: [
            { t: 'HENLEY-001', v: '(B) - S', p: 933 }, { t: 'HENLEY-001', v: '(GREY) - S', p: 933 },
            { t: 'HENLEY-001', v: '(W) - S', p: 933 }], disc: 139.95, total: 2659.05,
          customerState: 'Maharashtra', customerCode: '27' }, 2659.05, 5);

    // 2. Single line, the classic 64.95 PREPAID-DISCOUNT from the notes
    await run('single 1299, disc 64.95 (CGST+SGST intra-state)',
        { id: '76375', items: [{ t: 'RELAXED TEE', v: 'M', p: 1299 }], disc: 64.95, total: 1234.05,
          customerState: 'Haryana', customerCode: '06' }, 1234.05, 5);

    // 3. qty > 1 on one line
    await run('qty 3 @ 999, disc 150',
        { id: '1', items: [{ t: 'CREW NECK', v: 'L', p: 999, q: 3 }], disc: 150, total: 2847,
          customerState: 'Maharashtra', customerCode: '27' }, 2847, 5);

    // 4. Uneven proration across two different-priced lines
    await run('uneven: 1299 + 599, disc 100',
        { id: '2', items: [{ t: 'A', v: 'M', p: 1299 }, { t: 'B', v: 'S', p: 599 }], disc: 100,
          total: 1798, customerState: 'Karnataka', customerCode: '29' }, 1798, 5);

    // 5. With shipping
    await run('with shipping: 1199 + 99 ship, disc 60',
        { id: '3', items: [{ t: 'C', v: 'XL', p: 1199 }], disc: 60, ship: 99, total: 1238,
          customerState: 'Delhi', customerCode: '07' }, 1238, 5);

    // 6. No discount at all must be untouched
    const r6 = await run('undiscounted: 2 x 899',
        { id: '4', items: [{ t: 'D', v: 'M', p: 899, q: 2 }], disc: 0, total: 1798,
          customerState: 'Gujarat', customerCode: '24' }, 1798, 5);
    check('undiscounted: discount stays 0', r6.lines.every(l => (l.discount || 0) === 0),
        JSON.stringify(r6.lines.map(l => l.discount)));

    // 7. 100% coupon — sync service zeroes these; transform must still be exact pre-zeroing
    await run('full coupon: 1199, disc 1199',
        { id: '76422', items: [{ t: 'HENLEY', v: '(B) L', p: 1199 }], disc: 1199, total: 0,
          customerState: 'Maharashtra', customerCode: '27' }, 0, 5);

    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})();
