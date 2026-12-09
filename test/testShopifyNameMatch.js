// Offline unit test for the Shopify resolution tiers used by Stock Room sync.
//   node --test test/testShopifyNameMatch.js
//
// Why it exists: a bulk move only reaches Shopify when the hub row resolves to a
// variant, and sku_key is a snapshot of whatever Shopify called the handle when
// the row was made. Renaming or duplicating a product orphaned those rows — the
// ledger updated, the storefront silently did not. The name tier links them, and
// this test pins both halves of that: it must link renamed rows, and it must
// refuse to guess when two listings share a folded name.
const test = require('node:test');
const assert = require('node:assert');
const sync = require('../src/services/shopifyInventorySync');

const variant = (id, title, opts = {}) => ({
    id,
    title,
    sku: opts.sku || '',
    inventory: opts.inventory ?? 7,
    inventory_item_id: opts.iid ?? id * 10,
});
const product = (id, title, handle, variants) => ({
    id, title, handle, product_type: 'T-SHIRT', variants,
});

// "RAGLAN 001 ( B )" was renamed (its handle is raglan-001), so the hub key
// raglan-001-b-m no longer exists in the catalog.
// "HENLEY - 001 ( W )" lives under the leftover handle henley-001-b-copy.
// Two SLUB listings carry the same folded name+size on purpose.
const catalog = [
    product('p1', 'RAGLAN 001 ( B )', 'raglan-001', [variant(1, 'M'), variant(2, 'L')]),
    product('p2', 'HENLEY - 001 ( W )', 'henley-001-b-copy', [variant(3, 'M')]),
    product('p3', 'SLUB - 001 ( B )', 'slub-001-b', [variant(4, 'M')]),
    product('p4', 'SLUB  001 (B)', 'slub-001-b-copy', [variant(5, 'M')]),
    // no inventory_item_id at all — the shape a listing gets before Shopify
    // creates its inventory item
    product('p6', 'VEST 001', 'vest-001', [{ id: 6, title: 'Default Title', sku: 'V1', inventory: 3, inventory_item_id: null }]),
];

test('exact key still wins over the name tier', () => {
    const index = sync.indexCatalog(catalog);
    const m = sync.matchHubRow(index, { sku_key: 'raglan-001-m', product_name: 'anything else', size: 'M' });
    assert.equal(m.via, 'key');
    assert.equal(m.entry.variant.id, 1);
});

test('a renamed product links on folded name + size', () => {
    const index = sync.indexCatalog(catalog);
    const m = sync.matchHubRow(index, { sku_key: 'raglan-001-b-m', product_name: 'RAGLAN-001 (B)', size: 'M' });
    assert.equal(m.via, 'name');
    assert.equal(m.entry.product.title, 'RAGLAN 001 ( B )');
});

test('spacing and bracket spelling do not matter', () => {
    const index = sync.indexCatalog(catalog);
    const m = sync.matchHubRow(index, { sku_key: 'henley-001-w-m', product_name: 'HENLEY  - 001( W )', size: 'm' });
    assert.equal(m.via, 'name');
    assert.equal(m.entry.product.handle, 'henley-001-b-copy');
});

test('an ambiguous name is left unmatched instead of guessed', () => {
    const index = sync.indexCatalog(catalog);
    const m = sync.matchHubRow(index, { sku_key: 'slub-001-full-sleeve-b-m', product_name: 'SLUB-001 FULL SLEEVE (B)', size: 'M' });
    assert.equal(m, null, 'two live listings fold to slub001b|M — neither may be picked');
});

test('a row without a name or size cannot use the name tier', () => {
    const index = sync.indexCatalog(catalog);
    assert.equal(sync.matchHubRow(index, { sku_key: 'nope-nothing-m', size: 'M' }), null);
    assert.equal(sync.matchHubRow(index, { sku_key: 'nope-nothing-m', product_name: 'RAGLAN 001 ( B )' }), null);
});

test('a variant with no inventory item is reported, not written', () => {
    const index = sync.indexCatalog(catalog);
    const m = sync.matchHubRow(index, { sku_key: 'vest-001-x', product_name: 'VEST 001', size: 'FREE' });
    assert.equal(m.via, 'name');
    assert.equal(m.entry.variant.inventory_item_id, null);
});

test('buildPushPlan routes the name tier through matched_via', () => {
    const rows = [{ sku_key: 'raglan-001-b-m', product_name: 'RAGLAN-001 (B)', size: 'M', quantity: 12 }];
    const plan = sync.buildPushPlan(catalog, rows, new Map());
    assert.equal(plan.rows[0].action, 'increase');
    assert.equal(plan.rows[0].matched_via, 'name');
    assert.equal(plan.stats.matched, 1);
});

test('buildPushPlan still reports an unlinkable row as no_match', () => {
    const rows = [{ sku_key: 'slub-001-full-sleeve-b-m', product_name: 'SLUB-001 FULL SLEEVE (B)', size: 'M', quantity: 12 }];
    const plan = sync.buildPushPlan(catalog, rows, new Map());
    assert.equal(plan.rows[0].action, 'no_match');
    assert.equal(plan.stats.matched, 0);
});

test('the delta push job resolves by name and reports nothing skipped', async () => {
    const rejectingClient = {
        getInventoryLevels: async () => { throw new Error('stub: no network in tests'); },
        adjustInventory: async () => { throw new Error('stub: no network in tests'); },
        setInventoryLevel: async () => { throw new Error('stub: no network in tests'); },
        getLocations: async () => { throw new Error('stub: no network in tests'); },
    };
    const { job, unmatched } = await sync.startDeltaPushJob({
        client: rejectingClient, db: null, catalog,
        deltas: [
            { sku_key: 'raglan-001-b-m', product_name: 'RAGLAN-001 (B)', size: 'M', delta: 4, target: 40 },
            { sku_key: 'slub-001-full-sleeve-b-m', product_name: 'SLUB-001 FULL SLEEVE (B)', size: 'M', delta: 4 },
        ],
        reference: 'test_bulk', performedBy: 'test',
    });
    // Before the name tier the first delta was skipped as if it were unlisted.
    assert.deepEqual(unmatched, ['slub-001-full-sleeve-b-m']);
    assert.equal(job.total, 1);
});

// Two hub rows reaching one variant is the failure the name tier makes possible:
// if both were pushed, whichever came last in the list would decide the
// storefront number. The row the hub itself treats as live wins.
const twinRows = [
    { sku_key: 'raglan-001-m', product_name: 'RAGLAN 001 ( B )', size: 'M', quantity: 30, updated_at: '2026-12-05T10:00:00Z' },
    { sku_key: 'raglan-001-b-m', product_name: 'RAGLAN-001 (B)', size: 'M', quantity: 999, updated_at: '2026-11-01T10:00:00Z' },
];

test('a stale twin never rides along with the live row', () => {
    const plan = sync.buildPushPlan(catalog, twinRows, new Map());
    const live = plan.rows.find(r => r.sku_key === 'raglan-001-m');
    const stale = plan.rows.find(r => r.sku_key === 'raglan-001-b-m');
    assert.equal(live.action, 'increase');
    assert.equal(stale.action, 'blocked_duplicate');
    assert.equal(stale.existing_sku_key, 'raglan-001-m');
    assert.equal(plan.stats.blocked_duplicate, 1);
});

test('the delta push writes one task per Shopify variant', async () => {
    const rejectingClient = { getInventoryLevels: async () => { throw new Error('stub'); } };
    const { job, duplicates, unmatched } = await sync.startDeltaPushJob({
        client: rejectingClient, db: null, catalog,
        deltas: twinRows.map(r => ({ sku_key: r.sku_key, product_name: r.product_name, size: r.size, delta: 4 })),
        reference: 'test_twins', performedBy: 'test',
    });
    assert.equal(job.total, 1, 'only the live row is written');
    assert.deepEqual(duplicates, ['raglan-001-b-m']);
    assert.deepEqual(unmatched, []);
});

test('the absolute push reports duplicates separately from no-match', async () => {
    const rejectingClient = { getInventoryLevels: async () => { throw new Error('stub'); } };
    const prepared = await sync.planAbsolutePush({
        client: rejectingClient, catalog, hubRows: twinRows.concat([
            { sku_key: 'does-not-exist-m', product_name: 'NO SUCH STYLE', size: 'M', quantity: 1 },
        ]),
    });
    assert.deepEqual(prepared.matched.map(r => r.sku_key), ['raglan-001-m']);
    assert.deepEqual(prepared.duplicates.map(d => d.sku_key), ['raglan-001-b-m']);
    assert.deepEqual(prepared.unmatched, ['does-not-exist-m']);
});
