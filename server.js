require('dotenv').config();
const express = require('express');
const rateLimit = require('express-rate-limit');
const compression = require('compression');
const helmet = require('helmet');
const cors = require('cors');
const path = require('path');
const axios = require('axios');
const { sharedHttpsAgent, sharedHttpAgent, reapIdleSockets } = require('./src/utils/httpAgent');
const { createAppLogger, installConsoleShim } = require('./src/utils/logger');

// Route ALL outbound axios traffic (Meta WhatsApp, Shiprocket, Delhivery,
// Ekart, Shopify, Zoho, AI providers) through the bounded shared agent.
// Node >= 19's keep-alive global agent parks idle TLS sockets forever and
// Render's NAT drops them silently — that native-memory leak is fixed by
// capping + reaping free sockets in httpAgent.js.
axios.defaults.httpsAgent = sharedHttpsAgent;
axios.defaults.httpAgent = sharedHttpAgent;

// Route every console.* call in this app through winston with central redaction
// (Phase 1 §A1): ~5,486 existing sites, none of them edited. Installed before
// the route/service requires below so their boot-time logs go through it too.
// dotenv ran on line 1, so LOG_LEVEL / LOG_QUIET / LOG_RAW are already live.
installConsoleShim(createAppLogger({ level: 'warn' }));

const messageHandler = require('./src/handlers/messageHandler');
const adminRoutes = require('./src/routes/adminRoutes');
const followUpService = require('./src/services/followUpService');
const { testConnection, initializeDatabase, dbAdapter, pool } = require('./src/database/db');
const { startCacheStatsLogging, getCacheStats } = require('./src/utils/cache');
const { createHealthRouter } = require('./src/routes/healthRoutes');

// Safety net: keep the process alive on stray async failures (e.g. pg
// connection timeouts inside cron jobs). Log full details for diagnosis.
process.on('unhandledRejection', (reason) => {
    console.error('⚠️ Unhandled promise rejection:', reason && reason.message ? reason.message : reason);
});
process.on('uncaughtException', (err) => {
    console.error('🔥 Uncaught exception (recovered):', err && err.stack ? err.stack : err);
});

const app = express();

// Trust proxy for Render deployment to fix express-rate-limit X-Forwarded-For error
app.set('trust proxy', 1);

// Set security HTTP headers
app.use(helmet());

// Apply compression middleware for response payload compression
app.use(compression());

// Monitor response sizes — override res.json to avoid double-serialization
// Hard limit: block responses over 5MB to prevent memory exhaustion
const MAX_RESPONSE_SIZE = 5 * 1024 * 1024; // 5MB
app.use((req, res, next) => {
    const originalJson = res.json.bind(res);
    res.json = (data) => {
        // Only serialize once — measure size from the serialized string,
        // then send it directly via res.send() to avoid Express re-serializing
        const serialized = JSON.stringify(data);
        const responseSize = serialized.length;
        const sizeKB = Math.round(responseSize / 1024);
        
        if (responseSize > MAX_RESPONSE_SIZE) {
            console.error(`🚨 BLOCKED RESPONSE: ${req.method} ${req.path} - ${sizeKB}KB exceeds 5MB limit`);
            // Small error response — safe to use originalJson
            return originalJson({ error: 'Response too large. Please use pagination or filters to reduce data size.' });
        }
        
        if (sizeKB > 500) {
            console.warn(`⚠️ LARGE RESPONSE: ${req.method} ${req.path} - ${sizeKB}KB`);
        }
        
        // Send pre-serialized string directly — avoids Express's internal JSON.stringify
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Content-Length', Buffer.byteLength(serialized));
        return res.send(serialized);
    };
    next();
});


// ── Liveness + readiness (Phase 1 §B1–B5) ───────────────────────────────────
// Registered BEFORE cors() and every rate limiter, on purpose:
//  · a rate-limited instance still has to be able to prove it is alive — that
//    is precisely when the probe matters most;
//  · /ready reports pool sizing, queue depth and memory headroom, so it must
//    not be readable from an arbitrary browser origin, and mounting ahead of
//    cors() means no Access-Control-Allow-Origin is ever emitted for it.
// The endpoint bodies are built from counters that already exist; polling
// /health allocates nothing and takes no database connection.
const MEMORY_LIMIT_MB = 512; // Render free-plan ceiling — also the watchdog's budget
app.use(createHealthRouter({
    version: require('./package.json').version,
    rssLimitMB: MEMORY_LIMIT_MB,
    getQueueStats
}));

// Apply generic rate limiter to all requests (adjust as needed)
const PORT = process.env.PORT || 3000;

// Middleware
app.use(cors({
    origin: '*',
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    // X-Customer-Phone: the storefront "Help & Tickets" tab identifies the signed-in
    // customer with this header (injected by Liquid), so preflight must allow it.
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Customer-Phone']
}));

// Rate Limiter for public/unauthenticated routes (2000 requests per 15 minutes per IP)
// NOTE: /api/admin is JWT-protected and exempted here because dashboard chat polling
// (every 8s) would exhaust a low limit in ~13 minutes, breaking manual sends.
const genericLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 2000, // limit each IP to 2000 requests per windowMs
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.path?.startsWith('/api/admin'),
  message: 'Too many requests, please try again later.'
});
app.use(genericLimiter);

// Dedicated higher limit for authenticated admin API (protected by JWT)
const adminLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 5000, // generous limit for active dashboard usage
  standardHeaders: true,
  legacyHeaders: false,
  message: 'Too many admin requests, please try again later.'
});
app.use('/api/admin', adminLimiter);

// More strict rate limiter for WhatsApp webhook POST route (500 requests per minute per IP)
// Adjusted for 1000+ orders/day with potential burst traffic from Shopify webhooks
const whatsappLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  max: 500, // limit each IP to 500 requests per windowMs (supports burst traffic)
  standardHeaders: true, 
  legacyHeaders: false,
  message: 'Too many webhook requests from this IP, please slow down.'
});
app.use('/webhook', whatsappLimiter);

// Custom middleware to capture raw body for Shopify webhook verification
app.use('/webhooks/shopify', express.raw({ type: '*/*' }));

// Raw body for GoKwik webhook HMAC verification (parsed after signature check)
app.use('/webhooks/gokwik', express.raw({ type: '*/*' }));

// Raw body for the Zoho middleware's Shopify notification webhooks ONLY —
// their HMAC check needs the exact bytes, and raw must run BEFORE the global
// JSON parser or req.body is already an Object and the check crashes with
// ERR_INVALID_ARG_TYPE. It is deliberately NOT mounted on the whole
// /webhooks/zoho prefix: the internal intake routes on that prefix
// (/exchange, /return, /manual-sync) destructure req.body directly, and a
// prefix-wide raw parser leaves it a Buffer — every field reads as undefined,
// they answer 200 "received" and then silently do nothing.
app.use('/webhooks/zoho/orders', express.raw({ type: '*/*' }));
app.use('/webhooks/zoho/refunds', express.raw({ type: '*/*' }));

// Regular JSON parsing for all other routes
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Shoppers Hub CSP override — must run before express.static below.
// The hub (migrated from the Shopify theme page) relies on inline event
// handlers and renders product images from Shopify's CDN, so relax only
// script-src-attr and img-src; every other helmet protection stays default.
app.use('/shoppers', helmet({
    contentSecurityPolicy: {
        directives: {
            'script-src-attr': ["'unsafe-inline'"],
            'img-src': ["'self'", 'data:', 'https:']
        }
    }
}));

// Admin dashboard CSP override — inline onclick handlers generated by JS
// via innerHTML, Google Fonts CSS, and inline styles all need relaxation.
// Applied to both /dashboard (static) and /admin (sendFile) since they
// serve the same markup.
const dashboardCsp = helmet({
    contentSecurityPolicy: {
        directives: {
            'default-src': ["'self'"],
            'script-src': ["'self'"],
            'script-src-attr': ["'unsafe-inline'"],
            'style-src': ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
            'font-src': ["'self'", 'https://fonts.gstatic.com'],
            'img-src': ["'self'", 'data:', 'https:'],
            'connect-src': ["'self'"]
        }
    }
});
app.use('/dashboard', dashboardCsp);
app.use('/admin', dashboardCsp);

// Support Desk CSP override — the desk renders its queue via innerHTML with
// inline handlers, and pulls product/proof images from Cloudinary + Shopify's
// CDN. Same relaxation as the admin dashboard, plus cloudinary/Shopify img hosts.
const deskCsp = helmet({
    contentSecurityPolicy: {
        directives: {
            'default-src': ["'self'"],
            'script-src': ["'self'"],
            'script-src-attr': ["'unsafe-inline'"],
            'style-src': ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
            'font-src': ["'self'", 'https://fonts.gstatic.com'],
            'img-src': ["'self'", 'data:', 'https:'],
            // Support images upload straight from the browser to the
            // dedicated Cloudinary account, so the desk needs to XHR it.
            'connect-src': ["'self'", 'https://api.cloudinary.com'],
            'frame-ancestors': ["'none'"]
        }
    }
});
app.use('/desk', deskCsp);

// Widget assets — allow cross-origin loading (e.g. Shopify storefront)
// Must run before express.static so headers are set before files are served.
app.use('/widget', helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    contentSecurityPolicy: false
}));

// Website support desk (separate agent dashboard for storefront tickets).
// Registered before express.static so /desk answers 200 instead of relying on
// the static middleware's redirect to /desk/.
app.get('/desk', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'desk', 'index.html'));
});

// Serve static files (admin dashboard)
// HTML must always revalidate so deploys ship fresh markup immediately;
// versioned assets (?v= busters) handle long-lived caching.
app.use(express.static(path.join(__dirname, 'public'), {
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
    }
}));

// Route / and /admin directly to the admin dashboard
app.get(['/', '/admin'], (req, res) => {
    res.redirect('/dashboard');
});

// Serve support portal
// CSP override so the portal can (a) upload support images directly from
// the browser to the dedicated Cloudinary account and (b) render them from
// res.cloudinary.com — neither host is in helmet's default 'self' policy.
app.use('/portal/support', helmet({
    contentSecurityPolicy: {
        directives: {
            'default-src': ["'self'"],
            'script-src': ["'self'", 'https://static.cloudflareinsights.com'],
            'script-src-attr': ["'unsafe-inline'"],
            'style-src': ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
            'font-src': ["'self'", 'https://fonts.gstatic.com'],
            'img-src': ["'self'", 'data:', 'blob:', 'https://res.cloudinary.com', 'https:'],
            'connect-src': ["'self'", 'https://api.cloudinary.com'],
            'frame-ancestors': ["'none'"]
        }
    }
}));
app.use('/portal/support', express.static(path.join(__dirname, 'public', 'portal', 'support')));

// Admin API routes
app.use('/api/admin', adminRoutes);

// Smart login — operator/team management routes (admin only)
const operatorRoutes = require('./src/routes/operatorRoutes');
app.use('/api/admin', operatorRoutes);

// OFFCOMFRT WMS Phase 1 — warehouse API (Inventory Control Tower upgrade).
// Inherits the /api/admin limiter and auth middleware from the mount point.
// Both feature flags ship OFF, so every write answers 503 WMS_LEDGER_DISABLED
// and the ledger stays empty until an admin deliberately switches it on.
const wmsRoutes = require('./src/routes/wmsRoutes');
app.use('/api/admin/wms', wmsRoutes);

// Support Portal Public API routes
const portalRoutes = require('./src/routes/portalRoutes');
app.use('/api/portal', portalRoutes);

// Internal/Public API routes
const apiRoutes = require('./src/routes/apiRoutes');
app.use('/api/internal', apiRoutes);

// Customer-facing support widget API routes
const widgetRoutes = require('./src/routes/widgetRoutes');
app.use('/api/widget', widgetRoutes);

// Payment and return webhook routes (specific paths to avoid conflict)
const paymentWebhookRoutes = require('./src/routes/paymentWebhookRoutes');
app.use(paymentWebhookRoutes);

// Shopify Webhooks (Abandoned Cart Recovery)
// Note: This route must receive the raw body from the middleware above for HMAC to work
const shopifyWebhookRoutes = require('./src/routes/shopifyWebhookRoutes');
app.use('/webhooks/shopify', shopifyWebhookRoutes);

// Shiprocket Checkout Webhooks (Abandoned Cart Recovery via SR Checkout)
// OffComfrt uses Shiprocket Checkout as the checkout page, so Shopify's native
// checkout/create & checkout/update webhooks never fire. These routes receive
// Shiprocket's own abandoned-cart events instead.
// Configure in: Shiprocket Dashboard → Solutions → Checkout → Webhooks
const shiprocketCheckoutWebhookRoutes = require('./src/routes/shiprocketCheckoutWebhookRoutes');
app.use('/webhooks/shiprocket', shiprocketCheckoutWebhookRoutes);

// GoKwik Webhooks (checkout partner — order/cart/status sync)
// GoKwik also creates the order in Shopify, so /webhooks/shopify/orders/create
// remains the fallback; dedup happens on order_id + shopper_confirmations.
// Register in GoKwik Dashboard: POST /webhooks/gokwik/events
const gokwikWebhookRoutes = require('./src/routes/gokwikWebhookRoutes');
app.use('/webhooks/gokwik', gokwikWebhookRoutes);

// Zoho Middleware — Shopify → Zoho sync (orders, returns, COD)
// Webhook routes receive raw body for HMAC verification
const zohoWebhookRoutes = require('./src/routes/zohoWebhookRoutes');
app.use('/webhooks/zoho', zohoWebhookRoutes);

// Zoho admin API routes (dashboard data, config, manual actions)
const zohoRoutes = require('./src/routes/zohoRoutes');
app.use('/api/admin/zoho', zohoRoutes);

// Website customer support — storefront "Help & Tickets" tab (phone-gated)
// and its agent desk. The desk router is mounted FIRST so /api/support/admin/*
// is never swallowed by the customer router's /api/support/* patterns.
const supportDeskRoutes = require('./src/routes/supportDeskRoutes');
app.use('/api/support/admin', supportDeskRoutes);

const supportRoutes = require('./src/routes/supportRoutes');
app.use('/api/support', supportRoutes);

// Website mirror of the WhatsApp post-purchase Confirm/Cancel/Edit flow —
// consumed by the Shopify order detail page (phone + order-number claim).
const orderConfirmationRoutes = require('./src/routes/orderConfirmationRoutes');
app.use('/api/order-confirmation', orderConfirmationRoutes);

// Instagram webhook rate limiter — DISABLED (Instagram bot turned off)
// Instagram Graph API allows ~500 calls/hour; 300/min per IP is generous
// for DM + comment traffic while protecting against burst floods.
// const instagramLimiter = rateLimit({
//   windowMs: 1 * 60 * 1000, // 1 minute
//   max: 300,
//   standardHeaders: true,
//   legacyHeaders: false,
//   message: 'Too many Instagram webhook requests, please slow down.'
// });
// app.use('/webhook/instagram', instagramLimiter);

// Instagram Messaging Webhook (Meta Instagram Login) — DISABLED
// Completely separate from the WhatsApp /webhook endpoint.
// const instagramWebhookRoutes = require('./src/routes/instagramWebhookRoutes');
// app.use(instagramWebhookRoutes);

// Cron Jobs
const abandonedCartCron = require('./src/services/abandonedCartCron');
const reengagementCron = require('./src/services/reengagementCron');
const shipmentSyncCron = require('./src/services/shipmentSyncCron');
const supportMediaRetentionCron = require('./src/services/supportMediaRetentionCron');
// WMS §22: hourly retention purge of expired packing footage (the only thing that
// can destroy evidence — §10.3 deliberately ships no delete endpoint).
const wmsVideoRetentionCron = require('./src/services/wms/videoRetentionCron');
const wmsJobsCron = require('./src/services/wms/wmsJobsCron');
// Cancelled Shopify orders → Zoho invoice voids. Shopify never subscribed
// orders/cancelled to /webhooks/zoho/orders/cancelled, so the webhook handler
// on its own voids nothing; this sweep is the feed that actually works.
const zohoCancelSweepCron = require('./src/services/zohoCancelSweepCron');
// Delivered COD orders → Zoho invoice payments. The live carrier hook fires
// once at the delivery transition and never looks again, so a rate limit or a
// not-yet-synced invoice left the order unpaid permanently. This sweep is the
// backstop that actually drains that backlog.
const zohoCodSweepCron = require('./src/services/zohoCodSweepCron');
// Retries credit-note applications the invoice refused at creation time.
const zohoCreditSweepCron = require('./src/services/zohoCreditSweepCron');

// Periodic duplicate invoice sweeper — runs every 15 min to catch any
// invoices created by the native Zoho ↔ Shopify integration
// Memory-efficient: only checks last 10 syncs, processes one at a time
if (process.env.ZOHO_ORG_ID) {
    const zohoService = require('./src/services/zohoService');
    const { dbAdapter } = require('./src/database/db');

    const sweepDuplicates = async () => {
        try {
            // Only check last 10 syncs (memory-efficient)
            const recent = await dbAdapter.query(
                `SELECT shopify_order_id, zoho_invoice_id FROM zoho_sync_log
                 WHERE status = 'synced' AND created_at > NOW() - INTERVAL '15 minutes'
                 ORDER BY created_at DESC LIMIT 10`
            );
            if (recent.length === 0) return;

            let removed = 0;
            // Process one at a time to minimize memory
            for (const sync of recent) {
                try {
                    const orderId = String(sync.shopify_order_id).replace(/^#/, '');
                    const allRefs = await zohoService.searchInvoice({ reference_number: orderId });
                    const dups = allRefs.filter(
                        inv => inv.invoice_id !== sync.zoho_invoice_id
                            && inv.status !== 'void' && inv.status !== 'deleted'
                    );
                    for (const dup of dups) {
                        try {
                            const pmts = await zohoService.getPayments(dup.invoice_id);
                            for (const p of pmts) {
                                try { await zohoService.deletePayment(p.payment_id); } catch (_) {}
                            }
                            if (dup.status !== 'void') await zohoService.voidInvoice(dup.invoice_id);
                            await zohoService.deleteInvoice(dup.invoice_id);
                            removed++;
                        } catch (_) {}
                    }
                } catch (_) {}
            }
            if (removed > 0) {
                console.log(`🧹 Zoho sweeper: removed ${removed} duplicate(s)`);
            }
        } catch (e) {
            console.warn(`⚠️ Zoho sweeper error: ${e.message}`);
        }
    };

    setInterval(sweepDuplicates, 15 * 60 * 1000).unref(); // 15 minutes
    console.log('🧹 Zoho duplicate sweeper started (15 min, 10 syncs/run)');
}

// WhatsApp webhook verification (Meta Cloud API)
app.get('/webhook', (req, res) => {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];

    if (mode && token) {
        if (mode === 'subscribe' && token === process.env.WHATSAPP_VERIFY_TOKEN) {
            console.log('✅ Webhook verified');
            res.status(200).send(challenge);
        } else {
            res.sendStatus(403);
        }
    }
});

// In-memory task queue with increased concurrency for 2000+ customers/day
const taskQueue = [];
let activeTasks = 0;
const MAX_CONCURRENT_TASKS = 25; // Increased to 25 for 2000 customers/day capacity
const MAX_QUEUE_SIZE = 1000; // NEW: Prevent unbounded queue growth

// /ready counters. Queue depth on its own is misleading: enqueueTask drops the
// oldest task once the queue is full and the watchdog empties it past 100
// items, so work gets lost while the depth still reads low. These only ever
// hold numbers, so they cost nothing to maintain.
const queueCounters = { enqueued: 0, processed: 0, drops: 0, watchdogClears: 0, clearedItems: 0 };

function getQueueStats() {
  return {
    queued: taskQueue.length,
    active: activeTasks,
    maxQueueSize: MAX_QUEUE_SIZE,
    maxConcurrent: MAX_CONCURRENT_TASKS,
    // Every worker busy AND work waiting: throughput has hit the ceiling.
    saturated: activeTasks >= MAX_CONCURRENT_TASKS && taskQueue.length > 0,
    enqueued: queueCounters.enqueued,
    processed: queueCounters.processed,
    drops: queueCounters.drops,
    watchdogClears: queueCounters.watchdogClears,
    clearedItems: queueCounters.clearedItems
  };
}

function processQueue() {
  if (!taskQueue.length || activeTasks >= MAX_CONCURRENT_TASKS) {
    return;
  }

  const task = taskQueue.shift();
  activeTasks++;

  setImmediate(async () => {
    try {
      await task();
    } catch (e) {
      console.error('Error in task:', e);
    } finally {
      queueCounters.processed++;
      activeTasks--;
      processQueue();
    }
  });

  processQueue();
}

function enqueueTask(task) {
  // NEW: Drop oldest task if queue is full to prevent memory buildup
  if (taskQueue.length >= MAX_QUEUE_SIZE) {
    queueCounters.drops++;
    console.warn(`⚠️ Task queue full (${MAX_QUEUE_SIZE}), dropping oldest task`);
    taskQueue.shift(); // Remove oldest
  }
  queueCounters.enqueued++;
  taskQueue.push(task);
  processQueue();
}

app.post('/webhook', (req, res) => {
  try {
    const body = req.body;

    if (body.object === 'whatsapp_business_account') {
      const entry = body.entry?.[0];
      const changes = entry?.changes?.[0];
      const value = changes?.value;
      const metadata = value?.metadata;

      // Handle status updates (delivered, read, sent, failed)
      if (value?.statuses && value.statuses.length > 0) {
        handleStatusUpdate(value.statuses);
        res.sendStatus(200);
        return;
      }

      // Debug logging — disabled to prevent unbounded file growth / memory pressure
      // if (value?.messages) { ... appendFileSync('debug_webhook.txt') ... }

      if (value?.messages && value.messages.length > 0) {
        const message = value.messages[0];
        const from = message.from;
        const senderName = value.contacts?.[0]?.profile?.name;

        let messageBody = null;
        let mediaAttachment = null;

        // 1. Check for interactive button/list replies
        if (message.interactive) {
          const interactiveData = message.interactive.button_reply || message.interactive.list_reply;
          if (interactiveData) {
            messageBody = handleButtonResponse(interactiveData.id);
          }
        } 
        // 2. Check for Quick Reply template button clicks
        else if (message.type === 'button' && message.button?.payload) {
          messageBody = handleButtonResponse(message.button.payload);
        }
        // 3. Media messages (image, video, document, audio, sticker)
        else if (['image', 'video', 'document', 'audio', 'sticker'].includes(message.type)) {
          const mediaType = message.type;
          const mediaObj = message[mediaType]; // e.g. message.image, message.video, etc.

          if (mediaObj && mediaObj.id) {
            console.log(`📎 Webhook media (${mediaType}) from ${from} [queued]`);
            res.sendStatus(200);

            // Process media asynchronously: download from Meta → upload to Supabase Storage
            enqueueTask(async () => {
              try {
                const mediaService = require('./src/services/mediaService');
                mediaAttachment = await mediaService.processIncomingMedia(mediaObj, mediaType);
                // Only pass caption text — never store "[image]" as message content
                const caption = mediaObj.caption || '';
                await messageHandler.processMessage(from, caption, senderName, mediaAttachment);
              } catch (mediaErr) {
                console.error(`❌ Media processing error from ${from}:`, mediaErr.message);
                // Don't store a text fallback — there's no attachment to display
                await messageHandler.processMessage(from, '', senderName, null);
              }
            });
            return; // Already sent 200
          }
        }
        // 4. Fallback to regular text
        else if (message.text?.body) {
          messageBody = message.text.body;
        }

        if (messageBody) {
          console.log(`📨 Webhook message from ${from}: "${messageBody}" [queued]`);
          
          // Respond to Meta immediately to prevent timeout/retry
          res.sendStatus(200);
          
          // Process message asynchronously
          enqueueTask(() => messageHandler.processMessage(from, messageBody, senderName));
        } else {
          res.sendStatus(200);
        }
      } else {
        // Empty messages array
        res.sendStatus(200);
      }
    } else {
      res.sendStatus(404);
    }
  } catch (error) {
    console.error('❌ Webhook processing error:', error);
    res.sendStatus(500);
  }
});

// Helper function to handle WhatsApp status updates (sent, delivered, read, failed)
async function handleStatusUpdate(statuses) {
  
  for (const status of statuses) {
    const waMessageId = status.id;
    const whatsappStatus = status.status; // sent, delivered, read, failed
    const recipientId = status.recipient_id; // Phone number of recipient
    const errors = status.errors; // Meta error details if failed
    
    // Map WhatsApp statuses to our DB statuses
    const statusMap = {
      'sent': 'sent',
      'delivered': 'delivered',
      'read': 'read',
      'failed': 'failed'
    };
    
    const dbStatus = statusMap[whatsappStatus];
    if (!dbStatus) continue;
    
    // Log failed messages with detailed error info
    if (whatsappStatus === 'failed' && errors?.length > 0) {
      console.error(`❌ [STATUS] Message FAILED to ${recipientId || 'unknown'} (wamid: ${waMessageId}):`);
      for (const err of errors) {
        console.error(`   Code: ${err.code}, Message: ${err.message}, Title: ${err.title || 'N/A'}`);
        // Common failure codes:
        // 131047: Rate limit hit
        // 131030: Recipient not in allowed list (test numbers)
        // 131049: Ecosystem engagement protection (spam prevention)
        // 131052: Media download error
        // 131013: Template parameter mismatch
        
        // Error 131049: Mark abandoned cart as delivery_blocked
        if (err.code === 131049) {
          try {
            const AbandonedCart = require('./src/models/AbandonedCart');
            const cart = await AbandonedCart.findByWamid(waMessageId);
            if (cart) {
              await AbandonedCart.updateStatus(cart.checkout_id, 'delivery_blocked', {
                updated_at: new Date().toISOString()
              });
              console.log(`🚫 Marked cart ${cart.checkout_id} as delivery_blocked (error 131049 - ecosystem engagement)`);
            }
          } catch (cartErr) {
            console.error(`[STATUS] Failed to update abandoned cart for wamid ${waMessageId}:`, cartErr.message);
          }
        }
      }
    }
    
    try {
      // Update the message status in the database using wa_message_id
      const result = await dbAdapter.run(
        `UPDATE messages SET status = ? WHERE wa_message_id = ?`,
        [dbStatus, waMessageId]
      );
      
      if (result.changes > 0) {
        console.log(`[STATUS] Message ${waMessageId} → ${dbStatus}`);
      }

      // Advance the support_media lifecycle for any outbound support image
      // sent under this wamid (monotonic: a late 'sent' never downgrades a
      // 'delivered'). Best-effort — never fail the webhook on it.
      try {
        const supportMediaService = require('./src/services/supportMediaService');
        await supportMediaService.applyDeliveryStatus(waMessageId, dbStatus);
      } catch (mediaErr) {
        console.error(`[STATUS] support_media update skipped for ${waMessageId}:`, mediaErr.message);
      }
      
      // Also update follow-up recipient status if applicable
      if (whatsappStatus === 'delivered' || whatsappStatus === 'read') {
        await followUpService.updateMessageStatus(waMessageId, whatsappStatus);
      }
    } catch (err) {
      console.error(`[STATUS] Failed to update status for ${waMessageId}:`, err.message);
    }
  }
}

// Helper function to convert button IDs to commands
function handleButtonResponse(buttonId) {
    const buttonMap = {
        // Main menu
        'track_order': 'status',
        'order_history': 'history',
        'menu_return': 'return',
        'menu_exchange': 'exchange',

        'menu_language': 'language',
        'menu_contact_support': 'menu_contact_support',
        // Legacy / help
        'get_help': 'help',
        'contact_support': 'help',
        // Language list rows
        'lang_1': 'lang_en',
        'lang_2': 'lang_hi',
        'lang_3': 'lang_ta',
        'lang_4': 'lang_te',
        'lang_5': 'lang_kn',
        'lang_6': 'lang_ml',

        // Shopper Hub responses
        'confirm_order': 'shop_confirm',
        'cancel_order': 'shop_cancel',
        'edit_order_details': 'shop_edit',

        // Human readable template buttons (Meta v4)
        'Confirm Order': 'shop_confirm',
        'Cancel Order': 'shop_cancel',
        'Edit Details': 'shop_edit',
        'Edit Details(Size, Add.)': 'shop_edit'  // Updated button text with size/add options
    };

    return buttonMap[buttonId] || buttonId;
}

// Health check lives in src/routes/healthRoutes.js — mounted near the top of
// this file, ahead of cors() and the rate limiters (Phase 1 §B1).

// Serve admin dashboard
app.get('/admin', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'dashboard', 'index.html'));
});

// Serve Shoppers Hub (migrated from the Shopify theme page)
app.get('/shoppers', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'shoppers', 'index.html'));
});

// Widget (testbot) page — CSP override for inline event handlers and external resources
app.use('/widget/testbot.html', helmet({
    contentSecurityPolicy: {
        directives: {
            'default-src': ["'self'"],
            'script-src': ["'self'", "'unsafe-inline'"],
            'script-src-attr': ["'unsafe-inline'"],
            'style-src': ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
            'font-src': ["'self'", 'https://fonts.gstatic.com'],
            'img-src': ["'self'", 'data:', 'https:' ],
            'connect-src': ["'self'", 'https://whatsappbot-4l4b.onrender.com']
        }
    }
}));

// Serve Widget page (testbot)
app.get('/testbot', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'widget', 'testbot.html'));
});

// ─── Tracking redirect: /track/:awb → carrier tracking URL ────────────────
// Used by the order_shipped_v2 WhatsApp template's "Track Your Order" button.
// Looks up the live tracking_url from the shipments table and 302-redirects.
app.get('/track/:awb', async (req, res) => {
    try {
        const { dbAdapter } = require('./src/database/db');
        const awb = req.params.awb;
        const rows = await dbAdapter.query(
            `SELECT tracking_url FROM shipments WHERE awb = ? AND tracking_url IS NOT NULL AND tracking_url <> '' ORDER BY created_at DESC LIMIT 1`,
            [awb]
        );
        if (rows && rows[0] && rows[0].tracking_url) {
            return res.redirect(302, rows[0].tracking_url);
        }
        // Fallback: no tracking URL found — redirect to the store
        return res.redirect(302, 'https://offcomfrt.in');
    } catch (err) {
        console.error('[TRACK] Redirect failed:', err.message);
        return res.redirect(302, 'https://offcomfrt.in');
    }
});

// 404 handler
app.use((req, res) => {
    res.status(404).json({ error: 'Not found' });
});

// Start server
async function startServer() {
    try {
        // Test database connection
        console.log('🔄 Testing database connection...');
        const dbConnected = await testConnection();

        if (!dbConnected) {
            console.error('❌ Database connection failed. Ensure SUPABASE_DB_URL is set correctly in .env');
            if (process.env.NODE_ENV === 'production') {
                process.exit(1);
            } else {
                console.warn('⚠️ Running in development mode without an active DB connection. DB features will require SUPABASE_DB_URL.');
            }
        }

        // Initialize database tables
        console.log('🔄 Initializing database...');
        await initializeDatabase();

        // One-time repair: shoppers stuck in 'edit_details' even though their order
        // was already shipped (late "Edit Details" clicks flipped them out of the
        // shipped bucket). Restore them to 'confirmed' so they show as shipped again.
        // The shop_edit / follow-up handlers now guard against this going forward.
        try {
            const { dbAdapter } = require('./src/database/db');
            const repair = await dbAdapter.run(
                `UPDATE store_shoppers s
                 SET status = 'confirmed', updated_at = ?
                 WHERE s.status = 'edit_details'
                   AND EXISTS (
                       SELECT 1 FROM orders o
                       WHERE o.order_id = s.order_id
                         AND (o.awb IS NOT NULL OR o.status = 'shipped')
                   )`,
                [new Date().toISOString()]
            );
            if (repair.changes > 0) {
                console.log(`🔧 Repaired ${repair.changes} shipped order(s) stuck in edit_details → restored to confirmed/shipped`);
            }
        } catch (err) {
            console.warn('⚠️ edit_details shipped-repair skipped (non-critical):', err.message);
        }

        // Cache statistics logging — disabled in production to avoid unnecessary allocations
        if (process.env.NODE_ENV !== 'production') {
            startCacheStatsLogging(5 * 60 * 1000);
        }

        // Warm up cache with frequently accessed data (optimized - skip slow message count)
        console.log('🔥 Warming up cache...');
        try {
            const Customer = require('./src/models/Customer');
            const Order = require('./src/models/Order');
            
            // Pre-load fast counts only (skip message count - too slow on large tables)
            await Promise.all([
                Customer.getCount(),
                Order.getCount()
            ]);
            console.log('✅ Cache warmed up successfully');
        } catch (error) {
            console.warn('⚠️ Cache warm-up failed (non-critical):', error.message);
        }

        // Start Cron Jobs
        abandonedCartCron.init();
        reengagementCron.init();
        shipmentSyncCron.init();
        // Deletes support images from the dedicated Cloudinary account 45
        // days after a ticket is finally closed. No-ops if creds are absent.
        supportMediaRetentionCron.init();
        // WMS video retention: hourly, expired-only, legal hold always wins.
        wmsVideoRetentionCron.init();
        // The rest of the plan's §22 schedule: nightly reconcile, the mirror tick,
        // the idle-session sweep, the PO date check, stalled-upload detection and the
        // daily label queue. Each one no-ops quietly until its tables exist, and the
        // manual_inventory mirror additionally needs BOTH write flags on, so this is
        // inert on a database that has not been cut over.
        wmsJobsCron.init();
        // Gated on the variable zohoService actually reads (ZOHO_ORGANIZATION_ID).
        // Not ZOHO_ORG_ID — that one is set nowhere, which is why the duplicate
        // sweeper above has never fired in production.
        if (process.env.ZOHO_ORGANIZATION_ID) zohoCancelSweepCron.init();
        if (process.env.ZOHO_ORGANIZATION_ID) zohoCodSweepCron.init();
        if (process.env.ZOHO_ORGANIZATION_ID) zohoCreditSweepCron.init();

        // Keep the Inventory Control Tower's snapshot cached so the hub view opens
        // instantly. A cold rebuild detoasts ~20MB of items_json and can take 5–16s
        // on a fresh pooler cache, so it must not collide with post-deploy portal
        // traffic. Delay the first attempt and leave at least four pool slots free.
        let inventoryWarmInFlight = null;
        const warmInventoryTower = () => {
            if (inventoryWarmInFlight) return inventoryWarmInFlight;
            const inUse = Math.max(0, (pool.totalCount || 0) - (pool.idleCount || 0));
            const peakInventoryClients = 3;
            const reservedPoolSlots = 4;
            const maxPoolClients = pool.options.max || 10;
            if ((pool.waitingCount || 0) > 0
                || inUse + peakInventoryClients > maxPoolClients - reservedPoolSlots) {
                return Promise.resolve();
            }
            inventoryWarmInFlight = (async () => {
                try {
                    const jwt = require('jsonwebtoken');
                    const { adminCredentialFingerprint } = require('./src/middleware/auth');
                    const token = jwt.sign(
                        { username: 'cache-warm', role: 'admin', credFp: adminCredentialFingerprint() },
                        process.env.JWT_SECRET,
                        { expiresIn: '60s' }
                    );
                    const port = process.env.PORT || 3000;
                    const res = await fetch(`http://localhost:${port}/api/admin/inventory?window=90`, {
                        headers: { Authorization: `Bearer ${token}` }
                    });
                    // Drain the response body so the socket can be reused / reaped
                    await res.arrayBuffer().catch(() => {});
                    // The route rechecks pool headroom after catalog work; a 503 means
                    // this attempt was safely deferred and the next interval will retry.
                    if (res.status === 503) return;
                    if (!res.ok) throw new Error(`HTTP ${res.status}`);
                    console.log('✅ Inventory tower cache warmed');
                } catch (error) {
                    console.warn('⚠️ Inventory tower warm-up failed (non-critical):', error.message);
                }
            })().finally(() => { inventoryWarmInFlight = null; });
            return inventoryWarmInFlight;
        };
        setTimeout(warmInventoryTower, 45000);
        setInterval(warmInventoryTower, 150000); // repopulate the 1-hour snapshot if it was purged

        // ── Unified memory watchdog ─────────────────────────────────────
        // One adaptive 120s timer replaces the previous stack of overlapping
        // intervals (queue check, 2-min memory monitor, 2-min pg cleanup,
        // 60s native monitor, 30/10-min cache purges, 5-min settings purge).
        // Every tick: reap idle TLS sockets + drain idle pg clients — the
        // two native-memory growers. Every tick also prunes expired cache
        // entries (proactive, not just on pressure). Pressure responses
        // scale with RSS so we act well before Render's 512MB OOM limit.
        //
        // Requires hoisted outside the interval to avoid repeated module
        // resolution on every tick (Node caches modules but still pays the
        // lookup cost + closure allocation each time).
        const { pool } = require('./src/database/db');
        const { invalidateCache, purgeAllExpired } = require('./src/utils/cache');
        const SettingsModel = require('./src/models/Settings');
        const followUpService = require('./src/services/followUpService');
        const shiprocketService = require('./src/services/shiprocketService');
        // zohoItemResolver's item cache is process-wide but bounded (LRU cap 300,
        // 10 min TTL), so it needs no pressure-time sweep.

        let watchdogTick = 0;
        setInterval(() => {
            try {
                watchdogTick++;
                const every5 = watchdogTick % 5 === 0;

                // 1. Reap half-dead idle HTTPS sockets (native TLS buffers)
                const reaped = reapIdleSockets();
                if (reaped > 0) console.log(`[MEMORY] Reaped ${reaped} idle TLS socket(s)`);

                // 2. Drain idle pg connections above the one-session warm minimum
                if ((pool.idleCount || 0) > 1) {
                    const closed = pool.endIdleClients();
                    if (closed > 0) console.log(`[MEMORY] Closed ${closed} idle pg connection(s) (total=${pool.totalCount})`);
                }

                // 3. Stuck task queue safety valve
                if (taskQueue.length > 100) {
                    queueCounters.watchdogClears++;
                    queueCounters.clearedItems += taskQueue.length;
                    console.warn(`[QUEUE] Task queue has ${taskQueue.length} items, clearing to prevent memory buildup`);
                    taskQueue.length = 0;
                }

                // 4. Proactive housekeeping EVERY tick: expired cache + settings purge
                //    (was every 5th tick / 10 min — too slow for a steady leak)
                const purged = purgeAllExpired();
                if (purged > 0) console.log(`[MEMORY] Purged ${purged} expired cache entrie(s)`);
                try { SettingsModel.clearOldCache(); } catch (e) { /* ignore */ }

                // 5. Memory pressure response (scaled by RSS)
                const used = process.memoryUsage();
                const memoryMB = Math.round(used.rss / 1024 / 1024);
                const heapMB = Math.round(used.heapUsed / 1024 / 1024);
                const limitMB = MEMORY_LIMIT_MB;
                const usagePercent = Math.round((memoryMB / limitMB) * 100);

                if (every5) {
                    console.log(`[MEMORY] RSS: ${memoryMB}MB | Heap: ${heapMB}MB | ${usagePercent}% of ${limitMB}MB`);
                }

                // High: clear caches + GC to reclaim headroom (lowered from
                // 300MB → 250MB — native TLS buffers accumulate steadily and
                // we want to act well before the 400MB danger zone)
                if (memoryMB > 250) {
                    console.warn(`⚠️ MEMORY HIGH (${memoryMB}MB > 250MB) — running GC + cache cleanup...`);
                    invalidateCache();
                    purgeAllExpired();
                    try { SettingsModel._cache.clear(); } catch (e) { /* ignore */ }

                    // Clear followUpService Maps (timeout handles can leak)
                    try {
                        for (const [id, timeoutId] of followUpService.activeQueues.entries()) {
                            clearTimeout(timeoutId);
                            followUpService.activeQueues.delete(id);
                        }
                        followUpService.isProcessing.clear();
                    } catch (e) { /* ignore */ }

                    try { shiprocketService.orderCache.clear(); } catch (e) { /* ignore */ }

                    // The Zoho item cache is bounded (see above); invalidate the
                    // LRU query caches that feed everything else.
                    try {
                        invalidateCache('queries');
                    } catch (e) { /* ignore */ }

                    if (typeof global.gc === 'function') {
                        global.gc();
                        console.log(`[MEMORY] GC done. Heap now: ${Math.round(process.memoryUsage().heapUsed / 1024 / 1024)}MB`);
                    } else {
                        console.log(`[MEMORY] Cache cleanup done. Heap: ${heapMB}MB (GC not available)`);
                    }
                }

                // Critical: last-resort sweep before OOM kill
                if (usagePercent > 80) {
                    console.error(`🔥 CRITICAL RSS: ${memoryMB}MB / ${limitMB}MB (${usagePercent}%) — risk of OOM kill`);
                    if (typeof global.gc === 'function') global.gc();
                    try {
                        invalidateCache();
                        taskQueue.length = 0;
                    } catch (e) { /* ignore */ }
                    try {
                        const closed = pool.endIdleClients(0);
                        if (closed > 0) console.log(`[MEMORY] Emergency: closed ${closed} idle pg connection(s)`);
                    } catch (e) { /* ignore */ }
                }
            } catch (e) {
                // The watchdog must never take the server down with it
                console.error('[WATCHDOG] tick failed:', e.message);
            }
        }, 120 * 1000);

        // Start Express server
        app.listen(PORT, () => {
            console.log('');
            console.log('🚀 WhatsApp Order Bot Server Started!');
            console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
            console.log(`📡 Server running on port ${PORT}`);
            console.log(`🌐 Webhook URL: ${process.env.WEBHOOK_URL || `http://localhost:${PORT}`}/webhook`);
            // console.log(`📸 IG Webhook: ${process.env.APP_URL || `http://localhost:${PORT}`}/webhook/instagram`); // Instagram bot disabled
            console.log(`👨‍💼 Admin Dashboard: http://localhost:${PORT}/admin`);
            console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
            console.log('');
        });
    } catch (error) {
        console.error('❌ Failed to start server!');
        console.error('Error Details:', error.message);
        if (error.stack) console.error('Stack Trace:', error.stack);
        
        // Specific checks for common failures
        if (error.message.includes('WHATSAPP_')) {
            console.error('ℹ️ Hint: Check your WhatsApp Meta API environment variables.');
        }
        if (error.message.includes('TURSO_') || error.message.includes('SUPABASE_')) {
            console.error('ℹ️ Hint: Check your Supabase PostgreSQL database credentials (SUPABASE_DB_URL).');
        }
        
        process.exit(1);
    }
}

// Handle graceful shutdown
process.on('SIGTERM', () => {
    console.log('SIGTERM signal received: closing HTTP server');
    process.exit(0);
});

process.on('SIGINT', () => {
    console.log('SIGINT signal received: closing HTTP server');
    process.exit(0);
});

// Start the server
startServer();
