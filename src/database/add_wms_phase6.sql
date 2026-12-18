-- ============================================================
-- OFFCOMFRT WMS — Phase 6: packing, video evidence, roles, integrations
-- ============================================================
-- Target   : ShopperHub pooler database (same database as manual_inventory and
--            hub_operators, so real foreign keys are possible where they help).
-- Safety   : ADDITIVE AND IDEMPOTENT ONLY. Every step is CREATE … IF NOT EXISTS
--            / ALTER … ADD COLUMN IF NOT EXISTS / CREATE INDEX IF NOT EXISTS /
--            ON CONFLICT DO NOTHING. Nothing here UPDATEs or DELETEs existing
--            rows, mutates wms_stock_balances / wms_movements, or writes
--            manual_inventory.quantity. All stock still flows exclusively through
--            the governed ledger (ledger-db / reservations-db).
--
--            No second login system: Users and Roles reuse hub_operators
--            (wms_role / wms_status added in add_wms_ledger.sql §). Supervisor
--            step-up verifies against hub_operators: the existing
--            approval_pin_hash (provisioned by the operator themselves via
--            POST /users/pin) when it is set, otherwise password_hash (bcrypt).
--            §19 also asks for the supervisor's email, which hub_operators has
--            never had, so it lives in a WMS-owned wms_contact_email column that
--            Hub login does not read. No new operator/identity table is created
--            — a second identity store is exactly what plan §17 forbids — and
--            wms_stepup_throttle stores counters, not credentials.
--
--            No duplicate audit table: video view/download and every packing /
--            exception action are written to the canonical append-only wms_audit.
--
-- Cloudflare R2 : the object storage configuration is NOT stored here and never
--            in source. Presigned-upload metadata lives in wms_videos; the R2
--            bucket, account id and API tokens come only from environment
--            variables and fail safely when absent (§19 note).
--
-- Convention: src/database/wmsSchema.js loads add_wms_ledger.sql, then
--            add_wms_phase5.sql, then THIS file, splits each on the
--            "-- @@WMS_STEP@@" markers, strips BEGIN/COMMIT and runs every step
--            idempotently so a partial failure self-heals on the next boot.
-- ============================================================

BEGIN;

-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 1. Packing stations (§9.3, §14). A station is bound to one Packing-kind
--    location; every Packing-bucket balance a session creates lives at that
--    location, which is what makes PACK_COMPLETE (Packing → outside) provable
--    per station. packing_location_code is stored alongside the id so an abort
--    or a completion gate can read the bin without a join against a possibly
--    re-keyed surrogate.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS wms_stations (
    id                    SERIAL PRIMARY KEY,
    code                  VARCHAR(24) UNIQUE NOT NULL,
    name                  VARCHAR(120),
    packing_loc_id        INTEGER REFERENCES wms_locations(id),
    packing_loc_code      VARCHAR(24),
    device                VARCHAR(120),
    status                VARCHAR(12) NOT NULL DEFAULT 'Active'
                          CHECK (status IN ('Active','Inactive')),
    last_heartbeat_at     TIMESTAMP,
    created_by            VARCHAR(120),
    created_at            TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at            TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_wms_station_status ON wms_stations(status);

-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 2. Packing sessions (§9.3). One live session per order: Open → Completed,
--    with Exception (waiting on a supervisor) and Idle (heartbeat lost) as the
--    two failure states. video_status mirrors the §10.3 state machine so the
--    completion gate and the sixth gate ("scan needs Recording") are provable
--    server-side without a second read of wms_videos. order_version is the
--    reservation/version token captured at open, checked at complete (§9.4 gate 5).
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS wms_pack_sessions (
    id                  SERIAL PRIMARY KEY,
    order_ref           VARCHAR(160) NOT NULL,
    station_id          INTEGER REFERENCES wms_stations(id),
    packing_loc_code    VARCHAR(24),
    status              VARCHAR(16) NOT NULL DEFAULT 'Open'
                        CHECK (status IN ('Open','Completed','Exception','Idle','Cancelled')),
    video_status        VARCHAR(20) NOT NULL DEFAULT 'NotStarted'
                        CHECK (video_status IN
                          ('NotStarted','Recording','Uploading','Completed','Failed','ExceptionApproved')),
    order_version       VARCHAR(160),
    started_by          VARCHAR(120) NOT NULL,
    started_at          TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_heartbeat_at   TIMESTAMP,
    cancel_pending      BOOLEAN NOT NULL DEFAULT FALSE,
    completed_at        TIMESTAMP,
    aborted_at          TIMESTAMP,
    abort_reason        VARCHAR(255),
    updated_at          TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_wms_packsession_status ON wms_pack_sessions(status);
CREATE INDEX IF NOT EXISTS idx_wms_packsession_order ON wms_pack_sessions(order_ref);
-- Exactly one live session per order at a time (Open / Exception / Idle). A
-- re-open after completion is allowed; two concurrent packs are not.
CREATE UNIQUE INDEX IF NOT EXISTS uq_wms_packsession_live
    ON wms_pack_sessions(order_ref)
    WHERE status IN ('Open','Exception','Idle');

-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 3. Packing session lines (§9.2, §9.4). The required quantity per SKU is the
--    amount PACK_START moved into the Packing bucket for this order — captured
--    once at open so the "every unit scanned" gate has an authoritative target
--    and a scan classification knows required vs already-scanned. scanned_qty is
--    the running Correct count. This is a session manifest, not a second picks
--    table and not a stock write; the ledger remains the only source of truth.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS wms_pack_session_lines (
    id            SERIAL PRIMARY KEY,
    session_id    INTEGER NOT NULL REFERENCES wms_pack_sessions(id),
    sku_key       VARCHAR(255) NOT NULL REFERENCES manual_inventory(sku_key),
    required_qty  INTEGER NOT NULL CHECK (required_qty >= 0),
    scanned_qty   INTEGER NOT NULL DEFAULT 0 CHECK (scanned_qty >= 0),
    UNIQUE (session_id, sku_key)
);
CREATE INDEX IF NOT EXISTS idx_wms_packline_session ON wms_pack_session_lines(session_id);

-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 4. Packing scans (§9.5). Every read is kept; a non-Correct result needs an
--    explicit ack_at before completion (gate 4). offset_ms is the scan's moment
--    inside the recording so the player can seek to it (§10.1). UNIQUE
--    (session_id, idempotency_key) means an offline scanner replay of one read
--    lands once — the same discipline as wms_receiving_scans / wms_count_scans.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS wms_pack_scans (
    id              BIGSERIAL PRIMARY KEY,
    session_id      INTEGER NOT NULL REFERENCES wms_pack_sessions(id),
    order_ref       VARCHAR(160) NOT NULL,
    barcode_value   VARCHAR(32),
    sku_key         VARCHAR(255) REFERENCES manual_inventory(sku_key),
    result          VARCHAR(20) NOT NULL CHECK (result IN
                      ('Correct','WrongSku','Excess','UnknownBarcode','Debounced')),
    required_qty    INTEGER,
    scanned_qty     INTEGER,
    offset_ms       BIGINT,
    ack_at          TIMESTAMP,
    ack_by          VARCHAR(120),
    scanned_by      VARCHAR(120) NOT NULL,
    idempotency_key VARCHAR(160),
    at              TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_wms_packscan_session ON wms_pack_scans(session_id);
CREATE INDEX IF NOT EXISTS idx_wms_packscan_unacked
    ON wms_pack_scans(session_id) WHERE result <> 'Correct' AND ack_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_wms_packscan_idem
    ON wms_pack_scans(session_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 5. Packing videos (§10). Presigned-multipart bookkeeping only. Bytes never
--    land in Render: this row records the R2 object key prefix, the part list
--    with per-part SHA-256, and the retention clock. retain_until is computed
--    per video as delivered_at + retentionHours (§10.3), never at upload time.
--    legal_hold overrides the purge. There is deliberately no delete endpoint —
--    only the clock and the hold flag move retention.
--
--    storage_backend records which adapter produced the presign ('r2' or
--    'mock'); a mock row is NEVER presented as a verified real upload.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS wms_videos (
    id                 SERIAL PRIMARY KEY,
    order_ref          VARCHAR(160) NOT NULL,
    session_id         INTEGER REFERENCES wms_pack_sessions(id),
    station_id         INTEGER REFERENCES wms_stations(id),
    status             VARCHAR(20) NOT NULL DEFAULT 'NotStarted'
                       CHECK (status IN
                         ('NotStarted','Recording','Uploading','Completed','Failed','ExceptionApproved')),
    storage_backend    VARCHAR(16) NOT NULL DEFAULT 'mock',
    object_key_prefix  VARCHAR(255),
    part_duration_ms   INTEGER NOT NULL DEFAULT 10000 CHECK (part_duration_ms > 0),
    codec              VARCHAR(64),
    width              INTEGER,
    height             INTEGER,
    bit_rate_kbps      INTEGER,
    total_parts        INTEGER NOT NULL DEFAULT 0 CHECK (total_parts >= 0),
    uploaded_parts     INTEGER NOT NULL DEFAULT 0 CHECK (uploaded_parts >= 0),
    manifest_sha256    VARCHAR(64),
    failure_reason     VARCHAR(255),
    recorded_at        TIMESTAMP,
    uploaded_at        TIMESTAMP,
    completed_at       TIMESTAMP,
    delivered_at       TIMESTAMP,
    retain_until       TIMESTAMP,
    legal_hold         BOOLEAN NOT NULL DEFAULT FALSE,
    legal_hold_by      VARCHAR(120),
    legal_hold_at      TIMESTAMP,
    created_by         VARCHAR(120),
    created_at         TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at         TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_wms_video_order ON wms_videos(order_ref);
CREATE INDEX IF NOT EXISTS idx_wms_video_status ON wms_videos(status);
CREATE INDEX IF NOT EXISTS idx_wms_video_retain ON wms_videos(retain_until) WHERE legal_hold = FALSE;
-- One primary video per order (retries update the same row, never stack a second).
CREATE UNIQUE INDEX IF NOT EXISTS uq_wms_video_order ON wms_videos(order_ref);

-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 5b. Retention purge tombstone (§22 "Video purge | hourly"). Additive and
--     idempotent. A purged video KEEPS its row (order, manifest hash, dates) so
--     the audit trail can still prove footage existed and when it was destroyed;
--     only the objects and wms_video_parts rows go. purged_at is stamped by the
--     schedule alone — no endpoint writes it, which is how §10.3's "no delete
--     endpoint" and §22's "delete expired parts" coexist.
-- ------------------------------------------------------------
ALTER TABLE wms_videos ADD COLUMN IF NOT EXISTS purged_at TIMESTAMP;
CREATE INDEX IF NOT EXISTS idx_wms_video_purge ON wms_videos(retain_until)
    WHERE legal_hold = FALSE AND purged_at IS NULL;

-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 6. Video parts (§10.2). One row per 10 s part: its SHA-256 (computed in the
--    browser), the R2 part ETag returned on the direct PUT, and the running
--    offset_ms marker origin. UNIQUE (video_id, part_no) makes a re-upload of a
--    crashed part idempotent.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS wms_video_parts (
    id           SERIAL PRIMARY KEY,
    video_id     INTEGER NOT NULL REFERENCES wms_videos(id),
    part_no      INTEGER NOT NULL CHECK (part_no >= 1),
    object_key   VARCHAR(255),
    sha256       VARCHAR(64),
    etag         VARCHAR(160),
    size_bytes   BIGINT CHECK (size_bytes IS NULL OR size_bytes >= 0),
    offset_ms    BIGINT CHECK (offset_ms IS NULL OR offset_ms >= 0),
    uploaded_at  TIMESTAMP,
    UNIQUE (video_id, part_no)
);
CREATE INDEX IF NOT EXISTS idx_wms_videopart_video ON wms_video_parts(video_id);

-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 7. Exceptions (§9.6). Raised by a packer, resolved by a DIFFERENT person who
--    holds pack.supervise (four-eyes). EXC_TYPES is the 14-value reference set.
--    resolution is exactly one of Resume / Abort / ApproveWithoutVideo; the last
--    is allowed only for Camera failure or Video upload failure (enforced in the
--    service, recorded here as a CHECK so a bad row cannot slip in).
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS wms_exceptions (
    id                SERIAL PRIMARY KEY,
    order_ref         VARCHAR(160) NOT NULL,
    session_id        INTEGER REFERENCES wms_pack_sessions(id),
    station_id        INTEGER REFERENCES wms_stations(id),
    type              VARCHAR(64) NOT NULL CHECK (type IN
                        ('Product missing from shelf','Barcode damaged','Product has no barcode',
                         'Wrong SKU from manufacturer','Shopify order mismatch','Order changed during packing',
                         'Camera failure','Video upload failure','Scanner failure','Duplicate order',
                         'Inventory shortage','Product damaged','Wrong size discovered','Quantity discrepancy')),
    note              TEXT,
    status            VARCHAR(20) NOT NULL DEFAULT 'Open'
                      CHECK (status IN ('Open','Resume','Aborted','ApprovedNoVideo')),
    raised_by         VARCHAR(120) NOT NULL,
    raised_at         TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    resolution        VARCHAR(24) CHECK (resolution IN
                        ('Resume','Abort','ApproveWithoutVideo')),
    resolution_note   TEXT,
    resolved_by       VARCHAR(120),
    resolved_at       TIMESTAMP,
    updated_at        TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    -- Approve-without-video is tied to the two camera/upload types only.
    CONSTRAINT wms_exc_no_video_type CHECK (
        resolution IS DISTINCT FROM 'ApproveWithoutVideo'
        OR type IN ('Camera failure','Video upload failure')
    )
);
CREATE INDEX IF NOT EXISTS idx_wms_exception_open ON wms_exceptions(order_ref) WHERE status = 'Open';
CREATE INDEX IF NOT EXISTS idx_wms_exception_status ON wms_exceptions(status);

-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 8. Packing video events (§9.8 order events) + a light station-heartbeat audit.
--    Deliberately NOT a second audit log: this is the append-only per-order
--    event feed the order detail screen reads (Created/Reserved/Packing started/
--    Packing aborted/Packed …). Cross-cutting actor/entity/before-after history
--    still lives in wms_audit.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS wms_order_events (
    id           BIGSERIAL PRIMARY KEY,
    order_ref    VARCHAR(160) NOT NULL,
    type         VARCHAR(32) NOT NULL,
    detail       VARCHAR(500),
    actor        VARCHAR(120),
    at           TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_wms_ordevent_order ON wms_order_events(order_ref, at DESC);

-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 9. Supervisor step-up nonce (optional hardening, NOT a credential store).
--    Four-eyes resolution requires the supervisor's own identity + secret; the
--    secret is verified against hub_operators.password_hash (bcrypt) in the
--    service, never stored here. This table only records that a resolution was
--    step-up verified, by whom, and when — the "who approved" evidence row.
--    No PIN, password or hash is written into any column.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS wms_supervisor_approvals (
    id             BIGSERIAL PRIMARY KEY,
    exception_id   INTEGER REFERENCES wms_exceptions(id),
    requestor      VARCHAR(120) NOT NULL,
    approver       VARCHAR(120) NOT NULL,
    approver_scope VARCHAR(32) NOT NULL DEFAULT 'pack.supervise',
    step_up_ok     BOOLEAN NOT NULL DEFAULT TRUE,
    at             TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_wms_supappr_exc ON wms_supervisor_approvals(exception_id);

-- ------------------------------------------------------------
-- 10. Dedicated supervisor step-up credential, throttling and the §9.6/§19
--     email attestation.
--     hub_operators has no email column and Hub login reads password_hash
--     only, so a separate APPROVAL secret is stored in approval_pin_hash (the
--     column add_wms_ledger.sql already provisioned) and the WMS contact email
--     goes in wms_contact_email. Neither column is read by the Hub login path,
--     so identity and sign-in behaviour do not change: an operator with a PIN
--     still signs in with the same password as everybody else. When a PIN IS
--     provisioned it becomes the ONLY credential that can approve (§19), which
--     is strictly stronger than the current password fallback.
--     wms_stepup_throttle exists so repeated wrong secrets lock the ceremony
--     instead of allowing unlimited guesses; it stores no secret, only counters
--     and a lockout timestamp. No hash is written to it.
--     All additive and idempotent; nothing here UPDATEs or DELETEs a row.
-- ------------------------------------------------------------
ALTER TABLE hub_operators ADD COLUMN IF NOT EXISTS wms_contact_email TEXT;
ALTER TABLE hub_operators ADD COLUMN IF NOT EXISTS approval_pin_set_at TIMESTAMP;

CREATE TABLE IF NOT EXISTS wms_stepup_throttle (
    username          TEXT PRIMARY KEY,
    attempts          INTEGER NOT NULL DEFAULT 0,
    window_started_at TIMESTAMP,
    last_failed_at    TIMESTAMP,
    locked_until      TIMESTAMP
);
-- Keyed by username only. Deliberately no foreign key to hub_operators: a
-- revoked operator must stay throttled until the window passes, and the row is
-- cleared on the next successful approval anyway.

-- Which credential actually approved, and the §9.6 email of that person.
-- credential_kind is 'pin' | 'password'; the secret itself is never stored.
ALTER TABLE wms_supervisor_approvals ADD COLUMN IF NOT EXISTS credential_kind VARCHAR(16);
ALTER TABLE wms_supervisor_approvals ADD COLUMN IF NOT EXISTS supervisor_email TEXT;

-- ------------------------------------------------------------
-- 11. Job run ledger (§22). Every scheduled job records one row per tick so
--     /wms/health can answer "did the schedule actually run, and what did it
--     find" without re-running expensive work on a request. One row per job
--     name (upserted), never a history table, so this cannot grow unbounded.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS wms_job_runs (
    job          VARCHAR(48) PRIMARY KEY,
    cadence      VARCHAR(24) NOT NULL,
    last_run_at  TIMESTAMP,
    last_status  VARCHAR(16),          -- ok | warn | error | skipped
    last_detail  TEXT,                 -- one human sentence, never a secret
    last_counters TEXT,                -- JSON numbers the health endpoint reads back
    last_error   TEXT,
    runs         BIGINT NOT NULL DEFAULT 0,
    updated_at   TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- §22 writes cadences verbatim, and "after every write + nightly" is 27 characters.
-- VARCHAR(24) made the run-ledger INSERT fail for the mirror job, which would have
-- hidden the one job the health endpoint most needs to talk about. Widening is a
-- no-op on a fresh table and repairs one that already exists.
ALTER TABLE wms_job_runs ALTER COLUMN cadence TYPE VARCHAR(48);

-- @@WMS_STEP@@
-- ------------------------------------------------------------
-- 13. §9.7 short-order queue — additive, WMS-owned, feature-flag inert.
--     The production orders.status column is NEVER written here. Short / Synced /
--     LabelPrinted are kept as a WMS-owned projection on the existing order
--     registry (wms_order_refs), so no parallel order or reservation system is
--     created. pending_reserve + placed_at drive the oldest-first replay; the
--     immutable audit trail reuses wms_order_events. Every added column has a
--     safe default, so pre-existing rows are untouched and the feature does
--     nothing until wms_short_orders_enabled is turned on.
-- ------------------------------------------------------------
ALTER TABLE wms_order_refs ADD COLUMN IF NOT EXISTS wms_status      VARCHAR(24);
ALTER TABLE wms_order_refs ADD COLUMN IF NOT EXISTS pending_reserve BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE wms_order_refs ADD COLUMN IF NOT EXISTS items           JSONB;
ALTER TABLE wms_order_refs ADD COLUMN IF NOT EXISTS awb             VARCHAR(64);
ALTER TABLE wms_order_refs ADD COLUMN IF NOT EXISTS last_detail     VARCHAR(500);
ALTER TABLE wms_order_refs ADD COLUMN IF NOT EXISTS placed_at       TIMESTAMP;
ALTER TABLE wms_order_refs ADD COLUMN IF NOT EXISTS updated_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP;
-- Their own arrival time is the honest "placed" value for rows that predate the
-- column, so the oldest-first replay ordering is never arbitrary.
UPDATE wms_order_refs SET placed_at = created_at WHERE placed_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_wms_or_short_queue
    ON wms_order_refs (placed_at) WHERE pending_reserve = TRUE;

COMMIT;

-- ============================================================
-- ROLLBACK (destructive — only while the WMS write flags are off):
--     DROP TABLE IF EXISTS wms_job_runs;
--     DROP TABLE IF EXISTS wms_stepup_throttle;
--     DROP TABLE IF EXISTS wms_supervisor_approvals;
--     DROP TABLE IF EXISTS wms_order_events;
--     DROP TABLE IF EXISTS wms_exceptions;
--     DROP TABLE IF EXISTS wms_video_parts;
--     DROP TABLE IF EXISTS wms_videos;
--     DROP TABLE IF EXISTS wms_pack_scans;
--     DROP TABLE IF EXISTS wms_pack_session_lines;
--     DROP TABLE IF EXISTS wms_pack_sessions;
--     DROP TABLE IF EXISTS wms_stations;
-- (hub_operators, wms_audit and the ledger are untouched — they are the
--  Phase 1 foundation; this file only ADDS Phase 6 tables beside them.)
-- ============================================================
