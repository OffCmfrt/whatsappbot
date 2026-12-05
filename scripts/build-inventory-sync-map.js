#!/usr/bin/env node
/*
 * Builds the inventory merge map: Daily Inventory Report → Stock Room
 * (manual_inventory) → Shopify variant → Zoho Books catalog item, and writes a
 * review workbook plus a machine-readable plan.
 *
 * READ-ONLY. Selects from Postgres, GETs the Shopify catalog and the Zoho item
 * list, writes only local files under tmp/. Nothing is inserted, updated or
 * pushed — the plan it produces is applied (if at all) by a separate, approved
 * step.
 *
 *   node scripts/build-inventory-sync-map.js [--date 2026-12-02] [--refresh-zoho] [--quiet]
 *
 *   --fresh-after <ISO>  instant the physical count happened (default 18:00 IST
 *   on --date). Hub rows written after it hold stock the report has not seen,
 *   so the apply step rebases them (closing + movements booked since) instead
 *   of overwriting them, and refuses when nothing was booked.
 *
 * Zoho catalog is cached to tmp/zoho-items-cache.json (reused for 24h) because
 * every re-run re-pays the pagination cost against a 10k/day org quota.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const REPORT = process.env.INV_REPORT
    || '/Users/sunny/Downloads/OFFCOMFRT/Daily Inventory Report DECEMBER-26.xlsx';
const OUT_DIR = path.join(ROOT, 'tmp');
const ZOHO_CACHE = path.join(OUT_DIR, 'zoho-items-cache.json');

// Bumped whenever the MEANING of a plan field changes (key rule, Zoho model).
// scripts/apply-inventory-sync.js refuses a plan it was not written for.
const PLAN_VERSION = 'inv-sync-1';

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
loadEnv();

const args = process.argv.slice(2);
const getArg = (name, dflt) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const QUIET = args.includes('--quiet');
const say = (...a) => { if (!QUIET) console.log(...a); };

/* ── key conventions, imported from the shipped code so this map cannot
      drift from what the live sync does ── */
const { normKey, variantSkuKey } = require('../src/services/shopifyInventorySync');
const { nameKey, pickMatchingItem, parseItemName, normName, famKeyOf } = require('../src/services/zohoItemResolver');

// scripts/import-inventory-report.js rule (report name + size → manual_inventory key)
function generateSkuKey(productName, size) {
    const base = String(productName || '').trim().toLowerCase()
        .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const sz = String(size || '').trim().toLowerCase();
    return sz ? `${base}-${sz}` : base;
}
// whitespace/punctuation-insensitive name compare (Zoho + Shopify titles differ)
const aliasNorm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : (parseInt(v, 10) || 0));

/**
 * The catalog's dominant spelling: `PRODUCT ( COLOUR ) - SIZE`. The report
 * already writes the colour in parentheses, so only spacing is normalised —
 * nameKey() treats "HENLEY - 001(B) - M" and "HENLEY - 001 ( B ) - M" as the
 * same item, so this is presentation, not matching.
 */
function zohoEmitName(name, size) {
    const raw = String(name || '').trim();
    const m = raw.match(/^(.*?)\s*\(\s*([^)]*?)\s*\)\s*$/);
    const base = (m ? m[1] : raw).trim();
    const color = m ? m[2].trim() : '';
    const sz = String(size || '').trim().toUpperCase();
    return color ? `${base} ( ${color} ) - ${sz}` : `${base} - ${sz}`;
}

/* ── 1. report ── */
function readReport(targetDate, cutoff) {
    const XLSX = require(path.join(ROOT, 'node_modules', 'xlsx'));
    const wb = XLSX.readFile(REPORT);
    const rows = XLSX.utils.sheet_to_json(wb.Sheets['Daily Stock Add'], { header: 1, raw: true, defval: null });
    const hd = rows[7];
    if (!hd || hd[1] !== 'Product Name') throw new Error('unexpected Daily Stock Add header row');
    const col = {};
    hd.forEach((h, i) => { if (h) col[String(h).trim()] = i; });
    const serialOf = (str) => {
        const [y, m, d] = str.split('-').map(Number);
        return XLSX.utils.date_to_rgb({ y, m, d, D: 0 }).s;
    };
    const picked = [];
    const seen = new Set();
    for (const r of rows.slice(8)) {
        const serial = r[col['Date']];
        const name = r[col['Product Name']];
        if (typeof serial !== 'number' || !name) continue;
        const cell = XLSX.SSF.parse_date_code(serial);
        const iso = `${cell.y}-${String(cell.m).padStart(2, '0')}-${String(cell.d).padStart(2, '0')}`;
        if (iso !== targetDate) continue;
        const size = String(r[col['Size']] ?? '').trim();
        const key = `${aliasNorm(name)}|${size.toUpperCase()}`;
        if (seen.has(key)) {
            picked.push({ flag: `DUPLICATE report row for ${name} ${size} — second occurrence kept out` });
            continue;
        }
        seen.add(key);
        picked.push({
            date: iso, name: String(name), category: r[col['Category']] || null, size,
            opening: num(r[col['OPENING STOCK']]), sold: num(r[col['STOCK OUT']]),
            rtoIn: num(r[col['RTO/EXCHANGE']]), bulkIn: num(r[col['BULK IN']]),
            defective: num(r[col['Defective Pcs']]), closing: num(r[col['CLOSING STOCK']]),
            reorder: num(r[col['REORDER']]), status: r[col['REORDER STATUS']] || null,
        });
    }
    // prior day, for the carry-over check on the ledger itself
    const prev = new Map();
    if (cutoff) {
        for (const r of rows.slice(8)) {
            const serial = r[col['Date']];
            if (typeof serial !== 'number') continue;
            const cell = XLSX.SSF.parse_date_code(serial);
            const iso = `${cell.y}-${String(cell.m).padStart(2, '0')}-${String(cell.d).padStart(2, '0')}`;
            if (iso !== cutoff) continue;
            prev.set(`${aliasNorm(r[col['Product Name']])}|${String(r[col['Size']] ?? '').trim().toUpperCase()}`,
                num(r[col['CLOSING STOCK']]));
        }
    }
    return { rows: picked.filter(r => r.name), prev, cutoff };
}

/* ── 2. stock room ── */
async function readHub() {
    const { Client } = require(path.join(ROOT, 'node_modules', 'pg'));
    // same session-pooler setting the app's pool uses (src/database/db.js);
    // set PGSSL_VERIFY=1 to require full verification.
    const db = new Client({
        connectionString: process.env.SUPABASE_DB_URL,
        ssl: process.env.PGSSL_VERIFY === '1' ? { rejectUnauthorized: true } : { rejectUnauthorized: false },
    });
    await db.connect();
    const inv = await db.query(`
        SELECT id, product_name, category, size, sku_key, quantity, reorder_level,
               to_char(updated_at,'YYYY-MM-DD') AS updated,
               (updated_at AT TIME ZONE 'UTC')::text AS updated_ts
        FROM manual_inventory ORDER BY product_name, size, id`);
    let aliases = { rows: [] };
    try {
        // live table maps free-text order/report names onto SHOPIFY ids
        aliases = await db.query('SELECT id, raw_name, raw_size, product_id, variant_id FROM inventory_name_aliases');
    } catch (e) { say('inventory_name_aliases select failed:', e.message); }
    let adj = null;
    try {
        adj = await db.query(`SELECT sku_key, MAX(created_at) AS last_sync
                              FROM inventory_adjustments WHERE adjustment_type = 'sync'
                              GROUP BY sku_key`);
    } catch (e) { say('inventory_adjustments select failed:', e.message); }
    await db.end();
    return {
        rows: inv.rows, aliases: aliases.rows || [],
        lastSync: adj ? Object.fromEntries(adj.rows.map(r => [r.sku_key, r.last_sync])) : {},
    };
}

/* ── 3. shopify ── */
async function readShopify() {
    if (!process.env.SHOPIFY_SHOP_URL && !process.env.SHOPIFY_STORE) {
        return { ok: false, reason: 'no SHOPIFY_SHOP_URL in env' };
    }
    try {
        const shopify = require('../src/services/shopifyService');
        const catalog = await shopify.getProductCatalog(true);
        // title → variants, keyed the way the report writes names
        const byTitle = new Map();
        const byHandle = new Map();
        const variantByKey = new Map();
        for (const p of catalog || []) {
            const t = aliasNorm(p.title);
            if (!byTitle.has(t)) byTitle.set(t, []);
            byTitle.get(t).push(p);
            if (p.handle) byHandle.set(normKey(p.handle), p);
            for (const v of p.variants || []) {
                variantByKey.set(String(v.id), variantSkuKey(p.handle, v.title));
                if (v.sku) variantByKey.set(String(v.sku).toLowerCase(), variantSkuKey(p.handle, v.title));
            }
        }
        return { ok: true, catalog, byTitle, byHandle, variantByKey };
    } catch (e) {
        return { ok: false, reason: e.message };
    }
}

/* ── 4. zoho catalog (cached; 2 calls for ~380 items) ── */
async function readZoho(forceRefresh) {
    const fresh = () => {
        if (forceRefresh || !fs.existsSync(ZOHO_CACHE)) return null;
        try {
            const c = JSON.parse(fs.readFileSync(ZOHO_CACHE, 'utf8'));
            if (Date.now() - new Date(c.fetched_at).getTime() < 24 * 3600 * 1000) return c.items;
        } catch (e) { /* corrupt cache — refetch */ }
        return null;
    };
    const cached = fresh();
    if (cached) { say(`Zoho catalog from cache (${cached.length} items, <24h old)`); return cached; }
    const zoho = require('../src/services/zohoService');
    const items = [];
    for (let page = 1; page <= 10; page++) {
        const batch = await zoho.searchItem({ per_page: 200, page });
        items.push(...batch);
        if (batch.length < 200) break;
    }
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(ZOHO_CACHE, JSON.stringify({ fetched_at: new Date().toISOString(), count: items.length, items }));
    say(`Zoho catalog fetched: ${items.length} items → ${path.relative(ROOT, ZOHO_CACHE)}`);
    return items;
}

/* ── Zoho proposal matcher ──
 * The Books catalog is hand-maintained and NOT uniformly per-size: some styles
 * exist as `NAME ( COLOUR ) - SIZE` rows, some only as a style-level parent
 * ("COTTON SLUB FULL SLEEVES TSHIRT"), and many items are expense/asset lines
 * with no stock_on_hand at all. A strict key equality therefore reports false
 * gaps, so every row gets a tier + the evidence the reviewer needs to confirm
 * or reject it. Rejects are listed, never dropped.
 */
function buildZohoIndex(items) {
    const byKey = new Map();
    const colorSet = new Set();
    const parsed = [];
    for (const it of items || []) {
        const p = parseItemName(it.name);
        const k = nameKey(it.name);
        if (!byKey.has(k)) byKey.set(k, []);
        byKey.get(k).push(it);
        if (p.color && p.color.length > 2) colorSet.add(p.color);
        parsed.push({ it, p, toks: toksOf(it.name) });
    }
    return { byKey, parsed, colorSet, template: zohoTemplate(items) };
}

/**
 * Defaults for creating a missing Zoho item. Nothing is invented: the modal
 * unit/accounts of the real catalog are used, and a style family that already
 * exists lends its rate, HSN and accounts so a new size matches its siblings
 * (Books posts COGS through purchase_account_id, so a wrong value there is an
 * accounting error, not a cosmetic one).
 */
function zohoTemplate(items) {
    const tracked = (items || []).filter(i => i.item_type === 'inventory');
    const mode = (f) => {
        const m = new Map();
        for (const i of tracked) {
            const v = i[f];
            if (v === undefined || v === null || v === '') continue;
            m.set(v, (m.get(v) || 0) + 1);
        }
        const top = [...m.entries()].sort((a, b) => b[1] - a[1])[0];
        return top ? top[0] : null;
    };
    const family = new Map();          // famKeyOf(base) → best sibling to copy
    const score = (i) => (Number(i.rate) > 0 ? 4 : 0) + (i.sku ? 2 : 0)
        + (parseItemName(i.name).size ? 1 : 0);
    for (const i of tracked) {
        const fk = famKeyOf(parseItemName(i.name).base);
        if (!fk) continue;
        const prev = family.get(fk);
        if (!prev || score(i) > score(prev)) family.set(fk, i);
    }
    return {
        unit: mode('unit') || 'pcs',
        item_type: 'inventory',
        product_type: 'goods',
        account_id: mode('account_id'),
        purchase_account_id: mode('purchase_account_id'),
        hsn_or_sac: mode('hsn_or_sac'),
        family,
    };
}

// plural/singular is not a product distinction ("FULL SLEEVE" vs "FULL SLEEVES")
const stem = (t) => (t.length > 3 && t.endsWith('S') ? t.slice(0, -1) : t);
const toksOf = (s) => new Set(String(s || '').toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean).map(stem));

/**
 * Does `other` name the same product as `report`? Two-sided rule:
 *   • every product word of the report must appear in `other` (so a report row
 *     saying HALF-001 can never claim the full-sleeve row), and
 *   • `other` may add only a style NUMBER ("- 001") or the spelled-out colour,
 *     never another product word — otherwise "HENLEY - 001 ( B )" would absorb
 *     "HENLEY HALF-001 ( B )" and merge two products' stock.
 * Colour is compared canonically via the shipped parser, so (B) ≡ ( BLACK )
 * but ( B ) never ≡ ( W ). Failing safe here means an extra row in the
 * orphan list, which a human sees; a false merge is silent.
 */
function nameCovers(report, other) {
    const A = toksOf(report), B = toksOf(other);
    if (!A.size || !B.size) return false;
    const ca = parseItemName(report).color, cb = parseItemName(other).color;
    if (ca && cb && ca !== cb) return false;
    const need = [...A].filter(t => !(t.length === 1 && (ca || cb)));
    if (!need.length || !need.every(t => B.has(t))) return false;
    const colourWord = ca && ca === cb ? ca : '';
    const extra = [...B].filter(t => t.length > 1 && !A.has(t) && !/^\d+$/.test(t) && t !== normName(colourWord));
    return extra.length === 0;
}

function proposeZoho(index, name, size) {
    const emit = `${String(name).trim()} - ${size}`;
    const exact = index.byKey.get(nameKey(emit));
    if (exact && exact.length) {
        const pick = pickMatchingItem(exact, emit);
        return { tier: exact.length > 1 ? 'HIGH_DUP' : 'HIGH', item: pick, alts: exact.filter(i => i !== pick), score: 99 };
    }
    const p = parseItemName(emit);
    const rToks = toksOf(name); rToks.add(normKey(size).toUpperCase());
    const rColor = p.color || [...index.colorSet].find(c => c.length > 2 && normName(name).includes(normName(c))) || '';
    const rLead = (String(name).toUpperCase().match(/[A-Z0-9]+/) || [''])[0];
    // meaningless qualifiers the catalog omits; HALF/FULL/ACID etc. are NOT
    // dropped — they distinguish products, so their absence must cost a match
    const DROP = new Set(['PCS', 'PC', 'PIECE', 'PIECES', 'THE', 'AND', 'OF']);
    const rNameToks = [...rToks].filter(t => t !== normKey(size).toUpperCase() && !DROP.has(t));
    const covered = [];
    const hits = [];
    const near = [];
    for (const { it, p: ip, toks } of index.parsed) {
        if (ip.size && normKey(ip.size) !== normKey(size)) continue;
        if (ip.color && rColor && ip.color !== rColor) continue;
        let shared = 0;
        for (const t of rToks) if (t && toks.has(t)) shared++;
        const lead = !!(ip.size && rLead && String(it.name).toUpperCase().startsWith(rLead));
        // every product-name token must appear in the catalog name (case/spacing
        // ignored): a report row saying EMBRODIARY may never land on the plain
        // vest item, because that silently deducts stock from another product
        const covers = rNameToks.length > 0 && rNameToks
            // single-letter colour codes (B/W/G) are already compared canonically
            // above — the catalog writes "( BLACK )" where the report writes "(B)"
            .filter(t => t.length > 1 || !ip.color)
            .every(t => toks.has(t));
        const cand = { it, shared, lead, sizeKnown: !!ip.size, covers };
        if (covers && ip.size) covered.push(cand);
        else if (shared >= 3 || (lead && shared >= 2)) hits.push(cand);
        else if (shared >= 2) near.push(cand);
    }
    // a per-size item always beats a style-level parent, whatever the overlap
    const rank = (a, b) => (b.sizeKnown - a.sizeKnown) || (b.shared - a.shared)
        || String(a.it.item_id).localeCompare(String(b.it.item_id));
    covered.sort(rank); hits.sort(rank);
    if (covered.length) {
        const dup = covered.filter(c => c.shared === covered[0].shared).length > 1;
        return {
            tier: dup ? 'COVERED_AMBIGUOUS' : 'COVERED',
            item: covered[0].it,
            alts: covered.slice(1, 5).map(h => h.it),
            score: covered[0].shared, near: near.slice(0, 4).map(n => n.it),
        };
    }
    if (hits.length) {
        const tier = hits[0].sizeKnown ? 'NEEDS_MAPPING' : 'AGGREGATE_PARENT';
        return { tier, item: hits[0].it, alts: hits.slice(1, 5).map(h => h.it), score: hits[0].shared, near: near.slice(0, 4).map(n => n.it) };
    }
    return { tier: 'GAP', item: null, alts: [], near: near.slice(0, 4).map(n => n.it) };
}

/* ── matching ── */
function buildMap(report, hub, shopify, zohoIndex, aliasById, freshAfter) {
    const hubByNorm = new Map();      // aliasNorm(name)|SIZE → hub rows
    const hubByDerived = new Map();   // generateSkuKey(product_name,size) → hub rows
    const hubBySku = new Map(hub.rows.map(r => [normKey(r.sku_key), r]));
    const hubLead = new Map();        // first token → hub rows (for tolerant pass)
    for (const r of hub.rows) {
        const nk = `${aliasNorm(r.product_name)}|${String(r.size || '').trim().toUpperCase()}`;
        if (!hubByNorm.has(nk)) hubByNorm.set(nk, []);
        hubByNorm.get(nk).push(r);
        const dk = generateSkuKey(r.product_name, r.size);
        if (!hubByDerived.has(dk)) hubByDerived.set(dk, []);
        hubByDerived.get(dk).push(r);
        const lead = (String(r.product_name).toUpperCase().match(/[A-Z0-9]+/) || [''])[0];
        if (lead) {
            if (!hubLead.has(lead)) hubLead.set(lead, []);
            hubLead.get(lead).push(r);
        }
    }
    const matchedHub = new Set();
    const claimed = new Map();   // hub row id → report row that claimed it first
    const rows = [];

    for (const rep of report.rows) {
        const nk = `${aliasNorm(rep.name)}|${String(rep.size).trim().toUpperCase()}`;
        const importKey = generateSkuKey(rep.name, rep.size);
        const byName = hubByNorm.get(nk) || [];
        const byKey = hubByDerived.get(importKey) || [];
        const direct = hubBySku.get(normKey(importKey)) ? [hubBySku.get(normKey(importKey))] : [];
        let hubRows = [...new Set([...byName, ...byKey, ...direct])];
        // tolerant pass: the same product tracked under a differently spelled
        // row (and therefore a different sku_key) must join the merge group,
        // or the map retires two of three families and leaves the third live
        const lead = (String(rep.name).toUpperCase().match(/[A-Z0-9]+/) || [''])[0];
        const tolerant = (hubLead.get(lead) || []).filter(h =>
            normKey(h.size || '') === normKey(rep.size)
            && !hubRows.includes(h)
            && (nameCovers(rep.name, h.product_name) || normKey(h.sku_key) === normKey(importKey)));
        hubRows = [...hubRows, ...tolerant];
        for (const h of tolerant) h.__tolerant = true;
        hubRows.forEach(h => matchedHub.add(h.id));
        // two report rows claiming one hub row = the map itself is ambiguous
        const conflicts = hubRows.filter(h => claimed.has(h.id) && claimed.get(h.id) !== nk)
            .map(h => `${claimed.get(h.id)} (row ${h.id})`);

        // alias table: operator-confirmed free-text name → Shopify variant
        let aliasHit = null;
        for (const a of aliasById.values() || []) {
            if (aliasNorm(a.raw_name) === aliasNorm(rep.name) && normKey(a.raw_size || '') === normKey(rep.size)) { aliasHit = a; break; }
        }

        // Shopify: one product per report name, variant title = size.
        // Exact title first; then a token-coverage pass, because the store
        // writes "( BLACK )" where the sheet writes "(B)".
        let shopHits = [];
        const shopAmbiguity = [];
        let shopVia = null;
        if (shopify.ok) {
            let products = shopify.byTitle.get(aliasNorm(rep.name)) || [];
            if (products.length) shopVia = 'exact';
            if (!products.length) {
                products = (shopify.catalog || []).filter(p => nameCovers(rep.name, p.title));
                if (products.length) shopVia = 'tolerant';
            }
            for (const p of products) {
                const variants = (p.variants || []).filter(v =>
                    normKey(v.title) === normKey(rep.size));
                if (variants.length) {
                    shopHits.push(...variants.map(v => ({ product: p, variant: v, via: shopVia })));
                }
            }
            if (!shopHits.length && products.length) {
                shopAmbiguity.push(...products.map(p => `${p.handle} [${(p.variants || []).map(v => v.title || 'Default').join('/')}]`));
            }
        }
        // only an exact-title product may drive a key rename; a tolerant hit is
        // evidence for the reviewer, not a licence to rewrite the sku_key
        const shopKey = shopHits.length === 1 && shopHits[0].via === 'exact'
            ? variantSkuKey(shopHits[0].product.handle, shopHits[0].variant.title) : null;
        const aliasKey = aliasHit ? (shopify.variantByKey && shopify.variantByKey.get(String(aliasHit.variant_id))) : null;

        // Zoho: name convention is `PRODUCT ( COLOUR ) - SIZE`, tolerant match
        const zo = proposeZoho(zohoIndex, rep.name, rep.size);
        const zohoItem = zo.item;

        // target key: the Shopify-derived one when the row is on Shopify (or an
        // operator alias points at a variant), else the importer's name-derived key
        let targetKey = shopKey || aliasKey || importKey;
        let needsRename = false;
        if (byName.length && !byName.some(h => normKey(h.sku_key) === normKey(targetKey))) {
            needsRename = true;
        }

        // what the row is called once it sits on the target key: the Shopify
        // title when the exact product was found, the report spelling otherwise,
        // so the Stock Room never shows a name its own key contradicts
        const shopTitle = shopHits.length === 1 && shopHits[0].via === 'exact'
            ? shopHits[0].product.title : null;
        // nobody holds the target key yet: keep the row with the most stock,
        // tie-broken by the last write, so the survivor is the meaningful one
        const survivorId = (hubRows.find(h => normKey(h.sku_key) === normKey(targetKey))
            || hubRows.slice().sort((a, b) => (num(b.quantity) - num(a.quantity))
                || String(b.updated_ts).localeCompare(String(a.updated_ts)))[0] || {}).id || null;
        const survivorRow = hubRows.find(h => h.id === survivorId) || null;
        // the survivor is the row that GETS renamed to the target key, so it can
        // never be in the retire list — when no row already holds the target key
        // the fallback (most recently touched) would otherwise delete itself
        const retire = hubRows.filter(h => h.id !== survivorId)
            .map(h => ({ id: h.id, sku_key: h.sku_key, product_name: h.product_name,
                size: h.size, quantity: num(h.quantity), updated: h.updated, updated_ts: h.updated_ts }));
        // a hub row written after the count instant holds stock the sheet has
        // not seen yet (today's sales) — importing over it would erase them.
        // Compared as an instant, not a date: the table is UTC and the count is
        // taken on IST business days.
        const freshWrite = hubRows.some(h => new Date(h.updated_ts) > freshAfter);
        const shopPrice = shopHits.length ? (Number(shopHits[0].variant.price) || null) : null;

        // Zoho per-size item proposal (operator model: one item per size, style
        // parents split). Offered wherever no per-size item was found; whether
        // it is used automatically depends on the tier — NEEDS_MAPPING rows may
        // already have the right item under another spelling, so CREATE there
        // needs the operator to reject the mapped item first.
        const famTpl = zohoIndex.template.family.get(famKeyOf(parseItemName(rep.name).base)) || null;
        const offerCreate = zo.tier === 'GAP' || zo.tier === 'AGGREGATE_PARENT' || zo.tier === 'NEEDS_MAPPING';
        const zohoCreate = !offerCreate ? null : {
            name: zohoEmitName(rep.name, rep.size),
            sku: targetKey,
            rate: (famTpl && Number(famTpl.rate)) || shopPrice || null,
            purchase_rate: famTpl ? (Number(famTpl.purchase_rate) || null) : null,
            unit: (famTpl && famTpl.unit) || zohoIndex.template.unit,
            hsn_or_sac: (famTpl && famTpl.hsn_or_sac) || zohoIndex.template.hsn_or_sac || null,
            account_id: (famTpl && famTpl.account_id) || zohoIndex.template.account_id || null,
            purchase_account_id: (famTpl && famTpl.purchase_account_id) || zohoIndex.template.purchase_account_id || null,
            initial_stock: rep.closing,
            template_from: famTpl ? `${famTpl.name} (${famTpl.item_id})` : null,
            split_parent: zo.tier === 'AGGREGATE_PARENT' && zohoItem
                ? { item_id: zohoItem.item_id, name: zohoItem.name, soh: num(zohoItem.stock_on_hand) } : null,
        };

        let action;
        if (!hubRows.length) action = 'CREATE_ROW';
        else if (hubRows.length > 1 || conflicts.length) action = 'MERGE_DUP';
        else action = num(hubRows[0].quantity) === rep.closing ? (needsRename ? 'RENAME_KEY' : 'NO_CHANGE') : 'UPDATE_QTY';

        let zohoAction;
        if (zo.tier === 'GAP') zohoAction = 'CREATE_ITEM';
        else if (zo.tier === 'AGGREGATE_PARENT') zohoAction = 'CREATE_ITEM_SPLIT_PARENT';
        else if (zohoItem && !('stock_on_hand' in zohoItem)) zohoAction = 'NOT_TRACKED';
        else if (zo.tier === 'NEEDS_MAPPING' || zo.tier === 'COVERED_AMBIGUOUS') {
            zohoAction = (zo.tier === 'COVERED_AMBIGUOUS' ? 'PICK_ONE_OF_' : 'CONFIRM_')
                + (num(zohoItem.stock_on_hand) === rep.closing ? 'OK' : 'DRIFT');
        }
        else if (num(zohoItem.stock_on_hand) === rep.closing) zohoAction = 'OK';
        else zohoAction = 'DRIFT';

        rows.push({
            report: rep,
            conflicts,
            import_key: importKey,
            hub: hubRows,
            target_key: targetKey,
            needs_rename: needsRename,
            zoho: zohoItem,
            zoho_tier: zo.tier,
            zoho_dupes: zo.tier === 'HIGH_DUP' ? zo.alts : [],
            zoho_alts: (zo.alts || []).filter(i => i !== zohoItem),
            zoho_near: (zo.near || []).filter(i => i && i !== zohoItem),
            alias: aliasHit || null,
            shopify: shopHits,
            shopify_via: shopVia,
            shopify_ambiguous: shopAmbiguity,
            carryover_break: report.prev.has(nk) && rep.opening !== report.prev.get(nk)
                ? `opening ${rep.opening} ≠ ${report.cutoff} closing ${report.prev.get(nk)}` : null,
            action, zoho_action: zohoAction,
            hub_qty: hubRows.length ? hubRows.reduce((s, h) => s + num(h.quantity), 0) : null,
            survivor: survivorId,
            survivor_row: survivorRow ? {
                id: survivorRow.id, sku_key: survivorRow.sku_key, product_name: survivorRow.product_name,
                size: survivorRow.size, category: survivorRow.category,
                quantity: num(survivorRow.quantity), updated: survivorRow.updated,
                updated_ts: survivorRow.updated_ts,
            } : null,
            retire,
            fresh_write: freshWrite,
            display_name: shopTitle || String(rep.name).trim(),
            display_size: String(rep.size).trim().toUpperCase(),
            shopify_handles: [...new Set(shopHits.map(s => s.product.handle))],
            shopify_price: shopPrice,
            shopify_qty: shopHits.map(s => num(s.variant.inventory)),
            zoho_create: zohoCreate,
            drift: hubRows.length ? rep.closing - hubRows.reduce((s, h) => s + num(h.quantity), 0) : null,
            zoho_drift: zohoItem ? rep.closing - num(zohoItem.stock_on_hand) : null,
        });
        for (const h of hubRows) if (!claimed.has(h.id)) claimed.set(h.id, nk);
    }

    const orphans = hub.rows.filter(r => !matchedHub.has(r.id));
    const usedZoho = new Set(rows.filter(r => r.zoho).map(r => String(r.zoho.item_id)));
    const zohoUnmapped = (zohoIndex.parsed || [])
        .map(x => x.it)
        .filter(i => 'stock_on_hand' in i && !usedZoho.has(String(i.item_id)));
    return { rows, orphans, zohoUnmapped };
}

/* ── output ── */
function writeOutputs(map, ctx) {
    const XLSX = require(path.join(ROOT, 'node_modules', 'xlsx'));
    const d = ctx.targetDate;
    const sheetMerge = map.rows.map(r => ({
        'Product Name': r.report.name,
        'Category': r.report.category,
        'Size': r.report.size,
        'Report closing': r.report.closing,
        'Report status': r.report.status,
        'Action': r.action,
        'Stock Room rows': r.hub.length,
        'Keep row id (survivor)': r.survivor ?? '',
        'Matched via': r.hub.map(h => h.__tolerant ? 'name drift' : 'name/key').join(' , '),
        '⚠ row also claimed by': r.conflicts.join(' , '),
        'Stock Room qty': r.hub_qty ?? '',
        'Drift (report − hub)': r.drift ?? '',
        'Target sku_key': r.target_key,
        'Current sku_key(s)': r.hub.map(h => h.sku_key).join(' , '),
        'Retire keys (merge into target)': r.hub.filter(h => normKey(h.sku_key) !== normKey(r.target_key)).map(h => `${h.sku_key} (${h.quantity}, id ${h.id})`).join(' , '),
        'Name/size after merge': `${r.display_name} | ${r.display_size}`,
        '⚠ hub row written after report date': r.fresh_write ? `yes (${r.hub.map(h => `${h.sku_key} at ${h.updated_ts}`).join(', ')}) — quantity import skips it` : '',
        'Key derived from its own name?': r.hub.length ? r.hub.map(h => (generateSkuKey(h.product_name, h.size) === h.sku_key ? 'yes' : `no → ${generateSkuKey(h.product_name, h.size)}`)).join(' , ') : '',
        'Shopify handle/variant': r.shopify.map(s => `${s.product.handle} | ${s.variant.title}${s.via === 'tolerant' ? ' (~title)' : ''}`).join(' , ') || (r.shopify_ambiguous.length ? `TITLE MATCH ONLY: ${r.shopify_ambiguous.join(' ; ')}` : 'not on Shopify'),
        'Shopify qty': r.shopify.map(s => s.variant.inventory).join(' , '),
        'Zoho item name': r.zoho ? r.zoho.name : '',
        'Zoho item_id': r.zoho ? r.zoho.item_id : '',
        'Zoho action': r.zoho_action,
        'Zoho match tier': r.zoho_tier,
        'Zoho stock': r.zoho ? (r.zoho.stock_on_hand ?? 'no stock field (not inventory-tracked)') : '',
        'Zoho drift (report − zoho)': r.zoho_drift ?? '',
        'Zoho duplicate items': r.zoho_dupes.map(i => `${i.name} (${i.item_id})`).join(' , '),
        'Zoho item to create (name)': r.zoho_create ? r.zoho_create.name : '',
        'Zoho item sku (proposed)': r.zoho_create ? r.zoho_create.sku : '',
        'Zoho item rate (proposed)': r.zoho_create ? (r.zoho_create.rate == null ? '⚠ none — a price is required' : r.zoho_create.rate) : '',
        'Zoho create copies from': r.zoho_create ? (r.zoho_create.template_from || 'catalog defaults (no family member)') : '',
        'Zoho parent to split/retire': r.zoho_create && r.zoho_create.split_parent
            ? `${r.zoho_create.split_parent.name} (${r.zoho_create.split_parent.item_id}, ${r.zoho_create.split_parent.soh}u)` : '',
        'Other Zoho candidates (confirm / reject)': r.zoho_alts.map(i => `${i.name} (${i.item_id})`).join(' , '),
        'Weak Zoho hints (name differs)': r.zoho_near.map(i => i.name).join(' , '),
        'Shopify alias row used': r.alias ? `id ${r.alias.id} → variant ${r.alias.variant_id}` : '',
        'Reviewer confirms (Y/N)': '',
        'Last hub write': r.hub.map(h => h.updated).join(' , '),
        'Ledger note': r.carryover_break || '',
    }));

    const sheetCreate = map.rows.filter(r => r.action === 'CREATE_ROW').map(r => ({
        'Product Name': r.report.name, 'Category': r.report.category, 'Size': r.report.size,
        'Report closing': r.report.closing, 'suggested sku_key': r.target_key,
        'reorder_level': r.report.reorder,
        'on Shopify?': r.shopify.length ? r.shopify.map(s => s.product.handle).join(' , ') : 'no',
        'Zoho item?': r.zoho ? `${r.zoho.name} (${r.zoho.item_id})` : 'no',
        'Zoho tier': r.zoho_tier,
    }));

    const sheetDupes = map.rows.filter(r => r.hub.length > 1 || r.conflicts.length).map(r => ({
        'Product Name': r.report.name, 'Size': r.report.size, 'Report closing': r.report.closing,
        'Keep (target)': r.target_key,
        'Keep row id': r.survivor ?? '',
        '⚠ also claimed by': r.conflicts.join(' , '),
        'Merge these': r.hub.filter(h => normKey(h.sku_key) !== normKey(r.target_key)).map(h => `${h.sku_key} → id ${h.id}, qty ${h.quantity}, last ${h.updated}`).join(' ; '),
        'All rows qty sum': r.hub_qty,
        'Drift vs report': r.drift,
    }));

    const sheetOrphans = map.orphans.map(h => ({
        'product_name': h.product_name, 'category': h.category || '', 'size': h.size,
        'sku_key': h.sku_key, 'qty': h.quantity, 'reorder_level': h.reorder_level ?? '',
        'last write': h.updated,
        'key derives from name?': generateSkuKey(h.product_name, h.size) === h.sku_key ? 'yes' : 'no',
        'on Shopify?': ctx.shopifyIndex && ctx.shopifyIndex.has(normKey(h.sku_key)) ? 'yes' : 'no',
        'note': num(h.quantity) < 0 ? 'NEGATIVE stock'
            : num(h.quantity) === 0 ? 'zero stock, no report row' : 'tracked in system, not counted in report',
    }));

    const sheetZohoUnmapped = (map.zohoUnmapped || []).map(i => ({
        'item name': i.name, 'item_id': i.item_id, 'stock_on_hand': i.stock_on_hand,
        'uom': i.unit || '', 'rate': i.rate ?? '', 'sku': i.sku || '',
        'note': 'Zoho tracks this item, no row on the report maps to it',
    })).sort((a, b) => Math.abs(num(b.stock_on_hand)) - Math.abs(num(a.stock_on_hand)));

    // the decision unit is the product, not the SKU: 42 rows to review, not 201
    const byProduct = new Map();
    for (const r of map.rows) {
        const k = String(r.report.name).trim();
        if (!byProduct.has(k)) byProduct.set(k, []);
        byProduct.get(k).push(r);
    }
    const sheetProducts = [...byProduct.entries()].map(([name, rs]) => {
        const tiers = [...new Set(rs.map(r => r.zoho_tier))];
        const fams = [...new Set(rs.filter(r => r.zoho).map(r => String(r.zoho.name).replace(/\s+-\s+\S+$/, '')))];
        const handles = [...new Set(rs.flatMap(r => r.shopify.map(s => s.product.handle)))];
        const needsMap = rs.some(r => r.zoho_tier !== 'HIGH' && r.zoho_tier !== 'COVERED');
        return {
            'Product (report spelling)': name,
            'Sizes': rs.map(r => r.report.size).join(' '),
            'Report units': rs.reduce((s, r) => s + r.report.closing, 0),
            'Hub actions': [...new Set(rs.map(r => r.action))].join(' / '),
            'Hub rows': rs.reduce((s, r) => s + r.hub.length, 0),
            'Hub units': rs.reduce((s, r) => s + (r.hub_qty || 0), 0),
            'Target sku_key root': [...new Set(rs.map(r => r.target_key.replace(/-(xs|s|m|l|xl|xxl)$/, '')))].join(' / '),
            'Shopify': handles.length ? handles.join(' / ') : (rs.some(r => r.shopify_ambiguous.length) ? 'title match only' : 'NOT ON SHOPIFY'),
            'Zoho tier': tiers.join(' / '),
            'Zoho item family (proposed)': fams.join(' / ') || '— none found —',
            'Zoho units on those items': rs.reduce((s, r) => s + (r.zoho && r.zoho.stock_on_hand != null ? num(r.zoho.stock_on_hand) : 0), 0),
            'Decision needed': needsMap || rs.some(r => r.action === 'MERGE_DUP' || r.action === 'CREATE_ROW') ? 'YES' : 'no',
            'Zoho suggestion': rs.some(r => r.zoho_action === 'CREATE_ITEM' || r.zoho_action === 'CREATE_ITEM_SPLIT_PARENT')
                ? 'CREATE (no per-size item exists)' : needsMap ? 'MAP or CREATE (name differs)'
                : 'MAP (item already exists)',
            // deliberately blank: the apply step treats anything typed here as
            // the operator's decision, so a pre-filled suggestion could be
            // executed as if it were a confirmation
            'Zoho decision — operator types MAP / CREATE / SKIP': '',
            'Sizes to create if CREATE': rs.filter(r => r.zoho_create).map(r => r.display_size).join(' ') || '—',
            'Confirmed by operator (Y/N)': '',
        };
    });

    const tally = {};
    for (const r of map.rows) tally[r.action] = (tally[r.action] || 0) + 1;
    const ztally = {};
    for (const r of map.rows) ztally[r.zoho_action] = (ztally[r.zoho_action] || 0) + 1;
    const units = (pred) => map.rows.filter(pred).reduce((s, r) => s + Math.abs(r.drift ?? 0), 0);

    const sheetSummary = [
        { metric: 'plan version', value: PLAN_VERSION },
        { metric: 'report date', value: d },
        { metric: 'report SKUs', value: map.rows.length },
        { metric: 'report units', value: map.rows.reduce((s, r) => s + r.report.closing, 0) },
        { metric: 'stock room rows', value: ctx.hubCount },
        { metric: 'stock room units', value: ctx.hubUnits },
        { metric: 'shopify variants', value: ctx.shopifyCount },
        { metric: 'zoho catalog items', value: ctx.zohoCount },
        { metric: 'zoho items with a stock field', value: ctx.zohoTracked },
        ...Object.entries(tally).map(([k, v]) => ({ metric: `hub action: ${k}`, value: v })),
        ...Object.entries(ztally).map(([k, v]) => ({ metric: `zoho action: ${k}`, value: v })),
        ...Object.entries(map.rows.reduce((m, r) => (m[r.zoho_tier] = (m[r.zoho_tier] || 0) + 1, m), {}))
            .map(([k, v]) => ({ metric: `zoho match tier: ${k}`, value: v })),
        { metric: 'zoho items stock-tracked but unmapped to report', value: (map.zohoUnmapped || []).filter(i => num(i.stock_on_hand) !== 0).length },
        { metric: 'zoho unmapped units', value: (map.zohoUnmapped || []).reduce((s, i) => s + num(i.stock_on_hand), 0) },
        { metric: 'hub units of drift', value: units(r => r.action === 'UPDATE_QTY' || r.action === 'MERGE_DUP') },
        { metric: 'hub rows with no report row', value: map.orphans.length },
        { metric: 'report rows claiming a hub row another row also claims', value: map.rows.filter(r => r.conflicts.length).length },
        { metric: 'hub rows found only by name-drift matching', value: map.rows.reduce((s, r) => s + r.hub.filter(h => h.__tolerant).length, 0) },
        { metric: 'hub rows with negative qty', value: map.orphans.filter(o => num(o.quantity) < 0).length + map.rows.flatMap(r => r.hub).filter(h => num(h.quantity) < 0).length },
        { metric: 'hub rows whose key ≠ its own name', value: map.rows.flatMap(r => r.hub).filter(h => generateSkuKey(h.product_name, h.size) !== h.sku_key).length + map.orphans.filter(o => generateSkuKey(o.product_name, o.size) !== o.sku_key).length },
        { metric: 'report rows on Shopify, exact title', value: map.rows.filter(r => r.shopify.length && r.shopify_via === 'exact').length },
        { metric: 'report rows on Shopify, tolerant title', value: map.rows.filter(r => r.shopify.length && r.shopify_via === 'tolerant').length },
        { metric: 'report rows not on Shopify', value: map.rows.filter(r => !r.shopify.length).length },
        { metric: 'report rows with no Zoho item', value: map.rows.filter(r => !r.zoho).length },
        { metric: 'generated at', value: new Date().toISOString() },
    ];

    const wb = XLSX.utils.book_new();
    const add = (obj, name) => XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(obj), name);
    add(sheetSummary, 'SUMMARY');
    add(sheetMerge, 'MERGE_MAP');
    add(sheetProducts, 'PRODUCT_DECISIONS');
    add(sheetCreate, 'CREATE');
    add(sheetDupes, 'DUPLICATES');
    add(sheetOrphans, 'SYSTEM_ONLY');
    add(sheetZohoUnmapped, 'ZOHO_ONLY');
    const xlsxOut = path.join(OUT_DIR, `inventory-sync-map-${d}.xlsx`);
    XLSX.writeFile(wb, xlsxOut);

    const plan = {
        planVersion: PLAN_VERSION,
        generatedAt: new Date().toISOString(), reportDate: d, source: REPORT,
        note: 'read-only plan; no rows were written to any system',
        rules: {
            keyRule: 'survivor sku_key is the Shopify-derived handle-varianttitle when the product is on Shopify, else the importer key',
            zohoModel: 'one catalog item per size (PRODUCT ( COLOUR ) - SIZE); style-level parents are split, not loaded',
            freshWrites: 'hub rows updated after the cutoff hold uncounted stock — the apply step writes closing + movements booked since (inventory_adjustments), or skips when nothing was booked',
            cutoff: ctx.freshAfter || null,
        },
        zohoTemplate: ctx.zohoTemplate || {},
        actions: map.rows.map(r => ({
            reportName: r.report.name, displayName: r.display_name, size: r.report.size,
            displaySize: r.display_size, category: r.report.category, reorder: r.report.reorder,
            closing: r.report.closing, reportDate: r.report.date,
            action: r.action, targetKey: r.target_key,
            hubIds: r.hub.map(h => h.id), hubKeys: r.hub.map(h => h.sku_key),
            hubQty: r.hub.map(h => num(h.quantity)), hubUpdated: r.hub.map(h => h.updated_ts),
            survivorId: r.survivor, survivorRow: r.survivor_row,
            retireIds: r.retire.map(h => h.id), retire: r.retire,
            freshWrite: r.fresh_write, conflicts: r.conflicts,
            drift: r.drift,
            zohoItemId: r.zoho ? r.zoho.item_id : null,
            zohoName: r.zoho ? r.zoho.name : null,
            zohoStock: r.zoho && r.zoho.stock_on_hand != null ? num(r.zoho.stock_on_hand) : null,
            zohoAction: r.zoho_action, zohoTier: r.zoho_tier, zohoDrift: r.zoho_drift,
            zohoCreate: r.zoho_create,
            zohoAlternates: (r.zoho_alts || []).concat(r.zoho_dupes || [])
                .map(i => ({ id: i.item_id, name: i.name, soh: i.stock_on_hand })),
            zohoHints: (r.zoho_near || []).map(i => ({ id: i.item_id, name: i.name, soh: i.stock_on_hand })),
            shopifyVariantIds: r.shopify.map(s => s.variant.id),
            shopifyInventoryItemIds: r.shopify.map(s => s.variant.inventory_item_id),
            shopifyHandles: r.shopify_handles, shopifyQty: r.shopify_qty, shopifyPrice: r.shopify_price,
            shopifyVia: r.shopify_via,
            aliasId: r.alias ? r.alias.id : null,
        })),
        systemOnly: map.orphans.map(o => ({ id: o.id, sku_key: o.sku_key, qty: o.quantity, last: o.updated,
            product_name: o.product_name, size: o.size, category: o.category || null })),
        zohoUnmapped: (map.zohoUnmapped || []).map(i => ({ id: i.item_id, name: i.name, soh: i.stock_on_hand })),
    };
    const jsonOut = path.join(OUT_DIR, `inventory-sync-plan-${d}.json`);
    fs.writeFileSync(jsonOut, JSON.stringify(plan, null, 2));

    say('\nHub actions  :', tally);
    say('Zoho actions :', ztally);
    say('Zoho tiers   :', map.rows.reduce((m, r) => (m[r.zoho_tier] = (m[r.zoho_tier] || 0) + 1, m), {}));
    say('orphans      :', map.orphans.length, 'rows /', map.orphans.reduce((s, o) => s + num(o.quantity), 0), 'units');
    say('\nreview sheet :', xlsxOut);
    say('plan json    :', jsonOut);
}

(async () => {
    const targetDate = getArg('date', '2026-12-02');
    const cutoffDate = getArg('cutoff', '2026-12-01');
    const report = readReport(targetDate, cutoffDate);
    say(`report ${targetDate}: ${report.rows.length} SKUs / ${report.rows.reduce((s, r) => s + r.closing, 0)} units`);
    const hub = await readHub();
    say(`stock room: ${hub.rows.length} rows / ${hub.rows.reduce((s, r) => s + num(r.quantity), 0)} units, ${hub.aliases.length} aliases`);
    const shopify = await readShopify();
    const variants = (shopify.catalog || []).reduce((s, p) => s + (p.variants || []).length, 0);
    if (!shopify.ok) say('shopify skipped:', shopify.reason);
    else say(`shopify: ${(shopify.catalog || []).length} products / ${variants} variants`);
    const zohoItems = await readZoho(args.includes('--refresh-zoho'));
    const zohoIndex = buildZohoIndex(zohoItems);
    const aliasById = new Map((hub.aliases || []).map(a => [a.id, a]));
    // default cutoff: 18:00 IST on the report date, i.e. after the count
    const freshAfter = new Date(getArg('fresh-after', `${targetDate}T12:30:00Z`));
    say(`rows written after ${freshAfter.toISOString()} count as newer than the sheet`);
    const map = buildMap(report, hub, shopify, zohoIndex, aliasById, freshAfter);
    const shopifyIndex = new Set();
    for (const p of shopify.catalog || []) for (const v of p.variants || []) shopifyIndex.add(normKey(variantSkuKey(p.handle, v.title)));
    writeOutputs(map, {
        targetDate,
        freshAfter: freshAfter.toISOString(),
        hubCount: hub.rows.length,
        hubUnits: hub.rows.reduce((s, r) => s + num(r.quantity), 0),
        shopifyCount: (shopify.catalog || []).reduce((s, p) => s + (p.variants || []).length, 0),
        shopifyIndex: shopify.ok ? shopifyIndex : null,
        zohoCount: zohoItems.length,
        zohoTracked: zohoItems.filter(i => 'stock_on_hand' in i).length,
        zohoTemplate: ((t) => ({ unit: t.unit, item_type: t.item_type, product_type: t.product_type,
            account_id: t.account_id, purchase_account_id: t.purchase_account_id, hsn_or_sac: t.hsn_or_sac
        }))(zohoIndex.template),
    });
})().catch(e => { console.error('\nFAILED:', e.message); if (!QUIET) console.error(e.stack); process.exit(1); });
