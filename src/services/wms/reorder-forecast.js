
'use strict';

const DEFAULT_SETTINGS = Object.freeze({
    sigmaWindow: 60,
    leadTimeDays: 8,
    reviewDays: 7,
    z: 1.65,
    deadDays: 90,
    slowDays: 30,
    excessCoverDays: 60
});

const OPEN_PO_EXCLUDED_STATES = Object.freeze([
    'Draft',
    'Closed',
    'Cancelled'
]);

function requireNonNegativeNumber(value, label) {
    if (!Number.isFinite(value) || value < 0) {
        throw new Error(`${label} must be a non-negative number.`);
    }
}

function resolveLeadTime(skuLeadTime, manufacturerLeadTime, settingsLeadTime) {
    for (const value of [
        skuLeadTime,
        manufacturerLeadTime,
        settingsLeadTime
    ]) {
        if (value !== null && value !== undefined) {
            if (!Number.isFinite(value) || value < 0) {
                throw new Error('Lead time must be a non-negative number.');
            }

            return value;
        }
    }

    return DEFAULT_SETTINGS.leadTimeDays;
}

function calculateDemandStats(series, windowDays = DEFAULT_SETTINGS.sigmaWindow) {
    if (!Array.isArray(series) || series.length !== windowDays) {
        throw new Error(
            `Demand series must contain exactly ${windowDays} daily values.`
        );
    }

    if (!Number.isSafeInteger(windowDays) || windowDays <= 0) {
        throw new Error('Demand window must be a positive whole number.');
    }

    for (const quantity of series) {
        if (!Number.isFinite(quantity) || quantity < 0) {
            throw new Error('Daily demand must be non-negative numbers.');
        }
    }

    const total = series.reduce((sum, quantity) => sum + quantity, 0);
    const dailyDemand = total / windowDays;

    const variance = series.reduce(
        (sum, quantity) => sum + (quantity - dailyDemand) ** 2,
        0
    ) / windowDays;

    return {
        total,
        dailyDemand,
        sigma: Math.sqrt(variance)
    };
}

function calculateOpenPurchaseQuantity(lines) {
    if (!Array.isArray(lines)) {
        throw new Error('Purchase order lines must be an array.');
    }

    return lines.reduce((total, line) => {
        if (!line || typeof line !== 'object') {
            throw new Error('Invalid purchase order line.');
        }

        if (OPEN_PO_EXCLUDED_STATES.includes(line.poState)) {
            return total;
        }

        const ordered = line.orderedQty;
        const received = line.receivedQty;

        if (
            !Number.isSafeInteger(ordered) ||
            ordered < 0 ||
            !Number.isSafeInteger(received) ||
            received < 0
        ) {
            throw new Error('Purchase quantities must be non-negative whole numbers.');
        }

        return total + Math.max(0, ordered - received);
    }, 0);
}

function calculateForecast({
    series,
    available,
    physical,
    onOrder = 0,
    skuLeadTime = null,
    manufacturerLeadTime = null,
    settings = {},
    eventMultiplier = 1,
    safetyStockOverride = null,
    reorderPointOverride = null,
    daysSinceLastSale = null
}) {
    const config = {
        ...DEFAULT_SETTINGS,
        ...settings
    };

    if (!Number.isSafeInteger(config.sigmaWindow) || config.sigmaWindow <= 0) {
        throw new Error('Demand window must be a positive whole number.');
    }

    for (const [value, label] of [
        [available, 'Available stock'],
        [physical, 'Physical stock'],
        [onOrder, 'On-order quantity'],
        [config.reviewDays, 'Review period'],
        [config.z, 'Z score'],
        [eventMultiplier, 'Event multiplier']
    ]) {
        requireNonNegativeNumber(value, label);
    }

    if (eventMultiplier <= 0) {
        throw new Error('Event multiplier must be greater than zero.');
    }

    if (
        daysSinceLastSale !== null &&
        (!Number.isFinite(daysSinceLastSale) || daysSinceLastSale < 0)
    ) {
        throw new Error('Days since last sale must be non-negative.');
    }

    const { dailyDemand, sigma } = calculateDemandStats(
        series,
        config.sigmaWindow
    );

    const leadTime = resolveLeadTime(
        skuLeadTime,
        manufacturerLeadTime,
        config.leadTimeDays
    );

    const calculatedSafetyStock = Math.ceil(
        config.z * sigma * Math.sqrt(leadTime)
    );

    const safetyStock = safetyStockOverride ?? calculatedSafetyStock;

    if (!Number.isSafeInteger(safetyStock) || safetyStock < 0) {
        throw new Error('Safety stock override must be a non-negative whole number.');
    }

    const calculatedReorderPoint = Math.ceil(
        dailyDemand * eventMultiplier * leadTime + safetyStock
    );

    const reorderPoint = reorderPointOverride ?? calculatedReorderPoint;

    if (!Number.isSafeInteger(reorderPoint) || reorderPoint < 0) {
        throw new Error('Reorder point override must be a non-negative whole number.');
    }

    const demandLeadAndReview = dailyDemand *
        eventMultiplier *
        (leadTime + config.reviewDays);

    const suggested = Math.max(
        0,
        Math.ceil(
            demandLeadAndReview +
            safetyStock -
            available -
            onOrder
        )
    );

    const daysOfCover = dailyDemand === 0
        ? Infinity
        : available / dailyDemand;

    let flag = 'Healthy';
    let severity = 'ok';

    if (dailyDemand > 0 && daysOfCover < leadTime) {
        flag = 'Critical';
        severity = 'bad';
    } else if (
        dailyDemand > 0 &&
        available + onOrder < reorderPoint
    ) {
        flag = 'Reorder now';
        severity = 'bad';
    } else if (
        dailyDemand > 0 &&
        available + onOrder <
            reorderPoint + dailyDemand * config.reviewDays
    ) {
        flag = 'Reorder soon';
        severity = 'warn';
    } else if (
        physical > 0 &&
        daysSinceLastSale !== null &&
        daysSinceLastSale > config.deadDays
    ) {
        flag = 'Dead stock';
        severity = 'neutral';
    } else if (
        physical > 0 &&
        daysSinceLastSale !== null &&
        daysSinceLastSale > config.slowDays
    ) {
        flag = 'Slow-moving';
        severity = 'neutral';
    } else if (
        dailyDemand > 0 &&
        daysOfCover > config.excessCoverDays
    ) {
        flag = 'Excess';
        severity = 'warn';
    } else if (dailyDemand === 0) {
        flag = 'No sales yet';
        severity = 'neutral';
    }

    return {
        dailyDemand,
        sigma,
        leadTime,
        reviewDays: config.reviewDays,
        eventMultiplier,
        safetyStock,
        reorderPoint,
        onOrder,
        demandLeadAndReview,
        suggested,
        daysOfCover,
        flag,
        severity
    };
}

module.exports = {
    DEFAULT_SETTINGS,
    OPEN_PO_EXCLUDED_STATES,
    resolveLeadTime,
    calculateDemandStats,
    calculateOpenPurchaseQuantity,
    calculateForecast
};
