
'use strict';

/**
 * WMS Phase 1 — persistent ledger.
 *
 * This file does NOT reimplement any stock rule. The rules live in the modules
 * that already shipped with 265 passing tests and are called from here:
 *
 *   constants.js    → STOCK_BUCKETS, MOVEMENT_TYPES, RULES, isLegalTransition
 *   ledger.js       → validateMovement   (legality + shape)
 *                   → applyBalanceDeltas (short-stock guard with a readable message)
 *   calculations.js → calculateStockFromBuckets (the mandated formulas)
 *
 * What is added is only what an in-memory map cannot give the business:
 * persistence, one-transaction atomicity, real locking, idempotency, and
 * append-only history.
 *
 * TWO ENTRY POINTS, ONE BODY
 *   move(dbPool, input)        owns a transaction + the SKU locks
 *   moveOnClient(client, …)    assumes the caller already owns both
 *
 * The second exists so a multi-line pack can write several movements and its
 * reservation close on ONE connection in ONE transaction. Composing `move()`
 * calls inside an outer transaction would take a second pool slot and break
 * atomicity, which is exactly the failure this project must not ship.
 *
 * INVARIANT MAP
 *   2 no movement is edited or deleted → trg_wms_movements_append_only
 *   3 a departure can never exceed what the bucket holds
 *                                        → JS pre-check + DB guard clause
 *   4 reconcile reports every drift     → reconcile.js
 *   5 movement and balance write share a transaction → withTransaction
 */

const {
    STOCK_BUCKETS,
    VALID_MOVEMENT_TYPES
} = require('./constants');
const {
    createWmsError,
    validateMovement,
    applyBalanceDeltas
} = require('./ledger');
const { calculateStockFromBuckets } = require('./calculations');
const identity = require('./identity');
const {
    withTransaction,
    advisoryLockSku,
    lockInventoryRow,
    toWmsError
} = require('./wmsDb');

const bucketKey = (locationId, bucket) => `${locationId}|${bucket}`;

// ── input normalisation ────────────────────────────────────────────────────

function normaliseSide(side, label) {
    if (side === null || side === undefined) return { location: null, bucket: null };
    if (typeof side !== 'object') {
        throw createWmsError('WMS_ILLEGAL_MOVE', `${label} must be an object with a location and a bucket.`, 422);
    }
    const rawBucket = side.bucket === undefined ? null : side.bucket;
    const rawLocation = side.location !== undefined ? side.location : side.locationId;
    const bucket = rawBucket === '' ? null : rawBucket;
    const location = (rawLocation === null || rawLocation === undefined || rawLocation === '') ? null : rawLocation;

    if (bucket === null && location !== null) {
        throw createWmsError('WMS_ILLEGAL_MOVE', `${label} has a location without a stock bucket.`, 422);
    }
    if (bucket !== null && location === null) {
        throw createWmsError('WMS_ILLEGAL_MOVE', `${label} has a stock bucket without a location.`, 422);
    }
    return { location, bucket };
}

/** Accepts an integer id or a location code; returns { id, code }. */
async function resolveLocation(client, location) {
    // §7 audit finding 8: a stock movement takes a FOR SHARE row lock on the
    // location and re-checks its status under that lock. setLocationStatus locks
    // the same row EXCLUSIVELY when deactivating, so the two serialise: a movement
    // that reads Active cannot have the location deactivated underneath it, and a
    // deactivation cannot pass while a movement is mid-flight. FOR SHARE (not FOR
    // UPDATE) so two concurrent movements touching the same location never deadlock
    // (SHARE is compatible with SHARE); only a SHARE-vs-exclusive deactivation
    // blocks. This is the missing half of "a location cannot both deactivate and
    // receive stock at once" — the earlier "SKU row lock guarantees it" reasoning was
    // wrong because the location lives on a different table.
    if (typeof location === 'number' || /^\d+$/.test(String(location))) {
        const res = await client.query(
            'SELECT id, code, status FROM wms_locations WHERE id = $1 FOR SHARE',
            [Number(location)]
        );
        const row = res.rows && res.rows[0];
        if (!row) {
            throw createWmsError('WMS_UNKNOWN_LOCATION', `Location id ${location} does not exist.`, 404);
        }
        if (row.status !== 'Active') {
            throw createWmsError('WMS_LOCATION_INACTIVE', `Location "${row.code}" is not active.`, 409);
        }
        return { id: Number(row.id), code: row.code };
    }
    const normalized = identity.normalizeLocationCode(location);
    const found = await client.query(
        'SELECT id, code, status FROM wms_locations WHERE code = $1 FOR SHARE', [normalized]);
    const frow = found.rows && found.rows[0];
    if (!frow) {
        throw createWmsError('WMS_UNKNOWN_LOCATION', `Location "${normalized}" does not exist.`, 404);
    }
    if (frow.status !== 'Active') {
        throw createWmsError('WMS_LOCATION_INACTIVE', `Location "${normalized}" is not active.`, 409);
    }
    return { id: Number(frow.id), code: frow.code };
}

function validateShape({ type, qty, idempotencyKey }) {
    if (!VALID_MOVEMENT_TYPES.includes(type)) {
        throw createWmsError('WMS_ILLEGAL_MOVE', 'Unknown stock movement type.', 422);
    }
    if (!Number.isSafeInteger(qty) || qty <= 0) {
        throw createWmsError('WMS_INVALID_QTY', 'Quantity must be a whole number above zero.');
    }
    if (idempotencyKey !== null && idempotencyKey !== undefined
        && (typeof idempotencyKey !== 'string' || !idempotencyKey.trim())) {
        throw createWmsError('WMS_INVALID_IDEMPOTENCY_KEY', 'Idempotency key must be a non-empty string.', 422);
    }
}

// ── balance and movement writes ────────────────────────────────────────────

async function readBalances(client, skuKey) {
    const res = await client.query(
        'SELECT location_id, bucket, qty FROM wms_stock_balances WHERE sku_key = $1',
        [skuKey]
    );
    const balances = {};
    const byLocation = [];
    for (const row of res.rows || []) {
        balances[bucketKey(Number(row.location_id), row.bucket)] = Number(row.qty);
        byLocation.push({
            locationId: Number(row.location_id),
            bucket: row.bucket,
            qty: Number(row.qty)
        });
    }
    return { balances, byLocation };
}

/**
 * Apply one bucket delta atomically.
 *
 * The upsert writes the DELTA, not a computed absolute number, so the database
 * is the last word. The WHERE guard turns a negative result into a zero-row
 * update, which is how it becomes a clean 409 rather than a constraint blow-up.
 */
async function applyBalanceDelta(client, { skuKey, locationId, bucket, delta, nowIso }) {
    if (delta >= 0) {
        // Additive upsert is safe: the INSERT candidate carries a non-negative
        // qty, so the table's CHECK (qty >= 0) is satisfied on both branches.
        const res = await client.query(
            `INSERT INTO wms_stock_balances (sku_key, location_id, bucket, qty, updated_at)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (sku_key, location_id, bucket)
             DO UPDATE SET qty = wms_stock_balances.qty + EXCLUDED.qty,
                           updated_at = EXCLUDED.updated_at
             RETURNING qty`,
            [skuKey, locationId, bucket, delta, nowIso]
        );
        const row = res.rows && res.rows[0];
        if (row) return Number(row.qty);
    } else {
        // A removal must NEVER feed a negative qty into the INSERT candidate.
        // PostgreSQL validates the target's CHECK (qty >= 0) against the raw
        // EXCLUDED row *before* ON CONFLICT DO UPDATE merges it with the
        // existing balance, so the additive upsert shape blows up with a bogus
        // constraint violation on every legitimate removal (pack start,
        // transfer-out, dispatch, decrease-adjustment) even when the bucket
        // holds plenty of stock. A guarded UPDATE keeps the row locked, applies
        // the delta against the true current qty, and returns zero rows exactly
        // when the bucket is short - which becomes the clean 409 below.
        const res = await client.query(
            `UPDATE wms_stock_balances
                SET qty = qty + $4, updated_at = $5
              WHERE sku_key = $1 AND location_id = $2 AND bucket = $3
                AND qty + $4 >= 0
              RETURNING qty`,
            [skuKey, locationId, bucket, delta, nowIso]
        );
        const row = res.rows && res.rows[0];
        if (row) return Number(row.qty);
    }

    const current = await client.query(
        'SELECT qty FROM wms_stock_balances WHERE sku_key = $1 AND location_id = $2 AND bucket = $3',
        [skuKey, locationId, bucket]
    );
    const held = current.rows && current.rows[0] ? Number(current.rows[0].qty) : 0;
    throw createWmsError(
        'WMS_SHORT_STOCK',
        `${bucketKey(locationId, bucket)} holds only ${held} unit(s); cannot remove ${-delta}.`,
        409
    );
}

async function insertMovementRow(client, row) {
    const res = await client.query(
        `INSERT INTO wms_movements
            (type, sku_key, sku_id, qty, from_location, from_bucket, to_location, to_bucket,
             ref_type, ref, reason, actor, actor_role, session_id, idempotency_key, at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
         ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
         RETURNING id, no, at`,
        [
            row.type, row.sku_key, row.sku_id, row.qty,
            row.from_location, row.from_bucket, row.to_location, row.to_bucket,
            row.ref_type, row.ref, row.reason, row.actor, row.actor_role,
            row.session_id, row.idempotency_key, row.at
        ]
    );
    const inserted = res.rows && res.rows[0];
    if (inserted) {
        return { inserted: true, movement: { id: Number(inserted.id), no: Number(inserted.no), at: inserted.at } };
    }
    const existing = await client.query(
        'SELECT id, no, at FROM wms_movements WHERE idempotency_key = $1',
        [row.idempotency_key]
    );
    const prior = existing.rows && existing.rows[0];
    if (!prior) {
        // Reachable only if the key was taken and removed in the same instant.
        // Treat it as a conflict rather than silently claiming success.
        throw createWmsError('WMS_DUPLICATE', 'A duplicate movement was detected but could not be read back.', 409);
    }
    return { inserted: false, movement: { id: Number(prior.id), no: Number(prior.no), at: prior.at } };
}

async function writeAudit(client, { actor, role, action, entity, entityKey, detail, ip }) {
    await client.query(
        `INSERT INTO wms_audit (actor, role, action, entity, entity_key, detail, ip)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
            String(actor || 'system').slice(0, 120),
            role ? String(role).slice(0, 32) : null,
            String(action).slice(0, 64),
            entity ? String(entity).slice(0, 32) : null,
            entityKey !== undefined && entityKey !== null ? String(entityKey).slice(0, 160) : null,
            detail ? String(detail).slice(0, 2000) : null,
            ip ? String(ip).slice(0, 45) : null
        ]
    );
}

// ── the movement engine ────────────────────────────────────────────────────

/**
 * Record one governed movement on a client the caller already locked.
 * Requires an open transaction and, for this SKU, both the advisory key and the
 * manual_inventory row lock — that is what makes the balance read below stable.
 */
async function moveOnClient(client, input = {}) {
    const {
        skuKey,
        type,
        qty,
        from,
        to,
        refType = null,
        ref = null,
        reason = null,
        actor = 'system',
        actorRole = null,
        sessionId = null,
        idempotencyKey = null,
        ip = null,
        inventoryRow = null
    } = input;

    const key = identity.normalizeSkuKey(skuKey);
    validateShape({ type, qty, idempotencyKey });

    const fromSide = normaliseSide(from, 'from');
    const toSide = normaliseSide(to, 'to');

    // Replay fast path — checked before anything is written.
    if (idempotencyKey) {
        const seen = await client.query(
            'SELECT id, no, at FROM wms_movements WHERE idempotency_key = $1',
            [idempotencyKey]
        );
        const prior = seen.rows && seen.rows[0];
        if (prior) {
            const { balances } = await readBalances(client, key);
            return {
                replayed: true,
                movement: { id: Number(prior.id), no: Number(prior.no), at: prior.at },
                totals: balances,
                changed: []
            };
        }
    }

    // Each side is resolved exactly once, under a FOR SHARE lock (see §7 finding 8
    // in resolveLocation) so a concurrent deactivation cannot race the destination.
    const fromResolved = fromSide.location === null ? null : await resolveLocation(client, fromSide.location);
    const toResolved = toSide.location === null ? null : await resolveLocation(client, toSide.location);
    const fromLoc = fromResolved ? fromResolved.id : null;
    const fromCode = fromResolved ? fromResolved.code : null;
    const toLoc = toResolved ? toResolved.id : null;
    const toCode = toResolved ? toResolved.code : null;

    // 1. legality, from the tested rule table. Integer location ids are valid
    //    location identities for validateMovement.
    const movement = validateMovement({
        type,
        qty,
        fromLoc,
        fromBucket: fromSide.bucket,
        toLoc,
        toBucket: toSide.bucket
    });

    // 3a. readable short-stock message from the pure module, computed on the
    //     balances we are about to modify. The row lock makes this read stable.
    const { balances: before } = await readBalances(client, key);
    applyBalanceDeltas(before, movement);

    // 2. append-only history first: no balance moves without a row.
    const nowIso = new Date().toISOString();
    const invRow = inventoryRow || await lockInventoryRow(client, key);
    const { inserted, movement: storedRow } = await insertMovementRow(client, {
        type: movement.type,
        sku_key: key,
        sku_id: Number(invRow.id) || null,
        qty: movement.qty,
        from_location: movement.fromLoc,
        from_bucket: movement.fromBucket,
        to_location: movement.toLoc,
        to_bucket: movement.toBucket,
        ref_type: refType ? String(refType).slice(0, 24) : null,
        ref: ref !== null && ref !== undefined ? String(ref).slice(0, 160) : null,
        reason: reason ? String(reason).slice(0, 2000) : null,
        actor: String(actor).slice(0, 120),
        actor_role: actorRole ? String(actorRole).slice(0, 32) : null,
        session_id: Number.isSafeInteger(sessionId) ? sessionId : null,
        idempotency_key: idempotencyKey ? String(idempotencyKey).slice(0, 120) : null,
        at: nowIso
    });

    if (!inserted) {
        // Lost a race on the same key: the earlier transaction already moved the
        // balances, so applying them again would double-count.
        return { replayed: true, movement: storedRow, totals: before, changed: [] };
    }

    // 3b. the authoritative delta. Removals before additions, then by location,
    //     so the write order is deterministic.
    const deltas = [];
    if (movement.fromBucket !== null) {
        deltas.push({ locationId: movement.fromLoc, bucket: movement.fromBucket, delta: -movement.qty });
    }
    if (movement.toBucket !== null) {
        deltas.push({ locationId: movement.toLoc, bucket: movement.toBucket, delta: movement.qty });
    }
    deltas.sort((a, b) => a.delta - b.delta || a.locationId - b.locationId);

    const changed = [];
    for (const d of deltas) {
        const after = await applyBalanceDelta(client, {
            skuKey: key, locationId: d.locationId, bucket: d.bucket, delta: d.delta, nowIso
        });
        changed.push({ locationId: d.locationId, bucket: d.bucket, delta: d.delta, qty: after });
    }

    await writeAudit(client, {
        actor,
        role: actorRole,
        action: `wms.movement.${movement.type.toLowerCase()}`,
        entity: 'movement',
        entityKey: storedRow.no,
        detail: JSON.stringify({
            sku_key: key,
            qty: movement.qty,
            from: movement.fromBucket ? `${fromCode || movement.fromLoc}:${movement.fromBucket}` : null,
            to: movement.toBucket ? `${toCode || movement.toLoc}:${movement.toBucket}` : null,
            ref_type: refType,
            ref
        }),
        ip
    });

    const { balances: totals } = await readBalances(client, key);
    return { replayed: false, movement: storedRow, totals, changed };
}

/**
 * Public single-movement entry point: one transaction, one connection.
 *
 * @returns {Promise<{replayed:boolean, movement:{id:number,no:number}, totals:object, changed:object[]}>}
 */
async function move(dbPool, input = {}) {
    // Validate the shape BEFORE taking a connection and two locks. A rejected
    // request should cost nothing, and holding a lock while discovering the
    // payload was nonsense serialises real warehouse traffic against a typo.
    const key = identity.normalizeSkuKey(input.skuKey);
    validateShape({ type: input.type, qty: input.qty, idempotencyKey: input.idempotencyKey });
    normaliseSide(input.from, 'from');
    normaliseSide(input.to, 'to');

    return withTransaction(dbPool, async (client) => {
        await advisoryLockSku(client, key);
        const inventoryRow = await lockInventoryRow(client, key);
        return moveOnClient(client, { ...input, inventoryRow });
    }).catch((err) => {
        throw toWmsError(err, 'Movement rejected');
    });
}

/**
 * Several movements for several SKUs in one transaction.
 * SKUs are locked in sorted order so concurrent multi-line packs cannot
 * deadlock against each other.
 */
async function moveMany(dbPool, movements = [], { actor = 'system' } = {}) {
    if (!Array.isArray(movements) || !movements.length) {
        throw createWmsError('WMS_NO_MOVEMENTS', 'At least one movement is required.', 422);
    }
    for (const input of movements) {
        validateShape({ type: input.type, qty: input.qty, idempotencyKey: input.idempotencyKey });
        normaliseSide(input.from, 'from');
        normaliseSide(input.to, 'to');
    }
    const keys = [...new Set(movements.map((m) => identity.normalizeSkuKey(m.skuKey)))].sort();

    return withTransaction(dbPool, async (client) => {
        for (const key of keys) await advisoryLockSku(client, key);
        const rows = {};
        for (const key of keys) rows[key] = await lockInventoryRow(client, key);

        const results = [];
        for (const input of movements) {
            const key = identity.normalizeSkuKey(input.skuKey);
            results.push(await moveOnClient(client, { ...input, inventoryRow: rows[key], actor: input.actor || actor }));
        }
        return results;
    }).catch((err) => {
        throw toWmsError(err, 'Movement batch rejected');
    });
}

// ── reads ──────────────────────────────────────────────────────────────────

/** Per-bucket totals for one SKU, summed across shelves. */
async function getBucketTotals(dbPool, skuKey) {
    const key = identity.normalizeSkuKey(skuKey);
    const client = await dbPool.connect();
    try {
        const res = await client.query(
            'SELECT bucket, COALESCE(SUM(qty), 0)::int AS qty FROM wms_stock_balances WHERE sku_key = $1 GROUP BY bucket',
            [key]
        );
        const totals = {};
        for (const bucket of Object.values(STOCK_BUCKETS)) totals[bucket] = 0;
        for (const row of res.rows || []) totals[row.bucket] = Number(row.qty);
        return totals;
    } finally {
        client.release();
    }
}

/** The derived stock view for one SKU. reserved/buffer come from the caller. */
async function getStockView(dbPool, skuKey, { reserved = 0, buffer = 0 } = {}) {
    const totals = await getBucketTotals(dbPool, skuKey);
    return { skuKey: identity.normalizeSkuKey(skuKey), buckets: totals, ...calculateStockFromBuckets(totals, reserved, buffer) };
}

async function getLocationBalances(dbPool, skuKey) {
    const key = identity.normalizeSkuKey(skuKey);
    const client = await dbPool.connect();
    try {
        const res = await client.query(
            `SELECT l.id AS location_id, l.code, l.kind, b.bucket, b.qty
               FROM wms_stock_balances b
               JOIN wms_locations l ON l.id = b.location_id
              WHERE b.sku_key = $1 AND b.qty <> 0
              ORDER BY l.code, b.bucket`,
            [key]
        );
        return (res.rows || []).map((row) => ({
            locationId: Number(row.location_id),
            code: row.code,
            kind: row.kind,
            bucket: row.bucket,
            qty: Number(row.qty)
        }));
    } finally {
        client.release();
    }
}

/**
 * Movement history with a running physical balance.
 * Physical = units that entered a bucket minus units that left the building,
 * evaluated oldest-first, then presented newest-first.
 */
async function getLedgerPage(dbPool, skuKey, opts = {}) {
    const key = identity.normalizeSkuKey(skuKey);
    const limit = Math.min(Math.max(Number(opts.limit) || 100, 1), 500);
    const offset = Math.max(Number(opts.offset) || 0, 0);
    const filters = [];
    const params = [key];
    if (opts.type) { params.push(String(opts.type)); filters.push(`AND type = $${params.length}`); }
    if (opts.actor) { params.push(String(opts.actor)); filters.push(`AND actor = $${params.length}`); }
    if (opts.ref) { params.push(String(opts.ref)); filters.push(`AND ref = $${params.length}`); }
    if (opts.from) { params.push(opts.from); filters.push(`AND at >= $${params.length}::timestamp`); }
    if (opts.to) { params.push(opts.to); filters.push(`AND at <= $${params.length}::timestamp`); }
    const where = filters.join(' ');

    const client = await dbPool.connect();
    try {
        const res = await client.query(
            `WITH mv AS (
                SELECT m.*,
                       CASE WHEN m.from_bucket IS NULL THEN m.qty ELSE 0 END AS inn,
                       CASE WHEN m.to_bucket   IS NULL THEN m.qty ELSE 0 END AS out
                  FROM wms_movements m
                 WHERE m.sku_key = $1 ${where}
                 ORDER BY m.at ASC, m.id ASC
             ),
             running AS (
                SELECT mv.*,
                       SUM(inn - out) OVER (ORDER BY at ASC, id ASC
                           ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS physical_after
                  FROM mv
             )
             SELECT r.*, lf.code AS from_code, lt.code AS to_code
               FROM running r
               LEFT JOIN wms_locations lf ON lf.id = r.from_location
               LEFT JOIN wms_locations lt ON lt.id = r.to_location
              ORDER BY r.at DESC, r.id DESC
              LIMIT ${limit} OFFSET ${offset}`,
            params
        );
        const countRes = await client.query(
            `SELECT COUNT(*)::int AS total FROM wms_movements m WHERE m.sku_key = $1 ${where}`,
            params
        );
        return { rows: res.rows || [], total: Number(countRes.rows?.[0]?.total || 0), limit, offset };
    } finally {
        client.release();
    }
}

// ── opening baseline (safety correction C) ─────────────────────────────────

/**
 * Read-only: what the ledger holds per SKU against the legacy quantity.
 * This is the document a cutover approval has to be based on.
 */
async function openingBaseline(dbPool, { limit = 5000 } = {}) {
    const cap = Math.min(Math.max(Number(limit) || 5000, 1), 20000);
    const client = await dbPool.connect();
    try {
        const res = await client.query(
            `SELECT i.sku_key,
                    i.quantity AS legacy_quantity,
                    COALESCE(SUM(CASE WHEN b.bucket = 'Sellable' THEN b.qty END), 0)::int AS wms_sellable,
                    COALESCE(SUM(CASE WHEN b.bucket = 'Packing'  THEN b.qty END), 0)::int AS wms_packing,
                    COALESCE(SUM(CASE WHEN b.bucket = 'QCHold'   THEN b.qty END), 0)::int AS wms_qchold,
                    COALESCE(SUM(CASE WHEN b.bucket = 'Damaged'  THEN b.qty END), 0)::int AS wms_damaged
               FROM manual_inventory i
               LEFT JOIN wms_stock_balances b ON b.sku_key = i.sku_key
              GROUP BY i.sku_key, i.quantity
              ORDER BY i.sku_key
              LIMIT ${cap}`
        );
        const rows = (res.rows || []).map((row) => ({
            skuKey: row.sku_key,
            legacyQuantity: Number(row.legacy_quantity) || 0,
            wmsSellable: Number(row.wms_sellable),
            wmsPacking: Number(row.wms_packing),
            wmsQcHold: Number(row.wms_qchold),
            wmsDamaged: Number(row.wms_damaged),
            needsOpeningBalance: Number(row.wms_sellable) === 0 && Number(row.wms_packing) === 0
        }));
        return {
            skus: rows.length,
            unsynced: rows.filter((r) => r.needsOpeningBalance).length,
            rows
        };
    } finally {
        client.release();
    }
}

const SEED_ACKNOWLEDGEMENT = 'SEED_OPENING_BALANCES';

/**
 * Seed the Sellable bucket from the legacy quantity with INITIAL_STOCK.
 *
 * Dry-run by default; a live run additionally needs
 * `acknowledge: 'SEED_OPENING_BALANCES'`. Even live, this writes only WMS
 * tables — manual_inventory.quantity is read, never written.
 */
async function seedOpeningSellable(dbPool, {
    items = null,
    locationCode = 'INWARD',
    actor = 'system',
    dryRun = true,
    acknowledge = null,
    reason = 'Opening balance baseline'
} = {}) {
    // Refusing an unacknowledged live seed happens before a pool slot is taken:
    // this guard is about the caller, not the data.
    if (!dryRun && acknowledge !== SEED_ACKNOWLEDGEMENT) {
        throw createWmsError(
            'WMS_SEED_NOT_ACKNOWLEDGED',
            `A live opening-balance seed needs acknowledge: "${SEED_ACKNOWLEDGEMENT}".`,
            409
        );
    }

    const targetLocation = identity.normalizeLocationCode(locationCode);
    const client = await dbPool.connect();
    let candidates;
    try {
        const location = await identity.resolveLocationId(client, targetLocation);
        if (items) {
            candidates = items.map((item) => ({
                skuKey: identity.normalizeSkuKey(item.skuKey),
                qty: item.qty,
                locationId: location.id
            }));
        } else {
            // SKUs with a legacy quantity and no Sellable balance at all.
            const res = await client.query(
                `SELECT i.sku_key, i.quantity
                   FROM manual_inventory i
                  WHERE i.quantity > 0
                    AND NOT EXISTS (
                        SELECT 1 FROM wms_stock_balances b
                         WHERE b.sku_key = i.sku_key
                           AND b.bucket = 'Sellable'
                           AND b.qty > 0)
                  ORDER BY i.sku_key`
            );
            candidates = (res.rows || []).map((row) => ({
                skuKey: row.sku_key,
                qty: Number(row.quantity),
                locationId: location.id
            }));
        }
    } finally {
        client.release();
    }

    const plan = candidates.map((c) => ({ ...c, wouldSeed: Number(c.qty) }));
    if (dryRun) {
        return { dryRun: true, locationCode: targetLocation, wouldWrite: plan.length, plan };
    }

    const written = [];
    for (const item of plan) {
        const result = await move(dbPool, {
            skuKey: item.skuKey,
            type: 'INITIAL_STOCK',
            qty: item.qty,
            to: { location: item.locationId, bucket: STOCK_BUCKETS.SELLABLE },
            refType: 'Baseline',
            ref: 'OPENING',
            reason,
            actor,
            // Keyed, so re-running the seed is a no-op instead of doubling stock.
            idempotencyKey: `opening:${item.skuKey}:${item.locationId}`
        });
        written.push({ skuKey: item.skuKey, qty: item.qty, movementNo: result.movement.no, replayed: result.replayed });
    }
    return { dryRun: false, locationCode: targetLocation, written: written.length, plan: written };
}

/**
 * Warehouse-wide stock table: one row per canonical SKU.
 *
 * Driven from manual_inventory, never the other way round — the ledger is a view
 * over the existing catalogue, not a second catalogue. legacy_quantity is carried
 * alongside the buckets so a shadow-mode screen can show both numbers side by
 * side without a second query.
 */
async function getStockOverview(dbPool, opts = {}) {
    const limit = Math.min(Math.max(Number(opts.limit) || 200, 1), 1000);
    // Keyset (cursor) pagination is the plan's requirement for the Phase 4 read
    // side (§E). It is fully additive: when no cursor is supplied the legacy
    // offset path is taken unchanged, so every existing caller still works.
    const cursor = typeof opts.cursor === 'string' && opts.cursor.trim() ? opts.cursor.trim() : null;
    const offset = cursor ? 0 : Math.max(Number(opts.offset) || 0, 0);
    const search = typeof opts.search === 'string' && opts.search.trim() ? opts.search.trim().slice(0, 80) : null;
    const client = await dbPool.connect();
    try {
        const params = [search, cursor];
        const having = opts.onlyWithLedger
            ? "HAVING COALESCE(SUM(b.qty), 0) > 0"
            : '';
        const res = await client.query(
            `SELECT i.id AS sku_id, i.sku_key, i.product_name, i.size, i.category, i.reorder_level,
                    i.quantity AS legacy_quantity,
                    COALESCE(SUM(CASE WHEN b.bucket = 'Sellable' THEN b.qty END), 0)::int AS sellable,
                    COALESCE(SUM(CASE WHEN b.bucket = 'Packing'  THEN b.qty END), 0)::int AS packing,
                    COALESCE(SUM(CASE WHEN b.bucket = 'QCHold'   THEN b.qty END), 0)::int AS qc_hold,
                    COALESCE(SUM(CASE WHEN b.bucket = 'Damaged'  THEN b.qty END), 0)::int AS damaged,
                    COALESCE(MAX(r.reserved), 0)::int AS reserved
               FROM manual_inventory i
               LEFT JOIN wms_stock_balances b ON b.sku_key = i.sku_key
               LEFT JOIN (SELECT sku_key, SUM(qty)::int AS reserved
                            FROM wms_reservations WHERE state = 'Active' GROUP BY sku_key) r
                      ON r.sku_key = i.sku_key
              WHERE ($1::text IS NULL OR i.sku_key ILIKE '%' || $1 || '%' OR i.product_name ILIKE '%' || $1 || '%')
                AND ($2::text IS NULL OR i.sku_key > $2)
              GROUP BY i.id, i.sku_key, i.product_name, i.size, i.category, i.reorder_level, i.quantity
              ${having}
              ORDER BY i.sku_key ASC
              LIMIT $${params.push(limit)}${cursor ? '' : ` OFFSET $${params.push(offset)}`}`,
            params
        );
        const buffer = Number.isFinite(Number(opts.buffer)) ? Number(opts.buffer) : 0;
        const rows = (res.rows || []).map((row) => {
            // Keyed by bucket name, exactly what calculateStockFromBuckets expects.
            const buckets = {
                [STOCK_BUCKETS.SELLABLE]: Number(row.sellable),
                [STOCK_BUCKETS.PACKING]: Number(row.packing),
                [STOCK_BUCKETS.QC_HOLD]: Number(row.qc_hold),
                [STOCK_BUCKETS.DAMAGED]: Number(row.damaged)
            };
            return {
                skuId: Number(row.sku_id),
                skuKey: row.sku_key,
                productName: row.product_name,
                size: row.size,
                category: row.category,
                reorderLevel: Number(row.reorder_level || 0),
                legacyQuantity: Number(row.legacy_quantity || 0),
                reserved: Number(row.reserved || 0),
                buckets,
                ...calculateStockFromBuckets(buckets, Number(row.reserved || 0), buffer)
            };
        });
        const nextCursor = cursor !== null || rows.length === limit
            ? (rows.length ? rows[rows.length - 1].skuKey : null)
            : null;
        return cursor !== null
            ? { rows, limit, cursor, nextCursor }
            : { rows, limit, offset, nextCursor };
    } finally {
        client.release();
    }
}

module.exports = {
    bucketKey,
    normaliseSide,
    resolveLocation,
    validateShape,
    readBalances,
    applyBalanceDelta,
    insertMovementRow,
    writeAudit,
    moveOnClient,
    move,
    moveMany,
    getBucketTotals,
    getStockView,
    getLocationBalances,
    getLedgerPage,
    getStockOverview,
    openingBaseline,
    seedOpeningSellable,
    SEED_ACKNOWLEDGEMENT
};
