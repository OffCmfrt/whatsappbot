
'use strict';

/**
 * WMS Phase 1 — reservations and the order/reservation lifecycle.
 *
 * Reservations are NOT a stock bucket. Four buckets hold physical units;
 * a reservation is a promise about a Sellable unit.
 *
 * THE LIFECYCLE (as approved)
 *   order created        → reservation Active      (no bucket moves)
 *   PACK_START           → reservation Closed('Packing started')
 *                          and units move Sellable → Packing
 *   PACK_COMPLETE        → units leave the building (Packing → outside)
 *   cancelled before packing → reservation Closed('Order cancelled'), no bucket moves
 *   packing aborted      → PACK_ABORT Packing → Sellable, back on the exact shelf
 *
 * WHY CLOSING THE RESERVATION AT PACK_START IS NOT A DOUBLE COUNT
 *   available = Sellable − Reserved
 *   before pack:  S − R
 *   after pack:  (S − q) − (R − q) = S − R      ← unchanged
 * The units were held out of Available by the reservation, and are now held out
 * of Available by having left the Sellable bucket. One mechanism hands over to
 * the other; nothing is subtracted twice. Anyone tempted to also decrement
 * Sellable "for the pack" would create exactly the double-count this project
 * exists to avoid. Covered by test/wms-reservations-db.test.js.
 *
 * Legacy compatibility: src/services/shoppersInventoryService.js decrements
 * manual_inventory.quantity at ORDER CREATION. Until the separately approved
 * cutover, that legacy decrement must not be mirrored by a reservation, or an
 * order would be held twice. See docs/WMS_PHASE1_BASELINE.md.
 */

const { STOCK_BUCKETS } = require('./constants');
const { createWmsError } = require('./ledger');
const {
    RESERVATION_STATES,
    RESERVATION_REASONS,
    validateReservation,
    closeReservation
} = require('./reservations');
const { allocatePicks } = require('./picking');
const identity = require('./identity');
const ledgerDb = require('./ledger-db');
const {
    withTransaction,
    advisoryLockSku,
    lockInventoryRow,
    isUniqueViolation,
    toWmsError
} = require('./wmsDb');

function requireActor(actor) {
    return String(actor || 'system').slice(0, 120);
}

/** Total of one bucket for one SKU, summed across shelves. */
async function bucketTotal(client, skuKey, bucket) {
    const res = await client.query(
        'SELECT COALESCE(SUM(qty), 0)::int AS qty FROM wms_stock_balances WHERE sku_key = $1 AND bucket = $2',
        [skuKey, bucket]
    );
    return Number(res.rows?.[0]?.qty || 0);
}

/** Active reserved units for one SKU, straight from the table. */
async function activeReservedForSku(client, skuKey) {
    const res = await client.query(
        "SELECT COALESCE(SUM(qty), 0)::int AS qty FROM wms_reservations WHERE sku_key = $1 AND state = 'Active'",
        [skuKey]
    );
    return Number(res.rows?.[0]?.qty || 0);
}

// ── order created → reserve ────────────────────────────────────────────────

/**
 * Reserve one order's lines. Every line is checked before any line is written,
 * so a short order holds nothing and no rollback dance is needed.
 * Idempotent per (order, sku): replaying the same order returns the existing
 * reservation instead of stacking a second one.
 */
async function reserveOrder(dbPool, { orderRef, source = null, items = [], actor = 'system' }) {
    if (!Array.isArray(items) || !items.length) {
        throw createWmsError('WMS_NO_LINES', 'At least one order line is required.', 422);
    }
    const normalised = items.map((item) => ({
        skuKey: identity.normalizeSkuKey(item.skuKey),
        qty: item.qty
    }));
    const keys = [...new Set(normalised.map((i) => i.skuKey))];

    return withTransaction(dbPool, async (client) => {
        const order = await identity.ensureOrderRef(client, orderRef, source);

        for (const key of keys) {
            await advisoryLockSku(client, key);
        }
        for (const key of keys) {
            await lockInventoryRow(client, key);
        }

        // pass 1 — validate everything
        const checks = [];
        for (const line of normalised) {
            const sellable = await bucketTotal(client, line.skuKey, STOCK_BUCKETS.SELLABLE);
            const reserved = await activeReservedForSku(client, line.skuKey);
            const skuId = await identity.resolveSkuId(client, line.skuKey);
            checks.push({ line, skuId, availableQty: Math.max(sellable - reserved, 0) });
        }
        for (const check of checks) {
            // Reuses the tested module: throws WMS_SHORT_STOCK 409 when short.
            validateReservation({
                orderId: order.id,
                skuId: check.skuId,
                qty: check.line.qty,
                availableQty: check.availableQty
            });
        }

        // pass 2 — write
        const created = [];
        for (const check of checks) {
            const res = await client.query(
                `INSERT INTO wms_reservations (sku_key, sku_id, order_id, qty, state)
                 VALUES ($1, $2, $3, $4, 'Active')
                 ON CONFLICT (order_id, sku_key) WHERE state = 'Active' DO NOTHING
                 RETURNING id`,
                [check.line.skuKey, check.skuId, order.id, check.line.qty]
            );
            if (res.rows?.length) {
                created.push({
                    reservationId: Number(res.rows[0].id),
                    skuKey: check.line.skuKey,
                    qty: check.line.qty,
                    state: RESERVATION_STATES.ACTIVE
                });
                continue;
            }
            const existing = await client.query(
                `SELECT id, qty FROM wms_reservations
                  WHERE order_id = $1 AND sku_key = $2 AND state = 'Active'`,
                [order.id, check.line.skuKey]
            );
            const row = existing.rows?.[0];
            if (!row) throw createWmsError('WMS_RESERVATION_FAILED', 'Reservation could not be created or read back.', 500);
            created.push({
                reservationId: Number(row.id),
                skuKey: check.line.skuKey,
                qty: Number(row.qty),
                state: RESERVATION_STATES.ACTIVE,
                replayed: true
            });
        }

        await ledgerDb.writeAudit(client, {
            actor,
            action: 'wms.reservation.create',
            entity: 'reservation',
            entityKey: order.ref,
            detail: JSON.stringify(created)
        });

        return { orderRef: order.ref, reserved: created.filter((c) => !c.replayed).length, replayed: created.filter((c) => c.replayed).length, lines: created };
    }).catch((err) => {
        throw toWmsError(err, 'Reservation rejected');
    });
}

// ── the closing primitive ──────────────────────────────────────────────────

async function closeActiveReservation(client, { orderId, skuKey, reason, closedAt }) {
    const res = await client.query(
        `SELECT id, qty, state, order_id, sku_key FROM wms_reservations
          WHERE order_id = $1 AND sku_key = $2 AND state = 'Active'`,
        [orderId, skuKey]
    );
    const row = res.rows?.[0];
    if (!row) return null;
    // Reuse the tested module so an already-closed row can never be re-closed.
    closeReservation(
        { state: row.state },
        reason,
        closedAt instanceof Date ? closedAt : new Date()
    );
    await client.query(
        `UPDATE wms_reservations
            SET state = 'Closed', closed_at = $2, close_reason = $3, updated_at = CURRENT_TIMESTAMP
          WHERE id = $1 AND state = 'Active'`,
        [Number(row.id), closedAt || new Date(), reason]
    );
    return { reservationId: Number(row.id), qty: Number(row.qty) };
}

// ── PACK_START: consume the reservation and move the buckets ───────────────

/**
 * Start packing one order line.
 *
 * Shelf choice comes from the tested picking module — it picks from the shelves
 * holding the most Sellable stock first — and one PACK_START movement is
 * recorded per source shelf, which is what makes an exact abort possible later
 * without a separate picks table.
 */
async function startPacking(dbPool, {
    orderRef,
    skuKey,
    qty,
    packingLocationCode = 'PACK-1',
    actor = 'system',
    reason = null,
    idempotencyKey = null
}) {
    const key = identity.normalizeSkuKey(skuKey);
    const packingCode = identity.normalizeLocationCode(packingLocationCode);

    return withTransaction(dbPool, async (client) => {
        const orderId = await identity.lookupOrderRef(client, orderRef);
        if (!orderId) {
            throw createWmsError('WMS_UNKNOWN_ORDER', `Order "${orderRef}" has no WMS reservation record.`, 404);
        }
        await advisoryLockSku(client, key);
        const invRow = await lockInventoryRow(client, key);

        const packingLocation = await identity.resolveLocationId(client, packingCode);
        const skuId = Number(invRow.id);

        const shelvesRes = await client.query(
            `SELECT b.location_id, l.code, b.qty
               FROM wms_stock_balances b
               JOIN wms_locations l ON l.id = b.location_id
              WHERE b.sku_key = $1 AND b.bucket = $2 AND b.qty > 0 AND l.status = 'Active'
              ORDER BY b.qty DESC, l.code ASC`,
            [key, STOCK_BUCKETS.SELLABLE]
        );
        // picking.js expects locationId as a string and quantity as an integer.
        const shelves = (shelvesRes.rows || []).map((row) => ({
            locationId: String(row.code),
            quantity: Number(row.qty)
        }));

        let picks;
        try {
            picks = allocatePicks(qty, shelves);
        } catch (err) {
            throw createWmsError(
                'WMS_SHORT_STOCK',
                `Only ${shelves.reduce((t, s) => t + s.quantity, 0)} unit(s) on the shelves for ${key}. Raise a stock exception.`,
                409
            );
        }

        const movementNos = [];
        for (const pick of picks) {
            const location = await identity.resolveLocationId(client, pick.locationId);
            // moveOnClient, NOT move(): this transaction already holds the advisory
            // lock and the inventory row lock, and the reservation close below must
            // commit or roll back together with these movements.
            const moved = await ledgerDb.moveOnClient(client, {
                skuKey: key,
                type: 'PACK_START',
                qty: pick.qty,
                from: { location: location.id, bucket: STOCK_BUCKETS.SELLABLE },
                to: { location: packingLocation.id, bucket: STOCK_BUCKETS.PACKING },
                refType: 'Order',
                ref: String(orderRef).slice(0, 160),
                reason: reason || `Packing started for ${orderRef}`,
                actor,
                inventoryRow: invRow,
                idempotencyKey: idempotencyKey
                    ? `${idempotencyKey}:${location.code}`
                    : `packstart:${orderId}:${key}:${location.code}`
            });
            movementNos.push({ no: moved.movement.no, shelf: location.code, qty: pick.qty, replayed: moved.replayed });
        }

        const closed = await closeActiveReservation(client, {
            orderId,
            skuKey: key,
            reason: RESERVATION_REASONS.PACKING_STARTED,
            closedAt: new Date()
        });

        await ledgerDb.writeAudit(client, {
            actor,
            action: 'wms.packing.start',
            entity: 'order',
            entityKey: String(orderRef).slice(0, 160),
            detail: JSON.stringify({ skuKey: key, qty, picks, movementNos, reservationId: closed?.reservationId || null })
        });

        return {
            skuKey: key,
            qty,
            picks: picks.map((p) => ({ locationCode: p.locationId, qty: p.qty })),
            movements: movementNos,
            reservationClosed: Boolean(closed),
            reservedQtyReleased: closed ? closed.qty : 0,
            skuId
        };
    }).catch((err) => {
        if (err && err.code && String(err.code).startsWith('WMS_')) throw err;
        throw toWmsError(err, 'Packing start rejected');
    });
}

// ── PACK_COMPLETE: the units leave the building ────────────────────────────

async function completePacking(dbPool, {
    orderRef,
    skuKey,
    qty,
    packingLocationCode = 'PACK-1',
    actor = 'system',
    idempotencyKey = null
}) {
    const key = identity.normalizeSkuKey(skuKey);
    const packingLocation = identity.normalizeLocationCode(packingLocationCode);
    const result = await ledgerDb.move(dbPool, {
        skuKey: key,
        type: 'PACK_COMPLETE',
        qty,
        from: { location: packingLocation, bucket: STOCK_BUCKETS.PACKING },
        to: null,
        refType: 'Order',
        ref: String(orderRef).slice(0, 160),
        reason: `Packed and shipped for ${orderRef}`,
        actor,
        idempotencyKey: idempotencyKey || `packcomplete:${orderRef}:${key}`
    });
    return { skuKey: key, qty, movementNo: result.movement.no, replayed: result.replayed };
}

/**
 * Abort packing: walk this order's PACK_START movements in reverse and put each
 * quantity back on the exact shelf it came from. No new allocation maths, so a
 * unit that came from R02-S04 never ends up on R01-S01.
 */
async function abortPacking(dbPool, { orderRef, skuKey = null, actor = 'system', reason = 'Packing aborted' }) {
    const key = skuKey ? identity.normalizeSkuKey(skuKey) : null;
    const ref = String(orderRef).slice(0, 160);

    return withTransaction(dbPool, async (client) => {
        // 1. The PACK_START rows for this order that neither shipped nor were
        //    already reversed. to_location is selected because it is the shelf the
        //    units must go back to; an earlier draft omitted it and could not work.
        const startsRes = await client.query(
            `SELECT s.id, s.sku_key, s.qty, s.from_location, s.to_location, s.at
               FROM wms_movements s
              WHERE s.type = 'PACK_START' AND s.ref = $1
                AND ($2::text IS NULL OR s.sku_key = $2)
                AND NOT EXISTS (
                    SELECT 1 FROM wms_movements a
                     WHERE a.type IN ('PACK_COMPLETE', 'PACK_ABORT')
                       AND a.ref = s.ref
                       AND a.sku_key = s.sku_key
                       AND a.at >= s.at
                       AND (a.type = 'PACK_COMPLETE'
                            OR (a.type = 'PACK_ABORT' AND a.to_location = s.from_location))
                )
              ORDER BY s.at DESC, s.id DESC`,
            [ref, key]
        );
        const starts = startsRes.rows || [];

        // 2. Lock every SKU involved, sorted, then hold them for the whole
        //    reversal: one connection, one transaction, deadlock-safe.
        const keys = [...new Set(starts.map((s) => s.sku_key))].sort();
        for (const k of keys) await advisoryLockSku(client, k);
        const invRows = {};
        for (const k of keys) invRows[k] = await lockInventoryRow(client, k);

        // 3. Reverse each recorded pick. No re-allocation maths, so a unit that
        //    came from R02-S04 never ends up on R01-S01.
        const aborted = [];
        for (const start of starts) {
            const result = await ledgerDb.moveOnClient(client, {
                skuKey: start.sku_key,
                type: 'PACK_ABORT',
                qty: Number(start.qty),
                from: { location: Number(start.to_location), bucket: STOCK_BUCKETS.PACKING },
                to: { location: Number(start.from_location), bucket: STOCK_BUCKETS.SELLABLE },
                refType: 'Order',
                ref,
                reason,
                actor,
                inventoryRow: invRows[start.sku_key],
                idempotencyKey: `packabort:${start.id}`
            });
            aborted.push({
                skuKey: start.sku_key,
                qty: Number(start.qty),
                movementNo: result.movement.no,
                fromLocationId: Number(start.to_location),
                toLocationId: Number(start.from_location),
                replayed: result.replayed
            });
        }

        // 4. Reservations.
        //      nothing packed yet → release the promise, move no stock;
        //      units returned   → the order still owes the customer, so its claim
        //      on Sellable must come back or those units sell twice. The partial
        //      unique index makes the restore idempotent, and a replayed movement
        //      contributes no quantity, so a double abort cannot stack reservations.
        const orderId = await identity.lookupOrderRef(client, orderRef);
        let released = 0;
        let restored = 0;
        if (orderId) {
            if (!aborted.length) {
                const rel = await client.query(
                    `UPDATE wms_reservations
                        SET state = 'Closed', closed_at = CURRENT_TIMESTAMP,
                            close_reason = $3, updated_at = CURRENT_TIMESTAMP
                      WHERE order_id = $1 AND state = 'Active' AND ($2::text IS NULL OR sku_key = $2)
                      RETURNING id`,
                    [orderId, key, RESERVATION_REASONS.PACKING_ABORTED]
                );
                released = (rel.rows || []).length;
            } else {
                const perSku = new Map();
                for (const a of aborted) {
                    if (!a.replayed) perSku.set(a.skuKey, (perSku.get(a.skuKey) || 0) + a.qty);
                }
                for (const [k, qty] of [...perSku.entries()].sort()) {
                    const re = await client.query(
                        `INSERT INTO wms_reservations (sku_key, sku_id, order_id, qty, state)
                         VALUES ($1, $2, $3, $4, 'Active')
                         ON CONFLICT (order_id, sku_key) WHERE state = 'Active' DO NOTHING
                         RETURNING id`,
                        [k, Number(invRows[k].id), orderId, qty]
                    );
                    restored += (re.rows || []).length;
                }
            }

            await ledgerDb.writeAudit(client, {
                actor,
                action: 'wms.packing.abort',
                entity: 'order',
                entityKey: ref,
                detail: JSON.stringify({
                    skuKey: key,
                    unitsReturned: aborted.reduce((t, a) => t + a.qty, 0),
                    movements: aborted.map((a) => a.movementNo),
                    reservationsReleased: released,
                    reservationsRestored: restored
                })
            });
        }

        return {
            orderRef: ref,
            unitsReturned: aborted.reduce((t, a) => t + a.qty, 0),
            movements: aborted,
            reservationsReleased: released,
            reservationsRestored: restored
        };
    }).catch((err) => {
        if (err && err.code && String(err.code).startsWith('WMS_')) throw err;
        throw toWmsError(err, 'Packing abort rejected');
    });
}

// ── cancellation ───────────────────────────────────────────────────────────

/** Cancel before packing: release the promise, move no stock. */
async function cancelOrder(dbPool, { orderRef, skuKey = null, actor = 'system' }) {
    const key = skuKey ? identity.normalizeSkuKey(skuKey) : null;
    return withTransaction(dbPool, async (client) => {
        const orderId = await identity.lookupOrderRef(client, orderRef);
        if (!orderId) {
            throw createWmsError('WMS_UNKNOWN_ORDER', `Order "${orderRef}" has no WMS reservation record.`, 404);
        }
        const res = await client.query(
            `UPDATE wms_reservations
                SET state = 'Closed', closed_at = CURRENT_TIMESTAMP,
                    close_reason = $3, updated_at = CURRENT_TIMESTAMP
              WHERE order_id = $1 AND state = 'Active' AND ($2::text IS NULL OR sku_key = $2)
              RETURNING id, sku_key, qty`,
            [orderId, key, RESERVATION_REASONS.ORDER_CANCELLED]
        );
        const closed = res.rows || [];
        await ledgerDb.writeAudit(client, {
            actor,
            action: 'wms.reservation.release',
            entity: 'order',
            entityKey: String(orderRef).slice(0, 160),
            detail: JSON.stringify(closed.map((r) => ({ skuKey: r.sku_key, qty: Number(r.qty) })))
        });
        return { orderRef: String(orderRef), released: closed.length, units: closed.reduce((t, r) => t + Number(r.qty), 0) };
    }).catch((err) => {
        if (isUniqueViolation(err)) return { orderRef: String(orderRef), released: 0 };
        throw toWmsError(err, 'Cancellation rejected');
    });
}

/** Everything currently held for one SKU — the `reserved` term of the formula. */
async function listActiveReservations(dbPool, skuKey) {
    const key = identity.normalizeSkuKey(skuKey);
    const client = await dbPool.connect();
    try {
        const res = await client.query(
            `SELECT r.id, r.qty, r.created_at, o.ref AS order_ref, o.source
               FROM wms_reservations r
               JOIN wms_order_refs o ON o.id = r.order_id
              WHERE r.sku_key = $1 AND r.state = 'Active'
              ORDER BY r.created_at ASC`,
            [key]
        );
        return (res.rows || []).map((row) => ({
            reservationId: Number(row.id),
            orderRef: row.order_ref,
            source: row.source,
            qty: Number(row.qty),
            createdAt: row.created_at
        }));
    } finally {
        client.release();
    }
}

module.exports = {
    RESERVATION_STATES,
    RESERVATION_REASONS,
    bucketTotal,
    activeReservedForSku,
    reserveOrder,
    startPacking,
    completePacking,
    abortPacking,
    cancelOrder,
    listActiveReservations,
    closeActiveReservation
};
