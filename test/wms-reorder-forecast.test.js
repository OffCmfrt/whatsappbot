
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    DEFAULT_SETTINGS,
    OPEN_PO_EXCLUDED_STATES,
    resolveLeadTime,
    calculateDemandStats,
    calculateOpenPurchaseQuantity,
    calculateForecast
} = require('../src/services/wms/reorder-forecast');

function demandSeries() {
    return Array.from({ length: 60 }, (_, index) =>
        index < 30 ? 2 : 0
    );
}

function forecast(overrides = {}) {
    return calculateForecast({
        series: demandSeries(),
        available: 4,
        physical: 10,
        onOrder: 2,
        ...overrides
    });
}

test('exposes the expected default forecast settings', () => {
    assert.equal(DEFAULT_SETTINGS.sigmaWindow, 60);
    assert.equal(DEFAULT_SETTINGS.leadTimeDays, 8);
    assert.equal(DEFAULT_SETTINGS.reviewDays, 7);
    assert.equal(DEFAULT_SETTINGS.z, 1.65);
});

test('uses SKU lead time before manufacturer and settings', () => {
    assert.equal(resolveLeadTime(5, 10, 15), 5);
});

test('uses manufacturer lead time when SKU lead time is missing', () => {
    assert.equal(resolveLeadTime(null, 10, 15), 10);
});

test('uses settings lead time when other values are missing', () => {
    assert.equal(resolveLeadTime(null, null, 12), 12);
});

test('uses default lead time when all values are missing', () => {
    assert.equal(resolveLeadTime(null, null, null), 8);
});

test('rejects a negative lead time', () => {
    assert.throws(() => resolveLeadTime(-1, 10, 15));
});

test('calculates mean daily demand', () => {
    const result = calculateDemandStats(demandSeries(), 60);

    assert.equal(result.total, 60);
    assert.equal(result.dailyDemand, 1);
});

test('calculates population standard deviation', () => {
    const result = calculateDemandStats(demandSeries(), 60);

    assert.equal(result.sigma, 1);
});

test('returns zero demand and zero deviation for no sales', () => {
    const result = calculateDemandStats(Array(60).fill(0), 60);

    assert.equal(result.dailyDemand, 0);
    assert.equal(result.sigma, 0);
});

test('rejects a demand series with the wrong number of days', () => {
    assert.throws(() => calculateDemandStats([1, 2, 3], 60));
});

test('rejects negative daily demand', () => {
    assert.throws(() => calculateDemandStats(
        [...Array(59).fill(0), -1],
        60
    ));
});

test('rejects invalid daily demand values', () => {
    assert.throws(() => calculateDemandStats(
        [...Array(59).fill(0), 'invalid'],
        60
    ));
});

test('calculates outstanding quantity from purchase orders', () => {
    const result = calculateOpenPurchaseQuantity([
        {
            poState: 'Placed',
            orderedQty: 10,
            receivedQty: 4
        },
        {
            poState: 'PartiallyReceived',
            orderedQty: 8,
            receivedQty: 3
        }
    ]);

    assert.equal(result, 11);
});

test('ignores Draft, Closed and Cancelled purchase orders', () => {
    const result = calculateOpenPurchaseQuantity([
        { poState: 'Draft', orderedQty: 10, receivedQty: 0 },
        { poState: 'Closed', orderedQty: 10, receivedQty: 2 },
        { poState: 'Cancelled', orderedQty: 10, receivedQty: 0 }
    ]);

    assert.equal(result, 0);
});

test('does not return negative outstanding quantity', () => {
    const result = calculateOpenPurchaseQuantity([
        {
            poState: 'Placed',
            orderedQty: 5,
            receivedQty: 8
        }
    ]);

    assert.equal(result, 0);
});

test('rejects invalid purchase order quantities', () => {
    assert.throws(() => calculateOpenPurchaseQuantity([
        {
            poState: 'Placed',
            orderedQty: -1,
            receivedQty: 0
        }
    ]));
});

test('calculates lead time, safety stock and reorder point', () => {
    const result = forecast();

    assert.equal(result.leadTime, 8);
    assert.equal(result.safetyStock, 5);
    assert.equal(result.reorderPoint, 13);
});

test('calculates suggested reorder quantity', () => {
    const result = forecast();

    assert.equal(result.demandLeadAndReview, 15);
    assert.equal(result.suggested, 14);
});

test('uses safety stock override', () => {
    const result = forecast({
        safetyStockOverride: 20
    });

    assert.equal(result.safetyStock, 20);
    assert.equal(result.reorderPoint, 28);
});

test('uses reorder point override', () => {
    const result = forecast({
        reorderPointOverride: 50
    });

    assert.equal(result.reorderPoint, 50);
});

test('uses event multiplier in demand calculations', () => {
    const normal = forecast();
    const event = forecast({
        eventMultiplier: 2
    });

    assert.equal(event.eventMultiplier, 2);
    assert.ok(event.suggested > normal.suggested);
});

test('subtracts available stock and open purchase quantities', () => {
    const result = forecast({
        available: 10,
        onOrder: 5
    });

    assert.equal(result.suggested, 5);
});

test('calculates days of stock cover', () => {
    const result = forecast();

    assert.equal(result.daysOfCover, 4);
});

test('returns infinite cover when there are no sales', () => {
    const result = forecast({
        series: Array(60).fill(0)
    });

    assert.equal(result.daysOfCover, Infinity);
});

test('flags critical stock before other flags', () => {
    const result = forecast();

    assert.equal(result.flag, 'Critical');
    assert.equal(result.severity, 'bad');
});
test('flags reorder now when stock and incoming quantity are below reorder point', () => {
    const result = forecast({
        available: 20,
        onOrder: 0,
        reorderPointOverride: 30
    });

    assert.equal(result.flag, 'Reorder now');
});

test('flags reorder soon when stock is near the reorder point', () => {
    const result = forecast({
        available: 20,
        onOrder: 0,
        reorderPointOverride: 15
    });

    assert.equal(result.flag, 'Reorder soon');
});
test('flags dead stock when there have been no recent sales', () => {
    const result = forecast({
        series: Array(60).fill(0),
        physical: 10,
        daysSinceLastSale: 100
    });

    assert.equal(result.flag, 'Dead stock');
});

test('flags slow-moving stock', () => {
    const result = forecast({
        series: Array(60).fill(0),
        physical: 10,
        daysSinceLastSale: 45
    });

    assert.equal(result.flag, 'Slow-moving');
});

test('flags excess stock when days of cover exceed the threshold', () => {
    const result = forecast({
        series: Array(60).fill(1),
        available: 100,
        physical: 100,
        onOrder: 0
    });

    assert.equal(result.flag, 'Excess');
});

test('flags no sales yet when demand is zero and stock is zero', () => {
    const result = forecast({
        series: Array(60).fill(0),
        available: 0,
        physical: 0,
        onOrder: 0
    });

    assert.equal(result.flag, 'No sales yet');
});

test('rejects negative available stock input', () => {
    assert.throws(() => forecast({
        available: -1
    }));
});

test('rejects negative event multiplier', () => {
    assert.throws(() => forecast({
        eventMultiplier: -1
    }));
});

test('rejects a zero event multiplier', () => {
    assert.throws(() => forecast({
        eventMultiplier: 0
    }));
});

test('exposes the excluded purchase order states', () => {
    assert.deepEqual(OPEN_PO_EXCLUDED_STATES, [
        'Draft',
        'Closed',
        'Cancelled'
    ]);
});
