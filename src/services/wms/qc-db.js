
'use strict';

/**
 * WMS Phase 5 — returns QC and damaged stock (plan §8.2).
 *
 * Both tabs are DERIVED FROM BALANCES, never a separate queue: one row per
 * sku × location whose bucket is QCHold (or Damaged) with a positive quantity.
 * That is the whole point of the four-bucket model — an un-inspected return sits
 * in QCHold and is simply not sellable until a QC_PASS moves it.
 *
 * Every action is a single governed ledger movement (QC_PASS / QC_FAIL /
 * WRITE_OFF / RETURN_TO_MANUFACTURER / DAMAGE_FOUND). move() re-checks the unit
 * cap on the real balance inside its transaction, so the client's max is a
 * convenience, never the control.
 */

const { createWmsError } = require('./ledger');
const identity = require('./identity');
const ledgerDb = require('./ledger-db');
const { MOVEMENT_TYPES, STOCK_BUCKETS } = require('./constants');

function derivedPage(sql, params, connect) {
    return (async () => {
        const client = await connect();
        try {
            const res = await client.query(sql, params);
            return (res.rows || []).map(toDerivedRow);
        } finally {
            client.release();
        }
    })();
}

function toDerivedRow(row) {
    return {
        skuKey: row.sku_key,
        productName: row.product_name,
        size: row.size,
        locationId: Number(row.location_id),
        locationCode: row.location_code,
        locationKind: row.location_kind,
        qty: Number(row.qty),
        updatedAt: row.updated_at
    };
}

/** Rows in one bucket with stock, newest-touched first, capped. */
async function listBucket(dbPool, bucket, { limit = 100 } = {}) {
    if (!Object.values(STOCK_BUCKETS).includes(bucket)) {
        throw createWmsError('WMS_INVALID_BUCKET', 'Unknown stock bucket.', 422);
    }
    const cap = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const sql = `
        SELECT b.sku_key, b.location_id, b.qty, b.updated_at,
               i.product_name, i.size, l.code AS location_code, l.kind AS location_kind
          FROM wms_stock_balances b
          JOIN wms_locations l ON l.id = b.location_id
          JOIN manual_inventory i ON i.sku_key = b.sku_key
         WHERE b.bucket = $1 AND b.qty > 0
         ORDER BY b.updated_at DESC, b.sku_key ASC
         LIMIT $2`;
    return derivedPage(sql, [bucket, cap], () => dbPool.connect());
}

const listQcHold = (dbPool, opts) => listBucket(dbPool, STOCK_BUCKETS.QC_HOLD, opts);
const listDamaged = (dbPool, opts) => listBucket(dbPool, STOCK_BUCKETS.DAMAGED, opts);

/**
 * Pass or fail a QC unit.
 *  Pass: QCHold@location → Sellable@putAway (put-away shelf must be Storage).
 *  Fail: QCHold@location → Damaged@destination (defaults to the Damaged area),
 *        notes required — "What is wrong with it".
 */
async function decide(dbPool, { skuKey, location, decision, qty, putAway, destination, notes = '', actor = 'system', actorRole = null, idempotencyKey = null, ip = null } = {}) {
    const key = identity.normalizeSkuKey(skuKey);
    const q = Number(qty);
    if (!Number.isSafeInteger(q) || q <= 0) throw createWmsError('WMS_INVALID_QTY', 'QC quantity must be a whole number above zero.', 422);

    const client0 = await dbPool.connect();
    let fromLoc;
    try {
        fromLoc = await identity.resolveLocationId(client0, location);
    } finally {
        client0.release();
    }

    const cleanNotes = typeof notes === 'string' ? notes.trim() : '';

    if (decision === 'Pass') {
        if (!putAway || typeof putAway !== 'string') {
            throw createWmsError('WMS_INVALID_PUTAWAY', 'A QC pass must name the Storage shelf the unit goes back to.', 422);
        }
        const toClient = await dbPool.connect();
        let put;
        try {
            put = await identity.resolveLocationId(toClient, putAway);
        } finally {
            toClient.release();
        }
        if (put.kind !== 'Storage') {
            throw createWmsError('WMS_INVALID_PUTAWAY', 'Put-away shelf must be a Storage location.', 422);
        }
        return ledgerDb.move(dbPool, {
            skuKey: key, type: MOVEMENT_TYPES.QC_PASS, qty: q,
            from: { location: fromLoc.id, bucket: STOCK_BUCKETS.QC_HOLD },
            to: { location: put.id, bucket: STOCK_BUCKETS.SELLABLE },
            refType: 'QC', ref: `QC-PASS:${key}`, reason: cleanNotes || 'QC pass',
            actor, actorRole, idempotencyKey, ip
        });
    }

    if (decision === 'Fail') {
        if (!cleanNotes) throw createWmsError('WMS_QC_NOTES_REQUIRED', 'Notes are required when QC fails.', 422);
        const destClient = await dbPool.connect();
        let dest;
        try {
            dest = await identity.resolveLocationId(destClient, destination || 'DAMAGED');
        } finally {
            destClient.release();
        }
        return ledgerDb.move(dbPool, {
            skuKey: key, type: MOVEMENT_TYPES.QC_FAIL, qty: q,
            from: { location: fromLoc.id, bucket: STOCK_BUCKETS.QC_HOLD },
            to: { location: dest.id, bucket: STOCK_BUCKETS.DAMAGED },
            refType: 'QC', ref: `QC-FAIL:${key}`, reason: cleanNotes,
            actor, actorRole, idempotencyKey, ip
        });
    }

    throw createWmsError('WMS_INVALID_QC_DECISION', 'Choose Pass or Fail.', 422);
}

/** WRITE_OFF: Damaged → outside. Units capped at the Damaged balance by move(). */
async function writeOff(dbPool, { skuKey, location, qty, reason, actor = 'system', actorRole = null, idempotencyKey = null, ip = null } = {}) {
    const key = identity.normalizeSkuKey(skuKey);
    const q = Number(qty);
    if (!Number.isSafeInteger(q) || q <= 0) throw createWmsError('WMS_INVALID_QTY', 'Write-off quantity must be a whole number above zero.', 422);
    const cleanReason = typeof reason === 'string' ? reason.trim() : '';
    if (!cleanReason) throw createWmsError('WMS_REASON_REQUIRED', 'A reason/reference is required to write stock off.', 422);
    const client = await dbPool.connect();
    let loc;
    try { loc = await identity.resolveLocationId(client, location); } finally { client.release(); }
    return ledgerDb.move(dbPool, {
        skuKey: key, type: MOVEMENT_TYPES.WRITE_OFF, qty: q,
        from: { location: loc.id, bucket: STOCK_BUCKETS.DAMAGED }, to: null,
        refType: 'WriteOff', ref: loc.code, reason: cleanReason,
        actor, actorRole, idempotencyKey, ip
    });
}

/**
 * RETURN_TO_MANUFACTURER: Damaged → outside, or Sellable → outside capped at
 * available (move() enforces the available cap for the Sellable origin, §5.3).
 */
async function returnToManufacturer(dbPool, { skuKey, location, bucket = STOCK_BUCKETS.DAMAGED, qty, reason, actor = 'system', actorRole = null, idempotencyKey = null, ip = null } = {}) {
    const key = identity.normalizeSkuKey(skuKey);
    const q = Number(qty);
    if (!Number.isSafeInteger(q) || q <= 0) throw createWmsError('WMS_INVALID_QTY', 'Return quantity must be a whole number above zero.', 422);
    if (bucket !== STOCK_BUCKETS.DAMAGED && bucket !== STOCK_BUCKETS.SELLABLE) {
        throw createWmsError('WMS_INVALID_BUCKET', 'Return to manufacturer leaves Damaged or Sellable stock.', 422);
    }
    const cleanReason = typeof reason === 'string' ? reason.trim() : '';
    if (!cleanReason) throw createWmsError('WMS_REASON_REQUIRED', 'A reason/reference is required to return to a manufacturer.', 422);
    const client = await dbPool.connect();
    let loc;
    try { loc = await identity.resolveLocationId(client, location); } finally { client.release(); }
    return ledgerDb.move(dbPool, {
        skuKey: key, type: MOVEMENT_TYPES.RETURN_TO_MANUFACTURER, qty: q,
        from: { location: loc.id, bucket }, to: null,
        refType: 'RTM', ref: loc.code, reason: cleanReason,
        actor, actorRole, idempotencyKey, ip
    });
}

/** DAMAGE_FOUND: Sellable@shelf → Damaged@destination. Raised from the Damaged tab. */
async function markDamaged(dbPool, { skuKey, location, qty, destination, what, actor = 'system', actorRole = null, idempotencyKey = null, ip = null } = {}) {
    const key = identity.normalizeSkuKey(skuKey);
    const q = Number(qty);
    if (!Number.isSafeInteger(q) || q <= 0) throw createWmsError('WMS_INVALID_QTY', 'Damage quantity must be a whole number above zero.', 422);
    const cleanWhat = typeof what === 'string' ? what.trim() : '';
    if (!cleanWhat) throw createWmsError('WMS_REASON_REQUIRED', 'Say what is wrong with the unit.', 422);
    const src = await (async () => { const c = await dbPool.connect(); try { return await identity.resolveLocationId(c, location); } finally { c.release(); } })();
    const dst = await (async () => { const c = await dbPool.connect(); try { return await identity.resolveLocationId(c, destination || 'DAMAGED'); } finally { c.release(); } })();
    return ledgerDb.move(dbPool, {
        skuKey: key, type: MOVEMENT_TYPES.DAMAGE_FOUND, qty: q,
        from: { location: src.id, bucket: STOCK_BUCKETS.SELLABLE },
        to: { location: dst.id, bucket: STOCK_BUCKETS.DAMAGED },
        refType: 'Damage', ref: src.code, reason: cleanWhat,
        actor, actorRole, idempotencyKey, ip
    });
}

module.exports = {
    listQcHold,
    listDamaged,
    listBucket,
    decide,
    writeOff,
    returnToManufacturer,
    markDamaged
};
