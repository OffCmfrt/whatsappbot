const { Pool } = require('pg');
require('dotenv').config();

// Supabase PostgreSQL connection via session pooler
const pool = new Pool({
  connectionString: process.env.SUPABASE_DB_URL,
  ssl: { rejectUnauthorized: false },
  application_name: 'offcomfrt-bot',
  // max was 5 — a single slow dashboard burst then occupied every slot and
  // every other request queued until the 15s connect timeout fired
  // ("timeout exceeded when trying to connect" in the webhook/widget/portal paths).
  max: 10,
  // One warm session removes the 330–450ms Supabase handshake seen on trivial
  // lookups. allowExitOnIdle keeps one-off scripts/tests from hanging on it.
  min: 1,
  allowExitOnIdle: true,
  idleTimeoutMillis: 10000, // Close connections above the warm minimum after 10s
  connectionTimeoutMillis: 15000, // Allow up to 15s during warm-up bursts
  // Client-side guard: a query that never returns must not pin a pool slot forever
  query_timeout: 35000
});

// ── Readiness telemetry (Phase 1 §B2) ──────────────────────────────────────
// /ready has to answer "is the database actually working?" WITHOUT running a
// probe query of its own: a probe would take a pool slot on every poll, and
// polling is exactly what keeps happening when traffic stops. So the pool
// records its own round-trips as the app uses it, and readiness reads a
// timestamp instead of spending a connection.
// These are plain scalars — no arrays, no growth, nothing to leak.
let lastSuccessfulQueryAt = null;
let lastQueryMs = null;
let slowestQueryMs = null;
let lastQueryErrorAt = null;
let lastQueryErrorMessage = null;
let lastPoolErrorAt = null;
let lastPoolErrorMessage = null;
let queryCount = 0;
let queryErrorCount = 0;
let poolErrorCount = 0;
let slowQueryCount = 0;

function noteQuerySuccess(durationMs) {
  lastSuccessfulQueryAt = Date.now();
  queryCount++;
  if (Number.isFinite(durationMs)) {
    lastQueryMs = durationMs;
    slowestQueryMs = slowestQueryMs === null ? durationMs : Math.max(slowestQueryMs, durationMs);
  }
}

function noteQueryFailure(err) {
  queryErrorCount++;
  lastQueryErrorAt = Date.now();
  // Message only, never the parameters: query text can carry a phone number.
  lastQueryErrorMessage = err && err.message ? String(err.message).slice(0, 200) : String(err).slice(0, 200);
}

function notePoolError(err) {
  poolErrorCount++;
  lastPoolErrorAt = Date.now();
  lastPoolErrorMessage = err && err.message ? String(err.message).slice(0, 200) : String(err).slice(0, 200);
}

// Snapshot for /ready. Read-only: touches no connection and runs no query.
function poolStats() {
  const max = pool.options.max;
  const total = pool.totalCount || 0;
  const idle = pool.idleCount || 0;
  return {
    configured: Boolean(process.env.SUPABASE_DB_URL),
    total,
    idle,
    inUse: Math.max(0, total - idle),
    waiting: pool.waitingCount || 0,
    max,
    utilizationPercent: max ? Math.round((total / max) * 100) : 0,
    lastSuccessfulQueryAt,
    lastQueryAgeMs: lastSuccessfulQueryAt === null ? null : Date.now() - lastSuccessfulQueryAt,
    lastQueryMs,
    slowestQueryMs,
    lastQueryErrorAt,
    lastQueryErrorMessage,
    lastPoolErrorAt,
    lastPoolErrorMessage,
    queryCount,
    queryErrorCount,
    poolErrorCount,
    slowQueryCount
  };
}

// Most model helpers in this file call pool.query() directly instead of going
// through dbAdapter.query(), so the same bookkeeping is wrapped around the pool
// method as well — otherwise readiness would answer "no successful query since
// boot" on a server that has been serving traffic all day.
const rawPoolQuery = pool.query.bind(pool);
pool.query = function trackedQuery(...args) {
  const startedAt = Date.now();
  const pending = rawPoolQuery(...args);
  // Callback-style calls return undefined from pg-pool; leave those alone.
  if (!pending || typeof pending.then !== 'function') return pending;
  return pending.then(
    (result) => { noteQuerySuccess(Date.now() - startedAt); return result; },
    (err) => { noteQueryFailure(err); throw err; }
  );
};

// Per-connection session tuning. work_mem is the important one: the default 4MB
// forced the unread-conversation sort (5MB) to spill to a temp file on this
// instance's very slow temp storage — 4-13s per run vs ~400ms with 16MB.
// statement_timeout caps a runaway plan so it cannot starve the pool for minutes.
pool.on('connect', (client) => {
  client.query("SET work_mem = '16MB'; SET statement_timeout = '30s'").catch((err) => {
    console.error('⚠️ pg session setup failed:', err.message);
  });
});

// CRITICAL: handle background errors from idle pooled connections.
// Supabase's pooler drops idle/half-open connections routinely; without this
// listener pg emits 'error' on the pool with no handler → uncaught exception
// → process crash (giant Client dump in logs followed by restart).
pool.on('error', (err) => {
  notePoolError(err);
  console.error('⚠️ pg pool: idle client error (connection reset by pooler):', err.message);
});

// Monitor pool utilization every 30 seconds when active (>50%)
// unref(): a monitoring timer must never be what keeps a process alive - it is
// the reason offline scripts and `node --test` hang after finishing their work.
// The server keeps its own listening handles, so the warning still fires.
setInterval(() => {
  const utilization = (pool.totalCount / pool.options.max) * 100;
  if (utilization > 50) {
    console.warn(`📊 DB POOL: ${pool.totalCount}/${pool.options.max} (${utilization.toFixed(0)}%) | Waiting: ${pool.waitingCount}`);
  }
}, 30000).unref();

// CRITICAL FIX: pg Pool does NOT have endIdleClients() — implement it manually
// Routine watchdog passes keep one warm session; emergency memory pressure passes 0.
// This bounds native TLS buffers (~5-10MB per idle connection) without paying a
// fresh pooler handshake for every low-volume request.
// pg-pool v3 stores IdleItem wrappers ({ client, idleListener, timeoutId }) in
// this._idle — we must unwrap the client and use pool._remove() so the pool's
// bookkeeping (_clients, idle timers, listeners) stays consistent. Calling
// .end() on the wrapper itself silently no-ops and leaks/orphans connections.
pool.endIdleClients = function(keepWarm = 1) {
  let closed = 0;
  const keep = Math.max(0, Math.min(Number(keepWarm) || 0, this.options.max));
  while (this._idle && this._idle.length > keep) {
    const item = this._idle[this._idle.length - 1];
    const client = item && item.client ? item.client : item;
    try {
      if (typeof this._remove === 'function') {
        // Proper path: clears idle timer, detaches listeners,
        // removes from _clients, and ends the connection
        this._remove(client);
      } else {
        this._idle.pop();
        if (item && item.timeoutId) clearTimeout(item.timeoutId);
        client.end();
      }
      closed++;
    } catch (e) {
      // Ensure we always make progress even if removal throws
      if (this._idle[this._idle.length - 1] === item) this._idle.pop();
    }
  }
  return closed;
};

console.log(`📊 Supabase DB URL: ${process.env.SUPABASE_DB_URL ? 'Configured' : 'MISSING'}`);
console.log('📊 Using Supabase (PostgreSQL)');

// Helper function to get current UTC timestamp in ISO format
function getUTCTimestamp() {
  return new Date().toISOString();
}

module.exports.getUTCTimestamp = getUTCTimestamp;

// Convert ? placeholders to $1, $2, $3... for PostgreSQL
function convertPlaceholders(sql) {
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
}

// Universal database adapter (Now Supabase/PostgreSQL)
class DatabaseAdapter {
  constructor() {}

  getDB(table) {
    return 'SUPABASE';
  }

  // Execute a raw SQL query.
  // Acquires the client explicitly so pool-queue time can be reported separately
  // from execution time — the old log conflated the two, which is why a 0.2ms
  // hub_operators primary-key lookup appeared as a 14s "slow query".
  async query(sql, params = []) {
    const pgSql = convertPlaceholders(sql);
    const values = params.map(v => v === undefined ? null : v);
    const queuedAt = Date.now();
    const client = await pool.connect();
    const acquiredAt = Date.now();
    let result;
    try {
      result = await client.query(pgSql, values);
    } catch (err) {
      noteQueryFailure(err);
      client.release(err);
      throw err;
    }
    const duration = Date.now() - acquiredAt;
    const poolWait = acquiredAt - queuedAt;
    client.release();
    noteQuerySuccess(duration);

    // Log slow queries (>100ms) and any query that had to wait for a connection
    if (duration > 100 || poolWait > 250) {
      slowQueryCount++;
      console.warn(`⚠️ SLOW QUERY (${duration}ms exec, ${poolWait}ms pool wait, pool ${pool.totalCount}/${pool.options.max}): ${sql.substring(0, 100)}`);
    }

    return result.rows;
  }

  // Execute a raw SQL statement (INSERT, UPDATE, DELETE) and return metadata
  async run(sql, params = []) {
    const pgSql = convertPlaceholders(sql);
    const values = params.map(v => v === undefined ? null : v);
    // Postgres only exposes the inserted id via RETURNING — append it for
    // INSERTs so callers relying on lastInsertRowid (status updates,
    // idempotency flags) actually get the row id
    const trimmed = pgSql.trim();
    const needsReturning = /^INSERT/i.test(trimmed) && !/RETURNING/i.test(trimmed);
    let result;
    try {
      result = await pool.query(needsReturning ? `${trimmed} RETURNING id` : pgSql, values);
    } catch (err) {
      // Table has no `id` column — retry the INSERT without RETURNING
      if (needsReturning && /column "id" does not exist/i.test(err.message)) {
        result = await pool.query(pgSql, values);
      } else {
        throw err;
      }
    }
    return {
      changes: result.rowCount,
      lastInsertRowid: result.rows?.[0]?.id || null
    };
  }

  // Insert data
  async insert(table, data) {
    const keys = Object.keys(data);
    const values = Object.values(data).map(v => v === undefined ? null : v);
    const placeholders = keys.map((_, i) => `$${i + 1}`).join(', ');
    const sql = `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${placeholders}) RETURNING *`;
    const result = await pool.query(sql, values);
    return result.rows[0] || { ...data };
  }

  // Select data
  async select(table, where = {}, options = {}) {
    let sql = `SELECT * FROM ${table}`;
    const params = [];
    let paramIndex = 1;

    if (Object.keys(where).length > 0) {
      const conditions = Object.keys(where).map(key => `${key} = $${paramIndex++}`).join(' AND ');
      sql += ` WHERE ${conditions}`;
      params.push(...Object.values(where).map(v => v === undefined ? null : v));
    }

    if (options.orderBy) {
      sql += ` ORDER BY ${options.orderBy}`;
    }

    if (options.limit) {
      sql += ` LIMIT ${options.limit}`;
    }

    const result = await pool.query(sql, params);
    return result.rows;
  }

  // Update data
  async update(table, data, where) {
    let paramIndex = 1;
    const setClause = Object.keys(data).map(key => `${key} = $${paramIndex++}`).join(', ');
    const whereClause = Object.keys(where).map(key => `${key} = $${paramIndex++}`).join(' AND ');
    const sql = `UPDATE ${table} SET ${setClause} WHERE ${whereClause}`;
    const params = [
      ...Object.values(data).map(v => v === undefined ? null : v), 
      ...Object.values(where).map(v => v === undefined ? null : v)
    ];
    await pool.query(sql, params);
    return { success: true };
  }

  // Delete data
  async delete(table, where) {
    let paramIndex = 1;
    const whereClause = Object.keys(where).map(key => `${key} = $${paramIndex++}`).join(' AND ');
    const sql = `DELETE FROM ${table} WHERE ${whereClause}`;
    const params = Object.values(where).map(v => v === undefined ? null : v);
    await pool.query(sql, params);
    return { success: true };
  }
}

// Test database connection
async function testConnection() {
  try {
    await pool.query('SELECT 1');
    console.log('✅ Supabase PostgreSQL connection successful');
    return true;
  } catch (error) {
    console.error('❌ Database connection failed:', error.message);
    return false;
  }
}

// Helper: Add column if it doesn't exist (PostgreSQL)
async function addColumnIfNotExists(table, column, type) {
  try {
    await pool.query(`
      DO $$ BEGIN
        ALTER TABLE ${table} ADD COLUMN ${column} ${type};
      EXCEPTION WHEN duplicate_column THEN
        NULL;
      END $$;
    `);
  } catch (e) {
    // Ignore errors
  }
}

// Initialize database tables
async function initializeDatabase() {
  try {
    // Add order_count to customers if missing
    await addColumnIfNotExists('customers', 'order_count', 'INTEGER DEFAULT 0');

    // Add wa_message_id column to messages table
    await addColumnIfNotExists('messages', 'wa_message_id', 'TEXT');

    // Add tags column to orders table
    await addColumnIfNotExists('orders', 'tags', 'TEXT');

    // Add updated_at column to support_tickets table
    await addColumnIfNotExists('support_tickets', 'updated_at', 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP');
    // Backfill existing rows
    await pool.query('UPDATE support_tickets SET updated_at = created_at WHERE updated_at IS NULL');

    // Initialize Shoppers Table
    await initializeShoppersTable();
    
    // Initialize Shopper Confirmations Table
    await initializeShopperConfirmationsTable();
    
    // Initialize Order Item Change Requests Table (website edit-panel item swaps)
    await initializeOrderItemRequestsTable();
    
    // Initialize Follow-Up Campaigns Tables
    await initializeFollowUpTables();
    
    // Initialize Message Reads Table
    await initializeMessageReadsTable();

    // Initialize Support Portals Table
    await initializeSupportPortalsTable();
    
    // Initialize Abandoned Carts Table
    await initializeAbandonedCartsTable();
    
    // Initialize Shipments Table (Shopper Hub shipping module)
    await initializeShipmentsTable();

    // Initialize Shipment Batches Table (bulk-ship batch tracking)
    await initializeShipmentBatchesTable();
    await initializeExchangeDispatchTables();
    
    // Initialize Hub Operators Table (smart login: operator accounts + permissions)
    await initializeHubOperatorsTable();
    
    // Initialize AI Copilot Tables (pending actions, chat history, usage log)
    await initializeAiTables();

    // Initialize Widget Chat Tables (persisted website bot conversations)
    await initializeWidgetChatTables();

    // Initialize Support Media table (Cloudinary-backed image lifecycle)
    await initializeSupportMediaTable();
    
    // Initialize Manual Inventory Tables (bulk inventory-in tracking)
    await initializeManualInventoryTables();
    
    // Initialize Performance Indexes
    await initializePerformanceIndexes();

    // Initialize WMS Ledger Tables (Phase 1)
    // Runs AFTER initializeManualInventoryTables on purpose: the WMS tables carry
    // real foreign keys into manual_inventory(sku_key). Phase 1 ships with both
    // wms_ledger_enabled and wms_mirror_enabled set to false, so this creates
    // empty tables only - no stock is written and no existing behaviour changes.
    // The DDL lives in ./add_wms_ledger.sql; ./wmsSchema.js is only a loader.
    try {
        const { initializeWmsTables } = require('./wmsSchema');
        await initializeWmsTables(pool);
    } catch (e) {
        console.warn('⚠️ WMS tables init skipped:', e.message);
    }
    
    // Initialize Zoho Sync Tables
    try {
        const { initializeZohoTables } = require('../services/zohoService');
        await initializeZohoTables();
    } catch (e) {
        console.warn('⚠️ Zoho tables init skipped:', e.message);
    }

    // Initialize Support Ticket Attachments Table
    try {
        const { initializeAttachmentsTable } = require('../services/mediaService');
        await initializeAttachmentsTable();
    } catch (e) {
        console.warn('⚠️ Attachments table init skipped:', e.message);
    }
    
    console.log('ℹ️ Supabase database initialized');
    return true;
  } catch (error) {
    console.error('❌ Database initialization error:', error.message);
    return false;
  }
}

async function initializeShoppersTable() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS store_shoppers (
        id TEXT PRIMARY KEY,
        phone VARCHAR(20) NOT NULL,
        name VARCHAR(255),
        order_id VARCHAR(100) NOT NULL,
        status VARCHAR(50) DEFAULT 'pending',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(phone, order_id)
      )
    `);

    // Add missing columns defensively
    const columns = [
      { name: 'email', type: 'VARCHAR(255)' },
      { name: 'address', type: 'TEXT' },
      { name: 'city', type: 'VARCHAR(100)' },
      { name: 'province', type: 'VARCHAR(100)' },
      { name: 'zip', type: 'VARCHAR(20)' },
      { name: 'country', type: 'VARCHAR(100)' },
      { name: 'payment_method', type: 'VARCHAR(50)' },
      { name: 'items_json', type: 'TEXT' },
      { name: 'order_total', type: 'DECIMAL(10,2)' },
      { name: 'source', type: 'VARCHAR(50)' },
      { name: 'customer_message', type: 'TEXT' },
      { name: 'last_response_at', type: 'TIMESTAMP' },
      { name: 'response_count', type: 'INTEGER DEFAULT 0' },
      { name: 'delivery_type', type: 'VARCHAR(20)' },
      { name: 'confirmed_by', type: 'VARCHAR(50)' },
      // Which hub identity performed the action that set confirmed_by. Channel
      // ('manual'/'whatsapp'/'website') lives in confirmed_by; this is the person.
      // NULL for automated confirmations and for manual ones predating the column.
      { name: 'confirmed_by_operator', type: 'VARCHAR(100)' },
      { name: 'conversation_lock_until', type: 'TIMESTAMP' },
      { name: 'gokwik_order_id', type: 'TEXT' },
      { name: 'rto_risk', type: 'VARCHAR(20)' },
      { name: 'cancel_reason', type: 'TEXT' },
      { name: 'shopify_cancelled_at', type: 'TIMESTAMP' },
      { name: 'shopify_refund_amount', type: 'DECIMAL(10,2)' }
    ];

    for (const col of columns) {
      await addColumnIfNotExists('store_shoppers', col.name, col.type);
    }
    
    // Create indexes
    await pool.query('CREATE INDEX IF NOT EXISTS idx_store_shoppers_phone ON store_shoppers(phone)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_store_shoppers_order_id ON store_shoppers(order_id)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_store_shoppers_gokwik_order_id ON store_shoppers(gokwik_order_id)');
    // Partial index for the Zoho cancel sweep. The sweep's candidate query
    // orders the flagged subset and takes the top rows; without this index
    // Postgres walks the full order_id btree looking for flagged rows (57k rows,
    // almost none flagged) and blows the 30s statement timeout, so the hourly
    // tick throws before voiding anything and the backlog never moves.
    await pool.query('CREATE INDEX IF NOT EXISTS idx_ss_shopify_cancelled_order ON store_shoppers(order_id) WHERE shopify_cancelled_at IS NOT NULL');
    
    console.log('✅ Shoppers table initialized');
  } catch (error) {
    console.error('❌ Failed to initialize shoppers table:', error.message);
  }
}

async function initializeShopperConfirmationsTable() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS shopper_confirmations (
        id TEXT PRIMARY KEY,
        phone VARCHAR(20) NOT NULL,
        order_id VARCHAR(100) NOT NULL,
        sent_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(phone, order_id)
      )
    `);

    await pool.query('CREATE INDEX IF NOT EXISTS idx_shopper_confirmations_phone ON shopper_confirmations(phone)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_shopper_confirmations_order_id ON shopper_confirmations(order_id)');

    console.log('✅ Shopper confirmations table initialized');
  } catch (error) {
    console.error('❌ Failed to initialize shopper_confirmations table:', error.message);
  }
}

// Structured item-change requests raised by the website order-confirmation
// edit panel (size/qty/remove on existing lines + new items picked from the
// Shopify catalog). The hub queue works off these rows; the full request text
// also stays in the store_shoppers message log as EDIT_REQUEST_JSON for the
// customer-facing "Latest edit request" block.
async function initializeOrderItemRequestsTable() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS order_item_requests (
        id BIGSERIAL PRIMARY KEY,
        shopper_id TEXT,
        order_id TEXT NOT NULL,
        phone TEXT,
        request JSONB NOT NULL,
        summary TEXT,
        status VARCHAR(20) DEFAULT 'pending',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        resolved_at TIMESTAMP,
        resolved_by TEXT,
        resolution_note TEXT
      )
    `);

    await pool.query('CREATE INDEX IF NOT EXISTS idx_order_item_requests_status ON order_item_requests(status)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_order_item_requests_order_id ON order_item_requests(order_id)');

    console.log('✅ Order item requests table initialized');
  } catch (error) {
    console.error('❌ Failed to initialize order_item_requests table:', error.message);
  }
}

async function initializeFollowUpTables() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS follow_up_campaigns (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        template_name VARCHAR(100) NOT NULL,
        message_content TEXT,
        status VARCHAR(50) DEFAULT 'draft',
        total_recipients INTEGER DEFAULT 0,
        sent_count INTEGER DEFAULT 0,
        delivered_count INTEGER DEFAULT 0,
        read_count INTEGER DEFAULT 0,
        responded_count INTEGER DEFAULT 0,
        confirmed_count INTEGER DEFAULT 0,
        cancelled_count INTEGER DEFAULT 0,
        edit_requested_count INTEGER DEFAULT 0,
        failed_count INTEGER DEFAULT 0,
        created_by VARCHAR(100),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Add missing columns
    const columnsToAdd = [
      { name: 'message_content', type: 'TEXT' },
      { name: 'created_by', type: 'VARCHAR(100)' },
      { name: 'updated_at', type: 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP' },
      { name: 'started_at', type: 'TIMESTAMP' },
      { name: 'completed_at', type: 'TIMESTAMP' },
      { name: 'scheduled_at', type: 'TIMESTAMP' }
    ];
    
    for (const col of columnsToAdd) {
      await addColumnIfNotExists('follow_up_campaigns', col.name, col.type);
    }

    await pool.query(`
      CREATE TABLE IF NOT EXISTS follow_up_recipients (
        id SERIAL PRIMARY KEY,
        campaign_id INTEGER REFERENCES follow_up_campaigns(id),
        shopper_id INTEGER,
        phone VARCHAR(20) NOT NULL,
        order_id VARCHAR(100),
        status VARCHAR(50) DEFAULT 'pending',
        response_type VARCHAR(50),
        wa_message_id VARCHAR(100),
        sent_at TIMESTAMP,
        delivered_at TIMESTAMP,
        read_at TIMESTAMP,
        responded_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await addColumnIfNotExists('follow_up_recipients', 'created_at', 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP');

    await pool.query('CREATE INDEX IF NOT EXISTS idx_follow_up_recipients_campaign ON follow_up_recipients(campaign_id)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_follow_up_recipients_phone ON follow_up_recipients(phone)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_follow_up_recipients_status ON follow_up_recipients(status)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_follow_up_recipients_wa_msg ON follow_up_recipients(wa_message_id)');

    console.log('✅ Follow-up tables initialized');
  } catch (error) {
    console.error('❌ Failed to initialize follow-up tables:', error.message);
  }
}

async function initializeMessageReadsTable() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS message_reads (
        id SERIAL PRIMARY KEY,
        message_id INTEGER NOT NULL UNIQUE,
        read_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        read_by VARCHAR(100)
      )
    `);

    await pool.query('CREATE INDEX IF NOT EXISTS idx_message_reads_message_id ON message_reads(message_id)');

    console.log('✅ Message reads table initialized');
  } catch (error) {
    console.error('❌ Failed to initialize message_reads table:', error.message);
  }
}

async function initializeSupportPortalsTable() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS support_portals (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        slug VARCHAR(100) UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        type VARCHAR(50) DEFAULT 'manual',
        config TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Single-session enforcement for portals (same scheme as hub_operators)
    await addColumnIfNotExists('support_portals', 'active_session_id', 'VARCHAR(64)');

    // Store plain-text password so admin can always view it (click-to-reveal)
    await addColumnIfNotExists('support_portals', 'password_plain', 'TEXT');

    // Add portal_id to support_tickets if missing
    await addColumnIfNotExists('support_tickets', 'portal_id', 'INTEGER');
    await addColumnIfNotExists('support_tickets', 'ticket_number', 'VARCHAR(50)');
    await addColumnIfNotExists('support_tickets', 'is_read', 'BOOLEAN DEFAULT false');
    
    // Set existing tickets as read
    await pool.query('UPDATE support_tickets SET is_read = true WHERE is_read IS NULL');

    // Add re-engagement columns
    await addColumnIfNotExists('support_tickets', 'reengagement_sent', 'BOOLEAN DEFAULT false');
    await addColumnIfNotExists('support_tickets', 'reengagement_sent_at', 'TIMESTAMP');

    // Follow-up workflow: executives park tickets that need further action.
    // follow_up_at is the scheduled reminder; both fields clear on resolve.
    await addColumnIfNotExists('support_tickets', 'follow_up_at', 'TIMESTAMP');
    await addColumnIfNotExists('support_tickets', 'follow_up_note', 'TEXT');

    // Add AI classification columns (sentiment, confidence, scenario)
    await addColumnIfNotExists('support_tickets', 'sentiment', 'VARCHAR(20)');
    await addColumnIfNotExists('support_tickets', 'ai_confidence', 'DECIMAL(3,2)');
    await addColumnIfNotExists('support_tickets', 'ai_scenario', 'VARCHAR(50)');
    await addColumnIfNotExists('support_tickets', 'source', "VARCHAR(20) DEFAULT 'whatsapp'");
    await addColumnIfNotExists('support_tickets', 'customer_email', 'VARCHAR(255)');
    await addColumnIfNotExists('support_tickets', 'order_id', 'VARCHAR(100)');

    // AI classification indexes
    await pool.query('CREATE INDEX IF NOT EXISTS idx_tickets_sentiment ON support_tickets(sentiment) WHERE sentiment IS NOT NULL');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_tickets_ai_scenario ON support_tickets(ai_scenario) WHERE ai_scenario IS NOT NULL');

    // Dashboard ticket list: default view is "newest first, status-filtered" —
    // covering index lets Postgres walk the index instead of sorting the table
    await pool.query('CREATE INDEX IF NOT EXISTS idx_tickets_created_desc ON support_tickets(created_at DESC, id DESC)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_tickets_status_created ON support_tickets(status, created_at DESC)');

    // Create re-engagement index
    await pool.query('CREATE INDEX IF NOT EXISTS idx_reengagement_pending ON support_tickets(reengagement_sent, status, created_at)');

    // Follow-Up view: filter by status, sort by scheduled reminder time
    await pool.query('CREATE INDEX IF NOT EXISTS idx_support_tickets_follow_up ON support_tickets(status, follow_up_at)');

    // ── Support desk Access tab: whitelist grants carry their own metadata ──
    // The phone stays the only gate the storefront Help & Tickets tab has, so
    // each grant also records how it was made, what it allows and when it lapses.
    // All three are optional for the gate itself (accessService probes for them
    // and degrades to the legacy shape), which is why ADD COLUMN runs here rather
    // than depending on the hand-run migration landing first.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS support_whitelist (
        id SERIAL PRIMARY KEY,
        phone VARCHAR(50) UNIQUE NOT NULL,
        added_by VARCHAR(100),
        note TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await addColumnIfNotExists('support_whitelist', 'expires_at', 'TIMESTAMP');
    await addColumnIfNotExists('support_whitelist', 'access_level', "VARCHAR(20) DEFAULT 'full'");
    await addColumnIfNotExists('support_whitelist', 'source', "VARCHAR(40) DEFAULT 'manual'");
    await pool.query('CREATE INDEX IF NOT EXISTS idx_support_whitelist_expires ON support_whitelist(expires_at) WHERE expires_at IS NOT NULL');

    // Add advanced distribution columns to support_portals
    const portalColumns = [
      { name: 'max_tickets', type: 'INTEGER' },
      { name: 'shift_start', type: 'TEXT' },
      { name: 'shift_end', type: 'TEXT' },
      { name: 'is_active', type: 'BOOLEAN DEFAULT true' },
      { name: 'distribution_rule', type: 'TEXT' },
      { name: 'assigned_count', type: 'INTEGER DEFAULT 0' },
      { name: 'priority_level', type: 'INTEGER DEFAULT 0' }
    ];

    for (const col of portalColumns) {
      await addColumnIfNotExists('support_portals', col.name, col.type);
    }

    // Create distribution_history table
    await pool.query(`
      CREATE TABLE IF NOT EXISTS distribution_history (
        id SERIAL PRIMARY KEY,
        distribution_type VARCHAR(100) NOT NULL,
        portal_count INTEGER,
        ticket_count INTEGER,
        filters_applied TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_distribution_history_created ON distribution_history(created_at)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_distribution_history_type ON distribution_history(distribution_type)');

    // Create indexes for support_tickets
    await pool.query('CREATE INDEX IF NOT EXISTS idx_support_portals_slug ON support_portals(slug)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_support_tickets_portal_id ON support_tickets(portal_id)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_support_tickets_status ON support_tickets(status)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_support_tickets_created_at ON support_tickets(created_at)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_support_tickets_is_read ON support_tickets(is_read)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_support_tickets_is_read_created ON support_tickets(is_read, created_at DESC)');

    console.log('✅ Support portals table initialized');
  } catch (error) {
    console.error('❌ Failed to initialize support portals table:', error.message);
  }
}

async function initializeAbandonedCartsTable() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS abandoned_carts (
        id SERIAL PRIMARY KEY,
        checkout_id TEXT UNIQUE NOT NULL,
        customer_phone VARCHAR(20) NOT NULL,
        customer_name VARCHAR(255),
        customer_email VARCHAR(255),
        cart_items TEXT NOT NULL,
        total_amount DECIMAL(10,2),
        currency VARCHAR(10) DEFAULT 'INR',
        cart_url TEXT NOT NULL,
        status VARCHAR(50) DEFAULT 'pending',
        first_reminder_sent_at TIMESTAMP,
        second_reminder_sent_at TIMESTAMP,
        first_reminder_wamid TEXT,
        second_reminder_wamid TEXT,
        recovered_at TIMESTAMP,
        expired_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Schema-drift repair: the table was created before the wamid columns
    // existed in some environments (and the standalone SQL migration was never
    // applied), which made findByWamid() throw "column does not exist" on
    // every 131049 status webhook — so delivery_blocked was never set and the
    // cron kept re-messaging blocked numbers. ALTER runs every boot, same
    // pattern as the other addColumnIfNotExists calls in this file.
    await addColumnIfNotExists('abandoned_carts', 'first_reminder_wamid', 'TEXT');
    await addColumnIfNotExists('abandoned_carts', 'second_reminder_wamid', 'TEXT');

    // Create indexes for abandoned_carts
    await pool.query('CREATE INDEX IF NOT EXISTS idx_abandoned_carts_status ON abandoned_carts(status)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_abandoned_carts_customer_phone ON abandoned_carts(customer_phone)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_abandoned_carts_customer_email ON abandoned_carts(customer_email)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_abandoned_carts_created_at ON abandoned_carts(created_at)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_abandoned_carts_status_created ON abandoned_carts(status, created_at)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_abandoned_carts_checkout_id ON abandoned_carts(checkout_id)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_abandoned_carts_first_wamid ON abandoned_carts(first_reminder_wamid)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_abandoned_carts_second_wamid ON abandoned_carts(second_reminder_wamid)');

    console.log('✅ Abandoned carts table initialized');
  } catch (error) {
    console.error('❌ Failed to initialize abandoned carts table:', error.message);
  }
}

async function initializeShipmentsTable() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS shipments (
        id SERIAL PRIMARY KEY,
        order_id VARCHAR(100) NOT NULL,
        shopper_id TEXT,
        carrier VARCHAR(50) NOT NULL,
        carrier_shipment_id VARCHAR(100),
        carrier_order_id VARCHAR(100),
        awb VARCHAR(100),
        courier_name VARCHAR(100),
        status VARCHAR(50) DEFAULT 'created',
        payment_mode VARCHAR(20),
        cod_amount DECIMAL(10, 2) DEFAULT 0,
        weight_grams INTEGER,
        length_cm DECIMAL(6, 1),
        breadth_cm DECIMAL(6, 1),
        height_cm DECIMAL(6, 1),
        freight_charge DECIMAL(10, 2),
        label_url TEXT,
        manifest_url TEXT,
        invoice_url TEXT,
        pickup_date DATE,
        pickup_token VARCHAR(100),
        tracking_url TEXT,
        request_payload JSONB,
        response_payload JSONB,
        error_message TEXT,
        shipped_by VARCHAR(100),
        reship_of_shipment_id INTEGER,
        reship_reason TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Re-ship audit columns (added later — safe on existing tables)
    await pool.query('ALTER TABLE shipments ADD COLUMN IF NOT EXISTS reship_of_shipment_id INTEGER');
    await pool.query('ALTER TABLE shipments ADD COLUMN IF NOT EXISTS reship_reason TEXT');

    // Delivery timestamp — stamped when status sync marks a shipment/order
    // delivered (return/exchange window is measured from this, not order date)
    await pool.query('ALTER TABLE shipments ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMP');
    try {
      await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMP');
    } catch (e) { /* orders table provisioned by external schema — ignore */ }

    await pool.query('CREATE INDEX IF NOT EXISTS idx_shipments_order_id ON shipments(order_id)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_shipments_awb ON shipments(awb)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_shipments_status ON shipments(status)');
    // Idempotency guard: only one OPEN shipment per order. Terminal states
    // (cancelled/failed/delivered/rto/untrackable) release the slot so the
    // order can be re-shipped: replacement after delivery, forward-ship after
    // RTO or a lost parcel, retry after cancellation/failure.
    // The index is recreated under a new name because CREATE INDEX IF NOT
    // EXISTS never rewrites an existing predicate — the old definition kept
    // treating a lost (untrackable) shipment as open and blocked its own
    // replacement shipment.
    await pool.query('DROP INDEX IF EXISTS idx_shipments_active_order');
    try {
      await pool.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_shipments_open_order_v2
          ON shipments(order_id)
          WHERE status NOT IN ('cancelled', 'failed', 'delivered', 'rto', 'untrackable')
      `);
      await pool.query('DROP INDEX IF EXISTS idx_shipments_open_order');
    } catch (e) {
      // Keep the previous index if duplicate open rows block the new one.
      console.warn('⚠️ Could not widen idx_shipments_open_order_v2:', e.message);
    }

    console.log('✅ Shipments table initialized');
  } catch (error) {
    console.error('❌ Failed to initialize shipments table:', error.message);
  }
}

async function initializeShipmentBatchesTable() {
  try {
    // Batch records group bulk-ship operations: one batch = one "Ship Selected" run
    await pool.query(`
      CREATE TABLE IF NOT EXISTS shipment_batches (
        id SERIAL PRIMARY KEY,
        batch_number VARCHAR(50) UNIQUE NOT NULL,
        shipped_by VARCHAR(100) NOT NULL,
        carrier VARCHAR(50) NOT NULL,
        total_orders INTEGER DEFAULT 0,
        successful_count INTEGER DEFAULT 0,
        failed_count INTEGER DEFAULT 0,
        status VARCHAR(20) DEFAULT 'processing',
        package_defaults JSONB,
        manifest_url TEXT,
        notes TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        completed_at TIMESTAMP
      )
    `);

    await pool.query('ALTER TABLE shipment_batches ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP');
    await pool.query('ALTER TABLE shipment_batches ADD COLUMN IF NOT EXISTS custom_name VARCHAR(200)');

    await pool.query('CREATE INDEX IF NOT EXISTS idx_batches_created_at ON shipment_batches(created_at DESC)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_batches_shipped_by ON shipment_batches(shipped_by)');

    // Link shipments to their batch (nullable — single shipments have no batch)
    await pool.query('ALTER TABLE shipments ADD COLUMN IF NOT EXISTS batch_id INTEGER');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_shipments_batch_id ON shipments(batch_id)');

    console.log('✅ Shipment batches table initialized');
  } catch (error) {
    console.error('❌ Failed to initialize shipment batches table:', error.message);
  }
}

async function initializeHubOperatorsTable() {
  try {
    // Operator accounts for Shoppers Hub smart login (admin-created, role-scoped)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS hub_operators (
        id SERIAL PRIMARY KEY,
        username VARCHAR(100) UNIQUE NOT NULL,
        name VARCHAR(255),
        password_hash TEXT NOT NULL,
        permissions JSONB NOT NULL DEFAULT '[]',
        is_active BOOLEAN DEFAULT TRUE,
        last_login_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_hub_operators_username ON hub_operators(username)');

    // Single-session enforcement: only the login whose session id matches may
    // use the account. A new login overwrites this and instantly kills the old one.
    await addColumnIfNotExists('hub_operators', 'active_session_id', 'VARCHAR(64)');
    await addColumnIfNotExists('hub_operators', 'session_ip', 'VARCHAR(64)');
    await addColumnIfNotExists('hub_operators', 'session_started_at', 'TIMESTAMP');

    // Activity log: every operator action the admin wants to audit
    await pool.query(`
      CREATE TABLE IF NOT EXISTS hub_operator_activity (
        id SERIAL PRIMARY KEY,
        operator_id INTEGER,
        username VARCHAR(100),
        action VARCHAR(100) NOT NULL,
        detail TEXT,
        ip VARCHAR(64),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_hub_operator_activity_op_created ON hub_operator_activity(operator_id, created_at DESC)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_hub_operator_activity_created ON hub_operator_activity(created_at DESC)');

    console.log('✅ Hub operators tables initialized');
  } catch (error) {
    console.error('❌ Failed to initialize hub operators tables:', error.message);
  }
}

async function initializeAiTables() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS ai_pending_actions (
        id SERIAL PRIMARY KEY,
        actor VARCHAR(100) NOT NULL,
        tool_name VARCHAR(100) NOT NULL,
        tool_args JSONB,
        summary TEXT,
        status VARCHAR(20) DEFAULT 'pending',
        result JSONB,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        expires_at TIMESTAMP
      )
    `);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_ai_pending_actions_actor_status ON ai_pending_actions(actor, status)');

    await pool.query(`
      CREATE TABLE IF NOT EXISTS ai_chat_history (
        id SERIAL PRIMARY KEY,
        actor VARCHAR(100) NOT NULL,
        role VARCHAR(20) NOT NULL,
        content TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_ai_chat_history_actor_id ON ai_chat_history(actor, id DESC)');

    await pool.query(`
      CREATE TABLE IF NOT EXISTS ai_usage_log (
        id SERIAL PRIMARY KEY,
        actor VARCHAR(100) NOT NULL,
        kind VARCHAR(30) DEFAULT 'chat',
        model VARCHAR(100),
        prompt_tokens INTEGER DEFAULT 0,
        completion_tokens INTEGER DEFAULT 0,
        cost_usd DECIMAL(12, 6) DEFAULT 0,
        tool_calls TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_ai_usage_log_actor_created ON ai_usage_log(actor, created_at DESC)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_ai_usage_log_kind_created ON ai_usage_log(kind, created_at DESC)');

    // Learned replies: question → approved agent reply, reinforced over time.
    // Full-text searched ('simple' config) to inject few-shot examples into AI suggestions.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS ai_learned_replies (
        id SERIAL PRIMARY KEY,
        customer_question TEXT NOT NULL,
        agent_reply TEXT NOT NULL,
        customer_phone VARCHAR(20),
        uses INTEGER DEFAULT 1,
        resolved_boost INTEGER DEFAULT 0,
        pinned BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.query('ALTER TABLE ai_learned_replies ADD COLUMN IF NOT EXISTS resolved_boost INTEGER DEFAULT 0');
    await pool.query('ALTER TABLE ai_learned_replies ADD COLUMN IF NOT EXISTS pinned BOOLEAN DEFAULT FALSE');
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_ai_learned_replies_tsv ON ai_learned_replies
      USING GIN (to_tsvector('simple', customer_question || ' ' || agent_reply))`);

    // Optional semantic search: pgvector embedding column (Gemini gemini-embedding-001,
    // 768 dims). If the extension isn't available, full-text search still works.
    try {
      await pool.query('CREATE EXTENSION IF NOT EXISTS vector');
      await pool.query('ALTER TABLE ai_learned_replies ADD COLUMN IF NOT EXISTS embedding vector(768)');
      console.log('✅ pgvector enabled for AI learned replies');
    } catch (vectorError) {
      console.warn('⚠️ pgvector unavailable, AI learning falls back to full-text search:', vectorError.message);
    }

    // Seed SOP golden learned replies from Support Agent Workflow Framework
    try {
      const { seedSopLearnedReplies } = require('../services/ai/learning');
      await seedSopLearnedReplies();
    } catch (seedErr) {
      console.warn('⚠️ SOP seeding skipped:', seedErr.message);
    }

    console.log('✅ AI copilot tables initialized');
  } catch (error) {
    console.error('❌ Failed to initialize AI copilot tables:', error.message);
  }
}

// ── Widget Chat Tables ──
// Persists all website bot (testbot) conversations so admins can view,
// analyze token usage/cost, and track which sessions escalated to tickets.
async function initializeWidgetChatTables() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS widget_chats (
        id SERIAL PRIMARY KEY,
        session_id VARCHAR(100) NOT NULL,
        sender VARCHAR(10) NOT NULL,
        content TEXT NOT NULL,
        model VARCHAR(100),
        prompt_tokens INTEGER DEFAULT 0,
        completion_tokens INTEGER DEFAULT 0,
        cost_usd DECIMAL(10,6) DEFAULT 0,
        tool_calls INTEGER DEFAULT 0,
        suggested_action VARCHAR(30),
        ticket_id INTEGER,
        entities JSONB,
        rich_content JSONB,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_widget_chats_session ON widget_chats(session_id, created_at)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_widget_chats_created ON widget_chats(created_at DESC)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_widget_chats_ticket ON widget_chats(ticket_id) WHERE ticket_id IS NOT NULL');

    await pool.query(`
      CREATE TABLE IF NOT EXISTS widget_chat_sessions (
        id SERIAL PRIMARY KEY,
        session_id VARCHAR(100) UNIQUE NOT NULL,
        message_count INTEGER DEFAULT 0,
        ticket_id INTEGER,
        ticket_number VARCHAR(50),
        has_ticket BOOLEAN DEFAULT FALSE,
        total_prompt_tokens INTEGER DEFAULT 0,
        total_completion_tokens INTEGER DEFAULT 0,
        total_cost_usd DECIMAL(10,6) DEFAULT 0,
        last_message_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_wcs_created ON widget_chat_sessions(created_at DESC)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_wcs_has_ticket ON widget_chat_sessions(has_ticket)');

    // Support richer historical messages when the table already existed before this column.
    await pool.query('ALTER TABLE widget_chats ADD COLUMN IF NOT EXISTS rich_content JSONB');

    // Add context column for persisting customer entities (orderId, awb, etc.)
    await pool.query('ALTER TABLE widget_chat_sessions ADD COLUMN IF NOT EXISTS context JSONB');

    // Add visitor_id to link sessions from the same browser/device
    await pool.query('ALTER TABLE widget_chat_sessions ADD COLUMN IF NOT EXISTS visitor_id VARCHAR(100)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_wcs_visitor ON widget_chat_sessions(visitor_id) WHERE visitor_id IS NOT NULL');

    // Add admin_active flag — true when admin has taken over the conversation
    await pool.query('ALTER TABLE widget_chat_sessions ADD COLUMN IF NOT EXISTS admin_active BOOLEAN DEFAULT FALSE');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_wcs_admin_active ON widget_chat_sessions(admin_active) WHERE admin_active = TRUE');

    console.log('✅ Widget chat tables initialized');
  } catch (error) {
    console.error('❌ Failed to initialize widget chat tables:', error.message);
  }
}

// ── Support Media Pipeline Table ──
// One row per support image across website Help & Tickets, the internal
// Support Desk and the WhatsApp/Instagram portal. Tracks the full lifecycle
// (browser direct-upload → send → carrier receipts → seen → 45-day purge).
// Kept in sync with supabase_migration_support_media.sql.
async function initializeSupportMediaTable() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS support_media (
        id                SERIAL PRIMARY KEY,
        public_id         VARCHAR(300) NOT NULL UNIQUE,
        channel           VARCHAR(20) NOT NULL,
        ticket_ref        VARCHAR(100),
        direction         VARCHAR(10) NOT NULL,
        actor             VARCHAR(100),
        mime_type         VARCHAR(100),
        file_size         INTEGER,
        width             INTEGER,
        height            INTEGER,
        secure_url        TEXT,
        thumbnail_url     TEXT,
        upload_status     VARCHAR(30) DEFAULT 'pending',
        delivery_status   VARCHAR(30),
        wa_message_id     VARCHAR(200),
        thread_entry_idx  INTEGER,
        message_id        INTEGER,
        retention_due_at  TIMESTAMP,
        purged_at         TIMESTAMP,
        error_text        TEXT,
        created_at        TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at        TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Per-column self-heal for environments where the table predates any
    // added column (CREATE TABLE IF NOT EXISTS silently no-ops otherwise).
    await addColumnIfNotExists('support_media', 'delivery_status', 'VARCHAR(30)');
    await addColumnIfNotExists('support_media', 'wa_message_id', 'VARCHAR(200)');
    await addColumnIfNotExists('support_media', 'thread_entry_idx', 'INTEGER');
    await addColumnIfNotExists('support_media', 'message_id', 'INTEGER');
    await addColumnIfNotExists('support_media', 'retention_due_at', 'TIMESTAMP');
    await addColumnIfNotExists('support_media', 'purged_at', 'TIMESTAMP');
    await addColumnIfNotExists('support_media', 'error_text', 'TEXT');

    await pool.query('CREATE INDEX IF NOT EXISTS idx_media_ticket ON support_media(ticket_ref)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_media_public ON support_media(public_id)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_media_wa_msg ON support_media(wa_message_id) WHERE wa_message_id IS NOT NULL');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_media_retention ON support_media(retention_due_at) WHERE purged_at IS NULL');

    console.log('✅ Support media table initialized');
  } catch (error) {
    console.error('❌ Failed to initialize support media table:', error.message);
  }
}

// ── Manual Inventory Tracking Tables ──
// Tracks manually-managed inventory independent of Shopify. Bulk moves, customer
// sales, cancellation restocks, and Shopify workbench syncs all share this ledger.
async function initializeManualInventoryTables() {
  try {
    // Manual inventory: current stock levels per SKU
    await pool.query(`
      CREATE TABLE IF NOT EXISTS manual_inventory (
        id SERIAL PRIMARY KEY,
        product_name VARCHAR(255) NOT NULL,
        category VARCHAR(100),
        size VARCHAR(10) NOT NULL,
        sku_key VARCHAR(255) UNIQUE NOT NULL,
        quantity INTEGER DEFAULT 0,
        reorder_level INTEGER DEFAULT 0,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_manual_inventory_sku ON manual_inventory(sku_key)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_manual_inventory_product ON manual_inventory(product_name)');

    // Inventory adjustment history: logs every inventory-in/out action
    await pool.query(`
      CREATE TABLE IF NOT EXISTS inventory_adjustments (
        id SERIAL PRIMARY KEY,
        sku_key VARCHAR(255) NOT NULL,
        product_name VARCHAR(255) NOT NULL,
        size VARCHAR(10) NOT NULL,
        adjustment_type VARCHAR(20) NOT NULL,
        quantity_change INTEGER NOT NULL,
        quantity_before INTEGER NOT NULL DEFAULT 0,
        quantity_after INTEGER NOT NULL DEFAULT 0,
        reference VARCHAR(100),
        notes TEXT,
        performed_by VARCHAR(100),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_inv_adjustments_sku ON inventory_adjustments(sku_key, created_at DESC)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_inv_adjustments_type ON inventory_adjustments(adjustment_type, created_at DESC)');
    // One sale/restock entry per order and SKU. The transaction also takes an
    // order-level advisory lock; these indexes are the durable dedupe guard
    // across processes and webhook retries.
    await pool.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_inventory_adjustments_sale_order_sku
      ON inventory_adjustments(reference, sku_key)
      WHERE adjustment_type = 'sale'
    `);
    await pool.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_inventory_adjustments_restock_order_sku
      ON inventory_adjustments(reference, sku_key)
      WHERE adjustment_type = 'sale_restock'
    `);
    await pool.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_inventory_adjustments_rto_order_sku
      ON inventory_adjustments(reference, sku_key)
      WHERE adjustment_type = 'rto_restock'
    `);
    await pool.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_inventory_adjustments_return_event_sku
      ON inventory_adjustments(reference, sku_key)
      WHERE adjustment_type = 'return_restock'
    `);
    await pool.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_inventory_adjustments_exchange_return_sku
      ON inventory_adjustments(reference, sku_key)
      WHERE adjustment_type = 'exchange_restock'
    `);
    await pool.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_inventory_adjustments_exchange_sale_sku
      ON inventory_adjustments(reference, sku_key)
      WHERE adjustment_type = 'exchange_sale'
    `);

    // Shopify ⇄ Stock Room sync run audit (workbench pulls/pushes + bulk mirrors)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS shopify_inventory_sync_runs (
        id SERIAL PRIMARY KEY,
        direction VARCHAR(12) NOT NULL,
        mode VARCHAR(12),
        status VARCHAR(12) NOT NULL DEFAULT 'running',
        skus_total INTEGER DEFAULT 0,
        skus_applied INTEGER DEFAULT 0,
        skus_failed INTEGER DEFAULT 0,
        units_delta INTEGER DEFAULT 0,
        detail JSONB,
        reference VARCHAR(120),
        performed_by VARCHAR(100),
        started_at TIMESTAMP,
        finished_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_shopify_sync_runs_created ON shopify_inventory_sync_runs(id DESC)');

    console.log('✅ Manual inventory tables initialized');
  } catch (error) {
    console.error('❌ Failed to initialize manual inventory tables:', error.message);
  }
}

async function initializeExchangeDispatchTables() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS exchange_dispatch_batches (
      id BIGSERIAL PRIMARY KEY,
      batch_code VARCHAR(40) UNIQUE NOT NULL,
      custom_name VARCHAR(200),
      kind VARCHAR(12) NOT NULL CHECK (kind IN ('automatic', 'custom')),
      auto_key TEXT UNIQUE,
      created_by VARCHAR(100),
      revision INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS exchange_dispatches (
      id BIGSERIAL PRIMARY KEY,
      request_id VARCHAR(120) NOT NULL,
      booking_key VARCHAR(64) UNIQUE NOT NULL,
      identity VARCHAR(64) NOT NULL,
      snapshot JSONB NOT NULL,
      batch_id BIGINT REFERENCES exchange_dispatch_batches(id),
      manual_group BOOLEAN NOT NULL DEFAULT FALSE,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      revision INTEGER NOT NULL DEFAULT 1,
      label_state VARCHAR(12) NOT NULL DEFAULT 'unchecked',
      label_error TEXT,
      label_checked_at TIMESTAMPTZ,
      seen_scan VARCHAR(40),
      synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_exchange_dispatch_request ON exchange_dispatches(request_id);
    CREATE INDEX IF NOT EXISTS idx_exchange_dispatch_batch ON exchange_dispatches(batch_id);
    CREATE INDEX IF NOT EXISTS idx_exchange_dispatch_active ON exchange_dispatches(active, id DESC);
  `);
}

async function initializePerformanceIndexes() {
  try {
    // Enable pg_trgm extension for fast LIKE/ILIKE searches with leading wildcards
    await pool.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');

    // Indexes for messages table (chat/unread queries)
    await pool.query('CREATE INDEX IF NOT EXISTS idx_messages_type_created ON messages(message_type, created_at DESC)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_messages_phone_type ON messages(customer_phone, message_type)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_messages_created_at ON messages(created_at DESC)');
    
    // Composite index for store_shoppers (recent-confirmed and shoppers list queries)
    await pool.query('CREATE INDEX IF NOT EXISTS idx_store_shoppers_status_updated ON store_shoppers(status, updated_at DESC)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_store_shoppers_order_updated ON store_shoppers(order_id, updated_at DESC)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_store_shoppers_created_at ON store_shoppers(created_at DESC)');
    // Composite index for inventory intelligence (status + created_at for filtering; items_json fetched from heap)
    await pool.query('CREATE INDEX IF NOT EXISTS idx_store_shoppers_status_created ON store_shoppers(status, created_at DESC)');
    // Covering index for the inbox confirmation-analytics day×method aggregate
    // (confirmed rows only; confirmed_by resolved from the index, no heap fetch)
    await pool.query('CREATE INDEX IF NOT EXISTS idx_store_shoppers_confirmed_by ON store_shoppers(updated_at DESC, confirmed_by) WHERE status = \'confirmed\'');
    // Same partial scan for the per-operator breakdown added to the confirmation
    // analytics panel (day × operator aggregation on confirmed rows only)
    await pool.query('CREATE INDEX IF NOT EXISTS idx_store_shoppers_confirmed_operator ON store_shoppers(updated_at DESC, confirmed_by_operator) WHERE status = \'confirmed\'');
    
    // Index for orders table (JOIN operations)
    await pool.query('CREATE INDEX IF NOT EXISTS idx_orders_order_id ON orders(order_id)');
    // Composite index for order status filtering (used in inventory JOINs)
    await pool.query('CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status)');
    // Covering index for inventory intelligence JOINs — avoids heap lookups for status/awb/delivered_at
    await pool.query('CREATE INDEX IF NOT EXISTS idx_orders_status_oid_cover ON orders(status, order_id) INCLUDE (awb, delivered_at)');
    // Covering index for store_shoppers inventory queries (status + items_json + order_id)
    await pool.query('CREATE INDEX IF NOT EXISTS idx_ss_inv_cover ON store_shoppers(status, created_at DESC) INCLUDE (items_json, order_id)');
    
    // Index for message_reads (EXISTS subquery in unread queries)
    await pool.query('CREATE INDEX IF NOT EXISTS idx_message_reads_message_id ON message_reads(message_id)');

    // ── Returns & Exchanges: composite index for status + date filtering ──
    await pool.query('CREATE INDEX IF NOT EXISTS idx_returns_status_created ON returns(status, created_at DESC)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_exchanges_status_created ON exchanges(status, created_at DESC)');

    // ── zoho_bundle_map: simple index for full-scan reads (covering index not needed for small tables) ──
    await pool.query('CREATE INDEX IF NOT EXISTS idx_zoho_bundle_map_sku ON zoho_bundle_map(bundle_sku)');

    // ── Chat / messages: composite index for unread queries ──
    await pool.query('CREATE INDEX IF NOT EXISTS idx_messages_phone_type_created ON messages(customer_phone, message_type, created_at DESC)');

    // ── store_shoppers: composite for order_id dedup self-join ──
    await pool.query('CREATE INDEX IF NOT EXISTS idx_store_shoppers_orderid_updated ON store_shoppers(order_id, updated_at DESC)');
    // ── store_shoppers: composite for phone dedup (chat unread JOIN) ──
    await pool.query('CREATE INDEX IF NOT EXISTS idx_store_shoppers_phone_created ON store_shoppers(phone, created_at DESC)');

    // ── store_shoppers: status + order_id for the paginated count on the
    // shoppers list. Without it the planner used idx_ss_inv_cover (59MB because
    // it INCLUDEs items_json) and the count took 4.4s instead of ~140ms. ──
    await pool.query('CREATE INDEX IF NOT EXISTS idx_ss_status_order ON store_shoppers(status, order_id)');

    // ── store_shoppers: functional index on digits-only phone. customerContextService
    // matches phones via REGEXP_REPLACE, which no plain index can serve — the planner
    // walked the whole table by created_at and regexp-filtered all ~52k rows (2-6s per
    // customer-context rebuild, directly on the storefront Help tab's critical path).
    // EXPLAIN-verified: the CTE-shaped query Bitmap Index Scans this in ~3ms.
    // Built CONCURRENTLY (no write lock on the hot shoppers table), so it needs a
    // dedicated client and must never run inside a transaction.
    try {
      const idxClient = await pool.connect();
      try {
        await idxClient.query("CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ss_phone_digits ON store_shoppers (regexp_replace(COALESCE(phone, '')::text, '[^0-9]', '', 'g'))");
      } finally {
        idxClient.release();
      }
    } catch (idxErr) {
      console.warn('⚠️ idx_ss_phone_digits build skipped:', idxErr.message);
    }

    // ── shipments: sort key for the Shipped Orders list (was a full seq scan +
    // sort of 34k rows on every refresh: ~900ms) ──
    await pool.query('CREATE INDEX IF NOT EXISTS idx_shipments_created_at ON shipments(created_at DESC)');

    // ── pg_trgm GIN indexes for fast LIKE/ILIKE searches with leading wildcards ──
    // These fix the slow queries identified in production logs:
    // - 5.3s COUNT(DISTINCT order_id) with phone/name search → ~200ms
    // - 1.6s support_tickets customer_phone LIKE → ~100ms
    // - 1.3s store_shoppers phone LIKE → ~50ms
    await pool.query('CREATE INDEX IF NOT EXISTS idx_store_shoppers_phone_trgm ON store_shoppers USING gin (phone gin_trgm_ops)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_store_shoppers_name_trgm ON store_shoppers USING gin (name gin_trgm_ops)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_store_shoppers_order_id_trgm ON store_shoppers USING gin (order_id gin_trgm_ops)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_support_tickets_customer_phone_trgm ON support_tickets USING gin (customer_phone gin_trgm_ops)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_support_tickets_customer_name_trgm ON support_tickets USING gin (customer_name gin_trgm_ops)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_support_tickets_ticket_number_trgm ON support_tickets USING gin (ticket_number gin_trgm_ops)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_messages_customer_phone_trgm ON messages USING gin (customer_phone gin_trgm_ops)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_orders_customer_phone_trgm ON orders USING gin (customer_phone gin_trgm_ops)');

    // ── messages: no extra index for the unread-conversation scan. A partial
    // (customer_phone, created_at DESC) WHERE message_type='incoming' index was
    // measured against the live table: the planner kept using
    // idx_messages_type_created + an in-memory sort (253ms either way), so it was
    // dropped rather than left as write overhead. ──

    // ── Dead weight: this 63MB covering index was never scanned once in
    // production. idx_ss_inv_cover covers the same (status, created_at) prefix
    // for the inventory queries, so dropping it only removes write overhead. ──
    await pool.query('DROP INDEX IF EXISTS idx_store_shoppers_inv_intel');

    // ── Phase 1 optimization: covering indexes for slow queries identified in Nov 2026 logs ──
    // Widget chat polling: covers (session_id, id) range scans with all selected columns
    await pool.query('CREATE INDEX IF NOT EXISTS idx_widget_chats_session_id_cover ON widget_chats(session_id, id DESC) INCLUDE (sender, content, created_at)');
    
    // Support tickets: composite index for portal_id + created_at (most common filter pattern)
    await pool.query('CREATE INDEX IF NOT EXISTS idx_support_tickets_portal_created ON support_tickets(portal_id, created_at DESC)');
    
    // Store shoppers: covering index for order lookup queries
    await pool.query('CREATE INDEX IF NOT EXISTS idx_store_shoppers_phone_order_cover ON store_shoppers(phone, created_at DESC) INCLUDE (order_id, status, delivery_type, customer_message)');
    
    // Shipments: partial index for tracking URL lookups (only rows with tracking URLs)
    await pool.query('CREATE INDEX IF NOT EXISTS idx_shipments_awb_tracking_partial ON shipments(awb) WHERE tracking_url IS NOT NULL AND tracking_url <> \'\'');

    // ── Access-tab phone aggregates: normalized phone as an indexable expression ──
    // supportAccessService.normSql used to inline a CASE + REGEXP_REPLACE per
    // row, so every Access-tab load re-ran full heap scans (900ms–23s queries
    // in the Nov 23 logs). support_normalize_phone() is that exact mapping
    // (10 digits -> 91+10, leading 0 dropped, 0091 stripped), declared
    // IMMUTABLE because digit-stripping an ASCII pattern is deterministic.
    // The b-tree expression indexes below match it so the COUNT(DISTINCT ...) /GROUP BY scans
    // can run as index-only scans. Same DDL as migrate-add-phone-norm-indexes.js,
    // which builds the big ones CONCURRENTLY without blocking writes.
    await pool.query(`
      CREATE OR REPLACE FUNCTION support_normalize_phone(raw text)
      RETURNS text LANGUAGE sql IMMUTABLE AS $fn$
        SELECT CASE
          WHEN LENGTH(d) = 10 THEN '91' || d
          WHEN LENGTH(d) = 11 AND LEFT(d, 1) = '0' THEN '91' || SUBSTRING(d FROM 2)
          WHEN LENGTH(d) > 12 AND LEFT(d, 4) = '0091' THEN '91' || SUBSTRING(d FROM 5)
          ELSE d
        END
        FROM (SELECT REGEXP_REPLACE(COALESCE(raw, ''), '[^0-9]', '', 'g') AS d) q
      $fn$
    `);
    await pool.query(`
      CREATE INDEX IF NOT EXISTS idx_support_tickets_phone_norm
      ON support_tickets ((support_normalize_phone(customer_phone)))
      INCLUDE (status, priority, team, reason, sub, customer_name, created_at)
    `);
    await pool.query(`
      CREATE INDEX IF NOT EXISTS idx_support_order_cache_phone_norm
      ON support_order_cache ((support_normalize_phone(customer_phone)))
      INCLUDE (stage, placed_at, total, payment)
    `);
    await pool.query(`
      CREATE INDEX IF NOT EXISTS idx_store_shoppers_phone_norm
      ON store_shoppers ((support_normalize_phone(phone)))
      INCLUDE (name, created_at)
    `);

    console.log('✅ Performance indexes initialized');
  } catch (error) {
    console.error('❌ Failed to initialize performance indexes:', error.message);
  }
}

module.exports = {
  pool,
  poolStats,
  dbAdapter: new DatabaseAdapter(),
  testConnection,
  initializeDatabase
};
