#!/usr/bin/env node
/*
 * Applies tmp/inventory-sync-plan-<date>.json — the merge map produced by
 * scripts/build-inventory-sync-map.js.
 *
 *      DRY RUN IS THE DEFAULT. Nothing is written without --apply.
 *
 *   node scripts/apply-inventory-sync.js [--date 2026-12-02]
 *       [--phases=keys,quantities,zoho,shopify] [--only "HENLEY"] [--limit 5]
 *       [--signoff "<who>"] [--apply]
 *       [--fresh-after 2026-12-02T12:30:00Z] [--raw-count | --skip-fresh]
 *       [--show 6] [--show-payloads] [--probe-apply]
 *       [--zoho-location <id>] [--zoho-adjust-account <id>] [--zoho-date <YYYY-MM-DD>]
 *       [--zoho-probe]
 *
 *   --apply requires --signoff "<name>", which lands in inventory_adjustments
 *   .performed_by, and a filled-in review sheet: a row is executed only when
 *   MERGE_MAP 'Reviewer confirms (Y/N)' or PRODUCT_DECISIONS 'Confirmed by
 *   operator (Y/N)' says Y. Everything else is reported as unconfirmed and
 *   skipped, because the plan is a proposal about 200 SKUs of someone else's
 *   stock, not a queue.
 *
 * Phases
 *   keys        merge duplicate Stock Room rows onto one survivor key and
 *               rename it to the Shopify-derived key (operator decision).
 *               Deleting a duplicate DESTROYS its units, so the survivor's
 *               report quantity is written in the same transaction — the two
 *               are not separable and this script will not pretend otherwise.
 *   quantities  report closing stock onto rows that need no merge, and create
 *               the rows the report counts but the system never tracked.
 *               REBASE is the default: a row touched after --fresh-after (18:00
 *               IST on the report date) is written as closing + the movements
 *               booked since, read back from inventory_adjustments, so a stale
 *               sheet cannot hand back stock that has already shipped.
 *               --raw-count writes the sheet number as-is (the movements are
 *               then undone); --skip-fresh refuses those rows instead.
 *   zoho        builds Books payloads from the per-product MAP / CREATE / SKIP
 *               column. Creates are POST /items with opening stock; existing
 *               items get POST /inventoryadjustments, re-measured against live
 *               stock before each document is posted. Both need ids that only
 *               Zoho knows (warehouse location, adjustment account) — see
 *               --zoho-probe. The dry run prints the exact payloads.
 *   shopify     MEASUREMENT ONLY. Reports what the corrected Stock Room would
 *               do to Shopify levels and writes the SKU list for the Stock
 *               Room ⇄ Shopify workbench, which already has the guarded push
 *               (live levels, per-SKU failures, scope-abort detection). This
 *               script does not reimplement it.
 *
 * Writes are one transaction per SKU group, serialised, with a rollback file
 * (tmp/inventory-sync-rollback-<date>.json) holding every before-image. The
 * audit rows in inventory_adjustments are the durable version of the same
 * thing: a retired row is recoverable from its 'merge_retire' entry.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'tmp');

// name+size twin detection, shared with the hub's write paths: an INSERT here must
// not become the next duplicate row for a shirt the Stock Room already tracks.
const dupGuard = require(path.join(ROOT, 'src', 'services', 'inventoryDupGuard'));

// must match scripts/build-inventory-sync-map.js
const PLAN_VERSION = 'inv-sync-1';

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
loadEnv();

const opts = {};
{
    const argv = process.argv.slice(2);
    for (let i = 0; i < argv.length; i++) {
        const m = argv[i].match(/^--([^=]+)(?:=(.*))?$/);
        if (!m) continue;
        if (m[2] !== undefined) { opts[m[1]] = m[2] === '' ? true : m[2]; continue; }
        // accept "--flag value" as well as "--flag=value" — operators type spaces
        const next = argv[i + 1];
        if (next !== undefined && !/^--/.test(next)) { opts[m[1]] = next; i++; }
        else opts[m[1]] = true;
    }
}
const arg = (n, dflt) => (opts[n] === undefined || opts[n] === true ? dflt : opts[n]);
const flag = (n) => opts[n] === true;

const APPLY = flag('apply');
const DATE = arg('date', '2026-12-02');
const PHASES = String(arg('phases', 'keys,quantities')).split(',').map(s => s.trim()).filter(Boolean);
const ONLY = flag('only') ? null : arg('only', null);
const LIMIT = flag('limit') ? null : Number(arg('limit', 0));
const QUIET = flag('quiet');
const say = (...a) => { if (!QUIET) console.log(...a); };
const head = (t) => console.log(`\n══ ${t} ${'═'.repeat(Math.max(0, 58 - t.length))}`);

const { normKey } = require('../src/services/shopifyInventorySync');
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : (parseInt(v, 10) || 0));

/* ── 1. plan ── */
function readPlan() {
    const file = path.resolve(arg('plan', path.join(OUT_DIR, `inventory-sync-plan-${DATE}.json`)));
    if (!fs.existsSync(file)) {
        console.error(`❌ no plan at ${file}\n   run: node scripts/build-inventory-sync-map.js --date ${DATE}`);
        process.exit(1);
    }
    const plan = JSON.parse(fs.readFileSync(file, 'utf8'));
    // A plan whose matching rules changed would be replayed with the wrong
    // merge targets, so refuse instead of guessing (this bit a bulk backfill
    // that replayed a pre-canary plan file verbatim).
    if (plan.planVersion !== PLAN_VERSION) {
        console.error(`❌ plan version ${plan.planVersion} ≠ ${PLAN_VERSION} — rebuild it:`);
        console.error('   node scripts/build-inventory-sync-map.js');
        process.exit(1);
    }
    return { plan, file };
}

/* ── 2. operator confirmations from the review sheet ── */
const yes = (v) => /^y(es)?$/i.test(String(v || '').trim());
function readConfirmations(planFile) {
    const sheet = path.resolve(arg('confirm-sheet',
        planFile.replace(/inventory-sync-plan-/, 'inventory-sync-map-').replace(/\.json$/, '.xlsx')));
    const out = { rows: new Map(), products: new Map(), present: false, path: sheet };
    if (!fs.existsSync(sheet)) return out;
    const XLSX = require(path.join(ROOT, 'node_modules', 'xlsx'));
    const wb = XLSX.readFile(sheet);
    const grab = (name) => (wb.Sheets[name] ? XLSX.utils.sheet_to_json(wb.Sheets[name], { defval: '' }) : []);
    for (const r of grab('MERGE_MAP')) {
        if (yes(r['Reviewer confirms (Y/N)'])) {
            out.rows.set(`${String(r['Product Name']).trim().toLowerCase()}|${String(r['Size']).trim().toUpperCase()}`, true);
        }
    }
    for (const r of grab('PRODUCT_DECISIONS')) {
        const name = String(r['Product (report spelling)'] || '').trim();
        if (!name) continue;
        out.products.set(name.toLowerCase(), {
            confirmed: yes(r['Confirmed by operator (Y/N)']),
            // anything typed here is a decision; the suggestion lives in its own
            // column precisely so a pre-filled hint can never read as a yes
            zoho: String(r['Zoho decision — operator types MAP / CREATE / SKIP'] || '').trim().toUpperCase().split(/\s+/)[0] || '',
        });
    }
    out.present = true;
    return out;
}
function confirmed(conf, a) {
    const k = `${String(a.reportName).trim().toLowerCase()}|${String(a.size).trim().toUpperCase()}`;
    return conf.rows.get(k) === true || (conf.products.get(String(a.reportName).trim().toLowerCase()) || {}).confirmed === true;
}
const rowAllowed = (conf, a) => !APPLY || confirmed(conf, a);

/* ── 3. Stock Room work: merge keys + apply report quantities ── */
async function loadLive(db) {
    const r = await db.query(`SELECT id, product_name, category, size, sku_key, quantity, reorder_level,
        to_char(updated_at,'YYYY-MM-DD') AS updated, (updated_at AT TIME ZONE 'UTC')::text AS updated_ts
        FROM manual_inventory`);
    return {
        byId: new Map(r.rows.map(x => [x.id, x])),
        byKey: new Map(r.rows.map(x => [normKey(x.sku_key), x])),
        rows: r.rows,
    };
}

/**
 * Physical movements booked since the count. The sheet is a photograph of one
 * moment; every sale, exchange, RTO and bulk movement after it is already in
 * the Stock Room, so the number to write is closing + those movements. Without
 * this, importing yesterday's count hands back ~300 units that left the building
 * afterwards — and the storefront sells them.
 *
 * 'sync' and 'shopify_pull' are excluded on purpose: they REWRITE a quantity,
 * they do not move stock, so summing them would double-count the import itself.
 */
async function loadMovements(db, cutoff) {
    // Both tables store `timestamp without time zone` holding UTC. Passing a JS
    // Date makes pg send local wall time with an offset ('2026-12-02T18:00:00
    // +05:30'), and Postgres DROPS the offset against a naive column — the
    // window silently starts 5.5h late and booked movements go missing, which
    // here would mean rebasing onto a stale count. Send the UTC literal.
    const cutoffUtc = new Date(cutoff).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '');
    const r = await db.query(
        `SELECT sku_key, SUM(quantity_change)::int AS delta, COUNT(*)::int AS n
           FROM inventory_adjustments
          WHERE created_at > $1::timestamp
            AND adjustment_type NOT IN ('sync','shopify_pull','merge_retire')
          GROUP BY sku_key`, [cutoffUtc]);
    return { byKey: new Map(r.rows.map(x => [x.sku_key, { delta: num(x.delta), n: num(x.n) }])), rows: r.rows, cutoffUtc };
}

/**
 * Turn plan actions into validated write groups. Every check runs against the
 * LIVE table, not the plan: the plan is hours old and the store sells shirts.
 * A group whose shape moved (row deleted, key taken, row edited today) is
 * skipped with a reason rather than forced through.
 */
function buildDbWork(plan, live, conf, freshAfter, movements) {
    const groups = [];
    for (const a of plan.actions) {
        const g = { a, survivor: null, retire: [], insert: null, skip: null, done: [], delta: 0, target: a.closing };
        const doKeys = PHASES.includes('keys');
        const doQty = PHASES.includes('quantities');

        if (ONLY && !String(a.reportName).toUpperCase().includes(String(ONLY).toUpperCase())) {
            g.skip = 'filtered out by --only';
            groups.push(g); continue;
        }
        if (!rowAllowed(conf, a)) { g.skip = 'not confirmed on the review sheet'; groups.push(g); continue; }

        const merge = (a.retire || []).length > 0;
        if (merge && !doKeys) { g.skip = 'needs the keys phase (not selected)'; groups.push(g); continue; }
        if (!merge && !doQty && doKeys) { g.skip = 'needs the quantities phase (not selected)'; groups.push(g); continue; }

        if (a.action === 'CREATE_ROW') {
            if (!doQty) { g.skip = 'quantities phase not selected'; groups.push(g); continue; }
            const holder = live.byKey.get(normKey(a.targetKey));
            if (holder) { g.skip = `target key already exists (id ${holder.id}, qty ${holder.quantity})`; groups.push(g); continue; }
            // a key can accrue movements after its row was deleted by hand; the
            // fresh row has to inherit them or the count contradicts the ledger
            const cKeys = [...new Set([a.targetKey, ...(a.hubKeys || [])])];
            const cDelta = cKeys.reduce((s, k) => s + (((movements && movements.byKey.get(k)) || {}).delta || 0), 0);
            const cQty = flag('raw-count') ? a.closing : a.closing + cDelta;
            if (cQty < 0) { g.skip = `count ${a.closing} + booked ${cDelta} is negative`; groups.push(g); continue; }
            g.delta = cDelta;
            g.target = cQty;
            if (cDelta) g.movedNote = `${a.closing} counted + ${cDelta > 0 ? '+' : ''}${cDelta} booked on this key since the count`;
            g.insert = {
                product_name: a.displayName, category: a.category || null, size: a.displaySize,
                sku_key: a.targetKey, quantity: cQty, reorder_level: num(a.reorder),
            };
            groups.push(g); continue;
        }

        if (!a.hubIds.length) { g.skip = 'no Stock Room row and not a create'; groups.push(g); continue; }

        // survivor must still be there and still be the row the plan chose
        const surv = a.survivorId ? live.byId.get(a.survivorId) : null;
        if (!surv) {
            // rows disappear when someone tidies the Stock Room by hand; if the
            // key survived under another id the merge is effectively done
            const stillLive = a.hubIds.filter(id => live.byId.has(id));
            if (!stillLive.length) { g.skip = 'already applied (rows gone)'; g.done = a.hubIds; groups.push(g); continue; }
            g.skip = `survivor row ${a.survivorId} no longer exists (${stillLive.length} other rows live)`;
            groups.push(g); continue;
        }
        const keyTaken = live.byKey.get(normKey(a.targetKey));
        if (keyTaken && keyTaken.id !== surv.id) {
            g.skip = `target key ${a.targetKey} held by row ${keyTaken.id}, not the survivor`;
            groups.push(g); continue;
        }
        // live timestamps beat plan timestamps — the sheet was counted at a
        // moment, and a row written after that moment holds stock it never saw
        const fresh = [surv, ...a.retire.map(r => live.byId.get(r.id)).filter(Boolean)]
            .filter(r => new Date(r.updated_ts) > freshAfter);
        // movements booked since the count, across every key of this group (a
        // sale may have decremented the duplicate that is about to be retired)
        const groupKeys = [...new Set([surv.sku_key, a.targetKey, ...a.retire.map(r => r.sku_key), ...a.hubKeys])];
        // the parentheses matter: `s + x || 0` parses as `(s + x) || 0`, so one
        // key with no ledger row would wipe the whole group's accumulated delta
        const booked = (k) => ((movements && movements.byKey.get(k)) || {}).delta || 0;
        const delta = groupKeys.reduce((s, k) => s + booked(k), 0);
        const mvCount = groupKeys.reduce((s, k) => s + (((movements && movements.byKey.get(k)) || {}).n || 0), 0);
        g.delta = delta;
        g.target = a.closing + delta;
        // mvCount, not delta: a row can have ten movements that net to zero and
        // still be explained. Only a write the ledger cannot account for is a
        // reason to refuse the sheet.
        if (fresh.length && !mvCount && !flag('raw-count')) {
            g.skip = `touched after the count (${fresh[0].updated_ts}) with nothing booked — an unexplained write, not a sale`;
            groups.push(g); continue;
        }
        if (fresh.length && flag('skip-fresh')) {
            g.skip = `newer than the count and --skip-fresh was given (${fresh[0].sku_key} @ ${fresh[0].updated_ts})`;
            groups.push(g); continue;
        }
        if (flag('raw-count') || !fresh.length) g.target = a.closing;   // the sheet number, movements and all
        if (g.target < 0) {
            g.skip = `count ${a.closing} + booked ${delta} is negative`;
            groups.push(g); continue;
        }
        if (fresh.length && mvCount) g.movedNote = `${a.closing} counted + ${delta >= 0 ? '+' : ''}${delta} booked since (${mvCount} movements)`;
        else if (fresh.length) g.movedNote = `${a.closing} counted; the hub was written after the count with nothing in the ledger`;

        const sameKey = normKey(surv.sku_key) === normKey(a.targetKey);
        const sameQty = num(surv.quantity) === g.target;
        const sameName = surv.product_name === a.displayName && String(surv.size).toUpperCase() === a.displaySize;
        if (sameKey && sameQty && sameName && !merge) { g.skip = 'already applied'; groups.push(g); continue; }

        g.survivor = {
            row: surv,
            changed: !sameKey || !sameQty || !sameName,
            to: {
                sku_key: a.targetKey, product_name: a.displayName, size: a.displaySize,
                category: a.category || surv.category, quantity: g.target,
                reorder_level: num(a.reorder) || surv.reorder_level,
            },
        };
        for (const r of a.retire) {
            const liveRow = live.byId.get(r.id);
            if (!liveRow) { g.done.push(r.id); continue; }              // retired on an earlier run
            if (normKey(liveRow.sku_key) !== normKey(r.sku_key)) {
                g.skip = `duplicate row ${r.id} was renamed since the plan (${liveRow.sku_key})`;
                g.retire = []; break;
            }
            if (liveRow.id === surv.id) { g.skip = 'retire list contains the survivor'; g.retire = []; break; }
            g.retire.push(liveRow);
        }
        if (merge && !g.retire.length && !g.survivor.changed) g.skip = 'already applied';
        groups.push(g);
    }
    return groups;
}

async function logAdjustment(client, e) {
    // dedupe is scoped to this run (ctx.ts is one instant per run): a second run
    // against the same reference must still record what it changed, or the
    // durable undo path goes quiet exactly when someone needs it
    const dup = await client.query(
        `SELECT 1 FROM inventory_adjustments WHERE reference = $1 AND sku_key = $2 AND adjustment_type = $3 AND created_at = $4 LIMIT 1`,
        [e.reference, e.sku_key, e.type, e.ts]);
    if (dup.rows.length) return false;
    await client.query(
        `INSERT INTO inventory_adjustments
            (sku_key, product_name, size, adjustment_type, quantity_change, quantity_before, quantity_after,
             reference, notes, performed_by, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [e.sku_key, e.product_name, e.size, e.type, e.after - e.before, e.before, e.after,
         e.reference, e.notes, e.performedBy, e.ts]);
    return true;
}

/** One group = one transaction: a deleted duplicate and its audit row cannot
 *  be separated by a crash, or the units are gone with no trace.
 *  ctx.probe runs the whole thing and rolls it back — the only way to prove the
 *  SQL and the audit shape without touching anyone's stock. */
async function applyGroup(client, g, ctx) {
    const { reference, performedBy, ts } = ctx;
    await client.query('BEGIN');
    try {
        if (g.insert) {
            const ins = g.insert;
            // The plan groups rows by name, so this only fires on a rename it could
            // not see. Creating a second row for one product+size is the bug, not the
            // fix — block the group and let the operator merge it deliberately.
            const twins = await client.query(
                `SELECT id, sku_key, quantity FROM manual_inventory WHERE ${dupGuard.twinKeyExpr('product_name', 'size')} = $1`,
                [dupGuard.normNameSize(ins.product_name, ins.size)]);
            if (twins.rows.length) {
                throw new Error(`refusing to create ${ins.sku_key}: row ${twins.rows[0].id} ${twins.rows[0].sku_key} already holds this product+size (${twins.rows[0].quantity}u)`);
            }
            const r = await client.query(
                `INSERT INTO manual_inventory (product_name, category, size, sku_key, quantity, reorder_level, updated_at)
                 VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (sku_key) DO NOTHING RETURNING id`,
                [ins.product_name, ins.category, ins.size, ins.sku_key, ins.quantity, ins.reorder_level, ts]);
            if (!r.rows.length) throw new Error(`sku_key ${ins.sku_key} appeared during the run`);
            await logAdjustment(client, {
                sku_key: ins.sku_key, product_name: ins.product_name, size: ins.size, type: 'sync',
                before: 0, after: ins.quantity, reference, performedBy, ts,
                notes: `Row created from Daily Inventory Report (${ctx.reportDate}) — no Stock Room row existed`,
            });
        }
        if (g.survivor && g.survivor.changed) {
            const { row, to } = g.survivor;
            await client.query(
                `UPDATE manual_inventory SET sku_key=$1, product_name=$2, size=$3, category=$4,
                        quantity=$5, reorder_level=$6, updated_at=$7
                  WHERE id=$8 AND sku_key=$9`,
                [to.sku_key, to.product_name, to.size, to.category, to.quantity, to.reorder_level, ts, row.id, row.sku_key]);
            const upd = await client.query('SELECT 1 FROM manual_inventory WHERE id=$1', [row.id]);
            if (!upd.rows.length) throw new Error(`survivor row ${row.id} vanished mid-transaction`);
            const moved = normKey(row.sku_key) !== normKey(to.sku_key);
            await logAdjustment(client, {
                sku_key: to.sku_key, product_name: to.product_name, size: to.size, type: 'sync',
                before: num(row.quantity), after: to.quantity, reference, performedBy, ts,
                notes: `Report ${ctx.reportDate}${g.movedNote ? `: ${g.movedNote}` : ''}`
                    + (moved ? `; key ${row.sku_key} → ${to.sku_key}` : '')
                    + (g.retire.length ? `; merged ${g.retire.length} duplicate row(s)` : ''),
            });
        }
        for (const r of g.retire) {
            await client.query('DELETE FROM manual_inventory WHERE id=$1', [r.id]);
            // the audit row keys on the DEAD row, not the survivor: replaying
            // merge_retire by reference is what puts the row back, so it has to
            // carry the retired row's own identity and quantity
            await logAdjustment(client, {
                sku_key: r.sku_key, product_name: r.product_name, size: r.size, type: 'merge_retire',
                before: num(r.quantity), after: 0, reference, performedBy, ts,
                notes: `Duplicate of ${g.a.targetKey} (survivor row ${g.survivor ? g.survivor.row.id : 'new'}) — retired, its units are counted once there`
                    + (g.movedNote ? `; group rebased: ${g.movedNote}` : ''),
            });
        }
        if (ctx.probe) {
            // read the audit rows back from inside the transaction — after the
            // rollback there is nothing left to show
            const aud = await client.query(
                `SELECT sku_key, adjustment_type, quantity_change, quantity_before, quantity_after, notes
                   FROM inventory_adjustments WHERE reference = $1 ORDER BY id`, [reference]);
            await client.query('ROLLBACK');
            return { ok: true, audit: aud.rows };
        }
        await client.query('COMMIT');
        return { ok: true };
    } catch (e) {
        await client.query('ROLLBACK');
        return { ok: false, error: e.message };
    }
}

/* ── 4. Zoho payloads ── */
/**
 * The per-product MAP / CREATE / SKIP column drives this. Two ids are needed
 * that only the tenant knows — the warehouse location and the account stock
 * adjustments post to — so without them the payloads are built and printed but
 * never sent. `adjustInventory` in zohoService targets Zoho Inventory v1
 * (item_details); these documents are Books v3 (line_items/quantity_adjusted),
 * which is the API our item reads come from, so the payloads go through
 * zohoRequest directly rather than through that helper.
 */
function buildZohoWork(plan, conf, targetQty) {
    const creates = [], lines = [], parents = new Map(), blockers = [], skipped = { undecided: 0, skip: 0, settled: 0 };
    const seenProducts = new Set(), decidedProducts = new Set();
    const seenCreate = new Set();
    for (const a of plan.actions) {
        if (ONLY && !String(a.reportName).toUpperCase().includes(String(ONLY).toUpperCase())) continue;
        const prod = String(a.reportName).trim().toLowerCase();
        seenProducts.add(prod);
        const dec = (conf.products.get(prod) || {}).zoho || '';
        if (!dec) { skipped.undecided++; continue; }
        decidedProducts.add(prod);
        if (dec === 'SKIP') { skipped.skip++; continue; }
        if (!['MAP', 'CREATE'].includes(dec)) { blockers.push({ name: a.reportName, reason: `unknown Zoho decision "${dec}"` }); continue; }
        if (!rowAllowed(conf, a) && dec !== 'SKIP') { skipped.undecided++; blockers.push({ name: `${a.reportName} ${a.size}`, reason: 'decision typed but the row/product is not confirmed (Y)' }); continue; }

        if (dec === 'CREATE') {
            const c = a.zohoCreate;
            if (!c) { blockers.push({ name: `${a.reportName} ${a.size}`, reason: 'no create spec (an item already matched — use MAP)' }); continue; }
            if (!c.rate) { blockers.push({ name: `${a.reportName} ${a.size}`, reason: 'NEEDS_RATE — no Shopify price and no family item to copy' }); continue; }
            if (!c.purchase_account_id) { blockers.push({ name: `${a.reportName} ${a.size}`, reason: 'NEEDS_ACCOUNT — catalog exposes no COGS account' }); continue; }
            if (seenCreate.has(normKey(c.name))) { blockers.push({ name: c.name, reason: 'two report rows propose one item name' }); continue; }
            seenCreate.add(normKey(c.name));
            const opening = targetQty(a);
            creates.push({
                reportName: a.reportName, size: a.size,
                payload: {
                    name: c.name, sku: c.sku, rate: c.rate, unit: c.unit || 'pcs',
                    item_type: 'inventory', product_type: 'goods',
                    track_inventory: true, can_be_sold: true, can_be_purchased: true,
                    purchase_rate: c.purchase_rate || undefined,
                    purchase_account_id: c.purchase_account_id,
                    hsn_or_sac: c.hsn_or_sac || undefined,
                    description: `Daily Inventory Report ${plan.reportDate}`,
                    // opening stock is per location in Books; without a location
                    // the item is created empty and needs an adjustment after
                    ...(flag('zoho-location') ? { locations: [{
                        location_id: String(arg('zoho-location')), initial_stock: String(opening),
                        initial_stock_rate: String(c.rate),
                    }] } : {}),
                },
                opening,
                needsLocation: !flag('zoho-location') && opening !== 0,
            });
            if (c.split_parent && !parents.has(c.split_parent.item_id)) {
                parents.set(c.split_parent.item_id, { item_id: c.split_parent.item_id, name: c.split_parent.name, soh: c.split_parent.soh });
            }
            continue;
        }

        // MAP: the item already exists, so correct its stock to the number the
        // Stock Room holds (or is about to hold). The plan's drift is measured
        // against the sheet; the sheet is older than the ledger, so it is
        // recomputed here rather than reused.
        if (!a.zohoItemId) { blockers.push({ name: `${a.reportName} ${a.size}`, reason: 'MAP chosen but no item matched — use CREATE' }); continue; }
        if (a.zohoStock === null || a.zohoStock === undefined) { blockers.push({ name: `${a.reportName} ${a.size}`, reason: `item ${a.zohoName} is not stock-tracked — MAP cannot adjust it` }); continue; }
        const to = targetQty(a);
        const drift = to - num(a.zohoStock);
        if (!drift) { skipped.settled++; continue; }
        const prior = lines.find(l => l.item_id === a.zohoItemId);
        if (prior && prior.reportName !== a.reportName) {
            blockers.push({ name: `${a.reportName} ${a.size}`, reason: `item ${a.zohoName} already claimed by ${prior.reportName} ${prior.size}` });
            continue;
        }
        lines.push({
            item_id: a.zohoItemId, name: a.zohoName, reportName: a.reportName, size: a.size,
            quantity_adjusted: drift, from: num(a.zohoStock), to,
        });
    }
    return { creates, lines, parents: [...parents.values()], blockers, skipped,
        products: { seen: seenProducts.size, decided: decidedProducts.size } };
}

function zohoAdjustmentPayloads(zw, plan) {
    const account = flag('zoho-adjust-account') ? String(arg('zoho-adjust-account')) : null;
    const location = flag('zoho-location') ? String(arg('zoho-location')) : null;
    // back-dating to the count day is the honest date, but a closed accounting
    // period rejects it — --zoho-date overrides when that happens
    const date = String(arg('zoho-date', plan.reportDate));
    const CH = 25;
    const out = [];
    for (let i = 0; i < zw.lines.length; i += CH) {
        const src = zw.lines.slice(i, i + CH);
        out.push({
            // .body is the exact POST payload; .src keeps the intent so the
            // sender can re-measure each item against live stock first
            body: {
                date,
                reason: 'Physical count — Daily Inventory Report',
                reference_number: `INVSYNC-${plan.reportDate}-${out.length + 1}`,
                adjustment_type: 'quantity',
                ...(location ? { location_id: location } : {}),
                line_items: src.map(l => ({
                    item_id: l.item_id, name: l.name, quantity_adjusted: l.quantity_adjusted,
                    ...(account ? { adjustment_account_id: account } : {}),
                    ...(location ? { location_id: location } : {}),
                })),
            },
            src,
        });
    }
    return out;
}

/** Read-only discovery of the two ids the Zoho writes need. */
async function zohoProbe() {
    const { zohoRequest, BOOKS_BASE } = require('../src/services/zohoService');
    head('Zoho probe (read-only)');
    try {
        const loc = await zohoRequest('get', `${BOOKS_BASE()}/locations`);
        const ls = loc.locations || [];
        console.log(`locations (${ls.length}):`);
        ls.forEach(l => console.log(`   ${l.location_id}  ${l.location_name}${l.is_shop_location ? ' [shop]' : ''} — ${l.address_line_1 || ''}`));
    } catch (e) { console.warn('⚠️ GET /locations failed:', e.message); }
    try {
        const acc = await zohoRequest('get', `${BOOKS_BASE()}/accounts`, null, { account_type: 'expense', per_page: 200 });
        const as = acc.accounts || [];
        const cand = as.filter(a => /inventor|stock|adjust|shrink|wast|damag|outgo/i.test(a.account_name || ''));
        console.log(`\nexpense accounts: ${as.length}, adjustment candidates: ${cand.length}`);
        (cand.length ? cand : as.slice(0, 40)).forEach(a => console.log(`   ${a.account_id}  ${a.account_name}  (${a.account_type}/${a.account_sub_type || ''})`));
    } catch (e) { console.warn('⚠️ GET /accounts failed:', e.message); }
    console.log('\nPass what you choose as --zoho-location <id> --zoho-adjust-account <id>.');
}

/**
 * Re-measure one adjustment document against live Books stock before sending it.
 * The item cache is up to 24h old and every invoice in between has moved stock,
 * so the plan-time drift is a proposal, not an instruction: the number to send
 * is (Stock Room target − stock on hand right now).
 */
async function recheckDoc(zohoRequest, BOOKS_BASE, doc, report) {
    const keep = [];
    for (const l of doc.src) {
        let soh;
        try {
            const res = await zohoRequest('get', `${BOOKS_BASE()}/items/${l.item_id}`);
            if (!res.item) throw new Error(res.message || 'item not readable');
            soh = num(res.item.stock_on_hand);
        } catch (e) {
            report.failed.push({ where: `GET item ${l.name}`, error: e.message });
            if (/scope|permission|not authorized|401|403/i.test(e.message)) throw e;
            continue;                                        // unverified → not sent
        }
        const adj = l.to - soh;
        if (!adj) { report.settled++; continue; }
        if (adj !== l.quantity_adjusted) report.retargeted++;
        keep.push({ item_id: l.item_id, name: l.name, quantity_adjusted: adj });
    }
    doc.body.line_items = doc.body.line_items
        .filter(li => keep.some(k => k.item_id === li.item_id))
        .map(li => ({ ...li, quantity_adjusted: keep.find(k => k.item_id === li.item_id).quantity_adjusted }));
    return doc;
}

async function runZohoWork(zw, payloads) {
    const { zohoRequest, BOOKS_BASE } = require('../src/services/zohoService');
    const report = { created: 0, adjusted: 0, existed: 0, settled: 0, retargeted: 0, failed: [] };
    if (!flag('zoho-location') || !flag('zoho-adjust-account')) {
        console.error('❌ zoho phase needs --zoho-location and --zoho-adjust-account (run with --zoho-probe to list them)');
        process.exitCode = 1;
        return report;
    }
    // canary first: Zoho's sign convention for quantity_adjusted is the one
    // thing here that cannot be checked without asking the API. Write one
    // adjustment, read the item back, and stop if the stock went the other way.
    const canary = payloads[0];
    if (canary) {
        try {
            await recheckDoc(zohoRequest, BOOKS_BASE, canary, report);
        } catch (e) {
            console.error(`❌ could not re-measure the canary document: ${e.message}`);
            return report;
        }
        if (!canary.body.line_items.length) {
            console.log('ℹ️ canary document needs no adjustment after re-measuring; nothing sent');
            payloads = payloads.slice(1);
        } else {
            const first = canary.body.line_items[0];
            const before = await zohoRequest('get', `${BOOKS_BASE()}/items/${first.item_id}`);
            await zohoRequest('post', `${BOOKS_BASE()}/inventoryadjustments`, canary.body);
            const after = await zohoRequest('get', `${BOOKS_BASE()}/items/${first.item_id}`);
            const delta = num(after.item && after.item.stock_on_hand) - num(before.item && before.item.stock_on_hand);
            if (delta !== first.quantity_adjusted) {
                report.failed.push({ where: 'canary', error: `sent ${first.quantity_adjusted}, stock moved ${delta} — sign/location semantics differ, halting` });
                console.error(`❌ canary adjustment did not behave as sent (${first.quantity_adjusted} → ${delta}). Nothing else was written.`);
                return report;
            }
            report.adjusted += canary.body.line_items.length;
            console.log(`✅ canary adjustment ok: ${canary.body.line_items.length} line item(s)`);
            payloads = payloads.slice(1);
        }
    }
    for (const c of zw.creates) {
        try {
            // the name may have appeared since the map ran — Books rejects a
            // duplicate item name, and a silent create would double the catalog
            const hit = await zohoRequest('get', `${BOOKS_BASE()}/items`, null, { name: c.payload.name });
            const same = (hit.items || []).find(i => normKey(i.name) === normKey(c.payload.name));
            if (same) { report.existed++; console.log(`⏭  ${c.payload.name} already exists (${same.item_id}) — not created`); continue; }
            const res = await zohoRequest('post', `${BOOKS_BASE()}/items`, c.payload);
            if (!res.item_id) throw new Error(res.message || JSON.stringify(res).slice(0, 160));
            report.created++;
            console.log(`✅ created ${c.payload.name} (${res.item_id}) opening ${c.payload.locations ? c.payload.locations[0].initial_stock : 0}`);
        } catch (e) {
            report.failed.push({ where: `create ${c.payload.name}`, error: e.message });
            if (/scope|permission|not authorized/i.test(e.message)) break;
        }
    }
    for (const p of payloads) {
        try {
            await recheckDoc(zohoRequest, BOOKS_BASE, p, report);
            if (!p.body.line_items.length) { console.log(`⏭  ${p.body.reference_number}: every item already at target`); continue; }
            await zohoRequest('post', `${BOOKS_BASE()}/inventoryadjustments`, p.body);
            report.adjusted += p.body.line_items.length;
            console.log(`✅ ${p.body.reference_number}: ${p.body.line_items.length} line item(s)`);
        } catch (e) {
            report.failed.push({ where: (p.body || {}).reference_number, error: e.message });
            if (/scope|permission|not authorized/i.test(e.message)) break;
        }
    }
    return report;
}

/* ── 5. Shopify: measurement + handoff, never a write ── */
function buildShopifyWork(plan, targetQty) {
    const s = { add: 0, remove: 0, zero: 0, equal: 0, noVariant: 0, unitsAdd: 0, unitsRemove: 0, keys: [] };
    for (const a of plan.actions) {
        if (ONLY && !String(a.reportName).toUpperCase().includes(String(ONLY).toUpperCase())) continue;
        const here = (a.shopifyQty || [])[0];
        if (here === undefined) { s.noVariant++; continue; }
        const want = targetQty(a);
        const delta = want - num(here);
        if (delta > 0) { s.add++; s.unitsAdd += delta; }
        else if (delta < 0) { s.remove++; s.unitsRemove += -delta; }
        else { s.equal++; continue; }
        if (want === 0) s.zero++;
        s.keys.push(a.targetKey);
    }
    return s;
}

/* ── main ── */
(async () => {
    if (flag('zoho-probe')) { await zohoProbe(); return; }
    const { plan, file } = readPlan();
    const conf = readConfirmations(file);
    head(`inventory sync apply — plan ${path.basename(file)}`);
    console.log(`mode            : ${APPLY ? '🔴 APPLY (writes will happen)' : '🔍 DRY RUN (nothing is written)'}`);
    console.log(`phases          : ${PHASES.join(', ') || '(none)'}`);
    console.log(`report date     : ${plan.reportDate}   plan version: ${plan.planVersion}`);
    console.log(`actions in plan : ${plan.actions.length}`);
    console.log(`review sheet    : ${conf.present ? conf.path : '⚠ not found — every row counts as unconfirmed'}`);
    console.log(`confirmed rows  : ${conf.rows.size} by SKU, ${[...conf.products.values()].filter(p => p.confirmed).length} by product`);
    if (APPLY && !flag('signoff')) {
        console.error('❌ --apply needs --signoff "<who>", which is recorded against every row written');
        process.exit(1);
    }
    if (APPLY && !conf.present) { console.error('❌ --apply needs the filled-in review sheet'); process.exit(1); }
    const unknown = PHASES.filter(p => !['keys', 'quantities', 'zoho', 'shopify'].includes(p));
    if (unknown.length) { console.error('❌ unknown phase(s):', unknown.join(',')); process.exit(1); }

    const needsDb = PHASES.some(p => p === 'keys' || p === 'quantities');
    // the count happened at a moment, not on a date: the cutoff is stored in the
    // plan (default 18:00 IST on the report date) so the apply step cannot drift
    // away from the instant the map was built against
    const freshAfter = new Date(arg('fresh-after', (plan.rules && plan.rules.cutoff) || `${plan.reportDate}T12:30:00Z`));
    console.log(`count cutoff    : rows updated after ${freshAfter.toISOString()} are newer than the sheet`);
    const ctx = {
        reference: `invsync-${plan.reportDate}`,
        performedBy: String(arg('signoff', 'dry-run')).slice(0, 100),
        ts: new Date().toISOString(),
        reportDate: plan.reportDate,
    };

    let client = null, live = null, movements = null, groups = [];
    if (needsDb || PHASES.includes('zoho') || PHASES.includes('shopify')) {
        const { Client } = require(path.join(ROOT, 'node_modules', 'pg'));
        client = new Client({
            connectionString: process.env.SUPABASE_DB_URL,
            // same session-pooler setting as src/database/db.js; PGSSL_VERIFY=1 to pin
            ssl: process.env.PGSSL_VERIFY === '1' ? { rejectUnauthorized: true } : { rejectUnauthorized: false },
        });
        await client.connect();
        live = await loadLive(client);
        movements = await loadMovements(client, freshAfter);
        console.log(`movements booked since ${movements.cutoffUtc} UTC: ${movements.rows.length} keys, net ${movements.rows.reduce((s, x) => s + num(x.delta), 0)} units`);
    }
    if (needsDb) {
        groups = buildDbWork(plan, live, conf, freshAfter, movements);
    }
    // What the Stock Room should hold for a SKU is the single number every other
    // system gets reconciled against — the Zoho/Shopify phases must follow the
    // hub, not the stale sheet, or the three disagree by exactly the movements
    // booked after the count. Priority: the write about to happen, then the live
    // row (a standalone Zoho run happens after the hub has settled), then the
    // rebased count, then the sheet number.
    const byKey = new Map(groups.filter(g => !g.skip).map(g => [normKey(g.a.targetKey), g]));
    let fallbacks = 0;
    const targetQty = (a) => {
        const g = byKey.get(normKey(a.targetKey));
        if (g) return g.insert ? g.insert.quantity : g.target;
        const row = live && (live.byKey.get(normKey(a.targetKey))
            || (a.hubIds || []).map(id => live.byId.get(id)).find(Boolean));
        if (row) return num(row.quantity);
        if (!live) return a.closing;                     // no DB: the sheet is all there is
        const delta = [...new Set([a.targetKey, ...(a.hubKeys || [])])]
            .reduce((s, k) => s + (((movements && movements.byKey.get(k)) || {}).delta || 0), 0);
        fallbacks++;
        return a.closing + (flag('raw-count') ? 0 : delta);
    };

    let zw = null, payloads = null, sh = null;
    if (PHASES.includes('zoho')) {
        zw = buildZohoWork(plan, conf, targetQty);
        payloads = zohoAdjustmentPayloads(zw, plan);
    }
    if (PHASES.includes('shopify')) sh = buildShopifyWork(plan, targetQty);
    if (fallbacks) say(`( ${fallbacks} SKUs had no row and no pending write — reconciled to the count plus booked movements )`);

    /* ── report ── */
    // bucket the skip reasons, or every skipped row becomes its own tally line
    const bucketOf = (g) => g.skip
        ? g.skip.replace(/\s*\(.*$/, '').split(/[:,]/)[0].replace(/\s+/g, ' ').trim().slice(0, 46)
        : 'to apply';
    const tally = {};
    for (const g of groups) tally[bucketOf(g)] = (tally[bucketOf(g)] || 0) + 1;
    const will = groups.filter(g => !g.skip);
    const freshSkips = groups.filter(g => /touched after the count|newer than the count/.test(g.skip || ''));
    // The honest number is the group total: a merge moves a duplicate's units
    // onto the survivor, so adding "deleted units" to "quantity writes" would
    // count the same shirts twice. Compare what the table holds against what the
    // report says it holds.
    let corUp = 0, corDown = 0, retireUnits = 0;
    for (const g of will) {
        const before = (g.survivor ? num(g.survivor.row.quantity) : 0) + g.retire.reduce((s, r) => s + num(r.quantity), 0);
        const after = g.insert ? g.insert.quantity : g.target;
        corUp += Math.max(0, after - before);
        corDown += Math.max(0, before - after);
        retireUnits += g.retire.reduce((s, r) => s + num(r.quantity), 0);
    }

    if (needsDb) {
        head(`Stock Room — ${will.length} of ${groups.length} groups ready`);
        console.log(tally);
        console.log(`counting correction: +${corUp} / −${corDown} units (net ${corUp - corDown})`);
        console.log(`   ${retireUnits} of those units sit on duplicate rows: retiring them does not lose stock, it stops counting the same shirts twice`);
        const rebased = will.filter(g => g.movedNote);
        if (rebased.length) {
            const net = rebased.reduce((s, g) => s + g.delta, 0);
            console.log(`   ↻ ${rebased.length} groups were counted before the Stock Room moved, so they are written as count + booked movements (net ${net >= 0 ? '+' : ''}${net} units). This is the difference between importing yesterday's count and trusting it.`);
            rebased.slice(0, 3).forEach(g => console.log(`      ${g.a.targetKey.padEnd(40)} ${g.movedNote}`));
            if (rebased.length > 3) console.log(`      … ${rebased.length - 3} more`);
        }
        if (freshSkips.length) {
            console.log(`   ⚠ ${freshSkips.length} groups hold ${freshSkips.reduce((s, g) => s + (g.a.hubQty || []).reduce((x, y) => x + num(y), 0), 0)} units and were written after the count with NO movement booked — an unexplained edit, so the sheet does not overwrite it:`);
            freshSkips.slice(0, 4).forEach(g => console.log(`      ${g.a.targetKey.padEnd(40)} ${(g.skip || '').slice(0, 78)}`));
            if (freshSkips.length > 4) console.log(`      … ${freshSkips.length - 4} more`);
        }
        console.log(`rows to create ${will.filter(g => g.insert).length}, duplicate rows to retire ${will.reduce((s, g) => s + g.retire.length, 0)}, rows to update ${will.filter(g => g.survivor).length}`);
        const sample = will.slice(0, Number(arg('show', 6)));
        for (const g of sample) {
            if (g.insert) console.log(`  + create   ${String(g.insert.sku_key).padEnd(42)} ${g.insert.quantity}u`);
            if (g.survivor) {
                const r = g.survivor.row, to = g.survivor.to;
                console.log(`  ~ ${String(r.sku_key).padEnd(42)} ${r.quantity}u → ${to.quantity}u`
                    + (normKey(r.sku_key) !== normKey(to.sku_key) ? `   key → ${to.sku_key}` : '')
                    + (g.movedNote ? `   ${g.movedNote}` : '')
                    + (r.product_name !== to.product_name ? `\n      name → ${to.product_name} [${to.size}]` : ''));
            }
            for (const d of g.retire) console.log(`    − retire ${String(d.sku_key).padEnd(42)} ${d.quantity}u  id ${d.id}, last ${d.updated_ts}`);
        }
        if (will.length > sample.length) say(`  … ${will.length - sample.length} more`);
    }

    if (zw) {
        head('Zoho Books');
        console.log(`creates ${zw.creates.length} · adjustment lines ${zw.lines.length} · parents to split ${zw.parents.length}`);
        console.log(`decisions: ${zw.products.decided} of ${zw.products.seen} products (rows waiting ${zw.skipped.undecided}, skipped ${zw.skipped.skip}, already at target ${zw.skipped.settled}, blocked ${zw.blockers.length})`);
        if (!zw.creates.length) console.log('  (no CREATE decisions on the sheet yet — PRODUCT_DECISIONS · Zoho decision)');
        console.log('  adjustment targets are measured against the Stock Room number, not the sheet: a count is stale the moment it is taken, the hub is not');
        for (const c of zw.creates.slice(0, Number(arg('show', 6)))) {
            console.log(`  + ${c.payload.name.padEnd(46)} ${String(c.payload.sku).padEnd(34)} ${c.payload.rate}${c.needsLocation ? '  ⚠ needs --zoho-location for opening stock' : ''}`);
        }
        for (const l of zw.lines.slice(0, Number(arg('show', 6)))) {
            console.log(`  ~ ${String(l.name).padEnd(46)} ${l.from} → ${l.to}  (${l.quantity_adjusted > 0 ? '+' : ''}${l.quantity_adjusted})`);
        }
        if (zw.blockers.length) {
            console.log('  ⚠ blocked:');
            zw.blockers.slice(0, 12).forEach(b => console.log(`     ${b.name}: ${b.reason}`));
            if (zw.blockers.length > 12) console.log(`     … ${zw.blockers.length - 12} more`);
        }
        if (zw.parents.length) {
            console.log(`  style-level parents found (${zw.parents.length}) — retiring their stock needs its own decision:`);
            zw.parents.slice(0, 8).forEach(p => console.log(`     ${p.name} (${p.item_id}) ${p.soh}u`));
        }
        console.log(`  adjustment documents that would be sent: ${payloads.length} (dated ${arg('zoho-date', plan.reportDate)}; --zoho-date if that period is closed)`);
        if (APPLY) console.log('  each document is re-measured against live stock before it is posted, ≤25 lines, serialised through the shared token cache');
    }

    if (sh) {
        head('Shopify (measurement only)');
        console.log(`after the merge the Stock Room would ask Shopify for: ${sh.add} up / ${sh.remove} down (${sh.zero} to zero)`);
        console.log(`units up ${sh.unitsAdd} / down ${sh.unitsRemove} · ${sh.equal} already equal · ${sh.noVariant} not on Shopify`);
        const out = path.join(OUT_DIR, `inventory-sync-shopify-skus-${plan.reportDate}.txt`);
        fs.writeFileSync(out, sh.keys.join('\n') + '\n');
        console.log(`SKU list for the workbench push: ${out}`);
        console.log('the push itself belongs to the Stock Room ⇄ Shopify workbench — it re-reads live');
        console.log('levels and stops on a scope rejection; this script does not duplicate that.');
    }

    /* ── write ── */
    // --probe-apply runs the real SQL against the real table inside a transaction
    // and rolls it back. A dry run proves the plan; only this proves the writes.
    if (flag('probe-apply') && needsDb && will.length) {
        head('Write probe — executed, then rolled back');
        if (APPLY) { console.error('❌ --probe-apply and --apply together makes no sense'); process.exit(1); }
        const snap = await client.query('SELECT COUNT(*)::int n, COALESCE(SUM(quantity),0)::int units, max(updated_at)::text last FROM manual_inventory');
        const pick = [];
        const withRetire = will.filter(g => g.retire.length);
        const withCreate = will.filter(g => g.insert);
        const plain = will.filter(g => !g.retire.length && !g.insert);
        for (const list of [withRetire, withCreate, plain]) if (list.length) pick.push(list[0]);
        const probeCtx = { ...ctx, probe: true };
        for (const g of pick) {
            const res = await applyGroup(client, g, probeCtx);
            console.log(`  ${g.a.targetKey}: ${res.ok ? 'sql ok' : '❌ ' + res.error}`);
            (res.audit || []).forEach(a => console.log(`     ↳ ${a.adjustment_type} ${a.sku_key} ${a.quantity_before}→${a.quantity_after} (${a.quantity_change})  ${String(a.notes).slice(0, 76)}`));
            if (!res.ok) { process.exitCode = 1; break; }
        }
        const after = await client.query('SELECT COUNT(*)::int n, COALESCE(SUM(quantity),0)::int units, max(updated_at)::text last FROM manual_inventory');
        // only rows and units are compared: the storefront is live, so a sale in
        // the second this probe ran really does move max(updated_at)
        const same = snap.rows[0].n === after.rows[0].n && snap.rows[0].units === after.rows[0].units;
        console.log(`  table after rollback: ${after.rows[0].n} rows / ${after.rows[0].units} units (was ${snap.rows[0].n} / ${snap.rows[0].units}) — ${same ? '✅ nothing was kept' : '❌ CHANGED, investigate before any --apply'}`);
        if (!same) process.exitCode = 1;
    }
    let applied = { groups: 0, rows: 0, deleted: 0, created: 0, failures: [] };
    if (APPLY && needsDb) {
        head('Applying Stock Room writes');
        const rollback = { reference: ctx.reference, performedBy: ctx.performedBy, deleted: [], updated: [], created: [] };
        for (const g of will) {
            if (LIMIT && applied.groups >= LIMIT) { console.log(`⏸ stopped at --limit ${LIMIT}`); break; }
            const res = await applyGroup(client, g, ctx);
            if (!res.ok) { applied.failures.push({ key: g.a.targetKey, error: res.error }); console.error(`❌ ${g.a.targetKey}: ${res.error}`); continue; }
            applied.groups++;
            if (g.insert) { applied.created++; rollback.created.push(g.insert.sku_key); }
            if (g.survivor) { applied.rows++; rollback.updated.push(g.survivor.row); }
            for (const r of g.retire) { applied.deleted++; rollback.deleted.push(r); }
        }
        const rb = path.join(OUT_DIR, `inventory-sync-rollback-${plan.reportDate}.json`);
        fs.writeFileSync(rb, JSON.stringify({ reference: ctx.reference, performedBy: ctx.performedBy, ...rollback }, null, 2));
        console.log(`✅ groups ${applied.groups} · keys renamed/qty set ${applied.rows} · created ${applied.created} · retired ${applied.deleted} · failures ${applied.failures.length}`);
        console.log(`   rollback file: ${rb}`);
    } else if (!APPLY) {
        head('Nothing was written');
        console.log('dry run — add --apply --signoff "<name>" once the sheet is confirmed');
        if (zw && (zw.creates.length || zw.lines.length)) {
            console.log('sample Zoho adjustment lines (--show-payloads for the whole document):');
            console.log(JSON.stringify((payloads[0] && payloads[0].body.line_items) || (zw.creates[0] || {}).payload || {}, null, 2)
                .split('\n').slice(0, 14).join('\n'));
        }
    }
    // Zoho gets its own command on purpose: the Stock Room merge decides WHICH
    // item a SKU is, so the Books payloads built before it are stale the moment
    // a key is renamed. Run --phases=zoho after the Stock Room has settled.
    if (APPLY && zw && (zw.creates.length || zw.lines.length)) {
        if (PHASES.length === 1 && PHASES[0] === 'zoho') {
            head('Writing Zoho Books');
            const r = await runZohoWork(zw, payloads);
            console.log(`✅ Zoho: items created ${r.created} · adjustment lines ${r.adjusted} · already at target ${r.settled} · re-measured ${r.retargeted} · name taken ${r.existed} · failures ${r.failed.length}`);
            r.failed.forEach(f => console.error(`❌ ${f.where}: ${f.error}`));
        } else {
            console.log('\nℹ️ Zoho payloads were built but not sent — run them on their own:');
            console.log('   node scripts/apply-inventory-sync.js --phases=zoho --apply --signoff "<name>" \\');
            console.log('       --zoho-location <id> --zoho-adjust-account <id>');
        }
    }
    if (!APPLY && flag('show-payloads') && payloads) {
        head('Sample Zoho payloads');
        console.log(JSON.stringify((payloads[0] || {}).body || (zw && zw.creates[0] && zw.creates[0].payload) || {}, null, 2));
    }

    if (client) await client.end();
    console.log('');
})().catch(e => {
    console.error('\nFAILED:', e.message);
    if (!QUIET) console.error(e.stack.split('\n').slice(0, 4).join('\n'));
    process.exit(1);
});
