# OFFCOMFRT WMS — Phase 1 Baseline and Reconciliation Evidence

Status: Phase 1 ships **inert**. `wms_ledger_enabled=false` and `wms_mirror_enabled=false`
are seeded that way by the migration, and every write route answers
`503 WMS_LEDGER_DISABLED` while they are off.

This document exists because the single most dangerous thing a WMS can do is
count the same unit of stock twice. Phase 1 does not eliminate that risk; it
**measures** it and leaves the evidence here so the cutover decision is made
with numbers rather than hope.

---

## 1. What Phase 1 is, and what it deliberately is not

| Phase 1 does | Phase 1 does not do |
| --- | --- |
| Create eight new `wms_*` tables | Change `manual_inventory.quantity` anywhere |
| Add three defaulted columns to `hub_operators` | Change `hub_operators.permissions` |
| Mount `/api/admin/wms` behind auth + permissions | Enable any write path (flags off) |
| Record movements in an append-only ledger | Push numbers to Shopify |
| Compute a shadow view and diff it against legacy | Replace any legacy stock writer |

Nothing here is wired into an existing order, return, refund, RTO, exchange or
shipment path. No existing file was edited except three additive insertions
(`src/database/db.js`, `server.js`, `package.json`).

---

## 2. Legacy `manual_inventory` write paths — the handover surface

Complete inventory of production code that writes stock today. Verified by
searching `UPDATE manual_inventory`, `pg_advisory_xact_lock` and
`FOR UPDATE` across `src/`.

| File | Line | Statement | Function | Triggered by |
| --- | --- | --- | --- | --- |
| `src/services/shoppersInventoryService.js` | 319 | `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))` on `shoppers-inventory:${orderKey}` | `withOrderLock` | every deduction/restock |
| ″ | 353 | `SELECT … quantity FROM manual_inventory WHERE sku_key = $1 FOR UPDATE` | `applyDeductions` | ″ |
| ″ | **377** | `UPDATE manual_inventory SET quantity = $1, updated_at = $2 WHERE sku_key = $3` | `applyDeductions` | **order created** |
| ″ | 479 | `SELECT … quantity FROM manual_inventory WHERE sku_key = $1 FOR UPDATE` | `applyReturnRestock` | ″ |
| ″ | **503** | `UPDATE manual_inventory SET quantity = $1, …` | `applyReturnRestock` | restock events |
| `src/services/shopifyInventorySync.js` | **344** | `UPDATE manual_inventory m …` | `applyPullPlan` | Shopify → hub pull sync |
| `src/routes/adminRoutes.js` | **8785** | `UPDATE manual_inventory SET quantity = $1, …` | `handleInventoryRequest` | manual operator edit |
| ″ | **8898** | `UPDATE manual_inventory SET quantity = $1, …` | `handleInventoryRequest` | manual operator edit |
| ″ | **9340** | `UPDATE manual_inventory SET quantity=$1, category=COALESCE(...), reorder_level=COALESCE(...), …` | inventory PATCH route | manual operator edit |

Entry points into those writers (`src/routes/zohoWebhookRoutes.js` unless noted):

- **`:85` `deductOrderStock(order)`** — runs inside `POST /orders/create`, i.e.
  the Shopify order-created webhook. The comment there states the intent:
  *"The Stock Room is separate from Shopify stock… Run it before Zoho so an
  accounting outage cannot leave hub stock unchanged."*
- `:132` `restockCancelledOrder`, `:228` `restockShopifyRefund`,
  `:305` `restockRTOOrder`, `:365` `deductExchangeReplacement`,
  `:371` `restockExchangeItems`, `:408` `restockReturnedItems`
- `src/services/shipmentSyncService.js:401` `restockRTOOrder`

**The load-bearing fact:** hub stock is decremented **at order creation**
(`zohoWebhookRoutes.js:85` → `shoppersInventoryService.js:377`). It is not
decremented at packing or at dispatch. See §4.

---

## 3. Locking model — legacy versus ledger

Legacy concurrency control is two-layered:

1. `pg_advisory_xact_lock(hashtextextended('shoppers-inventory:<orderKey>', 0))`
   — keyed on the **order**, not the SKU. It stops two deliveries of the same
   webhook from double-applying one order. It does **not** serialise two
   different orders competing for one SKU.
2. `SELECT … FOR UPDATE` on the `manual_inventory` row
   (`:353`, `:479`) — this *is* the real per-SKU mutex, and it only covers the
   read-modify-write of `quantity`.

The ledger uses the same two layers, deliberately, plus its own:

- `pg_advisory_xact_lock(hashtextextended('wms:sku:<skuKey>', 0))`
  (`src/services/wms/wmsDb.js:31,56`) serialises ledger writes per SKU
  regardless of order, and is taken *before* any balance is read.
- `lockInventoryRow()` (`wmsDb.js:68`) issues
  `SELECT … FROM manual_inventory WHERE sku_key = $1 FOR UPDATE` — the **same
  row lock the legacy writers take at `:353`/`:479`**. `ledger-db.js:369` and
  `reservations-db.js:100,223` call it on every write path.
- Batch writes sort their SKU keys before locking
  (`ledger-db.js:390` `[...new Set(keys)].sort()`), so two concurrent batches
  cannot take the locks in opposite orders and deadlock.
- `SELECT … FROM wms_stock_balances … FOR UPDATE` locks the balance rows.
- The idempotency unique index
  (`uq_wms_mov_idempotency … WHERE idempotency_key IS NOT NULL`) is the last
  line of defence for replayed events.
- Movement insert and balance update happen on **one connection inside one
  transaction**, which tests assert (`pool.state.connects === 1`).

Because the ledger holds the `manual_inventory` row lock, a WMS move and a
legacy deduction for the same SKU cannot interleave once the ledger is live.
This is tested only against a real server (§10), not in CI.

---

## 4. The double-count problem, stated exactly

### 4.1 The two meanings of "sold"

`manual_inventory.quantity` already means **"units physically in the warehouse
that are not yet attached to an order"**. The moment a Shopify order arrives,
`:377` removes the units. So a unit that is *ordered but not yet packed* is
already absent from `quantity`.

The ledger models the same period differently:

```
physical  = Sellable + Packing + QCHold + Damaged
available = Sellable − Reserved
shopify   = max(0, available − buffer)
```

`INITIAL_STOCK` seeds **all** units physically present, including units already
committed to open orders. Those committed units are exactly what legacy has
already removed from `quantity`.

### 4.2 The arithmetic identity that must hold across PACK_START

Packing q units from a shelf where Sellable = S and Reserved = R:

```
before:  available = S − R
after:   available = (S − q) − (R − q) = S − R      ← unchanged
```

Closing the reservation in the same transaction as the Sellable → Packing move
is what keeps `available` (and therefore the Shopify number) still. If either
half happens alone, the number jumps. This is asserted directly:

- `wms-reservations-db.test.js` — *"closing the reservation at PACK_START does
  not reduce Available twice"* checks the identity algebraically **and**
  asserts the recorded balance deltas are exactly `[-q, +q]`.
- `wms-ledger-db.test.js` — PACK_COMPLETE writes `to_location = NULL,
  to_bucket = NULL`, so packed units leave the warehouse accounting entirely
  rather than sitting in a phantom bucket.

### 4.3 The blocking rule (read this before any cutover)

> **A `wms_reservations` row must NOT be minted for an order that legacy has
> already deducted, unless the opening balance was seeded *before* that
> deduction or the reservation is created in the same transaction as the
> legacy decrement.**

Concretely, `available` would be understated (overselling is avoided, but real
stock is hidden and revenue is lost) if:

- `INITIAL_STOCK` was seeded from `quantity` **after** `:377` already subtracted
  open orders, **and**
- open-order reservations were then also created from those same open orders.

Those two are mutually exclusive. Pick one. The reconciliation queries in §5
and §6 are what tell you which world a given SKU is in.

Phase 1 creates reservations **only** through the explicit WMS reservation
routes, which are behind `wms_ledger_enabled`. The Zoho webhook does not call
them. There is therefore **no double count in the shipped state**, by
construction rather than by discipline.

---

## 5. Opening-balance reconciliation

`seedOpeningSellable` (`src/services/wms/ledger-db.js`) writes
`INITIAL_STOCK` movements for `Sellable` only. Guards:

- `dryRun: true` returns the plan and writes nothing.
- `acknowledge` must equal the literal `SEED_OPENING_BALANCES`; otherwise
  `409 WMS_SEED_NOT_ACKNOWLEDGED`.
- The route is `POST /ledger/seed-opening` and is gated on
  `adjustment.approve` plus the ledger flag (`wmsRoutes.js:359`), a permission
  only `admin` and `warehouse_manager` hold — `inventory_manager`,
  `packing_head`, `receiver`, `packer` and `viewer` are all rejected
  (`wms-permissions.test.js`, `wms-routes.test.js`).
- Two independent idempotency guards (`ledger-db.js:592-601, 631`): the auto
  candidate query only selects SKUs with `quantity > 0` **and** no existing
  `Sellable` balance, and each `INITIAL_STOCK` movement carries
  `idempotencyKey: opening:<skuKey>:<locationId>`. A second run therefore seeds
  nothing, and a concurrent one replays rather than doubling stock.
- Default target location is `INWARD`; `manual_inventory.quantity` is read,
  never written, even on a live seed.

Reconciliation before seeding, and again afterwards:

```sql
-- 5a. Does the ledger agree with the cached legacy number?
SELECT i.sku_key,
       i.quantity                 AS legacy_quantity,
       COALESCE(SUM(b.qty), 0)    AS ledger_physical,
       COALESCE(SUM(b.qty), 0) - i.quantity AS drift
  FROM manual_inventory i
  LEFT JOIN wms_stock_balances b ON b.sku_key = i.sku_key
 GROUP BY i.sku_key, i.quantity
 HAVING COALESCE(SUM(b.qty), 0) IS DISTINCT FROM i.quantity
 ORDER BY ABS(COALESCE(SUM(b.qty), 0) - i.quantity) DESC;
```

`reconcile()` in `src/services/wms/reconcile.js` wraps this and additionally
compares the sum of `wms_movements` against the cached
`wms_stock_balances` rows, worst drift first. It is strictly read-only: it
opens no transaction and issues no `INSERT`/`UPDATE`/`DELETE` (asserted in
`wms-reconcile.test.js`). A discovered divergence is a human work item, not an
automatic repair, because silently rewriting the ledger would destroy the
audit trail that makes the ledger trustworthy.

Interpreting the result:

| `ledger_physical` vs `legacy_quantity` | Meaning | Action |
| --- | --- | --- |
| equal | no open-order noise between seed and snapshot | safe to proceed |
| ledger **higher** | seeded from a physical count, legacy already deducted orders | expected; reservations must come from open orders (§6) |
| ledger **lower** | legacy restock happened after the seed, or a seed was missed | investigate per SKU before continuing |

---

## 6. Active-reservation reconciliation

Reservations are the second half of the double-count equation. Reconcile the
open demand the hub believes in against the open demand the ledger has claimed:

```sql
-- 6a. Ledger-side: units claimed by WMS reservations, per SKU
SELECT sku_key, SUM(qty) AS reserved_units, COUNT(*) AS open_lines
  FROM wms_reservations
 WHERE state = 'Active'
 GROUP BY sku_key;

-- 6b. Reconciliation view, per SKU: does Sellable cover its own claims?
SELECT r.sku_key,
       b_sellable.qty                                AS sellable,
       COALESCE(r.reserved_units, 0)                 AS reserved,
       b_sellable.qty - COALESCE(r.reserved_units,0) AS available,
       i.quantity                                    AS legacy_quantity
  FROM (SELECT sku_key, SUM(qty) AS reserved_units FROM wms_reservations
         WHERE state = 'Active' GROUP BY sku_key) r
  JOIN wms_stock_balances b_sellable
    ON b_sellable.sku_key = r.sku_key AND b_sellable.bucket = 'Sellable'
  JOIN manual_inventory i ON i.sku_key = r.sku_key
 WHERE b_sellable.qty < COALESCE(r.reserved_units, 0);   -- oversold
```

`reconcileReservations(db, { staleHours })` reports Active reservations whose
order has moved on (cancelled, refunded, or simply abandoned). It defaults to
48 hours and binds `staleHours` as a **parameter**, never interpolated
(`wms-reconcile.test.js` proves `staleHours: "-1 OR 1=1"` reaches the driver as
`['48']`).

Stale reservations must be closed before cutover. An Active reservation against
a cancelled order permanently hides sellable stock.

Uniqueness guarantee: `uq_wms_res_open_line ON (order_id, sku_key) WHERE
state='Active'` makes one open reservation per order line, so replayed
"create reservation" calls return the existing row instead of stacking. Tested
both in the fake-pool suite (duplicate `code:'23505'` race → no-op) and, once a
test database is available, against a real server.

---

## 7. Shadow mode — the read-only proof

`computeShadowSnapshot` (`src/services/wms/reconcile.js`) is the mechanism that
answers "would the ledger have given Shopify the right number?" without ever
being asked to:

```
FROM manual_inventory i
LEFT JOIN wms_stock_balances b ON b.sku_key = i.sku_key
```

It writes one row per SKU into `wms_stock_snapshot` with `sellable`, `packing`,
`qc_hold`, `damaged`, `reserved`, `buffer`, `physical`, `available`,
`shopify_computed`, `legacy_quantity` and `diff_vs_legacy`, inside a single
transaction plus one audit row.

`diff_vs_legacy = shopify_computed − legacy_quantity` is the number to watch.
A non-zero `diff_vs_legacy` is **the expected state** while §4.3 is unresolved,
and that is fine — shadow mode is a measuring instrument, not a gate. Cutover
is approvable when the residual differences are all individually explained.

Hard guarantee, tested: `pool.issued(/UPDATE\s+manual_inventory/i) === 0`
across a full shadow run, and the shadow run writes no `wms_stock_balances` and
no `wms_movements` rows. A snapshot failure rolls the whole thing back.

---

## 8. Feature flags and rollback

Both flags live in `wms_settings` and are seeded `'false'`.

- `wms_ledger_enabled` — gates all 9 write routes. Read routes work without it.
- `wms_mirror_enabled` — **also requires** `wms_ledger_enabled`;
  `isMirrorEnabled()` returns false if either is off, so a mistyped single flag
  cannot start writing to `manual_inventory`.
- `settings.loadSettings()` fails closed: an unreadable or missing table, a
  non-`'true'` value (`'1'`, `'yes'`, `''`, `'false'`) or a dead pool all yield
  `false`.
- `process.env` overrides are read at call time, so
  `WMS_WMS_LEDGER_ENABLED=false` pins the flag off even if someone flips the
  row. (The doubled `WMS_` prefix is the `<env>WMS_<KEY>` convention from
  `src/services/wms/settings.js`.)

**Supported rollback** — instant, non-destructive, no deploy:

```sql
UPDATE wms_settings SET value = 'false'
 WHERE key IN ('wms_ledger_enabled','wms_mirror_enabled');
```

Then clear the 15-second settings cache by waiting 15s, or restart a dyno.

**Code rollback** — revert the two mount lines; `wms_*` tables may stay. The
ledger is only ever read by WMS code, so orphaned tables are inert. The
`hub_operators` columns are defaulted and unused by legacy code.

**Destructive removal** is the commented block at the end of
`src/database/add_wms_ledger.sql`. It drops the append-only ledger — use it only
on a database you have confirmed holds nothing you want.

---

## 9. Migration conventions followed

Existing convention in this repository: plain SQL files at the repo root and in
`src/database/`, applied by hand or by a `scripts/apply-*.js` runner, plus
`initialize*Tables()` functions called from `db.js` at boot that are
`IF NOT EXISTS` all the way down.

Phase 1 follows it and removes the duplication risk:

1. `src/database/add_wms_ledger.sql` is the **single source of truth**.
2. `src/database/wmsSchema.js` parses that exact file at boot, splitting on
   `-- @@WMS_STEP@@` markers and stripping `BEGIN`/`COMMIT` so a failed step
   cannot roll back the steps that succeeded. There is no second copy of the
   DDL in JavaScript, which is how a boot schema silently drifts from the
   migration a DBA ran by hand.
3. Every step is idempotent, so a dyno restart self-heals a partial install.
4. Boot never fails because of the WMS: a step error is logged
   (`⚠️ WMS schema step N/9 failed: …`) and skipped, and the routes answer
   `503 WMS_SCHEMA_MISSING` naming the `.sql` file until it is really there.
5. A test asserts `createdTables()` and the SQL file never drift apart
   (`wms-schema-sql.test.js`).
6. `ALTER TABLE … ADD COLUMN IF NOT EXISTS` only, always `DEFAULT`ed or
   nullable, so existing logins and existing INSERTs keep working.
7. `CREATE INDEX CONCURRENTLY` is deliberately **not** used, and the file says
   why at the bottom: these indexes are created on brand-new empty tables, and
   `CONCURRENTLY` cannot run inside the `BEGIN/COMMIT` a psql apply uses.

---

## 10. Test evidence matrix

443 tests, 419 pass, 0 fail, 24 skipped. The 24 skips are the real-Postgres
suite and are explained in §12. All 16 `test:*` npm scripts pass, including the
14 that pre-date this work.

| Behaviour | Unit / fake-pool proof | Real-Postgres proof |
| --- | --- | --- |
| SQL text and step structure | `wms-schema-sql.test.js` | `wms-db-live.test.js` |
| SKU / order / location id mapping, duplicate + unknown SKU | `wms-identity.test.js` | `wms-db-live.test.js` |
| `move()` transaction shape, single connection | `wms-ledger-db.test.js` | `wms-db-live.test.js` |
| Four buckets; illegal buckets rejected | `wms-ledger-db.test.js` | `wms-db-live.test.js` |
| Append-only trigger on `wms_movements`/`wms_audit` | SQL text only | **`wms-db-live.test.js` only** |
| FK to `manual_inventory(sku_key)` blocks an unknown SKU | SQL text only | **`wms-db-live.test.js` only** |
| CHECK constraints (bucket, movement type, qty > 0) | SQL text only | **`wms-db-live.test.js` only** |
| Concurrent oversell serialisation | SQL text only | **`wms-db-live.test.js` only** |
| Reservation lifecycle, no double count | `wms-reservations-db.test.js` | `wms-db-live.test.js` |
| Reconciliation + shadow mode | `wms-reconcile.test.js` | `wms-db-live.test.js` |
| Settings fail-closed | `wms-settings.test.js` | `wms-db-live.test.js` |
| Permission matrix, self-approval, last-admin | `wms-permissions.test.js` | — (pure) |
| Routes: auth, role, 503 when off, error contract | `wms-routes.test.js` (real HTTP) | — |
| Legacy `manual_inventory` never written | all of the above assert zero writes | `wms-db-live.test.js` (md5 checksum) |

The 265 pre-existing tests from PR #42 still pass unchanged.

---

## 11. Cutover preconditions (approval checklist)

Cutover means: the ledger becomes the stock source of truth and
`manual_inventory.quantity` becomes a mirror. It is a **separate approval**
from Phase 1. Every line must be true:

1. [ ] §4.3 resolved: for every SKU, either `INITIAL_STOCK` was seeded from a
     physical count **and** reservations come from open orders, **or** the
     legacy `:377` decrement is retired. Not both.
2. [ ] `reconcile()` returns zero unexplained drift for 7 consecutive days.
3. [ ] `reconcileReservations()` returns zero stale Active reservations.
4. [ ] `diff_vs_legacy` in `wms_stock_snapshot` is zero, or every non-zero SKU
     is signed off individually with a reason.
5. [ ] The real-Postgres suite has been run green against a staging database
     (`WMS_TEST_DB_URL`), including the concurrency and constraint tests.
6. [ ] A physical stock count has been taken within 48 hours of the seed.
7. [ ] `wms_ledger_enabled=true` is rolled out to staging first and observed for
     at least one full packing day with `wms_mirror_enabled` still `false`.
8. [ ] The rollback in §8 is rehearsed on staging and takes under one minute.
9. [ ] Shopify is left writing nothing from the WMS until step 7 is clean; the
     `shopifyInventorySync.js:344` pull path is disabled or re-pointed in the
     same change as the mirror flag, never before.
10. [ ] Explicit written approval from the product owner.

---

## 12. Known gaps

- **24 real-Postgres tests are skipped.** They are gated on `WMS_TEST_DB_URL`
  and refuse to run against `SUPABASE_DB_URL`. The local `postgresql-x64-18`
  service is running but is `scram-sha-256` on all three `pg_hba.conf` lines
  with no known test role, and no staging database URL has been supplied. The
  suite was **not** made to pass by relaxing authentication — until a test
  database is provided, the append-only trigger, the real FK/CHECK enforcement
  and advisory-lock serialisation under genuine concurrency are unproven
  against a server.
- **The live suite writes `manual_inventory` fixtures — on purpose, and only
  against a guarded database.** `wms-db-live.test.js` inserts `TST-*` rows and
  deliberately corrupts one `quantity` to prove reconciliation detects it. That
  is safe only because `guardError()` fails closed: it refuses any URL matching
  `SUPABASE_DB_URL`, and when `SUPABASE_DB_URL` is absent (so no comparison is
  possible) it refuses every non-loopback host unless
  `WMS_TEST_DB_CONFIRM_NON_PROD=true` is set explicitly. Loopback always runs.
- **No dashboard UI.** The 24 screens are later phases; Phase 1 delivers the
  API only.
- `approval_pin_hash` exists in the schema but PIN hashing and the approval
  ceremony are unimplemented; `SELF_APPROVAL_EXEMPT=false` means approval
  routes currently reject self-approval outright.
- Packing **sessions/heartbeats** (`idle_minutes`, `heartbeat_seconds`,
  `retention_hours` settings) have no persistence yet — Phase 2.
- `wms_movements.sku_id` is informational. If `manual_inventory.id` is ever
  re-assigned, historical movement rows keep the id from write time; `sku_key`
  remains the authoritative join.
