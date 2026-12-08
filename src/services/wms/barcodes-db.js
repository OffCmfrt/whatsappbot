
'use strict';

/**
 * WMS Phase 2 — barcode persistence (plan §6).
 *
 * The pure module (barcodes.js) knows the algorithm; this module owns the
 * database. The three hard rules the plan lays down are honoured literally:
 *
 *   §6.2  Minting draws the sequence INSIDE the transaction that creates the
 *         label row — never a `SELECT max(value)+1`, which races under
 *         concurrent mints. §20 asks for 1,000 concurrent mints to yield 1,000
 *         distinct valid codes; a Postgres sequence plus the UNIQUE(value) and
 *         the partial-unique-active indexes give exactly that.
 *   §6.2  Barcodes are immutable and independent of the SKU. We never rewrite
 *         `value`; replacing retires the old row and issues a new one, so a
 *         product rename can never invalidate a label already in the field.
 *   §4.6  Nothing is deleted. Retirement sets status/retired_at, not a DELETE.
 *
 * sku_key is the canonical join (the Phase 1 amendment); sku_id is stored only
 * as an informational column, exactly like wms_movements.
 */

const { createWmsError } = require('./ledger');
const { withTransaction, lockInventoryRow } = require('./wmsDb');
const identity = require('./identity');
const { generateBarcode, validateBarcode } = require('./barcodes');

const MAX_SEQUENCE = 999999999; // 9 digits before the Luhn check digit.

function normaliseBarcodeInput(value) {
    return typeof value === 'string' ? value.trim().toUpperCase() : '';
}

async function writeAudit(client, { actor, action, entityKey, detail }) {
    await client.query(
        `INSERT INTO wms_audit (actor, action, entity, entity_key, detail)
         VALUES ($1, $2, 'barcode', $3, $4)`,
        [String(actor || 'system').slice(0, 120), action, entityKey, detail ? JSON.stringify(detail) : null]
    );
}

/** Draw the next sequence value and turn it into a valid OFC code. */
async function mintValue(client) {
    const res = await client.query("SELECT nextval('wms_barcode_seq')::bigint AS n");
    const n = Number(res.rows[0] && res.rows[0].n);
    if (!Number.isSafeInteger(n) || n < 1 || n > MAX_SEQUENCE) {
        throw createWmsError(
            'WMS_BARCODE_SEQUENCE_EXHAUSTED',
            'The barcode sequence has run past its 9-digit range.',
            500
        );
    }
    return generateBarcode(n);
}

/** The live (Active) barcode for a SKU, or null. */
async function getActiveBarcode(dbPool, rawSkuKey) {
    const skuKey = identity.normalizeSkuKey(rawSkuKey);
    const res = await dbPool.query(
        `SELECT id, value, sku_key, sku_id, status, reason, created_at
           FROM wms_barcodes
          WHERE sku_key = $1 AND status = 'Active'
          LIMIT 1`,
        [skuKey]
    );
    return res.rows[0] || null;
}

/** Full label history for a SKU, newest first (retired rows included). */
async function listBarcodes(dbPool, rawSkuKey) {
    const skuKey = identity.normalizeSkuKey(rawSkuKey);
    const res = await dbPool.query(
        `SELECT id, value, status, reason, replaced_by, created_at, retired_at
           FROM wms_barcodes
          WHERE sku_key = $1
          ORDER BY id DESC`,
        [skuKey]
    );
    return res.rows || [];
}

/**
 * Return the SKU's live barcode, minting one on first use. Idempotent: calling it
 * twice for the same SKU returns the same code and mints nothing the second time.
 */
async function ensureBarcode(dbPool, { skuKey: rawSkuKey, actor = 'system', reason = null } = {}) {
    const skuKey = identity.normalizeSkuKey(rawSkuKey);
    return withTransaction(dbPool, async (client) => {
        // The legacy per-SKU row lock serialises this against every other WMS
        // write for the same SKU, so two tabs cannot both see "no barcode".
        const locked = await lockInventoryRow(client, skuKey); // throws WMS_UNKNOWN_SKU if absent
        const existing = await client.query(
            `SELECT id, value, status, created_at FROM wms_barcodes
              WHERE sku_key = $1 AND status = 'Active' LIMIT 1`,
            [skuKey]
        );
        if (existing.rows && existing.rows[0]) {
            return { minted: false, barcode: existing.rows[0], skuKey, skuId: Number(locked.id) };
        }
        const value = await mintValue(client);
        const ins = await client.query(
            `INSERT INTO wms_barcodes (value, sku_key, sku_id, status, reason)
             VALUES ($1, $2, $3, 'Active', $4)
             RETURNING id, value, status, created_at`,
            [value, skuKey, Number(locked.id), reason ? String(reason).slice(0, 255) : null]
        );
        await writeAudit(client, { actor, action: 'wms.barcode.mint', entityKey: value, detail: { skuKey } });
        return { minted: true, barcode: ins.rows[0], skuKey, skuId: Number(locked.id) };
    });
}

/**
 * Retire the SKU's live code and issue a replacement (§6.2, §21.4).
 * Reports how many units are still expected to carry the old label — the count
 * of physical stock in the ledger for that SKU — so the UI can route the
 * operator to the label queue.
 */
async function replaceBarcode(dbPool, { skuKey: rawSkuKey, actor = 'system', reason = null } = {}) {
    const skuKey = identity.normalizeSkuKey(rawSkuKey);
    if (!reason || !String(reason).trim()) {
        throw createWmsError('WMS_REASON_REQUIRED', 'A replacement needs a reason.', 422);
    }
    return withTransaction(dbPool, async (client) => {
        await lockInventoryRow(client, skuKey);
        const oldRes = await client.query(
            `SELECT id, value FROM wms_barcodes WHERE sku_key = $1 AND status = 'Active' LIMIT 1`,
            [skuKey]
        );
        const old = oldRes.rows && oldRes.rows[0];

        // Retire the incumbent BEFORE the replacement is inserted. The partial
        // unique index uq_wms_barcode_active_sku is immediate, not DEFERRABLE, so
        // a SKU may never hold two Active rows even transiently inside one
        // transaction; minting first and retiring after would self-collide.
        if (old) {
            await client.query(
                `UPDATE wms_barcodes
                    SET status = 'Retired', retired_at = CURRENT_TIMESTAMP
                  WHERE id = $1`,
                [old.id]
            );
        }

        const value = await mintValue(client);
        const ins = await client.query(
            `INSERT INTO wms_barcodes (value, sku_key, status, reason)
             VALUES ($1, $2, 'Active', $3)
             RETURNING id, value, status, created_at`,
            [value, skuKey, String(reason).slice(0, 255)]
        );
        const next = ins.rows[0];

        // Now that the replacement exists, point the retired row at it (§6.2).
        if (old) {
            await client.query(
                'UPDATE wms_barcodes SET replaced_by = $2 WHERE id = $1',
                [old.id, next.id]
            );
        }

        // Units still carrying the retired code = current physical ledger stock.
        const stockRes = await client.query(
            'SELECT COALESCE(SUM(qty), 0)::int AS units FROM wms_stock_balances WHERE sku_key = $1',
            [skuKey]
        );
        const unitsCarryingOldLabel = Number(stockRes.rows[0] && stockRes.rows[0].units) || 0;

        await writeAudit(client, {
            actor,
            action: 'wms.barcode.replace',
            entityKey: value,
            detail: { skuKey, replaced: old ? old.value : null, unitsCarryingOldLabel }
        });

        return {
            previous: old ? old.value : null,
            current: next,
            unitsCarryingOldLabel,
            needsReprint: unitsCarryingOldLabel > 0
        };
    });
}

/**
 * Resolve a scanned code to its SKU (§6.5 routing, §7 counts, §9 packing). This is
 * the single place a raw scan becomes a sku_key. Unknown and retired codes are
 * reported distinctly so the app never silently lands on the wrong SKU (§6.6.6).
 */
async function resolveBarcode(dbPool, rawValue) {
    const value = normaliseBarcodeInput(rawValue);
    if (!validateBarcode(value)) {
        throw createWmsError('WMS_UNKNOWN_BARCODE', `"${value}" is not an OFFCOMFRT code.`, 404);
    }
    const res = await dbPool.query(
        `SELECT id, value, sku_key, sku_id, status, replaced_by, retired_at
           FROM wms_barcodes
          WHERE value = $1
          LIMIT 1`,
        [value]
    );
    const row = res.rows && res.rows[0];
    if (!row) {
        throw createWmsError('WMS_UNKNOWN_BARCODE', `No label with barcode ${value}.`, 404);
    }
    if (row.status === 'Retired') {
        let replacementCode = null;
        if (row.replaced_by) {
            const rep = await dbPool.query('SELECT value FROM wms_barcodes WHERE id = $1', [row.replaced_by]);
            replacementCode = rep.rows && rep.rows[0] ? rep.rows[0].value : null;
        }
        throw createWmsError(
            'WMS_RETIRED_BARCODE',
            `This barcode has been retired.${replacementCode ? ` Use ${replacementCode}.` : ''}`,
            409
        );
    }
    return {
        barcodeId: Number(row.id),
        value: row.value,
        skuKey: row.sku_key,
        skuId: row.sku_id == null ? null : Number(row.sku_id)
    };
}

/**
 * Append a row to the label print log (§4.1). A reprint is simply another row
 * with a reason — history is never rewritten.
 */
async function recordPrint(dbPool, { actor = 'system', kind = 'sku', skuKey = null, barcodeValue = null, copies = 1, reason = null } = {}) {
    const res = await dbPool.query(
        `INSERT INTO wms_label_prints (actor, kind, sku_key, barcode_value, copies, reason)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, at, copies`,
        [
            String(actor).slice(0, 120),
            kind === 'location' ? 'location' : 'sku',
            skuKey ? identity.normalizeSkuKey(skuKey) : null,
            barcodeValue ? normaliseBarcodeInput(barcodeValue) : null,
            Number(copies) || 1,
            reason ? String(reason).slice(0, 255) : null
        ]
    );
    return res.rows[0];
}

/** Recent prints, for the "print log + reprint reason" tab (§14 Barcode labels). */
async function listPrints(dbPool, { limit = 50, skuKey = null } = {}) {
    const cap = Math.min(Math.max(Number(limit) || 50, 1), 500);
    if (skuKey) {
        const res = await dbPool.query(
            `SELECT id, at, actor, kind, sku_key, barcode_value, copies, reason
               FROM wms_label_prints WHERE sku_key = $1 ORDER BY id DESC LIMIT ${cap}`,
            [identity.normalizeSkuKey(skuKey)]
        );
        return res.rows || [];
    }
    const res = await dbPool.query(
        `SELECT id, at, actor, kind, sku_key, barcode_value, copies, reason
           FROM wms_label_prints ORDER BY id DESC LIMIT ${cap}`
    );
    return res.rows || [];
}

/**
 * §22 "Label queue check | daily | report units still carrying retired codes".
 *
 * A barcode replacement (§6.2) never deletes anything: the old code goes Retired
 * and a new Active one is minted, but the physical units on the shelves still wear
 * the printed label until someone re-labels them. replaceBarcode() reports that
 * count for one SKU at the moment of replacement; this is the standing report, so
 * a queue that was never printed is still visible weeks later.
 *
 * Two populations are reported, both derived from live balances (never from a
 * queue table, so they cannot drift):
 *   • needsReprint — a retired code is newer than nothing: stock exists and the
 *     active label was minted at or after the retirement, so shelf units still
 *     carry the retired code;
 *   • unlabelled   — stock exists but the SKU has NO active label at all, which is
 *     worse: those units cannot be scanned anywhere (§6.6.6).
 * Read-only: it writes nothing and cannot mark anything printed.
 */
async function retiredCodeQueue(dbPool, { limit = 100 } = {}) {
    const cap = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const client = await dbPool.connect();
    try {
        const res = await client.query(
            `WITH stock AS (
                SELECT sku_key, SUM(qty)::int AS units FROM wms_stock_balances GROUP BY sku_key
             ), newest_retired AS (
                SELECT DISTINCT ON (sku_key) sku_key, value, retired_at
                  FROM wms_barcodes WHERE status = 'Retired'
                 ORDER BY sku_key, retired_at DESC NULLS LAST, id DESC
             )
             SELECT nr.sku_key, nr.value AS retired_value, nr.retired_at,
                    a.value AS active_value, s.units
               FROM newest_retired nr
               JOIN stock s ON s.sku_key = nr.sku_key AND s.units > 0
               LEFT JOIN wms_barcodes a ON a.sku_key = nr.sku_key AND a.status = 'Active'
              WHERE a.id IS NULL OR a.created_at >= nr.retired_at
              ORDER BY s.units DESC, nr.sku_key
              LIMIT $1`, [cap]
        );
        const unlabelled = await client.query(
            `WITH stock AS (
                SELECT sku_key, SUM(qty)::int AS units FROM wms_stock_balances GROUP BY sku_key
             )
             SELECT s.sku_key, s.units FROM stock s
              WHERE s.units > 0
                AND NOT EXISTS (SELECT 1 FROM wms_barcodes b
                                 WHERE b.sku_key = s.sku_key AND b.status = 'Active')
              ORDER BY s.units DESC LIMIT $1`, [cap]
        );
        const rows = (res.rows || []).map((r) => ({
            skuKey: r.sku_key, retiredValue: r.value || r.retired_value, retiredAt: r.retired_at,
            activeValue: r.active_value || null, units: Number(r.units) || 0
        }));
        const unlabelledRows = (unlabelled.rows || []).map((r) => ({ skuKey: r.sku_key, units: Number(r.units) || 0 }));
        return {
            needsReprint: rows.length,
            unitsAffected: rows.reduce((n, r) => n + r.units, 0),
            rows,
            unlabelled: unlabelledRows.length,
            unlabelledRows
        };
    } finally { client.release(); }
}

module.exports = {
    MAX_SEQUENCE,
    normaliseBarcodeInput,
    getActiveBarcode,
    listBarcodes,
    ensureBarcode,
    replaceBarcode,
    resolveBarcode,
    recordPrint,
    listPrints,
    retiredCodeQueue
};
