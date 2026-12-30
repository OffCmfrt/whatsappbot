// ============================================================================
// REORDER POINT DEFAULTS FOR NEW SKUs
//
// manual_inventory.reorder_level came from the daily inventory sheet's REORDER
// column (20/40/60/80/100) when the ledger was seeded in September 2026. Every
// writer added afterwards — "Sync from Shopify", the Shopify Sync workbench
// Pull, Bulk-In auto-create and the sheet sync's insert branch — hardcoded 0.
// Measured on 2026-12-30: 223 of 463 rows sat at reorder_level = 0 — every
// product added after the seed — so the Stock Room showed "Reorder 0" for new
// products, they never raised the REORDER pill, and "Needs Reorder" could not
// see them.
//
// New rows now inherit a reorder point instead of 0:
//   1. the median of the product's already-tracked sizes (a new size of a
//      tracked shirt should keep the shirt's threshold),
//   2. otherwise the most common reorder point for that size in the ledger
//      (S 60 · M 80 · L 40 · XL 20 · XS 60 as measured 2026-12-30),
//   3. otherwise the most common reorder point overall, else 60.
// Operators can override any row inline in the Stock Room.
// ============================================================================

'use strict';

const SIZE_TOKENS = [
    'XXXS', 'XXS', 'XS', 'S', 'M', 'L', 'XL', 'XXL', 'XXXL',
    '2XL', '3XL', '4XL', '5XL', '6XL', 'FREE', 'ONE SIZE',
];

const FALLBACK_REORDER_LEVEL = 60;

/** `HENLEY - 001 ( W )` → `henley001w` (same normalization as inventoryDupGuard). */
function normProduct(name) {
    return String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/** `S`, `s`, `S / Black`, `S/Black` → `S`; unknown shapes keep their first token. */
function sizeBucket(size) {
    const parts = String(size || '').toUpperCase().split('/');
    const head = parts[0].replace(/[^A-Z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!head) return '';
    const tokens = head.split(' ').filter(Boolean);
    for (let i = 0; i < tokens.length; i++) {
        // "ONE SIZE" spans two tokens before normalization
        if (tokens[i] === 'ONE' && tokens[i + 1] === 'SIZE') return 'ONE SIZE';
        if (SIZE_TOKENS.includes(tokens[i])) return tokens[i];
        if (/^\d{2}$/.test(tokens[i])) return tokens[i]; // numeric sizes like 32
    }
    return tokens.join(' ');
}

function positiveLevel(row) {
    const n = Number(row && row.reorder_level);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function median(list) {
    const sorted = list.slice().sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

/** Most frequent value; ties go to the higher level (the safer side for a new listing). */
function mode(list) {
    const counts = new Map();
    for (const v of list) counts.set(v, (counts.get(v) || 0) + 1);
    let best = 0, bestCount = 0;
    for (const [value, count] of counts) {
        if (count > bestCount || (count === bestCount && value > best)) {
            best = value;
            bestCount = count;
        }
    }
    return best;
}

/**
 * Snapshot of every positive reorder level in the ledger, grouped three ways.
 * Zero rows are ignored — they are the ones being defaulted, and letting them
 * in would make the fallback drift back to 0.
 */
function buildReorderIndex(rows) {
    const byProduct = new Map();
    const bySize = new Map();
    const overall = [];
    for (const row of rows || []) {
        const level = positiveLevel(row);
        if (!level) continue;
        overall.push(level);
        const product = normProduct(row.product_name);
        if (product) {
            if (!byProduct.has(product)) byProduct.set(product, []);
            byProduct.get(product).push(level);
        }
        const size = sizeBucket(row.size);
        if (size) {
            if (!bySize.has(size)) bySize.set(size, []);
            bySize.get(size).push(level);
        }
    }
    return { byProduct, bySize, overall };
}

/** The reorder point a new SKU should start with. Never returns 0. */
function defaultReorderLevel(index, { productName, size } = {}) {
    const idx = index || { byProduct: new Map(), bySize: new Map(), overall: [] };
    const product = normProduct(productName);
    const siblings = product ? idx.byProduct.get(product) : null;
    if (siblings && siblings.length) return Math.max(1, median(siblings));
    const sizeLevels = idx.bySize.get(sizeBucket(size));
    if (sizeLevels && sizeLevels.length) return Math.max(1, mode(sizeLevels));
    if (idx.overall && idx.overall.length) return Math.max(1, mode(idx.overall));
    return FALLBACK_REORDER_LEVEL;
}

/** Read the index straight from manual_inventory. Accepts dbAdapter (rows) or a pg client ({ rows }). */
async function loadReorderIndex(db) {
    const res = await db.query(
        'SELECT product_name, size, reorder_level FROM manual_inventory WHERE COALESCE(reorder_level, 0) > 0'
    );
    const rows = Array.isArray(res) ? res : (res && res.rows) || [];
    return buildReorderIndex(rows);
}

module.exports = {
    FALLBACK_REORDER_LEVEL,
    normProduct,
    sizeBucket,
    buildReorderIndex,
    defaultReorderLevel,
    loadReorderIndex,
};
