
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    PO_STATES,
    validatePurchaseOrderLine,
    createPurchaseOrder,
    addPurchaseOrderLine,
    calculatePurchaseOrderTotal,
    submitPurchaseOrder,
    approvePurchaseOrder,
    validatePurchaseReceipt,
    recordPurchaseReceipt,
    cancelPurchaseOrder
} = require('../src/services/wms/purchase-orders');

function draftOrder() {
    return createPurchaseOrder({
        supplierId: 1,
        createdBy: 10,
        expectedDate: '2026-12-15',
        notes: 'Winter stock'
    });
}

function approvedOrder() {
    let order = addPurchaseOrderLine(draftOrder(), {
        skuId: 101,
        orderedQty: 10,
        unitCost: 250
    });

    order = addPurchaseOrderLine(order, {
        skuId: 102,
        orderedQty: 5,
        unitCost: 400
    });

    order = submitPurchaseOrder(order);
    return approvePurchaseOrder(order, 20);
}

test('creates a draft purchase order', () => {
    const order = draftOrder();

    assert.equal(order.supplierId, 1);
    assert.equal(order.createdBy, 10);
    assert.equal(order.state, PO_STATES.DRAFT);
    assert.deepEqual(order.lines, []);
});

test('rejects an invalid supplier ID', () => {
    assert.throws(() => createPurchaseOrder({
        supplierId: 0,
        createdBy: 10
    }));
});

test('rejects an invalid creator ID', () => {
    assert.throws(() => createPurchaseOrder({
        supplierId: 1,
        createdBy: 0
    }));
});

test('rejects an invalid expected delivery date', () => {
    assert.throws(() => createPurchaseOrder({
        supplierId: 1,
        createdBy: 10,
        expectedDate: 'not-a-date'
    }));
});

test('trims purchase order notes', () => {
    const order = createPurchaseOrder({
        supplierId: 1,
        createdBy: 10,
        notes: '  Urgent stock  '
    });

    assert.equal(order.notes, 'Urgent stock');
});

test('accepts a valid purchase order line', () => {
    const line = validatePurchaseOrderLine({
        skuId: 101,
        orderedQty: 10,
        unitCost: 250
    });

    assert.deepEqual(line, {
        skuId: 101,
        orderedQty: 10,
        unitCost: 250,
        receivedQty: 0
    });
});

test('rejects invalid SKU IDs in purchase order lines', () => {
    assert.throws(() => validatePurchaseOrderLine({
        skuId: 0,
        orderedQty: 10,
        unitCost: 250
    }));
});

test('rejects zero or decimal ordered quantities', () => {
    assert.throws(() => validatePurchaseOrderLine({
        skuId: 101,
        orderedQty: 0,
        unitCost: 250
    }));

    assert.throws(() => validatePurchaseOrderLine({
        skuId: 101,
        orderedQty: 1.5,
        unitCost: 250
    }));
});

test('rejects negative or invalid unit costs', () => {
    assert.throws(() => validatePurchaseOrderLine({
        skuId: 101,
        orderedQty: 10,
        unitCost: -1
    }));

    assert.throws(() => validatePurchaseOrderLine({
        skuId: 101,
        orderedQty: 10,
        unitCost: 'invalid'
    }));
});

test('adds a line to a draft purchase order', () => {
    const order = addPurchaseOrderLine(draftOrder(), {
        skuId: 101,
        orderedQty: 10,
        unitCost: 250
    });

    assert.equal(order.lines.length, 1);
});

test('rejects duplicate SKUs in a purchase order', () => {
    const order = addPurchaseOrderLine(draftOrder(), {
        skuId: 101,
        orderedQty: 10,
        unitCost: 250
    });

    assert.throws(
        () => addPurchaseOrderLine(order, {
            skuId: 101,
            orderedQty: 5,
            unitCost: 250
        }),
        { code: 'WMS_PO_DUPLICATE_SKU' }
    );
});

test('calculates the purchase order total', () => {
    assert.equal(calculatePurchaseOrderTotal(approvedOrder()), 4500);
});

test('rejects submitting an empty purchase order', () => {
    assert.throws(
        () => submitPurchaseOrder(draftOrder()),
        { code: 'WMS_PO_EMPTY' }
    );
});

test('submits a purchase order with lines', () => {
    const order = addPurchaseOrderLine(draftOrder(), {
        skuId: 101,
        orderedQty: 10,
        unitCost: 250
    });

    const submitted = submitPurchaseOrder(order);

    assert.equal(submitted.state, PO_STATES.SUBMITTED);
});

test('prevents editing a submitted purchase order', () => {
    const order = addPurchaseOrderLine(draftOrder(), {
        skuId: 101,
        orderedQty: 10,
        unitCost: 250
    });

    const submitted = submitPurchaseOrder(order);

    assert.throws(
        () => addPurchaseOrderLine(submitted, {
            skuId: 102,
            orderedQty: 5,
            unitCost: 400
        }),
        { code: 'WMS_PO_NOT_DRAFT' }
    );
});

test('approves a submitted purchase order', () => {
    const submitted = submitPurchaseOrder(
        addPurchaseOrderLine(draftOrder(), {
            skuId: 101,
            orderedQty: 10,
            unitCost: 250
        })
    );

    const approved = approvePurchaseOrder(submitted, 20);

    assert.equal(approved.state, PO_STATES.APPROVED);
    assert.equal(approved.approvedBy, 20);
});

test('prevents creator from approving their own purchase order', () => {
    const submitted = submitPurchaseOrder(
        addPurchaseOrderLine(draftOrder(), {
            skuId: 101,
            orderedQty: 10,
            unitCost: 250
        })
    );

    assert.throws(
        () => approvePurchaseOrder(submitted, 10),
        { code: 'WMS_PO_SELF_APPROVAL' }
    );
});

test('rejects receiving against an unapproved purchase order', () => {
    const order = submitPurchaseOrder(
        addPurchaseOrderLine(draftOrder(), {
            skuId: 101,
            orderedQty: 10,
            unitCost: 250
        })
    );

    assert.throws(
        () => validatePurchaseReceipt({
            order,
            skuId: 101,
            receivedQty: 5
        }),
        { code: 'WMS_PO_NOT_RECEIVABLE' }
    );
});

test('rejects a SKU not present in the purchase order', () => {
    assert.throws(
        () => validatePurchaseReceipt({
            order: approvedOrder(),
            skuId: 999,
            receivedQty: 1
        }),
        { code: 'WMS_PO_SKU_NOT_FOUND' }
    );
});

test('requires approval for excess received quantity', () => {
    assert.throws(
        () => validatePurchaseReceipt({
            order: approvedOrder(),
            skuId: 101,
            receivedQty: 12
        }),
        { code: 'WMS_PO_EXCESS_APPROVAL_REQUIRED' }
    );
});

test('accepts excess quantity with approval', () => {
    const result = validatePurchaseReceipt({
        order: approvedOrder(),
        skuId: 101,
        receivedQty: 12,
        approvedExcess: true
    });

    assert.equal(result.excessQty, 2);
});

test('records a partial purchase receipt', () => {
    const updated = recordPurchaseReceipt(approvedOrder(), {
        skuId: 101,
        receivedQty: 4
    });

    assert.equal(updated.lines[0].receivedQty, 4);
    assert.equal(updated.state, PO_STATES.PARTIALLY_RECEIVED);
});

test('marks the purchase order received when all lines are fulfilled', () => {
    let order = recordPurchaseReceipt(approvedOrder(), {
        skuId: 101,
        receivedQty: 10
    });

    order = recordPurchaseReceipt(order, {
        skuId: 102,
        receivedQty: 5
    });

    assert.equal(order.state, PO_STATES.RECEIVED);
});

test('cancels a draft purchase order with a reason', () => {
    const cancelled = cancelPurchaseOrder(
        draftOrder(),
        'Supplier unavailable'
    );

    assert.equal(cancelled.state, PO_STATES.CANCELLED);
    assert.equal(cancelled.cancellationReason, 'Supplier unavailable');
});

test('requires a cancellation reason', () => {
    assert.throws(() => cancelPurchaseOrder(draftOrder(), '   '));
});

test('prevents cancelling an order after goods are received', () => {
    const received = recordPurchaseReceipt(approvedOrder(), {
        skuId: 101,
        receivedQty: 2
    });

    assert.throws(
        () => cancelPurchaseOrder(received, 'Cancel order'),
        { code: 'WMS_PO_CANNOT_CANCEL' }
    );
});

test('exposes the expected purchase order states', () => {
    assert.deepEqual(PO_STATES, {
        DRAFT: 'Draft',
        SUBMITTED: 'Submitted',
        APPROVED: 'Approved',
        PARTIALLY_RECEIVED: 'PartiallyReceived',
        RECEIVED: 'Received',
        CANCELLED: 'Cancelled'
    });
});
