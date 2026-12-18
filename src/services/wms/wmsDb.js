
'use strict';

/**
 * WMS Phase 1 — database primitives.
 *
 * Everything here is deliberately dependency-free apart from `pg` being
 * supplied by the caller as `dbPool`. shoppersInventoryService.js already takes
 * a `dbPool` argument for exactly this reason: it lets a test drive real
 * transaction behaviour against a throwaway database and lets production pass
 * the shared Supabase pool. Nothing in this file opens its own connection.
 *
 * LOCKING (verified against the shipping code, not assumed)
 * ---------------------------------------------------------
 * The existing stock writers do NOT take a per-SKU advisory lock.
 *   src/services/shoppersInventoryService.js:315  withOrderLock()
 *       pg_advisory_xact_lock(hashtextextended('shoppers-inventory:<orderKey>', 0))
 *   src/services/shoppersInventoryService.js:353 / :479
 *       SELECT ... FROM manual_inventory WHERE sku_key = $1 FOR UPDATE
 * So the real per-SKU mutex in this application is the manual_inventory ROW
 * LOCK. WMS acquires that same lock, which is what makes WMS writes mutually
 * exclusive with order/cancel/RTO/return/exchange writes for free.
 *
 * The `wms:sku:<sku_key>` advisory key below is ADDITIVE ordering insurance
 * across application instances. It is not equivalent to, and must never be
 * described as compatible with, the order-key advisory lock above.
 */

const { createWmsError } = require('./ledger');

const SKU_LOCK_PREFIX = 'wms:sku:';

/**
 * Run `work(client)` inside one transaction. Mirrors withOrderLock() in
 * shoppersInventoryService.js verbatim in shape so reviewers see one idiom.
 *
 * DUAL-MODE (additive, backward compatible): when handed a live client that is
 * already inside a caller's transaction — identified by having BOTH `.query` and
 * `.release` (a client checked out from a pool carries `.release`; a Pool does
 * NOT) — it runs `work(client)` inline instead of reconnecting. This is what lets
 * Phase 6 pack a whole multi-line order through reservations-db in ONE transaction
 * (the plan's §9.4 requirement) without silently taking a second pool slot. A real
 * pool still owns BEGIN/COMMIT; a genuine non-pool, non-client argument still fails
 * closed with WMS_NO_DATABASE.
 */
async function withTransaction(dbPool, work) {
    // A live client from a pool exposes .release; a Pool never does. Run inline.
    if (dbPool && typeof dbPool.query === 'function' && typeof dbPool.release === 'function') {
        return work(dbPool);
    }
    // A real pool owns the connection lifecycle: check out, BEGIN, work, COMMIT.
    if (dbPool && typeof dbPool.connect === 'function' && typeof dbPool.release !== 'function') {
        const client = await dbPool.connect();
        try {
            await client.query('BEGIN');
            const result = await work(client);
            await client.query('COMMIT');
            return result;
        } catch (error) {
            try { await client.query('ROLLBACK'); } catch (_) { /* preserve the original failure */ }
            throw error;
        } finally {
            client.release();
        }
    }
    throw createWmsError('WMS_NO_DATABASE', 'A database pool is required.', 503);
}

/** Advisory transaction lock for one SKU. Released automatically at COMMIT. */
async function advisoryLockSku(client, skuKey) {
    await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`${SKU_LOCK_PREFIX}${skuKey}`]
    );
}

/**
 * The authoritative per-SKU mutex, shared with the legacy writers.
 * Also returns the row so callers can read the live quantity without a
 * second round trip.
 */
async function lockInventoryRow(client, skuKey) {
    const res = await client.query(
        `SELECT id, sku_key, product_name, size, quantity
           FROM manual_inventory
          WHERE sku_key = $1
            FOR UPDATE`,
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
    return row;
}

/**
 * Lock several SKUs without deadlocking: advisory keys first in sorted order,
 * then the row locks in sorted order. Used by bundle/combo moves, which touch
 * more than one SKU inside one transaction.
 */
async function lockInventoryRows(client, skuKeys) {
    const ordered = [...new Set(skuKeys)].sort();
    for (const skuKey of ordered) {
        await advisoryLockSku(client, skuKey);
    }
    const rows = [];
    for (const skuKey of ordered) {
        rows.push(await lockInventoryRow(client, skuKey));
    }
    return rows;
}

// ── error classification ───────────────────────────────────────────────────
// Postgres reports these through err.code; we translate them into the WMS
// error vocabulary the routes already know how to render.

function isUniqueViolation(err) {
    return Boolean(err) && err.code === '23505';
}

function isCheckViolation(err) {
    return Boolean(err) && err.code === '23514';
}

function isForeignKeyViolation(err) {
    return Boolean(err) && err.code === '23503';
}

function isRaisedByTrigger(err) {
    // RAISE EXCEPTION inside plpgsql defaults to code P0001
    return Boolean(err) && err.code === 'P0001';
}

function isMissingTable(err) {
    if (!err) return false;
    // 42P01 undefined_table, 42703 undefined_column: the migration really has not run.
    if (err.code === '42P01' || err.code === '42703') return true;
    // Message fallback is deliberately NARROW. Postgres raises "operator does not
    // exist" (42883) for a SQL type bug and "type ... does not exist" for others —
    // those are real errors, never an uncreated table, and the previous blanket
    // /does not exist/i masked them as WMS_SCHEMA_MISSING (503). §6 live acceptance
    // caught getPurchaseOrder being reported that way. Only names an object the
    // migration would create.
    return /\b(relation|table|column|view|sequence|index|schema|extension)\b.{0,80} does not exist/i.test(err.message || '');
}

/** Translate a driver error into a WMS error, preserving code/status shape. */
function toWmsError(err, fallbackMessage) {
    if (err && err.code && String(err.code).startsWith('WMS_')) return err;
    if (isUniqueViolation(err)) {
        return createWmsError('WMS_DUPLICATE', 'That record already exists.', 409);
    }
    if (isCheckViolation(err)) {
        return createWmsError(
            'WMS_SHORT_STOCK',
            'The movement was rejected: a bucket would go below zero.',
            409
        );
    }
    if (isForeignKeyViolation(err)) {
        return createWmsError(
            'WMS_UNKNOWN_REFERENCE',
            'The movement references a SKU or location that does not exist.',
            422
        );
    }
    if (isMissingTable(err)) {
        return createWmsError(
            'WMS_SCHEMA_MISSING',
            'WMS tables are not created yet. Run the Phase 1 migration.',
            503
        );
    }
    const wrapped = createWmsError(
        'WMS_DB_ERROR',
        `${fallbackMessage || 'Database operation failed'}: ${(err && err.message) || err}`,
        500
    );
    wrapped.cause = err;
    return wrapped;
}

module.exports = {
    SKU_LOCK_PREFIX,
    withTransaction,
    advisoryLockSku,
    lockInventoryRow,
    lockInventoryRows,
    isUniqueViolation,
    isCheckViolation,
    isForeignKeyViolation,
    isRaisedByTrigger,
    isMissingTable,
    toWmsError
};
