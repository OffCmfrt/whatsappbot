
'use strict';

/**
 * Expand a combo SKU into its component SKUs.
 *
 * componentsBySku example:
 * {
 *   'COMBO-01': [
 *     { componentSkuId: 'TSHIRT-01', componentQty: 2 },
 *     { componentSkuId: 'CAP-01', componentQty: 1 }
 *   ]
 * }
 */
function explode(skuId, qty, componentsBySku = {}) {
    if (typeof skuId !== 'string' || !skuId.trim()) {
        throw new Error('A valid SKU ID is required.');
    }

    if (!Number.isSafeInteger(qty) || qty <= 0) {
        throw new Error('Quantity must be a positive whole number.');
    }

    const components = componentsBySku[skuId];

    // A normal product is returned as a single line.
    if (components === undefined) {
        return [{ skuId, qty }];
    }

    if (!Array.isArray(components) || components.length === 0) {
        throw new Error('A combo must contain at least one component.');
    }

    return components.map(component => {
        if (
            !component ||
            typeof component.componentSkuId !== 'string' ||
            !component.componentSkuId.trim() ||
            !Number.isSafeInteger(component.componentQty) ||
            component.componentQty <= 0
        ) {
            throw new Error('Invalid combo component configuration.');
        }

        if (component.componentSkuId === skuId) {
            throw new Error('A combo cannot contain itself.');
        }

        return {
            skuId: component.componentSkuId,
            qty: qty * component.componentQty
        };
    });
}

module.exports = { explode };
