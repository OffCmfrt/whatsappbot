#!/usr/bin/env node
/*
 * READ-ONLY audit of duplicate manual_inventory rows.
 *
 * One shirt should be one row. It isn't, because every writer keyed the table on
 * sku_key and sku_key is derived from whatever Shopify called the product: a
 * "- Copy" product or a renamed handle produced a second row for a size the hub
 * already tracked. Sales then followed the new key and the old row kept a stale
 * number nobody clears (measured: 539 units on a dead key, 7 on the live one).
 *
 * This script answers three questions and writes nothing:
 *   1. does the guard's matching SQL actually run against Postgres, and
 *   2. which product+size pairs are duplicated today, and
 *   3. which row of each pair is still receiving movements (so the merge keeps
 *      the right one).
 *
 *   node scripts/audit-inventory-duplicates.js [--csv tmp/x.csv] [--quiet]
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const dupGuard = require(path.join(ROOT, 'src', 'services', 'inventoryDupGuard'));

const args = process.argv.slice(2);
const arg = (name, def = null) => {
    const eq = args.find(a => a.startsWith(`--${name}=`));
    if (eq) return eq.split('=').slice(1).join('=');
    const i = args.indexOf(`--${name}`);
    return i > -1 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : def;
};
const QUIET = args.includes('--quiet');
const say = (...a) => { if (!QUIET) console.log(...a); };

/* ── env (parse .env directly: requiring src/database/db would boot monitors) ── */
function loadEnv() {
    const file = path.join(ROOT, '.env');
    if (!fs.existsSync(file)) return;
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$/);
        if (m && !(m[1] in process.env)) {
            process.env[m[1]] = m[2].replace(/^["']|["']$/g, '').trim();
        }
    }
}

async function main() {
    loadEnv();
    const { Client } = require(path.join(ROOT, 'node_modules', 'pg'));
    const client = new Client({
        connectionString: process.env.SUPABASE_DB_URL,
        ssl: process.env.PGSSL_VERIFY === '1' ? { rejectUnauthorized: true } : { rejectUnauthorized: false },
    });
    await client.connect();
    // the guard is written against the app's dbAdapter, which resolves to rows
    const db = { query: async (sql, params = []) => (await client.query(sql, params)).rows };

    const rows = await db.query(`
        SELECT id, product_name, category, size, sku_key, quantity,
               to_char(updated_at,'YYYY-MM-DD') AS updated_day,
               (updated_at AT TIME ZONE 'UTC')::text AS updated_at
          FROM manual_inventory ORDER BY product_name, size, id`);
    say(`hub rows: ${rows.length}`);

    /* 1. the guard's own lookup, exercised against real data */
    const sample = rows.filter((_, i) => i % 25 === 0);
    let checked = 0, hitBySql = 0;
    for (const r of sample) {
        const twin = await dupGuard.findTwinInDb(db, { productName: r.product_name, size: r.size });
        checked++;
        if (twin && twin.all.length > 1) hitBySql++;
    }
    say(`guard SQL probe: ${checked} lookups ran clean, ${hitBySql} found a twin`);

    /* 2. group the whole table by name+size using the same expression */
    const groups = new Map();
    for (const r of rows) {
        const k = dupGuard.normNameSize(r.product_name, r.size);
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(r);
    }
    const dupes = [...groups.entries()].filter(([, list]) => list.length > 1);
    const wastedUnits = dupes.reduce((s, [, list]) => {
        const live = dupGuard.pickSurvivor(list);
        return s + list.filter(r => r.sku_key !== live.sku_key).reduce((x, r) => x + (Number(r.quantity) || 0), 0);
    }, 0);
    console.log(`\nDUPLICATE PRODUCT+SIZE GROUPS: ${dupes.length}`
        + `  (${dupes.reduce((s, [, l]) => s + l.length - 1, 0)} extra rows, `
        + `${wastedUnits} units sitting on the non-live row)`);

    /* 3. which row is still moving — movements per sku_key over the last 14 days */
    let recent = new Map();
    try {
        const mv = await db.query(`
            SELECT sku_key, COUNT(*)::int AS n, MAX(created_at) AS last
              FROM inventory_adjustments
             WHERE created_at > now() - interval '14 days'
             GROUP BY sku_key`);
        recent = new Map(mv.map(r => [r.sku_key, r]));
    } catch (e) { say('movement read failed:', e.message); }

    dupes.sort((a, b) => a[0].localeCompare(b[0]));
    const csv = ['group,live_sku_key,sku_key,id,product_name,size,quantity,updated_day,movements_14d,last_movement'];
    for (const [key, list] of dupes) {
        const live = dupGuard.pickSurvivor(list);
        const detail = list.map(r => `${r.sku_key}=${r.quantity}u@${r.updated_day}`).join(' | ');
        const marker = list.length > 2 ? '⚠' : '•';
        console.log(`${marker} ${key.replace('|', ' / ')}  → live ${live.sku_key}`);
        console.log(`    ${detail}`);
        for (const r of list) {
            const m = recent.get(r.sku_key);
            console.log(`      ${r.sku_key === live.sku_key ? 'KEEP' : 'merge'} ${r.sku_key.padEnd(34)}`
                + ` ${String(r.quantity).padStart(4)}u  ${r.updated_day}`
                + `  movements14d ${m ? `${m.n}${m.last ? ' last ' + new Date(m.last).toISOString().slice(0, 16) : ''}` : 'none'}`);
            csv.push([key, live.sku_key, r.sku_key, r.id, `"${String(r.product_name).replace(/"/g, '""')}"`,
                r.size, r.quantity, r.updated_day, m ? m.n : 0, m && m.last ? new Date(m.last).toISOString() : ''].join(','));
        }
    }

    if (dupes.length === 0) console.log('  none — one row per product+size');

    const out = arg('csv', path.join(ROOT, 'tmp', `inventory-duplicate-rows-${new Date().toISOString().slice(0, 10)}.csv`));
    if (out) {
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, csv.join('\n') + '\n');
        console.log(`\nlist written: ${out}`);
    }
    console.log('\nNothing was written to the database. Merging these rows is a separate,');
    console.log('signed-off step (scripts/apply-inventory-sync.js --phases=keys).');
    await client.end();
}

main().catch(e => { console.error('audit failed:', e.message); process.exit(1); });
