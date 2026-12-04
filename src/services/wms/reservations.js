
'use strict';

const { createWmsError } = require('./ledger');

const RESERVATION_STATES = Object.freeze({
    ACTIVE: 'Active',
    CLOSED: 'Closed'
});

const RESERVATION_REASONS = Object.freeze({
    PACKING_STARTED: 'Packing started',
    ORDER_CANCELLED: 'Order cancelled',
    PACKING_ABORTED: 'Packing aborted',
    ORDER_COMPLETED: 'Order completed'
});

function validateReservation({
    orderId,
    skuId,
    qty,
    availableQty
}) {
    if (!Number.isSafeInteger(orderId) || orderId <= 0) {
        throw new Error('A valid order ID is required.');
    }

    if (!Number.isSafeInteger(skuId) || skuId <= 0) {
        throw new Error('A valid SKU ID is required.');
    }

    if (!Number.isSafeInteger(qty) || qty <= 0) {
        throw new Error('Reservation quantity must be a whole number above zero.');
    }

    if (!Number.isSafeInteger(availableQty) || availableQty < 0) {
        throw new Error('Available stock must be a valid whole number.');
    }

    if (qty > availableQty) {
        throw createWmsError(
            'WMS_SHORT_STOCK',
            `Only ${availableQty} unit(s) of SKU available to reserve.`,
            409
        );
    }

    return {
        orderId,
        skuId,
        qty,
        state: RESERVATION_STATES.ACTIVE,
        closedAt: null,
        reason: null
    };
}


function closeReservation(reservation, reason, closedAt = new Date()) {
    if (!reservation || typeof reservation !== 'object') {
        throw new Error('Reservation details are required.');
    }

    if (reservation.state !== RESERVATION_STATES.ACTIVE) {
        throw createWmsError(
            'WMS_RESERVATION_NOT_ACTIVE',
            'This reservation is already closed.',
            409
        );
    }

    if (!Object.values(RESERVATION_REASONS).includes(reason)) {
        throw new Error('A valid reservation closing reason is required.');
    }

    if (!(closedAt instanceof Date) || Number.isNaN(closedAt.getTime())) {
        throw new Error('A valid closing date is required.');
    }

    return {
        ...reservation,
        state: RESERVATION_STATES.CLOSED,
        closedAt: closedAt.toISOString(),
        reason
    };
}


function getActiveReservedQuantity(reservations, skuId) {
    if (!Array.isArray(reservations)) {
        throw new Error('Reservations must be provided as an array.');
    }

    if (!Number.isSafeInteger(skuId) || skuId <= 0) {
        throw new Error('A valid SKU ID is required.');
    }

    return reservations
        .filter(reservation =>
            reservation.skuId === skuId &&
            reservation.state === RESERVATION_STATES.ACTIVE
        )
        .reduce((total, reservation) => total + reservation.qty, 0);
}

module.exports = {
    RESERVATION_STATES,
    RESERVATION_REASONS,
    validateReservation,
    closeReservation,
    getActiveReservedQuantity
};
