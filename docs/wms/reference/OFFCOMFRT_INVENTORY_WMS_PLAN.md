# OFFCOMFRT Inventory — WMS Build Plan

**Purpose.** Replace the Shoppers Hub *Inventory Control Tower* with a warehouse management system structured exactly
like the supplied reference `whatsappbot-main/Offcomfrt Inventory Control (1).html`, rendered in the hub's current
monochrome theme.

**Source of truth.** Every constant, screen, permission, message and formula below is read from the reference file or
from the repository — not invented. Where something does not exist yet (the whole `wms_*` schema, R2, the endpoints),
it is written as *to build*.

**Companion.** Field-by-field form catalogues, the complete message catalogue, every report column set, the full test
cases and the endpoint JSON contracts live in `OFFCOMFRT_INVENTORY_WMS_PLAN.pdf` (108 pages, same folder).

**How this document is ordered.**

| Part | Sections | Question answered |
|---|---|---|
| I — Ground | 1–3 | what is locked, what exists today, what the build looks like |
| II — Data | 4–5 | tables, the ledger, the arithmetic of availability |
| III — Physical | 6–8 | labels and the scanner, stock counts, inward flows |
| IV — Flows | 9–12 | orders and packing, video evidence, planning, reports |
| V — Build | 13–18 | API, screens, front-end modules, theme, roles, settings |
| VI — Assurance | 19–24 | security, verification, edge cases, jobs, go-live, exclusions |
| VII — Inputs | 25 | what is needed from you |

**Index.** [1 Locked decisions](#1-locked-decisions) · [2 Verified current state](#2-verified-current-state) ·
[3 Target architecture](#3-target-architecture) · [4 Data model](#4-data-model) · [5 The ledger model](#5-the-ledger-model) ·
[6 Labels and the scanner](#6-labels-and-the-scanner-you-already-own) · [7 Stock counts](#7-stock-counts-how-inventory-becomes-true) ·
[8 Inward](#8-inward-receiving-qc-transfers-adjustments) · [9 Outward and packing](#9-outward-orders-reservations-packing-station) ·
[10 Video evidence](#10-video-evidence-decision-4) · [11 Planning](#11-planning-forecast-purchase-orders-manufacturers-demand-events) ·
[12 Reports](#12-reports) · [13 API surface](#13-api-surface-to-build) · [14 Navigation and screens](#14-navigation-and-screens) ·
[15 Front-end module map](#15-front-end-module-map) · [16 Theme map](#16-theme-map-reference-colours--yours) ·
[17 Roles and permissions](#17-roles-and-permissions) · [18 Settings and defaults](#18-settings-and-defaults) ·
[19 Security](#19-security-and-data-protection) · [20 Verification](#20-verification-per-subsystem) ·
[21 Edge cases](#21-edge-cases-and-traps) · [22 Jobs and alerts](#22-jobs-health-and-alerts) ·
[23 Go-live and rollback](#23-go-live-sequence-and-rollback) · [24 Exclusions](#24-what-this-plan-deliberately-does-not-do) ·
[25 Open decisions](#25-open-decisions--needed-before-code-starts)

---

## 1. Locked decisions

| # | Decision | Consequence |
|---|---|---|
| 1 | **Full WMS, all phases** | Every subsystem in the reference gets built: labels, locations, counts, receiving, QC, transfers, adjustments, packing, video, purchasing, forecast, reports, roles, audit. |
| 2 | **Replaces the Inventory Control Tower** | The 8 tabs in `#ictTabs` are retired; the reference's 7 navigation groups / 24 screens take their place inside the same `#inventoryView` overlay. |
| 3 | **Keep a single sellable quantity** | `manual_inventory.quantity` stays the number Shopify and Zoho read. The ledger's four buckets are additive detail; sellable is *derived*, never stored twice. |
| 4 | **Video: record everything, compress in browser, store on Cloudflare R2** | No new paid storage, no media through Render, free 10 GB and zero egress cost. |

Inventory becomes true by **physically scanning every item**. Because no barcodes exist yet, OFFCOMFRT mints and prints
its own.

---

## 2. Verified current state

### 2.1 The surface being replaced

| Item | Fact |
|---|---|
| Entry point | `public/shoppers/index.html`, `#ictTabs` → 8 buttons: `home`, `attention`, `master`, `stockroom`, `buy`, `forecast`, `ageing`, `founder` |
| Controller | `public/shoppers/assets/shoppers-inventory-tower.js` (1,744 lines) |
| Stock room | `public/shoppers/assets/shoppers-stock-room.js` (1,478 lines) |
| Forecast workspace | `shoppers-forecast-engine.js` + `shoppers-forecast-workspace.js` (nine views, client-side, exact-day horizons) |
| Hub shell | `public/shoppers/assets/shoppers-app.js` (9,999 lines), `shoppers-hub.css` (8,068 lines) |
| Data | one cached `GET /api/admin/inventory` response; the tabs are read-only analytics over it |
| Class namespace | `.ict-tabs`, `.ict-main` (`padding:1.5rem 2rem .6rem; max-width:1600px`), `.ict-card`, `.ict-error` |
| Fonts in use | Inter (body), Outfit (headings), Archivo Narrow (stat values / uppercase) |

### 2.2 What the database actually has

Proven by grepping `CREATE TABLE IF NOT EXISTS` in `src/database/db.js`, not assumed.

| Exists | Does not exist |
|---|---|
| `manual_inventory` (one quantity per row, plus category/price fields) | locations, racks, shelves, working areas |
| `inventory_adjustments` | stock buckets, balances keyed by location |
| `hub_operators`, `hub_operator_activity` | a movement ledger (append-only history) |
| Shopify / Zoho / Delhivery integration tables | product–SKU entity model, colour/size matrix |
| | barcodes, label print log |
| | count sessions, receiving sessions, QC decisions, transfers |
| | purchase orders, manufacturers, demand events |
| | packing sessions, pack scans, videos, exceptions, reservations |
| | WMS users/roles, settings, audit log, idempotency store |

**Consequence:** the reference is not a restyle job. Its screens all sit on a location × bucket ledger that does not
exist. The build is a new subsystem plus a migration of the current table into it.

### 2.3 The trap to respect

The tower reads a cached aggregate. Any WMS write that changes stock must invalidate that same cache key, or the hub
keeps showing the pre-write number. Every write path in this plan ends with the existing invalidation call, and the
tests in §20 assert it.

---

## 3. Target architecture

### 3.1 Layers

| Layer | Lives in | Rule |
|---|---|---|
| Constants (buckets, movement types, transition matrix, picklists) | `src/services/wms/constants.js` | single source; mirrored to the client in `shoppers-wms-ledger.js`; no route hard-codes a bucket pair |
| Ledger | `src/services/wms/ledger.js` | the **only** module that writes `wms_stock_balances` |
| Domain services | `src/services/wms/{receiving,qc,counts,packing,videos,planning,reports}.js` | call `move()`; never touch balances directly |
| HTTP | `src/routes/wmsRoutes.js` mounted under the existing admin auth chain | thin: validate, authorise with `wmsCan()`, call a service |
| Front end | `public/shoppers/assets/shoppers-wms*.js` | no module fetches except through `api()` |

### 3.2 New files

| File | Responsibility |
|---|---|
| `supabase_migration_wms_*.sql` (one per phase) | additive DDL only; no destructive statement anywhere |
| `src/services/wms/constants.js` | the 14 movement types + `RULES` matrix + picklists |
| `src/services/wms/ledger.js` | `move()`, `withSkuLock()`, `reconcile()` |
| `src/services/wms/{labels,barcode}.js` | Luhn minting, retire/replace, ZPL generation |
| `src/services/wms/{receiving,qc,counts,packing,videos,planning,reports}.js` | subsystem services |
| `src/routes/wmsRoutes.js` | the API surface in §13 |
| `src/storage/r2.js` | presigned multipart URLs, retention purge, legal hold |
| `public/shoppers/assets/shoppers-wms.js` | boot, sidebar, router, `api()`, `modal()`, `tbl()`, `toast()` |
| `public/shoppers/assets/shoppers-wms-ledger.js` | shared vocabulary and formatting |
| `public/shoppers/assets/shoppers-wms-station.js` | packing station: scanner capture + video |
| `public/shoppers/assets/shoppers-wms-warehouse.js` | receiving, QC, locations, transfers, counts, adjustments |
| `public/shoppers/assets/shoppers-wms-planning.js` | forecast, POs, manufacturers, demand events |
| `public/shoppers/assets/shoppers-wms-insight.js` | dashboard, reports, performance, audit, users, settings, integrations |
| `public/shoppers/assets/shoppers-wms.css` | the theme map in §16 |
| `test/wms-*.test.js` | ledger matrix, labels, counts, packing gates |

### 3.3 Reused rather than rewritten

- Hub shell, operator session, admin auth middleware, sidebar mechanics, existing `.ict-card` / `.ict-tabs` CSS.
- `manual_inventory` as the sellable mirror that Shopify/Zoho keep reading.
- The forecast engine's exact-day demand maths and CSV export patterns.
- The existing cache-invalidation helper for the inventory aggregate.
- `hub_operators` for identity: WMS roles hang off operator records, they do not create a second login system.

---

## 4. Data model

All tables are additive, prefixed `wms_`, in the existing ShopperHub database.

### 4.1 Catalogue

| Table | Key columns |
|---|---|
| `wms_products` | `id`, `name`, `style_prefix` (3 letters, immutable), `category`, `collection`, `season`, `manufacturer_id`, `image_url`, `description`, `status` |
| `wms_colours` | `code` (2–4 letters, unique), `name` (unique case-insensitive) |
| `wms_skus` | `id`, `product_id`, `colour_code`, `size`, `sku_key` (`HEN001-BLK-M`), `shopify_variant_id` (unique), `shopify_product_id`, `cost`, `price`, `mrp`, `weight_g`, `hsn`, `gst_rate`, `min_threshold`, `reorder_point`, `safety_stock`, `lead_time_days`, `shopify_buffer`, `status` |
| `wms_combos` | `combo_id`, `component_sku_id`, `qty` — availability computed, never stored |
| `wms_barcodes` | `value` (`OFC…`, unique), `sku_id`, `status` (`Active`/`Retired`), `replaced_by`, `reason`, `created_at`, `retired_at` |
| `wms_label_prints` | who, what, copies, reason, at |

Sizes are the fixed list `XS, S, M, L, XL, XXL, 3XL, FREE`. SKU numbers come from a per-prefix counter (999 max per
prefix); barcodes come from a Postgres sequence, never `max + 1`.

### 4.2 Ledger core

```sql
CREATE TABLE IF NOT EXISTS wms_locations (
  id BIGSERIAL PRIMARY KEY,
  code TEXT UNIQUE NOT NULL,              -- R01-S03 | PACK-1 | QC | DAMAGED | QUARANTINE | INWARD
  type TEXT NOT NULL CHECK (type IN ('Storage','Inward','Packing','QC','Damaged','Quarantine')),
  status TEXT NOT NULL DEFAULT 'Active',
  barcode_value TEXT UNIQUE
);

CREATE TABLE IF NOT EXISTS wms_movements (
  id BIGSERIAL PRIMARY KEY,
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  type TEXT NOT NULL,                     -- one of the 14 in 5.2
  sku_id BIGINT NOT NULL REFERENCES wms_skus(id),
  from_loc BIGINT REFERENCES wms_locations(id),
  to_loc   BIGINT REFERENCES wms_locations(id),
  from_bucket TEXT, to_bucket TEXT,
  qty INT NOT NULL CHECK (qty > 0),
  ref_type TEXT, ref_id TEXT,             -- Order | PO | Receiving | Count | Adjustment | Exchange
  reason TEXT, note TEXT,
  actor TEXT NOT NULL, idempotency_key TEXT UNIQUE
);

CREATE TABLE IF NOT EXISTS wms_stock_balances (
  sku_id BIGINT NOT NULL REFERENCES wms_skus(id),
  loc_id BIGINT NOT NULL REFERENCES wms_locations(id),
  bucket TEXT NOT NULL CHECK (bucket IN ('Sellable','Packing','QCHold','Damaged')),
  qty INT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (sku_id, loc_id, bucket)
);
```

`wms_movements` is append-only: no UPDATE, no DELETE, ever. Corrections are further movements.

### 4.3 Operational

| Group | Tables |
|---|---|
| Counts | `wms_count_sessions` (loc, state, blind flag, actor), `wms_count_scans` (`UNIQUE (session_id, barcode_value)`), `wms_count_lines` (expected, counted, final, decision) |
| Inward | `wms_receiving_sessions`, `wms_receiving_lines` (expected/received/damaged), `wms_receiving_scans` (result per read) |
| Purchasing | `wms_manufacturers`, `wms_purchase_orders`, `wms_purchase_order_lines`, `wms_demand_events` |
| Outward | `wms_orders`, `wms_order_lines`, `wms_order_events`, `wms_picks` (unit → shelf), `wms_reservations`, `wms_exchanges` |
| Packing | `wms_pack_sessions` (station, order version, state), `wms_pack_scans` (result, offset_ms, ack_at), `wms_videos`, `wms_exceptions` |
| Control | `wms_users` (maps to `hub_operators`), `wms_role_perms`, `wms_settings`, `wms_audit`, `wms_idempotency`, `wms_stations`, `wms_label_queue` |

### 4.4 Collection map — reference state → tables

The reference keeps one `blank()` state object. Every key in it has a home here, so nothing in the design pack is
unimplemented and nothing here is invented.

| Reference key | Table | Note |
|---|---|---|
| `colours`, `manufacturers`, `products`, `skus`, `combos` | `wms_colours`, `wms_manufacturers`, `wms_products`, `wms_skus`, `wms_combos` | |
| `barcodes`, `labelPrints` | `wms_barcodes`, `wms_label_prints` | |
| `locations`, `stations` | `wms_locations`, `wms_stations` | |
| `balances` (key `sku\|loc\|bucket`) | `wms_stock_balances` | the key becomes the primary key |
| `movements` | `wms_movements` | append-only |
| `reservations` | `wms_reservations` | `state Active/Closed`, `closedAt`, `reason` |
| `orders`, `exchanges` | `wms_orders`, `wms_order_lines`, `wms_order_events`, `wms_exchanges` | |
| `sessions`, `scans`, `videos`, `exceptions` | `wms_pack_sessions`, `wms_pack_scans`, `wms_videos`, `wms_exceptions` | |
| `adjustments`, `counts`, `receivings` | `wms_adjustments`, `wms_count_*`, `wms_receiving_*` | |
| `pos`, `demandEvents`, `salesHistory` | `wms_purchase_orders(+_lines)`, `wms_demand_events`, `wms_sales_history` | `salesHistory` is spelled out in §11.2 |
| `users`, `audit`, `webhooks`, `integrations`, `settings`, `seq` | `wms_users`, `wms_role_perms`, `wms_audit`, `wms_webhooks`, `wms_settings`, Postgres sequences | `seq` counters become sequences, never counters in a row |

### 4.5 Numbering conventions

Displayed identifiers are stable, prefixed and zero-padded; each comes from its own sequence.

| Object | Shape | Example |
|---|---|---|
| Barcode | `OFC` + 8 digits + Luhn | `OFC000000042` |
| Location | `R<nn>-S<nn>` for storage; free code for working areas | `R01-S03`, `PACK-1`, `QC`, `DAMAGED` |
| Location label | `LOC-` + location code | `LOC-R01-S03` |
| SKU | `<3-letter style prefix>-<COLOUR>-<SIZE>` | `HEN001-BLK-M` |
| Movement / session / count | `MV-` / `PK-` / `CNT-` + integer | `MV-4471` |
| Receiving / adjustment / exception | `RCV-` / `ADJ-` / `EXC-` + integer | `ADJ-19` |
| Purchase order / order | prefix + 4 digits, per-prefix counter | `PO-0042`, `EX-0007` |

### 4.6 Conventions

- One migration file per phase, each idempotent (`IF NOT EXISTS`), applied through the existing boot-time
  `addColumnIfNotExists` self-heal pattern so a fresh DB and a live DB converge.
- Money as `NUMERIC(12,2)`, timestamps `TIMESTAMPTZ`, IST only at presentation.
- Nothing is deleted: retire, cancel, write off, or archive.

---

## 5. The ledger model

### 5.1 Buckets and the balance key

`BUCKETS = Sellable | Packing | QCHold | Damaged`, keyed `sku|location|bucket` (`bkey` in the reference). A unit is in
exactly one bucket at exactly one location at any moment.

### 5.2 Movement types and the transition matrix

Verbatim from the reference `RULES` object. `null` means "outside the ledger" (an inbound origin or an outbound sink).

| Type | Label | Legal transitions |
|---|---|---|
| `INITIAL_STOCK` | Initial stock | `null → Sellable` |
| `INWARD` | Inward | `null → Sellable` |
| `INWARD_DAMAGED` | Inward (damaged) | `null → Damaged` |
| `PACK_START` | Pack started | `Sellable → Packing` |
| `PACK_COMPLETE` | Packed and shipped | `Packing → null` |
| `PACK_ABORT` | Packing aborted | `Packing → Sellable` |
| `RETURN_IN` | Return / RTO in | `null → QCHold` |
| `QC_PASS` | QC pass | `QCHold → Sellable` |
| `QC_FAIL` | QC fail | `QCHold → Damaged` |
| `DAMAGE_FOUND` | Damage found | `Sellable → Damaged` |
| `WRITE_OFF` | Write-off | `Damaged → null` |
| `RETURN_TO_MANUFACTURER` | Returned to manufacturer | `Damaged → null`, `Sellable → null` |
| `TRANSFER` | Transfer | `Sellable → Sellable`, `QCHold → QCHold`, `Damaged → Damaged` (location changes, bucket does not) |
| `ADJUSTMENT` | Adjustment | `null → any bucket`, `any bucket → null` |

A request naming an illegal pair is refused with `WMS_ILLEGAL_MOVE` and writes nothing — not even an audit row that
implies a movement.

### 5.3 `move()` — guard order

The reference validates in a fixed order; the service must reproduce it so the same mistake always produces the same
message.

| # | Check | Failure |
|---|---|---|
| 1 | `qty` is an integer and `> 0` | *Quantity must be a whole number above zero.* → 422 |
| 2 | `(from.bucket, to.bucket)` is legal for the type | `WMS_ILLEGAL_MOVE` — *…cannot move stock from outside to Damaged.* |
| 3 | `TRANSFER` names two different locations | *Pick two different locations for a transfer.* |
| 4 | `RETURN_TO_MANUFACTURER` out of `Sellable` does not exceed `available` | *Only *n* unreserved unit(s) of *SKU* can leave.* |
| 5 | Source balance covers `qty` | `WMS_SHORT_STOCK` — *R01-S03 has only 2 sellable unit(s) of HEN001-BLK-M.* |
| 6 | Apply the two balance deltas, then insert the movement row | one transaction; nothing partial |

The reference achieves atomicity with a whole-state snapshot (`atomic()`); the server achieves it with a single
transaction, which is the same guarantee with a real database behind it. A refused move writes nothing at all.

### 5.4 `stock()` — the numbers every screen reads

Per SKU, summed across all locations. Verbatim from the reference.

| Field | Definition |
|---|---|
| `Sellable` / `Packing` / `QCHold` / `Damaged` | `Σ_locations balance(sku, loc, bucket)` |
| `physical` | `Sellable + Packing + QCHold + Damaged` |
| `reserved` | `Σ qty` of that SKU's reservations in state `Active` |
| `available` | `Sellable − reserved` |
| `shopify` | `max(0, Sellable − reserved − buffer)`, `buffer = wms_skus.shopify_buffer ?? settings.defaultBuffer` |

Nothing is double-counted: `PACK_START` has already moved the unit out of `Sellable` into `Packing`, so `reserved`
covers only orders that exist but have not been started. Packing and reserved are the same pipeline at two different
moments, which is why `available` subtracts one and not the other.

**Why decision 3 is safe.** All five figures are derived at read time from one source of truth. `manual_inventory.quantity`
keeps being the single number Shopify and Zoho read; the sync job writes `shopify` into it after every ledger write and
nightly. The WMS never stores a second truth — it stores the detail the truth is computed from.

### 5.5 Concurrency and idempotency

| Concern | Mechanism |
|---|---|
| Two writers on one SKU × location | `pg_advisory_xact_lock(hashtextextended(sku \|\| '|' \|\| loc, 0))` held for the transaction |
| Negative balance | upsert guarded `ON CONFLICT … DO UPDATE SET qty = qty + EXCLUDED.qty WHERE wms_stock_balances.qty + EXCLUDED.qty >= 0`; zero rows updated → `WMS_SHORT_STOCK` |
| Retried request | `idempotency_key` unique on `wms_movements`; a repeat returns the original result, it does not double-move |
| Two packers, one unit | reservations (`wms_reservations`) hold units at `PACK_START` and release on `PACK_ABORT` |
| Order edited while being packed | `wms_pack_sessions.order_version` versus the live order version → `WMS_STALE_VERSION` |
| Read-modify-write races | balance writes are always deltas applied by the ledger, never absolute values from the client |

### 5.6 `reconcile()`

Build `Σ(qty)` per `sku|loc|bucket` from `wms_movements` (add where `to_loc`, subtract where `from_loc`), then diff
against `wms_stock_balances` over the union of both key sets. Each difference is reported as
`{ key, ledger, cached }` — exactly the columns of the *Ledger reconciliation* report (§12). Runs nightly and on
demand. A mismatch is an alert, not a silent repair; the rebuild job replays the ledger into the balances table and
records the event in `wms_audit`.

---

## 6. Labels and the scanner you already own

### 6.1 Symbology

Fingers **QuickScan WL2** is a 1D laser HID-keyboard device: it types into the focused field and cannot read QR.
Therefore **Code 128** — dense enough for 13 characters, universally readable by any future device, and printable on a
203 dpi direct-thermal unit.

### 6.2 Minting

```
label_code = 'OFC' + 8 digits from a Postgres sequence + 1 Luhn check digit      -- 13 chars total
```

- Immutable and independent of the SKU, so renaming a product or merging SKUs never invalidates a printed label.
- Minted inside the same transaction that creates the SKU; never `max + 1`.
- Replacing a barcode retires the old row (`status='Retired'`, `replaced_by` → new row) and mints a new one. Nothing is
  deleted. The response reports how many units are still expected to carry the old label, and the UI routes the
  operator to the label queue.

### 6.3 Label geometry and ZPL

50 × 25 mm direct thermal at 203 dpi: `^PW400 ^LL200`, barcode `^BY2,2,60 ^BCN,60,Y,N,N`, `^PQ{n},0,1,Y`, `^CI28`.
Field order on the label: product name · colour · size, SKU key, Code 128 with human-readable text, brand line.
Input is stripped of `^ ~ \`, truncated to 32 characters. A PDF sheet of the same labels is generated for a print shop.

### 6.4 Scanner settings

| Setting | Value | Why |
|---|---|---|
| Interface | HID keyboard | the only mode the WL2 has |
| Symbologies | Code 128 ON; EAN-13, UPC-A, Code 39, ITF OFF | kills the "it read the printing on the box" class of bug |
| Suffix | Enter | the capture module terminates on Enter |
| Prefix | none | routing is by the `OFC` / `LOC` content prefix |
| Repeated read | OFF at the scanner | debounce belongs to the app (800 ms) so typed and scanned input follow one rule |
| Wireless | one dongle per station, never shared | a scan in the wrong station is worse than no scan |
| Beep / LED | ON | the packer looks at the box, not the screen |

### 6.5 Capture module contract (front end)

- Detect scanner input by inter-key timing, terminate on Enter, never treat it as typing.
- Route by prefix: `OFC…` → SKU field, `LOC…` → location field, AWB/order → order field.
- Suppress paste; ignore anything that is not a valid code shape.
- 800 ms debounce on an identical consecutive code → recorded as `Debounced`, not counted.
- Focus recovery: if focus is lost (address bar, another tab), the next scan must still be caught.
- Offline queue: scans are buffered and replayed with their idempotency keys if the network drops mid-count.
- Visible acknowledgement on every read — the highlight plus the banner. Silent acceptance is the number-one failure
  of warehouse software.

### 6.6 Hardware acceptance test (before a desk is signed off)

1. Scan 20 different OFC labels into a notes file → 20 lines, 13 characters each.
2. Scan one label twice within 800 ms → app reports `Debounced`.
3. Scan it twice after 1 s → app reports two reads.
4. Scan while browser focus is elsewhere → nothing lost, refocus handler catches it.
5. Scan a `LOC-` code on Transfers → the location field fills, not the SKU field.
6. Scan a creased / sun-bleached label → `UnknownBarcode`, never a wrong SKU.
7. Walk 8 m from the dongle and scan → succeeds or fails loudly, never half.
8. Print 10 labels, read all 10 back → any single failure means adjusting printer darkness, not the code.

---

## 7. Stock counts: how inventory becomes true

### 7.1 Session lifecycle and kinds

Two kinds, chosen when the count starts:

| Kind | Purpose | Requires | Effect of approval |
|---|---|---|---|
| `Cycle` | routine verification of selected shelves | — | every row where `final ≠ expected` is raised as a `Pending` adjustment |
| `GoLive` | the first count that sets opening stock | count mode **on**, and no previously approved GoLive count | `INITIAL_STOCK` written per row with `final > 0`, count mode switched **off** by itself, deferred orders replayed |

State machine, exactly three states plus the decision: `Open → Submitted → Approved | Rejected`. A count cannot be
submitted empty (*Nothing has been counted.*). A GoLive count cannot be approved by the person who ran it
(*Someone other than the auditor approves the go-live count.*).

Options at creation: **blind** (default on) and a free-text **scope** note (*Racks R01–R04, high-value SKUs*).

### 7.2 The two-panel scan workflow

One screen, two fields, strictly ordered:

1. **Scan shelf** — accepts the location's `LOC-` barcode or its code typed uppercase. Unknown → *No location with
   barcode X.* The shelf becomes `curLoc`; nothing can be counted before this.
2. **Scan every unit on R01-S03** — disabled until a shelf is set, then autofocused, so a counter works shelf by shelf
   without touching the mouse.

| Read | Result |
|---|---|
| Active barcode, shelf already selected | a line for that SKU × shelf is created if absent, `counted += 1` |
| Same unit read twice | refused at the API with `WMS_DUPLICATE_SCAN` — `UNIQUE (session_id, barcode_value)`; the reference increments blindly, the server does not |
| Retired barcode | refused, and the message names the replacement code |
| Unknown barcode | refused, unit set aside |
| Mistake counted | **Remove one** decrements that line while the count is `Open` |

Every line carries `counted`, and optionally `recount`; the number that decides anything is
`final = recount ?? counted`.

### 7.3 Recount, ghost rows and blind mode

- **Recount** is an approver's action, available only after `Submitted`: enter the true quantity for one SKU × shelf.
  It does not rewrite the counter's work — `counted` stays as submitted, `recount` sits beside it, and the audit row
  names who entered it. This is the difference between a correction and a cover-up.
- **Ghost rows** (Cycle counts only): any SKU with a positive Sellable balance at a counted location that never appeared
  in the lines is shown as `0 (not found)` with `missing = true`. An omission is then visible instead of silent — the
  most common way a count lies.
- **Blind mode**: while the count is `Open`, the counter never sees `expected`. The System and Difference columns appear
  only after submission, so the count is not anchored to the number being verified.
- **Go-live cross-check**: a *Counted vs labels printed* panel compares counted units against labels printed per SKU.
  Every unit was labelled before the count, so the two should agree; any difference is an instruction to recount, not
  to adjust.

### 7.4 Count mode

`settings.countMode = true` shows a standing banner (*Orders sync but are not reserved, and stock pushes to Shopify are
paused*), orders placed while it is on get the event *Reservation deferred until the count is approved*, and the push
function returns 0 units. On exit `replayPending()` re-reserves the deferred orders in `placed_at` order and reports how
many were reserved — an order placed mid-count is never lost and never oversold. Reserving is all-or-nothing per order:
all lines are checked before any reservation is written, so a short order holds nothing and no partial rollback is ever
needed.

### 7.5 First physical count = go-live

1. Create locations (racks/shelves) and the working areas; print their `LOC-` labels.
2. Print `OFC` labels for every SKU × colour × size; stick them on every unit as it is counted.
3. Run one count session per shelf, scanning every unit; submit with a second person approving.
4. Approve the GoLive count. Opening stock is written as `INITIAL_STOCK` **from the count itself**, per SKU × shelf — no
   migration of the old number, because the old number is what we are verifying.
5. Count mode switches off as part of that approval and `replayPending()` reserves the deferred orders in placement
   order; write the derived sellable into `manual_inventory`.
6. Discrepancies found during the count are queued automatically as `Pending` adjustments — one per differing line,
   carrying `system_qty`, `counted_qty`, the delta and reason *Physical count discrepancy*, remarks pointing back at the
   `CNT-` number — and each is approved by someone holding `adjustment.approve` who is not the counter. The audit trail
   therefore explains the change from the previous figure instead of burying it in one bulk write.

---

## 8. Inward: receiving, QC, transfers, adjustments

### 8.1 Receiving

One session per inward event. `INWARD_TYPES`: Purchase order · Manufacturer purchase (no PO) · Customer return · RTO ·
Exchange return · Other approved inward. A purchase-order receipt must name the PO (*Choose the purchase order being
received.*).

| Aspect | Rule |
|---|---|
| Session states | `Open ⇄ Paused → Confirmed`, with `Cancelled`; scanning is refused unless the state is `Open` |
| Line pre-fill | for a PO, `expected = max(0, ordered − received)` — a reopened or second session cannot double-count what an earlier one already booked |
| Damaged on arrival | a **Unit is damaged** checkbox at the scan field routes that read to `damaged` instead of `received` |
| Off-PO read | line created with `expected = 0`, status `Not on PO` |
| Over-receipt | status `Excess`; confirming is blocked until `inward.approve_excess` records a second person (`excess_approved_by`) |
| Scan log | every read is kept: time, barcode, SKU, result (`Ok` / `Not on PO` / `Excess` / `Retired barcode` / `Unknown barcode` / `Removed`), damaged flag, by whom |
| Retired or unknown code | not accepted; logged and shown as *Not accepted*, so a mis-stuck label is discoverable later |
| Correction | **Remove one** per line while the session is live |
| Lock | Confirm asks once (*Confirm RCV-7? Stock is added and the session is locked.*), then the session is read-only and printable |

Movements written on confirm, in one transaction, per line:

| Inward kind | Movement | Bucket |
|---|---|---|
| Purchase order / manufacturer / other | `INWARD` for the good units | `Sellable` at the chosen location |
| the same, damaged units | `INWARD_DAMAGED`, reason *Damaged on arrival* | `Damaged` at the chosen location |
| Customer return / RTO / exchange return | one `RETURN_IN` for good + damaged, the damaged count named in the reason | **`QCHold`, whatever location the operator picked** |

Returns are forced into QC hold server-side because an un-inspected return is not sellable stock. For a PO the line
quantities are updated (`received += good + damaged`, an off-PO SKU appended with `ordered = 0`), the PO moves to
`Closed` when every line is covered and `PartiallyReceived` otherwise, and `arrived_at` is stamped. `flag_shorts()` then
runs (§9.7).

### 8.2 Returns QC and damaged stock

Both lists are **derived from balances**, not stored separately: one row per `sku × location` whose bucket is `QCHold`
(or `Damaged`) with a positive quantity. Tabs: **QC hold** and **Damaged**.

| Action | Movement | Form | Guard |
|---|---|---|---|
| Pass | `QC_PASS`, `QCHold → Sellable` | units, put-away shelf, notes | the shelf list is restricted to `type = Storage`; units ≤ the balance shown |
| Fail | `QC_FAIL`, `QCHold → Damaged` | units, destination (defaults to the Damaged area), notes | notes **required** — *What is wrong with it* |
| Write off | `WRITE_OFF`, `Damaged → outside` | units, reason / reference | units ≤ the Damaged balance |
| Return to manufacturer | `RETURN_TO_MANUFACTURER`, `Damaged → outside` | units, reason / reference | same cap; from `Sellable` it is additionally capped at `available` (§5.3) |
| Mark shelf stock damaged | `DAMAGE_FOUND`, `Sellable → Damaged` | SKU, on-shelf location, destination, units, what is wrong | from the Damaged tab; raises the short re-check |

The unit cap is computed by the server when the dialog opens and re-checked inside `move()` on submit — the client's
`max` attribute is a convenience, never the control.

### 8.3 Transfers

Scan the `LOC-` from, scan the `LOC-` to, scan units, confirm. `TRANSFER` changes location and keeps bucket; the same
location on both sides is refused (*Pick two different locations for a transfer.*). Guards: the source balance must cover
the quantity (`WMS_SHORT_STOCK`, naming the location, the bucket and the SKU), and a location cannot be deactivated while
it still holds stock.

### 8.4 Adjustments

Requested, never applied by the requester. `ADJ_REASONS` (9): Physical count discrepancy · Damaged goods · Lost
inventory · Theft/suspected loss · Incorrect receiving · Incorrect dispatch · Returns not recorded · Data migration
correction · Other. A request carries SKU, location, bucket, `system_qty`, `counted_qty`, the derived `delta`, reason,
optional remarks and evidence. Flow `Pending → Approved | Rejected`; the decider must hold `adjustment.approve`, must not
be the requester, and is stored as `decided_by`. Approval writes the `ADJUSTMENT` movement; because both quantities are
kept on the row, the *Stock discrepancies* report can show the gap rather than only the correction.

---

## 9. Outward: orders, reservations, packing station

### 9.1 Order status vocabulary

`ORDER_STATUS` / `STATUS_LABEL` from the reference:

| Key | Label |
|---|---|
| `Synced` | Awaiting label |
| `Short` | Short |
| `LabelPrinted` | Dispatched (label printed) |
| `Packing` | Packing |
| `Packed` | Packed |
| `PickedUp` | Picked up |
| `Delivered` | Delivered |
| `RTO` | RTO |
| `Cancelled` | Cancelled |

`ORDER_SOURCES`: Shopify · Influencer · Replacement · Exchange · Other. Couriers: Shiprocket · Delhivery One · Ekart.

### 9.2 Reservations and picks

| Concept | Rule |
|---|---|
| Reservation | `PACK_START` moves units `Sellable → Packing`. That move **is** the reservation: a unit in Packing is not in `available`, is not in the Shopify push, and cannot be taken by another order. |
| Unreserved guard | reserving more than `available` fails with *Only n unit(s) of SKU available to reserve.* |
| Pick | when a session opens, each required unit is assigned a shelf by `sellableShelves(sku)` — the Sellable locations for that SKU, **most stock first** — recorded in `wms_picks` |
| Abort | `PACK_ABORT` returns each unit to the exact shelf recorded in its pick row, never to an average location |
| Combo | an order line of a combo is exploded into its components (`explode(skuId, qty)`) before reserving; the combo itself has no barcode, no balance and is excluded from the forecast |
| Cancel mid-pack | sets `cancel_pending`; the station's poller raises a full-screen stop before the next scan |

### 9.3 Packing session states

`Open → Completed`, with `Exception` (waiting on a supervisor) and `Idle` (heartbeat lost — tab closed or machine
asleep) as the two failure states. Sessions are restored from `sessionStorage` so a refresh does not lose the scan
history. A station is bound to a packing location (`wms_stations.packing_loc_id`); every `Packing`-bucket balance for
that session lives at that location, which is what makes `PACK_COMPLETE` (`Packing → outside`) provable per table.

### 9.4 The completion gates

`Complete packing` is disabled until `all units scanned AND video in Completed/ExceptionApproved AND no open
exception`. Server-side, the same chain runs in order and each failure returns its own message:

1. every unit must be scanned;
2. resolve the open exception first;
3. if `requireVideo`, the packing video must be finished;
4. acknowledge every warning scan (`WrongSku`, `Excess`, `UnknownBarcode`);
5. the order version must be unchanged since packing started, otherwise raise *Order changed during packing*.

Then, in one transaction: `PACK_COMPLETE` per line (`Packing → null`), order → `Packed`, session → `Completed`, order
event, audit row.

### 9.5 Scan results and the overlays

| Result | Overlay the packer sees |
|---|---|
| `Correct` | green-free "last scan: correct" banner with the SKU name |
| `WrongSku` | **WRONG PRODUCT SCANNED** — what was scanned, what is still needed, "Put it back. It does not count toward this order." |
| `Excess` | **QUANTITY EXCEEDED** — required vs already scanned, "This extra unit was rejected. Put it back." |
| `UnknownBarcode` | **UNKNOWN BARCODE** — "not an active Offcomfrt barcode. Set the unit aside. Do not pack it." |
| `Debounced` | recorded only, no overlay |

Every non-`Correct` read needs an explicit acknowledgement (`ack_at`) before the order can complete — acknowledging
closes the overlay and stamps the oldest unacknowledged warning scan.

There is a sixth gate, earlier than the other five and easy to miss: **a scan is refused until the video is
`Recording`** (or `ExceptionApproved`), with *Start the packing video before scanning.* Without it, evidence exists but
is not time-aligned with the scans, and `offset_ms` has no origin.

### 9.6 Exceptions

`EXC_TYPES` (14): Product missing from shelf · Barcode damaged · Product has no barcode · Wrong SKU from manufacturer ·
Shopify order mismatch · Order changed during packing · Camera failure · Video upload failure · Scanner failure ·
Duplicate order · Inventory shortage · Product damaged · Wrong size discovered · Quantity discrepancy.

Resolution has exactly three paths, each requiring a reason:

| Path | Effect | Guard |
|---|---|---|
| **Resume** | packing continues | — |
| **Abort** | `abortSession`: units back on their exact shelves, reservations released | — |
| **Approve without video** | completes with `ExceptionApproved` video status | allowed **only** for *Camera failure* or *Video upload failure* |

Supervisor approval is four-eyes: another person's email **and PIN**, that person must hold `pack.supervise`, and the
person who raised the exception may not approve it.

### 9.7 Short re-evaluation — the job that keeps promises honest

`replayPending()` runs after every event that can add stock (receiving confirmed, QC pass, damage found, adjustment
approved) and on exiting count mode. It walks the orders flagged `pending_reserve`, oldest placed first, skipping
cancelled ones, and tries to reserve each: success clears the flag, records a *Reserved* event and, if the order was
`Short`, returns it to `LabelPrinted` when an AWB already exists, otherwise `Synced`. Failure leaves it `Short` with the
shortage message as the event detail. It returns how many orders it recovered — that is the number the go-live toast
reports.

Two properties matter: **shortage is a state, not a dead end** — nothing is manually re-driven after stock arrives; and
**no order is ever oversold**, because `reserveOrder` checks every exploded line against `available` before writing any
reservation.

### 9.8 Order events and manual order numbering

Every status change appends an immutable event `{at, type, detail, by}` to the order — the audit trail an operator reads
when a parcel is disputed. Event vocabulary from the reference: `Created` · `Item added` · `Reserved` · `Short` ·
`Count mode` · `Packing started` · `Packing aborted` · `Packed` · `Label printed` · `Cancelled` · `Lost in transit`.

Manual (non-Shopify) orders are numbered by source through one per-prefix sequence: Influencer `INF-0001`, Replacement
`RPL-0001`, Exchange `EXC-0001`, Other `OTH-0001`; Shopify orders keep their own shop order number. Exchange requests
and the replacement orders they create are linked both ways, so the exchange screen can show the original and the new
parcel in one view.

---

## 10. Video evidence (decision 4)

### 10.1 Capture contract

| Property | Value |
|---|---|
| Codec preference order | `video/webm;codecs=avc1.42E01E,opus` → `video/webm;codecs=vp8,opus` → `video/webm` |
| Resolution / bitrate | 640 × 480 preferred (1280 × 720 requested when available), ~300 kbps video |
| Part size | recorder stopped and restarted every 10 s, so a crash loses at most one part |
| Integrity | SHA-256 computed in the browser per part, stored with the object key |
| Scan markers | each scan stores `offset_ms` into the recording; playback jumps to the moment a unit was scanned |
| Camera position | looking down at the packing surface so each unit's label is legible as it is scanned |
| Browser | Chrome or Edge only — Firefox's webm/opus output is weaker for the seek-and-verify workflow |

### 10.2 Upload path

`POST /wms/videos/start` → presigned R2 multipart URLs per part → browser PUTs each part directly to R2 →
`POST /wms/videos/complete` with the part ETags and the hash list. **Bytes never pass through Render**, so a video does
not cost request time or server disk. Upload failures raise the *Video upload failure* exception rather than silently
dropping evidence.

### 10.3 States, retention, privacy

`NotStarted → Recording → Uploading → Completed`, plus `Failed` and `ExceptionApproved`.

- Retention is computed per video, not per upload: **`retain_until = delivered_at + retentionHours` (72)**, so the clock
  starts when the customer receives the parcel, not when the packer sealed the box. RTO stock is kept until the unit is
  restocked. Anything flagged `legal_hold` is kept until the hold is cleared, by a person with `video.view`.
- The purge job deletes expired parts unless `legal_hold` is set; there is deliberately **no delete endpoint** — nobody
  can destroy evidence, only the clock and the hold flag move retention.
- Videos are addressable only through the Videos screen, gated by `video.view`; every view and download is an audit
  row. Nothing is stored on the public CDN and no signed URL outlives the session.
- Storage arithmetic: ~300 kbps ≈ 225 MB per hour ≈ 135 MB per 10-minute pack — the R2 free tier covers roughly 70
  hours of footage, and the retention window is what keeps it there.

---

## 11. Planning: forecast, purchase orders, manufacturers, demand events

### 11.1 Forecast — the exact arithmetic

A weekly **order-up-to** model over a `sigmaWindow`-day demand series. The planner shows every input so the number can
be checked by hand.

| Symbol | Definition | Source |
|---|---|---|
| `W` | demand window | `settings.sigmaWindow` (60) |
| `d` | mean daily demand = `Σ series(W) / W` | `wms_sales_history`, else the order history |
| `sigma` | `sqrt( Σ(x − d)² / W )` — population form, divisor `W` | same series |
| `L` | lead time, falling back SKU → manufacturer → `settings.leadTimeDays` (8) | `wms_skus`, `wms_manufacturers` |
| `R` | review period | `settings.reviewDays` (7) |
| `up` | demand-event multiplier over `L + R` (a campaign or festival is a **factor**, never an addition) | `wms_demand_events` |
| `ss` | `ceil(z · sigma · √L)`, `z = 1.65`; a per-SKU override wins | computed / `wms_skus.safety_stock` |
| `rop` | `ceil(d · up · L + ss)`; a per-SKU override wins | computed / `wms_skus.reorder_point` |
| `onOrder` | `Σ max(0, ordered − received)` over POs not Draft/Closed/Cancelled | `wms_purchase_order_lines` |
| `suggested` | `max(0, ceil(d · up · (L + R) + ss − available − onOrder))` | the number the PO is built from |
| `days` | `available / d` (∞ when `d = 0`) — days of cover | |

The planner table is 14 columns: select · SKU · Available · On order · Daily sales · σ · Event uplift · Lead time ·
Days of stock · Safety stock · Reorder point · Demand L+R · Suggested · Flag.

**Flags, evaluated in this order** (first match wins, so a critical SKU is never labelled "healthy but slow"):

| Flag | Condition | Severity |
|---|---|---|
| `Critical` | `d > 0` and days of cover `< L` | bad |
| `Reorder now` | `d > 0` and `available + onOrder < rop` | bad |
| `Reorder soon` | `d > 0` and `available + onOrder < rop + d·R` | warn |
| `Dead stock` | physical > 0 and days since last sale `> deadDays` (90) | neutral |
| `Slow-moving` | physical > 0 and days since last sale `> slowDays` (30) | neutral |
| `Excess` | `d > 0` and days of cover `> excessCoverDays` (60) | warn |
| `No sales yet` | `d = 0` | neutral |
| `Healthy` | none of the above | ok |

`days since last sale` ignores cancelled orders and, for a combo, looks at orders containing any component.

### 11.2 Sales history

The forecast is only as good as its demand series, so history is importable: a CSV of `sku, date, qty` upserted into
`wms_sales_history`, which seeds `d` and `sigma` retroactively instead of waiting 60 days for the ledger to fill the
window. The count screen reports how many history rows are loaded, because an empty series silently reads as "No sales
yet".

### 11.3 Purchase orders

`PO_STATES`: Draft · Placed · Confirmed · InProduction · Dispatched · PartiallyReceived · Closed · Cancelled, with a
status history per PO (`{at, state, by}`). `on_order` in the forecast is the open quantity across Placed→PartiallyReceived.
Receiving a PO updates the same lines the forecast reads, so buying and counting cannot disagree. A PO keeps an
`expected` date; *PO status* reports the delay against it. "Create PO from selected" takes the checked rows of the
planner straight into a Draft PO with the manufacturer pre-filled and `ordered = suggested`.

### 11.4 Manufacturers and demand events

Manufacturer carries name, lead time, MOQ and a **computed** defect rate — damaged units from `INWARD_DAMAGED` plus QC
fails, over quantity received. It is never typed in. Demand events carry a window, a multiplier and the SKUs affected;
they are the only manual input the forecast accepts.

---

## 12. Reports

21 reports, names verbatim from the reference, each built live from the ledger and the derived `stock()` figures,
filterable by a from/to date range, exportable to CSV and printable.

| Group | Reports | Row source |
|---|---|---|
| Position | Current inventory · Inventory valuation · Inventory by location · Stockouts | balances + `stock()`; Stockouts is Current inventory filtered to `available ≤ 0` |
| Movement | SKU movement ledger · Inventory inward · Inventory outward · Ledger reconciliation | `wms_movements`; inward = no `from_loc`, outward = no `to_loc` |
| Accuracy | Stock discrepancies · Inventory adjustments · Cycle count · Packing accuracy · Incorrect scans | adjustments **plus** receiving lines where `received + damaged ≠ expected`; scans where result ∈ `WrongSku, Excess, UnknownBarcode` |
| Ageing & value | Stock ageing · Dead stock | age measured from the last `INWARD` / `INITIAL_STOCK` / `QC_PASS`; brackets 0–30 / 31–60 / 61–90 / 91–120 / 121–180 / 180+; Dead stock = flag ∈ `Dead stock, Slow-moving` |
| Planning | Replenishment recommendations · Sales velocity · Purchase order status | `suggested > 0`; velocity windows 7/14/30/60/90/180/365 + avg/day (30d) |
| Orders & evidence | Orders packed · Orders awaiting packing · Video evidence index | `packed_at`; status ∈ `Synced, LabelPrinted, Short`; every video with `retain_until` or *Legal hold* |

Infrastructure: one endpoint, `GET /wms/reports/:name?from&to`, returning
`{ columns: [{key, label, align}], rows, generated_at, filter, total_rows }`. The screen renders whatever columns come
back, so adding a report is a server change only. Column sets, money formatting (`₹`, Indian digit grouping) and the
`In`/`Out`/`Physical after` columns of the movement ledger follow the reference exactly — a report the warehouse already
reads in the design pack must not arrive renamed.

---

## 13. API surface (to build)

Mounted under the existing admin auth chain, all responses in one envelope.

```json
{ "ok": true,  "data": {}, "at": "2026-12-01T16:00:00Z" }
{ "ok": false, "error": { "code": "WMS_SHORT_STOCK", "message": "Only 2 left at R01-S03.", "details": {} } }
```

| Code | HTTP |
|---|---|
| `WMS_UNAUTHENTICATED` | 401 |
| `WMS_FORBIDDEN` (missing permission) | 403 |
| `WMS_ILLEGAL_MOVE` / `WMS_SHORT_STOCK` / `WMS_STALE_VERSION` / `WMS_DUPLICATE_SCAN` / `WMS_GATE_FAILED` | 409 |
| validation failures | 422 |

**Read:** `/wms/me` (capabilities, settings, count mode, stations) · `/wms/dashboard` · `/wms/skus` ·
`/wms/skus/:key` (profile + balances + last movements) · `/wms/locations` · `/wms/movements` · `/wms/counts` ·
`/wms/receiving` · `/wms/orders` · `/wms/purchase-orders` · `/wms/forecast` · `/wms/reports/:name` · `/wms/search`.

**Write:** `/wms/ledger/move` · `/wms/skus/:key/barcode` (+ `/replace`) · `/wms/labels/print` ·
`/wms/locations/racks` · `/wms/locations/area` · `/wms/receiving` (+ `/scan`, `/confirm`, `/excess`) ·
`/wms/qc/decide` · `/wms/transfers` · `/wms/counts` (+ `/scan`, `/remove-one`, `/submit`, `/approve`) ·
`/wms/adjustments` (+ `/approve`) · `/wms/orders/:no/reserve` · `/wms/packing/start|scan|complete|abort` ·
`/wms/exceptions` (+ `/resolve`) · `/wms/videos/start|part|complete` · `/wms/planning/*` · `/wms/config`.

**Station polling:** a short `GET /wms/stations/:id/poll` every `heartbeatSec` (15) returning session state,
`cancel_pending` and pending supervisor actions.

---

## 14. Navigation and screens

`NAV` from the reference: 7 groups, 24 links, each gated by a permission (`any` = visible to every role).

| Group | Screen | Gate | What it does |
|---|---|---|---|
| Overview | Dashboard | `reports.view` | KPI strip, attention panels, today's movement totals, drill-down links |
| Catalogue | Products and SKUs | `catalog.view` | products, colours matrix, SKU rows, add colours/sizes, SKU settings |
| Catalogue | Barcode labels | `labels.print` | three tabs: SKU labels, location labels, print log + reprint reason |
| Warehouse | Receiving | `inward.receive` | sessions by inward type, scan panel, line table, confirm, excess approval |
| Warehouse | Returns QC | `qc.decide` | QC hold and Damaged tabs, pass/fail, shelf damage |
| Warehouse | Locations | `any` | racks/shelves/areas, status, bulk rack creation |
| Warehouse | Transfers | `stock.transfer` | scan-from / scan-to / units / confirm |
| Warehouse | Stock counts | `count.run` | sessions, two-panel scan workflow, counted table with ghost rows, recount, approve, count mode |
| Warehouse | Adjustments | `adjustment.request` | request list with inline approve/reject |
| Orders and packing | Orders | `any` | order list, detail, label/courier events, manual order creation |
| Orders and packing | Exchanges | `any` | exchange requests, replacement orders |
| Orders and packing | Packing station | `pack.orders` | full-screen scan-and-record workflow |
| Orders and packing | Exceptions | `pack.supervise` | open and resolved exceptions, supervisor resolution |
| Orders and packing | Packing videos | `video.view` | searchable index, player with scan markers, legal hold |
| Planning | Forecast and reorder | `forecast.edit` | 14-column planner, flags, create PO from selection |
| Planning | Purchase orders | `po.edit` | list, detail with status history, new PO with lines |
| Planning | Manufacturers | `po.edit` | table with computed defect rate |
| Planning | Demand events | `forecast.edit` | events with multipliers and windows |
| Insight | Reports | `reports.view` | the 21 reports |
| Insight | Packer performance | `reports.view` | packer table plus wrong-scan drill-in |
| Insight | Audit log | `audit.view` | who did what to which entity |
| Admin | Users and roles | `users.manage` | operators, role assignment, status |
| Admin | Settings | `config.edit` | the fourteen values in §18, stations |
| Admin | Integrations | `config.edit` | Shopify / courier / R2 / exchange panel status |

**Visibility semantics.** `any` means every signed-in operator. `catalog.view` is not a real permission — it is shorthand
for *holds any of* `catalog.edit`, `reports.view`, `labels.print`, so a Receiver can still look up a SKU. Everything
else is a direct capability check. A group whose screens are all invisible is dropped from the sidebar entirely rather
than shown empty.

**Sidebar badges.** Three, all live counts, all suppressed when zero: `exceptions` → unresolved exceptions (visible to
anyone who can see the screen); `adjustments` → pending adjustments, **only** for someone holding `adjustment.approve`
(a counter must not see a queue he cannot clear); `orders` → orders in status `Short`.

### 14.1 Dashboard composition

Two KPI strips and three panels, every tile derived from `stock()` or a live query — no stored aggregates.

| Strip | Tiles |
|---|---|
| Position (12) | Unique SKUs · Physical units · Sellable · Available to sell · Reserved · In packing · QC hold · Damaged · Inventory value at cost · Stocked out · Low stock · Pending inward (on POs) |
| Flow (8) | Orders awaiting packing · Packing now · Packed today · Wrong scans today · Adjustments today · Adjustments awaiting approval · Open exceptions · Short orders |

Panels: **Low and out of stock** (available ≤ threshold, worst 15, click through to the SKU profile) · **Short orders**
(click through to the order) · **Ledger check** (`reconcile()` — *Clean, every balance matches the movement ledger
(n movements)*, or a mismatch count pointing at Reports → Ledger reconciliation).

Tiles carry severity: *Available to sell* negative, *Damaged* non-zero, *Stocked out* / *Wrong scans today* / *Short
orders* non-zero. In the monochrome theme that severity is expressed by shape and word (§16.2), never by hue.

---

## 15. Front-end module map

| Module | Functions |
|---|---|
| `shoppers-wms.js` | `boot()` session + capability detection · `buildSidebar(caps)` · `route(hash)` · `api(path,{method,body,idempotencyKey})` with 15 s timeout and one retry carrying the same key · `poll(fn,ms,{whenVisible})` · `modal({title,body,form,submit,danger})` with focus trap and Esc · `tbl(cols,rows,{empty,click,csv})` · `kpiGrid` · `toast` · `badge` · `globalSearch(q)` · `fullOverlay` |
| `shoppers-wms-ledger.js` | `MOVE_LABEL`, `BUCKET_LABEL`, `ORDER_STATUS`, `ADJ_REASONS`, `EXC_TYPES` mirrored from the server · `stockCells()` · `fmtQty/fmtMoney/fmtDate/fmtAgo` · `deriveSellable()` · `can(caps,perm)` · `reconcileBadge()` |
| `shoppers-wms-station.js` | `openStation` · `attachScanner` (§6.5) · `startVideo` · `pumpChunks` · `recordScan` · `tick` · `complete` (client mirror of the six gates, so the packer learns *which* gate failed) · `abort` · `watchCancel` |
| `shoppers-wms-warehouse.js` | receiving, qc, locations, transfers, counts, adjustments views |
| `shoppers-wms-planning.js` | forecast, POs, manufacturers, demand events (absorbs the current forecast workspace) |
| `shoppers-wms-insight.js` | dashboard, reports, performance, audit, users, settings, integrations |

Rules: no view fetches directly (everything goes through `api()`); no module writes outside its own container; each file
is loaded with a version pin and **the pin bump is part of the commit** — the hub's cache-busting pins are what silently
break asset edits here.

---

## 16. Theme map (reference colours → yours)

`shoppers-wms.css` loads *after* `shoppers-hub.css`, so equal-specificity rules win without a single `!important`.

### 16.1 Tokens

| Reference | Yours |
|---|---|
| `--bg` light grey | `--inbox-bg: #080808` (dark, the surface operators see) / `#F2F2F2` for the station and print |
| `--panel` white | `--inbox-panel: #0f0f0f`, raised `--inbox-raised: #141414` |
| `--line` | `--inbox-line`, hairline `--mono-hairline: rgba(255,255,255,.08)` |
| `--ink` / muted | `--inbox-text: #f4f4f4` / `--inbox-muted` / `--inbox-faint` |
| accent blue | `#000000` / `#FFFFFF` inversion — brand is black on white, never a hue |
| easing | `--ease-premium: cubic-bezier(.16,1,.3,1)` |
| sidebar width | `--sidebar-w: 264px` |

### 16.2 Class map

| Reference | New | Notes |
|---|---|---|
| app grid | `.ict-app` / `.ict-side` | sticky, `overflow:auto`, existing collapsed variant reused |
| `.panel` | `.ict-card` | already defined in the hub; match it exactly |
| `.kpis` | `.ict-kpis` / `.ict-kpi` | `auto-fill minmax(150px,1fr)`, 1 px gaps painted with the line token |
| `.tablewrap` | `.ict-tablewrap` | `overflow-x:auto`, sticky `th` variant for the 500-row ledgers |
| `.tag` | `.ict-tag` + `.is-ok .is-warn .is-bad .is-neutral` | severity by shape |
| `.dot` | `.ict-dot` | ok = filled circle, warn = 1.5 px ring, bad = filled square, neutral = outlined box |
| `.tabs` | `.ict-tabs` / `.ict-tab` | reused as-is |
| dialog | `.ict-dialog` | `min(680px,94vw)`, header/body/footer zones |
| `.btn` | `.ict-btn` / `.ict-btn.primary` | danger = outlined box with a doubled left rule, never red |
| `.station` | `.ict-station` | full-bleed flex column; recording indicator is a pulsing square |
| `.labelprev` | `.ict-labelprev` | always light — it previews a physical label |

### 16.3 Typography and behaviour

Outfit 600 for screen titles and section headings, Inter for body and tables, Archivo Narrow 600 tabular for KPI values,
`ui-monospace, Menlo` for barcodes, AWBs and ZPL. Numbers right-aligned and tabular everywhere — a column that shifts
width between rows cannot be read down. Nothing animates on a loop except the recording indicator and the
pending-upload spinner. The focus ring (2 px, 2 px offset) must never be removed: on a black-and-white palette it is the
only affordance that says "the scanner will land here". One `@media print` block hides chrome, expands tables and adds a
footer with document name, filter and generation timestamp.

### 16.4 Feedback primitives

| Primitive | Contract |
|---|---|
| `toast(msg, kind)` | appended to a container with `aria-live="polite"`; dismissed after 3.2 s, or 6 s for `kind = bad` — an operator mid-count must be able to read a failure |
| `modal({title, body, form, submit, danger})` | native `<dialog>`: focus trap, Esc to dismiss, submit disabled while the request is in flight |
| `fullOverlay` | the scan-result banner on the station — it covers the page and takes Enter, because acknowledgement must be deliberate |
| `esc(value)` | every interpolated string is escaped at render; SKU names, notes, reasons and order references are operator-typed |
| `fail(message)` | user-facing validation errors are one class; anything else is a bug and surfaces as the error card, never a silent no-op |
| empty states | each table carries its own explanatory empty state (*Forecasts appear once SKUs exist and sales history is imported*), not "no data" |

---

## 17. Roles and permissions

`ROLES` and `ROLE_PERMS` verbatim from the reference; 24 dotted capabilities.

| Role | Permissions |
|---|---|
| Admin | all 24 |
| Warehouse Manager | all except `users.manage`, `config.edit` |
| Inventory Manager | `catalog.edit, labels.print, labels.reprint, inward.receive, inward.approve_excess, qc.decide, stock.transfer, locations.edit, orders.create_manual, orders.label, adjustment.request, count.run, forecast.edit, po.edit, reports.view` |
| Packing Head | `labels.print, pack.orders, pack.supervise, adjustment.request, count.run, reports.view` |
| Receiver (Inventory Executive) | `labels.print, inward.receive, qc.decide, stock.transfer, count.run` |
| Packer | `pack.orders` |
| Viewer | `reports.view` |

The client hides what the role cannot do; **the route re-checks anyway** (`wmsCan()`), because hiding is rendering, not
security. A missing capability returns `WMS_FORBIDDEN` with the permission's own human description (*"Your role (Packer)
cannot do this: Run counts."*), so the operator knows what to ask for.

Note `barcode.replace`: it is granted to no role explicitly, so in practice only Admin and Warehouse Manager can retire
and re-mint a code — the one capability that must not spread to the floor, because a mis-replaced label silently breaks
the chain of custody for units already in the field. Replacement is therefore always followed by the label-queue entry
(§6.2) so reprinting is not forgotten.

Four-eyes pairs: request/approve adjustment, run/approve count, raise/resolve exception.

**No second login.** The reference opens with a setup screen that creates its first Admin because it runs standalone.
Here that step is a seed: the first `wms_users` row links the existing hub operator, and every further user is created by
linking a `hub_operators` id to a role. An operator with no `wms_users` row sees nothing and is refused everywhere —
absence of a mapping is not a default role.

---

## 18. Settings and defaults

| Key | Default | Used by |
|---|---|---|
| `defaultBuffer` | 2 | Shopify units withheld per SKU |
| `debounceMs` | 800 | duplicate-scan suppression |
| `idleMinutes` | 10 | session → Idle |
| `heartbeatSec` | 15 | station polling |
| `retentionHours` | 72 | video purge |
| `leadTimeDays` | 8 | forecast fallback |
| `reviewDays` | 7 | replenishment cycle |
| `z` | 1.65 | safety-stock service level |
| `sigmaWindow` | 60 | demand variance window |
| `excessCoverDays` | 60 | excess flag |
| `slowDays` | 30 | slow-moving flag |
| `deadDays` | 90 | dead-stock flag |
| `countMode` | false | pause pushes, defer reservations |
| `requireVideo` | true | the packing gate |

Numeric fields are validated client-side with the same bounds server-side; every change is an audit row with before and
after values.

---

## 19. Security and data protection

- All `/wms/*` routes sit behind the existing admin auth middleware; capability checks are per-route, never per-button.
- Writes require an `Idempotency-Key`; replays are safe, concurrent distinct keys on one SKU lose nothing.
- Supervisor resolution needs email **and** PIN of a second account holding `pack.supervise`; PINs are hashed, never
  logged, never returned by any endpoint.
- Videos: no public objects, no long-lived signed URLs, view and download audited, legal hold overrides purge.
- Audit log covers catalogue edits, every movement, approvals, role changes, settings changes, video views and
  exception resolutions — actor, entity, before/after, timestamp.
- PII: the WMS stores order numbers and AWBs, not customer addresses; the exchange panel link is read-only.
- **Note:** the repository's `.env` already contains live credentials. They must not be copied into any new file, and
  the R2 token belongs in the environment, not in `wms_settings`.

---

## 20. Verification per subsystem

| Subsystem | Must be proven |
|---|---|
| Ledger | every cell of the transition matrix accepted or refused; 2,000 random movements leave balances equal to Σ(movements); a forced imbalance is detected by `reconcile()` |
| Concurrency | two simultaneous `PACK_START` on one unit → exactly one succeeds |
| Idempotency | same key twice → one movement; different keys → two movements, no loss |
| Labels | 1,000 concurrent mints → 1,000 distinct valid check digits; a printed label reads back on the WL2 |
| Counts | a duplicate read is refused and recorded, not summed; a counted shelf with an uncounted SKU shows a ghost row; recount never overwrites the counter's number; go-live count equals opening stock and can only be approved by a second person |
| Receiving | reopening a session cannot double-count; excess needs approval; returns land in QCHold regardless of chosen location; a damaged-flagged read produces `INWARD_DAMAGED`, not `INWARD` |
| QC | max units equals the server-computed balance; fail requires notes; pass can only target a Storage location |
| Packing | each of the six gates fails with its own message; abort returns units to the exact shelves; cancel mid-pack stops the station |
| Short re-evaluation | stock arriving clears `Short` automatically in placement order; an order that still cannot be fully reserved stays `Short` and holds nothing |
| Video | a dropped network loses at most one 10 s part; a failed upload raises the exception; purge respects legal hold |
| Cache | after any WMS write, the hub aggregate reflects the new number |
| Front end | scanner capture passes all eight steps of the hardware acceptance in §6.6, and the capture module passes its own tests (fast-keydown detection, Enter termination, paste suppression, focus loss, offline queue) in the existing leafcheck harness |

---

## 21. Edge cases and traps

1. A scan landing in the address bar — the focus-recovery handler is the only defence.
2. Two dongles on adjacent desks sharing a receiver — a unit counted on the wrong shelf.
3. Thermal labels under sunlight or heat fade in months; the read test must include an aged label.
4. Replacing a barcode while units are still in the field — the queue must show how many units still carry the old code.
5. A count interrupted by a page refresh — session restored from `sessionStorage`, scans already posted are not reposted.
6. An order cancelled between pick and pack — `cancel_pending` stops the station before the next scan.
7. A SKU whose Shopify variant ID is missing — it cannot be pushed, so the WMS must show it as unmapped rather than silently skipping it.
8. Combos have no barcode and no balance; availability is `min(floor(component.available / component.qty))`.
9. An over-receipt against a PO that has been Closed — refused, not auto-reopened.
10. A return of an item whose SKU was discontinued — it still needs a destination bucket.
11. Rounding: safety stock is `ceil`, so a fractional sigma never silently lowers protection.
12. Timezones — everything stored UTC, everything displayed IST; date filters must be day-truncated on both sides.
13. The hub's version-pinned asset URLs — an unbumped pin ships the old file.
14. Deleting a movement to "fix" history — never; corrections are new movements.
15. A PO receipt that adds an SKU never ordered — it is booked against the PO with `ordered = 0`, so the value lands in
    stock and shows up in the discrepancy report instead of vanishing.
16. A count with the same SKU on two shelves — lines are keyed SKU × shelf, so the two are separate answers and a unit
    physically moved mid-count cannot be counted twice (the barcode is unique per session, not per shelf).
17. A station whose packing location was deactivated mid-session — the `PACK_COMPLETE` would have nowhere to come from;
    the location guard must therefore be checked at session start, not only at edit time.

---

## 22. Jobs, health and alerts

| Job | Cadence | Action |
|---|---|---|
| Balance reconcile | nightly | compare Σ(movements) to balances; alert on mismatch |
| `manual_inventory` sync | after every write + nightly | write derived sellable minus buffer |
| Video purge | hourly | delete expired parts unless `legal_hold` |
| Idle session sweep | every `idleMinutes` | mark `Idle`, raise the exception row |
| PO expected-date check | daily | flag overdue, feed the PO status report |
| Failed-upload retry | every 5 min | re-drive interrupted multipart uploads |
| Label queue check | daily | report units still carrying retired codes |
| Health ping | — | `/wms/health` returns DB, R2, cache and last-reconcile status |

```json
{ "ok": true, "db": "up", "r2": "up", "cache": "warm", "lastReconcile": "…", "imbalances": 0, "failedUploads": 0 }
```

Alerts worth having: reconcile imbalance · video upload failures above a threshold · a station with no heartbeat during
packing hours · label print queue non-empty after a barcode replacement · R2 bucket above 80 % of the free tier.

---

## 23. Go-live sequence and rollback

**Cutover, in order:**

1. Deploy the schema; nothing is wired to a screen yet, so the hub behaves identically.
2. Deploy the ledger service behind a flag; `move()` is not yet called by any existing path.
3. Build locations on the floor, print and stick `LOC-` labels.
4. Print `OFC` labels for every SKU × colour × size.
5. Enable count mode: Shopify pushes pause, reservations defer.
6. Scan every unit; approve each shelf count with a second person.
7. Turn on the `manual_inventory` sync job — the hub's numbers now come from the ledger.
8. Switch the navigation from the 8 tabs to the sidebar (both mounted during the overlap release).
9. Bind stations, connect R2, verify one end-to-end pack with video.
10. Exit count mode, replay deferred orders, and confirm every pending order is either reserved or honestly `Short`.

**Rollback triggers:** a reconcile imbalance the rebuild job cannot clear · sellable derived lower than the shelves can
physically show · any packing station unable to complete an order for reasons other than a real stock shortage · R2
upload failures above a threshold. **Rollback is a flag flip:** the tabs stay mounted, `countMode` off, pushes resume,
`manual_inventory` keeps being written by the existing path. No migration is ever reversed by dropping tables — the
ledger is additive, so switching off loses nothing.

**Feature flags:** `wms_ledger_writes`, `wms_nav`, `wms_require_video`, `wms_count_mode`, `wms_r2_upload`,
`wms_manual_inventory_sync`.

---

## 24. What this plan deliberately does not do

- No multi-unit UOM, no batch/serial/expiry tracking, no lot recall.
- No second quantity column in `manual_inventory` and no change to how Shopify or Zoho read stock.
- No new authentication system: WMS roles attach to existing `hub_operators`.
- No mobile app; the station is a browser on a desktop with a webcam.
- No warehouse-management reporting warehouse, no BI tool, no nightly CSV dumps to S3.
- No carrier or Shopify API changes — the outward integration stays where it is.
- No QR, Data Matrix or 2D anywhere, because the scanner you own cannot read them.
- No editing or deleting of movements, videos or audit rows.

---

## 25. Open decisions — needed before code starts

| # | Question | Why it blocks |
|---|---|---|
| 1 | **Real names per role.** The reference ships 7 roles; who is Warehouse Manager, who is Packing Head, who can approve counts and adjustments? | Seeds `wms_users`; four-eyes approvals cannot be enforced without at least two named people per sensitive pair |
| 2 | **Physical layout.** How many racks, how many shelves per rack, how many working areas? | `wms_locations` seed + the volume of `LOC-` labels to print |
| 3 | **Packing capacity.** How many packing tables, and therefore how many webcams and dongles? Do you already own them? | Station count, R2 volume arithmetic, §6.6 acceptance runs |
| 4 | **Cloudflare account.** Whose account owns the R2 bucket, and who owns the billing and the API token? | `src/storage/r2.js` cannot be configured, and video is the last phase |
| 5 | **Orders and Exchanges.** Do they genuinely move into the WMS (single source of truth, hub reads WMS) or does the WMS mirror them? | The only decision that changes existing write paths |
| 6 | **Label printer.** Owned, or on the shopping list? Must be 203 dpi direct thermal for the ZPL as written. | Phase 2 sign-off depends on a physical read test |
| 7 | **`requireVideo` at launch.** On from day one, or off until the stations are proven? | Decides whether packing can start before the cameras are installed |

Answer 1–5 and the ledger foundation can start: migrations, `constants.js`, `ledger.js`, tests.
