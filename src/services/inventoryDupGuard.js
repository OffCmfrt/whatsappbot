// ============================================================================
// STOCK ROOM DUPLICATE GUARD
//
// manual_inventory has exactly one row per sku_key, and every writer derives
// that key its own way: the Shopify sync uses `handle-varianttitle`, the report
// importer uses `product-size`, the workbench Pull adopts whatever key the
// catalog implies. Nothing compares the SHIRT. So the moment Shopify grows a
// "- Copy" product, or a handle is renamed, the next pull finds no row for its
// key and INSERTS a second row for the same product and size.
//
// Measured in production on 2026-12-03, one colourway:
//   id 21  henley-001-w-s       539 units   last written 09-05 by a report sync
//   id 549 henley-001-b-copy-s    7 units   every sale since 11-27 lands here
// The old row is a phantom the storefront no longer touches; the new row is the
// truth. Bulk In against the picker then feeds the dead row, and the operator
// sees the same name and size listed twice with different stock — which is
// exactly what this module stops at the three write paths.
//
// Matching is on name+size with everything non-alphanumeric removed, because
// the same colourway is written as `HENLEY - 001 ( W )`, `HENLEY-001(W)` and
// `HENLEY - 001 (W)` across these systems. A space-preserving compare silently
// misses those, which is how the twins got in through the door.
// ============================================================================

'use strict';

/** `HENLEY - 001 ( W )` + `S` → `henley001w|S` */
function normNameSize(productName, size) {
    const name = String(productName || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
    const sz = String(size || '').toUpperCase().replace(/[^A-Z0-9]+/g, '');
    return `${name}|${sz}`;
}

/** SQL form of the same key, for callers that only have a query. */
function twinKeyExpr(nameCol, sizeCol) {
    return `regexp_replace(lower(${nameCol}), '[^a-z0-9]', '', 'g') || '|' || regexp_replace(upper(${sizeCol}), '[^A-Z0-9]', '', 'g')`;
}

/** name+size → every row that claims it (only groups with >1 row are twins). */
function buildTwinIndex(rows) {
    const index = new Map();
    for (const r of rows || []) {
        const k = normNameSize(r.product_name, r.size);
        if (k === '|') continue;
        if (!index.has(k)) index.set(k, []);
        index.get(k).push(r);
    }
    return index;
}

/** Comparable instant for a value that may be a Date or any ISO/naive string. */
function recency(value) {
    const t = value instanceof Date ? value.getTime() : Date.parse(value);
    return Number.isFinite(t) ? t : 0;
}

/**
 * The row a write belongs on: the twin that is still being touched.
 * Recency first, quantity only as a tiebreak — a phantom row keeps whatever
 * number the last report import left on it (`henley-001-w-s` still reads 539),
 * so leading with quantity would redirect new stock straight back into the
 * dead row and reproduce the exact bug this module exists to stop.
 */
function pickSurvivor(rows) {
    if (!rows || !rows.length) return null;
    return rows.slice().sort((a, b) => recency(b.updated_at) - recency(a.updated_at)
        || (Number(b.quantity) || 0) - (Number(a.quantity) || 0))[0];
}

/** Existing row that already claims this product+size, or null. */
function findTwin(twinIndex, productName, size, excludeSkuKey) {
    const rows = (twinIndex.get(normNameSize(productName, size)) || [])
        .filter(r => !excludeSkuKey || String(r.sku_key) !== String(excludeSkuKey));
    if (!rows.length) return null;
    return { row: pickSurvivor(rows), all: rows };
}

/**
 * Same question, asked of the database — for write paths that hold one item and
 * no snapshot. Returns { row, all } or null.
 */
async function findTwinInDb(db, { productName, size, excludeSkuKey }) {
    const key = normNameSize(productName, size);
    if (key === '|') return null;
    const expr = twinKeyExpr('product_name', 'size');
    const params = [key];
    let sql = `SELECT id, sku_key, product_name, size, quantity, updated_at FROM manual_inventory WHERE ${expr} = $1`;
    if (excludeSkuKey) { params.push(excludeSkuKey); sql += ` AND sku_key <> $2`; }
    const rows = await db.query(sql, params);
    if (!rows.length) return null;
    return { row: pickSurvivor(rows), all: rows };
}

/**
 * The row a write for this product+size belongs on, given the key the caller
 * arrived with. `redirected` says the caller's key is not the live one — either
 * a twin is still receiving writes, or the key no longer exists at all.
 * `currentRow` (the caller's own row, when it exists) competes on the same
 * rule, so a write is never moved backwards onto an older row. Returns null
 * when nothing claims the shirt; callers must then use their own row.
 */
async function resolveLiveRow(db, { productName, size, skuKey, currentRow }) {
    const twin = await findTwinInDb(db, { productName, size });
    const pool = twin ? twin.all.slice() : [];
    if (currentRow && !pool.some(r => String(r.sku_key) === String(currentRow.sku_key))) pool.push(currentRow);
    if (!pool.length) return null;
    const row = pickSurvivor(pool);
    return { row, all: pool, redirected: String(row.sku_key) !== String(skuKey || '') };
}

module.exports = {
    normNameSize,
    twinKeyExpr,
    buildTwinIndex,
    pickSurvivor,
    findTwin,
    findTwinInDb,
    resolveLiveRow,
    recency,
};
