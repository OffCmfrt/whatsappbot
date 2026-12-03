
'use strict';

/**
 * WMS Phase 1 — identity mapping at the adapter boundary.
 *
 * WHY THIS FILE EXISTS
 * The shipped WMS services (reservations.js, adjustments.js, counts.js,
 * purchase-orders.js) validate `Number.isSafeInteger(skuId) && skuId > 0`,
 * while production identifies stock by `manual_inventory.sku_key`, a
 * lowercase VARCHAR Shopify handle. Rather than edit tested business logic or
 * invent a second product catalogue, WMS uses the integer primary key that
 * already exists:
 *
 *     manual_inventory.id        SERIAL PRIMARY KEY
 *     manual_inventory.sku_key   VARCHAR(255) UNIQUE NOT NULL
 *
 * That pair is already one-to-one by construction, so it IS the mapping.
 * Nothing here mints a new product table, and no Shopify/Zoho value changes.
 *
 * RULES
 * 1. `sku_key` is the canonical join key and is what every WMS table stores.
 * 2. `sku_id` is only ever an in-process handle for the pure modules, plus an
 *    informational column on movements for debugging. It is never authoritative.
 * 3. Conversion happens here, at the database boundary, and nowhere else.
 *
 * CAVEAT WORTH RECORDING
 * manual_inventory.id is a surrogate on a row that operators can delete and
 * re-create. If a SKU row is dropped and re-added its id changes while its
 * sku_key does not. Because history is keyed on sku_key, ledger continuity
 * survives; a stale sku_id in an old movement row is cosmetic. Tests cover
 * this (test/wms-identity.test.js).
 */

const { createWmsError } = require('./ledger');

function normalizeSkuKey(skuKey) {
    if (typeof skuKey !== 'string') {
        throw createWmsError('WMS_INVALID_SKU_KEY', 'SKU key must be a string.', 422);
    }
    // sku_key is stored lowercase throughout this codebase
    // (shoppersInventoryService.normKey / inventory_name_aliases).
    const trimmed = skuKey.trim().toLowerCase();
    if (!trimmed) {
        throw createWmsError('WMS_INVALID_SKU_KEY', 'SKU key must not be empty.', 422);
    }
    if (trimmed.length > 255) {
        throw createWmsError('WMS_INVALID_SKU_KEY', 'SKU key is longer than 255 characters.', 422);
    }
    return trimmed;
}

function assertPositiveInteger(value, label) {
    if (!Number.isSafeInteger(value) || value <= 0) {
        throw createWmsError('WMS_INVALID_SKU_ID', `${label} must be a positive whole number.`, 422);
    }
    return value;
}

/** sku_key -> { skuId, skuKey, product_name, size, quantity } */
async function lookupSkuByKey(client, rawSkuKey) {
    const skuKey = normalizeSkuKey(rawSkuKey);
    const res = await client.query(
        `SELECT id, sku_key, product_name, size, quantity
           FROM manual_inventory
          WHERE sku_key = $1`,
        [skuKey]
    );
    const row = res.rows && res.rows[0];
    if (!row) {
        throw createWmsError(
            'WMS_UNKNOWN_SKU',
            `No inventory record exists for "${skuKey}".`,
            404
        );
    }
    return {
        skuId: Number(row.id),
        skuKey: row.sku_key,
        productName: row.product_name,
        size: row.size,
        quantity: Number(row.quantity) || 0
    };
}

/** sku_key -> integer id (the shape the pure WMS modules expect). */
async function resolveSkuId(client, rawSkuKey) {
    const found = await lookupSkuByKey(client, rawSkuKey);
    return found.skuId;
}

/** integer id -> canonical sku_key. */
async function resolveSkuKey(client, skuId) {
    assertPositiveInteger(skuId, 'SKU id');
    const res = await client.query(
        'SELECT sku_key FROM manual_inventory WHERE id = $1',
        [skuId]
    );
    const row = res.rows && res.rows[0];
    if (!row) {
        throw createWmsError(
            'WMS_UNKNOWN_SKU',
            `No inventory record has internal SKU id ${skuId}.`,
            404
        );
    }
    return row.sku_key;
}

/**
 * Batch resolve, so a screen listing 200 SKUs costs one query instead of 200.
 * Returns a Map keyed by the normalized sku_key.
 */
async function resolveSkuIds(client, rawSkuKeys) {
    const keys = [...new Set((rawSkuKeys || []).map(normalizeSkuKey))];
    if (!keys.length) return new Map();
    const res = await client.query(
        'SELECT id, sku_key FROM manual_inventory WHERE sku_key = ANY($1::text[])',
        [keys]
    );
    const map = new Map();
    for (const row of res.rows || []) {
        map.set(row.sku_key, Number(row.id));
    }
    const missing = keys.filter((k) => !map.has(k));
    if (missing.length) {
        throw createWmsError(
            'WMS_UNKNOWN_SKU',
            `Unknown SKU key(s): ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ' …' : ''}`,
            404
        );
    }
    return map;
}

// ── order references ───────────────────────────────────────────────────────
// Production order references are strings (Shopify numeric ids as text,
// INF-0001, RPL-…, panel request ids). The tested reservations module needs an
// integer order key, so wms_order_refs mints one. It stores the reference and
// nothing else — no duplicate order catalogue.

function normalizeOrderRef(ref) {
    if (typeof ref !== 'string' && typeof ref !== 'number') {
        throw createWmsError('WMS_INVALID_ORDER_REF', 'Order reference is required.', 422);
    }
    const trimmed = String(ref).trim();
    if (!trimmed) {
        throw createWmsError('WMS_INVALID_ORDER_REF', 'Order reference must not be empty.', 422);
    }
    if (trimmed.length > 160) {
        throw createWmsError('WMS_INVALID_ORDER_REF', 'Order reference is longer than 160 characters.', 422);
    }
    return trimmed;
}

async function ensureOrderRef(client, rawRef, source = null) {
    const ref = normalizeOrderRef(rawRef);
    const res = await client.query(
        `INSERT INTO wms_order_refs (ref, source)
         VALUES ($1, $2)
         ON CONFLICT (ref) DO UPDATE SET ref = EXCLUDED.ref
         RETURNING id`,
        [ref, source ? String(source).slice(0, 24) : null]
    );
    const row = res.rows && res.rows[0];
    if (!row) {
        throw createWmsError('WMS_ORDER_REF_FAILED', `Could not register order "${ref}".`, 500);
    }
    return { id: Number(row.id), ref };
}

async function lookupOrderRef(client, rawRef) {
    const ref = normalizeOrderRef(rawRef);
    const res = await client.query('SELECT id FROM wms_order_refs WHERE ref = $1', [ref]);
    const row = res.rows && res.rows[0];
    return row ? Number(row.id) : null;
}

// ── locations ──────────────────────────────────────────────────────────────
// The pure modules (picking.js) speak location CODES; persistence uses ids.

function normalizeLocationCode(code) {
    if (typeof code !== 'string' || !code.trim()) {
        throw createWmsError('WMS_INVALID_LOCATION', 'Location code must be a non-empty string.', 422);
    }
    const upper = code.trim().toUpperCase();
    if (upper.length > 24) {
        throw createWmsError('WMS_INVALID_LOCATION', 'Location code is longer than 24 characters.', 422);
    }
    return upper;
}

async function resolveLocationId(client, code, { allowInactive = false } = {}) {
    const normalized = normalizeLocationCode(code);
    const res = await client.query(
        'SELECT id, code, kind, status FROM wms_locations WHERE code = $1',
        [normalized]
    );
    const row = res.rows && res.rows[0];
    if (!row) {
        throw createWmsError('WMS_UNKNOWN_LOCATION', `Location "${normalized}" does not exist.`, 404);
    }
    if (!allowInactive && row.status !== 'Active') {
        throw createWmsError(
            'WMS_LOCATION_INACTIVE',
            `Location "${normalized}" is not active.`,
            409
        );
    }
    return { id: Number(row.id), code: row.code, kind: row.kind, status: row.status };
}

async function resolveLocationCode(client, locationId) {
    if (!Number.isSafeInteger(locationId) || locationId <= 0) {
        throw createWmsError('WMS_INVALID_LOCATION', 'Location id must be a positive whole number.', 422);
    }
    const res = await client.query('SELECT code FROM wms_locations WHERE id = $1', [locationId]);
    const row = res.rows && res.rows[0];
    if (!row) {
        throw createWmsError('WMS_UNKNOWN_LOCATION', `Location id ${locationId} does not exist.`, 404);
    }
    return row.code;
}

module.exports = {
    normalizeSkuKey,
    normalizeOrderRef,
    normalizeLocationCode,
    lookupSkuByKey,
    resolveSkuId,
    resolveSkuKey,
    resolveSkuIds,
    ensureOrderRef,
    lookupOrderRef,
    resolveLocationId,
    resolveLocationCode
};
