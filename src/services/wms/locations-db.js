
'use strict';

/**
 * WMS Phase 1 — location persistence.
 *
 * The shipped pure module (src/services/wms/locations.js) already owns the rules:
 * code shape, the six location types, Active/Inactive, the rack/shelf naming and
 * the barcode derivation. It is stateless, so it cannot answer "does this code
 * already exist". This file adds only persistence around it.
 *
 * `code` is the identity operators scan and type. `id` is what
 * wms_stock_balances/wms_movements reference. Never expose an id to a scanner.
 */

const { validateLocation, LOCATION_TYPES, LOCATION_STATUS } = require('./locations');
const { createWmsError } = require('./ledger');
const { normalizeLocationCode } = require('./identity');
const { withTransaction, isUniqueViolation, toWmsError } = require('./wmsDb');

function toRow(row) {
    return {
        id: Number(row.id),
        code: row.code,
        name: row.name,
        kind: row.kind,
        rack: row.rack,
        shelf: row.shelf,
        barcode: row.barcode,
        status: row.status,
        createdAt: row.created_at,
        units: row.units === null || row.units === undefined ? undefined : Number(row.units)
    };
}

/**
 * All locations, optionally filtered by status/type, with the physical units
 * currently sitting in each. Ordering is by code so the UI is stable.
 */
async function listLocations(dbPool, { status = null, kind = null, withStock = true, limit = 500 } = {}) {
    if (status && !LOCATION_STATUS.includes(status)) {
        throw createWmsError('WMS_INVALID_LOCATION_STATUS', `Status must be one of ${LOCATION_STATUS.join(', ')}.`, 422);
    }
    if (kind && !LOCATION_TYPES.includes(kind)) {
        throw createWmsError('WMS_INVALID_LOCATION_TYPE', `Type must be one of ${LOCATION_TYPES.join(', ')}.`, 422);
    }

    const params = [];
    const where = [];
    if (status) { params.push(status); where.push(`l.status = $${params.length}`); }
    if (kind) { params.push(kind); where.push(`l.kind = $${params.length}`); }
    params.push(Math.min(Math.max(Number(limit) || 500, 1), 2000));

    // The units subquery is a LEFT JOIN aggregate rather than a second round trip;
    // the Locations screen refreshes on a timer and must stay one query.
    const sql = `
        SELECT l.id, l.code, l.name, l.kind, l.rack, l.shelf, l.barcode, l.status, l.created_at,
               ${withStock
        ? "COALESCE((SELECT SUM(b.qty) FROM wms_stock_balances b WHERE b.location_id = l.id), 0)::int AS units"
        : 'NULL::int AS units'}
          FROM wms_locations l
         ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY l.code ASC
         LIMIT $${params.length}`;

    const client = await dbPool.connect();
    try {
        const res = await client.query(sql, params);
        return (res.rows || []).map(toRow);
    } finally {
        client.release();
    }
}

async function getLocation(dbPool, code) {
    const normalized = normalizeLocationCode(code);
    const client = await dbPool.connect();
    try {
        const res = await client.query(
            `SELECT l.id, l.code, l.name, l.kind, l.rack, l.shelf, l.barcode, l.status, l.created_at,
                    COALESCE((SELECT SUM(b.qty) FROM wms_stock_balances b WHERE b.location_id = l.id), 0)::int AS units,
                    COALESCE((SELECT COUNT(DISTINCT b.sku_key) FROM wms_stock_balances b
                       WHERE b.location_id = l.id AND b.qty > 0), 0)::int AS skus
               FROM wms_locations l WHERE l.code = $1`,
            [normalized]
        );
        const row = res.rows && res.rows[0];
        if (!row) throw createWmsError('WMS_UNKNOWN_LOCATION', `Location "${normalized}" does not exist.`, 404);
        return { ...toRow(row), skus: Number(row.skus) };
    } finally {
        client.release();
    }
}

/**
 * Validate + normalise an incoming location into the shape insertLocationTx
 * writes. Throws a 422 on bad shape. Shared by the single-create and bulk-rack
 * paths so validation cannot diverge between them.
 */
function validateForCreate(input) {
    try {
        // validateLocation throws plain Errors for bad shape — surface them as 422s.
        return validateLocation({
            code: normalizeLocationCode(input.code),
            type: input.kind || input.type || 'Storage',
            status: input.status || 'Active',
            name: typeof input.name === 'string' ? input.name.slice(0, 120) : null,
            rack: input.rack ? String(input.rack).slice(0, 8) : null,
            shelf: input.shelf ? String(input.shelf).slice(0, 8) : null
        });
    } catch (err) {
        throw createWmsError('WMS_INVALID_LOCATION', err.message, 422);
    }
}

/**
 * Insert one already-validated location on an EXISTING transaction client.
 * Kept client-scoped (no BEGIN/COMMIT of its own) so a rack can share a single
 * transaction with createRack and land all-or-none. A re-create of an existing
 * identical code returns `existing: true` rather than an error, which makes an
 * operator double-tap harmless.
 */
async function insertLocationTx(client, validated, actor) {
    const clash = await client.query('SELECT id, code, kind, status FROM wms_locations WHERE code = $1', [validated.code]);
    if (clash.rows && clash.rows.length) {
        const row = clash.rows[0];
        return { created: false, existing: true, location: { id: Number(row.id), code: row.code, kind: row.kind, status: row.status } };
    }

    const res = await client.query(
        `INSERT INTO wms_locations (code, name, kind, rack, shelf, barcode, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, code, name, kind, rack, shelf, barcode, status, created_at`,
        [validated.code, validated.name, validated.type, validated.rack || null,
            validated.shelf || null, validated.barcodeValue, validated.status]
    );
    await client.query(
        `INSERT INTO wms_audit (actor, action, entity, entity_key, detail)
         VALUES ($1, 'wms.location.create', 'location', $2, $3)`,
        [String(actor).slice(0, 120), validated.code, `${validated.type} (${validated.status})`]
    );
    return { created: true, existing: false, location: toRow(res.rows[0]) };
}

/**
 * Create one location. Validation comes from locations.js; the unique violation
 * on `code` (and on `barcode`) becomes a readable 409 rather than a 500.
 */
async function createLocation(dbPool, input, { actor = 'system' } = {}) {
    const validated = validateForCreate(input);
    return withTransaction(dbPool, (client) => insertLocationTx(client, validated, actor)).catch((err) => {
        if (isUniqueViolation(err)) {
            throw createWmsError('WMS_DUPLICATE', `Barcode "${validated.barcodeValue}" is already in use.`, 409);
        }
        throw toWmsError(err, 'Location creation rejected');
    });
}

/**
 * Create a whole rack in ONE transaction. Partial success is worse than failure,
 * so every shelf lands or none does — a mid-rack error rolls the whole rack back
 * rather than leaving a truncated rack of bins behind. Existing codes are skipped
 * (idempotent re-run), never counted as a failure.
 */
async function createRack(dbPool, { rackNumber, shelfCount }, { actor = 'system' } = {}) {
    const { generateRack } = require('./locations');
    let rows;
    try {
        rows = generateRack(Number(rackNumber), Number(shelfCount));
    } catch (err) {
        throw createWmsError('WMS_INVALID_LOCATION', err.message, 422);
    }
    return withTransaction(dbPool, async (client) => {
        const created = [];
        const skipped = [];
        for (const row of rows) {
            const outcome = await insertLocationTx(client, validateForCreate(row), actor);
            if (outcome.created) created.push(outcome.location.code);
            else skipped.push(outcome.location.code);
        }
        return { rack: `R${String(rackNumber).padStart(2, '0')}`, created, skipped };
    }).catch((err) => {
        if (err && err.code && String(err.code).startsWith('WMS_')) throw err;
        if (isUniqueViolation(err)) {
            throw createWmsError('WMS_DUPLICATE', 'A location barcode in this rack already exists.', 409);
        }
        throw toWmsError(err, 'Rack creation rejected');
    });
}

/**
 * Activate or deactivate. A location holding stock cannot be deactivated —
 * otherwise its units would vanish from every screen while still existing in
 * the ledger, which is precisely the drift the four-bucket model forbids.
 */
async function setLocationStatus(dbPool, code, { status, actor = 'system' }) {
    const normalized = normalizeLocationCode(code);
    if (!LOCATION_STATUS.includes(status)) {
        throw createWmsError('WMS_INVALID_LOCATION_STATUS', `Status must be one of ${LOCATION_STATUS.join(', ')}.`, 422);
    }
    return withTransaction(dbPool, async (client) => {
        const res = await client.query(
            `UPDATE wms_locations
                SET status = $2
              WHERE code = $1
               AND ($2 = 'Active' OR NOT EXISTS (
                    SELECT 1 FROM wms_stock_balances b
                     WHERE b.location_id = wms_locations.id AND b.qty > 0))
              RETURNING id, code, name, kind, rack, shelf, barcode, status`,
            [normalized, status]
        );
        const row = res.rows && res.rows[0];
        if (!row) {
            const exists = await client.query('SELECT id FROM wms_locations WHERE code = $1', [normalized]);
            if (!exists.rows || !exists.rows.length) {
                throw createWmsError('WMS_UNKNOWN_LOCATION', `Location "${normalized}" does not exist.`, 404);
            }
            throw createWmsError('WMS_LOCATION_NOT_EMPTY',
                `"${normalized}" still holds stock. Move it out before deactivating the location.`, 409);
        }
        await client.query(
            `INSERT INTO wms_audit (actor, action, entity, entity_key, detail)
             VALUES ($1, $2, 'location', $3, NULL)`,
            [String(actor).slice(0, 120), status === 'Active' ? 'wms.location.activate' : 'wms.location.deactivate', normalized]
        );
        return toRow(row);
    }).catch((err) => {
        if (err && err.code && String(err.code).startsWith('WMS_')) throw err;
        throw toWmsError(err, 'Location update rejected');
    });
}

module.exports = {
    listLocations,
    getLocation,
    createLocation,
    createRack,
    setLocationStatus
};
