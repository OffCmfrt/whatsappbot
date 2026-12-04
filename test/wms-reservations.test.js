
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    RESERVATION_STATES,
    RESERVATION_REASONS,
    validateReservation,
    closeReservation,
    getActiveReservedQuantity
} = require('../src/services/wms/reservations');

test('creates a valid active reservation', () => {
    const result = validateReservation({
        orderId: 100,
        skuId: 12,
        qty: 5,
        availableQty: 10
    });

    assert.equal(result.state, 'Active');
    assert.equal(result.qty, 5);
    assert.equal(result.closedAt, null);
});

test('rejects reservation exceeding available stock', () => {
    assert.throws(
        () => validateReservation({
            orderId: 100,
            skuId: 12,
            qty: 8,
            availableQty: 5
        }),
        { code: 'WMS_SHORT_STOCK' }
    );
});

test('rejects zero or decimal reservation quantity', () => {
    assert.throws(() => validateReservation({
        orderId: 100,
        skuId: 12,
        qty: 0,
        availableQty: 10
    }));

    assert.throws(() => validateReservation({
        orderId: 100,
        skuId: 12,
        qty: 1.5,
        availableQty: 10
    }));
});

test('rejects invalid order ID', () => {
    assert.throws(() => validateReservation({
        orderId: 0,
        skuId: 12,
        qty: 2,
        availableQty: 10
    }));
});

test('rejects invalid SKU ID', () => {
    assert.throws(() => validateReservation({
        orderId: 100,
        skuId: 0,
        qty: 2,
        availableQty: 10
    }));
});

test('rejects negative available stock', () => {
    assert.throws(() => validateReservation({
        orderId: 100,
        skuId: 12,
        qty: 2,
        availableQty: -1
    }));
});

test('closes an active reservation with a timestamp and reason', () => {
    const reservation = validateReservation({
        orderId: 100,
        skuId: 12,
        qty: 5,
        availableQty: 10
    });

    const closed = closeReservation(
        reservation,
        RESERVATION_REASONS.ORDER_CANCELLED,
        new Date('2026-12-02T10:00:00.000Z')
    );

    assert.equal(closed.state, 'Closed');
    assert.equal(closed.reason, 'Order cancelled');
    assert.equal(closed.closedAt, '2026-12-02T10:00:00.000Z');
});

test('rejects closing an already closed reservation', () => {
    const reservation = {
        orderId: 100,
        skuId: 12,
        qty: 5,
        state: 'Closed'
    };

    assert.throws(
        () => closeReservation(
            reservation,
            RESERVATION_REASONS.ORDER_CANCELLED
        ),
        { code: 'WMS_RESERVATION_NOT_ACTIVE' }
    );
});

test('rejects an invalid closing reason', () => {
    const reservation = {
        orderId: 100,
        skuId: 12,
        qty: 5,
        state: 'Active'
    };

    assert.throws(() => closeReservation(
        reservation,
        'Unknown reason'
    ));
});

test('rejects an invalid closing date', () => {
    const reservation = {
        orderId: 100,
        skuId: 12,
        qty: 5,
        state: 'Active'
    };

    assert.throws(() => closeReservation(
        reservation,
        RESERVATION_REASONS.ORDER_CANCELLED,
        'not-a-date'
    ));
});

test('counts only active reservations for the requested SKU', () => {
    const reservations = [
        { skuId: 12, qty: 3, state: 'Active' },
        { skuId: 12, qty: 2, state: 'Active' },
        { skuId: 12, qty: 5, state: 'Closed' },
        { skuId: 15, qty: 4, state: 'Active' }
    ];

    assert.equal(getActiveReservedQuantity(reservations, 12), 5);
});

test('returns zero when a SKU has no active reservations', () => {
    const reservations = [
        { skuId: 12, qty: 3, state: 'Closed' }
    ];

    assert.equal(getActiveReservedQuantity(reservations, 12), 0);
});

test('rejects a non-array reservation collection', () => {
    assert.throws(() => getActiveReservedQuantity(null, 12));
});

test('exposes the expected reservation states', () => {
    assert.deepEqual(RESERVATION_STATES, {
        ACTIVE: 'Active',
        CLOSED: 'Closed'
    });
});

test('exposes the expected reservation closing reasons', () => {
    assert.deepEqual(RESERVATION_REASONS, {
        PACKING_STARTED: 'Packing started',
        ORDER_CANCELLED: 'Order cancelled',
        PACKING_ABORTED: 'Packing aborted',
        ORDER_COMPLETED: 'Order completed'
    });
});
