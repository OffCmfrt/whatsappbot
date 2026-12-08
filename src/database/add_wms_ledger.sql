-- ============================================================
-- OFFCOMFRT WMS — Phase 1: ledger foundation
-- ============================================================
-- Target   : ShopperHub pooler database (same database as manual_inventory,
--            so real foreign keys to manual_inventory(sku_key) are possible)
-- Safety   : ADDITIVE ONLY. Creates new tables, adds nullable/defaulted
--            columns. Never UPDATEs or DELETEs existing rows. Never writes
--            manual_inventory.quantity. The WMS stays inert until a route
--            mount plus two feature flags (both default off) enable it.
--
-- Rollback : setting both flags to 'false' is the supported rollback.
--            Destructive removal is listed at the bottom of this file.
--
-- Convention: this file is the SINGLE source of truth for the WMS schema.
--            src/database/wmsSchema.js loads it at boot, splits it on the
--            "-- @@WMS_STEP@@" markers below, strips BEGIN/COMMIT and runs each
--            step idempotently. Editing here edits both paths — no drift.
--            Buckets are stored using the EXACT strings the shipped WMS
--            services use (src/services/wms/constants.js → STOCK_BUCKETS):
--            'Sellable' | 'Packing' | 'QCHold' | 'Damaged'.
--            Do not lowercase them: the CHECK constraint and the tested
--            business logic must agree.
-- ============================================================

BEGIN;

-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 1. Locations — every bin stock can sit in.
--    `code` is the human/scanner identity (R01-S03, INWARD, PACK-1).
--    The pure picking module speaks in codes; persistence uses ids.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS wms_locations (
    id          SERIAL PRIMARY KEY,
    code        VARCHAR(24)  UNIQUE NOT NULL,
    name        VARCHAR(120),
    kind        VARCHAR(16)  NOT NULL DEFAULT 'Storage'
                CHECK (kind IN ('Storage','Inward','Packing','QC','Damaged','Quarantine')),
    rack        VARCHAR(8),
    shelf       VARCHAR(8),
    barcode     VARCHAR(32)  UNIQUE,
    status      VARCHAR(12)  NOT NULL DEFAULT 'Active'
                CHECK (status IN ('Active','Inactive')),
    created_at  TIMESTAMP    DEFAULT CURRENT_TIMESTAMP
);

-- Working areas that movement types need a home for. ON CONFLICT DO NOTHING
-- keeps this re-runnable and never overwrites an operator's edits.
INSERT INTO wms_locations (code, name, kind, barcode) VALUES
    ('INWARD',     'Inward table',      'Inward',     'LOC-INWARD'),
    ('PACK-1',     'Packing station 1', 'Packing',    'LOC-PACK-1'),
    ('QC',         'QC inspection area','QC',         'LOC-QC'),
    ('DAMAGED',    'Damaged cage',      'Damaged',    'LOC-DAMAGED'),
    ('QUARANTINE', 'Quarantine',        'Quarantine', 'LOC-QUARANTINE')
ON CONFLICT (code) DO NOTHING;

-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 2. Stock balances — all four buckets per SKU per location.
--    sku_key stays the canonical join key. The integer surrogate that the
--    service layer expects is manual_inventory.id, resolved at the adapter
--    boundary (src/services/wms/identity.js). No second catalogue is created.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS wms_stock_balances (
    id           SERIAL PRIMARY KEY,
    sku_key      VARCHAR(255) NOT NULL REFERENCES manual_inventory(sku_key),
    location_id  INTEGER      NOT NULL REFERENCES wms_locations(id),
    bucket       VARCHAR(12)  NOT NULL
                 CHECK (bucket IN ('Sellable','Packing','QCHold','Damaged')),
    qty          INTEGER      NOT NULL DEFAULT 0 CHECK (qty >= 0),
    updated_at   TIMESTAMP    DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (sku_key, location_id, bucket)
);

CREATE INDEX IF NOT EXISTS idx_wms_bal_sku     ON wms_stock_balances(sku_key);
CREATE INDEX IF NOT EXISTS idx_wms_bal_bucket  ON wms_stock_balances(bucket, qty);
CREATE INDEX IF NOT EXISTS idx_wms_bal_location ON wms_stock_balances(location_id);

-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 3. Movement ledger — append-only (invariant 2).
--    A row is never UPDATEd or DELETEd; a correction is a new ADJUSTMENT.
-- ------------------------------------------------------------
CREATE SEQUENCE IF NOT EXISTS wms_movement_no_seq;

CREATE TABLE IF NOT EXISTS wms_movements (
    id               BIGSERIAL PRIMARY KEY,
    no               BIGINT NOT NULL UNIQUE DEFAULT nextval('wms_movement_no_seq'),
    at               TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    type             VARCHAR(24) NOT NULL CHECK (type IN (
                        'INITIAL_STOCK','INWARD','INWARD_DAMAGED','PACK_START','PACK_COMPLETE',
                        'PACK_ABORT','RETURN_IN','QC_PASS','QC_FAIL','DAMAGE_FOUND','WRITE_OFF',
                        'RETURN_TO_MANUFACTURER','TRANSFER','ADJUSTMENT')),
    sku_key          VARCHAR(255) NOT NULL REFERENCES manual_inventory(sku_key),
    sku_id           INTEGER,          -- informational: manual_inventory.id at write time
    qty              INTEGER NOT NULL CHECK (qty > 0),
    from_location    INTEGER REFERENCES wms_locations(id),
    from_bucket      VARCHAR(12) CHECK (from_bucket IS NULL OR from_bucket IN
                        ('Sellable','Packing','QCHold','Damaged')),
    to_location      INTEGER REFERENCES wms_locations(id),
    to_bucket        VARCHAR(12) CHECK (to_bucket IS NULL OR to_bucket IN
                        ('Sellable','Packing','QCHold','Damaged')),
    -- Mirrors ledger.js validateMovement(): a bucket only exists with a location.
    CONSTRAINT wms_mov_from_consistent CHECK ((from_bucket IS NULL) = (from_location IS NULL)),
    CONSTRAINT wms_mov_to_consistent   CHECK ((to_bucket IS NULL) = (to_location IS NULL)),
    ref_type         VARCHAR(24),
    ref              VARCHAR(160),
    reason           TEXT,
    actor            VARCHAR(120),
    actor_role       VARCHAR(32),
    session_id       INTEGER,
    idempotency_key  VARCHAR(120),
    created_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_wms_mov_sku_time  ON wms_movements(sku_key, at DESC);
CREATE INDEX IF NOT EXISTS idx_wms_mov_type_time ON wms_movements(type, at DESC);
CREATE INDEX IF NOT EXISTS idx_wms_mov_ref       ON wms_movements(ref);
CREATE INDEX IF NOT EXISTS idx_wms_mov_location  ON wms_movements(to_location, at DESC);

-- Event-level idempotency. Only explicitly keyed writes dedupe, so two
-- legitimate PACK_START movements for the same order + SKU from different
-- shelves stay distinct rows.
CREATE UNIQUE INDEX IF NOT EXISTS uq_wms_mov_idempotency
    ON wms_movements (idempotency_key)
    WHERE idempotency_key IS NOT NULL;

CREATE OR REPLACE FUNCTION wms_block_movement_mutation() RETURNS trigger AS $trg$
BEGIN
    RAISE EXCEPTION 'wms_movements is append-only (WMS invariant 2). Raise an ADJUSTMENT movement instead.';
END;
$trg$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_wms_movements_append_only ON wms_movements;
CREATE TRIGGER trg_wms_movements_append_only
    BEFORE UPDATE OR DELETE ON wms_movements
    FOR EACH ROW EXECUTE FUNCTION wms_block_movement_mutation();

-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 4. Order-reference identity registry.
--    NOT an order catalogue: it only mints the integer order key that the
--    tested reservations module expects, because production order references
--    are strings (Shopify ids, INF-0001, panel request ids).
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS wms_order_refs (
    id          BIGSERIAL PRIMARY KEY,
    ref         VARCHAR(160) UNIQUE NOT NULL,
    source      VARCHAR(24),
    created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 5. Reservations — separate from the four buckets (mandatory).
--    Order create → Active.  PACK_START → Closed('Packing started').
--    Cancel / abort before packing → Closed with the matching reason.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS wms_reservations (
    id            BIGSERIAL PRIMARY KEY,
    sku_key       VARCHAR(255) NOT NULL REFERENCES manual_inventory(sku_key),
    sku_id        INTEGER,
    order_id      BIGINT NOT NULL REFERENCES wms_order_refs(id),
    qty           INTEGER NOT NULL CHECK (qty > 0),
    state         VARCHAR(12) NOT NULL DEFAULT 'Active'
                  CHECK (state IN ('Active','Closed')),
    closed_at     TIMESTAMP,
    close_reason  VARCHAR(48),
    created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- One open reservation per order line → reservation creation is idempotent.
CREATE UNIQUE INDEX IF NOT EXISTS uq_wms_res_open_line
    ON wms_reservations (order_id, sku_key)
    WHERE state = 'Active';

CREATE INDEX IF NOT EXISTS idx_wms_res_sku   ON wms_reservations(sku_key, state);
CREATE INDEX IF NOT EXISTS idx_wms_res_order ON wms_reservations(order_id);

-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 6. Shadow comparison — the read-only proof that the ledger agrees with the
--    live numbers BEFORE any cutover. Writes only WMS-owned tables and never
--    touches manual_inventory.quantity.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS wms_stock_snapshot (
    sku_key          VARCHAR(255) PRIMARY KEY REFERENCES manual_inventory(sku_key),
    sellable         INTEGER NOT NULL DEFAULT 0,
    packing          INTEGER NOT NULL DEFAULT 0,
    qc_hold          INTEGER NOT NULL DEFAULT 0,
    damaged          INTEGER NOT NULL DEFAULT 0,
    reserved         INTEGER NOT NULL DEFAULT 0,
    buffer           INTEGER NOT NULL DEFAULT 0,
    physical         INTEGER NOT NULL DEFAULT 0,
    available        INTEGER NOT NULL DEFAULT 0,
    shopify_computed INTEGER NOT NULL DEFAULT 0,
    legacy_quantity  INTEGER,
    diff_vs_legacy   INTEGER,
    computed_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 7. Settings and production flags. Both flags ship OFF.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS wms_settings (
    key         VARCHAR(48) PRIMARY KEY,
    value       TEXT NOT NULL,
    kind        VARCHAR(12) NOT NULL DEFAULT 'number'
                CHECK (kind IN ('number','boolean','string','json')),
    label       VARCHAR(160),
    hint        TEXT,
    updated_at  TIMESTAMP,
    updated_by  VARCHAR(120)
);

INSERT INTO wms_settings (key, value, kind, label, hint) VALUES
    ('wms_ledger_enabled', 'false', 'boolean', 'WMS ledger writes',
     'Off = no movement route accepts a write and the ledger is not authoritative.'),
    ('wms_mirror_enabled', 'false', 'boolean', 'Mirror quantity into manual_inventory',
     'Off = manual_inventory.quantity is never written by WMS. Only a separately approved cutover turns this on.'),
    ('default_buffer',     '2',     'number',  'Shopify buffer (units per SKU)',
     'Units held back so the storefront cannot oversell while packing.'),
    ('scan_debounce_ms',   '800',   'number',  'Scan debounce window',
     'Two reads of the same code inside this window count once.'),
    ('idle_minutes',       '10',    'number',  'Packing idle alert',
     'A session flips to Idle after this long without a heartbeat.'),
    ('heartbeat_seconds',  '15',    'number',  'Packing heartbeat interval',
     'How often a station posts last_beat.'),
    ('retention_hours',    '72',    'number',  'Video retention hours',
     'Phase 6. Kept here so the settings screen has somewhere to put it.'),
    ('lead_time_days',     '8',     'number',  'Default lead time',
     'Overridden per manufacturer and per SKU.'),
    ('review_days',        '7',     'number',  'Review period (R)',
     'Order-up-to horizon used by the forecast.'),
    ('safety_z',           '1.65',  'number',  'Service level z',
     'About a 95 percent service level.'),
    ('sigma_window_days',  '60',    'number',  'Demand variance window',
     'Must be at least 7 days.')
ON CONFLICT (key) DO NOTHING;

-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 8. Audit — append-only, bound to the ledger it changed.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS wms_audit (
    id          BIGSERIAL PRIMARY KEY,
    at          TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    actor       VARCHAR(120) NOT NULL,
    role        VARCHAR(32),
    action      VARCHAR(64) NOT NULL,
    entity      VARCHAR(32),
    entity_key  VARCHAR(160),
    detail      TEXT,
    ip          VARCHAR(45)
);

CREATE INDEX IF NOT EXISTS idx_wms_audit_time   ON wms_audit(at DESC);
CREATE INDEX IF NOT EXISTS idx_wms_audit_actor  ON wms_audit(actor, at DESC);
CREATE INDEX IF NOT EXISTS idx_wms_audit_entity ON wms_audit(entity, entity_key);

CREATE OR REPLACE FUNCTION wms_block_audit_mutation() RETURNS trigger AS $trg$
BEGIN
    RAISE EXCEPTION 'wms_audit is append-only (WMS invariant 2).';
END;
$trg$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_wms_audit_append_only ON wms_audit;
CREATE TRIGGER trg_wms_audit_append_only
    BEFORE UPDATE OR DELETE ON wms_audit
    FOR EACH ROW EXECUTE FUNCTION wms_block_audit_mutation();

-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 9. Role extension onto the existing operator table.
--    Additive and defaulted, so every existing login keeps working:
--    hub_operators.permissions (the legacy snake_case scopes) is untouched.
-- ------------------------------------------------------------
ALTER TABLE hub_operators ADD COLUMN IF NOT EXISTS wms_role VARCHAR(32) NOT NULL DEFAULT 'viewer';
ALTER TABLE hub_operators ADD COLUMN IF NOT EXISTS approval_pin_hash TEXT;
ALTER TABLE hub_operators ADD COLUMN IF NOT EXISTS wms_status VARCHAR(12) NOT NULL DEFAULT 'Active';

-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 10. Barcodes — Phase 2 (plan §6). OFFCOMFRT mints its own because none
--     exist yet. `value` is OFC + 9 sequence digits + 1 Luhn check digit = 13
--     chars (§6.1/§6.6); the digits come from wms_barcode_seq, NEVER max + 1
--     (§4.5), and the check digit is computed in src/services/wms/barcodes.js
--     before insert, so the DB constraint is a backstop, not the algorithm.
--     Immutable and independent of the SKU (§6.2): renaming a product never
--     invalidates a printed label. sku_key stays the canonical join (§2 of the
--     Phase 1 baseline); sku_id is informational only, matching the ledger.
-- ------------------------------------------------------------
CREATE SEQUENCE IF NOT EXISTS wms_barcode_seq;

CREATE TABLE IF NOT EXISTS wms_barcodes (
    id           SERIAL PRIMARY KEY,
    value        VARCHAR(13)  UNIQUE NOT NULL CHECK (value ~ '^OFC[0-9]{10}$'),
    sku_key      VARCHAR(255) NOT NULL REFERENCES manual_inventory(sku_key),
    sku_id       INTEGER,
    status       VARCHAR(12)  NOT NULL DEFAULT 'Active'
                 CHECK (status IN ('Active','Retired')),
    replaced_by  INTEGER      REFERENCES wms_barcodes(id),
    reason       VARCHAR(255),
    created_at   TIMESTAMP    DEFAULT CURRENT_TIMESTAMP,
    retired_at   TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_wms_barcode_sku    ON wms_barcodes(sku_key);
CREATE INDEX IF NOT EXISTS idx_wms_barcode_status ON wms_barcodes(status);

-- A SKU carries exactly one live label at a time; every earlier code survives as
-- a Retired row (§6.2 "nothing is deleted"). The partial unique index is what
-- makes a concurrent double-mint impossible rather than merely unlikely.
CREATE UNIQUE INDEX IF NOT EXISTS uq_wms_barcode_active_sku
    ON wms_barcodes(sku_key) WHERE status = 'Active';

-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 11. Label print log — who printed what, how many, and why (§4.1). A reprint
--     appends a new row with a reason; it never rewrites history.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS wms_label_prints (
    id            BIGSERIAL PRIMARY KEY,
    at            TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
    actor         VARCHAR(120) NOT NULL,
    kind          VARCHAR(16)  NOT NULL CHECK (kind IN ('sku','location')),
    sku_key       VARCHAR(255),
    barcode_value VARCHAR(32),
    copies        INTEGER      NOT NULL DEFAULT 1 CHECK (copies > 0),
    reason        VARCHAR(255)
);

CREATE INDEX IF NOT EXISTS idx_wms_label_prints_time ON wms_label_prints(at DESC);
CREATE INDEX IF NOT EXISTS idx_wms_label_prints_sku  ON wms_label_prints(sku_key);


-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 12. Count sessions — Phase 3 (plan §7). A physical count is how inventory
--     "becomes true". The state machine is exactly Open → Submitted →
--     Approved | Rejected (§7.1); current_location_id is the shelf being
--     counted (curLoc) and nothing may scan before it is set (§7.2). blind
--     defaults on so the counter never sees the number being verified (§7.3).
--     sku_key stays the canonical join (Phase 1 amendment).
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS wms_count_sessions (
    id                    SERIAL PRIMARY KEY,
    no                    VARCHAR(24)  UNIQUE,
    kind                  VARCHAR(12)  NOT NULL CHECK (kind IN ('Cycle','GoLive')),
    state                 VARCHAR(12)  NOT NULL DEFAULT 'Open'
                          CHECK (state IN ('Open','Submitted','Approved','Rejected')),
    blind                 BOOLEAN      NOT NULL DEFAULT TRUE,
    scope                 VARCHAR(255),
    created_by            VARCHAR(120) NOT NULL,
    current_location_id   INTEGER      REFERENCES wms_locations(id),
    submitted_at          TIMESTAMP,
    submitted_by          VARCHAR(120),
    decided_at            TIMESTAMP,
    decided_by            VARCHAR(120),
    rejection_reason      VARCHAR(255),
    created_at            TIMESTAMP    DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_wms_count_sessions_state ON wms_count_sessions(state);

-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 13. Count lines — one row per SKU × shelf. counted is the counter's work and
--     is never rewritten; recount sits beside it, so a correction names who
--     entered it instead of becoming a cover-up (§7.3). final = recount ??
--     counted. expected is the Sellable snapshot taken at submit and is only
--     revealed once the count leaves Open (blind mode).
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS wms_count_lines (
    id            SERIAL PRIMARY KEY,
    session_id    INTEGER      NOT NULL REFERENCES wms_count_sessions(id),
    sku_key       VARCHAR(255) NOT NULL REFERENCES manual_inventory(sku_key),
    location_id   INTEGER      NOT NULL REFERENCES wms_locations(id),
    expected      INTEGER,
    counted       INTEGER      NOT NULL DEFAULT 0 CHECK (counted >= 0),
    recount       INTEGER      CHECK (recount IS NULL OR recount >= 0),
    recounted_by  VARCHAR(120),
    UNIQUE (session_id, sku_key, location_id)
);
CREATE INDEX IF NOT EXISTS idx_wms_count_lines_session ON wms_count_lines(session_id);

-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 14. Count scans — every accepted read is kept as one row. Barcodes are SKU-
--     level labels (§6.2), so identical units share one barcode and re-reading
--     it is legitimately another unit: counted increments once per distinct scan
--     event. UNIQUE (session_id, idempotency_key) stores a network retry of one
--     read exactly once (§7.2). sku_key is resolved from the barcode by barcodes-db.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS wms_count_scans (
    id            BIGSERIAL PRIMARY KEY,
    session_id    INTEGER      NOT NULL REFERENCES wms_count_sessions(id),
    barcode_value VARCHAR(13)  NOT NULL,
    sku_key       VARCHAR(255) NOT NULL REFERENCES manual_inventory(sku_key),
    location_id   INTEGER      NOT NULL REFERENCES wms_locations(id),
    actor         VARCHAR(120) NOT NULL,
    at            TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
    idempotency_key VARCHAR(160)
);
CREATE INDEX IF NOT EXISTS idx_wms_count_scans_session ON wms_count_scans(session_id);
-- Idempotent, additive repair for databases created before scan idempotency: the
-- old per-value duplicate guard is retired and replaced by a per-event key, so
-- repeated scans of one SKU label count separate units while a replayed scan
-- event is written exactly once. Historical rows are preserved (NULL key).
ALTER TABLE wms_count_scans ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(160);
ALTER TABLE wms_count_scans DROP CONSTRAINT IF EXISTS wms_count_scans_session_id_barcode_value_key;
CREATE UNIQUE INDEX IF NOT EXISTS uq_wms_count_scan_idem ON wms_count_scans(session_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_wms_count_scans_barcode ON wms_count_scans(session_id, barcode_value);

-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 15. Stock adjustments — the queue a Cycle count's discrepancies are raised
--     into (§7.1 "raised as a Pending adjustment"). Approving them is §8.4 and
--     is intentionally NOT wired here; the table exists so a count never
--     silently rewrites live stock the way a bulk write would.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS wms_adjustments (
    id           SERIAL PRIMARY KEY,
    no           VARCHAR(24) UNIQUE,
    state        VARCHAR(12) NOT NULL DEFAULT 'Pending'
                 CHECK (state IN ('Pending','Approved','Rejected')),
    sku_key      VARCHAR(255) NOT NULL REFERENCES manual_inventory(sku_key),
    location_id  INTEGER NOT NULL REFERENCES wms_locations(id),
    bucket       VARCHAR(12) NOT NULL CHECK (bucket IN ('Sellable','Packing','QCHold','Damaged')),
    system_qty   INTEGER,
    counted_qty  INTEGER,
    delta        INTEGER,
    reason       VARCHAR(255) NOT NULL,
    remarks      VARCHAR(255),
    requested_by VARCHAR(120) NOT NULL,
    decided_by   VARCHAR(120),
    created_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_wms_adjustments_state ON wms_adjustments(state);
CREATE INDEX IF NOT EXISTS idx_wms_adjustments_sku   ON wms_adjustments(sku_key);

COMMIT;

-- ============================================================
-- NOTE FOR A LOADED PRODUCTION TABLE
-- Every index above is created on a brand-new empty table, so the plain
-- form is correct here. If you ever re-create one of these indexes after the
-- table has rows, run it by hand outside a transaction block:
--     CREATE INDEX CONCURRENTLY ... ;  ANALYZE <table>;
-- CREATE INDEX CONCURRENTLY cannot run inside BEGIN/COMMIT.
-- ============================================================

-- ============================================================
-- ROLLBACK
-- Supported (non-destructive) rollback:
--     UPDATE wms_settings SET value = 'false'
--      WHERE key IN ('wms_ledger_enabled','wms_mirror_enabled');
--
-- Destructive removal — only when the tables hold nothing you want:
--     DROP TABLE IF EXISTS wms_label_prints;
--     DROP TABLE IF EXISTS wms_adjustments;
--     DROP TABLE IF EXISTS wms_count_scans;
--     DROP TABLE IF EXISTS wms_count_lines;
--     DROP TABLE IF EXISTS wms_count_sessions;
--     DROP TABLE IF EXISTS wms_barcodes;
--     DROP TABLE IF EXISTS wms_stock_snapshot;
--     DROP TABLE IF EXISTS wms_reservations;
--     DROP TABLE IF EXISTS wms_order_refs;
--     DROP TABLE IF EXISTS wms_audit;
--     DROP TABLE IF EXISTS wms_settings;
--     DROP TABLE IF EXISTS wms_movements;      -- triggers drop with the table
--     DROP TABLE IF EXISTS wms_stock_balances;
--     DROP TABLE IF EXISTS wms_locations;
--     DROP FUNCTION IF EXISTS wms_block_movement_mutation();
--     DROP FUNCTION IF EXISTS wms_block_audit_mutation();
--     DROP SEQUENCE IF EXISTS wms_movement_no_seq;
--     DROP SEQUENCE IF EXISTS wms_barcode_seq;
--     ALTER TABLE hub_operators DROP COLUMN IF EXISTS wms_role;
--     ALTER TABLE hub_operators DROP COLUMN IF EXISTS approval_pin_hash;
--     ALTER TABLE hub_operators DROP COLUMN IF EXISTS wms_status;
-- ============================================================
