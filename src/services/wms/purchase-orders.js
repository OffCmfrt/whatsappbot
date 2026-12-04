
'use strict';

const { createWmsError } = require('./ledger');

const PO_STATES = Object.freeze({
    DRAFT: 'Draft',
    SUBMITTED: 'Submitted',
    APPROVED: 'Approved',
    PARTIALLY_RECEIVED: 'PartiallyReceived',
    RECEIVED: 'Received',
    CANCELLED: 'Cancelled'
});

function validatePurchaseOrderLine(line) {
    if (!line || typeof line !== 'object') {
        throw new Error('Purchase order line details are required.');
    }

    const { skuId, orderedQty, unitCost } = line;

    if (!Number.isSafeInteger(skuId) || skuId <= 0) {
        throw new Error('A valid SKU ID is required.');
    }

    if (!Number.isSafeInteger(orderedQty) || orderedQty <= 0) {
        throw new Error('Ordered quantity must be a whole number above zero.');
    }

    if (
        !Number.isFinite(unitCost) ||
        unitCost < 0
    ) {
        throw new Error('Unit cost must be a valid non-negative number.');
    }

    return {
        skuId,
        orderedQty,
        unitCost,
        receivedQty: 0
    };
}

function createPurchaseOrder({
    supplierId,
    createdBy,
    expectedDate = null,
    notes = ''
}) {
    if (!Number.isSafeInteger(supplierId) || supplierId <= 0) {
        throw new Error('A valid supplier ID is required.');
    }

    if (!Number.isSafeInteger(createdBy) || createdBy <= 0) {
        throw new Error('A valid creator ID is required.');
    }

    if (
        expectedDate !== null &&
        (
            typeof expectedDate !== 'string' ||
            Number.isNaN(Date.parse(expectedDate))
        )
    ) {
        throw new Error('Expected delivery date must be valid.');
    }

    return {
        supplierId,
        createdBy,
        expectedDate,
        notes: typeof notes === 'string' ? notes.trim() : '',
        state: PO_STATES.DRAFT,
        lines: [],
        submittedAt: null,
        approvedBy: null,
        approvedAt: null
    };
}

function addPurchaseOrderLine(order, line) {
    if (!order || order.state !== PO_STATES.DRAFT) {
        throw createWmsError(
            'WMS_PO_NOT_DRAFT',
            'Only a draft purchase order can be edited.'
        );
    }

    const validLine = validatePurchaseOrderLine(line);

    if (order.lines.some(existing => existing.skuId === validLine.skuId)) {
        throw createWmsError(
            'WMS_PO_DUPLICATE_SKU',
            'This SKU already exists in the purchase order.'
        );
    }

    return {
        ...order,
        lines: [...order.lines, validLine]
    };
}

function calculatePurchaseOrderTotal(order) {
    if (!order || !Array.isArray(order.lines)) {
        throw new Error('A valid purchase order is required.');
    }

    return order.lines.reduce(
        (total, line) => total + line.orderedQty * line.unitCost,
        0
    );
}

function submitPurchaseOrder(order, submittedAt = new Date()) {
    if (!order || order.state !== PO_STATES.DRAFT) {
        throw createWmsError(
            'WMS_PO_NOT_DRAFT',
            'Only a draft purchase order can be submitted.'
        );
    }

    if (!Array.isArray(order.lines) || order.lines.length === 0) {
        throw createWmsError(
            'WMS_PO_EMPTY',
            'Add at least one SKU before submitting the purchase order.'
        );
    }

    if (!(submittedAt instanceof Date) || Number.isNaN(submittedAt.getTime())) {
        throw new Error('A valid submission date is required.');
    }

    return {
        ...order,
        state: PO_STATES.SUBMITTED,
        submittedAt: submittedAt.toISOString()
    };
}

function approvePurchaseOrder(order, approverId, approvedAt = new Date()) {
    if (!order || order.state !== PO_STATES.SUBMITTED) {
        throw createWmsError(
            'WMS_PO_NOT_SUBMITTED',
            'Only a submitted purchase order can be approved.'
        );
    }

    if (!Number.isSafeInteger(approverId) || approverId <= 0) {
        throw new Error('A valid approver ID is required.');
    }

    if (approverId === order.createdBy) {
        throw createWmsError(
            'WMS_PO_SELF_APPROVAL',
            'The purchase order creator cannot approve their own order.'
        );
    }

    if (!(approvedAt instanceof Date) || Number.isNaN(approvedAt.getTime())) {
        throw new Error('A valid approval date is required.');
    }

    return {
        ...order,
        state: PO_STATES.APPROVED,
        approvedBy: approverId,
        approvedAt: approvedAt.toISOString()
    };
}

function validatePurchaseReceipt({
    order,
    skuId,
    receivedQty,
    approvedExcess = false
}) {
    if (!order || ![
        PO_STATES.APPROVED,
        PO_STATES.PARTIALLY_RECEIVED
    ].includes(order.state)) {
        throw createWmsError(
            'WMS_PO_NOT_RECEIVABLE',
            'Only an approved purchase order can receive goods.'
        );
    }

    if (!Number.isSafeInteger(skuId) || skuId <= 0) {
        throw new Error('A valid SKU ID is required.');
    }

    if (!Number.isSafeInteger(receivedQty) || receivedQty <= 0) {
        throw new Error('Received quantity must be a whole number above zero.');
    }

    const line = order.lines.find(item => item.skuId === skuId);

    if (!line) {
        throw createWmsError(
            'WMS_PO_SKU_NOT_FOUND',
            'This SKU is not part of the purchase order.'
        );
    }

    const remainingQty = line.orderedQty - line.receivedQty;
    const excessQty = Math.max(0, receivedQty - remainingQty);

    if (excessQty > 0 && approvedExcess !== true) {
        throw createWmsError(
            'WMS_PO_EXCESS_APPROVAL_REQUIRED',
            `${excessQty} extra unit(s) require approval.`,
            409
        );
    }

    return {
        skuId,
        receivedQty,
        remainingQty,
        excessQty
    };
}

function recordPurchaseReceipt(order, {
    skuId,
    receivedQty,
    approvedExcess = false
}) {
    const receipt = validatePurchaseReceipt({
        order,
        skuId,
        receivedQty,
        approvedExcess
    });

    const lines = order.lines.map(line =>
        line.skuId === skuId
            ? {
                ...line,
                receivedQty: line.receivedQty + receivedQty
            }
            : line
    );

    const allReceived = lines.every(line =>
        line.receivedQty >= line.orderedQty
    );

    const anyReceived = lines.some(line =>
        line.receivedQty > 0
    );

    return {
        ...order,
        lines,
        state: allReceived
            ? PO_STATES.RECEIVED
            : anyReceived
                ? PO_STATES.PARTIALLY_RECEIVED
                : order.state,
        lastReceipt: receipt
    };
}

function cancelPurchaseOrder(order, reason) {
    if (!order || ![
        PO_STATES.DRAFT,
        PO_STATES.SUBMITTED,
        PO_STATES.APPROVED
    ].includes(order.state)) {
        throw createWmsError(
            'WMS_PO_CANNOT_CANCEL',
            'This purchase order cannot be cancelled.'
        );
    }

    const cleanReason = typeof reason === 'string'
        ? reason.trim()
        : '';

    if (!cleanReason) {
        throw new Error('A cancellation reason is required.');
    }

    if (order.lines.some(line => line.receivedQty > 0)) {
        throw createWmsError(
            'WMS_PO_ALREADY_RECEIVED',
            'A purchase order with received goods cannot be cancelled.'
        );
    }

    return {
        ...order,
        state: PO_STATES.CANCELLED,
        cancellationReason: cleanReason
    };
}

module.exports = {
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
};
