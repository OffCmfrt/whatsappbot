
'use strict';

/**
 * WMS Phase 5 — bin transfers (plan §8.3).
 *
 * Scan the LOC- from, scan the LOC- to, enter units, confirm. A TRANSFER keeps
 * the bucket and moves the location; the same location on both sides is refused
 * inside ledger.validateMovement. The source balance covering the quantity, and
 * the "cannot empty-lock a shelf that holds stock" rule, are both the ledger's —
 * this file only resolves the two locations and hands a single governed
 * movement to move(). No separate transfer table is needed: the movement ledger
 * IS the transfer history, which is why §12 "Inventory movement ledger" already
 * shows every bin-to-bin move.
 */

const { createWmsError } = require('./ledger');
const identity = require('./identity');
const ledgerDb = require('./ledger-db');
const { MOVEMENT_TYPES, STOCK_BUCKETS } = require('./constants');

const TRANSFER_BUCKETS = Object.freeze([STOCK_BUCKETS.SELLABLE, STOCK_BUCKETS.QC_HOLD, STOCK_BUCKETS.DAMAGED]);

async function transfer(dbPool, { skuKey, qty, fromLocation, toLocation, bucket = STOCK_BUCKETS.SELLABLE, reason = null, actor = 'system', actorRole = null, idempotencyKey = null, ip = null } = {}) {
    const key = identity.normalizeSkuKey(skuKey);
    const q = Number(qty);
    if (!Number.isSafeInteger(q) || q <= 0) throw createWmsError('WMS_INVALID_QTY', 'Transfer quantity must be a whole number above zero.', 422);
    if (!TRANSFER_BUCKETS.includes(bucket)) {
        throw createWmsError('WMS_INVALID_TRANSFER_BUCKET', 'Only Sellable, QC hold or Damaged units may be transferred.', 422);
    }
    if (String(fromLocation).toUpperCase() === String(toLocation).toUpperCase()) {
        throw createWmsError('WMS_INVALID_TRANSFER', 'Pick two different locations for a transfer.', 422);
    }

    const client = await dbPool.connect();
    let src; let dst;
    try {
        src = await identity.resolveLocationId(client, fromLocation);
        dst = await identity.resolveLocationId(client, toLocation);
    } finally {
        client.release();
    }
    if (src.id === dst.id) {
        throw createWmsError('WMS_INVALID_TRANSFER', 'Pick two different locations for a transfer.', 422);
    }

    // A Packing bucket cannot be transferred (it is not in TRANSFER_BUCKETS) and
    // move() re-validates the source balance; nothing partial survives a failure.
    return ledgerDb.move(dbPool, {
        skuKey: key, type: MOVEMENT_TYPES.TRANSFER, qty: q,
        from: { location: src.id, bucket },
        to: { location: dst.id, bucket },
        refType: 'Transfer', ref: `${src.code}→${dst.code}`,
        reason: reason ? String(reason).slice(0, 2000) : `Bin transfer ${src.code} → ${dst.code}`,
        actor, actorRole, idempotencyKey, ip
    });
}

/** The units a shelf currently holds, so a transfer form can cap its entry. */
async function locationStock(dbPool, location, { limit = 200 } = {}) {
    const client = await dbPool.connect();
    try {
        const loc = await identity.resolveLocationId(client, location);
        const cap = Math.min(Math.max(Number(limit) || 200, 1), 500);
        const res = await client.query(
            `SELECT b.sku_key, b.bucket, b.qty, i.product_name, i.size
               FROM wms_stock_balances b
               JOIN manual_inventory i ON i.sku_key = b.sku_key
              WHERE b.location_id = $1 AND b.qty > 0
              ORDER BY b.sku_key ASC, b.bucket ASC LIMIT $2`,
            [loc.id, cap]
        );
        return (res.rows || []).map((r) => ({
            skuKey: r.sku_key, productName: r.product_name, size: r.size,
            bucket: r.bucket, qty: Number(r.qty)
        }));
    } finally {
        client.release();
    }
}

module.exports = { TRANSFER_BUCKETS, transfer, locationStock };
