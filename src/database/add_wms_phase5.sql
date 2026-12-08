-- ============================================================
-- OFFCOMFRT WMS — Phase 5: warehouse writes
-- ============================================================
-- Target   : ShopperHub pooler database (same database as manual_inventory,
--            so real foreign keys to manual_inventory(sku_key) are possible).
-- Safety   : ADDITIVE ONLY. Creates new tables and adds nullable/defaulted
--            columns. Never UPDATEs or DELETEs existing rows. Never writes
--            manual_inventory.quantity. Stock changes still flow exclusively
--            through the governed ledger (ledger-db.moveOnClient) — NOTHING in
--            this file mutates wms_stock_balances or wms_movements.
--
--            Every warehouse table keys on sku_key (the Phase 1 amendment), so
--            history survives surrogate churn, exactly like the ledger.
--
-- Rollback : dropping these tables is safe only while the WMS write flags are
--            off (both wms_ledger_enabled and wms_mirror_enabled default false).
--            Destructive removal is listed at the bottom of this file.
--
-- Convention: src/database/wmsSchema.js loads add_wms_ledger.sql THEN this file,
--            splits each on the "-- @@WMS_STEP@@" markers, strips BEGIN/COMMIT
--            and runs every step idempotently. Editing here edits both paths.
-- ============================================================

BEGIN;

-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 1. Manufacturers (§11.4). A supplier of finished goods. The defect rate is
--    NEVER stored — it is computed from INWARD_DAMAGED plus QC_FAIL over
--    quantity received, so it can never drift from the ledger.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS wms_manufacturers (
    id              SERIAL PRIMARY KEY,
    name            VARCHAR(160) UNIQUE NOT NULL,
    lead_time_days  INTEGER CHECK (lead_time_days IS NULL OR lead_time_days >= 0),
    moq             INTEGER CHECK (moq IS NULL OR moq >= 0),
    status          VARCHAR(12) NOT NULL DEFAULT 'Active'
                    CHECK (status IN ('Active','Inactive')),
    notes           VARCHAR(255),
    created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 2. Per-SKU planning overrides (§11.1). Only the values the forecast engine
--    cannot derive: a hand-set lead time, safety stock, reorder point, the
--    Shopify buffer, cost and the default manufacturer. Absent rows fall back
--    to settings defaults, so this table may legitimately be empty. It is
--    OVERRIDES keyed on sku_key, NOT a second catalogue (every row's sku_key is
--    a foreign key into manual_inventory), which is why it is deliberately not
--    named wms_skus — that name would read as a competing product table.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS wms_sku_planning (
    sku_key         VARCHAR(255) PRIMARY KEY REFERENCES manual_inventory(sku_key),
    manufacturer_id INTEGER REFERENCES wms_manufacturers(id),
    lead_time_days  INTEGER CHECK (lead_time_days IS NULL OR lead_time_days >= 0),
    safety_stock    INTEGER CHECK (safety_stock IS NULL OR safety_stock >= 0),
    reorder_point   INTEGER CHECK (reorder_point IS NULL OR reorder_point >= 0),
    shopify_buffer  INTEGER CHECK (shopify_buffer IS NULL OR shopify_buffer >= 0),
    cost            NUMERIC(12,2) CHECK (cost IS NULL OR cost >= 0),
    updated_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 3. Purchase orders (§11.3). The eight states are the reference's PO_STATES.
--    A PO carries an expected date so the PO-status report can show delay, and
--    arrived_at is stamped when receiving closes it out.
-- ------------------------------------------------------------
CREATE SEQUENCE IF NOT EXISTS wms_po_no_seq;

CREATE TABLE IF NOT EXISTS wms_purchase_orders (
    id              SERIAL PRIMARY KEY,
    no              VARCHAR(24) UNIQUE NOT NULL,
    manufacturer_id INTEGER REFERENCES wms_manufacturers(id),
    state           VARCHAR(20) NOT NULL DEFAULT 'Draft'
                    CHECK (state IN ('Draft','Placed','Confirmed','InProduction',
                        'Dispatched','PartiallyReceived','Closed','Cancelled')),
    expected_date   DATE,
    currency        VARCHAR(4) NOT NULL DEFAULT 'INR',
    notes           VARCHAR(255),
    created_by      VARCHAR(120) NOT NULL,
    created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    placed_at       TIMESTAMP,
    arrived_at      TIMESTAMP,
    closed_at       TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_wms_po_state ON wms_purchase_orders(state);

-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 4. Purchase order lines (§11.3). ordered/received are the same figures the
--    forecast reads as on-order and the receiving session updates on confirm —
--    one source, so buying and counting cannot disagree.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS wms_purchase_order_lines (
    id          SERIAL PRIMARY KEY,
    po_id       INTEGER NOT NULL REFERENCES wms_purchase_orders(id),
    sku_key     VARCHAR(255) NOT NULL REFERENCES manual_inventory(sku_key),
    ordered     INTEGER NOT NULL CHECK (ordered >= 0),
    received    INTEGER NOT NULL DEFAULT 0 CHECK (received >= 0),
    damaged     INTEGER NOT NULL DEFAULT 0 CHECK (damaged >= 0),
    unit_cost   NUMERIC(12,2) CHECK (unit_cost IS NULL OR unit_cost >= 0),
    UNIQUE (po_id, sku_key)
);
CREATE INDEX IF NOT EXISTS idx_wms_pol_po ON wms_purchase_order_lines(po_id);
CREATE INDEX IF NOT EXISTS idx_wms_pol_sku ON wms_purchase_order_lines(sku_key);

-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 5. Purchase order status history (§11.3). Append-only trail per PO.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS wms_purchase_order_status (
    id      SERIAL PRIMARY KEY,
    po_id   INTEGER NOT NULL REFERENCES wms_purchase_orders(id),
    state   VARCHAR(20) NOT NULL,
    at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    by      VARCHAR(120)
);
CREATE INDEX IF NOT EXISTS idx_wms_pos_po ON wms_purchase_order_status(po_id);

-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 6. Demand events (§11.4). A campaign or festival is a MULTIPLIER over the
--    lead+review window, never an addition. affected_sku_keys empty/NULL means
--    the event lifts every SKU.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS wms_demand_events (
    id                  SERIAL PRIMARY KEY,
    name                VARCHAR(160) NOT NULL,
    multiplier          NUMERIC(5,2) NOT NULL CHECK (multiplier > 0),
    starts_on           DATE NOT NULL,
    ends_on             DATE NOT NULL,
    affected_sku_keys   TEXT,
    state               VARCHAR(12) NOT NULL DEFAULT 'Scheduled'
                        CHECK (state IN ('Scheduled','Active','Done','Cancelled')),
    created_by          VARCHAR(120) NOT NULL,
    created_at          TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT wms_event_window CHECK (ends_on >= starts_on)
);
CREATE INDEX IF NOT EXISTS idx_wms_event_window ON wms_demand_events(starts_on, ends_on);

-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 7. Sales history (§11.2). The demand series the forecast reads. A CSV of
--    sku,date,qty is upserted here so d and sigma seed retroactively.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS wms_sales_history (
    id        BIGSERIAL PRIMARY KEY,
    sku_key   VARCHAR(255) NOT NULL REFERENCES manual_inventory(sku_key),
    day       DATE NOT NULL,
    qty       INTEGER NOT NULL CHECK (qty >= 0),
    source    VARCHAR(24),
    UNIQUE (sku_key, day)
);
CREATE INDEX IF NOT EXISTS idx_wms_sales_sku_day ON wms_sales_history(sku_key, day DESC);

-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 8. Receiving sessions (§8.1). One session per inward event. Returns are
--    forced into QCHold server-side; a PO receipt names the PO so reopened
--    sessions cannot double-book what an earlier one already received.
-- ------------------------------------------------------------
CREATE SEQUENCE IF NOT EXISTS wms_rcv_no_seq;

CREATE TABLE IF NOT EXISTS wms_receiving_sessions (
    id                  SERIAL PRIMARY KEY,
    no                  VARCHAR(24) UNIQUE NOT NULL,
    type                VARCHAR(20) NOT NULL CHECK (type IN
                          ('Purchase','Manufacturer','CustomerReturn','RTO',
                           'ExchangeReturn','Other')),
    po_id               INTEGER REFERENCES wms_purchase_orders(id),
    location_id         INTEGER REFERENCES wms_locations(id),
    state               VARCHAR(12) NOT NULL DEFAULT 'Open'
                        CHECK (state IN ('Open','Paused','Confirmed','Cancelled')),
    notes               VARCHAR(255),
    operator            VARCHAR(120) NOT NULL,
    excess_approved_by  VARCHAR(120),
    created_at          TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    confirmed_at        TIMESTAMP,
    confirmed_by        VARCHAR(120)
);
CREATE INDEX IF NOT EXISTS idx_wms_rcv_state ON wms_receiving_sessions(state);
CREATE INDEX IF NOT EXISTS idx_wms_rcv_po ON wms_receiving_sessions(po_id);

-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 9. Receiving lines (§8.1). received + damaged are booked against expected;
--    an off-PO SKU is appended with ordered = 0 and status 'Not on PO'.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS wms_receiving_lines (
    id          SERIAL PRIMARY KEY,
    session_id  INTEGER NOT NULL REFERENCES wms_receiving_sessions(id),
    sku_key     VARCHAR(255) NOT NULL REFERENCES manual_inventory(sku_key),
    ordered     INTEGER NOT NULL DEFAULT 0 CHECK (ordered >= 0),
    expected    INTEGER NOT NULL DEFAULT 0 CHECK (expected >= 0),
    received    INTEGER NOT NULL DEFAULT 0 CHECK (received >= 0),
    damaged     INTEGER NOT NULL DEFAULT 0 CHECK (damaged >= 0),
    status      VARCHAR(16) NOT NULL DEFAULT 'Ok'
                CHECK (status IN ('Ok','Not on PO','Excess')),
    UNIQUE (session_id, sku_key)
);
CREATE INDEX IF NOT EXISTS idx_wms_rcvl_session ON wms_receiving_lines(session_id);

-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 10. Receiving scans (§8.1). Every read is kept. UNIQUE (session_id,
--     idempotency_key) stores a network retry of one read exactly once, so an
--     offline replay cannot double-book a unit — the same discipline as
--     wms_count_scans.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS wms_receiving_scans (
    id              BIGSERIAL PRIMARY KEY,
    session_id      INTEGER NOT NULL REFERENCES wms_receiving_sessions(id),
    barcode_value   VARCHAR(13),
    sku_key         VARCHAR(255) REFERENCES manual_inventory(sku_key),
    result          VARCHAR(20) NOT NULL CHECK (result IN
                      ('Ok','Not on PO','Excess','Retired barcode','Unknown barcode','Removed')),
    damaged         BOOLEAN NOT NULL DEFAULT FALSE,
    actor           VARCHAR(120) NOT NULL,
    idempotency_key VARCHAR(160),
    at              TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_wms_rcvs_session ON wms_receiving_scans(session_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_wms_rcvs_idem
    ON wms_receiving_scans(session_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 11. Adjustments (§8.4) — the table shipped in Phase 1 but was never wired.
--     Add the decision timestamp and a back-reference to the ADJUSTMENT
--     movement the approval writes, so a correction is traceable both ways.
--     Nothing here touches balances; approval goes through the ledger.
-- ------------------------------------------------------------
ALTER TABLE wms_adjustments ADD COLUMN IF NOT EXISTS decided_at   TIMESTAMP;
ALTER TABLE wms_adjustments ADD COLUMN IF NOT EXISTS evidence     VARCHAR(255);
ALTER TABLE wms_adjustments ADD COLUMN IF NOT EXISTS movement_no  BIGINT;
CREATE INDEX IF NOT EXISTS idx_wms_adj_requested ON wms_adjustments(requested_by);

COMMIT;

-- ============================================================
-- ROLLBACK (destructive — only while the WMS write flags are off):
--     DROP TABLE IF EXISTS wms_receiving_scans;
--     DROP TABLE IF EXISTS wms_receiving_lines;
--     DROP TABLE IF EXISTS wms_receiving_sessions;
--     DROP TABLE IF EXISTS wms_sales_history;
--     DROP TABLE IF EXISTS wms_demand_events;
--     DROP TABLE IF EXISTS wms_purchase_order_status;
--     DROP TABLE IF EXISTS wms_purchase_order_lines;
--     DROP TABLE IF EXISTS wms_purchase_orders;
--     DROP TABLE IF EXISTS wms_sku_planning;
--     DROP TABLE IF EXISTS wms_manufacturers;
-- (wms_adjustments stays — it is part of the Phase 1 foundation.)
-- ============================================================
