#!/usr/bin/env node
/**
 * Backfill reorder_level on manual_inventory rows that sit at 0.
 *
 * The ledger was seeded with REORDER values from the daily inventory sheet in
 * September 2026, but every insert path added after that ("Sync from Shopify",
 * the Shopify Sync workbench Pull, Bulk-In auto-create, sheet sync inserts)
 * hardcoded reorder_level 0 — so new products showed "Reorder 0" in the Stock
 * Room and never raised the REORDER pill or "Needs Reorder" filter.
 *
 * This script computes a default for each zero row from the ledger's positive
 * rows (sibling-size median → size mode → overall mode → 60) and writes it.
 * The index is built once from the untouched positive rows, so backfilled rows
 * do not feed back into later defaults. updated_at is NOT touched.
 *
 * DRY RUN IS THE DEFAULT. Nothing is written without --apply.
 *
 * Usage (from whatsappbot-main):
 *   node scripts/backfill-reorder-levels.js            # preview
 *   node scripts/backfill-reorder-levels.js --apply    # write
 *   node scripts/backfill-reorder-levels.js --show 20  # sample size in preview
 */
require('dotenv').config();

const { pool } = require('../src/database/db');
const { buildReorderIndex, defaultReorderLevel } = require('../src/services/reorderDefaults');

const APPLY = process.argv.includes('--apply');
const showIdx = process.argv.findIndex(a => a === '--show' || a.startsWith('--show='));
const SHOW = showIdx === -1 ? 15
    : Math.max(0, parseInt(process.argv[showIdx].includes('=') ? process.argv[showIdx].split('=')[1] : process.argv[showIdx + 1], 10) || 15);

async function main() {
    const { rows } = await pool.query(
        'SELECT sku_key, product_name, size, quantity, reorder_level FROM manual_inventory ORDER BY product_name, size'
    );
    const zeros = rows.filter(r => !(Number(r.reorder_level) > 0));
    const positive = rows.filter(r => Number(r.reorder_level) > 0);

    console.log(`manual_inventory: ${rows.length} rows · ${positive.length} with a reorder point · ${zeros.length} at 0`);
    if (!zeros.length) {
        console.log('Nothing to backfill.');
        return;
    }

    // Index snapshot: positive rows only, never mutated by the loop below.
    const index = buildReorderIndex(positive);
    const plan = zeros.map(r => ({
        ...r,
        next: defaultReorderLevel(index, { productName: r.product_name, size: r.size }),
    }));

    const dist = new Map();
    for (const p of plan) dist.set(p.next, (dist.get(p.next) || 0) + 1);
    console.log('Proposed reorder_level distribution:', [...dist.entries()].sort((a, b) => a[0] - b[0])
        .map(([lvl, n]) => `${lvl}×${n}`).join('  '));
    console.log(`\nSample (${Math.min(SHOW, plan.length)} of ${plan.length}):`);
    for (const p of plan.slice(0, SHOW)) {
        console.log(`  ${p.sku_key.padEnd(42)} ${String(p.size || '').padEnd(14)} ${String(p.reorder_level).padStart(4)} → ${p.next}   (${p.product_name})`);
    }

    if (!APPLY) {
        console.log('\nDRY RUN — nothing written. Re-run with --apply to backfill.');
        return;
    }

    let updated = 0;
    let skipped = 0;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        for (const p of plan) {
            // Guard on reorder_level still being 0 so a concurrent operator edit is never overwritten.
            const res = await client.query(
                'UPDATE manual_inventory SET reorder_level = $1 WHERE sku_key = $2 AND COALESCE(reorder_level, 0) = 0',
                [p.next, p.sku_key]
            );
            if (res.rowCount > 0) updated++; else skipped++;
        }
        await client.query('COMMIT');
    } catch (e) {
        await client.query('ROLLBACK');
        throw e;
    } finally {
        client.release();
    }
    console.log(`\n✅ Backfilled ${updated} row(s)${skipped ? ` · skipped ${skipped} (changed meanwhile)` : ''}.`);
}

main()
    .catch((e) => { console.error('Backfill failed:', e.message); process.exitCode = 1; })
    .finally(() => pool.end().catch(() => {}));
