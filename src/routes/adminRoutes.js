const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const { verifyToken, requirePermission, permissionGate, logOperatorActivity, adminCredentialFingerprint } = require('../middleware/auth');
const Customer = require('../models/Customer');
const Order = require('../models/Order');
const Settings = require('../models/Settings');
const broadcastService = require('../services/broadcastService');
const followUpService = require('../services/followUpService');
const whatsappService = require('../services/whatsappService');
const { dbAdapter, pool } = require('../database/db');
const cloudinaryService = require('../services/cloudinaryService');
const igCommentService = require('../services/igCommentService');
const shipmentExportService = require('../services/shipmentExportService');
const { toIST, formatDateForExport, fromISTtoUTC } = require('../utils/timezone');

// Multer config: disk storage (avoids holding files in RAM)
const mediaUploadDir = require('os').tmpdir() + '/whatsapp-media-uploads';
require('fs').mkdirSync(mediaUploadDir, { recursive: true });
const uploadMedia = multer({
    storage: multer.diskStorage({
        dest: mediaUploadDir,
        filename: (req, file, cb) => cb(null, `admin_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`)
    }),
    limits: { fileSize: 25 * 1024 * 1024 }
});
const { invalidateCache: clearAllCaches, caches, getCacheStats, getCached, setCache } = require('../utils/cache');
const { getPhoneVariations } = require('../utils/validators');

// In-memory store for last known portal passwords (so admin can view them)
const portalPasswords = new Map();

// Lazy-load multer to save ~3-5MB at startup — only needed for file upload endpoints
let _upload = null;
function getUpload() {
  if (!_upload) {
    const multer = require('multer');
    _upload = multer({
        storage: multer.diskStorage({
            dest: mediaUploadDir,
            filename: (req, file, cb) => cb(null, `lazy_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`)
        })
    });
  }
  return _upload;
}

// Lazy-load xlsx (saves ~30-50MB at startup) — only loaded when export/import is triggered
let _xlsx = null;
function getXlsx() {
  if (!_xlsx) _xlsx = require('xlsx');
  return _xlsx;
}

// Advanced caching system imported from utils/cache
// Using LRU cache with TTL for better performance

// Targeted cache invalidation — only clear what's actually affected
function invalidateCache(target = null) {
  if (target && caches[target]) {
    caches[target].clear();
    console.log(`🗑️ Cache invalidated: ${target}`);
  } else {
    clearAllCaches(); // Fallback: clear all
    console.log('🗑️ All caches invalidated');
  }
}

// Admin login
router.post('/login', async (req, res) => {
    try {
        const { username, password } = req.body;

        // Check credentials (in production, hash password and store in DB)
        if (username === process.env.ADMIN_USERNAME && password === process.env.ADMIN_PASSWORD) {
            // Generate JWT token — credFp ties the session to the current
            // ADMIN_PASSWORD so changing it on Render instantly logs everyone out
            const token = jwt.sign(
                { username, role: 'admin', credFp: adminCredentialFingerprint() },
                process.env.JWT_SECRET,
                { expiresIn: '24h' }
            );

            res.json({
                success: true,
                token,
                username
            });
        } else {
            res.status(401).json({ error: 'Invalid credentials' });
        }
    } catch (error) {
        console.error('Login error:', error);
        res.status(500).json({ error: 'Server error' });
    }
});

// SMART LOGIN: route-level permission gate for operators.
// Master admin passes everything; operators are checked against the
// page/function permissions embedded in their JWT (see ROUTE_PERMISSIONS).
router.use(permissionGate);

// Exchange dispatches are an isolated read-only carrier bridge, with local batch organization.
const exchangeDispatchService = require('../services/exchangeDispatchService');
const exchangeHandler = fn => async (req, res) => {
    try { await fn(req, res); }
    catch (err) {
        if (!res.headersSent && !res.destroyed) res.status(err.status || 500).json({ success: false, error: err.status ? err.message : 'Exchange dispatch operation failed' });
    }
};
router.get('/shipping/exchanges', requirePermission('shipped'), exchangeHandler(async (req, res) => {
    res.json({ success: true, ...await exchangeDispatchService.list(req.query) });
}));
router.get('/shipping/exchanges/dispatches/:id', requirePermission('shipped'), exchangeHandler(async (req, res) => {
    res.json({ success: true, dispatch: await exchangeDispatchService.detail(req.params.id) });
}));
router.post('/shipping/exchanges/sync', requirePermission('shipped'), requirePermission('ship_orders'), exchangeHandler(async (req, res) => {
    const source = await exchangeDispatchService.sync({ force: req.body?.force === true });
    logOperatorActivity(req, 'exchange_sync', source.connected ? 'Exchange source refreshed' : 'Exchange source unavailable');
    res.json({ success: true, source });
}));
router.post('/shipping/exchanges/batches/:action', requirePermission('shipped'), requirePermission('ship_orders'), exchangeHandler(async (req, res) => {
    const result = await exchangeDispatchService.mutate(req.params.action, req.body || {}, req.admin.username || 'admin');
    logOperatorActivity(req, 'exchange_batch', `${req.params.action}: ${result.batchId || 'split'}`);
    res.json({ success: true, ...result });
}));
for (const format of ['labels', 'manifest']) {
    router.post(`/shipping/exchanges/${format}/download`, requirePermission('shipped'), requirePermission('ship_orders'), exchangeHandler(async (req, res) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(Object.assign(new Error('Exchange export timed out; split the batch and retry'), { status: 504 })), 180000);
        const stop = () => { if (!res.writableEnded) controller.abort(); };
        res.on('close', stop);
        try {
            const result = await exchangeDispatchService[format === 'labels' ? 'download' : 'manifest'](req.body || {}, controller.signal);
            controller.signal.throwIfAborted();
            if (result.error) return res.status(result.status || 502).json({ success: false, ...result });
            res.set({
                'Content-Type': result.contentType,
                'Content-Disposition': `attachment; filename="${result.fileName}"`,
                'Cache-Control': 'no-store',
                'X-Label-Count': String(result.labelCount || 0),
                'X-Missing-Labels': String(result.missingCount || 0),
                'X-Label-Warnings': String(result.warnings?.length || 0)
            });
            logOperatorActivity(req, 'exchange_export', `${format}: ${result.labelCount} generated; ${result.missingCount} missing`);
            res.send(result.pdfBuffer || result.zipBuffer);
        } catch (error) {
            throw controller.signal.aborted ? controller.signal.reason : error;
        } finally { clearTimeout(timer); res.off('close', stop); }
    }));
}

// Get dashboard statistics
router.get('/stats', verifyToken, async (req, res) => {
    try {
        // Check cache first
        const cacheKey = 'dashboard_stats';
        const cached = getCached(cacheKey);
        if (cached) {
            return res.json(cached);
        }

        const [customerCount, orderCount, messagesCount] = await Promise.all([
            Customer.getCount(),
            Order.getCount(),
            getMessageCount()
        ]);

        const activeToday = await getActiveTodayCount();
        const customersGrowth = await calculateGrowth('customers');
        const ordersGrowth = await calculateGrowth('orders');
        const messagesGrowth = await calculateGrowth('messages');

        const response = {
            success: true,
            stats: {
                totalCustomers: customerCount,
                totalOrders: orderCount,
                totalMessages: messagesCount,
                activeToday,
                customersGrowth,
                ordersGrowth,
                messagesGrowth,
                activeGrowth: 0
            }
        };

        // Cache the response for 3 minutes
        setCache(cacheKey, response, 'stats', 3 * 60 * 1000);
        res.json(response);
    } catch (error) {
        console.error('Stats error:', error);
        res.status(500).json({ error: 'Failed to fetch statistics' });
    }
});

// Get recent activity
router.get('/activity/recent', verifyToken, async (req, res) => {
    try {
        let activity = [];
        const recentMessages = await dbAdapter.query('SELECT * FROM messages ORDER BY created_at DESC LIMIT 10');
        activity = (recentMessages || []).map(msg => ({
            title: `Message from ${msg.customer_phone}`,
            description: msg.message_content.substring(0, 50) + '...',
            created_at: msg.created_at
        }));
        res.json({ success: true, activity });
    } catch (error) {
        console.error('Activity error:', error);
        res.status(500).json({ error: 'Failed to fetch activity' });
    }
});

// Get analytics charts data
router.get('/analytics/charts', verifyToken, async (req, res) => {
    try {
        // Check cache first
        const cached = getCached('charts');
        if (cached) {
            return res.json(cached);
        }

        const messageVolume = await getMessageVolume();
        const orderStatus = await getOrderStatusDistribution();

        const response = {
            success: true,
            messageVolume,
            orderStatus
        };

        // Cache the response
        setCache('charts', response);
        res.json(response);
    } catch (error) {
        console.error('Charts error:', error);
        res.status(500).json({ error: 'Failed to fetch charts' });
    }
});

// Get detailed analytics
router.get('/analytics/detailed', verifyToken, async (req, res) => {
    try {
        const faqData = {
            labels: ['Returns', 'Shipping', 'Payment', 'Sizing', 'Tracking'],
            values: [45, 38, 32, 28, 25]
        };
        const growthData = await getCustomerGrowth();
        res.json({
            success: true,
            faqData,
            growthData
        });
    } catch (error) {
        console.error('Detailed analytics error:', error);
        res.status(500).json({ error: 'Failed to fetch analytics' });
    }
});

// Get all customers with stats (and optional segment filtering)
router.get('/customers', verifyToken, async (req, res) => {
    try {
        const { limit = 100, offset = 0, segment } = req.query;
        let formattedCustomers = [];

        // Check cache first (only for unfiltered queries)
        const cacheKey = `customers:${limit}:${offset}:${segment || 'all'}`;
        if (!segment || segment === 'all') {
            const cached = getCached(cacheKey);
            if (cached) {
                return res.json(cached);
            }
        }

        // Build segment filter condition
        let segmentCondition = '';
        let segmentParams = [];

        if (segment && segment !== 'all') {
            if (segment === 'active') { // 7d messages
                const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
                segmentCondition = `WHERE phone IN (SELECT DISTINCT customer_phone FROM messages WHERE created_at >= ?)`;
                segmentParams.push(sevenDaysAgo);
            } else if (segment === 'recent') { // 30d orders
                const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
                segmentCondition = `WHERE phone IN (SELECT DISTINCT customer_phone FROM orders WHERE created_at >= ?)`;
                segmentParams.push(thirtyDaysAgo);
            } else if (segment === 'first_time') { // exactly 1 order
                segmentCondition = `WHERE order_count = 1`;
            } else if (segment === 'second_time') { // exactly 2 orders
                segmentCondition = `WHERE order_count = 2`;
            } else if (segment === 'loyal') { // 3 to 4 orders
                segmentCondition = `WHERE order_count BETWEEN 3 AND 4`;
            } else if (segment === 'vip') { // 5+ orders
                segmentCondition = `WHERE order_count >= 5`;
            } else if (segment === 'inactive') { // no orders in 60d
                const sixtyDaysAgo = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString();
                segmentCondition = `
                    WHERE phone NOT IN (
                        SELECT customer_phone FROM orders 
                        WHERE created_at >= ? AND customer_phone IS NOT NULL
                    )
                    AND created_at < ?
                `;
                segmentParams.push(sixtyDaysAgo, sixtyDaysAgo);
            }
        }

        const countSql = `SELECT COUNT(*) as total FROM customers ${segmentCondition}`;
        const countRes = await dbAdapter.query(countSql, segmentParams);
        const total = countRes[0]?.total || 0;

        // Optimized query using LEFT JOIN instead of correlated subquery
        const sql = `
            SELECT c.*, 
                COALESCE(m.message_count, 0) as message_count
            FROM customers c
            LEFT JOIN (
                SELECT customer_phone, COUNT(*) as message_count 
                FROM messages 
                GROUP BY customer_phone
            ) m ON c.phone = m.customer_phone
            ${segmentCondition}
            ORDER BY c.updated_at DESC
            LIMIT ? OFFSET ?
        `;
        formattedCustomers = await dbAdapter.query(sql, [...segmentParams, parseInt(limit), parseInt(offset)]);

        const response = {
            success: true,
            customers: formattedCustomers,
            total,
            page: Math.floor(offset / limit) + 1,
            limit: parseInt(limit)
        };

        // Cache the response (only for unfiltered queries)
        if (!segment || segment === 'all') {
            setCache(cacheKey, response, 'queries', 2 * 60 * 1000); // 2 minutes TTL
        }

        res.json(response);
    } catch (error) {
        console.error('Customers error:', error);
        res.status(500).json({ error: 'Failed to fetch customers' });
    }
});

// Get customer details
router.get('/customers/:phone/details', verifyToken, async (req, res) => {
    try {
        const { phone } = req.params;
        let customerData = null;

        // Use phone variations to match any format
        const phoneVariations = getPhoneVariations(phone);
        const customers = await dbAdapter.query(
            'SELECT * FROM customers WHERE phone = ANY(?) LIMIT 1',
            [phoneVariations]
        );
        if (!customers || customers.length === 0) return res.status(404).json({ error: 'Customer not found' });

        const orders = await dbAdapter.query(
            'SELECT * FROM orders WHERE customer_phone = ANY(?) ORDER BY created_at DESC LIMIT 10',
            [phoneVariations]
        );
        const msgs = await dbAdapter.query(
            'SELECT COUNT(*) as count FROM messages WHERE customer_phone = ANY(?)',
            [phoneVariations]
        );

        customerData = {
            ...customers[0],
            order_count: orders.length || 0,
            message_count: msgs[0]?.count || 0,
            orders: orders || []
        };

        res.json({ success: true, customer: customerData });
    } catch (error) {
        console.error('Customer details error:', error);
        res.status(500).json({ error: 'Failed to fetch customer details' });
    }
});

// Get all-time orders by phone from local database (for chat sidebar)
router.get('/customers/:phone/all-orders', verifyToken, async (req, res) => {
    try {
        const { phone } = req.params;
        
        console.log(`[ALL ORDERS] Fetching all-time orders from database for: ${phone}`);
        
        // Use phone variations to match any format
        const phoneVariations = getPhoneVariations(phone);
        
        // Capped at 50 most recent orders to bound DB egress (chat sidebar use)
        const orders = await dbAdapter.query(
            'SELECT * FROM orders WHERE customer_phone = ANY(?) ORDER BY created_at DESC LIMIT 50',
            [phoneVariations]
        );
        
        console.log(`[ALL ORDERS] Found ${(orders || []).length} orders for ${phone}`);
        
        res.json({ success: true, orders: orders || [], source: 'database' });
    } catch (error) {
        console.error('All orders error:', error);
        res.status(500).json({ 
            success: false, 
            error: 'Failed to fetch orders from database',
            details: error.message 
        });
    }
});

// Get all orders
router.get('/orders', verifyToken, async (req, res) => {
    try {
        const { limit = 100, offset = 0 } = req.query;
        let formattedOrders = [];
        const safeLimit = Math.min(parseInt(limit) || 100, 500);
        const safeOffset = Math.max(0, parseInt(offset) || 0);

        const sql = `
            SELECT o.*, c.name as customer_name 
            FROM orders o 
            LEFT JOIN customers c ON o.customer_phone = c.phone 
            ORDER BY o.created_at DESC 
            LIMIT ? OFFSET ?
        `;
        formattedOrders = await dbAdapter.query(sql, [safeLimit, safeOffset]);

        res.json({ success: true, orders: formattedOrders });
    } catch (error) {
        console.error('Orders error:', error);
        res.status(500).json({ error: 'Failed to fetch orders' });
    }
});

// Get messages
router.get('/messages', verifyToken, async (req, res) => {
    try {
        const { limit = 100, offset = 0 } = req.query;
        let msgs = [];
        const safeLimit = Math.min(parseInt(limit) || 100, 500);
        const safeOffset = Math.max(0, parseInt(offset) || 0);
        // Only select columns the dashboard table renders (drops status/wa_message_id to cut DB egress)
        msgs = await dbAdapter.query('SELECT id, customer_phone, message_type, message_content, created_at FROM messages ORDER BY created_at DESC LIMIT ? OFFSET ?', [safeLimit, safeOffset]);
        res.json({ success: true, messages: msgs });
    } catch (error) {
        console.error('Messages error:', error);
        res.status(500).json({ error: 'Failed to fetch messages' });
    }
});

// Send broadcast
router.post('/broadcast/send', verifyToken, async (req, res) => {
    try {
        const { message, segment, imageUrl, delay_seconds, phones } = req.body;
        if (!message) return res.status(400).json({ error: 'Message is required' });

        let result;
        if (phones && phones.length > 0) {
            // Priority 1: Direct phone list
            result = await broadcastService.sendToPhones(phones, message, req.admin.username, imageUrl, delay_seconds || 5);
        } else if (segment) {
            // Priority 2: Segment
            result = await broadcastService.sendToSegment(message, segment, req.admin.username, imageUrl, delay_seconds || 5);
        } else {
            return res.status(400).json({ error: 'Recipient segment or phone list is required' });
        }
        res.json(result);
    } catch (error) {
        console.error('Broadcast error:', error);
        res.status(500).json({ error: 'Failed to send broadcast' });
    }
});

// Send template broadcast
router.post('/broadcast/template', verifyToken, async (req, res) => {
    try {
        const { templateName, language, segment, components, delay_seconds, phones } = req.body;
        if (!templateName) return res.status(400).json({ error: 'Template name is required' });

        let result;
        if (phones && phones.length > 0) {
            result = await broadcastService.sendTemplateToPhones(
                templateName,
                language || 'en_US',
                phones,
                req.admin.username,
                components || [],
                delay_seconds || 5
            );
        } else {
            result = await broadcastService.sendTemplateToSegment(
                templateName,
                language || 'en_US',
                segment || 'all',
                req.admin.username,
                components || [],
                delay_seconds || 5
            );
        }
        res.json(result);
    } catch (error) {
        console.error('Template broadcast error:', error);
        res.status(500).json({ error: 'Failed to send template broadcast' });
    }
});

// Get broadcast preview (list recipients)
router.get('/broadcast/preview', verifyToken, async (req, res) => {
    try {
        const { segment } = req.query;
        if (!segment) return res.status(400).json({ error: 'Segment is required' });

        const customers = await broadcastService.getCustomersBySegment(segment);
        res.json({ success: true, customers });
    } catch (error) {
        console.error('Broadcast preview error:', error);
        res.status(500).json({ error: 'Failed to fetch preview' });
    }
});

// Pause broadcast
router.post('/broadcast/pause', verifyToken, async (req, res) => {
    try {
        broadcastService.pause();
        res.json({ success: true, isPaused: true });
    } catch (error) {
        res.status(500).json({ error: 'Failed to pause broadcast' });
    }
});

// Resume broadcast
router.post('/broadcast/resume', verifyToken, async (req, res) => {
    try {
        broadcastService.resume();
        res.json({ success: true, isPaused: false });
    } catch (error) {
        res.status(500).json({ error: 'Failed to resume broadcast' });
    }
});

// Import contacts from File (Excel/CSV)
router.post('/broadcast/import', verifyToken, async (req, res) => {
    try {
        const { fileBase64, fileName } = req.body;
        if (!fileBase64) return res.status(400).json({ error: 'File data is required' });

        const buffer = Buffer.from(fileBase64, 'base64');
        const workbook = getXlsx().read(buffer, { type: 'buffer' });
        const firstSheetName = workbook.SheetNames[0];
        const worksheet = workbook.Sheets[firstSheetName];
        const data = getXlsx().utils.sheet_to_json(worksheet);

        // Extract phone numbers (smart search for phone columns)
        const phones = [];
        data.forEach(row => {
            const phoneKey = Object.keys(row).find(key => 
                key.toLowerCase().includes('phone') || 
                key.toLowerCase().includes('mobile') || 
                key.toLowerCase().includes('number') ||
                key.toLowerCase().includes('contact')
            );
            if (phoneKey && row[phoneKey]) {
                const standardized = whatsappService.formatPhoneNumber(String(row[phoneKey]));
                if (standardized && standardized.length >= 10) {
                    phones.push({
                        phone: standardized,
                        name: row.name || row.Name || row.Customer || 'Customer'
                    });
                }
            }
        });

        res.json({ success: true, count: phones.length, customers: phones });
    } catch (error) {
        console.error('Import error:', error);
        res.status(500).json({ error: 'Failed to parse file' });
    }
});

// Upload image to Cloudinary
router.post('/upload', verifyToken, (req, res, next) => getUpload().single('image')(req, res, next), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ error: 'No file uploaded' });
        }

        const imageUrl = await cloudinaryService.uploadBuffer(req.file.buffer);
        res.json({ success: true, imageUrl });
    } catch (error) {
        console.error('Upload error:', error);
        res.status(500).json({ error: 'Failed to upload image' });
    }
});

// Start Direct Chat
router.post('/chat/start', verifyToken, async (req, res) => {
    try {
        const { phone, message } = req.body;
        if (!phone || !message) return res.status(400).json({ error: 'Phone and message are required' });

        const standardized = whatsappService.formatPhoneNumber(phone);
        
        // 1. Send immediate message (WhatsApp service handles logging automatically)
        if (req.body.imageUrl) {
            await whatsappService.sendImage(standardized, req.body.imageUrl, message, 'text');
        } else {
            await whatsappService.sendMessage(standardized, message, 'text');
        }

        // 2. Ensure customer exists in DB
        let existing = await Customer.findByPhone(standardized);
        if (!existing) {
            existing = await Customer.getOrCreate(standardized, 'Manual Contact');
        }

        res.json({ success: true, message: 'Message sent successfully' });
    } catch (error) {
        console.error('Start chat error:', error.message);
        if (error.response?.data) {
            console.error('WhatsApp API specific error:', JSON.stringify(error.response.data, null, 2));
        }
        res.status(500).json({ error: 'Failed to initiate chat', details: error.message });
    }
});

// Get broadcast recipient count
router.get('/broadcast/count', verifyToken, async (req, res) => {
    try {
        const { segment } = req.query;
        if (!segment) return res.status(400).json({ error: 'Segment is required' });

        const customers = await broadcastService.getCustomersBySegment(segment);
        res.json({ success: true, count: customers.length });
    } catch (error) {
        console.error('Count error:', error);
        res.status(500).json({ error: 'Failed to get count' });
    }
});

// Get broadcast history
router.get('/broadcast/history', verifyToken, async (req, res) => {
    try {
        let broadcasts = [];
        broadcasts = await dbAdapter.query('SELECT * FROM broadcasts ORDER BY created_at DESC LIMIT 20');
        res.json({ success: true, broadcasts });
    } catch (error) {
        console.error('Broadcast history error:', error);
        res.status(500).json({ error: 'Failed to fetch broadcast history' });
    }
});

// Create and send offer
router.post('/offers', verifyToken, async (req, res) => {
    try {
        const { title, description, discountCode, message, expiresAt } = req.body;
        if (!title || !message) return res.status(400).json({ error: 'Title and message are required' });

        const result = await broadcastService.sendOffer({ title, description, discountCode, message, expiresAt }, req.admin.username);
        res.json(result);
    } catch (error) {
        console.error('Offer error:', error);
        res.status(500).json({ error: 'Failed to send offer' });
    }
});

// Get analytics — uses SQL aggregation instead of loading ALL rows into memory
router.get('/analytics', verifyToken, async (req, res) => {
    try {
        // Aggregate by type in SQL (avoids loading all messages/orders into memory)
        const typeCounts = await dbAdapter.query(
            'SELECT message_type, COUNT(*) as count FROM messages GROUP BY message_type'
        );
        const statusCounts = await dbAdapter.query(
            'SELECT status, COUNT(*) as count FROM orders GROUP BY status'
        );

        // Last 7 days message volume — single aggregation query
        const sevenDaysAgo = new Date();
        sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 6);
        sevenDaysAgo.setHours(0, 0, 0, 0);
        const dailyCounts = await dbAdapter.query(
            `SELECT DATE(created_at) as date, COUNT(*) as count 
             FROM messages 
             WHERE created_at >= ? 
             GROUP BY DATE(created_at) 
             ORDER BY date`,
            [sevenDaysAgo.toISOString()]
        );

        // Build messagesByType
        const messagesByType = {};
        (typeCounts || []).forEach(row => {
            messagesByType[row.message_type] = Number(row.count);
        });

        // Build ordersByStatus
        const ordersByStatus = { labels: [], values: [] };
        (statusCounts || []).forEach(row => {
            ordersByStatus.labels.push(row.status || 'unknown');
            ordersByStatus.values.push(Number(row.count));
        });

        // Build messagesOverTime (last 7 days, fill missing days with 0)
        const messagesOverTime = {};
        const today = new Date();
        for (let i = 6; i >= 0; i--) {
            const d = new Date(today);
            d.setDate(d.getDate() - i);
            messagesOverTime[d.toISOString().split('T')[0]] = 0;
        }
        (dailyCounts || []).forEach(row => {
            const dateStr = row.date instanceof Date
                ? row.date.toISOString().split('T')[0]
                : String(row.date).split('T')[0];
            if (messagesOverTime.hasOwnProperty(dateStr)) {
                messagesOverTime[dateStr] = Number(row.count);
            }
        });

        const analytics = {
            messagesByType,
            ordersByStatus,
            messagesOverTime
        };
        res.json({ success: true, analytics });
    } catch (error) {
        console.error('Analytics error:', error);
        res.status(500).json({ error: 'Failed to fetch analytics' });
    }
});

// ===================================
// Settings Endpoints
// ===================================

// Get global settings (e.g. Abandoned Cart Delays)
router.get('/settings', verifyToken, async (req, res) => {
    try {
        const firstDelay = await Settings.get('abandoned_cart_first_delay_hours', 1);
        const secondDelay = await Settings.get('abandoned_cart_second_delay_hours', 24);
        const autoTemplateSending = await Settings.get('auto_template_sending', 'false');

        res.json({
            success: true,
            settings: {
                abandoned_cart_first_delay_hours: Number(firstDelay),
                abandoned_cart_second_delay_hours: Number(secondDelay),
                auto_template_sending: String(autoTemplateSending) === 'true'
            }
        });
    } catch (error) {
        console.error('Error fetching settings:', error);
        res.status(500).json({ error: 'Failed to fetch settings' });
    }
});

// Update global settings
router.post('/settings', verifyToken, async (req, res) => {
    try {
        const { abandoned_cart_first_delay_hours, abandoned_cart_second_delay_hours, auto_template_sending } = req.body;

        // Basic validation
        if (abandoned_cart_first_delay_hours !== undefined) {
            await Settings.set('abandoned_cart_first_delay_hours', Number(abandoned_cart_first_delay_hours));
        }

        if (abandoned_cart_second_delay_hours !== undefined) {
            await Settings.set('abandoned_cart_second_delay_hours', Number(abandoned_cart_second_delay_hours));
        }

        if (auto_template_sending !== undefined) {
            await Settings.set('auto_template_sending', auto_template_sending ? 'true' : 'false');
        }

        res.json({ success: true, message: 'Settings updated successfully' });
    } catch (error) {
        console.error('Error updating settings:', error);
        res.status(500).json({ error: 'Failed to update settings' });
    }
});

// Helper functions (Safe for Turso & Supabase)
async function getMessageCount() {
    const rows = await dbAdapter.query('SELECT COUNT(*) as count FROM messages');
    return rows[0]?.count || 0;
}

async function getActiveTodayCount() {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const rows = await dbAdapter.query('SELECT COUNT(DISTINCT customer_phone) as count FROM messages WHERE created_at >= ?', [today.toISOString()]);
    return rows[0]?.count || 0;
}

async function calculateGrowth(table) {
    try {
        const now = new Date();
        const lastWeek = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
        const twoWeeksAgo = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);

        const thisWk = await dbAdapter.query(`SELECT COUNT(*) as count FROM ${table} WHERE created_at >= ?`, [lastWeek.toISOString()]);
        const prevWk = await dbAdapter.query(`SELECT COUNT(*) as count FROM ${table} WHERE created_at >= ? AND created_at < ?`, [twoWeeksAgo.toISOString(), lastWeek.toISOString()]);
        const prevWkCount = prevWk[0]?.count || 0;
        if (!prevWkCount) return 0;
        return Math.round(((thisWk[0].count - prevWkCount) / prevWkCount) * 100);
    } catch (error) {
        return 0;
    }
}

async function getMessageVolume() {
    const labels = [];
    const values = [];
    const today = new Date();

    for (let i = 6; i >= 0; i--) {
        const date = new Date(today);
        date.setDate(date.getDate() - i);
        labels.push(date.toLocaleDateString('en-IN', { month: 'short', day: 'numeric' }));
        const nextDay = new Date(date);
        nextDay.setDate(nextDay.getDate() + 1);

        const rows = await dbAdapter.query('SELECT COUNT(*) as count FROM messages WHERE created_at >= ? AND created_at < ?', [date.toISOString(), nextDay.toISOString()]);
        values.push(rows[0]?.count || 0);
    }
    return { labels, values };
}

async function getOrderStatusDistribution() {
    // Use SQL aggregation instead of loading ALL orders into memory
    const rows = await dbAdapter.query(
        'SELECT status, COUNT(*) as count FROM orders GROUP BY status'
    );

    const labels = [];
    const values = [];
    (rows || []).forEach(row => {
        labels.push(row.status || 'unknown');
        values.push(Number(row.count));
    });

    return { labels, values };
}

async function getCustomerGrowth() {
    const labels = [];
    const values = [];
    const today = new Date();

    for (let i = 6; i >= 0; i--) {
        const date = new Date(today);
        date.setDate(date.getDate() - i);
        labels.push(date.toLocaleDateString('en-IN', { month: 'short', day: 'numeric' }));

        const rows = await dbAdapter.query('SELECT COUNT(*) as count FROM customers WHERE created_at <= ?', [date.toISOString()]);
        values.push(rows[0]?.count || 0);
    }
    return { labels, values };
}

// ===================================
// Templates CRUD Endpoints
// ===================================

router.get('/templates', verifyToken, async (req, res) => {
    try {
        await ensureTemplatesTable();
        const templates = await dbAdapter.query('SELECT * FROM templates ORDER BY updated_at DESC');
        res.json({ success: true, templates: templates || [] });
    } catch (error) {
        console.error('Templates fetch error:', error);
        res.status(500).json({ error: 'Failed to fetch templates' });
    }
});

// Sync templates from Meta
router.get('/templates/sync', verifyToken, async (req, res) => {
    try {
        const whatsappService = require('../services/whatsappService');
        const metaResponse = await whatsappService.getTemplates();
        const metaTemplates = metaResponse.data || [];

        console.log(`[TEMPLATES] Fetched ${metaTemplates.length} templates from Meta:`);
        metaTemplates.forEach((t, idx) => {
            console.log(`  ${idx + 1}. ${t.name} [${t.status}] [${t.language}] [${t.category}]`);
        });

        await ensureTemplatesTable();
        
        // Filter to only sync APPROVED templates (skip DRAFT, PENDING, REJECTED)
        const approvedTemplates = metaTemplates.filter(t => t.status === 'APPROVED');
        console.log(`[TEMPLATES] Filtering to APPROVED only: ${approvedTemplates.length} of ${metaTemplates.length}`);
        
        let syncedCount = 0;
        for (const t of approvedTemplates) {
            // Extract components
            const bodyComponent = t.components?.find(c => c.type === 'BODY');
            const headerComponent = t.components?.find(c => c.type === 'HEADER');
            const footerComponent = t.components?.find(c => c.type === 'FOOTER');
            const buttonsComponent = t.components?.find(c => c.type === 'BUTTONS');
            
            // Count variables in body text
            const bodyText = bodyComponent?.text || '';
            const variablesCount = (bodyText.match(/\{\{\d+\}\}/g) || []).length;
            
            // Get rejection reason if rejected
            let rejectionReason = null;
            if (t.status === 'REJECTED') {
                rejectionReason = t.error_reason || 'Meta policy violation';
            }
            
            // Upsert logic with enhanced component data
            const existing = await dbAdapter.query('SELECT id FROM templates WHERE name = ?', [t.name]);
            if (existing && existing.length > 0) {
                await dbAdapter.query(
                    `UPDATE templates SET 
                        category=?, status=?, language=?, body=?, header=?, footer=?, 
                        buttons=?, components=?, variables_count=?, rejection_reason=?, updated_at=? 
                    WHERE name=?`,
                    [
                        t.category, 
                        t.status, 
                        t.language, 
                        bodyText,
                        headerComponent?.text || headerComponent?.format || '',
                        footerComponent?.text || '',
                        JSON.stringify(buttonsComponent?.buttons || []),
                        JSON.stringify(t.components),
                        variablesCount,
                        rejectionReason,
                        new Date().toISOString(), 
                        t.name
                    ]
                );
            } else {
                await dbAdapter.query(
                    `INSERT INTO templates (
                        id, name, category, status, language, body, header, footer, 
                        buttons, components, variables_count, rejection_reason, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [
                        t.id || `meta_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`, 
                        t.name, 
                        t.category, 
                        t.status, 
                        t.language, 
                        bodyText,
                        headerComponent?.text || headerComponent?.format || '',
                        footerComponent?.text || '',
                        JSON.stringify(buttonsComponent?.buttons || []),
                        JSON.stringify(t.components),
                        variablesCount,
                        rejectionReason,
                        new Date().toISOString()
                    ]
                );
            }
            syncedCount++;
        }
        
        // Clear old templates that are no longer in Meta (sync cleanup)
        const templateNames = approvedTemplates.map(t => t.name);
        if (templateNames.length > 0) {
            const placeholders = templateNames.map(() => '?').join(',');
            await dbAdapter.query(
                `DELETE FROM templates WHERE name NOT IN (${placeholders})`,
                templateNames
            );
            console.log(`[TEMPLATES] Cleaned up old templates not in Meta account`);
        }
        
        // Invalidate cache after template changes
        invalidateCache('stats');

        res.json({ 
            success: true, 
            count: syncedCount,
            totalFetched: metaTemplates.length,
            approvedOnly: approvedTemplates.length,
            message: `Successfully synced ${syncedCount} APPROVED templates from Meta` 
        });
    } catch (error) {
        console.error('Sync error:', error);
        res.status(500).json({ error: 'Failed to sync templates from Meta', details: error.message });
    }
});

async function ensureTemplatesTable() {
    // First ensure table exists
    await dbAdapter.query(`
        CREATE TABLE IF NOT EXISTS templates (
            id TEXT PRIMARY KEY,
            name TEXT,
            category TEXT,
            status TEXT,
            language TEXT,
            body TEXT,
            header TEXT,
            footer TEXT,
            buttons TEXT,
            components TEXT,
            variables_count INTEGER DEFAULT 0,
            rejection_reason TEXT,
            image_url TEXT,
            updated_at TEXT
        )
    `);

    // Defensively add new columns if they don't exist
    const columns = [
        { name: 'status', type: 'TEXT' },
        { name: 'language', type: 'TEXT' },
        { name: 'components', type: 'TEXT' },
        { name: 'header', type: 'TEXT' },
        { name: 'footer', type: 'TEXT' },
        { name: 'buttons', type: 'TEXT' },
        { name: 'variables_count', type: 'INTEGER DEFAULT 0' },
        { name: 'rejection_reason', type: 'TEXT' }
    ];

    for (const col of columns) {
        try {
            await dbAdapter.query(`ALTER TABLE templates ADD COLUMN ${col.name} ${col.type}`);
            console.log(`✅ Added column ${col.name} to templates table`);
        } catch (err) {
            // Ignore error if column already exists
            if (!err.message.includes('duplicate column name') && 
                !err.message.includes('SQLITE_ERROR')) {
                console.log(`ℹ️ Column ${col.name} might already exist: ${err.message}`);
            }
        }
    }
}

// Create new template and submit to Meta
router.post('/templates/create', verifyToken, async (req, res) => {
    try {
        const { 
            name, category, language, headerType, headerText, headerImageUrl,
            body, footer, buttons, exampleValues 
        } = req.body;
        
        // Validate template name
        if (!name || !/^[a-z0-9_]+$/.test(name)) {
            return res.status(400).json({ 
                error: 'Template name must contain only lowercase letters, numbers, and underscores' 
            });
        }
        
        if (name.length > 512) {
            return res.status(400).json({ error: 'Template name must be 512 characters or less' });
        }
        
        // Build template components
        const components = [];
        
        // Add header if present
        if (headerType !== 'NONE') {
            if (headerType === 'TEXT') {
                if (!headerText) {
                    return res.status(400).json({ error: 'Header text is required for TEXT header type' });
                }
                components.push({
                    type: 'HEADER',
                    format: 'TEXT',
                    text: headerText
                });
            } else if (headerType === 'IMAGE') {
                if (!headerImageUrl) {
                    return res.status(400).json({ error: 'Image URL is required for IMAGE header type' });
                }
                components.push({
                    type: 'HEADER',
                    format: 'IMAGE',
                    example: {
                        header_handle: [headerImageUrl]
                    }
                });
            }
        }
        
        // Validate body
        if (!body) {
            return res.status(400).json({ error: 'Body content is required' });
        }
        
        // Add body with examples
        const bodyComponent = {
            type: 'BODY',
            text: body
        };
        
        if (exampleValues && Array.isArray(exampleValues)) {
            bodyComponent.example = {
                body_text: [exampleValues]
            };
        }
        
        components.push(bodyComponent);
        
        // Add footer if present
        if (footer && footer.trim()) {
            components.push({
                type: 'FOOTER',
                text: footer
            });
        }
        
        // Add buttons if present
        if (buttons && buttons.length > 0) {
            if (buttons.length > 3) {
                return res.status(400).json({ error: 'Maximum 3 buttons allowed' });
            }
            
            components.push({
                type: 'BUTTONS',
                buttons: buttons.map(btn => ({
                    type: 'QUICK_REPLY',
                    text: btn.text.substring(0, 25) // Meta limit is 25 chars
                }))
            });
        }
        
        // Submit to Meta API
        const whatsappService = require('../services/whatsappService');
        const axios = require('axios');
        const response = await axios.post(
            `${whatsappService.wabaBaseURL}/message_templates`,
            {
                name,
                language,
                category,
                components
            },
            {
                headers: {
                    'Authorization': `Bearer ${whatsappService.accessToken}`,
                    'Content-Type': 'application/json'
                }
            }
        );
        
        // Save to local DB with PENDING status
        await dbAdapter.query(
            `INSERT INTO templates (id, name, category, status, language, body, header, footer, buttons, components, variables_count, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                response.data.id || `tpl_${Date.now()}`,
                name,
                category,
                'PENDING',
                language,
                body,
                headerText || '',
                footer || '',
                JSON.stringify(buttons),
                JSON.stringify(components),
                (body.match(/\{\{\d+\}\}/g) || []).length,
                new Date().toISOString()
            ]
        );
        
        res.json({ 
            success: true, 
            templateId: response.data.id,
            message: 'Template submitted to Meta for approval. Approval usually takes 24-48 hours.' 
        });
        
    } catch (error) {
        console.error('Template creation error:', error.response?.data || error.message);
        res.status(500).json({ 
            error: 'Failed to create template',
            details: error.response?.data?.error?.message || error.message
        });
    }
});

// Check template approval status
router.get('/templates/:id/status', verifyToken, async (req, res) => {
    try {
        const whatsappService = require('../services/whatsappService');
        const axios = require('axios');
        const response = await axios.get(
            `${whatsappService.wabaBaseURL}/message_templates/${req.params.id}`,
            {
                headers: { 'Authorization': `Bearer ${whatsappService.accessToken}` }
            }
        );
        
        // Update local DB
        const template = response.data;
        let rejectionReason = null;
        if (template.status === 'REJECTED') {
            rejectionReason = template.error_reason || 'Meta policy violation';
        }
        
        await dbAdapter.query(
            'UPDATE templates SET status = ?, rejection_reason = ?, updated_at = ? WHERE id = ?',
            [template.status, rejectionReason, new Date().toISOString(), req.params.id]
        );
        
        res.json({ success: true, status: template.status, rejection_reason: rejectionReason });
    } catch (error) {
        console.error('Status check error:', error);
        res.status(500).json({ error: 'Failed to check template status' });
    }
});

// Delete template
router.delete('/templates/:id', verifyToken, async (req, res) => {
    try {
        const whatsappService = require('../services/whatsappService');
        const axios = require('axios');
        
        // Try to delete from Meta first
        try {
            await axios.delete(
                `${whatsappService.wabaBaseURL}/message_templates/${req.params.id}`,
                {
                    headers: { 'Authorization': `Bearer ${whatsappService.accessToken}` }
                }
            );
        } catch (metaError) {
            console.warn('Meta deletion failed, removing from local DB only:', metaError.message);
        }
        
        // Delete from local DB
        await dbAdapter.query('DELETE FROM templates WHERE id = ?', [req.params.id]);
        
        invalidateCache('stats');
        
        res.json({ success: true, message: 'Template deleted successfully' });
    } catch (error) {
        console.error('Delete error:', error);
        res.status(500).json({ error: 'Failed to delete template' });
    }
});

async function ensureAutomationTable() {
    await dbAdapter.query(`
        CREATE TABLE IF NOT EXISTS automation_config (
            id TEXT PRIMARY KEY,
            type TEXT,
            key TEXT UNIQUE,
            content TEXT,
            description TEXT,
            updated_at TEXT
        )
    `);

    // Defensively add description column if it doesn't exist (for existing tables)
    try {
        await dbAdapter.query(`ALTER TABLE automation_config ADD COLUMN description TEXT`);
        console.log('✅ Added column description to automation_config');
    } catch (err) {
        // Likely already exists
    }
}



// Sync customers from Shiprocket
router.post('/shiprocket/sync', verifyToken, async (req, res) => {
    try {
        const shiprocketService = require('../services/shiprocketService');
        const count = await shiprocketService.syncAllCustomers();
        console.log('Shiprocket sync successful, count:', count);
        res.json({ success: true, count });
    } catch (error) {
        console.error('Shiprocket sync error:', error);
        res.status(500).json({ error: 'Failed to sync customers from Shiprocket' });
    }
});

// New: Sync customers from Shopify
router.post('/shopify/sync', verifyToken, async (req, res) => {
    try {
        const shopifyService = require('../services/shopifyService');
        const count = await shopifyService.syncAllCustomers();
        console.log('Shopify sync successful, count:', count);
        res.json({ success: true, count });
    } catch (error) {
        console.error('Shopify sync error:', error);
        res.status(500).json({ error: 'Failed to sync customers from Shopify' });
    }
});

// New: Unified sync (Supabase + Shopify + Shiprocket)
router.post('/sync/all', verifyToken, async (req, res) => {
    try {
        const shopifyService = require('../services/shopifyService');
        const shiprocketService = require('../services/shiprocketService');

        console.log('🔄 Starting Unified Background Sync...');
        
        // Start sync in background
        // We don't 'await' these so we can return response immediately
        const runBackgroundSync = async () => {
            try {
                let shopifyCount = 0;
                let shiprocketCount = 0;
                let supabaseCount = 0;

                // 1. Shopify (Only if configured)
                if (process.env.SHOPIFY_STORE && process.env.SHOPIFY_ACCESS_TOKEN) {
                    try {
                        shopifyCount = await shopifyService.syncAllCustomers();
                        console.log(`✅ Shopify background sync finished: ${shopifyCount}`);
                    } catch (e) { console.error('Shopify background sync failed:', e.message); }
                } else {
                    console.log('ℹ️ Shopify credentials missing, skipping Shopify sync.');
                }

                // 2. Shiprocket (Disabled customer sync as we rely on Shopify for the 7000+ records)
                /*
                try {
                    shiprocketCount = await shiprocketService.syncAllCustomers();
                    console.log(`✅ Shiprocket background sync finished: ${shiprocketCount}`);
                } catch (e) { console.error('Shiprocket background sync failed:', e.message); }
                */

                console.log(`🏁 Unified Background Sync Completed (Shopify Source).`);
            } catch (err) {
                console.error('Unified background sync error:', err);
            }
        };

        // Trigger background task
        runBackgroundSync();

        // Return immediately
        res.json({ 
            success: true, 
            message: 'Synchronization started in background. Data will appear shortly.',
            status: 'processing'
        });
    } catch (error) {
        console.error('Unified sync start error:', error);
        res.status(500).json({ error: 'Failed to start synchronization' });
    }
});

// Get customer segments
router.get('/customers/segments', verifyToken, async (req, res) => {
    try {
        // Check cache first
        const cached = getCached('customer_segments');
        if (cached) {
            return res.json(cached);
        }

        // Optimized query using pre-calculated order_count column
        const sql = `
            SELECT c.phone, c.order_count, c.created_at, 
                MAX(o.order_date) as last_order_at
            FROM customers c
            LEFT JOIN orders o ON c.phone = o.customer_phone
            GROUP BY c.phone, c.order_count, c.created_at
        `;
        const customers = await dbAdapter.query(sql);
        
        const sixtyDaysAgo = new Date();
        sixtyDaysAgo.setDate(sixtyDaysAgo.getDate() - 60);

        const segments = {
            total: customers.length,
            one_time: customers.filter(c => c.order_count === 1).length,
            repeat: customers.filter(c => c.order_count > 1).length,
            vip: customers.filter(c => c.order_count >= 5).length,
            inactive: customers.filter(c => {
                const lastOrderDate = c.last_order_at ? new Date(c.last_order_at) : null;
                const joinedDate = new Date(c.created_at);
                
                if (lastOrderDate) {
                    // Has ordered before: inactive if last order > 60 days ago
                    return lastOrderDate < sixtyDaysAgo;
                } else {
                    // Never ordered: inactive if joined > 60 days ago
                    return joinedDate < sixtyDaysAgo;
                }
            }).length
        };

        const response = { success: true, segments };
        
        // Cache the response
        setCache('customer_segments', response, 'stats', 5 * 60 * 1000); // 5 minutes TTL
        
        res.json(response);
    } catch (error) {
        console.error('Fetch segments error:', error);
        res.status(500).json({ error: 'Failed to fetch customer segments' });
    }
});



router.post('/templates', verifyToken, async (req, res) => {
    try {
        const { id, name, category, body, image_url, updated_at } = req.body;
        await dbAdapter.query(`
            CREATE TABLE IF NOT EXISTS templates (
                id TEXT PRIMARY KEY,
                name TEXT,
                category TEXT,
                body TEXT,
                image_url TEXT,
                updated_at TEXT
            )
        `);
        await dbAdapter.query(
            `INSERT INTO templates (id, name, category, body, image_url, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
            [id, name, category, body, image_url || '', updated_at || new Date().toISOString()]
        );
        
        // Invalidate cache after template creation
        invalidateCache('stats');
        res.json({ success: true });
    } catch (error) {
        console.error('Template create error:', error);
        res.status(500).json({ error: 'Failed to create template' });
    }
});

router.put('/templates/:id', verifyToken, async (req, res) => {
    try {
        const { name, category, body, image_url, updated_at } = req.body;
        await dbAdapter.query(
            `UPDATE templates SET name=?, category=?, body=?, image_url=?, updated_at=? WHERE id=?`,
            [name, category, body, image_url || '', updated_at || new Date().toISOString(), req.params.id]
        );
        
        // Invalidate cache after template update
        invalidateCache('stats');
        res.json({ success: true });
    } catch (error) {
        console.error('Template update error:', error);
        res.status(500).json({ error: 'Failed to update template' });
    }
});

router.delete('/templates/:id', verifyToken, async (req, res) => {
    try {
        await dbAdapter.query('DELETE FROM templates WHERE id=?', [req.params.id]);
        
        // Invalidate cache after template deletion
        invalidateCache('stats');
        res.json({ success: true });
    } catch (error) {
        console.error('Template delete error:', error);
        res.status(500).json({ error: 'Failed to delete template' });
    }
});



// ===================================
// Settings Routes
// ===================================

// GET /api/admin/settings — return current abandoned cart delay settings
router.get('/settings', verifyToken, async (req, res) => {
    try {
        const [firstDelay, secondDelay] = await Promise.all([
            Settings.get('abandoned_cart_first_delay_hours', 1),
            Settings.get('abandoned_cart_second_delay_hours', 24)
        ]);

        res.json({
            success: true,
            settings: {
                abandoned_cart_first_delay_hours: firstDelay,
                abandoned_cart_second_delay_hours: secondDelay
            }
        });
    } catch (error) {
        console.error('Error fetching settings:', error);
        res.status(500).json({ success: false, error: 'Failed to fetch settings' });
    }
});

// POST /api/admin/settings — update abandoned cart delay settings
router.post('/settings', verifyToken, async (req, res) => {
    try {
        const { abandoned_cart_first_delay_hours, abandoned_cart_second_delay_hours } = req.body;

        const firstDelay = parseFloat(abandoned_cart_first_delay_hours);
        const secondDelay = parseFloat(abandoned_cart_second_delay_hours);

        if (isNaN(firstDelay) || isNaN(secondDelay) || firstDelay < 0 || secondDelay < 0) {
            return res.status(400).json({ success: false, error: 'Invalid delay values. Must be numbers >= 0.' });
        }

        const [ok1, ok2] = await Promise.all([
            Settings.set('abandoned_cart_first_delay_hours', firstDelay),
            Settings.set('abandoned_cart_second_delay_hours', secondDelay)
        ]);

        if (!ok1 || !ok2) {
            return res.status(500).json({ success: false, error: 'Failed to save one or more settings' });
        }

        res.json({
            success: true,
            message: 'Settings saved successfully',
            settings: {
                abandoned_cart_first_delay_hours: firstDelay,
                abandoned_cart_second_delay_hours: secondDelay
            }
        });
    } catch (error) {
        console.error('Error saving settings:', error);
        res.status(500).json({ success: false, error: 'Server error saving settings' });
    }
});

// ===================================
// Support Tickets Endpoints
// ===================================
// Cache Intl.DateTimeFormat per timezone — each instance allocates native ICU memory
// outside the V8 heap, so creating one per ticket bloats RSS without showing in heap stats
const timeFormatterCache = new Map();
function getTimeFormatter(timezone) {
    let fmt = timeFormatterCache.get(timezone);
    if (!fmt) {
        fmt = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour12: false, hour: '2-digit', minute: '2-digit' });
        timeFormatterCache.set(timezone, fmt);
    }
    return fmt;
}

// Helper to check if a ticket's created time falls within portal time range (for admin)
function isTicketInTimeRangeForAdmin(ticket, config) {
    if (!config || !config.time_start || !config.time_end) return true;

    const createdAt = new Date(ticket.created_at);
    const timezone = config.timezone || 'Asia/Kolkata';

    // Convert to target timezone using the cached formatter
    const timeStr = getTimeFormatter(timezone).format(createdAt);
    const [hour, minute] = timeStr.split(':').map(Number);
    const ticketMinutes = hour * 60 + minute;

    const [startHour, startMin] = config.time_start.split(':').map(Number);
    const [endHour, endMin] = config.time_end.split(':').map(Number);
    const startMinutes = startHour * 60 + startMin;
    const endMinutes = endHour * 60 + endMin;

    let inRange;
    if (startMinutes <= endMinutes) {
        // Normal range (e.g., 06:00 to 18:00)
        inRange = ticketMinutes >= startMinutes && ticketMinutes < endMinutes;
    } else {
        // Overnight range (e.g., 18:00 to 06:00)
        inRange = ticketMinutes >= startMinutes || ticketMinutes < endMinutes;
    }
    
    // Debug first 3 tickets only
    if (global._debugTicketCount === undefined) global._debugTicketCount = 0;
    if (global._debugTicketCount < 3) {
        console.log(`   🎫 Ticket ${ticket.id} (${ticket.created_at}):`);
        console.log(`      UTC: ${createdAt.toISOString()}`);
        console.log(`      ${timezone}: ${timeStr} (${ticketMinutes} minutes)`);
        console.log(`      Range: ${config.time_start}-${config.time_end} (${startMinutes}-${endMinutes} minutes)`);
        console.log(`      Match: ${inRange}`);
        global._debugTicketCount++;
    }
    
    return inRange;
}

// Build a Postgres WHERE fragment matching tickets whose created_at (stored as UTC) falls
// within a time-based portal's IST time-of-day window. Returns null when the config has no
// range. Bounds are validated integers and the timezone is whitelisted, so inlining is
// injection-safe. Mirrors the JS logic in isTicketInTimeRangeForAdmin but runs in the DB so
// counts/queries cover every matching ticket without loading the whole table into memory.
function timeRangeSqlClause(config, col = 'created_at') {
    if (!config || !config.time_start || !config.time_end) return null;
    const tz = /^[A-Za-z0-9_+\-/]+$/.test(config.timezone || '') ? config.timezone : 'Asia/Kolkata';
    const [sh, sm] = String(config.time_start).split(':').map(Number);
    const [eh, em] = String(config.time_end).split(':').map(Number);
    if ([sh, sm, eh, em].some(n => !Number.isFinite(n))) return null;
    const start = sh * 60 + sm;
    const end = eh * 60 + em;
    const local = `(${col} AT TIME ZONE 'UTC' AT TIME ZONE '${tz}')`;
    const mins = `(EXTRACT(HOUR FROM ${local}) * 60 + EXTRACT(MINUTE FROM ${local}))`;
    return start <= end
        ? `${mins} >= ${start} AND ${mins} < ${end}`
        : `(${mins} >= ${start} OR ${mins} < ${end})`;
}

// Allowed ticket status values. 'follow_up' parks a ticket for later action —
// it is NOT resolved and still counts toward the portal's active workload.
const SUPPORT_TICKET_STATUSES = ['open', 'resolved', 'closed', 'follow_up'];

// ── Date range filter helpers for support tickets ──
// Dates are YYYY-MM-DD calendar days in IST (what the dashboard shows).
// Boundaries are shifted to UTC on the PARAMETER side (`?::date - interval`),
// never on created_at, so the index on created_at stays usable (sargable).
// This also fixes the old UTC-vs-IST day-edge mismatch with the analytics.
const IST_OFFSET_SQL = "INTERVAL '5 hours 30 minutes'";
function isYmdDate(v) { return /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')); }
function isHmTime(v) { return /^([01]?\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(String(v || '')); }
// Returns [{ clause, param }] for a column, e.g. 'created_at' or 't.created_at'
function istRangeClauses(col, date_from, date_to) {
    const out = [];
    if (isYmdDate(date_from)) {
        out.push({ clause: `${col} >= (?::date - ${IST_OFFSET_SQL})`, param: date_from });
    }
    if (isYmdDate(date_to)) {
        out.push({ clause: `${col} < ((?::date + INTERVAL '1 day') - ${IST_OFFSET_SQL})`, param: date_to });
    }
    return out;
}
// Time-of-day bounds (HH:MM, IST). Inherently a column-side cast, but they only
// ever narrow an already date-range-bounded scan, so the index still drives the row fetch.
function istTimeClauses(col, time_from, time_to) {
    const out = [];
    if (isHmTime(time_from)) {
        out.push({ clause: `(${col} + ${IST_OFFSET_SQL})::time >= ?::time`, param: time_from });
    }
    if (isHmTime(time_to)) {
        out.push({ clause: `(${col} + ${IST_OFFSET_SQL})::time < ((?::time + INTERVAL '1 minute'))`, param: time_to });
    }
    return out;
}

router.get('/support-tickets', verifyToken, async (req, res) => {
    try {
        const { status, is_read, date_from, date_to, time_from, time_to, search, portal, sort, urgent, urgent_filter, channel } = req.query;
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 50));
        const offset = (page - 1) * limit;

        // Urgent keywords live in the client's localStorage, so they arrive as a
        // comma-separated list and are matched in SQL (bounded to avoid huge queries)
        const urgentKeywords = String(urgent || '')
            .split(',').map(k => k.trim()).filter(k => k && k.length <= 50).slice(0, 20);

        // Get all portals to resolve portal names (manual/auto own tickets via portal_id;
        // time-based portals match tickets dynamically by their created time)
        const allPortalsForNames = await dbAdapter.query(
            "SELECT id, name, type, config FROM support_portals"
        );
        const portalNameById = {};
        allPortalsForNames.forEach(p => { portalNameById[p.id] = p.name; });
        // Pre-parse time-based portal configs once (not per ticket)
        const timeBasedPortals = allPortalsForNames
            .filter(p => p.type === 'time_based')
            .map(p => {
                try {
                    const config = typeof p.config === 'string' ? JSON.parse(p.config) : p.config;
                    return (config && config.time_start && config.time_end) ? { id: p.id, name: p.name, config } : null;
                } catch (e) {
                    console.error(` Error parsing config for portal ${p.name}:`, e);
                    return null;
                }
            })
            .filter(Boolean);

        // All filtering happens in SQL so we only ever pull one small page of rows
        const conditions = [];
        const params = [];

        if (status === 'resolved' || status === 'closed') {
            // Desk stores 'closed', team portal stores 'resolved' - same done state.
            conditions.push("status IN ('resolved','closed')");
        } else if (status) {
            conditions.push('status = ?');
            params.push(status);
        }

        if (is_read !== undefined) {
            conditions.push('is_read = ?');
            params.push(is_read === 'true');
        }

        // Date range (inclusive days, IST) + optional time-of-day window
        [...istRangeClauses('created_at', date_from, date_to),
         ...istTimeClauses('created_at', time_from, time_to)].forEach(c => {
            conditions.push(c.clause);
            params.push(c.param);
        });

        if (search && String(search).trim()) {
            const like = `%${String(search).trim()}%`;
            conditions.push('(ticket_number ILIKE ? OR customer_name ILIKE ? OR customer_phone ILIKE ? OR message ILIKE ?)');
            params.push(like, like, like, like);
        }

        if (portal === 'unassigned') {
            const timeClauses = timeBasedPortals
                .map(p => timeRangeSqlClause(p.config))
                .filter(Boolean);
            conditions.push(timeClauses.length
                ? `portal_id IS NULL AND NOT (${timeClauses.join(' OR ')})`
                : 'portal_id IS NULL');
        } else if (portal) {
            const pid = parseInt(portal, 10);
            if (Number.isFinite(pid)) {
                const tb = timeBasedPortals.find(p => p.id === pid);
                const timeClause = tb ? timeRangeSqlClause(tb.config) : null;
                if (timeClause) {
                    // Show BOTH explicitly-assigned tickets and unassigned tickets in the
                    // portal's time window so the portal always sees its full share.
                    conditions.push(`(portal_id = ? OR (portal_id IS NULL AND ${timeClause}))`);
                } else {
                    conditions.push('portal_id = ?');
                }
                params.push(pid);
            }
        }

        if (channel) {
            conditions.push('channel = ?');
            params.push(channel);
        }

        // Urgent keywords arrive regardless of whether the urgent filter is on —
        // they feed the "urgent" stat card, and filter the list only when urgent_filter=1
        const urgentActive = urgent_filter === '1' || urgent_filter === 'true';
        let urgentClause = null;
        let urgentClauseLiteral = null; // for FILTER() in stats SQL — uses escaped literals, not ?
        const urgentParams = urgentKeywords.map(k => `%${k}%`);
        if (urgentKeywords.length) {
            urgentClause = '(' + urgentKeywords.map(() => 'message ILIKE ?').join(' OR ') + ')';
            // Build a literal version for the FILTER clause (no ? placeholders)
            urgentClauseLiteral = '(' + urgentKeywords.map(k => {
                const escaped = String(k).replace(/'/g, "''").replace(/\\/g, '\\\\');
                return `message ILIKE '%${escaped}%'`;
            }).join(' OR ') + ')';
            if (urgentActive) {
                conditions.push(urgentClause);
                params.push(...urgentParams);
            }
        }

        const whereSql = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
        const orderSql = sort === 'oldest' ? 'created_at ASC, id ASC' : 'created_at DESC, id DESC';

        // Slim column set — message is truncated to a preview; the chat view loads
        // the full conversation separately. Keeps each page well under the response cap.
        const buildDataSql = (withOrderId) => `SELECT id, ticket_number, customer_phone, customer_name,
                LEFT(message, 600) AS message, status, is_read, portal_id, sentiment,
                ai_scenario, ai_confidence, source, channel, follow_up_at, follow_up_note${withOrderId ? ', order_id' : ''}, created_at, updated_at
            FROM support_tickets${whereSql}
            ORDER BY ${orderSql}
            LIMIT ? OFFSET ?`;

        // Stat cards in one aggregation scan over the same filtered set
        // Uses urgentClauseLiteral (escaped literals, no ? placeholders) in FILTER
        const statsSql = `SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE is_read = false)::int AS unread,
                COUNT(*) FILTER (WHERE status = 'open')::int AS open,
                COUNT(*) FILTER (WHERE status IN ('resolved','closed'))::int AS resolved,
                COUNT(*) FILTER (WHERE status = 'follow_up')::int AS follow_up,
                COUNT(*) FILTER (WHERE ${urgentClauseLiteral || 'false'})::int AS urgent
            FROM support_tickets${whereSql}`;

        let tickets;
        let statsRow;
        const statsParams = [...params]; // no extra urgent params needed — literal clause used in FILTER
        try {
            const [dataRows, statsRows] = await Promise.all([
                dbAdapter.query(buildDataSql(true), [...params, limit, offset]),
                dbAdapter.query(statsSql, statsParams)
            ]);
            tickets = dataRows;
            statsRow = statsRows[0] || {};
        } catch (err) {
            // order_id may not exist on older schemas — retry without it
            if (!/order_id/.test(err.message || '')) throw err;
            const [dataRows, statsRows] = await Promise.all([
                dbAdapter.query(buildDataSql(false), [...params, limit, offset]),
                dbAdapter.query(statsSql, statsParams)
            ]);
            tickets = dataRows;
            statsRow = statsRows[0] || {};
        }

        // Enrich only this page with portal information (explicit portal_id from
        // manual/auto assignment wins; otherwise the first matching time-based portal)
        tickets.forEach(ticket => {
            if (ticket.portal_id) {
                ticket.portal_name = portalNameById[ticket.portal_id] || null;
                return;
            }
            for (const p of timeBasedPortals) {
                if (isTicketInTimeRangeForAdmin(ticket, p.config)) {
                    ticket.portal_id = p.id;
                    ticket.portal_name = p.name;
                    return;
                }
            }
        });

        res.json({
            success: true,
            tickets,
            meta: {
                total: statsRow.total || 0,
                unread: statsRow.unread || 0,
                open: statsRow.open || 0,
                resolved: statsRow.resolved || 0,
                follow_up: statsRow.follow_up || 0,
                urgent: statsRow.urgent || 0,
                page,
                limit,
                has_more: offset + tickets.length < (statsRow.total || 0)
            }
        });
    } catch (error) {
        console.error('Error fetching support tickets:', error);
        res.status(500).json({ success: false, error: 'Failed to fetch support tickets' });
    }
});

// ── Export Support Tickets (with chat) as Excel or CSV ──────────────────────
router.get('/support-tickets/export', verifyToken, requirePermission('export'), async (req, res) => {
    try {
        const { status, date_from, date_to, time_from, time_to, search, portal, channel, format = 'xlsx', urgent } = req.query;
        logOperatorActivity(req, 'export', `Support tickets export (status: ${status || 'all'}, format: ${format})`);

        // ── Build WHERE clause (mirrors the list endpoint filters) ──
        const conditions = [];
        const params = [];

        if (status === 'resolved' || status === 'closed') { conditions.push("t.status IN ('resolved','closed')"); }
        else if (status) { conditions.push('t.status = ?'); params.push(status); }
        [...istRangeClauses('t.created_at', date_from, date_to),
         ...istTimeClauses('t.created_at', time_from, time_to)].forEach(c => {
            conditions.push(c.clause);
            params.push(c.param);
        });
        if (channel) { conditions.push('t.channel = ?'); params.push(channel); }
        if (search && String(search).trim()) {
            const like = `%${String(search).trim()}%`;
            conditions.push('(t.ticket_number ILIKE ? OR t.customer_name ILIKE ? OR t.customer_phone ILIKE ? OR t.message ILIKE ?)');
            params.push(like, like, like, like);
        }
        if (portal === 'unassigned') {
            conditions.push('t.portal_id IS NULL');
        } else if (portal) {
            const pid = parseInt(portal, 10);
            if (Number.isFinite(pid)) { conditions.push('t.portal_id = ?'); params.push(pid); }
        }
        const urgentKeywords = String(urgent || '').split(',').map(k => k.trim()).filter(k => k && k.length <= 50).slice(0, 20);
        if (urgentKeywords.length) {
            const urgentClause = '(' + urgentKeywords.map(() => 't.message ILIKE ?').join(' OR ') + ')';
            conditions.push(urgentClause);
            params.push(...urgentKeywords.map(k => `%${k}%`));
        }

        const whereSql = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';

        // ── Fetch tickets (up to 5 000 for export) ──
        const ticketsSql = `SELECT t.id, t.ticket_number, t.customer_phone, t.customer_name,
                t.message, t.status, t.is_read, t.portal_id, t.sentiment,
                t.ai_scenario, t.ai_confidence, t.source, t.channel,
                t.follow_up_at, t.follow_up_note, t.order_id,
                t.created_at, t.updated_at
            FROM support_tickets t${whereSql}
            ORDER BY t.created_at DESC
            LIMIT 5000`;
        const tickets = await dbAdapter.query(ticketsSql, params);

        // Resolve portal names
        const allPortals = await dbAdapter.query("SELECT id, name FROM support_portals");
        const portalNameById = {};
        allPortals.forEach(p => { portalNameById[p.id] = p.name; });

        // ── Collect unique phones → fetch chat messages in phone batches ──
        // Was one unbounded LIMIT 50000 pull of full message bodies (~50MB heap
        // spike, 1.9s query). Batching by phone caps each result set; LEFT(...,5000)
        // matches the JS-side substring below, so the export output is unchanged.
        const phones = [...new Set(tickets.map(t => t.customer_phone).filter(Boolean))];
        let messagesByPhone = {};
        const PHONE_BATCH = 400;
        for (let i = 0; i < phones.length; i += PHONE_BATCH) {
            const batch = phones.slice(i, i + PHONE_BATCH);
            const chatRows = await dbAdapter.query(
                `SELECT customer_phone, LEFT(message_content, 5000) AS message_content, message_type, status, created_at
                 FROM messages
                 WHERE customer_phone = ANY(?)
                 ORDER BY created_at ASC`,
                [batch]
            );
            chatRows.forEach(m => {
                const phone = m.customer_phone;
                if (!messagesByPhone[phone]) messagesByPhone[phone] = [];
                messagesByPhone[phone].push(m);
            });
        }

        // ── Helper: status display label ──
        const statusLabel = (s) => {
            const map = { open: 'Open', resolved: 'Resolved', closed: 'Closed', follow_up: 'Follow-Up' };
            return map[s] || (s ? s.charAt(0).toUpperCase() + s.slice(1) : 'Open');
        };

        // ── Sheet 1 — Tickets Summary ──
        const ticketRows = tickets.map(t => ({
            'Ticket Number': t.ticket_number || '',
            'Customer Name': t.customer_name || '',
            'Customer Phone': t.customer_phone || '',
            'Status': statusLabel(t.status),
            'Channel': t.channel || 'whatsapp',
            'Source': t.source || '',
            'Sentiment': t.sentiment || '',
            'AI Scenario': t.ai_scenario || '',
            'AI Confidence': t.ai_confidence != null ? Math.round(t.ai_confidence * 100) + '%' : '',
            'Portal': portalNameById[t.portal_id] || 'Unassigned',
            'Order ID': t.order_id || '',
            'Follow-Up At': t.follow_up_at ? new Date(t.follow_up_at).toISOString() : '',
            'Follow-Up Note': t.follow_up_note || '',
            'First Message': (t.message || '').substring(0, 2000),
            'Created At (UTC)': t.created_at ? new Date(t.created_at).toISOString() : '',
            'Updated At (UTC)': t.updated_at ? new Date(t.updated_at).toISOString() : ''
        }));

        // ── Sheet 2 — Chat History (all messages for exported tickets) ──
        const chatRows = [];
        tickets.forEach(t => {
            const msgs = messagesByPhone[t.customer_phone] || [];
            if (msgs.length === 0) {
                chatRows.push({
                    'Ticket Number': t.ticket_number || '',
                    'Customer Phone': t.customer_phone || '',
                    'Customer Name': t.customer_name || '',
                    'Sender': 'Customer',
                    'Message': (t.message || '').substring(0, 5000),
                    'Status': '',
                    'Timestamp': t.created_at ? new Date(t.created_at).toISOString() : ''
                });
            } else {
                msgs.forEach(m => {
                    chatRows.push({
                        'Ticket Number': t.ticket_number || '',
                        'Customer Phone': t.customer_phone || '',
                        'Customer Name': t.customer_name || '',
                        'Sender': m.message_type === 'incoming' ? 'Customer' : 'Agent',
                        'Message': (m.message_content || '').substring(0, 5000),
                        'Status': m.status || '',
                        'Timestamp': m.created_at ? new Date(m.created_at).toISOString() : ''
                    });
                });
            }
        });

        const istDate = toIST(new Date(), 'date');
        const filterTag = status || 'all';

        // ── CSV format ──
        if (format === 'csv') {
            const XLSX = getXlsx();
            const ws = XLSX.utils.json_to_sheet(ticketRows);
            const csv = XLSX.utils.sheet_to_csv(ws);
            res.setHeader('Content-Type', 'text/csv; charset=utf-8');
            res.setHeader('Content-Disposition', `attachment; filename=support_tickets_${filterTag}_${istDate}.csv`);
            // BOM for Excel UTF-8 compatibility
            return res.send(Buffer.concat([Buffer.from('\uFEFF', 'utf8'), Buffer.from(csv, 'utf8')]));
        }

        // ── Excel format (multi-sheet) ──
        const XLSX = getXlsx();
        const wb = XLSX.utils.book_new();

        const wsTickets = XLSX.utils.json_to_sheet(ticketRows);
        // Set column widths for readability
        wsTickets['!cols'] = [
            { wch: 20 }, // Ticket Number
            { wch: 22 }, // Customer Name
            { wch: 18 }, // Customer Phone
            { wch: 12 }, // Status
            { wch: 12 }, // Channel
            { wch: 12 }, // Source
            { wch: 10 }, // Sentiment
            { wch: 20 }, // AI Scenario
            { wch: 12 }, // AI Confidence
            { wch: 18 }, // Portal
            { wch: 18 }, // Order ID
            { wch: 20 }, // Follow-Up At
            { wch: 30 }, // Follow-Up Note
            { wch: 60 }, // First Message
            { wch: 22 }, // Created At
            { wch: 22 }  // Updated At
        ];
        XLSX.utils.book_append_sheet(wb, wsTickets, 'Tickets');

        const wsChat = XLSX.utils.json_to_sheet(chatRows);
        wsChat['!cols'] = [
            { wch: 20 }, // Ticket Number
            { wch: 18 }, // Customer Phone
            { wch: 22 }, // Customer Name
            { wch: 10 }, // Sender
            { wch: 80 }, // Message
            { wch: 12 }, // Status
            { wch: 22 }  // Timestamp
        ];
        XLSX.utils.book_append_sheet(wb, wsChat, 'Chat History');

        // Summary sheet
        const summaryRows = [{
            'Export Date': new Date().toISOString(),
            'Total Tickets': tickets.length,
            'Total Chat Messages': chatRows.length,
            'Filters Applied': `status=${filterTag}${date_from ? ', from=' + date_from : ''}${date_to ? ', to=' + date_to : ''}${channel ? ', channel=' + channel : ''}`,
            'Generated By': req.operator?.name || req.operator?.username || 'Admin'
        }];
        const wsSummary = XLSX.utils.json_to_sheet(summaryRows);
        wsSummary['!cols'] = [{ wch: 20 }, { wch: 15 }, { wch: 20 }, { wch: 50 }, { wch: 20 }];
        XLSX.utils.book_append_sheet(wb, wsSummary, 'Summary');

        const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
        const filename = `support_tickets_${filterTag}_${istDate}.xlsx`;

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename=${filename}`);
        res.send(buffer);
    } catch (error) {
        console.error('Support tickets export error:', error);
        res.status(500).json({ success: false, error: 'Failed to export support tickets' });
    }
});

router.put('/support-tickets/:id', verifyToken, async (req, res) => {
    try {
        const { id } = req.params;
        const { status, is_read, follow_up_at, follow_up_note } = req.body;

        if (!status && is_read === undefined) {
            return res.status(400).json({ success: false, error: 'Status or is_read is required' });
        }

        if (status && !SUPPORT_TICKET_STATUSES.includes(status)) {
            return res.status(400).json({ success: false, error: `Invalid status. Allowed: ${SUPPORT_TICKET_STATUSES.join(', ')}` });
        }

        const updates = [];
        const params = [];

        if (status) {
            updates.push('status = ?');
            params.push(status);

            if (status === 'follow_up') {
                // Scheduled reminder (optional) + note shown in the Follow-Up view
                if (follow_up_at !== undefined) {
                    updates.push('follow_up_at = ?');
                    params.push(follow_up_at || null);
                }
                if (follow_up_note !== undefined) {
                    updates.push('follow_up_note = ?');
                    params.push(follow_up_note || null);
                }
            } else if (status === 'resolved' || status === 'closed') {
                // Resolving closes the follow-up loop — drop any pending reminder
                updates.push('follow_up_at = NULL', 'follow_up_note = NULL');
                // Canonical closure timestamp — the 45-day support-media
                // retention timer reads resolution_at (was never stamped here).
                updates.push('resolution_at = CURRENT_TIMESTAMP');
            } else if (status === 'open') {
                updates.push('resolution_at = NULL');
            }
        }

        if (is_read !== undefined) {
            updates.push('is_read = ?');
            params.push(!!is_read);
        }

        params.push(id);

        await dbAdapter.query(
            `UPDATE support_tickets SET ${updates.join(', ')} WHERE id = ?`,
            params
        );

        // Drive the support-media retention timer off the new status.
        if (status) {
            try {
                const supportMedia = require('../services/supportMediaService');
                const tn = await dbAdapter.query('SELECT ticket_number, resolution_at FROM support_tickets WHERE id = ?', [id]);
                const ticketNumber = tn?.[0]?.ticket_number;
                if (status === 'resolved' || status === 'closed') {
                    await supportMedia.armRetention(ticketNumber, tn?.[0]?.resolution_at);
                } else if (status === 'open' || status === 'follow_up') {
                    await supportMedia.clearRetention(ticketNumber);
                }
            } catch (retErr) {
                console.error('[Admin] retention timer update failed:', retErr.message);
            }
        }
        
        // Invalidate ticket cache when ticket is updated
        clearAllCaches('tickets');
        
        // If status changed, update the portal's assigned_count.
        // Follow-up tickets are still active work — they count as assigned.
        if (status) {
            const ticket = await dbAdapter.query(
                'SELECT portal_id FROM support_tickets WHERE id = ?',
                [id]
            );
            
            if (ticket[0]?.portal_id) {
                const countResult = await dbAdapter.query(
                    'SELECT COUNT(*) as count FROM support_tickets WHERE portal_id = ? AND status IN (\'open\', \'follow_up\')',
                    [ticket[0].portal_id]
                );
                const newCount = countResult[0]?.count || 0;
                await dbAdapter.run(
                    'UPDATE support_portals SET assigned_count = ? WHERE id = ?',
                    [newCount, ticket[0].portal_id]
                );
            }
        }
        
        // Invalidate cache after ticket status change
        invalidateCache('stats');

        // Outcome signal for AI learning: resolved ticket → recent examples from
        // this customer's conversation worked (fire-and-forget)
        if (status === 'resolved' || status === 'closed') {
            const resolvedTicket = await dbAdapter.query('SELECT customer_phone FROM support_tickets WHERE id = ?', [id]);
            if (resolvedTicket[0]?.customer_phone) {
                const aiLearning = require('../services/ai/learning');
                aiLearning.boostFromResolvedTicket(resolvedTicket[0].customer_phone).catch(() => {});
            }
        }

        res.json({ success: true, message: 'Ticket updated successfully' });
    } catch (error) {
        console.error('Error updating support ticket:', error);
        res.status(500).json({ success: false, error: 'Failed to update support ticket' });
    }
});

// Mark ticket as read
router.patch('/support-tickets/:id/mark-read', verifyToken, async (req, res) => {
    try {
        const { id } = req.params;

        await dbAdapter.query(
            `UPDATE support_tickets SET is_read = true WHERE id = ?`,
            [id]
        );

        res.json({ success: true, message: 'Ticket marked as read' });
    } catch (error) {
        console.error('Error marking ticket as read:', error);
        res.status(500).json({ success: false, error: 'Failed to mark ticket as read' });
    }
});

// Bulk mark tickets as read
router.patch('/support-tickets/bulk/mark-read', verifyToken, async (req, res) => {
    try {
        const { ids } = req.body;

        if (!ids || !Array.isArray(ids) || ids.length === 0) {
            return res.status(400).json({ success: false, error: 'Ticket IDs are required' });
        }

        const placeholders = ids.map(() => '?').join(',');
        await dbAdapter.query(
            `UPDATE support_tickets SET is_read = true WHERE id IN (${placeholders})`,
            ids
        );

        res.json({ success: true, message: `${ids.length} tickets marked as read` });
    } catch (error) {
        console.error('Error bulk marking tickets as read:', error);
        res.status(500).json({ success: false, error: 'Failed to bulk mark tickets as read' });
    }
});

// Assign single ticket to a portal
router.post('/support-tickets/:id/assign-portal', verifyToken, async (req, res) => {
    try {
        const { id } = req.params;
        const { portalId } = req.body;

        // Fetch ticket's previous portal_id to update counts accurately
        const existing = await dbAdapter.query(
            'SELECT portal_id FROM support_tickets WHERE id = ?',
            [id]
        );
        const oldPortalId = existing?.[0]?.portal_id;

        // portalId can be null to remove assignment
        await dbAdapter.run(
            `UPDATE support_tickets SET portal_id = ? WHERE id = ?`,
            [portalId || null, id]
        );
        
        // Invalidate ticket cache when portal assignment changes
        clearAllCaches('tickets');

        // Update assigned_count for affected portals
        const affected = new Set();
        if (oldPortalId) affected.add(Number(oldPortalId));
        if (portalId) affected.add(Number(portalId));

        for (const pid of affected) {
            const countResult = await dbAdapter.query(
                "SELECT COUNT(*) as count FROM support_tickets WHERE portal_id = ? AND status IN ('open', 'follow_up')",
                [pid]
            );
            const newCount = countResult?.[0]?.count || 0;
            await dbAdapter.run(
                'UPDATE support_portals SET assigned_count = ? WHERE id = ?',
                [newCount, pid]
            );
        }

        invalidateCache('stats');
        res.json({ 
            success: true, 
            message: portalId ? 'Ticket assigned to portal' : 'Ticket removed from portal',
            portalId: portalId || null
        });
    } catch (error) {
        console.error('Error assigning ticket to portal:', error);
        res.status(500).json({ success: false, error: 'Failed to assign ticket to portal' });
    }
});

// Delete single support ticket
router.delete('/support-tickets/:id', verifyToken, async (req, res) => {
    try {
        const { id } = req.params;

        // Get ticket's portal_id before deletion
        const ticket = await dbAdapter.query(
            'SELECT portal_id FROM support_tickets WHERE id = ?',
            [id]
        );

        await dbAdapter.query(
            `DELETE FROM support_tickets WHERE id = ?`,
            [id]
        );
        
        // Update portal's assigned_count if ticket was assigned
        if (ticket[0]?.portal_id) {
            const countResult = await dbAdapter.query(
                'SELECT COUNT(*) as count FROM support_tickets WHERE portal_id = ? AND status = \'open\'',
                [ticket[0].portal_id]
            );
            const newCount = countResult[0]?.count || 0;
            await dbAdapter.run(
                'UPDATE support_portals SET assigned_count = ? WHERE id = ?',
                [newCount, ticket[0].portal_id]
            );
        }
        
        // Invalidate cache after ticket deletion
        invalidateCache('stats');

        res.json({ success: true, message: 'Ticket deleted successfully' });
    } catch (error) {
        console.error('Error deleting support ticket:', error);
        res.status(500).json({ success: false, error: 'Failed to delete support ticket' });
    }
});

// Bulk delete support tickets
router.delete('/support-tickets/bulk/delete', verifyToken, async (req, res) => {
    try {
        const { ids } = req.body;

        if (!ids || !Array.isArray(ids) || ids.length === 0) {
            return res.status(400).json({ success: false, error: 'Ticket IDs are required' });
        }

        // Create placeholders for the IN clause
        const placeholders = ids.map(() => '?').join(',');
        await dbAdapter.query(
            `DELETE FROM support_tickets WHERE id IN (${placeholders})`,
            ids
        );

        // Invalidate cache after bulk ticket deletion
        invalidateCache('stats');

        res.json({ success: true, message: `${ids.length} ticket(s) deleted successfully` });
    } catch (error) {
        console.error('Error bulk deleting support tickets:', error);
        res.status(500).json({ success: false, error: 'Failed to delete tickets' });
    }
});

// ===================================
// Shopper Hub Endpoints
// ===================================

// Get all shoppers with filtering and segmentation (Enhanced with Order details)
router.get('/shoppers', verifyToken, async (req, res) => {
    try {
        let { limit = 100, offset = 0, status, search, startDate, endDate, orderIdFrom, orderIdTo, paymentMethod, deliveryType, sortBy, noLimit } = req.query;
        
        // ENFORCE LIMITS to prevent memory overload
        // noLimit=true raises ceiling to 2000 for export use cases (single-day downloads)
        if (noLimit && noLimit === 'true') {
            const requestedLimit = parseInt(req.query.limit);
            limit = (requestedLimit && requestedLimit > 0 && requestedLimit <= 2000) ? requestedLimit : 2000;
        } else {
            limit = Math.min(parseInt(limit), 500); // Max 500 records per request
        }
        offset = Math.max(0, parseInt(offset));
        
        // CACHE for list queries without search
        // NOTE: cache key MUST include every filter param, otherwise a filtered
        // request collides with an earlier unfiltered response (filter appears broken)
        const cacheKey = `shoppers_list:${limit}:${offset}:${status || 'all'}:${search || 'none'}:${startDate || 'none'}:${endDate || 'none'}:${orderIdFrom || 'none'}:${orderIdTo || 'none'}:${paymentMethod || 'none'}:${deliveryType || 'none'}:${sortBy || 'newest'}`;
        if (!search) { // Only cache if no search term (search results are unique)
            const cached = getCached(cacheKey);
            if (cached) {
                return res.json(cached);
            }
        }
        
        let whereClause = 'WHERE 1=1';
        const params = [];

        // 'shipped' is a derived status: a confirmed shopper whose orders row carries an AWB / shipped status
        const shippedExpr = `(o.awb IS NOT NULL OR o.status = 'shipped')`;
        if (status && status !== 'all') {
            if (status === 'shipped') {
                whereClause += ` AND s.status = 'confirmed' AND ${shippedExpr}`;
            } else if (status === 'confirmed') {
                whereClause += ` AND s.status = 'confirmed' AND NOT COALESCE(${shippedExpr}, false)`;
            } else {
                whereClause += ' AND s.status = ?';
                params.push(status);
            }
        }

        if (search) {
            whereClause += ' AND (s.name LIKE ? OR s.phone LIKE ? OR s.order_id LIKE ?)';
            const searchParam = `%${search}%`;
            params.push(searchParam, searchParam, searchParam);
        }

        if (startDate) {
            // Handle both date-only (YYYY-MM-DD) and datetime (YYYY-MM-DDTHH:mm:ss) formats
            // Convert IST date from frontend to UTC for database query
            const startDateTime = startDate.includes('T') ? startDate : `${startDate} 00:00:00`;
            const utcStartDate = fromISTtoUTC(startDateTime) || startDateTime;
            whereClause += ' AND s.created_at >= ?';
            params.push(utcStartDate);
        }

        if (endDate) {
            // Handle both date-only (YYYY-MM-DD) and datetime (YYYY-MM-DDTHH:mm:ss) formats
            // Convert IST date from frontend to UTC for database query
            const endDateTime = endDate.includes('T') ? endDate : `${endDate} 23:59:59`;
            const utcEndDate = fromISTtoUTC(endDateTime) || endDateTime;
            whereClause += ' AND s.created_at <= ?';
            params.push(utcEndDate);
        }

        // Order ID Range Filter
        if (orderIdFrom) {
            whereClause += ' AND s.order_id >= ?';
            params.push(orderIdFrom);
        }
        if (orderIdTo) {
            whereClause += ' AND s.order_id <= ?';
            params.push(orderIdTo);
        }

        // Payment Method Filter
        if (paymentMethod) {
            whereClause += ' AND s.payment_method = ?';
            params.push(paymentMethod);
        }

        // Delivery Type Filter
        if (deliveryType) {
            whereClause += ' AND s.delivery_type = ?';
            params.push(deliveryType);
        }

        // Determine sort order
        let orderByClause = 'ORDER BY s.created_at DESC';
        if (sortBy === 'oldest') {
            orderByClause = 'ORDER BY s.created_at ASC';
        } else if (sortBy === 'orderIdAsc') {
            orderByClause = 'ORDER BY s.order_id ASC';
        } else if (sortBy === 'orderIdDesc') {
            orderByClause = 'ORDER BY s.order_id DESC';
        }

        // Count total rows - use GROUP BY to count unique order_ids
        // (joins orders so the derived 'shipped'/'confirmed' filters can reference o.*)
        const countSql = `SELECT COUNT(DISTINCT s.order_id) as total FROM store_shoppers s LEFT JOIN orders o ON o.order_id = s.order_id ${whereClause}`;
        const countRes = await dbAdapter.query(countSql, params);
        const total = countRes[0]?.total || 0;

        // Cleanup script ran 2026-04-29 — duplicates eliminated, skip expensive self-join
        const sql = `
            SELECT s.id, s.phone, s.name, s.email, s.order_id, s.address, s.city, s.province, s.zip,
                   s.payment_method, s.order_total, s.delivery_type, s.source,
                   CASE WHEN s.status = 'confirmed' AND ${shippedExpr} THEN 'shipped' ELSE s.status END as status,
                   s.customer_message, s.last_response_at, s.created_at, s.updated_at,
                   s.confirmed_by, s.items_json, s.rto_risk,
                   s.cancel_reason, s.shopify_cancelled_at, s.shopify_refund_amount,
                   o.awb,
                   o.courier_name,
                   COALESCE(s.order_total, o.total) as order_total,
                   o.status as order_status,
                   o.tracking_url
            FROM store_shoppers s
            LEFT JOIN orders o ON o.order_id = s.order_id
            ${whereClause} 
            ${orderByClause}
            LIMIT ? OFFSET ?
        `;
        const queryParams = [...params, parseInt(limit), parseInt(offset)];
        
        const shoppers = await dbAdapter.query(sql, queryParams);

        // Note: Deduplication removed after cleanup script ran on 2026-04-29
        // If duplicates reappear, re-enable the deduplication logic below

        const response = {
            success: true,
            shoppers,
            total,
            page: Math.floor(offset / limit) + 1
        };
        
        res.json(response);
        
        // Cache the response (only if no search)
        if (!search) {
            setCache(cacheKey, response, 'shoppers', 10 * 60 * 1000); // 10 minutes TTL
        }
    } catch (error) {
        console.error('Shoppers fetch error:', error);
        res.status(500).json({ error: 'Failed to fetch shoppers' });
    }
});

// ── Customer Context for Chat Sidebar ──
// Returns all orders, RTOs, and return/exchange requests for a customer
// so the chat sidebar can show full history when an operator opens a chat.
// The aggregation lives in customerContextService so the support desk and
// the storefront Help & Tickets read exactly the same customer history.
router.get('/customer-context/:phone', verifyToken, async (req, res) => {
    try {
        const { phone } = req.params;
        if (!phone) return res.status(400).json({ success: false, error: 'phone required' });
        const CustomerContext = require('../services/customerContextService');
        const ctx = await CustomerContext.build(phone);
        res.json({ success: true, ...ctx });
    } catch (err) {
        console.error('[customer-context] Error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// Update shopper details (Manual Edit)
router.put('/shoppers/:id', verifyToken, requirePermission('edit_orders'), async (req, res) => {
    try {
        const { id } = req.params;
        const { name, phone, order_id, address, city, province, zip, items_json, order_total, delivery_type, payment_method } = req.body;
        logOperatorActivity(req, 'shopper_edit', `Edited shopper ${id}${name ? ` (name: ${name})` : ''}`);

        // Load the current row first so we can diff for the Shopify sync below
        const existingRows = await dbAdapter.select('store_shoppers', { id }, { limit: 1 });
        const existing = existingRows[0];
        if (!existing) {
            return res.status(404).json({ error: 'Shopper not found' });
        }

        const updateData = {
            updated_at: new Date().toISOString()
        };
        if (name !== undefined) updateData.name = name;
        if (phone !== undefined) updateData.phone = phone;
        if (order_id !== undefined) updateData.order_id = order_id;
        if (address !== undefined) updateData.address = address;
        if (city !== undefined) updateData.city = city;
        if (province !== undefined) updateData.province = province;
        if (zip !== undefined) updateData.zip = zip;
        if (items_json !== undefined) updateData.items_json = items_json;
        if (order_total !== undefined) {
            const totalNum = parseFloat(order_total);
            if (isNaN(totalNum) || totalNum < 0) {
                return res.status(400).json({ error: 'Invalid order total' });
            }
            updateData.order_total = totalNum;
        }
        if (delivery_type !== undefined) updateData.delivery_type = delivery_type;
        if (payment_method !== undefined) {
            // Admin can flip COD orders to Prepaid (or back) from the edit modal
            if (!['COD', 'Prepaid'].includes(payment_method)) {
                return res.status(400).json({ error: 'Invalid payment method (COD or Prepaid)' });
            }
            updateData.payment_method = payment_method;
        }

        await dbAdapter.update('store_shoppers', updateData, { id });
        
        // Invalidate cache after shopper update
        invalidateCache('shoppers');

        // Push the edits to Shopify so Shopify + GoKwik stay in sync with the hub
        let shopifySync = null;
        let gokwikSync = null;
        const itemsChanged = items_json !== undefined && items_json !== existing.items_json;
        const paymentChanged = payment_method !== undefined && payment_method !== existing.payment_method;
        const totalChanged = updateData.order_total !== undefined && parseFloat(existing.order_total) !== updateData.order_total;
        const addressChanged = ['address', 'city', 'province', 'zip'].some(
            f => updateData[f] !== undefined && String(existing[f] || '') !== String(updateData[f])
        ) || (name !== undefined && name !== existing.name) || (phone !== undefined && phone !== existing.phone);
        const targetOrderId = updateData.order_id || existing.order_id;
        if ((itemsChanged || paymentChanged) && targetOrderId) {
            try {
                const shopifyService = require('../services/shopifyService');
                let parsedItems = null;
                if (itemsChanged) {
                    try { parsedItems = JSON.parse(items_json); } catch (_) { parsedItems = null; }
                }
                shopifySync = await shopifyService.syncOrderEdits(targetOrderId, {
                    items: parsedItems,
                    paymentMethod: paymentChanged ? payment_method : null
                });
            } catch (syncError) {
                console.error('⚠️ Shopify order sync error (hub still updated):', syncError.message);
                shopifySync = { success: false, actions: [], warnings: [syncError.message] };
            }
        }

        // Mirror shipping-address edits to the Shopify order (best-effort)
        if (addressChanged && targetOrderId) {
            try {
                const shopifyService = require('../services/shopifyService');
                const addrSync = await shopifyService.updateShippingAddress(targetOrderId, {
                    name: name !== undefined ? name : undefined,
                    phone: phone !== undefined ? phone : undefined,
                    address1: address !== undefined ? address : undefined,
                    city: city !== undefined ? city : undefined,
                    state: province !== undefined ? province : undefined,
                    pincode: zip !== undefined ? zip : undefined
                });
                if (!shopifySync) shopifySync = { success: addrSync.success, actions: [], warnings: [] };
                if (addrSync.success) shopifySync.actions.push('Shipping address updated in Shopify');
                else shopifySync.warnings.push(...addrSync.warnings.map(w => `Address sync: ${w}`));
            } catch (addrError) {
                console.error('⚠️ Shopify address sync error (hub still updated):', addrError.message);
                if (!shopifySync) shopifySync = { success: false, actions: [], warnings: [] };
                shopifySync.warnings.push(`Address sync: ${addrError.message}`);
            }
        }

        // Mirror the same edits to GoKwik (no-op until GOKWIK_ORDER_UPDATE_PATH is configured)
        if ((itemsChanged || paymentChanged || totalChanged || addressChanged) && targetOrderId) {
            try {
                const gokwikService = require('../services/gokwikService');
                let parsedItems = null;
                if (itemsChanged) {
                    try { parsedItems = JSON.parse(items_json); } catch (_) { parsedItems = null; }
                }
                gokwikSync = await gokwikService.notifyOrderUpdate(targetOrderId, {
                    ...(parsedItems ? { items: parsedItems } : {}),
                    ...(totalChanged ? { orderTotal: updateData.order_total } : {}),
                    ...(paymentChanged ? { paymentMethod: payment_method } : {}),
                    ...(addressChanged ? { shippingAddress: { name, phone, address, city, state: province, pincode: zip } } : {})
                });
            } catch (gkError) {
                console.error('⚠️ GoKwik order sync error (hub still updated):', gkError.message);
                gokwikSync = { success: false, skipped: false, reason: gkError.message };
            }
        }

        res.json({ success: true, message: 'Shopper updated successfully', shopify_sync: shopifySync, gokwik_sync: gokwikSync });
    } catch (error) {
        console.error('Shopper update error:', error);
        res.status(500).json({ error: 'Failed to update shopper' });
    }
});

// ============================================================
// Order item change requests — the queue behind the website
// order-confirmation edit panel (size / qty / remove on existing
// lines plus new items picked from the live Shopify catalog).
// Rows land in order_item_requests; the hub applies them with one
// click, which mirrors the swap to Shopify AND GoKwik exactly like
// saving in the edit modal (PUT /shoppers/:id above).
// ============================================================

function normalizeItemTitle(t) {
    return String(t == null ? '' : t).trim().toLowerCase().replace(/\s+/g, ' ');
}

// Parse store_shoppers.items_json defensively (GoKwik / Shopify / manual shapes)
function parseShopperItems(itemsJson) {
    try {
        const parsed = JSON.parse(itemsJson || '[]');
        return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
        return [];
    }
}

// Apply a pending request to the shopper's CURRENT items → final items array
// in the hub items_json shape. Unmatched titles are skipped (the request card
// shows them as "not found on the order" so ops can handle manually).
function computeRequestedItems(currentItems, request) {
    const req = request || {};
    const items = (Array.isArray(currentItems) ? currentItems : []).map(i => ({ ...i }));
    const unmatched = [];
    (req.items || []).forEach((ch) => {
        const match = items.find(i => !i.__removed && normalizeItemTitle(i.title || i.name) === normalizeItemTitle(ch.title));
        if (!match) { unmatched.push(ch.title); return; }
        if (ch.remove) { match.__removed = true; return; }
        if (ch.toVariantTitle) {
            match.size = ch.toVariantTitle;
            match.variant_title = ch.toVariantTitle;
        }
        if (ch.qty != null && !isNaN(parseInt(ch.qty, 10))) {
            match.quantity = Math.max(0, parseInt(ch.qty, 10));
        }
    });
    const finalItems = items
        .filter(i => !i.__removed && (parseInt(i.quantity, 10) || 0) > 0)
        .map(({ __removed, ...rest }) => rest);
    (req.adds || []).forEach((ad) => {
        if (!ad || !ad.title) return;
        finalItems.push({
            title: ad.title,
            name: ad.title,
            quantity: Math.max(1, parseInt(ad.quantity, 10) || 1),
            price: parseFloat(ad.price) || 0,
            size: ad.variantTitle || null,
            variant_title: ad.variantTitle || null,
            variant_id: ad.variantId || null,
            product_id: ad.productId || null,
            requested_add: true
        });
    });
    return { items: finalItems, unmatched };
}

function requestItemsTotal(items) {
    return Math.round(items.reduce((sum, i) => sum + (parseFloat(i.price) || 0) * (parseInt(i.quantity, 10) || 1), 0) * 100) / 100;
}

// List requests (hub queue). status=pending|applied|dismissed|all (default pending)
router.get('/order-item-requests', verifyToken, async (req, res) => {
    try {
        const status = String(req.query.status || 'pending').toLowerCase();
        const params = [];
        let whereClause = '';
        if (status !== 'all') {
            whereClause = 'WHERE r.status = ?';
            params.push(status);
        }
        const rows = await dbAdapter.query(
            `SELECT r.id, r.shopper_id, r.order_id, r.phone, r.request, r.summary, r.status,
                    r.created_at, r.resolved_at, r.resolved_by, r.resolution_note,
                    s.name AS customer_name, s.payment_method, s.order_total, s.status AS shopper_status,
                    s.items_json, o.awb
             FROM order_item_requests r
             LEFT JOIN store_shoppers s ON s.id = r.shopper_id
             LEFT JOIN orders o ON o.order_id = s.order_id
             ${whereClause}
             ORDER BY r.created_at DESC
             LIMIT 200`,
            params
        );
        // Attach the live item snapshot so the hub can render current → requested
        const requests = (rows || []).map(r => {
            let request = r.request;
            if (typeof request === 'string') { try { request = JSON.parse(request); } catch (_) { request = { items: [], adds: [] }; } }
            const currentItems = parseShopperItems(r.items_json);
            const preview = computeRequestedItems(currentItems, request);
            return {
                ...r,
                request,
                current_items: currentItems,
                proposed_items: preview.items,
                proposed_total: requestItemsTotal(preview.items),
                unmatched_titles: preview.unmatched,
                shipped: !!r.awb
            };
        });
        res.json({ success: true, requests });
    } catch (error) {
        console.error('Item requests fetch error:', error);
        res.status(500).json({ success: false, error: 'Failed to fetch item requests' });
    }
});

// One-click apply: writes the requested items onto the hub row, mirrors to
// Shopify + GoKwik, acks the customer on WhatsApp. Optional body overrides
// { items?, order_total?, payment_method? } when the admin tweaked in the picker.
router.post('/order-item-requests/:id/apply', verifyToken, requirePermission('edit_orders'), async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!id) return res.status(400).json({ error: 'Invalid request id' });

        const reqRows = await dbAdapter.query('SELECT * FROM order_item_requests WHERE id = ?', [id]);
        const requestRow = reqRows && reqRows[0];
        if (!requestRow) return res.status(404).json({ error: 'Request not found' });
        if (requestRow.status !== 'pending') {
            return res.status(409).json({ error: `Request already ${requestRow.status}` });
        }

        const shopperRows = await dbAdapter.query(
            'SELECT * FROM store_shoppers WHERE id = ? OR order_id = ? ORDER BY created_at DESC LIMIT 1',
            [String(requestRow.shopper_id || ''), requestRow.order_id]
        );
        const shopper = shopperRows && shopperRows[0];
        if (!shopper) return res.status(404).json({ error: 'Shopper row not found' });

        // A cancelled order must not be resurrected by a one-click apply
        if (String(shopper.status || '').toLowerCase() === 'cancelled') {
            return res.status(409).json({ error: 'Order is cancelled in the hub — resolve that first' });
        }

        // Fail-closed shipped check (same rule as the website endpoints)
        const shippedRows = await dbAdapter.query(
            `SELECT 1 FROM orders WHERE order_id = ? AND (awb IS NOT NULL OR status = 'shipped') LIMIT 1`,
            [shopper.order_id]
        );
        if (shippedRows && shippedRows.length) {
            return res.status(409).json({ error: 'Order already shipped — apply is closed', shipped: true });
        }

        let request = requestRow.request;
        if (typeof request === 'string') { try { request = JSON.parse(request); } catch (_) { request = { items: [], adds: [] }; } }

        // Final items: admin-provided array wins (they may have adjusted price/qty
        // in the editor); otherwise compute current + request.
        let finalItems;
        if (Array.isArray(req.body && req.body.items) && req.body.items.length) {
            finalItems = req.body.items.slice(0, 30).map(i => ({
                title: String(i.title || i.name || 'Product').trim().slice(0, 150),
                quantity: Math.min(50, Math.max(1, parseInt(i.quantity, 10) || 1)),
                price: Math.min(999999, Math.max(0, parseFloat(i.price) || 0)),
                size: i.size || i.variant_title || null,
                variant_title: i.variant_title || i.size || null,
                product_id: i.product_id || null,
                variant_id: i.variant_id || null
            }));
        } else {
            finalItems = computeRequestedItems(parseShopperItems(shopper.items_json), request).items;
        }
        if (!finalItems.length) {
            return res.status(400).json({ error: 'Applying this request would leave the order with no items' });
        }

        const itemsJson = JSON.stringify(finalItems);
        const newTotal = req.body && req.body.order_total != null && !isNaN(parseFloat(req.body.order_total))
            ? Math.max(0, parseFloat(req.body.order_total))
            : requestItemsTotal(finalItems);
        const paymentMethod = req.body && ['COD', 'Prepaid'].includes(req.body.payment_method) ? req.body.payment_method : null;
        const nowIso = new Date().toISOString();

        // Applying an approved request IS the customer's confirmation with the new
        // items, so the order leaves the "Edits" queue and becomes confirmed.
        const nowConfirmed = String(shopper.status || '') === 'edit_details';

        const updateData = {
            items_json: itemsJson,
            order_total: newTotal,
            updated_at: nowIso,
            customer_message: `Customer item change request applied by ${req.admin && req.admin.username ? req.admin.username : 'team'} (request #${id})${nowConfirmed ? ' — order confirmed' : ''}`
        };
        if (nowConfirmed) {
            updateData.status = 'confirmed';
            // Same human-approval signal as the status route above. Note this path
            // deliberately does NOT rewrite confirmed_by: the order reached
            // edit_details through the WhatsApp bot and changing the channel here
            // would move rows between buckets the existing method analytics counts.
            const actor = operatorIdentity(req);
            if (actor) updateData.confirmed_by_operator = actor;
        }
        if (paymentMethod) updateData.payment_method = paymentMethod;
        await dbAdapter.update('store_shoppers', updateData, { id: shopper.id });
        invalidateCache('shoppers');

        // Mirror to Shopify, then GoKwik — same pair of calls the edit modal uses
        let shopifySync = null;
        let gokwikSync = null;
        try {
            const shopifyService = require('../services/shopifyService');
            shopifySync = await shopifyService.syncOrderEdits(shopper.order_id, {
                items: finalItems,
                paymentMethod
            });
        } catch (syncError) {
            console.error('⚠️ Shopify item-request sync error (hub still updated):', syncError.message);
            shopifySync = { success: false, actions: [], warnings: [syncError.message] };
        }
        try {
            const gokwikService = require('../services/gokwikService');
            gokwikSync = await gokwikService.notifyOrderUpdate(shopper.order_id, {
                items: finalItems,
                orderTotal: newTotal,
                ...(paymentMethod ? { paymentMethod } : {})
            });
        } catch (gkError) {
            console.error('⚠️ GoKwik item-request sync error (hub still updated):', gkError.message);
            gokwikSync = { success: false, skipped: false, reason: gkError.message };
        }

        await dbAdapter.query(
            `UPDATE order_item_requests
             SET status = 'applied', resolved_at = ?, resolved_by = ?, resolution_note = ?
             WHERE id = ?`,
            [nowIso, String((req.admin && (req.admin.username || req.admin.role)) || 'team'), `total ₹${newTotal}`, id]
        );

        // Ack the customer on WhatsApp (best effort, like the other actions)
        try {
            const phone = String(shopper.phone || '').replace(/\D/g, '').slice(-10);
            if (phone.length === 10) {
                await whatsappService.sendMessage(phone, `✏️ *Edit Applied — Order ${shopper.order_id}*\n\n▫️ Your item changes have been applied to the order.\n▫️ Updated total: ₹${newTotal}${nowConfirmed ? '\n▫️ Your order is now *confirmed*.' : '\n▫️ We will ship the updated items. Thank you!'}`);
            }
        } catch (waErr) {
            console.warn('[ItemRequests] WhatsApp ack skipped:', waErr.message);
        }

        logOperatorActivity(req, 'item_request_apply', `Applied request #${id} for ${shopper.order_id} (total ₹${newTotal})${nowConfirmed ? ' — order confirmed' : ''}`);
        res.json({
            success: true,
            items: finalItems,
            order_total: newTotal,
            order_status: nowConfirmed ? 'confirmed' : shopper.status,
            shopify_sync: shopifySync,
            gokwik_sync: gokwikSync
        });
    } catch (error) {
        console.error('Item request apply error:', error);
        res.status(500).json({ error: 'Failed to apply item request' });
    }
});

// Close a request without applying (declined, or applied through another path
// such as the edit modal which already synced Shopify + GoKwik itself)
router.post('/order-item-requests/:id/dismiss', verifyToken, requirePermission('edit_orders'), async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!id) return res.status(400).json({ error: 'Invalid request id' });
        const status = req.body && req.body.status === 'applied' ? 'applied' : 'dismissed';
        const note = String((req.body && req.body.note) || '').slice(0, 300);
        const requestRows = await dbAdapter.query('SELECT shopper_id, order_id FROM order_item_requests WHERE id = ?', [id]);
        if (!requestRows || !requestRows.length) return res.status(404).json({ error: 'Item request not found' });
        const result = await dbAdapter.query(
            `UPDATE order_item_requests
             SET status = ?, resolved_at = ?, resolved_by = ?, resolution_note = ?
             WHERE id = ? AND status = 'pending'
             RETURNING id`,
            [status, new Date().toISOString(), String((req.admin && (req.admin.username || req.admin.role)) || 'team'), note, id]
        );
        if (!result || !result.length) return res.status(409).json({ error: 'Request is no longer pending' });

        // Closing a request as applied ("saved through the editor") is the same
        // approval — an order sitting in the Edits queue moves to Confirmed.
        let orderConfirmed = false;
        if (status === 'applied') {
            try {
                const flip = await dbAdapter.query(
                    `UPDATE store_shoppers
                     SET status = 'confirmed', updated_at = ?, confirmed_by_operator = COALESCE(?, confirmed_by_operator)
                     WHERE status = 'edit_details' AND (id = ? OR order_id = ?)
                     RETURNING id`,
                    [new Date().toISOString(), operatorIdentity(req), String(requestRows[0].shopper_id || ''), String(requestRows[0].order_id || '')]
                );
                orderConfirmed = !!(flip && flip.length);
                if (orderConfirmed) invalidateCache('shoppers');
            } catch (flipErr) {
                console.warn('[ItemRequests] auto-confirm on close failed (non-fatal):', flipErr.message);
            }
        }

        logOperatorActivity(req, 'item_request_dismiss', `Closed request #${id} as ${status}${note ? ` (${note})` : ''}${orderConfirmed ? ' — order confirmed' : ''}`);
        res.json({ success: true, status, order_confirmed: orderConfirmed });
    } catch (error) {
        console.error('Item request dismiss error:', error);
        res.status(500).json({ error: 'Failed to close item request' });
    }
});

// Live shipping address from the Shopify order — used by the edit modal's
// "Pull from Shopify" button so hub address fields can be re-synced
router.get('/shoppers/:id/shopify-address', verifyToken, async (req, res) => {
    try {
        const rows = await dbAdapter.select('store_shoppers', { id: req.params.id }, { limit: 1 });
        const shopper = rows[0];
        if (!shopper) return res.status(404).json({ success: false, error: 'Shopper not found' });
        if (!shopper.order_id) return res.status(400).json({ success: false, error: 'Shopper has no order ID' });

        const shopifyService = require('../services/shopifyService');
        const address = await shopifyService.getShippingAddress(shopper.order_id);
        if (!address) return res.status(404).json({ success: false, error: 'No shipping address found on the Shopify order' });

        res.json({ success: true, address });
    } catch (error) {
        console.error('Shopify address fetch error:', error);
        res.status(500).json({ success: false, error: 'Failed to fetch address from Shopify' });
    }
});

// Shopify product catalog for the edit-order product picker (cached 10 min in service)
router.get('/shopify/products', verifyToken, async (req, res) => {
    try {
        const shopifyService = require('../services/shopifyService');
        const catalog = await shopifyService.getProductCatalog(req.query.refresh === '1');
        res.json({ success: true, products: catalog });
    } catch (error) {
        console.error('Shopify catalog fetch error:', error);
        res.status(500).json({ error: 'Failed to fetch product catalog' });
    }
});

// Send the customer a WhatsApp notice about a manual cancellation.
// Delegates to whatsappService.sendOrderCancellationNotice, which uses the
// Meta template order_cancelled_v1 and falls back to a plain session message
// while the template is pending approval or if the template call fails.
async function notifyCustomerOfCancellation(shopper, reason) {
    if (!shopper?.phone) return false;
    const isPrepaid = shopper.payment_method && !/cod|cash on delivery/i.test(String(shopper.payment_method));
    const amount = parseFloat(shopper.order_total) || 0;
    const refundNote = isPrepaid
        ? `Your prepaid amount of ₹${amount.toLocaleString('en-IN')} will be refunded to the original payment method within 5-7 business days.`
        : 'This was a Cash on Delivery order, so no refund is applicable.';
    return await whatsappService.sendOrderCancellationNotice(
        shopper.phone,
        shopper.name || 'Customer',
        shopper.order_id || 'N/A',
        reason,
        refundNote
    );
}

// Which hub identity performed a shopper lifecycle action. `confirmed_by` already
// records the CHANNEL (manual / whatsapp / website); this records the person, so
// the analytics panel can answer "confirmed by which operator". Resolved from the
// JWT, never from the request body. The master admin resolves to its login name
// ('shopper_admin' for the hub passcode, ADMIN_USERNAME for the backend), which is
// exactly what separates owner-made confirms from operator-made ones — activity
// logging skips admin entirely (see logOperatorActivity), so without this column
// there is no way to attribute those rows at all.
function operatorIdentity(req) {
    const identity = req.admin || {};
    const raw = identity.username || (identity.role === 'admin' ? 'admin' : null);
    return raw ? String(raw).slice(0, 100) : null;
}

// Update shopper status manually (Confirm/Reject)
router.post('/shoppers/:id/status', verifyToken, requirePermission('edit_orders'), async (req, res) => {
    try {
        const { id } = req.params;
        const { status } = req.body;

        if (!['pending', 'confirmed', 'cancelled', 'edit_details'].includes(status)) {
            return res.status(400).json({ error: 'Invalid status' });
        }

        // Manual cancellations must carry a reason — it is stored on the order
        // and included in the WhatsApp notice sent to the customer.
        // (Customer-initiated WhatsApp cancels are stamped 'AUTO' by the bot.)
        const reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';
        if (status === 'cancelled' && !reason) {
            return res.status(400).json({ error: 'Cancellation reason is required' });
        }

        // Previous status (before this update) — a re-cancel must not re-notify the customer
        const prevRows = await dbAdapter.select('store_shoppers', { id }, { limit: 1 });
        const wasAlreadyCancelled = status === 'cancelled' && prevRows[0]?.status === 'cancelled';
        logOperatorActivity(req, 'status_update', `Shopper ${id} → ${status}${status === 'cancelled' ? ` (reason: ${reason})` : ''}`);

        const updateData = { 
            status, 
            updated_at: new Date().toISOString()
        };

        // Track confirmation method for non-pending statuses
        if (['confirmed', 'cancelled', 'edit_details'].includes(status)) {
            updateData.confirmed_by = 'manual';
            const actor = operatorIdentity(req);
            if (actor) updateData.confirmed_by_operator = actor;
        }
        if (status === 'cancelled') {
            updateData.cancel_reason = reason;
        }

        await dbAdapter.update('store_shoppers', updateData, { id });

        // If the order was already shipped, cancel the shipment at its carrier too
        let shipmentCancellation = null;
        let whatsappNotified = null;
        if (status === 'cancelled') {
            try {
                const shopperRows = await dbAdapter.select('store_shoppers', { id }, { limit: 1 });
                const shopper = shopperRows[0];
                const orderId = shopper?.order_id;
                if (orderId) {
                    const shipping = require('../services/shippingService');
                    shipmentCancellation = await shipping.cancelActiveShipmentForOrder(orderId);
                    if (shipmentCancellation.hadShipment && !shipmentCancellation.cancelled) {
                        console.error(`⚠️ Order ${orderId} cancelled in hub but carrier cancellation failed: ${shipmentCancellation.error}`);
                    } else if (shipmentCancellation.cancelled) {
                        console.log(`📦 Cancelled shipment (AWB: ${shipmentCancellation.awb}) at ${shipmentCancellation.carrier} for order ${orderId}`);
                    }
                }
                // Notify the customer on WhatsApp with the reason — only on the
                // first cancel (re-cancelling must not spam the customer again)
                if (!wasAlreadyCancelled) {
                    whatsappNotified = await notifyCustomerOfCancellation(shopper, reason);
                }
            } catch (shipError) {
                console.error('⚠️ Carrier cancellation check failed (order status still updated):', shipError.message);
                shipmentCancellation = { hadShipment: true, cancelled: false, error: shipError.message };
            }
        }

        // Invalidate cache after shopper status change
        invalidateCache('shoppers');

        let message = `Status updated to ${status}`;
        if (shipmentCancellation?.cancelled) {
            message += ` — shipment (AWB: ${shipmentCancellation.awb}) cancelled at ${shipmentCancellation.carrier}`;
        } else if (shipmentCancellation?.hadShipment && !shipmentCancellation.cancelled) {
            message += ` — but carrier cancellation FAILED: ${shipmentCancellation.error}. Cancel it manually from the shipments drawer.`;
        }
        if (status === 'cancelled' && whatsappNotified === true) {
            message += ' — customer notified on WhatsApp';
        }
        res.json({ success: true, message, shipmentCancellation, whatsappNotified });
    } catch (error) {
        console.error('Shopper status update error:', error);
        res.status(500).json({ error: 'Failed to update status' });
    }
});

// Bulk delete shoppers
router.delete('/shoppers/bulk', verifyToken, requirePermission('edit_orders'), async (req, res) => {
    try {
        const { ids } = req.body;
        if (!ids || !Array.isArray(ids) || ids.length === 0) {
            return res.status(400).json({ error: 'No IDs provided' });
        }
        logOperatorActivity(req, 'shopper_delete', `Bulk deleted ${ids.length} shoppers`);

        const placeholders = ids.map(() => '?').join(',');
        const sql = `DELETE FROM store_shoppers WHERE id IN (${placeholders})`;
        await dbAdapter.query(sql, ids);

        // Invalidate cache after bulk shopper deletion
        invalidateCache('shoppers');
        res.json({ success: true, message: `Successfully deleted ${ids.length} records` });
    } catch (error) {
        console.error('Shoppers bulk delete error:', error);
        res.status(500).json({ error: 'Failed to delete shoppers' });
    }
});

// Cancel a shopper's order in Shopify (optionally refunding prepaid orders).
// Powers the Shoppers Hub "Cancel in Shopify & Refund" premium bulk action —
// the hub loops over selected cancelled orders and calls this once per order.
router.post('/shoppers/:id/shopify-cancel', verifyToken, requirePermission('edit_orders'), async (req, res) => {
    try {
        const { id } = req.params;
        const refundPrepaid = req.body?.refundPrepaid !== false;

        const rows = await dbAdapter.select('store_shoppers', { id }, { limit: 1 });
        const shopper = rows[0];
        if (!shopper) return res.status(404).json({ success: false, error: 'Shopper not found' });
        if (!shopper.order_id) return res.status(400).json({ success: false, error: 'Shopper has no order ID' });

        logOperatorActivity(req, 'shopify_cancel', `Shopper ${id} (order ${shopper.order_id}) → Shopify cancel${refundPrepaid ? ' + prepaid refund' : ''}`);

        const shopifyService = require('../services/shopifyService');
        const result = await shopifyService.cancelAndRefundOrder(shopper.order_id, { refundPrepaid });

        console.log(`🔍 [shopify-cancel] Shopper ${id}, order ${shopper.order_id}: cancelled=${result.cancelled}, refunded=${result.refunded}, refundAmount=${result.refundAmount}, refundSkipped=${result.refundSkipped}, error=${result.error}`);

        if (!result.cancelled) {
            return res.status(502).json({ success: false, error: result.error || 'Shopify cancellation failed', result });
        }

        // Persist the channel-sync state so the hub shows the "Synced" badge
        // on this cancelled order (cancelled on the order channel itself).
        try {
            await dbAdapter.update('store_shoppers', {
                shopify_cancelled_at: new Date().toISOString(),
                shopify_refund_amount: result.refunded ? (result.refundAmount || null) : null,
                updated_at: new Date().toISOString()
            }, { id });
            invalidateCache('shoppers');
        } catch (syncErr) {
            console.warn(`⚠️ Could not persist Shopify cancel sync flag for shopper ${id}:`, syncErr.message);
        }

        res.json({ success: true, result });
    } catch (error) {
        console.error('Shopify cancel error:', error);
        res.status(500).json({ success: false, error: 'Failed to cancel order in Shopify' });
    }
});

// Get customers with 2+ orders within 24 hours
router.get('/shoppers/multi-orders', verifyToken, async (req, res) => {
    try {
        const { status, search, startDate, endDate, minOrders = '2', sort = 'newest' } = req.query;
        const minOrdersNum = parseInt(minOrders) || 2;

        // Build date filter clause for the self-join
        let dateJoinClause = '';
        const joinParams = [];
        if (startDate && endDate) {
            // Convert IST dates from frontend to UTC for database query
            const utcStartDate1 = fromISTtoUTC(startDate + ' 00:00:00') || (startDate + ' 00:00:00');
            const utcEndDate1 = fromISTtoUTC(endDate + ' 23:59:59') || (endDate + ' 23:59:59');
            dateJoinClause = ` AND s1.created_at >= ? AND s1.created_at <= ? AND s2.created_at >= ? AND s2.created_at <= ?`;
            joinParams.push(utcStartDate1, utcEndDate1, utcStartDate1, utcEndDate1);
        } else if (startDate) {
            const utcStartDate = fromISTtoUTC(startDate + ' 00:00:00') || (startDate + ' 00:00:00');
            dateJoinClause = ` AND s1.created_at >= ? AND s2.created_at >= ?`;
            joinParams.push(utcStartDate, utcStartDate);
        } else if (endDate) {
            const utcEndDate = fromISTtoUTC(endDate + ' 23:59:59') || (endDate + ' 23:59:59');
            dateJoinClause = ` AND s1.created_at <= ? AND s2.created_at <= ?`;
            joinParams.push(utcEndDate, utcEndDate);
        }

        // Find phones with 2+ orders where at least one pair is within 24 hours (86400 seconds)
        const multiOrderPhonesSql = `
            SELECT DISTINCT s1.phone
            FROM store_shoppers s1
            JOIN store_shoppers s2 ON s1.phone = s2.phone
                AND s1.id != s2.id
                AND ABS(EXTRACT(EPOCH FROM (s1.created_at - s2.created_at))) <= 86400
                ${dateJoinClause}
        `;
        const phoneRows = await dbAdapter.query(multiOrderPhonesSql, joinParams);
        const phones = phoneRows.map(r => r.phone);

        if (phones.length === 0) {
            return res.json({ success: true, groups: [], totalCustomers: 0, totalOrders: 0, statusCounts: { all: 0, pending: 0, confirmed: 0, cancelled: 0, edit_details: 0 } });
        }

        // Fetch all orders for those phones with optional status filter
        const placeholders = phones.map(() => '?').join(',');;
        let statusClause = '';
        const ordersParams = [...phones];
        if (status && status !== 'all') {
            statusClause = ' AND s.status = ?';
            ordersParams.push(status);
        }

        // Date filter on orders query
        let orderDateClause = '';
        if (startDate) {
            orderDateClause += ' AND s.created_at >= ?';
            const utcStartDate = fromISTtoUTC(startDate + ' 00:00:00') || (startDate + ' 00:00:00');
            ordersParams.push(utcStartDate);
        }
        if (endDate) {
            orderDateClause += ' AND s.created_at <= ?';
            const utcEndDate = fromISTtoUTC(endDate + ' 23:59:59') || (endDate + ' 23:59:59');
            ordersParams.push(utcEndDate);
        }

        const ordersSql = `
            SELECT s.*, 
                   (SELECT o.awb FROM orders o WHERE o.order_id = s.order_id LIMIT 1) as awb,
                   (SELECT o.courier_name FROM orders o WHERE o.order_id = s.order_id LIMIT 1) as courier_name,
                   (SELECT o.tracking_url FROM orders o WHERE o.order_id = s.order_id LIMIT 1) as tracking_url,
                   (SELECT o.status FROM orders o WHERE o.order_id = s.order_id LIMIT 1) as order_status
            FROM store_shoppers s
            WHERE s.phone IN (${placeholders})
            ${statusClause}
            ${orderDateClause}
            ORDER BY s.phone, s.created_at DESC
        `;
        const orders = await dbAdapter.query(ordersSql, ordersParams);

        // Group by phone with deduplication by order_id
        const groupsMap = {};
        let totalOrders = 0;

        for (const order of orders) {
            const phone = order.phone;
            if (!groupsMap[phone]) {
                groupsMap[phone] = {
                    phone,
                    name: order.name || 'Unknown Customer',
                    orders: [],
                    seenOrderIds: new Set()
                };
            }
            
            // Skip if this order_id was already added for this phone
            if (groupsMap[phone].seenOrderIds.has(order.order_id)) {
                continue;
            }
            
            groupsMap[phone].seenOrderIds.add(order.order_id);
            groupsMap[phone].orders.push(order);
            totalOrders++;
        }
        
        // Clean up the temporary Set
        Object.values(groupsMap).forEach(g => delete g.seenOrderIds);

        // Only include groups with minOrders+ orders
        let groups = Object.values(groupsMap).filter(g => g.orders.length >= minOrdersNum);

        // Search filter
        if (search) {
            const q = search.toLowerCase();
            groups = groups.filter(g =>
                (g.name || '').toLowerCase().includes(q) ||
                (g.phone || '').includes(q) ||
                g.orders.some(o => (o.order_id || '').toLowerCase().includes(q))
            );
        }

        // Compute total value per group for sorting
        for (const g of groups) {
            g.totalValue = g.orders.reduce((sum, o) => sum + (Number(o.order_total) || 0), 0);
            g.latestOrderDate = g.orders.reduce((latest, o) => {
                const d = new Date(o.created_at);
                return d > latest ? d : latest;
            }, new Date(0));
            g.earliestOrderDate = g.orders.reduce((earliest, o) => {
                const d = new Date(o.created_at);
                return d < earliest ? d : earliest;
            }, new Date());
        }

        // Sort
        switch (sort) {
            case 'oldest':
                groups.sort((a, b) => a.earliestOrderDate - b.earliestOrderDate);
                break;
            case 'order_count_desc':
                groups.sort((a, b) => b.orders.length - a.orders.length);
                break;
            case 'order_count_asc':
                groups.sort((a, b) => a.orders.length - b.orders.length);
                break;
            case 'total_desc':
                groups.sort((a, b) => b.totalValue - a.totalValue);
                break;
            case 'total_asc':
                groups.sort((a, b) => a.totalValue - b.totalValue);
                break;
            case 'name_asc':
                groups.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
                break;
            case 'name_desc':
                groups.sort((a, b) => (b.name || '').localeCompare(a.name || ''));
                break;
            case 'recent_order':
                groups.sort((a, b) => b.latestOrderDate - a.latestOrderDate);
                break;
            case 'newest':
            default:
                groups.sort((a, b) => b.earliestOrderDate - a.earliestOrderDate);
                break;
        }

        // Compute status counts across ALL groups (unfiltered by status for pill counts)
        // We need a separate count without status filter
        let statusCountsParams = [...phones];
        const statusCountSql = `
            SELECT s.status, COUNT(*) as cnt
            FROM store_shoppers s
            WHERE s.phone IN (${placeholders})
            GROUP BY s.status
        `;
        const statusRows = await dbAdapter.query(statusCountSql, statusCountsParams);
        const statusCounts = { all: 0, pending: 0, confirmed: 0, cancelled: 0, edit_details: 0 };
        for (const row of statusRows) {
            const s = (row.status || 'pending').replace(' ', '_');
            if (statusCounts.hasOwnProperty(s)) statusCounts[s] = row.cnt;
            statusCounts.all += row.cnt;
        }

        // Total value across filtered groups
        const totalValue = groups.reduce((sum, g) => sum + g.totalValue, 0);
        const avgValue = totalOrders > 0 ? totalValue / totalOrders : 0;

        res.json({
            success: true,
            groups,
            totalCustomers: groups.length,
            totalOrders,
            totalValue,
            avgValue,
            statusCounts
        });
    } catch (error) {
        console.error('Multi-orders fetch error:', error);
        res.status(500).json({ error: 'Failed to fetch multi-orders' });
    }
});

// Export shoppers to Excel
router.get('/shoppers/export', verifyToken, requirePermission('export'), async (req, res) => {
    try {
        const { status, search, startDate, endDate, orderIdFrom, orderIdTo, format = 'xlsx', exportType } = req.query;
        logOperatorActivity(req, 'export', `Shoppers export (status: ${status || 'all'}, format: ${format})`);
        
        let whereClause = 'WHERE 1=1';
        const params = [];

        // Same derived 'shipped' status semantics as the /shoppers list endpoint
        const shippedExpr = `(o.awb IS NOT NULL OR o.status = 'shipped')`;
        if (status && status !== 'all') {
            if (status === 'shipped') {
                whereClause += ` AND s.status = 'confirmed' AND ${shippedExpr}`;
            } else if (status === 'confirmed') {
                whereClause += ` AND s.status = 'confirmed' AND NOT COALESCE(${shippedExpr}, false)`;
            } else {
                whereClause += ' AND s.status = ?';
                params.push(status);
            }
        }
        if (search) {
            whereClause += ' AND (s.name LIKE ? OR s.phone LIKE ? OR s.order_id LIKE ?)';
            const searchParam = `%${search}%`;
            params.push(searchParam, searchParam, searchParam);
        }
        if (startDate) {
            // Handle both date-only (YYYY-MM-DD) and datetime (YYYY-MM-DDTHH:mm:ss) formats
            // Convert IST date from frontend to UTC for database query
            const startDateTime = startDate.includes('T') ? startDate : `${startDate} 00:00:00`;
            const utcStartDateTime = fromISTtoUTC(startDateTime) || startDateTime;
            whereClause += ' AND s.created_at >= ?';
            params.push(utcStartDateTime);
        }
        if (endDate) {
            // Handle both date-only (YYYY-MM-DD) and datetime (YYYY-MM-DDTHH:mm:ss) formats
            // Convert IST date from frontend to UTC for database query
            const endDateTime = endDate.includes('T') ? endDate : `${endDate} 23:59:59`;
            const utcEndDateTime = fromISTtoUTC(endDateTime) || endDateTime;
            whereClause += ' AND s.created_at <= ?';
            params.push(utcEndDateTime);
        }
        // Order ID Range Filter for Export
        if (orderIdFrom) {
            whereClause += ' AND s.order_id >= ?';
            params.push(orderIdFrom);
        }
        if (orderIdTo) {
            whereClause += ' AND s.order_id <= ?';
            params.push(orderIdTo);
        }

        const sql = `
            SELECT s.name, s.phone, s.email, s.order_id, s.address, s.city, s.province, s.zip, s.country, 
                   s.payment_method, s.items_json,
                   CASE WHEN s.status = 'confirmed' AND ${shippedExpr} THEN 'shipped' ELSE s.status END as status,
                   s.created_at, s.customer_message,
                   s.delivery_type, COALESCE(s.order_total, o.total) as order_total,
                   o.awb, o.courier_name
            FROM store_shoppers s
            INNER JOIN (
                SELECT order_id, MAX(updated_at) as max_updated
                FROM store_shoppers
                GROUP BY order_id
            ) latest_s ON s.order_id = latest_s.order_id AND s.updated_at = latest_s.max_updated
            LEFT JOIN orders o ON s.order_id = o.order_id
            ${whereClause} 
            ORDER BY s.created_at DESC
            LIMIT 5000
        `;
        const shoppers = await dbAdapter.query(sql, params);

        // Format data for export
        const exportData = shoppers.map(s => {
            // Parse items_json into readable product string
            let productsStr = '';
            try {
                const items = JSON.parse(s.items_json || '[]');
                productsStr = items.map(item => {
                    let size = item.size || item.variant_size || item.product_size || '';
                    if (!size && item.variant_title) {
                        const sizeMatch = item.variant_title.match(/Size:\s*(\w+)/i) || item.variant_title.match(/\b(S|M|L|XL|XXS|XS|XXL|XXXL|Free Size|One Size)\b/i);
                        if (sizeMatch) size = sizeMatch[1].toUpperCase();
                    }
                    const sizePart = size ? ` (${size})` : '';
                    return `${item.title || item.name || 'Product'}${sizePart} x${item.quantity || 1}`;
                }).join('; ');
            } catch (e) {
                productsStr = s.items_json || '';
            }

            // Determine delivery type
            const deliveryType = s.delivery_type || 'Standard';

            // Format status for readability
            const statusMap = {
                'pending': 'Pending',
                'confirmed': 'Confirmed',
                'shipped': 'Shipped',
                'cancelled': 'Cancelled',
                'edit_details': 'Edit Details'
            };
            const statusDisplay = statusMap[s.status] || (s.status ? s.status.charAt(0).toUpperCase() + s.status.slice(1) : 'Pending');

            return {
                'Name': s.name || '',
                'Phone': s.phone || '',
                'Email': s.email || '',
                'Order ID': s.order_id || '',
                'Status': statusDisplay,
                'Order Total': s.order_total || '',
                'Payment Method': s.payment_method || '',
                'Delivery Type': deliveryType,
                'Products': productsStr,
                'Address': s.address || '',
                'City': s.city || '',
                'Province': s.province || '',
                'ZIP': s.zip || '',
                'Country': s.country || '',
                'AWB': s.awb || '',
                'Courier': s.courier_name || '',
                'Customer Message': s.customer_message || '',
                'Created At (IST)': formatDateForExport(s.created_at) || ''
            };
        });

        // Handle different export formats
        if (format === 'csv') {
            const ws = getXlsx().utils.json_to_sheet(exportData);
            const csv = getXlsx().utils.sheet_to_csv(ws);
            const istDate = toIST(new Date(), 'date');
            res.setHeader('Content-Type', 'text/csv');
            res.setHeader('Content-Disposition', `attachment; filename=shoppers_${istDate}.csv`);
            return res.send(csv);
        }

        // Create Excel workbook
        const wb = getXlsx().utils.book_new();
        const ws = getXlsx().utils.json_to_sheet(exportData);
        getXlsx().utils.book_append_sheet(wb, ws, exportType === 'daily' ? "Daily Report" : "Shoppers");

        const buffer = getXlsx().write(wb, { type: 'buffer', bookType: 'xlsx' });

        const istDate = toIST(new Date(), 'date');
        const filename = exportType === 'daily' 
            ? `daily_report_${istDate}.xlsx`
            : `shoppers_${status || 'all'}_${istDate}.xlsx`;

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename=${filename}`);
        res.send(buffer);
    } catch (error) {
        console.error('Shoppers export error:', error);
        res.status(500).json({ error: 'Failed to export shoppers' });
    }
});

// Inbox Export - export orders/messages from inbox with filters
router.get('/inbox/export', verifyToken, requirePermission('export'), async (req, res) => {
    try {
        const { tab = 'confirmed', startDate, endDate, confirmedBy, paymentMethod, deliveryType, search, format = 'xlsx', orderIds, dateField = 'updated_at', operator } = req.query;
        logOperatorActivity(req, 'export', `Inbox export (tab: ${tab}, format: ${format})`);

        // Validate dateField
        const validDateFields = ['created_at', 'updated_at'];
        const safeDateField = validDateFields.includes(dateField) ? dateField : 'updated_at';

        // Operator attribution follows the same admin-only rule as the inbox list
        // and the analytics panel, so an exported sheet cannot carry a column the
        // operator UI is not allowed to show.
        const canSeeOperator = req.admin && req.admin.role === 'admin';
        const operatorFilter = canSeeOperator && operator ? String(operator).slice(0, 100) : null;

        let whereClause = 'WHERE 1=1';
        const params = [];

        if (tab === 'confirmed') {
            whereClause += ' AND s.status = ?';
            params.push('confirmed');

            if (startDate) {
                const startDateTime = startDate.includes('T') ? startDate : `${startDate} 00:00:00`;
                const utcStartDate = fromISTtoUTC(startDateTime) || startDateTime;
                whereClause += ` AND s.${safeDateField} >= ?`;
                params.push(utcStartDate);
            }
            if (endDate) {
                const endDateTime = endDate.includes('T') ? endDate : `${endDate} 23:59:59`;
                const utcEndDate = fromISTtoUTC(endDateTime) || endDateTime;
                whereClause += ` AND s.${safeDateField} <= ?`;
                params.push(utcEndDate);
            }
            if (confirmedBy) {
                whereClause += ' AND s.confirmed_by = ?';
                params.push(confirmedBy);
            }
            if (operatorFilter) {
                whereClause += ' AND s.confirmed_by_operator = ?';
                params.push(operatorFilter);
            }
            if (paymentMethod) {
                whereClause += ' AND s.payment_method = ?';
                params.push(paymentMethod);
            }
            if (deliveryType) {
                whereClause += ' AND s.delivery_type = ?';
                params.push(deliveryType);
            }
            if (search) {
                whereClause += ' AND (s.name LIKE ? OR s.phone LIKE ? OR s.order_id LIKE ?)';
                const searchParam = `%${search}%`;
                params.push(searchParam, searchParam, searchParam);
            }
            if (orderIds) {
                const ids = orderIds.split(',').map(id => id.trim()).filter(Boolean);
                if (ids.length > 0) {
                    const placeholders = ids.map(() => '?').join(',');
                    whereClause += ` AND s.order_id IN (${placeholders})`;
                    params.push(...ids);
                }
            }
        } else {
            // Unread tab export — export customers with unread messages
            whereClause += ' AND s.status != ?';
            params.push('cancelled');

            if (startDate) {
                const startDateTime = startDate.includes('T') ? startDate : `${startDate} 00:00:00`;
                const utcStartDate = fromISTtoUTC(startDateTime) || startDateTime;
                whereClause += ' AND s.created_at >= ?';
                params.push(utcStartDate);
            }
            if (endDate) {
                const endDateTime = endDate.includes('T') ? endDate : `${endDate} 23:59:59`;
                const utcEndDate = fromISTtoUTC(endDateTime) || endDateTime;
                whereClause += ' AND s.created_at <= ?';
                params.push(utcEndDate);
            }
            if (search) {
                whereClause += ' AND (s.name LIKE ? OR s.phone LIKE ? OR s.order_id LIKE ?)';
                const searchParam = `%${search}%`;
                params.push(searchParam, searchParam, searchParam);
            }
            if (orderIds) {
                const ids = orderIds.split(',').map(id => id.trim()).filter(Boolean);
                if (ids.length > 0) {
                    const placeholders = ids.map(() => '?').join(',');
                    whereClause += ` AND s.order_id IN (${placeholders})`;
                    params.push(...ids);
                }
            }
        }

        const sql = `
            SELECT s.name, s.phone, s.email, s.order_id, s.address, s.city, s.province, s.zip,
                   s.payment_method, s.items_json, s.status, s.created_at, s.customer_message,
                   s.delivery_type, s.confirmed_by, s.updated_at, ${canSeeOperator ? 's.confirmed_by_operator,' : ''}
                   COALESCE(s.order_total, o.total) as order_total,
                   o.awb, o.courier_name
            FROM store_shoppers s
            INNER JOIN (
                SELECT order_id, MAX(updated_at) as max_updated
                FROM store_shoppers
                GROUP BY order_id
            ) latest_s ON s.order_id = latest_s.order_id AND s.updated_at = latest_s.max_updated
            LEFT JOIN orders o ON s.order_id = o.order_id
            ${whereClause}
            ORDER BY s.updated_at DESC
        `;
        const shoppers = await dbAdapter.query(sql, params);

        // Format data for export
        const exportData = shoppers.map(s => {
            let productsStr = '';
            try {
                const items = JSON.parse(s.items_json || '[]');
                productsStr = items.map(item => {
                    let size = item.size || item.variant_size || item.product_size || '';
                    if (!size && item.variant_title) {
                        const sizeMatch = item.variant_title.match(/Size:\s*(\w+)/i) || item.variant_title.match(/\b(S|M|L|XL|XXS|XS|XXL|XXXL|Free Size|One Size)\b/i);
                        if (sizeMatch) size = sizeMatch[1].toUpperCase();
                    }
                    const sizePart = size ? ` (${size})` : '';
                    return `${item.title || item.name || 'Product'}${sizePart} x${item.quantity || 1}`;
                }).join('; ');
            } catch (e) {
                productsStr = s.items_json || '';
            }

            return {
                'Name': s.name || '',
                'Phone': s.phone || '',
                'Order ID': s.order_id || '',
                'Status': (s.status || 'pending').charAt(0).toUpperCase() + (s.status || 'pending').slice(1),
                'Order Total': s.order_total || '',
                'Payment Method': s.payment_method || '',
                'Delivery Type': s.delivery_type || 'Standard',
                'Confirmed By': s.confirmed_by || '',
                ...(canSeeOperator ? { 'Confirmed By Operator': s.confirmed_by_operator || 'unrecorded' } : {}),
                'Products': productsStr,
                'City': s.city || '',
                'AWB': s.awb || '',
                'Courier': s.courier_name || '',
                'Customer Message': s.customer_message || '',
                'Order Date (IST)': formatDateForExport(s.created_at) || '',
                'Confirmed Date (IST)': formatDateForExport(s.updated_at) || ''
            };
        });

        const istDate = toIST(new Date(), 'date');
        const tabLabel = tab === 'confirmed' ? 'confirmed_orders' : 'inbox';

        if (format === 'csv') {
            const ws = getXlsx().utils.json_to_sheet(exportData);
            const csv = getXlsx().utils.sheet_to_csv(ws);
            res.setHeader('Content-Type', 'text/csv');
            res.setHeader('Content-Disposition', `attachment; filename=${tabLabel}_${istDate}.csv`);
            return res.send(csv);
        }

        const wb = getXlsx().utils.book_new();
        const ws = getXlsx().utils.json_to_sheet(exportData);
        getXlsx().utils.book_append_sheet(wb, ws, 'Inbox Export');
        const buffer = getXlsx().write(wb, { type: 'buffer', bookType: 'xlsx' });
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename=${tabLabel}_${istDate}.xlsx`);
        res.send(buffer);
    } catch (error) {
        console.error('Inbox export error:', error);
        res.status(500).json({ error: 'Failed to export inbox data' });
    }
});

// ===================================
// Live Chat Endpoints
// ===================================

// IMPORTANT: Specific routes MUST come before parameterized routes!

// Get unread customer messages
router.get('/chat/unread', verifyToken, async (req, res) => {
    try {
        const { limit = 20, offset = 0, startDate, endDate, search, actionType } = req.query;

        // Cache unread chat list (2 min TTL) — heavy query with JOINs + NOT EXISTS
        const chatCacheKey = `chat_unread:${limit}:${offset}:${startDate || 'all'}:${endDate || 'all'}:${search || 'none'}:${actionType || 'all'}`;
        if (!search) {
            const cached = getCached(chatCacheKey);
            if (cached) return res.json(cached);
        }

        // Build date filter for messages
        let dateClause = '';
        const dateParams = [];
        if (startDate) {
            const startDateTime = startDate.includes('T') ? startDate : `${startDate} 00:00:00`;
            const utcStartDate = fromISTtoUTC(startDateTime) || startDateTime;
            dateClause += ' AND m.created_at >= ?';
            dateParams.push(utcStartDate);
        }
        if (endDate) {
            const endDateTime = endDate.includes('T') ? endDate : `${endDate} 23:59:59`;
            const utcEndDate = fromISTtoUTC(endDateTime) || endDateTime;
            dateClause += ' AND m.created_at <= ?';
            dateParams.push(utcEndDate);
        }

        // Filters that reference the joined shopper/customer live on the outer query.
        // Keeping them out of dateParams matters: those params belong to the
        // messages sub-select only.
        const filterClause = [];
        const filterParams = [];
        if (search) {
            filterClause.push('(cf.name LIKE ? OR u.phone LIKE ? OR ls.order_id LIKE ?)');
            const searchParam = `%${search}%`;
            filterParams.push(searchParam, searchParam, searchParam);
        }
        if (actionType) {
            filterClause.push('ls.status = ?');
            filterParams.push(actionType);
        }
        const outerWhere = filterClause.length ? ` AND ${filterClause.join(' AND ')}` : '';
        const needsShopperFilter = Boolean(search || actionType);
        const needsCustomerFilter = Boolean(search);
        // Only the columns a filter actually touches are joined, and they are
        // aliased cf/ls so they cannot collide with the hydration joins outside
        // the page sub-select.
        const filterJoins = [
            needsShopperFilter ? 'LEFT JOIN latest_shopper ls ON ls.phone = u.phone' : '',
            needsCustomerFilter ? 'LEFT JOIN customers cf ON cf.phone = u.phone' : ''
        ].filter(Boolean).join(' ');

        // Latest shopper row per phone, narrowed to the two columns a filter can
        // reference. (phone, created_at DESC) INCLUDE (order_id, status, ...) is
        // exactly idx_store_shoppers_phone_order_cover, so this runs index-only:
        // 54,779 rows in ~80ms. The wide projection it replaces had to walk the
        // 227MB heap of ~2KB rows in index order for the same 54,779 rows
        // (measured 11,055ms), and it did so for every unread conversation
        // (~29k) to render a page of 20 — that one node is what tripped the
        // 30s statement_timeout in production.
        const latestShopperCte = `latest_shopper AS (
                SELECT DISTINCT ON (s1.phone) s1.phone, s1.order_id, s1.status
                FROM store_shoppers s1
                ORDER BY s1.phone, s1.created_at DESC
            )`;

        // One row per phone: the newest unread inbound message.
        // The old GROUP BY + MAX(message_content) + MAX() per shopper column
        // aggregated every unread message (41k rows), spilled a 5MB sort to disk
        // and took ~7.9s — long enough to consume the whole pool.
        const unreadCte = `unread AS (
                SELECT DISTINCT ON (m.customer_phone)
                       m.customer_phone AS phone,
                       m.created_at     AS last_message_at,
                       m.message_content AS latest_message
                FROM messages m
                WHERE m.message_type = 'incoming'
                  AND NOT EXISTS (SELECT 1 FROM message_reads mr WHERE mr.message_id = m.id)
                  ${dateClause}
                ORDER BY m.customer_phone, m.created_at DESC
            )`;

        // Page first, hydrate second: LIMIT chooses the 20 conversations, then the
        // shopper and name lookups run 20 times each off idx_store_shoppers_phone
        // and the unique idx_customers_phone, instead of hashing all 84k customers
        // into every request. Both hydration joins are at-most-one-row per phone
        // (LATERAL ... LIMIT 1, unique key), so they cannot change the row set or
        // its order and pagination stays equivalent to the old single query.
        const unreadSql = `
            WITH ${unreadCte}${needsShopperFilter ? `,${latestShopperCte}` : ''},
            page AS (
                SELECT u.phone, u.last_message_at, u.latest_message
                FROM unread u
                ${filterJoins}
                WHERE 1=1 ${outerWhere}
                ORDER BY u.last_message_at DESC
                LIMIT ? OFFSET ?
            )
            SELECT p.phone, p.last_message_at, p.latest_message,
                   ls.id AS shopper_id, ls.order_id, ls.status, ls.order_total,
                   ls.delivery_type, ls.payment_method, ls.confirmed_by,
                   ls.created_at, ls.updated_at, ls.last_response_at,
                   c.name
            FROM page p
            LEFT JOIN LATERAL (
                SELECT s2.id, s2.order_id, s2.status, s2.order_total, s2.delivery_type,
                       s2.payment_method, s2.confirmed_by, s2.created_at, s2.updated_at,
                       s2.last_response_at
                FROM store_shoppers s2
                WHERE s2.phone = p.phone
                ORDER BY s2.created_at DESC
                LIMIT 1
            ) ls ON TRUE
            LEFT JOIN customers c ON c.phone = p.phone
            ORDER BY p.last_message_at DESC
        `;
        const pageRows = await dbAdapter.query(unreadSql, [...dateParams, ...filterParams, parseInt(limit), parseInt(offset)]);

        // unread_count for the phones on this page only (~2ms, index-backed)
        const pagePhones = pageRows.map(row => row.phone);
        let counts = [];
        if (pagePhones.length) {
            counts = await dbAdapter.query(`
                SELECT m.customer_phone AS phone, COUNT(*)::int AS unread_count
                FROM messages m
                WHERE m.customer_phone = ANY(?)
                  AND m.message_type = 'incoming'
                  AND NOT EXISTS (SELECT 1 FROM message_reads mr WHERE mr.message_id = m.id)
                  ${dateClause}
                GROUP BY m.customer_phone
            `, [pagePhones, ...dateParams]);
        }
        const unreadCountByPhone = new Map(counts.map(row => [row.phone, row.unread_count]));
        const shoppers = pageRows.map(row => ({
            ...row,
            unread_count: unreadCountByPhone.get(row.phone) || 0
        }));

        // Total conversations with unread messages. The joins are skipped when no
        // filter references them, which keeps the badge count query cheap.
        //
        // DISTINCT rather than DISTINCT ON + ORDER BY created_at DESC: this CTE
        // only feeds a COUNT, and both forms yield exactly one row per phone, so
        // carrying created_at through the sort bought nothing while making the
        // unread scan cost the same 5.3s it does on the badge endpoint.
        const countSql = `
            WITH unread AS (
                SELECT DISTINCT m.customer_phone AS phone
                FROM messages m
                WHERE m.message_type = 'incoming'
                  AND NOT EXISTS (SELECT 1 FROM message_reads mr WHERE mr.message_id = m.id)
                  ${dateClause}
            )
            ${outerWhere ? `,${latestShopperCte}` : ''}
            SELECT COUNT(*)::int AS total
            FROM unread u
            ${outerWhere ? filterJoins : ''}
            WHERE 1=1 ${outerWhere}
        `;
        const countParams = outerWhere ? [...dateParams, ...filterParams] : [...dateParams];
        const countRes = await dbAdapter.query(countSql, countParams);
        const total = countRes[0]?.total || 0;

        const result = {
            success: true,
            shoppers,
            total,
            page: Math.floor(offset / limit) + 1
        };

        if (!search) {
            // Dedicated namespace: confirming an order clears the 'shoppers' cache,
            // which used to wipe this entry and force the full scan again.
            setCache(chatCacheKey, result, 'unread', 90 * 1000);
        }

        res.json(result);
    } catch (error) {
        console.error('Unread messages fetch error:', error);
        res.status(500).json({ error: 'Failed to fetch unread messages' });
    }
});

// Unread conversation count only — the inbox badge used to call
// /chat/unread?limit=1, which still ran the full conversation scan.
router.get('/chat/unread/count', verifyToken, async (req, res) => {
    try {
        const { startDate, endDate } = req.query;
        const cacheKey = `chat_unread_count:${startDate || 'all'}:${endDate || 'all'}`;

        let dateClause = '';
        const dateParams = [];
        if (startDate) {
            const startDateTime = startDate.includes('T') ? startDate : `${startDate} 00:00:00`;
            const utcStartDate = fromISTtoUTC(startDateTime) || startDateTime;
            dateClause += ' AND m.created_at >= ?';
            dateParams.push(utcStartDate);
        }
        if (endDate) {
            const endDateTime = endDate.includes('T') ? endDate : `${endDate} 23:59:59`;
            const utcEndDate = fromISTtoUTC(endDateTime) || endDateTime;
            dateClause += ' AND m.created_at <= ?';
            dateParams.push(utcEndDate);
        }

        // getOrLoad rather than getCached/setCache so simultaneous badge polls
        // share one in-flight query instead of each starting their own — two
        // dashboards opening together used to double this scan and take the
        // pool with it (logged pool waits of 370-450ms on unrelated queries).
        //
        // The count needs no per-phone "latest" row, so DISTINCT ON plus its
        // ORDER BY customer_phone, created_at DESC only made the sort carry
        // created_at for all 94k unread messages (6.7MB) to arrive at a number.
        // COUNT(DISTINCT customer_phone) is the same value by definition and
        // sorts on one narrow column: measured 5270ms -> 306ms.
        const result = await caches.unread.getOrLoad(cacheKey, async () => {
            const rows = await dbAdapter.query(`
                SELECT COUNT(DISTINCT m.customer_phone)::int AS total
                FROM messages m
                WHERE m.message_type = 'incoming'
                  AND NOT EXISTS (SELECT 1 FROM message_reads mr WHERE mr.message_id = m.id)
                  ${dateClause}
            `, dateParams);
            return { success: true, total: rows[0]?.total || 0 };
        }, 60 * 1000);

        res.json(result);
    } catch (error) {
        console.error('Unread count fetch error:', error);
        res.status(500).json({ error: 'Failed to fetch unread count' });
    }
});

// Get chat history for a specific customer
router.get('/chat/:phone', verifyToken, async (req, res) => {
    try {
        const { phone } = req.params;
        const { limit = 200 } = req.query;
        
        // Use phone variations to match any format
        const phoneVariations = getPhoneVariations(phone);
        
        // Get ALL messages from messages table (incoming + all outgoing types)
        const messages = await dbAdapter.query(
            `SELECT 
                m.id,
                m.message_content as content,
                m.message_type as type,
                m.status,
                m.created_at,
                CASE 
                    WHEN m.message_type = 'incoming' THEN 'customer'
                    ELSE 'agent'
                END as sender,
                CASE 
                    WHEN m.message_type = 'incoming' AND mr.id IS NULL THEN 0
                    ELSE 1
                END as is_read
            FROM messages m
            LEFT JOIN message_reads mr ON m.id = mr.message_id
            WHERE m.customer_phone = ANY(?)
            ORDER BY m.created_at ASC 
            LIMIT ?`,
            [phoneVariations, parseInt(limit)]
        );
        
        // Ensure all created_at values are proper ISO strings for frontend IST conversion
        const formattedMessages = messages.map(msg => ({
            ...msg,
            created_at: msg.created_at ? new Date(msg.created_at).toISOString() : null
        }));
        
        // Get customer info
        const customerInfo = await dbAdapter.query(
            `SELECT 
                name, phone, email, order_id, status,
                customer_message, last_response_at, response_count
            FROM store_shoppers 
            WHERE phone = ANY(?)
            ORDER BY created_at DESC LIMIT 1`,
            [phoneVariations]
        );
        
        res.json({
            success: true,
            phone: phone,
            customer: customerInfo[0] || null,
            messages: formattedMessages
        });
    } catch (error) {
        console.error('Chat history fetch error:', error);
        res.status(500).json({ error: 'Failed to fetch chat history' });
    }
});

// Send manual reply to customer
router.post('/chat/send', verifyToken, requirePermission('send_messages'), async (req, res) => {
    try {
        const { phone, message, type = 'text', suggestedText = null } = req.body;
        
        if (!phone || !message) {
            return res.status(400).json({ error: 'Phone and message are required' });
        }
        logOperatorActivity(req, 'chat_message', `Sent ${type} message to ${phone}`);
        
        // Normalize phone number
        const cleanPhone = phone.replace(/\D/g, '');
        const formattedPhone = cleanPhone.startsWith('91') ? `+${cleanPhone}` : `+91${cleanPhone}`;
        
        // Send message via WhatsApp service
        const whatsappService = require('../services/whatsappService');
        let result;
        
        if (type === 'template' && req.body.templateName) {
            // Send template message (WhatsApp service handles logging automatically with manual_reply type)
            const templateData = {
                name: req.body.templateName,
                language: { code: req.body.language || 'en_US' },
                components: req.body.components || []
            };
            result = await whatsappService.sendTemplate(formattedPhone, templateData, 'manual_reply');
        } else {
            // Send text message (WhatsApp service handles logging automatically with manual_reply type)
            result = await whatsappService.sendMessage(formattedPhone, message, 'manual_reply');
        }
        
        // Update shopper record if exists
        await dbAdapter.query(
            `UPDATE store_shoppers 
             SET last_response_at = ?,
                 response_count = COALESCE(response_count, 0) + 1
             WHERE phone = ? OR phone = ?`,
            [new Date().toISOString(), formattedPhone, cleanPhone]
        );
        
        // AI learning: pair this human reply with the customer's latest question
        // so future suggestions imitate approved answers (fire-and-forget).
        // suggestedText tells us if an AI draft was accepted as-is or corrected.
        if (type === 'text') {
            const aiLearning = require('../services/ai/learning');
            aiLearning.learnFromAgentReply({ phone: cleanPhone, replyText: message, suggestedText }).catch(() => {});
        }
        
        res.json({
            success: true,
            message: 'Message sent successfully',
            messageId: result?.messages?.[0]?.id || null
        });
    } catch (error) {
        console.error('Manual reply error:', error);
        res.status(500).json({ error: 'Failed to send message', details: error.message });
    }
});

// Mark all messages for a phone as read
router.post('/chat/mark-read/:phone', verifyToken, async (req, res) => {
    try {
        const { phone } = req.params;
        const cleanPhone = phone.replace(/\D/g, '');
        
        console.log(`[Mark Read] Processing phone: ${phone}, cleanPhone: ${cleanPhone}`);

        // Find all unread incoming messages for this phone
        const unreadMessages = await dbAdapter.query(
            `SELECT m.id FROM messages m
             LEFT JOIN message_reads mr ON m.id = mr.message_id
             WHERE m.customer_phone IN (?, ?, ?, ?)
               AND m.message_type = 'incoming'
               AND mr.id IS NULL`,
            [cleanPhone, `+${cleanPhone}`, `91${cleanPhone}`, `+91${cleanPhone}`]
        );
        
        console.log(`[Mark Read] Found ${unreadMessages?.length || 0} unread messages`);

        if (!unreadMessages || unreadMessages.length === 0) {
            return res.json({ success: true, marked: 0 });
        }

        // Batch insert read status for all unread messages (much faster than individual inserts)
        const now = new Date().toISOString();
        let markedCount = 0;
        
        // Insert in batches of 50 to avoid overwhelming the database
        const batchSize = 50;
        for (let i = 0; i < unreadMessages.length; i += batchSize) {
            const batch = unreadMessages.slice(i, i + batchSize);
            
            // Build batch INSERT with placeholders: (?, ?, ?), (?, ?, ?), ...
            const placeholders = batch.map(() => '(?, ?, ?)').join(', ');
            const params = batch.flatMap(msg => [msg.id, now, 'admin']);
            
            try {
                await dbAdapter.query(
                    `INSERT INTO message_reads (message_id, read_at, read_by) VALUES ${placeholders} ON CONFLICT (message_id) DO NOTHING`,
                    params
                );
                markedCount += batch.length;
            } catch (insertErr) {
                console.error('Batch mark read error:', insertErr.message);
            }
        }

        // Badge/list cache is now stale — this conversation was just read
        invalidateCache('unread');
        res.json({ success: true, marked: markedCount });
    } catch (error) {
        console.error('Mark read error:', error);
        res.status(500).json({ error: 'Failed to mark messages as read' });
    }
});

// ============================================
// Template Messaging Endpoints
// ============================================

// GET /api/admin/templates - Fetch all approved WhatsApp templates from Meta
router.get('/templates', verifyToken, async (req, res) => {
    try {
        // Use cache to avoid hitting Meta API on every request (5 min TTL)
        const cacheKey = 'waba_templates_all';
        const cached = getCached(cacheKey);
        if (cached) {
            return res.json(cached);
        }

        const result = await whatsappService.getTemplates();
        const templates = result.data || [];

        // Filter only APPROVED templates (Meta returns templates with various statuses)
        const approvedTemplates = templates.filter(t => {
            // Check if template has at least one approved language component
            if (t.components && t.components.length > 0) {
                return true; // Has components, likely approved
            }
            return t.status === 'APPROVED';
        });

        // Extract useful info from each template
        const formattedTemplates = approvedTemplates.map(t => {
            const bodyComponent = t.components?.find(c => c.type === 'BODY');
            const headerComponent = t.components?.find(c => c.type === 'HEADER');
            const buttonComponents = t.components?.filter(c => c.type === 'BUTTONS') || [];

            // Extract body text and count parameters ({{1}}, {{2}}, etc.)
            const bodyText = bodyComponent?.text || '';
            const paramMatches = bodyText.match(/\{\{\d+\}\}/g) || [];
            const paramCount = paramMatches.length;

            // Extract button info
            const buttons = buttonComponents.map(btn => ({
                type: btn.buttons?.[0]?.type || 'unknown',
                text: btn.buttons?.[0]?.text || ''
            }));

            return {
                name: t.name,
                language: t.language || 'en',
                status: t.status || 'APPROVED',
                category: t.category || 'UTILITY',
                body: bodyText,
                header: headerComponent?.text || null,
                parameterCount: paramCount,
                parameters: paramMatches,
                buttons: buttons,
                components: t.components
            };
        });

        const response = {
            success: true,
            templates: formattedTemplates,
            total: formattedTemplates.length,
            fetchedAt: new Date().toISOString()
        };

        // Cache for 5 minutes
        setCache(cacheKey, response, 'templates', 5 * 60 * 1000);

        res.json(response);
    } catch (error) {
        console.error('Templates fetch error:', error);
        res.status(500).json({
            error: 'Failed to fetch templates',
            details: error.message
        });
    }
});

// POST /api/admin/chat/send-template - Send a template message with variable inputs
router.post('/chat/send-template', verifyToken, requirePermission('send_messages'), async (req, res) => {
    try {
        const {
            phone,
            templateName,
            language = 'en',
            variables = [],
            buttonParams = []
        } = req.body;

        if (!phone || !templateName) {
            return res.status(400).json({
                error: 'Phone number and template name are required'
            });
        }

        if (!Array.isArray(variables) || variables.length === 0) {
            return res.status(400).json({
                error: 'At least one variable value is required'
            });
        }

        logOperatorActivity(req, 'template_message', `Sent template ${templateName} to ${phone}`);

        // Normalize phone number
        const cleanPhone = phone.replace(/\D/g, '');
        const formattedPhone = cleanPhone.startsWith('91') ? `+${cleanPhone}` : `+91${cleanPhone}`;

        // Build template components
        const components = [];

        // Body parameters
        if (variables.length > 0) {
            components.push({
                type: 'body',
                parameters: variables.map((val, idx) => ({
                    type: 'text',
                    text: String(val || '')
                }))
            });
        }

        // Button parameters (for URL buttons, etc.)
        if (buttonParams.length > 0) {
            buttonParams.forEach((btn, idx) => {
                components.push({
                    type: 'button',
                    sub_type: btn.type || 'url',
                    index: String(idx),
                    parameters: [{
                        type: 'text',
                        text: String(btn.value || '')
                    }]
                });
            });
        }

        const templateData = {
            name: templateName,
            language: { code: language },
            components: components
        };

        console.log(`[TEMPLATE] Sending template '${templateName}' to ${formattedPhone} with ${variables.length} variables`);

        // Send template via WhatsApp service
        const result = await whatsappService.sendTemplate(formattedPhone, templateData, 'manual_reply');

        // Update shopper record
        await dbAdapter.query(
            `UPDATE store_shoppers
             SET last_response_at = ?,
                 response_count = COALESCE(response_count, 0) + 1
             WHERE phone = ? OR phone = ?`,
            [new Date().toISOString(), formattedPhone, cleanPhone]
        );

        res.json({
            success: true,
            message: 'Template sent successfully',
            messageId: result?.messages?.[0]?.id || null,
            templateName: templateName
        });
    } catch (error) {
        console.error('Template send error:', error);

        // Check for specific Meta API errors
        const metaError = error.response?.data?.error;
        if (metaError) {
            // Template not approved or doesn't exist
            if (metaError.code === 132000 || metaError.error_subcode === 132000) {
                return res.status(400).json({
                    error: 'Template not approved or does not exist',
                    details: metaError.message,
                    fallback: true
                });
            }
            // Parameter count mismatch
            if (metaError.code === 132005) {
                return res.status(400).json({
                    error: 'Invalid number of parameters for this template',
                    details: metaError.message,
                    fallback: true
                });
            }
        }

        res.status(500).json({
            error: 'Failed to send template',
            details: error.message
        });
    }
});

// Get recently confirmed orders
router.get('/shoppers/recent-confirmed', verifyToken, async (req, res) => {
    try {
        const { limit = 20, offset = 0, startDate, endDate, confirmedBy, paymentMethod, deliveryType, search, dateField = 'updated_at', operator } = req.query;

        // Validate dateField to prevent SQL injection
        const validDateFields = ['created_at', 'updated_at'];
        const safeDateField = validDateFields.includes(dateField) ? dateField : 'updated_at';

        // Per-operator attribution is admin-only (agreed visibility rule): the
        // column is neither selected nor filterable for an operator token, so it
        // never reaches the payload a colleague could read.
        const canSeeOperator = req.admin && req.admin.role === 'admin';
        const operatorFilter = canSeeOperator && operator ? String(operator).slice(0, 100) : null;

        // Build date filter
        let dateClause = '';
        const dateParams = [];
        if (startDate) {
            const startDateTime = startDate.includes('T') ? startDate : `${startDate} 00:00:00`;
            const utcStartDate = fromISTtoUTC(startDateTime) || startDateTime;
            dateClause += ` AND s.${safeDateField} >= ?`;
            dateParams.push(utcStartDate);
        }
        if (endDate) {
            const endDateTime = endDate.includes('T') ? endDate : `${endDate} 23:59:59`;
            const utcEndDate = fromISTtoUTC(endDateTime) || endDateTime;
            dateClause += ` AND s.${safeDateField} <= ?`;
            dateParams.push(utcEndDate);
        }

        // Confirmation method filter
        if (confirmedBy) {
            dateClause += ' AND s.confirmed_by = ?';
            dateParams.push(confirmedBy);
        }

        // Confirmed-by-operator filter
        if (operatorFilter) {
            dateClause += ' AND s.confirmed_by_operator = ?';
            dateParams.push(operatorFilter);
        }

        // Payment method filter
        if (paymentMethod) {
            dateClause += ' AND s.payment_method = ?';
            dateParams.push(paymentMethod);
        }

        // Delivery type filter
        if (deliveryType) {
            dateClause += ' AND s.delivery_type = ?';
            dateParams.push(deliveryType);
        }

        // Search filter
        if (search) {
            dateClause += ' AND (s.name LIKE ? OR s.phone LIKE ? OR s.order_id LIKE ?)';
            const searchParam = `%${search}%`;
            dateParams.push(searchParam, searchParam, searchParam);
        }

        // Cleanup script ran 2026-04-29 — duplicates eliminated, skip expensive self-join
        const confirmedSql = `
            SELECT s.id, s.phone, s.name, s.order_id, s.status, s.customer_message,
                   s.last_response_at, s.created_at, s.updated_at, s.order_total, s.delivery_type,
                   s.payment_method, s.items_json, s.email, s.address, s.city, s.province, s.zip,
                   s.confirmed_by, ${canSeeOperator ? 's.confirmed_by_operator,' : ''}
                   o.awb, o.courier_name, o.status as order_status, o.tracking_url,
                   COALESCE(s.order_total, o.total) as order_total
            FROM store_shoppers s
            LEFT JOIN orders o ON s.order_id = o.order_id
            WHERE s.status = 'confirmed'
              ${dateClause}
            ORDER BY s.updated_at DESC
            LIMIT ? OFFSET ?
        `;
        const shoppers = await dbAdapter.query(confirmedSql, [...dateParams, parseInt(limit), parseInt(offset)]);

        // Get total confirmed count (reuse same filter clauses)
        let countDateClause = '';
        const countParams = [];
        if (startDate) {
            const startDateTime = startDate.includes('T') ? startDate : `${startDate} 00:00:00`;
            const utcSD = fromISTtoUTC(startDateTime) || startDate;
            countDateClause += ` AND ${safeDateField} >= ?`;
            countParams.push(utcSD);
        }
        if (endDate) {
            const endDateTime = endDate.includes('T') ? endDate : `${endDate} 23:59:59`;
            const utcED = fromISTtoUTC(endDateTime) || endDate;
            countDateClause += ` AND ${safeDateField} <= ?`;
            countParams.push(utcED);
        }
        if (confirmedBy) {
            countDateClause += ' AND confirmed_by = ?';
            countParams.push(confirmedBy);
        }
        if (operatorFilter) {
            countDateClause += ' AND confirmed_by_operator = ?';
            countParams.push(operatorFilter);
        }
        if (paymentMethod) {
            countDateClause += ' AND payment_method = ?';
            countParams.push(paymentMethod);
        }
        if (deliveryType) {
            countDateClause += ' AND delivery_type = ?';
            countParams.push(deliveryType);
        }
        if (search) {
            countDateClause += ' AND (name LIKE ? OR phone LIKE ? OR order_id LIKE ?)';
            const searchParam = `%${search}%`;
            countParams.push(searchParam, searchParam, searchParam);
        }
        const countSql = `SELECT COUNT(*) as total FROM store_shoppers WHERE status = 'confirmed' ${countDateClause}`;
        const countRes = await dbAdapter.query(countSql, countParams);
        const total = countRes[0]?.total || 0;

        res.json({
            success: true,
            shoppers,
            total,
            page: Math.floor(offset / limit) + 1
        });
    } catch (error) {
        console.error('Recent confirmed fetch error:', error);
        res.status(500).json({ error: 'Failed to fetch recent confirmations' });
    }
});

// Get comprehensive analytics data for Shoppers Hub (Orders-based)
router.get('/analytics/orders', verifyToken, async (req, res) => {
    try {
        const { startDate, endDate, noLimit } = req.query;
        
        if (!startDate || !endDate) {
            return res.status(400).json({ error: 'Start date and end date are required' });
        }
        
        // Convert IST dates from frontend to UTC for database query
        const utcStartDate = fromISTtoUTC(startDate + ' 00:00:00') || (startDate + ' 00:00:00');
        const utcEndDate = fromISTtoUTC(endDate + ' 23:59:59') || (endDate + ' 23:59:59');
        
        // Build query - NO LIMIT for analytics to get all historical data
        let limitClause = '';
        if (!noLimit || noLimit !== 'true') {
            limitClause = 'LIMIT 500'; // Default limit for regular queries
        }
        
        // Fetch all orders in the date range
        const orders = await dbAdapter.query(`
            SELECT 
                o.id, o.order_id, c.name as customer_name, o.customer_phone, o.status,
                o.total as total_price, o.created_at, o.updated_at
            FROM orders o
            LEFT JOIN customers c ON o.customer_phone = c.phone
            WHERE o.created_at >= ? AND o.created_at <= ?
            ORDER BY o.created_at DESC
            ${limitClause}
        `, [utcStartDate, utcEndDate]);
        
        // Invalidate cache to ensure fresh analytics data
        invalidateCache('stats');
        
        res.json({
            success: true,
            orders: orders || [],
            count: orders ? orders.length : 0
        });
    } catch (error) {
        console.error('Analytics orders error:', error);
        res.status(500).json({ error: 'Failed to fetch analytics data' });
    }
});

// Inbox Confirmation Analytics — how orders got confirmed (manual vs WhatsApp
// vs website/gokwik), aggregated per IST day. Runs on the confirmed tab of
// the inbox. Optimizations:
// - pure server-side aggregation: one GROUP BY day×method scan returns at most
//   days×methods rows, so no row payload or page-size limit applies
// - the GROUP BY expression is only evaluated on rows that already survived an
//   index range scan on the raw timestamp column (idx_store_shoppers_status_updated
//   / _created plus the confirmed_by covering index), keeping the query sargable
// - results cached in the shared 'stats' LRU; 'recent' skips the cache so
//   post-mutation refreshes never serve stale counts
// - window clamped to MAX_ANALYTICS_SPAN_DAYS: an unbounded custom range makes
//   the planner abandon the index and full-scan the wide heap (measured on the
//   live table: 26ms at 30 days via Index Scan vs 529ms Seq Scan at 365 days)
const MAX_ANALYTICS_SPAN_DAYS = 182;
router.get('/inbox/confirmation-analytics', verifyToken, async (req, res) => {
    try {
        const { startDate, endDate, confirmedBy, paymentMethod, deliveryType, search, dateField = 'updated_at', recent, operator } = req.query;

        const validDateFields = ['created_at', 'updated_at'];
        const safeDateField = validDateFields.includes(dateField) ? dateField : 'updated_at';

        // The per-operator dimension is admin-only. It is resolved here rather than
        // filtered out at render time so the column never enters a non-admin
        // payload, and the cache key below carries the identity class so an
        // admin-shaped response can never be served to an operator token.
        const canSeeOperator = req.admin && req.admin.role === 'admin';
        const operatorFilter = canSeeOperator && operator ? String(operator).slice(0, 100) : null;

        // Default window: last 30 days (IST) — bounded keeps the scan cheap
        let startStr = startDate;
        let endStr = endDate;
        if (!startStr || !endStr) {
            const istNow = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
            const fmtDay = d => d.toISOString().slice(0, 10);
            const ist30 = new Date(istNow.getTime() - 30 * 24 * 60 * 60 * 1000);
            startStr = startStr || fmtDay(ist30);
            endStr = endStr || fmtDay(istNow);
        }

        // Clamp the requested span (calendar days, inclusive) and report what
        // was actually measured so the UI label cannot lie about the numbers.
        const startD0 = new Date(`${String(startStr).slice(0, 10)}T00:00:00Z`);
        const endD0 = new Date(`${String(endStr).slice(0, 10)}T00:00:00Z`);
        if (isNaN(startD0) || isNaN(endD0) || startD0 > endD0) {
            return res.status(400).json({ error: 'Invalid date range' });
        }
        const requestedDays = Math.round((endD0 - startD0) / 86400000) + 1;
        if (requestedDays > MAX_ANALYTICS_SPAN_DAYS) {
            startStr = new Date(endD0.getTime() - (MAX_ANALYTICS_SPAN_DAYS - 1) * 86400000).toISOString().slice(0, 10);
        }

        const baseParams = [];
        let where = "WHERE s.status = 'confirmed'";
        where += ` AND s.${safeDateField} >= ? AND s.${safeDateField} <= ?`;
        const utcStart = fromISTtoUTC(startStr.includes('T') ? startStr : `${startStr} 00:00:00`) || `${startStr} 00:00:00`;
        const utcEnd = fromISTtoUTC(endStr.includes('T') ? endStr : `${endStr} 23:59:59`) || `${endStr} 23:59:59`;
        baseParams.push(utcStart, utcEnd);

        if (confirmedBy) { where += ' AND s.confirmed_by = ?'; baseParams.push(confirmedBy); }
        if (operatorFilter) { where += ' AND s.confirmed_by_operator = ?'; baseParams.push(operatorFilter); }
        if (paymentMethod) { where += ' AND s.payment_method = ?'; baseParams.push(paymentMethod); }
        if (deliveryType) { where += ' AND s.delivery_type = ?'; baseParams.push(deliveryType); }
        let searchClause = '';
        if (search) {
            searchClause = ' AND (s.name LIKE ? OR s.phone LIKE ? OR s.order_id LIKE ?)';
            const searchParam = `%${search}%`;
            baseParams.push(searchParam, searchParam, searchParam);
        }

        const cacheKey = `inbox_conf_analytics:${safeDateField}:${startStr.slice(0, 10)}:${endStr.slice(0, 10)}:${confirmedBy || 'all'}:${paymentMethod || 'all'}:${deliveryType || 'all'}:${operatorFilter || 'all'}:${canSeeOperator ? 'admin' : 'op'}`;
        const useCache = !search && recent !== 'true';
        if (useCache) {
            const cached = getCached(cacheKey);
            if (cached) return res.json(cached);
        }

        // Single scan: day × confirmation method buckets (bounded by the clamp:
        // at most MAX_ANALYTICS_SPAN_DAYS × known methods rows come back)
        const daySql = `
            SELECT TO_CHAR(DATE(s.${safeDateField} AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata'), 'YYYY-MM-DD') as date,
                   COALESCE(s.confirmed_by, 'unknown') as method,
                   COUNT(*)::int as count
            FROM store_shoppers s
            ${where}${searchClause}
            GROUP BY 1, 2
            ORDER BY 1 DESC, 2
        `;

        // Previous equal-length period for the trend — aggregates only, no rows
        const startD = new Date(`${startStr.slice(0, 10)}T00:00:00Z`);
        const endD = new Date(`${endStr.slice(0, 10)}T00:00:00Z`);
        const spanDays = Math.max(1, Math.min(MAX_ANALYTICS_SPAN_DAYS, Math.round((endD - startD) / 86400000) + 1));
        const prevEnd = new Date(startD.getTime() - 24 * 60 * 60 * 1000);
        const prevStart = new Date(prevEnd.getTime() - (spanDays - 1) * 24 * 60 * 60 * 1000);
        const utcPrevStart = fromISTtoUTC(`${prevStart.toISOString().slice(0, 10)} 00:00:00`) || `${prevStart.toISOString().slice(0, 10)} 00:00:00`;
        const utcPrevEnd = fromISTtoUTC(`${prevEnd.toISOString().slice(0, 10)} 23:59:59`) || `${prevEnd.toISOString().slice(0, 10)} 23:59:59`;
        const prevParams = [utcPrevStart, utcPrevEnd];
        let prevWhere = `WHERE s.status = 'confirmed' AND s.${safeDateField} >= ? AND s.${safeDateField} <= ?`;
        if (confirmedBy) { prevWhere += ' AND s.confirmed_by = ?'; prevParams.push(confirmedBy); }
        // Added before prevSql is built so the headline trend stays on the same
        // filter set as the current period, instead of comparing all operators
        // against one operator.
        if (operatorFilter) { prevWhere += ' AND s.confirmed_by_operator = ?'; prevParams.push(operatorFilter); }
        if (paymentMethod) { prevWhere += ' AND s.payment_method = ?'; prevParams.push(paymentMethod); }
        if (deliveryType) { prevWhere += ' AND s.delivery_type = ?'; prevParams.push(deliveryType); }
        const prevSql = `
            SELECT COALESCE(s.confirmed_by, 'unknown') as method, COUNT(*)::int as count
            FROM store_shoppers s
            ${prevWhere}
            GROUP BY 1
        `;

        // Second pass, admin only: day × who. 'automated' is a bot or website
        // confirmation (no person involved), 'unrecorded' is a human confirmation
        // from before the attribution column existed. Separating them is what stops
        // the operator table implying nobody was working. Same WHERE as the method
        // scan, so both ride idx_store_shoppers_confirmed_operator and the whole
        // panel stays at four aggregate queries with no row payload.
        const actorExpr = `COALESCE(s.confirmed_by_operator, CASE WHEN s.confirmed_by = 'manual' THEN 'unrecorded' ELSE 'automated' END)`;
        const actorDaySql = canSeeOperator ? `
            SELECT TO_CHAR(DATE(s.${safeDateField} AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata'), 'YYYY-MM-DD') as date,
                   ${actorExpr} as actor,
                   COUNT(*)::int as count
            FROM store_shoppers s
            ${where}${searchClause}
            GROUP BY 1, 2
            ORDER BY 1 DESC, 2
        ` : null;
        const prevActorSql = canSeeOperator ? `
            SELECT ${actorExpr} as actor, COUNT(*)::int as count
            FROM store_shoppers s
            ${prevWhere}
            GROUP BY 1
        ` : null;

        const [dayRows, prevRows, actorRows, prevActorRows] = await Promise.all([
            dbAdapter.query(daySql, baseParams),
            search ? Promise.resolve([]) : dbAdapter.query(prevSql, prevParams),
            // The operator half degrades on its own: if this new column or index is
            // somehow absent on a restarted container, the method/daily panel still
            // renders instead of the whole endpoint 500ing.
            actorDaySql ? dbAdapter.query(actorDaySql, baseParams).catch(err => {
                console.warn('[InboxAnalytics] operator pass skipped:', err.message);
                return [];
            }) : Promise.resolve([]),
            (actorDaySql && !search) ? dbAdapter.query(prevActorSql, prevParams).catch(() => []) : Promise.resolve([])
        ]);

        // Shape day rows → { daily, methodTotals } without a second query
        const byDate = new Map();
        const methodTotals = {};
        for (const r of dayRows || []) {
            if (!r.date) continue;
            if (!byDate.has(r.date)) byDate.set(r.date, { date: r.date, manual: 0, whatsapp: 0, other: 0, total: 0, methods: {} });
            const day = byDate.get(r.date);
            const c = Number(r.count) || 0;
            const bucket = (r.method === 'manual' || r.method === 'whatsapp') ? r.method : 'other';
            day[bucket] += c;
            day.total += c;
            day.methods[r.method] = (day.methods[r.method] || 0) + c;
            methodTotals[r.method] = (methodTotals[r.method] || 0) + c;
        }

        // day × actor → daily[].byActor (drives the per-date operator table and the
        // stacked-by-operator chart) plus a per-actor day map for peak/active days.
        const actorRollup = new Map();
        for (const r of actorRows || []) {
            if (!r.date || !r.actor) continue;
            const c = Number(r.count) || 0;
            const day = byDate.get(r.date);
            if (day) {
                if (!day.byActor) day.byActor = {};
                day.byActor[r.actor] = (day.byActor[r.actor] || 0) + c;
            }
            if (!actorRollup.has(r.actor)) actorRollup.set(r.actor, { count: 0, byDay: {} });
            const a = actorRollup.get(r.actor);
            a.count += c;
            a.byDay[r.date] = (a.byDay[r.date] || 0) + c;
        }
        const prevActorTotals = {};
        for (const r of prevActorRows || []) {
            if (!r.actor) continue;
            prevActorTotals[r.actor] = (prevActorTotals[r.actor] || 0) + (Number(r.count) || 0);
        }

        const daily = Array.from(byDate.values()).sort((a, b) => (a.date < b.date ? 1 : -1));

        const sum = (days, key) => days.reduce((acc, d) => acc + d[key], 0);
        const total = sum(daily, 'total');
        const manual = sum(daily, 'manual');
        const whatsapp = sum(daily, 'whatsapp');
        const other = sum(daily, 'other');
        const prevTotals = { total: 0, manual: 0, whatsapp: 0, other: 0 };
        for (const r of prevRows || []) {
            const c = Number(r.count) || 0;
            const bucket = (r.method === 'manual' || r.method === 'whatsapp') ? r.method : 'other';
            prevTotals[bucket] += c;
            prevTotals.total += c;
        }
        const pct = (cur, prev) => prev > 0 ? Math.round(((cur - prev) / prev) * 100) : null;
        const activeDays = daily.length || 1;
        const peak = daily.reduce((best, d) => (!best || d.total > best.total ? d : best), null);
        const pctOf = (n) => total > 0 ? Math.round((n / total) * 1000) / 10 : 0;

        // Operator ranking. avg_per_day divides by the days that person actually
        // worked rather than the whole window, so someone who joined last week is
        // not reported as slow. automated/unrecorded stay in the list — hiding them
        // would make the named rows look like they sum to everything.
        const AUTOMATED = 'automated';
        const UNRECORDED = 'unrecorded';
        const operatorList = Array.from(actorRollup.entries()).map(([actor, a]) => {
            const dates = Object.keys(a.byDay).sort();
            let peakDay = null;
            for (const d of dates) {
                if (!peakDay || a.byDay[d] > peakDay.count) peakDay = { date: d, count: a.byDay[d] };
            }
            return {
                actor,
                count: a.count,
                pct: pctOf(a.count),
                share_pct: null,
                days_active: dates.length,
                avg_per_day: Math.round((a.count / (dates.length || 1)) * 10) / 10,
                peak_day: peakDay,
                last_date: dates.length ? dates[dates.length - 1] : null,
                change_pct: pct(a.count, prevActorTotals[actor] || 0)
            };
        }).sort((x, y) => y.count - x.count);

        const automatedCount = (actorRollup.get(AUTOMATED) || {}).count || 0;
        const unrecordedCount = (actorRollup.get(UNRECORDED) || {}).count || 0;
        const humanTotal = total - automatedCount;
        const attributed = operatorList
            .filter(o => o.actor !== AUTOMATED && o.actor !== UNRECORDED)
            .reduce((acc, o) => acc + o.count, 0);
        // share_pct is against human confirms only: "Pooja did 46% of the manual
        // work" rather than 46% of everything including the bot.
        for (const o of operatorList) {
            o.share_pct = o.actor === AUTOMATED ? null
                : (humanTotal > 0 ? Math.round((o.count / humanTotal) * 1000) / 10 : 0);
        }

        const response = {
            success: true,
            range: { startDate: startStr.slice(0, 10), endDate: endStr.slice(0, 10), dateField: safeDateField, spanDays, clamped: requestedDays > spanDays, operator: operatorFilter || null },
            summary: {
                total,
                manual, whatsapp, other,
                manual_pct: pctOf(manual), whatsapp_pct: pctOf(whatsapp), other_pct: pctOf(other),
                avg_per_day: Math.round((total / activeDays) * 10) / 10,
                peak_day: peak ? { date: peak.date, total: peak.total } : null,
                change_pct: {
                    total: pct(total, prevTotals.total),
                    manual: pct(manual, prevTotals.manual),
                    whatsapp: pct(whatsapp, prevTotals.whatsapp)
                }
            },
            methods: Object.entries(methodTotals)
                .map(([method, count]) => ({ method, count, pct: pctOf(count) }))
                .sort((a, b) => b.count - a.count),
            operators: canSeeOperator ? operatorList : [],
            attribution: canSeeOperator ? {
                human_total: humanTotal,
                attributed,
                unrecorded: unrecordedCount,
                automated: automatedCount,
                coverage_pct: humanTotal > 0 ? Math.round((attributed / humanTotal) * 1000) / 10 : 0
            } : null,
            daily
        };

        if (useCache) setCache(cacheKey, response, 'stats', 60 * 1000);
        res.json(response);
    } catch (error) {
        console.error('Inbox confirmation analytics error:', error);
        res.status(500).json({ error: 'Failed to fetch confirmation analytics' });
    }
});

// Get chat analytics (response rates, etc.)
router.get('/chat/analytics/overview', verifyToken, async (req, res) => {
    try {
        const { startDate, endDate, noLimit } = req.query;

        const analyticsCacheKey = `analytics_overview:${startDate || 'all'}:${endDate || 'all'}:${noLimit || 'false'}`;

        // Build date filter - support custom date range or noLimit for all data
        let dateFilter = "";
        const dateParams = [];

        if (startDate && endDate) {
            // Convert IST dates from frontend to UTC for database query
            const utcStartDate = fromISTtoUTC(startDate + ' 00:00:00') || (startDate + ' 00:00:00');
            const utcEndDate = fromISTtoUTC(endDate + ' 23:59:59') || (endDate + ' 23:59:59');
            dateFilter = "WHERE s.created_at >= ? AND s.created_at <= ?";
            dateParams.push(utcStartDate, utcEndDate);
        } else if (!noLimit || noLimit !== 'true') {
            // Default: last 30 days if no date range and noLimit not set
            dateFilter = "WHERE s.created_at >= NOW() - INTERVAL '30 days'";
        }
        // If noLimit=true and no dates, dateFilter stays empty (ALL historical data)

        // Same derived 'shipped' semantics as the /shoppers list endpoint:
        // a confirmed shopper whose orders row carries an AWB / shipped status.
        // 'confirmed' therefore only counts confirmed-but-not-yet-shipped shoppers.
        const shippedExpr = `(o.awb IS NOT NULL OR o.status = 'shipped')`;

        // Overall stats plus the daily per-status breakdown, run concurrently
        // inside a single-flight loader.
        //
        // Both used to be sequential awaits behind a bare getCached/setCache
        // pair, so nothing stopped two dashboards opening at once from each
        // running the full-history aggregation: the log shows the same
        // "COUNT(*) as total_orders" statement twice 4s apart at 2418ms and
        // 5897ms, holding two of ten pool slots and pushing 370-450ms of
        // queueing onto every unrelated query in between. getOrLoad shares one
        // in-flight promise per key, and Promise.all makes the pair cost the
        // slower of the two instead of their sum.
        //
        // Cache for 15 minutes — analytics queries are expensive. Stays in the
        // 'stats' namespace so admin actions that call invalidateCache('stats')
        // keep refreshing it early.
        const response = await caches.stats.getOrLoad(analyticsCacheKey, async () => {
            const [stats, dailyStats] = await Promise.all([
                dbAdapter.query(`
                    SELECT
                        COUNT(*) as total_orders,
                        COUNT(DISTINCT s.phone) as total_shoppers,
                        SUM(CASE WHEN s.status = 'confirmed' AND NOT COALESCE(${shippedExpr}, false) THEN 1 ELSE 0 END) as confirmed_count,
                        SUM(CASE WHEN s.status = 'confirmed' AND ${shippedExpr} THEN 1 ELSE 0 END) as shipped_count,
                        SUM(CASE WHEN s.status = 'cancelled' THEN 1 ELSE 0 END) as cancelled_count,
                        SUM(CASE WHEN s.status = 'edit_details' THEN 1 ELSE 0 END) as edit_requests_count,
                        SUM(CASE WHEN s.status = 'pending' THEN 1 ELSE 0 END) as pending_count,
                        SUM(CASE WHEN s.customer_message IS NOT NULL THEN 1 ELSE 0 END) as responded_count,
                        AVG(CASE WHEN s.response_count > 0 THEN s.response_count END) as avg_response_count
                    FROM store_shoppers s
                    LEFT JOIN orders o ON o.order_id = s.order_id
                    ${dateFilter}
                `, dateParams),

                // created_at is TIMESTAMP (no tz) storing UTC — convert UTC→IST correctly
                dbAdapter.query(`
                    SELECT
                        TO_CHAR(DATE(s.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata'), 'YYYY-MM-DD') as date,
                        COUNT(*) as total,
                        SUM(CASE WHEN s.status = 'confirmed' AND NOT COALESCE(${shippedExpr}, false) THEN 1 ELSE 0 END) as confirmed,
                        SUM(CASE WHEN s.status = 'confirmed' AND ${shippedExpr} THEN 1 ELSE 0 END) as shipped,
                        SUM(CASE WHEN s.status = 'pending' THEN 1 ELSE 0 END) as pending,
                        SUM(CASE WHEN s.status = 'cancelled' THEN 1 ELSE 0 END) as cancelled,
                        SUM(CASE WHEN s.status = 'edit_details' THEN 1 ELSE 0 END) as edit_details,
                        SUM(CASE WHEN s.status != 'pending' THEN 1 ELSE 0 END) as responded
                    FROM store_shoppers s
                    LEFT JOIN orders o ON o.order_id = s.order_id
                    ${dateFilter}
                    GROUP BY DATE(s.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')
                    ORDER BY date DESC
                `, dateParams)
            ]);

            return {
                success: true,
                overview: stats[0] || {},
                daily: dailyStats
            };
        }, 15 * 60 * 1000);

        res.json(response);
    } catch (error) {
        console.error('Chat analytics error:', error);
        res.status(500).json({ error: 'Failed to fetch analytics' });
    }
});

// ============================================
// Follow-Up Campaign Endpoints
// ============================================

// Get all follow-up campaigns
router.get('/follow-up/campaigns', verifyToken, async (req, res) => {
    try {
        const { status, limit } = req.query;
        const result = await followUpService.getCampaigns({ status, limit });
        
        if (result.success) {
            res.json(result);
        } else {
            res.status(500).json({ error: result.error });
        }
    } catch (error) {
        console.error('Follow-up campaigns error:', error);
        res.status(500).json({ error: 'Failed to fetch campaigns' });
    }
});

// Create new follow-up campaign
router.post('/follow-up/campaigns', verifyToken, async (req, res) => {
    try {
        const { name, templateName, messageContent, recipients } = req.body;
        
        // Create campaign
        const result = await followUpService.createCampaign({
            name,
            templateName,
            messageContent,
            createdBy: req.admin?.username || 'admin'
        });
        
        if (!result.success) {
            return res.status(500).json({ error: result.error });
        }
        
        const campaignId = result.campaign.id;
        
        // Add recipients if provided
        if (recipients) {
            let shoppers = [];
            
            if (recipients.type === 'all_pending') {
                // Get all pending shoppers
                const pendingShoppers = await followUpService.getPendingShoppers();
                shoppers = pendingShoppers;
            } else if (recipients.type === 'selected' && recipients.shopperIds) {
                // Get selected shoppers
                for (const shopperId of recipients.shopperIds) {
                    const shopper = await dbAdapter.query(
                        'SELECT * FROM store_shoppers WHERE id = ?',
                        [shopperId]
                    );
                    if (shopper && shopper.length > 0) {
                        shoppers.push(shopper[0]);
                    }
                }
            } else if (recipients.type === 'manual' && recipients.entries) {
                // Process manual entries (phone numbers or order IDs)
                for (const entry of recipients.entries) {
                    // Try to find by phone or order_id
                    let shopper = await dbAdapter.query(
                        'SELECT * FROM store_shoppers WHERE phone = ? OR order_id = ? LIMIT 1',
                        [entry, entry]
                    );
                    if (shopper && shopper.length > 0) {
                        shoppers.push(shopper[0]);
                    }
                }
            } else if (recipients.type === 'imported' && recipients.entries) {
                // Process imported entries
                for (const entry of recipients.entries) {
                    let shopper = await dbAdapter.query(
                        'SELECT * FROM store_shoppers WHERE phone = ? OR order_id = ? LIMIT 1',
                        [entry, entry]
                    );
                    if (shopper && shopper.length > 0) {
                        shoppers.push(shopper[0]);
                    }
                }
            }
            
            // Add shoppers to campaign
            if (shoppers.length > 0) {
                await followUpService.addRecipients(campaignId, shoppers);
            }
        }
        
        res.json(result);
    } catch (error) {
        console.error('Create follow-up campaign error:', error);
        res.status(500).json({ error: 'Failed to create campaign' });
    }
});

// Get campaign details
router.get('/follow-up/campaigns/:id', verifyToken, async (req, res) => {
    try {
        const { id } = req.params;
        const campaignId = parseInt(id);
        
        if (isNaN(campaignId)) {
            return res.status(400).json({ error: 'Invalid campaign ID' });
        }
        
        const result = await followUpService.getCampaignDetails(campaignId);
        
        if (result.success) {
            res.json(result);
        } else {
            res.status(404).json({ error: result.error });
        }
    } catch (error) {
        console.error('Follow-up campaign details error:', error);
        res.status(500).json({ error: 'Failed to fetch campaign details' });
    }
});

// Add recipients to campaign
router.post('/follow-up/campaigns/:id/recipients', verifyToken, async (req, res) => {
    try {
        const { id } = req.params;
        const { shoppers } = req.body;
        const campaignId = parseInt(id);
        
        if (isNaN(campaignId)) {
            return res.status(400).json({ error: 'Invalid campaign ID' });
        }
        
        if (!shoppers || !Array.isArray(shoppers) || shoppers.length === 0) {
            return res.status(400).json({ error: 'Shoppers array is required' });
        }
        
        const result = await followUpService.addRecipients(campaignId, shoppers);
        
        if (result.success) {
            res.json(result);
        } else {
            res.status(500).json({ error: result.error });
        }
    } catch (error) {
        console.error('Add recipients error:', error);
        res.status(500).json({ error: 'Failed to add recipients' });
    }
});

// Start/send campaign
router.post('/follow-up/campaigns/:id/send', verifyToken, async (req, res) => {
    try {
        const { id } = req.params;
        const campaignId = parseInt(id);
        
        if (isNaN(campaignId)) {
            return res.status(400).json({ error: 'Invalid campaign ID' });
        }
        logOperatorActivity(req, 'followup_send', `Sent follow-up campaign ${campaignId}`);
        
        const result = await followUpService.sendCampaign(campaignId);
        
        if (result.success) {
            res.json(result);
        } else {
            res.status(500).json({ error: result.error });
        }
    } catch (error) {
        console.error('Send campaign error:', error);
        res.status(500).json({ error: 'Failed to start campaign' });
    }
});

// Pause campaign
router.post('/follow-up/campaigns/:id/pause', verifyToken, async (req, res) => {
    try {
        const { id } = req.params;
        const result = await followUpService.pauseCampaign(parseInt(id));
        
        if (result.success) {
            res.json(result);
        } else {
            res.status(500).json({ error: result.error });
        }
    } catch (error) {
        console.error('Pause campaign error:', error);
        res.status(500).json({ error: 'Failed to pause campaign' });
    }
});

// Resume campaign
router.post('/follow-up/campaigns/:id/resume', verifyToken, async (req, res) => {
    try {
        const { id } = req.params;
        const result = await followUpService.resumeCampaign(parseInt(id));
        
        if (result.success) {
            res.json(result);
        } else {
            res.status(500).json({ error: result.error });
        }
    } catch (error) {
        console.error('Resume campaign error:', error);
        res.status(500).json({ error: 'Failed to resume campaign' });
    }
});

// Delete campaign
router.delete('/follow-up/campaigns/:id', verifyToken, async (req, res) => {
    try {
        const { id } = req.params;
        const result = await followUpService.deleteCampaign(parseInt(id));
        
        if (result.success) {
            res.json(result);
        } else {
            res.status(500).json({ error: result.error });
        }
    } catch (error) {
        console.error('Delete campaign error:', error);
        res.status(500).json({ error: 'Failed to delete campaign' });
    }
});

// Get pending shoppers for selection
router.get('/follow-up/pending-shoppers', verifyToken, async (req, res) => {
    try {
        const { search, startDate, endDate, limit } = req.query;
        const result = await followUpService.getPendingShoppers({
            search,
            startDate,
            endDate,
            limit: limit || 100
        });
        
        if (result.success) {
            res.json(result);
        } else {
            res.status(500).json({ error: result.error });
        }
    } catch (error) {
        console.error('Pending shoppers error:', error);
        res.status(500).json({ error: 'Failed to fetch pending shoppers' });
    }
});

// Import recipients from Excel/CSV
router.post('/follow-up/campaigns/:id/import', verifyToken, async (req, res) => {
    try {
        const { id } = req.params;
        const { fileBase64 } = req.body;
        
        if (!fileBase64) {
            return res.status(400).json({ error: 'File data is required' });
        }
        
        // Parse Excel file
        const buffer = Buffer.from(fileBase64, 'base64');
        const workbook = getXlsx().read(buffer, { type: 'buffer' });
        const firstSheetName = workbook.SheetNames[0];
        const worksheet = workbook.Sheets[firstSheetName];
        const data = getXlsx().utils.sheet_to_json(worksheet);
        
        // Extract order IDs or phone numbers
        const orderIds = [];
        const phones = [];
        
        data.forEach(row => {
            const orderIdKey = Object.keys(row).find(key => 
                key.toLowerCase().includes('order') || 
                key.toLowerCase().includes('order_id')
            );
            const phoneKey = Object.keys(row).find(key => 
                key.toLowerCase().includes('phone') || 
                key.toLowerCase().includes('mobile')
            );
            
            if (orderIdKey && row[orderIdKey]) {
                orderIds.push(String(row[orderIdKey]));
            }
            if (phoneKey && row[phoneKey]) {
                phones.push(whatsappService.formatPhoneNumber(String(row[phoneKey])));
            }
        });
        
        // Find matching shoppers
        let shoppers = [];
        if (orderIds.length > 0) {
            const placeholders = orderIds.map(() => '?').join(',');
            shoppers = await dbAdapter.query(
                `SELECT * FROM store_shoppers 
                 WHERE order_id IN (${placeholders}) 
                 AND status = 'pending'`,
                orderIds
            );
        } else if (phones.length > 0) {
            const placeholders = phones.map(() => '?').join(',');
            shoppers = await dbAdapter.query(
                `SELECT * FROM store_shoppers 
                 WHERE phone IN (${placeholders}) 
                 AND status = 'pending'`,
                phones
            );
        }
        
        // Add to campaign
        const result = await followUpService.addRecipients(parseInt(id), shoppers);
        
        res.json({
            success: true,
            parsed: data.length,
            matched: shoppers.length,
            ...result
        });
    } catch (error) {
        console.error('Import recipients error:', error);
        res.status(500).json({ error: 'Failed to import recipients' });
    }
});

// Get follow-up analytics
router.get('/follow-up/analytics', verifyToken, async (req, res) => {
    try {
        const { status } = req.query;
        const result = await followUpService.getAnalytics({ status });
        
        if (result.success) {
            res.json(result);
        } else {
            res.status(500).json({ error: result.error });
        }
    } catch (error) {
        console.error('Follow-up analytics error:', error);
        res.status(500).json({ error: 'Failed to fetch analytics' });
    }
});

// Export campaign results
router.get('/follow-up/campaigns/:id/export', verifyToken, async (req, res) => {
    try {
        const { id } = req.params;
        const { format = 'xlsx' } = req.query;
        
        const result = await followUpService.getCampaignDetails(parseInt(id));
        
        if (!result.success) {
            return res.status(404).json({ error: result.error });
        }
        
        const exportData = result.recipients.map(r => ({
            'Phone': r.phone,
            'Order ID': r.order_id,
            'Status': r.status,
            'Response Type': r.response_type || '',
            'Sent At': r.sent_at || '',
            'Delivered At': r.delivered_at || '',
            'Read At': r.read_at || '',
            'Responded At': r.responded_at || '',
            'Error': r.error_message || ''
        }));
        
        if (format === 'csv') {
            const ws = getXlsx().utils.json_to_sheet(exportData);
            const csv = getXlsx().utils.sheet_to_csv(ws);
            res.setHeader('Content-Type', 'text/csv');
            res.setHeader('Content-Disposition', `attachment; filename=follow_up_campaign_${id}.csv`);
            return res.send(csv);
        }
        
        // Excel format
        const wb = getXlsx().utils.book_new();
        const ws = getXlsx().utils.json_to_sheet(exportData);
        getXlsx().utils.book_append_sheet(wb, ws, 'Recipients');
        
        const buffer = getXlsx().write(wb, { type: 'buffer', bookType: 'xlsx' });
        
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename=follow_up_campaign_${id}.xlsx`);
        res.send(buffer);
    } catch (error) {
        console.error('Export campaign error:', error);
        res.status(500).json({ error: 'Failed to export campaign' });
    }
});

// ============================================
// Support Portal Management Endpoints
// ============================================

// Support Desk agents (permission 'support_desk') may READ the portal engine
// (the desk Settings tabs mirror this dashboard), but every mutation — and the
// plain-password reveal — stays master-admin only. permissionGate has already
// verified the JWT and set req.admin for every request under /api/admin.
router.use('/support-portals', (req, res, next) => {
    if (req.admin && req.admin.role === 'admin') return next();
    const isPasswordRead = req.method === 'GET' && /\/\d+\/password(?:\?.*)?$/.test(req.originalUrl || req.url || '');
    if (req.method === 'GET' && !isPasswordRead) return next();
    return res.status(403).json({
        success: false,
        error: 'Portal and distribution changes are master-admin only. Desk agents have read-only access.'
    });
});

// Helper to generate a random slug
function generateSlug(name) {
    const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const suffix = Math.random().toString(36).substring(2, 8);
    return `${base}-${suffix}`;
}

// Bulk distribution tools (auto-distribute / rebalance / assign-unassigned) act
// on accounts-section tickets only — the storefront Help & Tickets queue the
// desk shows. Widget-bot tickets share channel='website' (they carry 'WDG-'
// numbers and are portal-assigned at creation), and WhatsApp/Instagram rows are
// already separated by channel, so both stay out of every bulk sweep.
const ACCOUNTS_SCOPE_SQL = "channel = 'website' AND ticket_number NOT LIKE 'WDG-%'";
// Same lane as ACCOUNTS_SCOPE_SQL, qualified for queries that alias the ticket table.
const accountsScope = (alias) => ACCOUNTS_SCOPE_SQL.split(' AND ').map(p => `${alias}.${p.trim()}`).join(' AND ');

// Helper to generate a random password
function generatePassword(length = 10) {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
    let password = '';
    for (let i = 0; i < length; i++) {
        password += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return password;
}

// Create a new support portal
router.post('/support-portals', verifyToken, async (req, res) => {
    try {
        const { name, type, password, config } = req.body;

        if (!name || !type) {
            return res.status(400).json({ success: false, error: 'Name and type are required' });
        }

        if (!['manual', 'time_based', 'auto'].includes(type)) {
            return res.status(400).json({ success: false, error: 'Invalid portal type' });
        }

        const slug = generateSlug(name);
        const portalPassword = password || generatePassword();
        const passwordHash = await bcrypt.hash(portalPassword, 10);

        const shiftStart = config?.time_start || null;
        const shiftEnd = config?.time_end || null;

        const result = await dbAdapter.run(
            `INSERT INTO support_portals (name, slug, password_hash, password_plain, type, config, shift_start, shift_end, is_active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, true)`,
            [name, slug, passwordHash, portalPassword, type, config ? JSON.stringify(config) : null, shiftStart, shiftEnd]
        );

        // Also keep in memory as a fast fallback
        const portalId = result.lastInsertRowid;
        portalPasswords.set(String(portalId), portalPassword);

        const portal = await dbAdapter.query(
            'SELECT id, name, slug, type, config, created_at FROM support_portals WHERE id = ?',
            [portalId]
        );

        res.json({
            success: true,
            portal: portal[0],
            password: portalPassword, // Return plain password once for sharing
            url: `${req.protocol}://${req.get('host')}/portal/support/?slug=${slug}`
        });
    } catch (error) {
        console.error('Create support portal error:', error);
        res.status(500).json({ success: false, error: 'Failed to create support portal' });
    }
});

// List all support portals with ticket counts
router.get('/support-portals', verifyToken, async (req, res) => {
    try {
        const portals = await dbAdapter.query(`
            SELECT p.*, 
                   COUNT(t.id) as ticket_count,
                   SUM(CASE WHEN t.status = 'open' THEN 1 ELSE 0 END) as assigned_count
            FROM support_portals p
            LEFT JOIN support_tickets t ON t.portal_id = p.id
            GROUP BY p.id
            ORDER BY p.created_at DESC
        `);

        // Track how many portals share each shift time window
        const windowPortalCounts = new Map();
        for (const p of portals) {
            if (p.type === 'time_based' && p.config) {
                try {
                    const cfg = typeof p.config === 'string' ? JSON.parse(p.config) : p.config;
                    const key = `${cfg.time_start || ''}-${cfg.time_end || ''}`;
                    windowPortalCounts.set(key, (windowPortalCounts.get(key) || 0) + 1);
                } catch { /* ignore */ }
            }
        }

        const enrichedPortals = await Promise.all(portals.map(async (portal) => {
            const explicitTotal = Number(portal.ticket_count || 0);
            let explicitOpen = Number(portal.assigned_count || 0);

            if (portal.type === 'time_based' && portal.config) {
                try {
                    const config = typeof portal.config === 'string' ? JSON.parse(portal.config) : portal.config;
                    const key = `${config.time_start || ''}-${config.time_end || ''}`;
                    const isSoleOperator = (windowPortalCounts.get(key) || 0) <= 1;

                    // If sole operator in this shift window (e.g. Nitin in Evening), include unassigned open tickets
                    if (isSoleOperator) {
                        const rangeClause = timeRangeSqlClause(config);
                        if (rangeClause) {
                            const [row] = await dbAdapter.query(
                                `SELECT COUNT(*) FILTER (WHERE status = 'open') AS open_count
                                 FROM support_tickets
                                 WHERE portal_id IS NULL AND ${rangeClause}`
                            );
                            explicitOpen += Number(row?.open_count || 0);
                        }
                    }

                    return {
                        ...portal,
                        ticket_count: explicitTotal,
                        assigned_count: explicitOpen,
                        config,
                        url: `${req.protocol}://${req.get('host')}/portal/support/?slug=${portal.slug}`
                    };
                } catch (e) {
                    console.error('Error calculating time-based portal count:', e);
                }
            }
            
            return {
                ...portal,
                ticket_count: explicitTotal,
                assigned_count: explicitOpen,
                config: typeof portal.config === 'string' ? JSON.parse(portal.config) : portal.config,
                url: `${req.protocol}://${req.get('host')}/portal/support/?slug=${portal.slug}`
            };
        }));

        res.json({
            success: true,
            portals: enrichedPortals.map(p => {
                const { password_hash, password_plain, ...rest } = p;
                return rest;
            })
        });
    } catch (error) {
        console.error('List support portals error:', error);
        res.status(500).json({ success: false, error: 'Failed to fetch support portals' });
    }
});

// Update a support portal
router.put('/support-portals/:id', verifyToken, async (req, res) => {
    try {
        const { id } = req.params;
        const { name, slug, type, config, password } = req.body;

        const existing = await dbAdapter.query('SELECT id FROM support_portals WHERE id = ?', [id]);
        if (!existing || existing.length === 0) {
            return res.status(404).json({ success: false, error: 'Portal not found' });
        }

        if (type && !['manual', 'time_based', 'auto'].includes(type)) {
            return res.status(400).json({ success: false, error: 'Invalid portal type' });
        }

        const updates = [];
        const params = [];

        if (name) { updates.push('name = ?'); params.push(name); }
        if (slug) { updates.push('slug = ?'); params.push(slug); }
        if (type) { updates.push('type = ?'); params.push(type); }
        if (config) {
            updates.push('config = ?');
            params.push(JSON.stringify(config));
            if (config.time_start) {
                updates.push('shift_start = ?');
                params.push(config.time_start);
            }
            if (config.time_end) {
                updates.push('shift_end = ?');
                params.push(config.time_end);
            }
        }
        updates.push('updated_at = CURRENT_TIMESTAMP');

        if (password) {
            const passwordHash = await bcrypt.hash(password, 10);
            updates.push('password_hash = ?');
            params.push(passwordHash);
            updates.push('password_plain = ?');
            params.push(password);
            portalPasswords.set(String(id), password);
        }

        if (updates.length <= 1) {
            return res.status(400).json({ success: false, error: 'No fields to update' });
        }

        params.push(id);
        await dbAdapter.run(
            `UPDATE support_portals SET ${updates.join(', ')} WHERE id = ?`,
            params
        );

        const portal = await dbAdapter.query(
            'SELECT id, name, slug, type, config, created_at FROM support_portals WHERE id = ?',
            [id]
        );

        res.json({
            success: true,
            portal: portal[0]
        });
    } catch (error) {
        console.error('Update support portal error:', error);
        res.status(500).json({ success: false, error: 'Failed to update support portal' });
    }
});

// Delete a support portal
router.delete('/support-portals/:id', verifyToken, async (req, res) => {
    try {
        const { id } = req.params;

        // Clear portal_id from assigned tickets
        await dbAdapter.run(
            'UPDATE support_tickets SET portal_id = NULL WHERE portal_id = ?',
            [id]
        );

        await dbAdapter.run(
            'DELETE FROM support_portals WHERE id = ?',
            [id]
        );

        invalidateCache('stats');
        res.json({ success: true, message: 'Portal deleted successfully' });
    } catch (error) {
        console.error('Delete support portal error:', error);
        res.status(500).json({ success: false, error: 'Failed to delete support portal' });
    }
});

// Manually assign tickets to a portal
router.post('/support-portals/:id/assign', verifyToken, async (req, res) => {
    try {
        const { id } = req.params;
        const { ticketIds } = req.body;

        if (!ticketIds || !Array.isArray(ticketIds) || ticketIds.length === 0) {
            return res.status(400).json({ success: false, error: 'Ticket IDs are required' });
        }

        const placeholders = ticketIds.map(() => '?').join(',');
        await dbAdapter.run(
            `UPDATE support_tickets SET portal_id = ? WHERE id IN (${placeholders})`,
            [id, ...ticketIds]
        );
        
        // Invalidate ticket cache when bulk assignments change
        clearAllCaches('tickets');

        // Update assigned_count for the portal
        const countResult = await dbAdapter.query(
            'SELECT COUNT(*) as count FROM support_tickets WHERE portal_id = ? AND status = \'open\'',
            [id]
        );
        const newCount = countResult[0]?.count || 0;
        await dbAdapter.run(
            'UPDATE support_portals SET assigned_count = ? WHERE id = ?',
            [newCount, id]
        );

        invalidateCache('stats');
        res.json({ success: true, message: `${ticketIds.length} tickets assigned to portal` });
    } catch (error) {
        console.error('Assign tickets error:', error);
        res.status(500).json({ success: false, error: 'Failed to assign tickets' });
    }
});

// Clear all ticket assignments from a portal
router.post('/support-portals/:id/clear', verifyToken, async (req, res) => {
    try {
        const { id } = req.params;

        await dbAdapter.run(
            'UPDATE support_tickets SET portal_id = NULL WHERE portal_id = ?',
            [id]
        );
        
        // Invalidate ticket cache when assignments are cleared
        clearAllCaches('tickets');

        invalidateCache('stats');
        res.json({ success: true, message: 'All tickets cleared from portal' });
    } catch (error) {
        console.error('Clear portal tickets error:', error);
        res.status(500).json({ success: false, error: 'Failed to clear tickets' });
    }
});

// Helper: resolve the tickets that currently belong to a portal (returns row objects).
// Works for all portal types: manual/auto own tickets via portal_id, time-based portals
// see BOTH their explicitly-assigned tickets AND unassigned tickets in their time window.
async function getPortalTicketRows(portal, onlyOpen = true) {
    const statusClause = onlyOpen ? " AND status = 'open'" : "";
    const cacheKey = `portal_tickets:${portal.id}:${onlyOpen ? 'open' : 'all'}`;
    
    // Cache for 30 seconds to reduce query frequency during dashboard polling
    return await caches.tickets.getOrLoad(cacheKey, async () => {
        if (portal.type === 'time_based') {
            const config = portal.config
                ? (typeof portal.config === 'string' ? JSON.parse(portal.config) : portal.config)
                : {};
            const rangeClause = timeRangeSqlClause(config);
            if (!rangeClause) {
                // No time window — fall back to explicitly-assigned only
                return await dbAdapter.query(
                    `SELECT id, created_at, status, portal_id FROM support_tickets WHERE portal_id = ?${statusClause} ORDER BY created_at DESC LIMIT 1000`,
                    [portal.id]
                );
            }
            // Show BOTH: explicitly-assigned tickets (round-robin / split / transfer)
            // AND unassigned tickets whose created_at falls in the portal's time window.
            return await dbAdapter.query(
                `SELECT id, created_at, status, portal_id FROM support_tickets
                 WHERE (portal_id = ? OR (portal_id IS NULL AND (${rangeClause})))${statusClause}
                 ORDER BY created_at DESC LIMIT 1000`,
                [portal.id]
            );
        }
        return await dbAdapter.query(
            `SELECT id, created_at, status, portal_id FROM support_tickets WHERE portal_id = ?${statusClause} ORDER BY created_at DESC LIMIT 1000`,
            [portal.id]
        );
    }, 30000); // 30 second TTL
}

// Split a portal into N portals with even (round-robin) ticket distribution.
// Typical use: turn one time-based portal into 2 portals sharing its load evenly.
router.post('/support-portals/:id/split', verifyToken, async (req, res) => {
    try {
        const { id } = req.params;
        const { count = 2, namePrefix, keepSource = false, onlyOpen = true } = req.body;

        const splitCount = parseInt(count);
        if (!splitCount || splitCount < 2 || splitCount > 10) {
            return res.status(400).json({ success: false, error: 'Split count must be between 2 and 10' });
        }

        const portals = await dbAdapter.query('SELECT * FROM support_portals WHERE id = ?', [id]);
        if (!portals || portals.length === 0) {
            return res.status(404).json({ success: false, error: 'Portal not found' });
        }
        const source = portals[0];

        // Resolve the tickets currently belonging to the source portal
        const tickets = await getPortalTicketRows(source, onlyOpen);
        if (!tickets || tickets.length === 0) {
            return res.status(400).json({ success: false, error: 'Source portal has no tickets to split' });
        }

        // Create N new portals inheriting the source portal's type and time config
        const prefix = (namePrefix && String(namePrefix).trim()) || source.name;
        const isTimeBased = source.type === 'time_based';
        const newType = isTimeBased ? 'time_based' : 'manual';
        const newConfig = isTimeBased ? (typeof source.config === 'string' ? source.config : JSON.stringify(source.config || {})) : null;
        const createdPortals = [];
        for (let i = 0; i < splitCount; i++) {
            const name = `${prefix} ${i + 1}`;
            const slug = generateSlug(name);
            const password = generatePassword();
            const passwordHash = await bcrypt.hash(password, 10);

            const rows = await dbAdapter.query(
                `INSERT INTO support_portals (name, slug, password_hash, type, config, shift_start, shift_end, is_active, assigned_count)
                 VALUES (?, ?, ?, ?, ?, ?, ?, true, 0) RETURNING id`,
                [name, slug, passwordHash, newType, newConfig, source.shift_start, source.shift_end]
            );
            const newId = rows[0].id;
            portalPasswords.set(String(newId), password);

            createdPortals.push({
                id: newId,
                name,
                slug,
                password,
                url: `${req.protocol}://${req.get('host')}/portal/support/?slug=${slug}`,
                ticketCount: 0
            });
        }

        // Distribute tickets evenly (round-robin) - BATCHED for performance
        const ticketGroups = new Map();
        for (let i = 0; i < tickets.length; i++) {
            const target = createdPortals[i % splitCount];
            if (!ticketGroups.has(target.id)) {
                ticketGroups.set(target.id, []);
            }
            ticketGroups.get(target.id).push(tickets[i].id);
            target.ticketCount++;
        }

        // Batch update: one query per portal instead of one per ticket
        for (const [portalId, ticketIds] of ticketGroups) {
            const placeholders = ticketIds.map(() => '?').join(',');
            await dbAdapter.run(
                `UPDATE support_tickets SET portal_id = ? WHERE id IN (${placeholders})`,
                [portalId, ...ticketIds]
            );
        }

        // Batch update assigned_count for all new portals
        for (const p of createdPortals) {
            await dbAdapter.run('UPDATE support_portals SET assigned_count = ? WHERE id = ?', [p.ticketCount, p.id]);
        }

        // Optionally remove the source portal (its tickets are now explicitly assigned)
        if (!keepSource) {
            await dbAdapter.run('DELETE FROM support_portals WHERE id = ?', [source.id]);
            portalPasswords.delete(String(source.id));
        }

        await dbAdapter.run(
            'INSERT INTO distribution_history (distribution_type, portal_count, ticket_count, filters_applied) VALUES (?, ?, ?, ?)',
            ['split', createdPortals.length, tickets.length, JSON.stringify({ sourcePortalId: source.id, sourceName: source.name, keepSource, onlyOpen })]
        );

        invalidateCache('stats');
        res.json({
            success: true,
            message: `${tickets.length} tickets split evenly across ${createdPortals.length} portals`,
            portals: createdPortals,
            stats: {
                totalTickets: tickets.length,
                totalPortals: createdPortals.length,
                distributionMode: 'split'
            }
        });
    } catch (error) {
        console.error('Split portal error:', error);
        res.status(500).json({ success: false, error: 'Failed to split portal' });
    }
});

// Transfer tickets from one portal to another.
// Accepts either explicit ticketIds, a count (oldest-first), or moves all tickets.
router.post('/support-portals/transfer', verifyToken, async (req, res) => {
    try {
        const { fromPortalId, toPortalId, ticketIds, count, onlyOpen = true } = req.body;

        if (!fromPortalId || !toPortalId) {
            return res.status(400).json({ success: false, error: 'Source and destination portals are required' });
        }
        if (String(fromPortalId) === String(toPortalId)) {
            return res.status(400).json({ success: false, error: 'Source and destination must be different portals' });
        }

        const dest = await dbAdapter.query('SELECT id FROM support_portals WHERE id = ?', [toPortalId]);
        if (!dest || dest.length === 0) {
            return res.status(404).json({ success: false, error: 'Destination portal not found' });
        }
        const fromPortals = await dbAdapter.query('SELECT * FROM support_portals WHERE id = ?', [fromPortalId]);
        if (!fromPortals || fromPortals.length === 0) {
            return res.status(404).json({ success: false, error: 'Source portal not found' });
        }
        const source = fromPortals[0];

        // Determine which ticket ids to move
        let idsToMove = [];
        if (Array.isArray(ticketIds) && ticketIds.length > 0) {
            idsToMove = ticketIds;
        } else {
            const tickets = await getPortalTicketRows(source, onlyOpen);
            // Oldest first (FIFO) so the longest-waiting tickets move first
            tickets.sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
            const n = count ? Math.min(parseInt(count), tickets.length) : tickets.length;
            idsToMove = tickets.slice(0, n).map(t => t.id);
        }

        if (idsToMove.length === 0) {
            return res.status(400).json({ success: false, error: 'No tickets available to transfer' });
        }

        const placeholders = idsToMove.map(() => '?').join(',');
        await dbAdapter.run(
            `UPDATE support_tickets SET portal_id = ? WHERE id IN (${placeholders})`,
            [toPortalId, ...idsToMove]
        );

        // Recalculate assigned (open) counts for both portals
        for (const pid of [fromPortalId, toPortalId]) {
            const c = await dbAdapter.query(
                "SELECT COUNT(*) as count FROM support_tickets WHERE portal_id = ? AND status = 'open'",
                [pid]
            );
            await dbAdapter.run('UPDATE support_portals SET assigned_count = ? WHERE id = ?', [c[0]?.count || 0, pid]);
        }

        await dbAdapter.run(
            'INSERT INTO distribution_history (distribution_type, portal_count, ticket_count, filters_applied) VALUES (?, ?, ?, ?)',
            ['transfer', 2, idsToMove.length, JSON.stringify({ fromPortalId, toPortalId })]
        );

        invalidateCache('stats');
        res.json({ success: true, message: `${idsToMove.length} ticket(s) transferred`, transferred: idsToMove.length });
    } catch (error) {
        console.error('Transfer tickets error:', error);
        res.status(500).json({ success: false, error: 'Failed to transfer tickets' });
    }
});

// Auto-distribute open tickets into N portals with advanced features
router.post('/support-portals/auto-distribute', verifyToken, async (req, res) => {
    try {
        const { 
            count, 
            namePrefix,
            distributionMode = 'round_robin',
            filters = {},
            shifts = [],
            portalSettings = {}
        } = req.body;

        const isShiftDistribution = distributionMode === 'shift_based';
        const normalizedShifts = Array.isArray(shifts)
            ? shifts.map((shift, index) => {
                const rawPortalCount = parseInt(shift.portalCount || shift.count || 1);
                return {
                    name: String(shift.name || `Shift ${index + 1}`).trim(),
                    prefix: String(shift.prefix || shift.name || namePrefix || 'Agent').trim(),
                    start: shift.start,
                    end: shift.end,
                    portalCount: Number.isFinite(rawPortalCount) ? Math.max(1, rawPortalCount) : 1
                };
            })
            : [];
        const totalShiftPortals = normalizedShifts.reduce((sum, shift) => sum + shift.portalCount, 0);

        if (isShiftDistribution) {
            if (normalizedShifts.length === 0) {
                return res.status(400).json({ success: false, error: 'At least one time period is required' });
            }
            if (totalShiftPortals < 1 || totalShiftPortals > 50) {
                return res.status(400).json({ success: false, error: 'Shift-based distribution supports 1 to 50 total portals' });
            }
            for (const shift of normalizedShifts) {
                if (!shift.start || !shift.end) {
                    return res.status(400).json({ success: false, error: 'Each time period requires a start and end time' });
                }
            }
        } else if (!count || count < 2 || count > 20) {
            return res.status(400).json({ success: false, error: 'Count must be between 2 and 20' });
        }

        // Build ticket query based on filters (accounts-section tickets only)
        let ticketQuery = `SELECT id, created_at, status FROM support_tickets WHERE status = 'open' AND ${ACCOUNTS_SCOPE_SQL}`;
        const queryParams = [];

        // Apply date/time filters
        if (filters.dateFrom) {
            ticketQuery += " AND DATE(created_at) >= ?";
            queryParams.push(filters.dateFrom);
        }
        if (filters.dateTo) {
            ticketQuery += " AND DATE(created_at) <= ?";
            queryParams.push(filters.dateTo);
        }
        if (filters.timeFrom) {
            ticketQuery += " AND TIME(created_at) >= ?";
            queryParams.push(filters.timeFrom);
        }
        if (filters.timeTo) {
            ticketQuery += " AND TIME(created_at) <= ?";
            queryParams.push(filters.timeTo);
        }

        ticketQuery += " ORDER BY created_at DESC";

        const openTickets = await dbAdapter.query(ticketQuery, queryParams);

        if (!openTickets || openTickets.length === 0) {
            return res.status(400).json({ success: false, error: 'No tickets match the specified filters' });
        }

        const createdPortals = [];
        const shiftPortalGroups = [];
        const maxTickets = portalSettings.maxTickets || null;

        // Create portals based on distribution mode
        if (isShiftDistribution) {
            // Create one or more portals for each time period. Tickets inside a period
            // are distributed only across that period's portals to avoid cross-shift mixing.
            for (let i = 0; i < normalizedShifts.length; i++) {
                const shift = normalizedShifts[i];
                const group = { shift, portals: [], nextIndex: 0 };

                for (let portalIndex = 0; portalIndex < shift.portalCount; portalIndex++) {
                    const name = shift.portalCount > 1
                        ? `${shift.prefix} ${portalIndex + 1}`
                        : shift.prefix;
                    const slug = generateSlug(name);
                    const password = generatePassword();
                    const passwordHash = await bcrypt.hash(password, 10);

                    const distributionRule = JSON.stringify({
                        shift_name: shift.name,
                        shift_start: shift.start,
                        shift_end: shift.end,
                        shift_portal_count: shift.portalCount,
                        shift_portal_index: portalIndex + 1,
                        date_from: filters.dateFrom || null,
                        date_to: filters.dateTo || null,
                        status_filter: filters.statusFilter || ['open']
                    });

                    const result = await dbAdapter.run(
                        `INSERT INTO support_portals (name, slug, password_hash, type, config, max_tickets, shift_start, shift_end, is_active, distribution_rule, assigned_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                        [name, slug, passwordHash, 'auto', JSON.stringify({ shift, shiftPortalIndex: portalIndex + 1 }), maxTickets, shift.start, shift.end, 1, distributionRule, 0]
                    );

                    const portal = {
                        id: result.lastInsertRowid,
                        name,
                        slug,
                        password,
                        url: `${req.protocol}://${req.get('host')}/portal/support/?slug=${slug}`,
                        shift,
                        maxTickets,
                        ticketCount: 0
                    };

                    createdPortals.push(portal);
                    group.portals.push(portal);
                }

                shiftPortalGroups.push(group);
            }
        } else {
            // Create N portals (round_robin, filter_based, workload_balanced)
            for (let i = 0; i < count; i++) {
                const name = `${namePrefix || 'Portal'} ${i + 1}`;
                const slug = generateSlug(name);
                const password = generatePassword();
                const passwordHash = await bcrypt.hash(password, 10);

                const distributionRule = JSON.stringify({
                    date_from: filters.dateFrom || null,
                    date_to: filters.dateTo || null,
                    time_from: filters.timeFrom || null,
                    time_to: filters.timeTo || null,
                    status_filter: filters.statusFilter || ['open']
                });

                const result = await dbAdapter.run(
                    `INSERT INTO support_portals (name, slug, password_hash, type, config, max_tickets, is_active, distribution_rule, assigned_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [name, slug, passwordHash, 'auto', null, maxTickets, 1, distributionRule, 0]
                );

                createdPortals.push({
                    id: result.lastInsertRowid,
                    name,
                    slug,
                    password,
                    url: `${req.protocol}://${req.get('host')}/portal/support/?slug=${slug}`,
                    maxTickets,
                    ticketCount: 0
                });
            }
        }

        // Distribute tickets based on mode
        let distributionStats = {};

        if (isShiftDistribution) {
            // Shift-based distribution: match each ticket to its time period, then
            // evenly round-robin within that period's own portals.
            for (const ticket of openTickets) {
                const matchedShift = matchTicketToShift(ticket.created_at, normalizedShifts);
                if (!matchedShift) continue;

                const group = shiftPortalGroups.find(g => g.shift === matchedShift);
                if (!group || group.portals.length === 0) continue;

                let targetPortal = null;
                for (let attempt = 0; attempt < group.portals.length; attempt++) {
                    const candidate = group.portals[group.nextIndex % group.portals.length];
                    group.nextIndex++;

                    if (!maxTickets || candidate.ticketCount < maxTickets) {
                        targetPortal = candidate;
                        break;
                    }
                }

                if (targetPortal) {
                    await dbAdapter.run(
                        'UPDATE support_tickets SET portal_id = ? WHERE id = ?',
                        [targetPortal.id, ticket.id]
                    );
                    targetPortal.ticketCount++;
                }
            }
        } else if (distributionMode === 'workload_balanced') {
            // Workload-balanced distribution
            for (const ticket of openTickets) {
                // Find portal with least tickets
                let minPortal = createdPortals[0];
                let minCount = createdPortals[0].ticketCount;

                for (const portal of createdPortals) {
                    if (portal.ticketCount < minCount) {
                        if (!maxTickets || portal.ticketCount < maxTickets) {
                            minPortal = portal;
                            minCount = portal.ticketCount;
                        }
                    }
                }

                if (minPortal && (!maxTickets || minPortal.ticketCount < maxTickets)) {
                    await dbAdapter.run(
                        'UPDATE support_tickets SET portal_id = ? WHERE id = ?',
                        [minPortal.id, ticket.id]
                    );
                    minPortal.ticketCount++;
                }
            }
        } else {
            // Round-robin or filter-based (even distribution)
            for (let i = 0; i < openTickets.length; i++) {
                const portalIndex = i % count;
                if (!maxTickets || createdPortals[portalIndex].ticketCount < maxTickets) {
                    await dbAdapter.run(
                        'UPDATE support_tickets SET portal_id = ? WHERE id = ?',
                        [createdPortals[portalIndex].id, openTickets[i].id]
                    );
                    createdPortals[portalIndex].ticketCount++;
                }
            }
        }

        // Update assigned_count in database
        for (const portal of createdPortals) {
            await dbAdapter.run(
                'UPDATE support_portals SET assigned_count = ? WHERE id = ?',
                [portal.ticketCount, portal.id]
            );
        }

        // Record distribution in history
        await dbAdapter.run(
            'INSERT INTO distribution_history (distribution_type, portal_count, ticket_count, filters_applied) VALUES (?, ?, ?, ?)',
            [distributionMode, createdPortals.length, openTickets.length, JSON.stringify({ filters, shifts: normalizedShifts.length > 0 ? normalizedShifts : shifts, portalSettings })]
        );

        invalidateCache('stats');
        res.json({
            success: true,
            message: `${openTickets.length} tickets distributed across ${createdPortals.length} portals`,
            portals: createdPortals,
            stats: {
                totalTickets: openTickets.length,
                totalPortals: createdPortals.length,
                distributionMode,
                portalBreakdown: createdPortals.map(p => ({
                    name: p.name,
                    ticketCount: p.ticketCount,
                    capacity: maxTickets || 'unlimited',
                    utilization: maxTickets ? Math.round((p.ticketCount / maxTickets) * 100) : null
                }))
            }
        });
    } catch (error) {
        console.error('Auto-distribute error:', error);
        res.status(500).json({ success: false, error: 'Failed to auto-distribute tickets' });
    }
});

// Helper function to match ticket to shift
function matchTicketToShift(ticketCreatedAt, shifts) {
    const ticketDate = new Date(ticketCreatedAt);
    const ticketHour = ticketDate.getHours();
    const ticketMinute = ticketDate.getMinutes();
    const ticketTime = ticketHour * 60 + ticketMinute;

    for (const shift of shifts) {
        const [startH, startM] = shift.start.split(':').map(Number);
        const [endH, endM] = shift.end.split(':').map(Number);
        const startTime = startH * 60 + startM;
        const endTime = endH * 60 + endM;

        // Handle overnight shifts (e.g., 17:00 - 01:00)
        if (endTime < startTime) {
            if (ticketTime >= startTime || ticketTime < endTime) {
                return shift;
            }
        } else {
            if (ticketTime >= startTime && ticketTime < endTime) {
                return shift;
            }
        }
    }
    return null;
}

// Get distribution statistics
router.get('/support-portals/distribution-stats', verifyToken, async (req, res) => {
    try {
        const history = await dbAdapter.query(
            'SELECT * FROM distribution_history ORDER BY created_at DESC LIMIT 50'
        );

        const portalStats = await dbAdapter.query(
            `SELECT 
                id, name, max_tickets, assigned_count, shift_start, shift_end, is_active,
                CASE 
                    WHEN max_tickets > 0 THEN ROUND((assigned_count * 100.0 / max_tickets), 1)
                    ELSE 0
                END as utilization_percent
            FROM support_portals 
            WHERE type = 'auto' 
            ORDER BY created_at DESC`
        );

        res.json({
            success: true,
            history,
            portalStats,
            summary: {
                totalDistributions: history.length,
                totalPortals: portalStats.length,
                avgUtilization: portalStats.length > 0 
                    ? Math.round(portalStats.reduce((sum, p) => sum + parseFloat(p.utilization_percent), 0) / portalStats.length)
                    : 0
            }
        });
    } catch (error) {
        console.error('Distribution stats error:', error);
        res.status(500).json({ success: false, error: 'Failed to fetch distribution stats' });
    }
});

// Update portal distribution rules
router.post('/support-portals/:id/update-rules', verifyToken, async (req, res) => {
    try {
        const { id } = req.params;
        const { maxTickets, shiftStart, shiftEnd, isActive, distributionRule, priorityLevel } = req.body;

        const updates = [];
        const values = [];

        if (maxTickets !== undefined) {
            updates.push('max_tickets = ?');
            values.push(maxTickets);
        }
        if (shiftStart !== undefined) {
            updates.push('shift_start = ?');
            values.push(shiftStart);
        }
        if (shiftEnd !== undefined) {
            updates.push('shift_end = ?');
            values.push(shiftEnd);
        }
        if (isActive !== undefined) {
            updates.push('is_active = ?');
            values.push(isActive ? 1 : 0);
        }
        if (distributionRule !== undefined) {
            updates.push('distribution_rule = ?');
            values.push(JSON.stringify(distributionRule));
        }
        if (priorityLevel !== undefined) {
            updates.push('priority_level = ?');
            values.push(priorityLevel);
        }

        if (updates.length === 0) {
            return res.status(400).json({ success: false, error: 'No updates provided' });
        }

        updates.push('updated_at = CURRENT_TIMESTAMP');
        values.push(id);

        await dbAdapter.run(
            `UPDATE support_portals SET ${updates.join(', ')} WHERE id = ?`,
            values
        );

        invalidateCache('stats');
        res.json({ success: true, message: 'Portal rules updated successfully' });
    } catch (error) {
        console.error('Update portal rules error:', error);
        res.status(500).json({ success: false, error: 'Failed to update portal rules' });
    }
});

// Rebalance tickets across existing portals using round-robin
router.post('/support-portals/rebalance', verifyToken, async (req, res) => {
    try {
        const { portalIds, shift } = req.body;

        // Fetch all active portals in deterministic order
        const allPortals = await dbAdapter.query(
            "SELECT id, name, type, config, shift_start, shift_end, max_tickets, assigned_count FROM support_portals WHERE is_active = true ORDER BY id ASC"
        );

        let portals = [];
        if (shift === 'morning' || shift === 'evening') {
            portals = allPortals.filter(p => {
                if (p.type === 'time_based' && p.config) {
                    const cfg = typeof p.config === 'string' ? JSON.parse(p.config) : p.config;
                    const start = cfg.time_start || p.shift_start || '';
                    const end = cfg.time_end || p.shift_end || '';
                    if (end && start && end < start) {
                        return (start >= '17:00' ? 'evening' : 'morning') === shift;
                    }
                    if (start >= '09:00' && end <= '17:00') return shift === 'morning';
                    if (start >= '17:00' && end <= '21:00') return shift === 'evening';
                }
                return false;
            });
        } else if (Array.isArray(portalIds) && portalIds.length > 0) {
            const idSet = new Set(portalIds.map(Number));
            portals = allPortals.filter(p => idSet.has(p.id));
        } else {
            // Default to all active shift or auto portals
            portals = allPortals.filter(p => p.type === 'auto' || p.type === 'time_based');
        }

        if (!portals || portals.length < 2) {
            return res.status(400).json({ success: false, error: 'Need at least 2 active portals to rebalance' });
        }

        const portalIdList = portals.map(p => p.id).join(',');
        
        // Build ticket query: open tickets assigned to these portals PLUS unassigned open tickets in the shift window
        const timeClauses = [];
        for (const p of portals) {
            if (p.type === 'time_based' && p.config) {
                try {
                    const cfg = typeof p.config === 'string' ? JSON.parse(p.config) : p.config;
                    const tc = timeRangeSqlClause(cfg);
                    if (tc && !timeClauses.includes(tc)) timeClauses.push(tc);
                } catch { /* ignore */ }
            }
        }

        let whereClause = `portal_id IN (${portalIdList})`;
        if (timeClauses.length > 0) {
            whereClause = `(${whereClause} OR (portal_id IS NULL AND (${timeClauses.join(' OR ')})))`;
        }

        const tickets = await dbAdapter.query(
            `SELECT id FROM support_tickets WHERE ${whereClause} AND status = 'open' AND ${ACCOUNTS_SCOPE_SQL} ORDER BY created_at ASC`
        );

        if (!tickets || tickets.length === 0) {
            return res.status(400).json({ success: false, error: 'No open tickets found to rebalance' });
        }

        // Distribute tickets using pure ROUND-ROBIN across the portals
        const ticketGroups = new Map();
        for (const p of portals) {
            ticketGroups.set(p.id, []);
        }

        for (let i = 0; i < tickets.length; i++) {
            const targetPortal = portals[i % portals.length];
            ticketGroups.get(targetPortal.id).push(tickets[i].id);
        }

        // Batch update support_tickets in chunks of 500 for database performance
        for (const [targetPortalId, ticketIds] of ticketGroups) {
            for (let c = 0; c < ticketIds.length; c += 500) {
                const chunk = ticketIds.slice(c, c + 500);
                const placeholders = chunk.map(() => '?').join(',');
                await dbAdapter.run(
                    `UPDATE support_tickets SET portal_id = ? WHERE id IN (${placeholders})`,
                    [targetPortalId, ...chunk]
                );
            }
            await dbAdapter.run(
                'UPDATE support_portals SET assigned_count = ? WHERE id = ?',
                [ticketIds.length, targetPortalId]
            );
        }

        // Record operation in history
        await dbAdapter.run(
            'INSERT INTO distribution_history (distribution_type, portal_count, ticket_count, filters_applied) VALUES (?, ?, ?, ?)',
            ['rebalance_round_robin', portals.length, tickets.length, JSON.stringify({ shift: shift || 'custom', portalIds: portals.map(p => p.id), mode: 'round_robin' })]
        );

        invalidateCache('stats');
        res.json({
            success: true,
            message: `${tickets.length} tickets distributed evenly via round-robin across ${portals.length} portals (${portals.map(p => p.name).join(', ')})`,
            ticketsRebalanced: tickets.length,
            portalsCount: portals.length,
            stats: portals.map(p => ({
                portalId: p.id,
                name: p.name,
                ticketCount: ticketGroups.get(p.id)?.length || 0
            }))
        });
    } catch (error) {
        console.error('Rebalance error:', error);
        res.status(500).json({ success: false, error: 'Failed to rebalance tickets' });
    }
});

// Portal analytics — single endpoint returning all stats via aggregated SQL.
// Memory-smart: never loads full ticket rows, only COUNT(*) aggregations.
// Scope: the storefront Help & Tickets lane only (ACCOUNTS_SCOPE_SQL), so these
// numbers describe the queue the desk actually shows instead of every channel.
router.get('/support-portals/analytics', verifyToken, async (req, res) => {
    try {
        // 1) Per-portal stats + unassigned stats in ONE query using GROUPING SETS
        const portalStats = await dbAdapter.query(`
            SELECT
                CASE WHEN GROUPING(p.id) = 1 THEN -1 ELSE COALESCE(p.id, 0) END AS portal_id,
                CASE WHEN GROUPING(p.id) = 1 THEN '__grand_total__' ELSE COALESCE(p.name, 'Unassigned') END AS portal_name,
                COALESCE(p.type, 'unassigned') AS portal_type,
                p.config                     AS portal_config,
                p.shift_start,
                p.shift_end,
                p.is_active,
                p.max_tickets,
                COUNT(*)::int                AS total,
                COUNT(*) FILTER (WHERE t.status = 'open')::int      AS open_cnt,
                COUNT(*) FILTER (WHERE t.status = 'resolved')::int  AS resolved_cnt,
                COUNT(*) FILTER (WHERE t.is_read = false)::int      AS unread_cnt,
                COUNT(*) FILTER (WHERE t.created_at >= CURRENT_DATE)::int AS today_cnt
            FROM support_tickets t
            LEFT JOIN support_portals p ON t.portal_id = p.id
            WHERE ${accountsScope('t')}
            GROUP BY GROUPING SETS ((p.id, p.name, p.type, p.config, p.shift_start, p.shift_end, p.is_active, p.max_tickets), ())
            ORDER BY MIN(p.created_at) DESC NULLS LAST
        `);

        // Separate the grand-total row (portal_id = -1) from per-portal rows
        let globalTotals = null;
        const portals = [];
        for (const row of portalStats) {
            if (row.portal_name === '__grand_total__') {
                globalTotals = { total_cnt: row.total, open_cnt: row.open_cnt, resolved_cnt: row.resolved_cnt, unread_cnt: row.unread_cnt, today_cnt: row.today_cnt };
            } else {
                portals.push(row);
            }
        }

        // 2) Unassigned ticket breakdown by IST hour — single lightweight query
        const hourlyUnassigned = await dbAdapter.query(`
            SELECT
                EXTRACT(HOUR FROM (created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata'))::int AS ist_hour,
                COUNT(*)::int AS cnt,
                COUNT(*) FILTER (WHERE status = 'open')::int AS open_cnt
            FROM support_tickets
            WHERE portal_id IS NULL AND ${ACCOUNTS_SCOPE_SQL}
            GROUP BY 1
            ORDER BY 1
        `);

        // 3) Today's ticket volume by IST hour (all tickets) — single query
        const hourlyToday = await dbAdapter.query(`
            SELECT
                EXTRACT(HOUR FROM (created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata'))::int AS ist_hour,
                COUNT(*)::int AS cnt
            FROM support_tickets
            WHERE created_at >= (CURRENT_DATE AT TIME ZONE 'Asia/Kolkata') AND ${ACCOUNTS_SCOPE_SQL}
            GROUP BY 1
            ORDER BY 1
        `);

        // 4) Unassigned by date (last 7 days) — single query
        const dailyUnassigned = await dbAdapter.query(`
            SELECT
                DATE(created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata') AS ist_date,
                COUNT(*)::int AS cnt,
                COUNT(*) FILTER (WHERE status = 'open')::int AS open_cnt
            FROM support_tickets
            WHERE portal_id IS NULL AND created_at >= NOW() - INTERVAL '7 days' AND ${ACCOUNTS_SCOPE_SQL}
            GROUP BY 1
            ORDER BY 1
        `);

        res.json({
            success: true,
            scope: 'website_help_tickets',
            global: globalTotals,
            portals: portals.map(p => ({
                id: p.portal_id,
                name: p.portal_name,
                type: p.portal_type,
                config: p.portal_config ? (typeof p.portal_config === 'string' ? JSON.parse(p.portal_config) : p.portal_config) : null,
                shift_start: p.shift_start,
                shift_end: p.shift_end,
                is_active: p.is_active,
                max_tickets: p.max_tickets,
                total: p.total,
                open: p.open_cnt,
                resolved: p.resolved_cnt,
                unread: p.unread_cnt,
                today: p.today_cnt
            })),
            unassigned: {
                byHour: hourlyUnassigned,
                daily: dailyUnassigned
            },
            todayByHour: hourlyToday
        });
    } catch (error) {
        console.error('Portal analytics error:', error);
        res.status(500).json({ success: false, error: 'Failed to fetch portal analytics' });
    }
});

// Bulk-assign unassigned tickets to a portal (optionally filtered by status / time window)
router.post('/support-portals/assign-unassigned', verifyToken, async (req, res) => {
    try {
        const { portalId, status = 'open', limit } = req.body;
        if (!portalId) {
            return res.status(400).json({ success: false, error: 'portalId is required' });
        }

        // Verify target portal exists
        const [portal] = await dbAdapter.query('SELECT id, name FROM support_portals WHERE id = ?', [portalId]);
        if (!portal) {
            return res.status(404).json({ success: false, error: 'Portal not found' });
        }

        let sql = `UPDATE support_tickets SET portal_id = ? WHERE portal_id IS NULL AND ${ACCOUNTS_SCOPE_SQL}`;
        const params = [portalId];

        if (status) {
            sql += ' AND status = ?';
            params.push(status);
        }

        if (limit && Number.isFinite(limit)) {
            sql = `UPDATE support_tickets SET portal_id = ? WHERE id IN (SELECT id FROM support_tickets WHERE portal_id IS NULL AND ${ACCOUNTS_SCOPE_SQL}${status ? ' AND status = ?' : ''} ORDER BY created_at DESC LIMIT ?)`;
            params.length = 0;
            params.push(portalId);
            if (status) params.push(status);
            params.push(limit);
        }

        const result = await dbAdapter.run(sql, params);

        // Update assigned_count for the target portal
        const [countRow] = await dbAdapter.query(
            "SELECT COUNT(*) as cnt FROM support_tickets WHERE portal_id = ? AND status = 'open'",
            [portalId]
        );
        await dbAdapter.run(
            'UPDATE support_portals SET assigned_count = ? WHERE id = ?',
            [countRow?.cnt || 0, portalId]
        );

        invalidateCache('stats');
        res.json({
            success: true,
            message: `Unassigned tickets transferred to ${portal.name}`,
            transferred: result?.changes || 0
        });
    } catch (error) {
        console.error('Assign unassigned error:', error);
        res.status(500).json({ success: false, error: 'Failed to assign unassigned tickets' });
    }
});

// Get currently active shifts
router.get('/support-portals/active-shifts', verifyToken, async (req, res) => {
    try {
        const now = new Date();
        const currentTime = now.getHours() * 60 + now.getMinutes();

        const portals = await dbAdapter.query(
            "SELECT id, name, shift_start, shift_end, is_active, assigned_count, max_tickets FROM support_portals WHERE type = 'auto' AND is_active = true"
        );

        const activePortals = portals.filter(portal => {
            if (!portal.shift_start || !portal.shift_end) return true; // No shift time = always active

            const [startH, startM] = portal.shift_start.split(':').map(Number);
            const [endH, endM] = portal.shift_end.split(':').map(Number);
            const startTime = startH * 60 + startM;
            const endTime = endH * 60 + endM;

            if (endTime < startTime) {
                return currentTime >= startTime || currentTime < endTime;
            } else {
                return currentTime >= startTime && currentTime < endTime;
            }
        });

        res.json({
            success: true,
            activePortals,
            totalPortals: portals.length,
            currentTime: now.toTimeString().slice(0, 5)
        });
    } catch (error) {
        console.error('Active shifts error:', error);
        res.status(500).json({ success: false, error: 'Failed to fetch active shifts' });
    }
});

// Get last known password for a support portal
router.get('/support-portals/:id/password', verifyToken, async (req, res) => {
    try {
        const { id } = req.params;

        // Try DB first (persists across restarts), fall back to in-memory store
        const portals = await dbAdapter.query(
            'SELECT password_plain FROM support_portals WHERE id = ?',
            [id]
        );
        const password = portals?.[0]?.password_plain || portalPasswords.get(String(id));

        if (!password) {
            return res.json({
                success: true,
                password: null,
                message: 'Password not available. Change the password to set a new one.'
            });
        }

        res.json({ success: true, password });
    } catch (error) {
        console.error('Get portal password error:', error);
        res.status(500).json({ success: false, error: 'Failed to retrieve password' });
    }
});

// Change support portal password
router.put('/support-portals/:id/password', verifyToken, async (req, res) => {
    try {
        const { id } = req.params;
        const { newPassword } = req.body;

        if (!newPassword || newPassword.length < 6) {
            return res.status(400).json({ success: false, error: 'Password must be at least 6 characters' });
        }

        const portal = await dbAdapter.query('SELECT id FROM support_portals WHERE id = ?', [id]);
        if (!portal || portal.length === 0) {
            return res.status(404).json({ success: false, error: 'Portal not found' });
        }

        const passwordHash = await bcrypt.hash(newPassword, 10);
        await dbAdapter.run(
            'UPDATE support_portals SET password_hash = ?, password_plain = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
            [passwordHash, newPassword, id]
        );

        // Also update in-memory store
        portalPasswords.set(String(id), newPassword);

        res.json({
            success: true,
            message: 'Password updated successfully',
            password: newPassword // Return once so admin can share with agent
        });
    } catch (error) {
        console.error('Change portal password error:', error);
        res.status(500).json({ success: false, error: 'Failed to change password' });
    }
});

// ============================================================
// AI SUPPORT ANALYTICS — aggregated insights for the dashboard
// ============================================================

router.get('/support-analytics/ai-overview', verifyToken, async (req, res) => {
    try {
        const { date_from, date_to } = req.query;
        const cacheKey = `ai_support_overview_${date_from || 'all'}_${date_to || 'all'}`;
        const cached = getCached(cacheKey);
        if (cached) return res.json(cached);

        // Build reusable date filter — validated YYYY-MM-DD IST days with the
        // offset applied to the parameters, so created_at stays index-friendly
        // (the old `?::date AT TIME ZONE` form forced a timestamptz cast on the column)
        const dateFilters = istRangeClauses('created_at', date_from, date_to);
        const dateClauses = dateFilters.map(f => f.clause);
        const dateParams = dateFilters.map(f => f.param);
        const dateWhere = dateClauses.length ? ` AND ${dateClauses.join(' AND ')}` : '';
        // Portal perf JOIN needs the same bounds on t.created_at, parameterized
        // (the previous version interpolated date_from as a literal and dropped date_to)
        const tRange = istRangeClauses('t.created_at', date_from, date_to);
        const portalJoinDateFilter = tRange.length ? ' AND ' + tRange.map(c => c.clause).join(' AND ') : '';
        const portalJoinDateParams = tRange.map(c => c.param);
        // Resolution trend follows the selected range (by updated_at), else last 7 days
        const updRange = istRangeClauses('updated_at', date_from, date_to);
        const trendWhere = updRange.length
            ? ' AND ' + updRange.map(c => c.clause).join(' AND ')
            : " AND updated_at >= NOW() - INTERVAL '7 days'";
        const trendParams = updRange.map(c => c.param);

        const [
            totalStats,
            channelStats,
            sentimentStats,
            dailyVolume,
            scenarioStats,
            // ── NEW: deep-dive queries ──
            hourlyPattern,
            channelSentiment,
            portalPerformance,
            confidenceDist,
            resolutionTrend,
            todayStats,
            avgResponseTime,
            peakDayStats,
            channelResolution,
            escalationByChannel
        ] = await Promise.all([
            // Overall ticket stats
            dbAdapter.query(`SELECT
                COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE status = 'open')::int AS open,
                COUNT(*) FILTER (WHERE status = 'resolved')::int AS resolved,
                COUNT(*) FILTER (WHERE is_read = false)::int AS unread,
                COUNT(*) FILTER (WHERE sentiment = 'negative')::int AS negative,
                COUNT(*) FILTER (WHERE sentiment = 'positive')::int AS positive,
                COUNT(*) FILTER (WHERE sentiment = 'neutral')::int AS neutral,
                COUNT(*) FILTER (WHERE ai_scenario IS NOT NULL)::int AS ai_classified,
                COUNT(*) FILTER (WHERE portal_id IS NOT NULL)::int AS portal_assigned
            FROM support_tickets WHERE 1=1${dateWhere}`, dateParams),

            // Channel breakdown
            dbAdapter.query(`SELECT channel, COUNT(*)::int AS count
                FROM support_tickets WHERE 1=1${dateWhere} GROUP BY channel ORDER BY count DESC`, dateParams),

            // Sentiment breakdown
            dbAdapter.query(`SELECT sentiment, COUNT(*)::int AS count
                FROM support_tickets WHERE sentiment IS NOT NULL${dateWhere} GROUP BY sentiment ORDER BY count DESC`, dateParams),

            // Daily volume (range or last 14 days, IST)
            dbAdapter.query(`SELECT
                TO_CHAR(DATE(created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata'), 'YYYY-MM-DD') AS day,
                COUNT(*)::int AS count
            FROM support_tickets
            WHERE 1=1${dateWhere}${dateClauses.length ? '' : " AND created_at >= NOW() - INTERVAL '14 days'"}
            GROUP BY DATE(created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')
            ORDER BY day ASC`, dateParams),

            // AI scenario breakdown
            dbAdapter.query(`SELECT ai_scenario, COUNT(*)::int AS count,
                ROUND(AVG(ai_confidence)::numeric, 2)::float AS avg_confidence
                FROM support_tickets WHERE ai_scenario IS NOT NULL${dateWhere} GROUP BY ai_scenario ORDER BY count DESC LIMIT 15`, dateParams),

            // Hourly distribution (0-23h IST)
            dbAdapter.query(`SELECT
                EXTRACT(HOUR FROM created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::int AS hour,
                COUNT(*)::int AS count
            FROM support_tickets WHERE 1=1${dateWhere}
            GROUP BY EXTRACT(HOUR FROM created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')
            ORDER BY hour ASC`, dateParams),

            // Channel x Sentiment cross-tab
            dbAdapter.query(`SELECT channel, sentiment, COUNT(*)::int AS count
            FROM support_tickets
            WHERE channel IS NOT NULL AND sentiment IS NOT NULL${dateWhere}
            GROUP BY channel, sentiment
            ORDER BY channel, count DESC`, dateParams),

            // Portal performance
            dbAdapter.query(`SELECT
                p.name AS portal_name,
                COUNT(t.id)::int AS assigned,
                COUNT(t.id) FILTER (WHERE t.status = 'resolved')::int AS resolved,
                COUNT(t.id) FILTER (WHERE t.status = 'open')::int AS open_count,
                COUNT(t.id) FILTER (WHERE t.is_read = false)::int AS unread
            FROM support_portals p
            LEFT JOIN support_tickets t ON t.portal_id = p.id${portalJoinDateFilter}
            GROUP BY p.id, p.name
            ORDER BY assigned DESC`, portalJoinDateParams),

            // AI confidence distribution
            dbAdapter.query(`SELECT
                CASE
                    WHEN ai_confidence >= 0.8 THEN 'high'
                    WHEN ai_confidence >= 0.5 THEN 'medium'
                    WHEN ai_confidence > 0 THEN 'low'
                    ELSE 'none'
                END AS tier,
                COUNT(*)::int AS count
            FROM support_tickets WHERE 1=1${dateWhere}
            GROUP BY tier
            ORDER BY tier ASC`, dateParams),

            // Resolution trend (in-range when a range is set, else last 7 days)
            dbAdapter.query(`SELECT
                TO_CHAR(DATE(updated_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata'), 'YYYY-MM-DD') AS day,
                COUNT(*) FILTER (WHERE status = 'resolved')::int AS resolved,
                COUNT(*)::int AS total
            FROM support_tickets
            WHERE 1=1${trendWhere}
            GROUP BY DATE(updated_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')
            ORDER BY day ASC`, trendParams),

            // Today's stats
            dbAdapter.query(`SELECT
                COUNT(*)::int AS today_total,
                COUNT(*) FILTER (WHERE status = 'open')::int AS today_open,
                COUNT(*) FILTER (WHERE status = 'resolved')::int AS today_resolved,
                COUNT(*) FILTER (WHERE sentiment = 'negative')::int AS today_negative
            FROM support_tickets
            WHERE created_at >= (NOW() AT TIME ZONE 'Asia/Kolkata')::date AT TIME ZONE 'Asia/Kolkata'`),

            // Average response time
            dbAdapter.query(`SELECT
                ROUND(AVG(EXTRACT(EPOCH FROM (updated_at - created_at)))::numeric, 0)::int AS avg_seconds
            FROM support_tickets
            WHERE status = 'resolved' AND updated_at > created_at${dateWhere}`, dateParams),

            // Peak day
            dbAdapter.query(`SELECT
                TO_CHAR(DATE(created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata'), 'YYYY-MM-DD') AS day,
                COUNT(*)::int AS count
            FROM support_tickets
            WHERE 1=1${dateWhere}${dateClauses.length ? '' : " AND created_at >= NOW() - INTERVAL '14 days'"}
            GROUP BY DATE(created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')
            ORDER BY count DESC LIMIT 1`, dateParams),

            // Channel resolution rate
            dbAdapter.query(`SELECT channel,
                COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE status = 'resolved')::int AS resolved,
                COUNT(*) FILTER (WHERE status = 'open')::int AS open_count
            FROM support_tickets
            WHERE channel IS NOT NULL${dateWhere}
            GROUP BY channel
            ORDER BY total DESC`, dateParams),

            // Escalation rate by channel
            dbAdapter.query(`SELECT channel,
                COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE portal_id IS NOT NULL)::int AS escalated,
                COUNT(*) FILTER (WHERE portal_id IS NULL)::int AS self_served
            FROM support_tickets
            WHERE channel IS NOT NULL${dateWhere}
            GROUP BY channel
            ORDER BY total DESC`, dateParams)
        ]);

        const stats = totalStats[0] || {};
        const resolutionRate = stats.total > 0 ? Math.round((stats.resolved / stats.total) * 100) : 0;
        const today = todayStats[0] || {};
        const peak = peakDayStats[0] || {};
        const avgResp = avgResponseTime[0] || {};

        // Format avg response time
        let avgResponseFormatted = null;
        if (avgResp.avg_seconds) {
            const hrs = Math.floor(avgResp.avg_seconds / 3600);
            const mins = Math.round((avgResp.avg_seconds % 3600) / 60);
            avgResponseFormatted = hrs > 0 ? `${hrs}h ${mins}m` : `${mins}m`;
        }

        // Find peak hour
        const hourlyArr = hourlyPattern || [];
        const peakHour = hourlyArr.reduce((max, h) => h.count > (max?.count || 0) ? h : max, null);

        const response = {
            success: true,
            overview: {
                total: stats.total || 0,
                open: stats.open || 0,
                resolved: stats.resolved || 0,
                unread: stats.unread || 0,
                resolutionRate,
                negativeCount: stats.negative || 0,
                positiveCount: stats.positive || 0,
                neutralCount: stats.neutral || 0,
                aiClassified: stats.ai_classified || 0,
                portalAssigned: stats.portal_assigned || 0,
                todayTotal: today.today_total || 0,
                todayOpen: today.today_open || 0,
                todayResolved: today.today_resolved || 0,
                todayNegative: today.today_negative || 0,
                avgResponseSeconds: avgResp.avg_seconds || null,
                avgResponseFormatted: avgResponseFormatted,
                peakHour: peakHour ? peakHour.hour : null,
                peakHourCount: peakHour ? peakHour.count : 0,
                peakDay: peak.day || null,
                peakDayCount: peak.count || 0
            },
            channels: channelStats,
            sentiments: sentimentStats,
            dailyVolume,
            topScenarios: scenarioStats,
            hourlyPattern: hourlyArr,
            channelSentiment: channelSentiment || [],
            portalPerformance: portalPerformance || [],
            confidenceDist: confidenceDist || [],
            resolutionTrend: resolutionTrend || [],
            channelResolution: channelResolution || [],
            escalationByChannel: escalationByChannel || []
        };

        setCache(cacheKey, response, 'stats', 5 * 60 * 1000);
        res.json(response);
    } catch (error) {
        console.error('AI support analytics error:', error);
        res.status(500).json({ success: false, error: 'Failed to fetch AI analytics' });
    }
});

// ============================================================
// SHIPPING MODULE (Shopper Hub) — carrier-agnostic shipping API
// ============================================================
const shippingService = require('../services/shippingService');

// Configured carriers + their capabilities (drives the UI carrier cards)
router.get('/shipping/carriers', verifyToken, async (req, res) => {
    try {
        res.json({ success: true, carriers: shippingService.getConfiguredCarriers() });
    } catch (error) {
        console.error('Shipping carriers error:', error);
        res.status(500).json({ success: false, error: 'Failed to fetch carriers' });
    }
});

// Order lookup for forward shipments — search by order ID / name / phone / AWB.
// Returns shippable candidates with their consignee details and shipment state,
// so the "New Shipment" flow can auto-grab everything from just an order ID.
router.get('/shipping/orders/lookup', verifyToken, async (req, res) => {
    try {
        const q = String(req.query.q || '').trim();
        if (q.length < 2) return res.json({ success: true, orders: [] });

        const like = `%${q}%`;
        const rows = await dbAdapter.query(`
            SELECT s.id AS shopper_id, s.order_id, s.name, s.phone, s.address, s.city, s.province, s.zip,
                   s.status AS shopper_status, s.payment_method, s.items_json,
                   COALESCE(s.order_total, o.total) AS order_total,
                   s.created_at,
                   act.id AS active_shipment_id, act.status AS active_shipment_status,
                   act.awb AS active_awb, act.carrier AS active_carrier,
                   last_sh.status AS last_shipment_status, last_sh.carrier AS last_shipment_carrier,
                   last_sh.error_message AS last_shipment_error
            FROM store_shoppers s
            INNER JOIN (
                SELECT order_id, MAX(updated_at) AS max_updated
                FROM store_shoppers
                GROUP BY order_id
            ) latest ON latest.order_id = s.order_id AND s.updated_at = latest.max_updated
            LEFT JOIN orders o ON o.order_id = s.order_id
            LEFT JOIN LATERAL (
                SELECT id, status, awb, carrier FROM shipments sp
                WHERE sp.order_id = s.order_id AND sp.status NOT IN ('cancelled', 'failed', 'untrackable')
                ORDER BY sp.id DESC LIMIT 1
            ) act ON TRUE
            LEFT JOIN LATERAL (
                SELECT status, carrier, error_message FROM shipments sp2
                WHERE sp2.order_id = s.order_id
                ORDER BY sp2.id DESC LIMIT 1
            ) last_sh ON TRUE
            WHERE (s.order_id ILIKE ? OR s.name ILIKE ? OR s.phone ILIKE ? OR o.awb ILIKE ?)
            ORDER BY s.updated_at DESC
            LIMIT 10
        `, [like, like, like, like]);

        res.json({ success: true, orders: rows });
    } catch (error) {
        console.error('Shipping order lookup error:', error);
        res.status(500).json({ success: false, error: 'Order lookup failed' });
    }
});

// Prefilled shipment draft for admin review/edit before shipping
router.get('/shipping/orders/:shopperId/draft', verifyToken, async (req, res) => {
    try {
        const result = await shippingService.buildShipmentContext(req.params.shopperId);
        if (result.error) return res.status(result.status || 500).json({ success: false, error: result.error });

        // Include any existing shipments so the UI can show history/blockers
        const shipments = await shippingService.listShipments({ orderId: result.ctx.orderId, limit: 20 });
        res.json({ success: true, draft: result.ctx, shipments });
    } catch (error) {
        console.error('Shipping draft error:', error);
        res.status(500).json({ success: false, error: 'Failed to build shipment draft' });
    }
});

// Serviceability + rate cards for a carrier
router.post('/shipping/serviceability', verifyToken, async (req, res) => {
    try {
        const { shopperId, carrier, packageOverrides, consigneeOverrides } = req.body;
        if (!shopperId || !carrier) return res.status(400).json({ success: false, error: 'shopperId and carrier are required' });

        const result = await shippingService.checkServiceability({ shopperId, carrier, packageOverrides, consigneeOverrides });
        if (result.error) return res.status(result.status || 500).json({ success: false, error: result.error });
        res.json({ success: true, ...result.data });
    } catch (error) {
        console.error('Shipping serviceability error:', error);
        res.status(500).json({ success: false, error: 'Serviceability check failed' });
    }
});

// Create shipment (idempotent — 409 if an active shipment exists).
// Re-ship: reshipOfShipmentId + reshipReason link the new shipment to the one
// it replaces (audit trail + replacement-worded WhatsApp notification).
router.post('/shipping/ship', verifyToken, requirePermission('ship_orders'), async (req, res) => {
    try {
        const { shopperId, carrier, courierId, packageOverrides, consigneeOverrides, notifyCustomer, reshipOfShipmentId, reshipReason, batchId } = req.body;
        if (!shopperId || !carrier) return res.status(400).json({ success: false, error: 'shopperId and carrier are required' });
        logOperatorActivity(req, 'ship_order', `Shipped shopper ${shopperId} via ${carrier}`);

        const result = await shippingService.ship({
            shopperId,
            carrier,
            courierId,
            packageOverrides,
            consigneeOverrides,
            notifyCustomer: Boolean(notifyCustomer),
            shippedBy: req.admin?.username || 'admin',
            reshipOfShipmentId: reshipOfShipmentId ? parseInt(reshipOfShipmentId) : null,
            reshipReason: reshipReason ? String(reshipReason).substring(0, 300) : null,
            batchId: batchId ? parseInt(batchId) : null
        });
        if (result.error) {
            return res.status(result.status || 500).json({ success: false, error: result.error, status: result.status || 500, shipment: result.shipment || null });
        }

        // Best-effort: mirror consignee edits to the Shopify order's shipping
        // address + notify GoKwik, so both match what actually shipped (non-blocking)
        if (consigneeOverrides && (consigneeOverrides.address || consigneeOverrides.city || consigneeOverrides.pincode || consigneeOverrides.name || consigneeOverrides.phone)) {
            try {
                const shopperRows = await dbAdapter.select('store_shoppers', { id: shopperId }, { limit: 1 });
                const orderId = shopperRows[0]?.order_id;
                if (orderId) {
                    const shopifyService = require('../services/shopifyService');
                    shopifyService.updateShippingAddress(orderId, {
                        name: consigneeOverrides.name,
                        phone: consigneeOverrides.phone,
                        address1: consigneeOverrides.address,
                        city: consigneeOverrides.city,
                        state: consigneeOverrides.state,
                        pincode: consigneeOverrides.pincode
                    }).then(sync => {
                        if (sync.success) console.log(`🔄 Shopify shipping address synced for order ${orderId}`);
                        else console.warn(`⚠️ Shopify address sync skipped for ${orderId}: ${sync.warnings.join('; ')}`);
                    }).catch(e => console.error('⚠️ Shopify address sync error:', e.message));

                    const gokwikService = require('../services/gokwikService');
                    gokwikService.notifyOrderUpdate(orderId, { shippingAddress: consigneeOverrides })
                        .catch(e => console.error('⚠️ GoKwik address sync error:', e.message));
                }
            } catch (syncSetupError) {
                console.error('⚠️ Shopify/GoKwik address sync setup error:', syncSetupError.message);
            }
        }

        res.json({ success: true, ...result.data });
    } catch (error) {
        console.error('Shipping ship error:', error);
        res.status(500).json({ success: false, error: 'Failed to create shipment' });
    }
});

// Shipment history (filterable)
router.get('/shipping/shipments', verifyToken, async (req, res) => {
    try {
        const { order_id, status, limit, offset } = req.query;
        const shipments = await shippingService.listShipments({ orderId: order_id, status, limit, offset });
        res.json({ success: true, shipments });
    } catch (error) {
        console.error('Shipments list error:', error);
        res.status(500).json({ success: false, error: 'Failed to fetch shipments' });
    }
});

// Schedule pickup for a shipment
router.post('/shipping/shipments/:id/pickup', verifyToken, async (req, res) => {
    try {
        const { pickupDate } = req.body;
        if (!pickupDate || !/^\d{4}-\d{2}-\d{2}$/.test(pickupDate)) {
            return res.status(400).json({ success: false, error: 'pickupDate (YYYY-MM-DD) is required' });
        }
        const result = await shippingService.schedulePickup(req.params.id, pickupDate);
        if (result.error) return res.status(result.status || 500).json({ success: false, error: result.error });
        res.json({ success: true, ...result.data });
    } catch (error) {
        console.error('Shipping pickup error:', error);
        res.status(500).json({ success: false, error: 'Failed to schedule pickup' });
    }
});

// Generate/fetch label (?type=manifest|invoice for Shiprocket extras)
router.get('/shipping/shipments/:id/label', verifyToken, async (req, res) => {
    try {
        const { type } = req.query;
        const result = (type === 'manifest' || type === 'invoice')
            ? await shippingService.generateDocument(req.params.id, type)
            : await shippingService.generateLabel(req.params.id);
        if (result.error) return res.status(result.status || 500).json({ success: false, error: result.error });
        res.json({ success: true, ...result.data });
    } catch (error) {
        console.error('Shipping label error:', error);
        res.status(500).json({ success: false, error: 'Failed to generate label' });
    }
});

// Cancel shipment at the carrier + mark cancelled locally.
// force=true closes the shipment locally even when the carrier refuses (already
// delivered/RTO/lost) so the order can be re-shipped — the reason is returned as
// a warning and stored on the shipment row.
router.post('/shipping/shipments/:id/cancel', verifyToken, requirePermission('ship_orders'), async (req, res) => {
    try {
        logOperatorActivity(req, 'shipment_cancel', `Cancelled shipment ${req.params.id}${req.body?.force ? ' (forced)' : ''}`);
        const result = await shippingService.cancelShipment(req.params.id, { force: Boolean(req.body?.force) });
        if (result.error) {
            return res.status(result.status || 500).json({
                success: false,
                error: result.error,
                carrierRejected: Boolean(result.carrierRejected)
            });
        }
        res.json({ success: true, ...result.data });
    } catch (error) {
        console.error('Shipping cancel error:', error);
        res.status(500).json({ success: false, error: 'Failed to cancel shipment' });
    }
});

// Normalized live tracking timeline
router.get('/shipping/shipments/:id/track', verifyToken, async (req, res) => {
    try {
        const result = await shippingService.trackShipment(req.params.id);
        if (result.error) return res.status(result.status || 500).json({ success: false, error: result.error });
        res.json({ success: true, tracking: result.data });
    } catch (error) {
        console.error('Shipping track error:', error);
        res.status(500).json({ success: false, error: 'Failed to fetch tracking' });
    }
});

// On-demand carrier status sync — polls carriers for active shipments and
// advances statuses (pickup_scheduled → in_transit → delivered / rto).
// Fired in the background when the Shipped Orders view opens/refreshes;
// the 30-min cron (shipmentSyncCron) covers everything in between.
// Single-flight: the UI fires this on every refresh, and overlapping runs used
// to pile up carrier calls plus their DB writes on the same small pool.
let syncStatusesInFlight = null;
router.post('/shipping/sync-statuses', verifyToken, async (req, res) => {
    try {
        const shipmentSyncService = require('../services/shipmentSyncService');
        const limit = Math.min(parseInt(req.body?.limit) || 60, 200);
        if (!syncStatusesInFlight) {
            syncStatusesInFlight = shipmentSyncService.syncActiveShipments({ limit })
                .finally(() => { syncStatusesInFlight = null; });
        }
        const result = await syncStatusesInFlight;
        res.json({ success: true, ...result });
    } catch (error) {
        console.error('Shipping status sync error:', error);
        res.status(500).json({ success: false, error: 'Failed to sync shipment statuses' });
    }
});

// Full shipped-orders history — shipments joined with orders + shoppers + customers,
// with search/carrier/status/payment/date filters and aggregate stats.
// Powers the "Shipped Orders" view in the Shopper Hub (Shiprocket-style panel).
router.get('/shipping/history', verifyToken, async (req, res) => {
    try {
        const { search, carrier, status, payment_mode, date_from, date_to, limit = 25, offset = 0 } = req.query;
        const safeLimit = Math.min(parseInt(limit) || 25, 1000);
        const safeOffset = Math.max(0, parseInt(offset) || 0);

        // Filters other than the status pill. The pill counters are built from
        // this set only: each pill (and each RTO sub-pill — RTO Initiated /
        // RTO Delivered / Untrackable) has to report its own total, so applying
        // the selected status to the stats query used to zero every sibling
        // counter and made the sub-filter row look broken.
        let baseWhere = ' WHERE 1=1';
        const baseParams = [];

        if (search) {
            const like = `%${search}%`;
            baseWhere += ` AND (s.order_id ILIKE ? OR s.awb ILIKE ? OR s.courier_name ILIKE ? OR ss.name ILIKE ? OR ss.phone ILIKE ? OR c.name ILIKE ? OR o.customer_phone ILIKE ?)`;
            baseParams.push(like, like, like, like, like, like, like);
        }
        if (carrier) { baseWhere += ' AND s.carrier = ?'; baseParams.push(carrier); }
        if (payment_mode) { baseWhere += ' AND s.payment_mode = ?'; baseParams.push(payment_mode); }
        // Date filters compare against IST calendar days (ops team works in IST)
        if (date_from && /^\d{4}-\d{2}-\d{2}$/.test(date_from)) {
            baseWhere += ` AND (s.created_at + INTERVAL '5 hours 30 minutes')::date >= ?::date`;
            baseParams.push(date_from);
        }
        if (date_to && /^\d{4}-\d{2}-\d{2}$/.test(date_to)) {
            baseWhere += ` AND (s.created_at + INTERVAL '5 hours 30 minutes')::date <= ?::date`;
            baseParams.push(date_to);
        }

        let where = baseWhere;
        const params = [...baseParams];
        if (status) {
            // Grouped filters live in shipmentExportService so the list and the
            // CSV export always agree on what 'RTO' or 'In Transit' means.
            where += ` AND (${shipmentExportService.shipmentStatusClause(status, params)})`;
        }

        const baseFrom = `
            FROM shipments s
            LEFT JOIN orders o ON o.order_id = s.order_id
            LEFT JOIN store_shoppers ss ON ss.id = s.shopper_id
            LEFT JOIN customers c ON c.phone = o.customer_phone
        `;
        // Memory/CPU optimization: skip 3 joins for counts & stats unless search requires them
        const countFrom = search ? baseFrom : ' FROM shipments s ';

        // Status counters and the carrier list only change when the underlying
        // shipments do, and they are display-only — 60s of staleness beats
        // re-scanning 34k shipment rows on every view refresh (~0.8-1s each).
        const statsCacheKey = `ship_stats:${baseWhere}:${JSON.stringify(baseParams)}`;
        const [rows, countRows, statsRows, carrierRows] = await Promise.all([
            dbAdapter.query(`
                SELECT s.id, s.order_id, s.shopper_id, s.carrier, s.carrier_shipment_id, s.carrier_order_id,
                       s.awb, s.courier_name, s.status, s.payment_mode, s.cod_amount,
                       s.weight_grams, s.length_cm, s.breadth_cm, s.height_cm, s.freight_charge,
                       s.label_url, s.manifest_url, s.invoice_url, s.pickup_date, s.pickup_token,
                       s.tracking_url, s.error_message, s.shipped_by, s.reship_of_shipment_id, s.reship_reason,
                       s.created_at, s.delivered_at,
                       COALESCE(ss.name, c.name) AS customer_name,
                       COALESCE(ss.phone, o.customer_phone) AS customer_phone,
                       COALESCE(ss.address, '') AS customer_address,
                       COALESCE(ss.city, '') AS customer_city,
                       COALESCE(ss.province, '') AS customer_state,
                       COALESCE(ss.zip, '') AS customer_pincode,
                       ss.items_json,
                       COALESCE(ss.order_total, o.total) AS order_total,
                       o.product_name, o.status AS order_status, o.expected_delivery
                ${baseFrom}${where}
                ORDER BY s.created_at DESC
                LIMIT ? OFFSET ?
            `, [...params, safeLimit, safeOffset]),
            dbAdapter.query(`SELECT COUNT(*)::int AS total ${countFrom}${where}`, params),
            caches.queries.getOrLoad(statsCacheKey, () => dbAdapter.query(`
                SELECT COUNT(*)::int AS total,
                       COUNT(*) FILTER (WHERE s.status IN ('created', 'awb_assigned'))::int AS ready_to_ship,
                       COUNT(*) FILTER (WHERE s.status = 'pickup_scheduled')::int AS pickup_scheduled,
                       COUNT(*) FILTER (WHERE s.status IN ('shipped', 'in_transit', 'out_for_delivery'))::int AS in_transit,
                       COUNT(*) FILTER (WHERE s.status = 'delivered')::int AS delivered,
                       COUNT(*) FILTER (WHERE s.status = 'rto' OR s.status LIKE 'rto_%')::int AS rto,
                       COUNT(*) FILTER (WHERE s.status = 'rto_initiated')::int AS rto_initiated,
                       COUNT(*) FILTER (WHERE s.status = 'rto_delivered')::int AS rto_delivered,
                       COUNT(*) FILTER (WHERE s.status = 'rto' AND s.status NOT LIKE 'rto_%')::int AS rto_generic,
                       COUNT(*) FILTER (WHERE s.status = 'untrackable')::int AS untrackable,
                       COUNT(*) FILTER (WHERE s.status IN ('cancelled', 'failed'))::int AS cancelled,
                       COUNT(*) FILTER (WHERE s.payment_mode = 'COD')::int AS cod_count,
                       COALESCE(SUM(s.cod_amount) FILTER (WHERE s.payment_mode = 'COD' AND s.status NOT IN ('cancelled', 'failed', 'rto', 'untrackable')), 0)::float AS cod_value,
                       COALESCE(SUM(s.freight_charge) FILTER (WHERE s.status NOT IN ('cancelled', 'failed')), 0)::float AS freight_total
                ${countFrom}${baseWhere}
            `, baseParams), 60 * 1000),
            caches.queries.getOrLoad('ship_carriers', () =>
                dbAdapter.query(`SELECT DISTINCT carrier FROM shipments ORDER BY carrier`), 5 * 60 * 1000)
        ]);

        res.json({
            success: true,
            shipments: rows,
            total: countRows[0]?.total || 0,
            stats: statsRows[0] || {},
            carriers: carrierRows.map(r => r.carrier),
            limit: safeLimit,
            offset: safeOffset
        });
    } catch (error) {
        console.error('Shipping history error:', error);
        res.status(500).json({ success: false, error: 'Failed to fetch shipping history' });
    }
});

// ── Streamed shipment CSV export ────────────────────────────────────────────
// Downloads the full filtered shipment set (tens of thousands of rows) with flat
// memory use: keyset-paginated batches are streamed straight to the client, so
// neither the server nor the browser ever holds the whole file.
// `statuses` takes a comma-separated multi-select, so an export can be narrowed
// to Ready + RTO + Cancelled independently of what the list is showing.
router.get('/shipping/history/export', verifyToken, requirePermission('export'), async (req, res) => {
    const filters = {
        search: req.query.search,
        carrier: req.query.carrier,
        status: req.query.status,
        statuses: req.query.statuses,
        payment_mode: req.query.payment_mode,
        date_from: req.query.date_from,
        date_to: req.query.date_to
    };
    logOperatorActivity(req, 'export', `Shipments export (${shipmentExportService.buildFileName(filters)})`);
    try {
        const rows = await shipmentExportService.streamShipmentsCsv(res, filters);
        console.log(`📤 Shipment export streamed ${rows} rows`);
    } catch (error) {
        console.error('Shipping export error:', error);
        if (!res.headersSent) {
            res.status(500).json({ success: false, error: 'Failed to export shipments' });
        } else if (!res.writableEnded) {
            res.end();
        }
    }
});

// Live match count for the export dialog — same filters, count only
router.get('/shipping/history/export/count', verifyToken, requirePermission('export'), async (req, res) => {
    try {
        const total = await shipmentExportService.countShipments({
            search: req.query.search,
            carrier: req.query.carrier,
            status: req.query.status,
            statuses: req.query.statuses,
            payment_mode: req.query.payment_mode,
            date_from: req.query.date_from,
            date_to: req.query.date_to
        });
        res.json({ success: true, total });
    } catch (error) {
        console.error('Shipping export count error:', error);
        res.status(500).json({ success: false, error: 'Failed to count shipments' });
    }
});

// ─── SHIPMENT BATCHES ────────────────────────────────────────────────
// Batch CRUD, manifest/label downloads, merge & split operations

// Create a new batch (called at bulk-ship start)
router.post('/shipping/batches', verifyToken, requirePermission('ship_orders'), async (req, res) => {
    try {
        const { carrier, totalOrders, packageDefaults } = req.body;
        if (!carrier) return res.status(400).json({ success: false, error: 'carrier is required' });

        const batch = await shippingService.createBatch({
            shippedBy: req.admin?.username || 'admin',
            carrier,
            totalOrders: parseInt(totalOrders) || 0,
            packageDefaults
        });

        logOperatorActivity(req, 'create_batch', `Created batch ${batch.batch_number} with ${totalOrders || 0} orders`);
        res.json({ success: true, batch });
    } catch (error) {
        console.error('Create batch error:', error);
        res.status(500).json({ success: false, error: 'Failed to create batch' });
    }
});

// Update batch counts/status (called during/after bulk-ship)
router.patch('/shipping/batches/:id', verifyToken, requirePermission('ship_orders'), async (req, res) => {
    try {
        const { successfulCount, failedCount, status, customName } = req.body;
        await shippingService.updateBatch(req.params.id, { successfulCount, failedCount, status, customName });
        res.json({ success: true });
    } catch (error) {
        console.error('Update batch error:', error);
        res.status(500).json({ success: false, error: 'Failed to update batch' });
    }
});

// List all batches (paginated, with stats)
router.get('/shipping/batches', verifyToken, async (req, res) => {
    try {
        const { limit = 25, offset = 0 } = req.query;
        const result = await shippingService.listBatches({ limit, offset });
        res.json({ success: true, ...result });
    } catch (error) {
        console.error('List batches error:', error);
        res.status(500).json({ success: false, error: 'Failed to fetch batches' });
    }
});

// Get batch detail with all its shipments
router.get('/shipping/batches/:id', verifyToken, async (req, res) => {
    try {
        const batch = await shippingService.getBatch(req.params.id);
        if (!batch) return res.status(404).json({ success: false, error: 'Batch not found' });
        res.json({ success: true, batch });
    } catch (error) {
        console.error('Get batch error:', error);
        res.status(500).json({ success: false, error: 'Failed to fetch batch' });
    }
});

// Download batch manifest as CSV
router.get('/shipping/batches/:id/manifest', verifyToken, async (req, res) => {
    try {
        const result = await shippingService.generateBatchManifest(req.params.id);
        if (result.error) return res.status(result.status || 500).json({ success: false, error: result.error });

        const { batchNumber, pdfBuffer, shipmentCount } = result.data;
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${batchNumber}_manifest_${shipmentCount}_orders.pdf"`);
        res.send(pdfBuffer);
    } catch (error) {
        console.error('Batch manifest error:', error);
        res.status(500).json({ success: false, error: 'Failed to generate manifest' });
    }
});

// Get all label URLs for a batch (enriched with SKU / product data)
router.get('/shipping/batches/:id/labels', verifyToken, async (req, res) => {
    try {
        const result = await shippingService.getBatchLabels(req.params.id);
        res.json(result);
    } catch (error) {
        console.error('Batch labels error:', error);
        res.status(500).json({ success: false, error: 'Failed to fetch labels' });
    }
});

// Download validated carrier labels: merged PDFs per folder, individual PDFs, or one batch PDF.
// format: flat | by_sku | by_product | by_carrier; output: merged | individual | pdf.
// sortBy: sku | awb | order_id | product; direction: asc | desc; onFailure: abort | skip.
router.get('/shipping/batches/:id/labels/download', verifyToken, async (req, res) => {
    try {
        const { sortBy, format, output, direction, onFailure } = req.query;
        const result = await shippingService.buildBatchLabelsZip(req.params.id, { sortBy, format, output, direction, onFailure });

        if (result.error) {
            return res.status(result.status || 500).json({
                success: false, error: result.error, failures: result.failures || []
            });
        }

        res.setHeader('Content-Type', result.contentType);
        res.setHeader('Content-Disposition', `attachment; filename="${result.fileName}"`);
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Label-Count', String(result.labelCount));
        res.setHeader('X-Label-Missing-Count', String(result.missingCount));
        res.setHeader('X-Label-Page-Count', String(result.pageCount));
        res.send(result.pdfBuffer || result.zipBuffer);
    } catch (error) {
        console.error('Batch label download error:', error);
        res.status(500).json({ success: false, error: 'Failed to build label download' });
    }
});

// Merge multiple batches into one
router.post('/shipping/batches/merge', verifyToken, requirePermission('ship_orders'), async (req, res) => {
    try {
        const { batchIds } = req.body;
        if (!Array.isArray(batchIds) || batchIds.length < 2) {
            return res.status(400).json({ success: false, error: 'At least 2 batch IDs required' });
        }

        const { dbAdapter } = require('../database/db');

        // Fetch all batches to merge
        const batches = await dbAdapter.query(
            `SELECT * FROM shipment_batches WHERE id = ANY(?) ORDER BY id ASC`,
            [batchIds.map(Number)]
        );

        if (batches.length !== batchIds.length) {
            return res.status(404).json({ success: false, error: 'One or more batches not found' });
        }

        // Create merged batch
        const totalOrders = batches.reduce((sum, b) => sum + (b.total_orders || 0), 0);
        const successfulCount = batches.reduce((sum, b) => sum + (b.successful_count || 0), 0);
        const failedCount = batches.reduce((sum, b) => sum + (b.failed_count || 0), 0);
        const carrier = batches[0].carrier; // Use first batch's carrier
        const mergedNumber = `BATCH-MRG-${Date.now().toString(36).toUpperCase()}`;

        const newBatch = await dbAdapter.query(`
            INSERT INTO shipment_batches (batch_number, shipped_by, carrier, total_orders, successful_count, failed_count, status, package_defaults, notes, completed_at)
            VALUES (?, ?, ?, ?, ?, ?, 'completed', ?, ?, CURRENT_TIMESTAMP)
            RETURNING id, batch_number
        `, [
            mergedNumber,
            req.admin?.username || 'admin',
            carrier,
            totalOrders,
            successfulCount,
            failedCount,
            JSON.stringify(batches[0].package_defaults || {}),
            `Merged from: ${batches.map(b => b.batch_number).join(', ')}`
        ]);

        // Move all shipments to the new batch
        await dbAdapter.query(
            `UPDATE shipments SET batch_id = ? WHERE batch_id = ANY(?)`,
            [newBatch[0].id, batchIds.map(Number)]
        );

        // Mark old batches as merged (soft delete)
        await dbAdapter.query(
            `UPDATE shipment_batches SET status = 'merged', completed_at = CURRENT_TIMESTAMP, notes = COALESCE(notes, '') || ' | Merged into ${mergedNumber}' WHERE id = ANY(?)`,
            [batchIds.map(Number)]
        );

        logOperatorActivity(req, 'merge_batches', `Merged ${batchIds.length} batches into ${mergedNumber}`);
        res.json({ success: true, mergedBatch: newBatch[0] });
    } catch (error) {
        console.error('Merge batches error:', error);
        res.status(500).json({ success: false, error: 'Failed to merge batches' });
    }
});

// Split a batch into smaller sub-batches
router.post('/shipping/batches/:id/split', verifyToken, requirePermission('ship_orders'), async (req, res) => {
    try {
        const { splitSize } = req.body;
        const batchSize = parseInt(splitSize) || 10;
        if (batchSize < 1) return res.status(400).json({ success: false, error: 'splitSize must be at least 1' });

        const { dbAdapter } = require('../database/db');

        // Fetch the batch
        const batches = await dbAdapter.query('SELECT * FROM shipment_batches WHERE id = ? LIMIT 1', [req.params.id]);
        if (!batches[0]) return res.status(404).json({ success: false, error: 'Batch not found' });
        const originalBatch = batches[0];

        // Fetch all shipments in the batch
        const shipments = await dbAdapter.query(
            'SELECT id FROM shipments WHERE batch_id = ? ORDER BY id ASC',
            [req.params.id]
        );

        if (shipments.length === 0) {
            return res.status(400).json({ success: false, error: 'Batch has no shipments to split' });
        }

        // Create sub-batches
        const subBatches = [];
        for (let i = 0; i < shipments.length; i += batchSize) {
            const chunk = shipments.slice(i, i + batchSize);
            const subNumber = `BATCH-SPL-${Date.now().toString(36).toUpperCase()}-${subBatches.length + 1}`;

            const newBatch = await dbAdapter.query(`
                INSERT INTO shipment_batches (batch_number, shipped_by, carrier, total_orders, status, package_defaults, notes)
                VALUES (?, ?, ?, ?, 'processing', ?, ?)
                RETURNING id, batch_number
            `, [
                subNumber,
                originalBatch.shipped_by,
                originalBatch.carrier,
                chunk.length,
                JSON.stringify(originalBatch.package_defaults || {}),
                `Split from: ${originalBatch.batch_number}`
            ]);

            // Move shipments to the new sub-batch
            await dbAdapter.query(
                'UPDATE shipments SET batch_id = ? WHERE id = ANY(?)',
                [newBatch[0].id, chunk.map(s => s.id)]
            );

            subBatches.push({ ...newBatch[0], orderCount: chunk.length });
        }

        // Mark original batch as split
        await dbAdapter.query(
            `UPDATE shipment_batches SET status = 'split', completed_at = CURRENT_TIMESTAMP, notes = COALESCE(notes, '') || ' | Split into ${subBatches.length} sub-batches' WHERE id = ?`,
            [req.params.id]
        );

        logOperatorActivity(req, 'split_batch', `Split batch ${originalBatch.batch_number} into ${subBatches.length} sub-batches`);
        res.json({ success: true, subBatches });
    } catch (error) {
        console.error('Split batch error:', error);
        res.status(500).json({ success: false, error: 'Failed to split batch' });
    }
});

// ============ AI COPILOT ROUTES ============

// Chat with the admin AI copilot (tool-calling agent, mutating actions gated by confirm)
router.post('/ai/chat', verifyToken, async (req, res) => {
    try {
        const { message } = req.body;
        if (!message || !String(message).trim()) {
            return res.status(400).json({ success: false, error: 'Message is required' });
        }
        const { runAgent } = require('../services/ai/agent');
        const result = await runAgent({
            actor: req.admin?.username || 'admin',
            userMessage: String(message).trim().substring(0, 4000)
        });
        res.json({ success: true, reply: result.reply, pendingAction: result.pendingAction, usage: result.usage });
    } catch (error) {
        console.error('AI chat error:', error.message);
        const friendly = ['AI_RATE_LIMIT', 'AI_UNAVAILABLE'].includes(error.code)
            ? error.message
            : 'AI request failed. Please try again.';
        res.status(500).json({ success: false, error: friendly });
    }
});

// Confirm and execute a pending AI action
router.post('/ai/confirm/:id', verifyToken, async (req, res) => {
    try {
        const { executeConfirmedAction } = require('../services/ai/agent');
        const result = await executeConfirmedAction(req.params.id, req.admin?.username || 'admin');
        if (!result.ok) return res.status(400).json({ success: false, error: result.error, summary: result.summary });
        res.json({ success: true, result: result.result, summary: result.summary });
    } catch (error) {
        console.error('AI confirm error:', error.message);
        res.status(500).json({ success: false, error: 'Failed to execute action' });
    }
});

// Cancel a pending AI action
router.post('/ai/cancel/:id', verifyToken, async (req, res) => {
    try {
        const aiStore = require('../services/ai/aiStore');
        const result = await aiStore.cancelPendingAction(req.params.id, req.admin?.username || 'admin');
        if (!result.ok) return res.status(400).json({ success: false, error: result.error });
        res.json({ success: true });
    } catch (error) {
        console.error('AI cancel error:', error.message);
        res.status(500).json({ success: false, error: 'Failed to cancel action' });
    }
});

// AI reply suggestions for a customer chat (drafts only — never auto-sent)
router.post('/ai/suggest-reply', verifyToken, async (req, res) => {
    try {
        const { phone, ticketId, prefetch } = req.body;
        if (!phone) return res.status(400).json({ success: false, error: 'Customer phone is required' });
        const { suggestReply } = require('../services/ai/suggestReply');
        const result = await suggestReply({
            actor: req.admin?.username || 'admin',
            phone,
            ticketId: ticketId || null,
            prefetch: Boolean(prefetch)
        });
        res.json({ success: true, suggestions: result.suggestions });
    } catch (error) {
        console.error('AI suggest-reply error:', error.message);
        const known = ['AI_NOT_CONFIGURED', 'AI_DISABLED', 'AI_LIMIT', 'NO_HISTORY', 'AI_RATE_LIMIT', 'AI_UNAVAILABLE'];
        const status = known.includes(error.code) ? 400 : 500;
        res.status(status).json({ success: false, error: known.includes(error.code) ? error.message : 'Failed to generate suggestions' });
    }
});

// AI usage stats for the dashboard widget
router.get('/ai/usage', verifyToken, async (req, res) => {
    try {
        const aiStore = require('../services/ai/aiStore');
        const { getConfig, isConfigured } = require('../services/ai/aiClient');
        const days = Math.min(parseInt(req.query.days) || 30, 90);
        const stats = await aiStore.getUsageStats(days);
        const cfg = getConfig();
        res.json({
            success: true,
            configured: isConfigured(),
            provider: cfg.provider,
            model: cfg.model,
            ...stats
        });
    } catch (error) {
        console.error('AI usage error:', error.message);
        res.status(500).json({ success: false, error: 'Failed to fetch AI usage' });
    }
});

// Clear the copilot chat history for the current admin
router.post('/ai/clear-history', verifyToken, async (req, res) => {
    try {
        const aiStore = require('../services/ai/aiStore');
        await aiStore.clearChatHistory(req.admin?.username || 'admin');
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Failed to clear history' });
    }
});

// Load copilot chat history (for panel restore on reload)
router.get('/ai/history', verifyToken, async (req, res) => {
    try {
        const aiStore = require('../services/ai/aiStore');
        const history = await aiStore.getChatHistory(req.admin?.username || 'admin');
        res.json({ success: true, history });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Failed to load history' });
    }
});

// ---------- Learned replies curation (AI learning) ----------

// List learned examples (optional ?search= and ?limit=)
router.get('/ai/learned', verifyToken, async (req, res) => {
    try {
        const aiLearning = require('../services/ai/learning');
        const rows = await aiLearning.listLearnedReplies({ search: req.query.search || '', limit: req.query.limit });
        res.json({ success: true, learned: rows });
    } catch (error) {
        console.error('AI learned list error:', error.message);
        res.status(500).json({ success: false, error: 'Failed to load learned replies' });
    }
});

// Create a hand-written golden example (pinned by default)
router.post('/ai/learned', verifyToken, async (req, res) => {
    try {
        const { question, reply, pinned } = req.body;
        if (!question || !reply) return res.status(400).json({ success: false, error: 'Question and reply are required' });
        const aiLearning = require('../services/ai/learning');
        const row = await aiLearning.createLearnedReply({ question, reply, pinned: pinned !== false });
        res.json({ success: true, learned: row });
    } catch (error) {
        console.error('AI learned create error:', error.message);
        res.status(500).json({ success: false, error: error.message || 'Failed to create learned reply' });
    }
});

// Edit or pin/unpin a learned example
router.put('/ai/learned/:id', verifyToken, async (req, res) => {
    try {
        const { question, reply, pinned } = req.body;
        const aiLearning = require('../services/ai/learning');
        await aiLearning.updateLearnedReply(parseInt(req.params.id), { question, reply, pinned });
        res.json({ success: true });
    } catch (error) {
        console.error('AI learned update error:', error.message);
        res.status(500).json({ success: false, error: 'Failed to update learned reply' });
    }
});

// Delete a learned example
router.delete('/ai/learned/:id', verifyToken, async (req, res) => {
    try {
        const aiLearning = require('../services/ai/learning');
        await aiLearning.deleteLearnedReply(parseInt(req.params.id));
        res.json({ success: true });
    } catch (error) {
        console.error('AI learned delete error:', error.message);
        res.status(500).json({ success: false, error: 'Failed to delete learned reply' });
    }
});

// ---------- AI Copilot Pro routes ----------

// Bulk import learned replies (CSV or JSON)
router.post('/ai/learned/import', verifyToken, async (req, res) => {
    try {
        const { items } = req.body; // [{ question, reply, pinned? }]
        if (!Array.isArray(items) || !items.length) {
            return res.status(400).json({ success: false, error: 'items array is required' });
        }
        const aiLearning = require('../services/ai/learning');
        let imported = 0;
        const errors = [];
        for (const item of items.slice(0, 200)) {
            try {
                await aiLearning.createLearnedReply({
                    question: item.question || '',
                    reply: item.reply || '',
                    pinned: item.pinned !== false
                });
                imported++;
            } catch (e) {
                errors.push(`${item.question?.substring(0, 40) || '(empty)'}: ${e.message}`);
            }
        }
        res.json({ success: true, imported, errors: errors.slice(0, 10) });
    } catch (error) {
        console.error('AI learned import error:', error.message);
        res.status(500).json({ success: false, error: 'Import failed' });
    }
});

// Test retrieval: see which learned examples match a sample question
router.get('/ai/learned/test', verifyToken, async (req, res) => {
    try {
        const { findSimilarExamples } = require('../services/ai/learning');
        const question = req.query.question || '';
        if (!question.trim()) return res.status(400).json({ success: false, error: 'question param required' });
        const examples = await findSimilarExamples(question, 5);
        res.json({ success: true, examples });
    } catch (error) {
        console.error('AI learned test error:', error.message);
        res.status(500).json({ success: false, error: 'Test failed' });
    }
});

// Current AI settings — lets the settings panel show stored values instead of
// stale hardcoded defaults (the save endpoint already accepts these keys)
router.get('/ai/settings', verifyToken, async (req, res) => {
    try {
        const Settings = require('../../models/Settings');
        const keys = ['ai_admin_copilot_enabled', 'ai_learning_enabled', 'ai_daily_admin_limit', 'ai_suggest_reply_daily_limit'];
        const settings = {};
        for (const key of keys) {
            settings[key] = await Settings.get(key, null);
        }
        res.json({ success: true, settings });
    } catch (error) {
        console.error('AI settings fetch error:', error.message);
        res.status(500).json({ success: false, error: 'Failed to fetch AI settings' });
    }
});

// AI behavior settings (save)
router.put('/ai/settings', verifyToken, async (req, res) => {
    try {
        const Settings = require('../../models/Settings');
        const allowed = ['ai_admin_copilot_enabled', 'ai_learning_enabled', 'ai_daily_admin_limit', 'ai_suggest_reply_daily_limit'];
        for (const key of allowed) {
            if (req.body[key] !== undefined) {
                await Settings.set(key, String(req.body[key]));
            }
        }
        res.json({ success: true });
    } catch (error) {
        console.error('AI settings save error:', error.message);
        res.status(500).json({ success: false, error: 'Failed to save settings' });
    }
});

// AI insights (analytics page data)
router.get('/ai/insights', verifyToken, async (req, res) => {
    try {
        const { getInsights } = require('../services/ai/insights');
        const insights = await getInsights();
        res.json({ success: true, ...insights });
    } catch (error) {
        console.error('AI insights error:', error.message);
        res.status(500).json({ success: false, error: 'Failed to load insights' });
    }
});

// ---------- AI Workflows CRUD ----------

router.get('/ai/workflows', verifyToken, async (req, res) => {
    try {
        const workflows = require('../services/ai/workflows');
        const rows = await workflows.listWorkflows();
        res.json({ success: true, workflows: rows });
    } catch (error) {
        console.error('AI workflows list error:', error.message);
        res.status(500).json({ success: false, error: 'Failed to list workflows' });
    }
});

router.post('/ai/workflows', verifyToken, async (req, res) => {
    try {
        const workflows = require('../services/ai/workflows');
        const row = await workflows.createWorkflow(req.body);
        res.json({ success: true, workflow: row });
    } catch (error) {
        console.error('AI workflow create error:', error.message);
        res.status(400).json({ success: false, error: error.message });
    }
});

router.put('/ai/workflows/:id', verifyToken, async (req, res) => {
    try {
        const workflows = require('../services/ai/workflows');
        await workflows.updateWorkflow(parseInt(req.params.id), req.body);
        res.json({ success: true });
    } catch (error) {
        console.error('AI workflow update error:', error.message);
        res.status(500).json({ success: false, error: 'Failed to update workflow' });
    }
});

router.delete('/ai/workflows/:id', verifyToken, async (req, res) => {
    try {
        const workflows = require('../services/ai/workflows');
        await workflows.deleteWorkflow(parseInt(req.params.id));
        res.json({ success: true });
    } catch (error) {
        console.error('AI workflow delete error:', error.message);
        res.status(500).json({ success: false, error: 'Failed to delete workflow' });
    }
});

// ---------- Conversation Review Center ----------

// List conversations (support tickets with filters)
router.get('/ai/conversations', verifyToken, async (req, res) => {
    try {
        const { status, sentiment, priority, scenario, search, limit, offset } = req.query;
        const n = Math.min(parseInt(limit) || 30, 100);
        const off = parseInt(offset) || 0;
        const params = [];
        let sql = `SELECT t.id, t.ticket_number, t.customer_phone, t.customer_name, t.message, t.status,
                          t.portal_id, t.sentiment, t.ai_confidence, t.ai_scenario, t.source,
                          t.created_at, t.updated_at,
                          c.name as customer_display_name, c.email as customer_email
                   FROM support_tickets t
                   LEFT JOIN customers c ON c.phone = t.customer_phone
                   WHERE 1=1`;

        if (status) { sql += ' AND t.status = ?'; params.push(status); }
        if (sentiment) { sql += ' AND t.sentiment = ?'; params.push(sentiment); }
        if (scenario) { sql += ' AND t.ai_scenario = ?'; params.push(scenario); }
        if (search && search.trim()) {
            const like = `%${search.trim()}%`;
            sql += ' AND (t.customer_name ILIKE ? OR t.customer_phone LIKE ? OR t.ticket_number ILIKE ?)';
            params.push(like, `%${search.trim().replace(/\D/g, '').slice(-10) || search.trim()}%`, like);
        }

        // Count total before pagination
        const countSql = `SELECT COUNT(*)::int AS total FROM support_tickets t WHERE 1=1` +
            sql.slice(sql.indexOf('WHERE 1=1') + 'WHERE 1=1'.length);
        const countParams = params.slice();
        const countRows = await dbAdapter.query(countSql, countParams);
        const total = countRows[0]?.total || 0;

        sql += ' ORDER BY t.created_at DESC LIMIT ? OFFSET ?';
        params.push(n, off);

        const rows = await dbAdapter.query(sql, params);

        res.json({
            success: true,
            conversations: rows,
            total,
            limit: n,
            offset: off
        });
    } catch (error) {
        console.error('Conversations list error:', error.message, error.stack);
        res.status(500).json({ success: false, error: `Failed to load conversations: ${error.message}` });
    }
});

// Get full conversation thread for a ticket
router.get('/ai/conversations/:ticketId', verifyToken, async (req, res) => {
    try {
        const ticketId = parseInt(req.params.ticketId);
        if (isNaN(ticketId)) return res.status(400).json({ success: false, error: 'Invalid ticket ID' });

        // Get the ticket
        const tickets = await dbAdapter.query(
            `SELECT t.*, c.name as customer_display_name, c.email as customer_email, c.phone as customer_phone_full
             FROM support_tickets t
             LEFT JOIN customers c ON c.phone = t.customer_phone
             WHERE t.id = ?`,
            [ticketId]
        );
        if (!tickets.length) return res.status(404).json({ success: false, error: 'Ticket not found' });
        const ticket = tickets[0];

        // Get the conversation thread (messages for this customer)
        const phone = ticket.customer_phone;
        const messages = await dbAdapter.query(
            `SELECT id, message_type, message_content, status, created_at
             FROM messages
             WHERE customer_phone LIKE ?
             ORDER BY created_at DESC LIMIT 50`,
            [`%${String(phone).replace(/\D/g, '').slice(-10)}`]
        );

        // Get related orders
        const orders = await dbAdapter.query(
            `SELECT order_id, status, awb, courier_name, total, payment_method, created_at
             FROM orders WHERE customer_phone LIKE ? ORDER BY created_at DESC LIMIT 5`,
            [`%${String(phone).replace(/\D/g, '').slice(-10)}`]
        );

        // Parse AI suggestion from ticket message
        let aiSuggestion = null;
        const suggestionMatch = ticket.message.match(/💡 \[AI SUGGESTED REPLY - SOP: (.+?)\]\n([\s\S]*?)$/);
        if (suggestionMatch) {
            aiSuggestion = {
                scenario: suggestionMatch[1],
                reply: suggestionMatch[2]?.trim() || ''
            };
        }

        res.json({
            success: true,
            ticket: {
                id: ticket.id,
                ticketNumber: ticket.ticket_number,
                customerName: ticket.customer_name || ticket.customer_display_name,
                customerPhone: phone,
                customerEmail: ticket.customer_email,
                message: ticket.message,
                status: ticket.status,
                sentiment: ticket.sentiment,
                aiConfidence: ticket.ai_confidence,
                aiScenario: ticket.ai_scenario,
                source: ticket.source,
                portalId: ticket.portal_id,
                createdAt: ticket.created_at,
                updatedAt: ticket.updated_at,
                aiSuggestion
            },
            messages: messages.reverse(),
            orders
        });
    } catch (error) {
        console.error('Conversation detail error:', error.message);
        res.status(500).json({ success: false, error: 'Failed to load conversation' });
    }
});

// Update ticket (priority, status, sentiment override)
router.put('/ai/conversations/:ticketId', verifyToken, async (req, res) => {
    try {
        const ticketId = parseInt(req.params.ticketId);
        const updates = {};
        if (req.body.status) updates.status = req.body.status;
        if (req.body.sentiment) updates.sentiment = req.body.sentiment;
        if (req.body.ai_scenario) updates.ai_scenario = req.body.ai_scenario;
        updates.updated_at = new Date().toISOString();

        await dbAdapter.update('support_tickets', updates, { id: ticketId });
        res.json({ success: true });
    } catch (error) {
        console.error('Conversation update error:', error.message);
        res.status(500).json({ success: false, error: 'Failed to update conversation' });
    }
});

// Enhanced analytics bundle (Phase 4)
router.get('/ai/analytics', verifyToken, async (req, res) => {
    try {
        const { getEnhancedAnalytics } = require('../services/ai/insights');
        const analytics = await getEnhancedAnalytics();
        res.json({ success: true, ...analytics });
    } catch (error) {
        console.error('Enhanced analytics error:', error.message, error.stack);
        res.status(500).json({ success: false, error: `Failed to load analytics: ${error.message}` });
    }
});

// Live monitoring snapshot (Phase 4.2)
router.get('/ai/live', verifyToken, async (req, res) => {
    try {
        const { getLiveSnapshot } = require('../services/ai/insights');
        const snapshot = await getLiveSnapshot();
        res.json({ success: true, ...snapshot });
    } catch (error) {
        console.error('Live snapshot error:', error.message, error.stack);
        res.status(500).json({ success: false, error: `Failed to load live data: ${error.message}` });
    }
});

// Quality metrics endpoint
router.get('/ai/quality-metrics', verifyToken, async (req, res) => {
    try {
        const [sentimentDist, scenarioDist, confidenceAvg, escalationRate, resolutionRate] = await Promise.all([
            dbAdapter.query(
                `SELECT sentiment, COUNT(*)::int AS count
                 FROM support_tickets
                 WHERE sentiment IS NOT NULL AND created_at >= NOW() - INTERVAL '30 days'
                 GROUP BY sentiment`
            ),
            dbAdapter.query(
                `SELECT ai_scenario, COUNT(*)::int AS count
                 FROM support_tickets
                 WHERE ai_scenario IS NOT NULL AND created_at >= NOW() - INTERVAL '30 days'
                 GROUP BY ai_scenario ORDER BY count DESC`
            ),
            dbAdapter.query(
                `SELECT AVG(ai_confidence)::float AS avg_confidence, COUNT(*)::int AS total
                 FROM support_tickets
                 WHERE ai_confidence IS NOT NULL AND created_at >= NOW() - INTERVAL '30 days'`
            ),
            dbAdapter.query(
                `SELECT
                    COUNT(*)::int AS total,
                    COUNT(CASE WHEN ai_confidence < 0.6 OR sentiment = 'frustrated' THEN 1 END)::int AS escalated
                 FROM support_tickets
                 WHERE created_at >= NOW() - INTERVAL '30 days'`
            ),
            dbAdapter.query(
                `SELECT
                    COUNT(*)::int AS total,
                    COUNT(CASE WHEN status IN ('resolved', 'closed') THEN 1 END)::int AS resolved
                 FROM support_tickets
                 WHERE created_at >= NOW() - INTERVAL '30 days'`
            )
        ]);

        res.json({
            success: true,
            sentimentDistribution: sentimentDist,
            scenarioDistribution: scenarioDist,
            avgConfidence: confidenceAvg[0]?.avg_confidence || 0,
            totalClassified: confidenceAvg[0]?.total || 0,
            escalationRate: escalationRate[0]?.total ? (escalationRate[0].escalated / escalationRate[0].total * 100).toFixed(1) : 0,
            resolutionRate: resolutionRate[0]?.total ? (resolutionRate[0].resolved / resolutionRate[0].total * 100).toFixed(1) : 0
        });
    } catch (error) {
        console.error('Quality metrics error:', error.message);
        res.status(500).json({ success: false, error: 'Failed to load quality metrics' });
    }
});

// ==========================================
// PREMIUM INVENTORY INTELLIGENCE
// Computes true sellable stock per product/variant by reconciling Shopify
// on-hand stock with units out in the field: in-circulation shipments,
// RTO returns coming back, open customer returns and exchange pipelines.
//   final_available = on_hand + rto_incoming + return_incoming
//                     + exchange_incoming − exchange_outgoing
// ==========================================

// Fetch open return/exchange requests from the external returns server —
// Shopify portal submissions live there, not in the local returns/exchanges
// tables. Graceful: returns { connected: false } when unconfigured or down.
// Lives in customerContextService (shared with the support desk); kept here
// as a thin delegate for the inventory endpoints in this file.
async function fetchReturnsServerPipeline(windowDays) {
    return require('../services/customerContextService').fetchReturnsServerPipeline(windowDays);
}

const inventoryInFlight = new Map();
const INVENTORY_PEAK_DB_CLIENTS = 3;
const INVENTORY_RESERVED_DB_SLOTS = 4;

function inventoryHasHeadroom() {
    const inUse = Math.max(0, (pool.totalCount || 0) - (pool.idleCount || 0));
    const maxClients = pool.options.max || 10;
    return (pool.waitingCount || 0) === 0
        && inUse + INVENTORY_PEAK_DB_CLIENTS <= maxClients - INVENTORY_RESERVED_DB_SLOTS;
}

function sendInventoryOutcome(outcome, res, shared = false) {
    const body = shared && outcome.status === 200 && outcome.body?.success && !outcome.body?.debug
        ? { ...outcome.body, cached: true }
        : outcome.body;
    return res.status(outcome.status).json(body);
}

router.get('/inventory', verifyToken, async (req, res) => {
    const windowDays = Math.max(0, Math.min(parseInt(req.query.window, 10) || 90, 730));
    const force = req.query.refresh === '1' || req.query.refresh === 'true';
    const cacheKey = `inventory_intel:${windowDays}`;
    if (!force) {
        const cached = getCached(cacheKey);
        if (cached) return res.json({ ...cached, cached: true });
    }

    // A cold rebuild detoasts ~20MB of items_json. Share both the result and
    // failures so waiters never launch duplicate scans after a cache miss.
    const baseFlightKey = `${cacheKey}:${req.query.debug === '1' ? 'debug' : 'full'}`;
    const flightKey = `${baseFlightKey}:${force ? 'forced' : 'normal'}`;
    const reusableKey = force ? flightKey : `${baseFlightKey}:forced`;
    const pending = inventoryInFlight.get(reusableKey)
        || (!force ? inventoryInFlight.get(flightKey) : null);
    if (pending) return sendInventoryOutcome(await pending, res, true);

    // A forced refresh must not reuse stale catalog/bundle inputs from a normal
    // build. Wait for that build to finish instead of running two heavy scans.
    if (force) {
        const normalPending = inventoryInFlight.get(`${baseFlightKey}:normal`);
        if (normalPending) {
            await normalPending;
            const forcedPending = inventoryInFlight.get(flightKey);
            if (forcedPending) return sendInventoryOutcome(await forcedPending, res, true);
        }
    }

    const load = Promise.resolve().then(() => handleInventoryRequest(req));
    inventoryInFlight.set(flightKey, load);
    try {
        return sendInventoryOutcome(await load, res);
    } finally {
        if (inventoryInFlight.get(flightKey) === load) inventoryInFlight.delete(flightKey);
    }
});

async function handleInventoryRequest(req) {
    try {
        const windowDays = Math.max(0, Math.min(parseInt(req.query.window, 10) || 90, 730));
        const force = req.query.refresh === '1' || req.query.refresh === 'true';
        const cacheKey = `inventory_intel:${windowDays}`;
        if (!force) {
            const cached = getCached(cacheKey);
            if (cached) return { status: 200, body: { ...cached, cached: true } };
        }

        const shopifyService = require('../services/shopifyService');
        const { extractItemSize } = require('../utils/orderItems');

        const catalog = await shopifyService.getProductCatalog(force);
        const debugMode = req.query.debug === '1';

        // Debug: return raw catalog sample to verify InventoryLevel API data is flowing
        if (debugMode && catalog.length > 0) {
            const sample = catalog.slice(0, 5).map(p => ({
                id: p.id, title: p.title,
                variants: (p.variants || []).map(v => ({
                    id: v.id, title: v.title, sku: v.sku,
                    inventory: v.inventory, available: v.available
                }))
            }));
            const totalVariants = catalog.reduce((s, p) => s + (p.variants?.length || 0), 0);
            const variantsWithStock = catalog.reduce((s, p) => s + (p.variants || []).filter(v => v.inventory > 0).length, 0);
            return {
                status: 200,
                body: {
                    debug: true,
                    catalog_size: { products: catalog.length, variants: totalVariants, with_stock: variantsWithStock },
                    sample_products: sample
                }
            };
        }

        const windowSql = windowDays > 0 ? `AND created_at >= NOW() - INTERVAL '${windowDays} days'` : '';

        // Cache bundle map separately (static config data, rarely changes)
        const bundleCacheKey = 'zoho_bundle_map';
        let bundleRows = getCached(bundleCacheKey);
        if (!bundleRows || force) {
            bundleRows = await dbAdapter.query(`SELECT bundle_sku, component_sku, component_qty FROM zoho_bundle_map`);
            setCache(bundleCacheKey, bundleRows, 'stats', 3600000); // Cache for 1 hour
        }

        // ONE forward-order scan replaces the four separate ones this route used
        // to fire (delivered history, RTO history, circulation, 84-day sales).
        // The WHERE clause is the exact union of rows those buckets consume, so
        // pending/cancelled rows inside the date window never cross the wire.
        const inWindowSql = windowDays > 0
            ? `(s.created_at >= NOW() - INTERVAL '${windowDays} days')`
            : 'TRUE';
        const circulationSql = `(s.status = 'confirmed'
            AND (o.awb IS NOT NULL OR o.status = 'shipped')
            AND COALESCE(o.status, '') NOT IN ('delivered','rto','cancelled','failed'))`;
        const forwardWhereSql = `((${inWindowSql})
                AND (o.status = 'delivered' OR s.status = 'rto' OR o.status = 'rto'))
            OR (s.created_at >= NOW() - INTERVAL '84 days'
                AND o.status IN ('delivered','shipped'))
            OR ${circulationSql}`;

        // Recheck after the catalog/bundle work: the warm-up's earlier admission
        // check cannot reserve slots while HTTP and Shopify calls are in flight.
        if (req.admin?.username === 'cache-warm' && !inventoryHasHeadroom()) {
            return { status: 503, body: { success: false, error: 'Inventory warm-up deferred under database load' } };
        }

        const [forwardRows, returnRows, exchangeRows, rsPipeline] = await Promise.all([
            dbAdapter.query(`
                SELECT s.items_json, s.status AS shopper_status, s.created_at,
                       COALESCE(o.status, '') AS order_status, o.awb,
                       ${inWindowSql} AS in_window,
                       (s.created_at >= NOW() - INTERVAL '84 days') AS in_sales
                FROM store_shoppers s
                LEFT JOIN orders o ON o.order_id = s.order_id
                WHERE s.items_json IS NOT NULL
                  AND (${forwardWhereSql})
            `),
            dbAdapter.query(`SELECT items FROM returns WHERE status IN ('pending_approval','initiated','approved','pickup_scheduled') ${windowSql}`),
            dbAdapter.query(`SELECT old_items, new_items FROM exchanges WHERE status IN ('pending_approval','initiated','approved','pickup_scheduled') ${windowSql}`),
            fetchReturnsServerPipeline(windowDays)
        ]);

        // Re-apply the legacy WHERE predicates to the scan rows so the
        // aggregation below stays row-for-row identical. Verified against the
        // live table for windows 30 / 90 / 730 / unbounded: identical per-bucket
        // row multisets (md5 of items_json) in all four cases.
        const historyDelivered = [];
        const historyRto = [];
        const circulationRows = [];
        const salesRows = [];
        const TERMINAL_ORDER_STATUS = new Set(['delivered', 'rto', 'cancelled', 'failed']);
        for (const row of forwardRows) {
            if (row.in_window) {
                if (row.order_status === 'delivered') historyDelivered.push(row);
                if (row.shopper_status === 'rto' || row.order_status === 'rto') historyRto.push(row);
            }
            if (row.shopper_status === 'confirmed'
                && (row.awb || row.order_status === 'shipped')
                && !TERMINAL_ORDER_STATUS.has(row.order_status)) {
                circulationRows.push(row);
            }
            if (row.in_sales && (row.order_status === 'delivered' || row.order_status === 'shipped')) {
                salesRows.push(row);
            }
        }

        // ---------- Bundle / combo expansion (Zoho configuration) ----------
        // Combos & bundles are NOT distinct products — zoho_bundle_map breaks
        // them into their single-product components (e.g. "POLO- 001 ( COMBO )"
        // = POLO- 001 BLACK + OFF-WHITE). Every order-derived count is expanded
        // into components, and the bundle products themselves are excluded from
        // the dashboard catalog so they never surface as separate items.
        const normBundleKey = (s) => String(s || '').toUpperCase()
            .replace(/\s*([()])\s*/g, '$1')
            .replace(/\s*-\s*/g, '-')
            .replace(/\s+/g, ' ').trim();
        const bundleMap = new Map(); // raw / normalized bundle key -> component rows
        for (const r of bundleRows) {
            for (const k of [r.bundle_sku, normBundleKey(r.bundle_sku)]) {
                if (!k) continue;
                if (!bundleMap.has(k)) bundleMap.set(k, []);
                bundleMap.get(k).push(r);
            }
        }
        const activeCatalog = catalog.filter(p =>
            !bundleMap.has(p.title) && !bundleMap.has(normBundleKey(p.title)));

        // ---------- Variant resolution indexes ----------
        const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
        const skuIndex = new Map();      // normalized sku -> { p, v }
        const titleIndex = new Map();    // normalized product title -> product
        const variantKey = (p, v) => `${p.id}:${v.id}`;
        for (const p of activeCatalog) {
            titleIndex.set(norm(p.title), p);
            for (const v of (p.variants || [])) {
                if (v.sku) skuIndex.set(norm(v.sku), { p, v });
            }
        }
        // Direct id lookups — used by the alias index below
        const variantById = new Map();
        for (const p of activeCatalog) {
            for (const v of (p.variants || [])) variantById.set(String(v.id), { p, v });
        }

        // Human-confirmed name aliases (inventory_name_aliases): order items
        // whose stored name no longer matches the catalog (product renamed,
        // GoKwik/manual source names).  Admins map them once in the UI and
        // every future resolution uses the mapping.  Highest priority.
        let aliasIndex = new Map();
        try {
            const aliasRows = await dbAdapter.query(`SELECT raw_name, raw_size, variant_id FROM inventory_name_aliases`);
            for (const a of aliasRows) {
                aliasIndex.set(`${norm(a.raw_name)}|${norm(a.raw_size)}`, String(a.variant_id));
            }
        } catch (_) { /* table not migrated yet — fall through to normal matching */ }

        // Resolve a raw line item ({title|product_name|name, sku, variant|variant_title|size, quantity})
        // to a catalog variant. Returns { p, v } or null.
        const resolveItem = (item) => {
            if (!item || typeof item !== 'object') return null;

            // Strategy 0: human-confirmed alias mapping
            const aliasVariantId = aliasIndex.get(
                `${norm(item.title || item.product_name || item.name)}|${norm(extractItemSize(item))}`);
            const aliasHit = aliasVariantId ? variantById.get(aliasVariantId) : null;
            if (aliasHit) return aliasHit;

            const sku = norm(item.sku);
            if (sku && skuIndex.has(sku)) return skuIndex.get(sku);

            const title = norm(item.title || item.product_name || item.name);
            if (!title) return null;

            let product = titleIndex.get(title) || null;
            if (!product) {
                // Titles often carry trailing size/colour suffixes — match by containment
                for (const [pTitle, p] of titleIndex) {
                    if (!pTitle) continue;
                    if (title.startsWith(pTitle) || pTitle.startsWith(title)) { product = p; break; }
                }
            }
            if (!product) return null;

            const variants = product.variants || [];
            if (variants.length === 1) return { p: product, v: variants[0] };

            const size = norm(extractItemSize(item));
            // Colourway hint: whatever the title carries beyond the product
            // family (bundle component "POLO- 001 ( BLACK )" → "black").
            const pNorm = norm(product.title);
            const extraTokens = title.startsWith(pNorm)
                ? title.slice(pNorm.length).split(' ').filter(Boolean)
                : [];
            const wanted = [...extraTokens, ...(size ? [size] : [])];
            if (wanted.length) {
                const hit = variants.find(v => {
                    const vt = norm(v.title);
                    if (!vt) return false;
                    const vtTokens = vt.split(' ').filter(Boolean);
                    // Token equality ONLY — a substring check here silently
                    // attributed size-S sales to XS ("xs" contains "s") when
                    // XS precedes S in the variants array, and L to XL likewise.
                    return wanted.every(t => vtTokens.includes(t));
                });
                if (hit) return { p: product, v: hit };
            }
            if (size) {
                const hit = variants.find(v => norm(v.title) && norm(v.title).split(' ').includes(size));
                if (hit) return { p: product, v: hit };
            }
            return { p: product, v: null }; // product matched but variant is ambiguous
        };

        const parseItems = (raw) => {
            if (!raw) return [];
            try {
                const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
                return Array.isArray(parsed) ? parsed : [];
            } catch (_) { return []; }
        };
        // items_json is ~1.2KB of the row payload and a delivered row feeds both
        // the delivered bucket and the velocity series — parse each row once.
        const itemsOf = (row) => (row.__items || (row.__items = parseItems(row.items_json)));

        // Expand combo/bundle line items into their single-product components
        // per zoho_bundle_map; non-bundle items pass through untouched.
        const expandBundleItems = (items) => {
            if (!bundleMap.size) return items;
            const out = [];
            for (const item of items) {
                if (!item || typeof item !== 'object') continue;
                const comps = bundleMap.get(item.sku || '')
                    || bundleMap.get(item.title || '')
                    || bundleMap.get(normBundleKey(item.title));
                if (!comps) { out.push(item); continue; }
                const qty = Math.max(1, parseInt(item.quantity ?? item.qty, 10) || 1);
                for (const c of comps) {
                    out.push({
                        title: c.component_sku,
                        sku: '',
                        variant: item.variant || item.variant_title || item.size || '',
                        quantity: qty * (c.component_qty || 1),
                    });
                }
            }
            return out;
        };

        // ---------- Aggregate buckets per variant ----------
        const BUCKETS = ['in_circulation', 'delivered', 'rto_incoming', 'return_incoming', 'exchange_incoming', 'exchange_outgoing'];
        const stats = new Map(); // variantKey -> bucket counts
        const ensureStats = (key) => {
            if (!stats.has(key)) stats.set(key, Object.fromEntries(BUCKETS.map(b => [b, 0])));
            return stats.get(key);
        };
        const untracked = new Map(); // "title|size" -> { title, size, bucket counts }

        const addItemUnits = (items, bucket) => {
            for (const item of expandBundleItems(items)) {
                const qty = Math.max(1, parseInt(item.quantity ?? item.qty, 10) || 1);
                const resolved = resolveItem(item);
                if (resolved && resolved.v) {
                    ensureStats(variantKey(resolved.p, resolved.v))[bucket] += qty;
                } else {
                    const title = String(item.title || item.product_name || item.name || 'Unknown item').trim();
                    const size = extractItemSize(item) || resolved?.v?.title || '';
                    const uKey = `${norm(title)}|${norm(size)}`;
                    if (!untracked.has(uKey)) {
                        untracked.set(uKey, { title, size, ...Object.fromEntries(BUCKETS.map(b => [b, 0])) });
                    }
                    untracked.get(uKey)[bucket] += qty;
                }
            }
        };

        // 1) Forward orders: in-circulation / delivered / RTO buckets.
        //    Circulation rows are counted from the dedicated query only; the
        //    windowed history query skips them to avoid double counting.
        const classifyRow = (row) => {
            const orderStatus = String(row.order_status || '').toLowerCase();
            const shipped = row.shopper_status === 'confirmed' && (row.awb || orderStatus === 'shipped');
            if (row.shopper_status === 'rto' || orderStatus === 'rto') return 'rto_incoming';
            if (orderStatus === 'delivered') return 'delivered';
            if (shipped && !['cancelled', 'failed', 'untrackable'].includes(orderStatus)) return 'in_circulation';
            return null;
        };
        for (const row of circulationRows) {
            const bucket = classifyRow(row);
            if (bucket) addItemUnits(itemsOf(row), bucket);
        }
        // History buckets split out of the shared forward scan
        for (const row of historyDelivered) {
            addItemUnits(itemsOf(row), 'delivered');
        }
        for (const row of historyRto) {
            addItemUnits(itemsOf(row), 'rto_incoming');
        }

        // 2) Open customer returns → stock coming back
        for (const row of returnRows) addItemUnits(parseItems(row.items), 'return_incoming');

        // 3) Open exchanges → old items come back, replacement items go out
        for (const row of exchangeRows) {
            addItemUnits(parseItems(row.old_items), 'exchange_incoming');
            addItemUnits(parseItems(row.new_items), 'exchange_outgoing');
        }

        // 4) External returns server — Shopify portal return/exchange requests
        //    (separate system; no overlap with the local returns/exchanges tables)
        const rsUnits = { return_incoming: 0, exchange_incoming: 0, exchange_outgoing: 0 };
        const rsQty = (items) => items.reduce((acc, i) => acc + Math.max(1, parseInt(i?.quantity, 10) || 1), 0);
        for (const request of rsPipeline.requests) {
            const items = Array.isArray(request.items) ? request.items : [];
            if (items.length === 0) continue;
            if (request.type === 'return') {
                rsUnits.return_incoming += rsQty(items);
                addItemUnits(items, 'return_incoming');
            } else if (request.type === 'exchange') {
                rsUnits.exchange_incoming += rsQty(items);
                addItemUnits(items, 'exchange_incoming');
                // Replacements ship via carrier (not a Shopify order), so Shopify
                // on-hand is NOT decremented for them — reserve them here.
                const replacements = items
                    .filter(i => i && (i.replacementProductTitle || i.replacementSku || i.replacementVariant))
                    .map(i => ({
                        title: i.replacementProductTitle || i.name || i.title || '',
                        sku: i.replacementSku || '',
                        variant: i.replacementVariant || '',
                        quantity: i.quantity
                    }));
                if (replacements.length) {
                    rsUnits.exchange_outgoing += rsQty(replacements);
                    addItemUnits(replacements, 'exchange_outgoing');
                }
            }
        }

        // ---------- 12-week sales velocity (fixed trailing 84 days) ----------
        const VEL_DAYS = 84;
        const nowTs = Date.now();
        const salesByVariant = new Map(); // variantKey -> { days: number[84], lastSaleTs }
        const forecastSource = { history_days: VEL_DAYS, matched_units: 0, unmatched_units: 0, order_rows: salesRows.length };
        for (const row of salesRows) {
            const ts = new Date(row.created_at).getTime();
            if (!ts || isNaN(ts)) continue;
            const ageDays = Math.floor((nowTs - ts) / 86400000);
            if (ageDays < 0 || ageDays >= VEL_DAYS) continue;
            for (const item of expandBundleItems(itemsOf(row))) {
                const qty = Math.max(1, parseInt(item.quantity ?? item.qty, 10) || 1);
                const resolved = resolveItem(item);
                if (!resolved || !resolved.v) {
                    forecastSource.unmatched_units += qty;
                    continue; // unattributable units can't feed SKU velocity
                }
                forecastSource.matched_units += qty;
                const key = variantKey(resolved.p, resolved.v);
                if (!salesByVariant.has(key)) salesByVariant.set(key, { days: new Array(VEL_DAYS).fill(0), lastSaleTs: 0 });
                const entry = salesByVariant.get(key);
                entry.days[ageDays] += qty;
                if (ts > entry.lastSaleTs) entry.lastSaleTs = ts;
            }
        }

        // Recency-weighted weekly forecast (same method as the control tower prototype):
        // forecast the latest week off the prior 5 weeks so one bad week can't crater it.
        const weightedMovingForecast = (weeks) => {
            const recent = weeks.slice(6, 11);
            const weights = [1, 1.2, 1.5, 1.8, 2.2];
            const wsum = weights.reduce((a, b) => a + b, 0);
            return recent.reduce((a, v, i) => a + v * weights[i], 0) / wsum;
        };
        const ageBucketOf = (d) => (d <= 30 ? '0-30' : d <= 60 ? '31-60' : d <= 90 ? '61-90' : d <= 120 ? '91-120' : d <= 180 ? '121-180' : '180+');

        // Assumptions with no live data source (surfaced in the UI):
        const LEAD_TIME_DAYS = 25;      // manufacturer lead time — fixed assumption
        const DEAD_SALE_DAYS = 45;      // no sale for 45d => dead stock
        const OVERSTOCK_COVER_DAYS = 90;
        const TARGET_COVER_DAYS = 45;   // replenishment target cover
        const SLOW_VELOCITY = 0.15;     // < ~1 unit/week

        // ---------- Assemble product/variant response ----------
        const money = (n) => Math.round((Number(n) || 0) * 100) / 100;
        let products = activeCatalog.map(p => {
            const productCreatedAt = p.created_at ? new Date(p.created_at).getTime() : null;
            const ageingDays = productCreatedAt && !isNaN(productCreatedAt)
                ? Math.max(0, Math.floor((nowTs - productCreatedAt) / 86400000))
                : null;
            const variants = (p.variants || []).map(v => {
                const s = stats.get(variantKey(p, v)) || Object.fromEntries(BUCKETS.map(b => [b, 0]));
                const onHand = typeof v.inventory === 'number' ? v.inventory : 0;
                const finalAvailable = onHand + s.rto_incoming + s.return_incoming + s.exchange_incoming - s.exchange_outgoing;
                const shippedUnits = s.delivered + s.rto_incoming + s.in_circulation;

                // ----- sales history derivations (trailing 84 days) -----
                const sv = salesByVariant.get(variantKey(p, v));
                const days = sv ? sv.days : new Array(VEL_DAYS).fill(0);
                const weeklySales = Array.from({ length: 12 }, (_, w) => {
                    const startAge = (11 - w) * 7; // w=0 oldest week, w=11 latest
                    let sum = 0;
                    for (let a = startAge; a < startAge + 7; a++) sum += days[a] || 0;
                    return sum;
                });
                const sumDays = (n) => { let t = 0; for (let a = 0; a < n; a++) t += days[a] || 0; return t; };
                const sales7 = sumDays(7), sales14 = sumDays(14), sales30 = sumDays(30), sales60 = sumDays(60), sales90 = sumDays(VEL_DAYS);
                const mean = weeklySales.reduce((a, b) => a + b, 0) / weeklySales.length || 0.0001;
                const variance = weeklySales.reduce((a, b) => a + (b - mean) ** 2, 0) / weeklySales.length;
                const cv = Math.sqrt(variance) / (mean || 1);
                const xyz = cv < 0.5 ? 'X' : cv < 1.0 ? 'Y' : 'Z';
                const velocity = +(weightedMovingForecast(weeklySales) / 7).toFixed(2); // units/day
                const lastSaleDaysAgo = sv ? Math.floor((nowTs - sv.lastSaleTs) / 86400000) : null;
                const everSold = sv && sales90 > 0; // has at least one sale in trailing 84 days

                // ----- cover, classification, replenishment -----
                const daysOfCover = velocity > 0.05 ? +(finalAvailable / velocity).toFixed(1) : 999;
                const incomingQty = s.in_circulation + s.rto_incoming + s.return_incoming + s.exchange_incoming;
                const incomingEtaDays = incomingQty > 0 ? (s.in_circulation > 0 ? 3 : 7) : null; // in-transit ~3d, returns pipeline ~7d
                const incomingArrivesInTime = incomingQty > 0 && incomingEtaDays <= daysOfCover + 3;
                // Dead = had sales but stopped for 45d+. Never-sold variants are NOT dead — they have no demand signal yet.
                const isDead = everSold && lastSaleDaysAgo > DEAD_SALE_DAYS && onHand > 0 && (ageingDays === null || ageingDays > DEAD_SALE_DAYS);
                const isOverstock = daysOfCover > OVERSTOCK_COVER_DAYS && velocity > SLOW_VELOCITY;
                const isStockoutRisk = velocity > 0.05 && daysOfCover <= LEAD_TIME_DAYS && !incomingArrivesInTime;
                const isSlowMover = !isDead && velocity > 0.05 && velocity < SLOW_VELOCITY;
                const safetyStock = Math.round(velocity * (xyz === 'Z' ? 12 : xyz === 'Y' ? 8 : 5));
                const reorderPoint = Math.round(velocity * LEAD_TIME_DAYS + safetyStock);
                const recommendedQty = Math.max(0, Math.round(velocity * TARGET_COVER_DAYS + safetyStock - finalAvailable));

                let bucket, reason, priority;
                if (isDead) {
                    bucket = 'DO NOT BUY'; reason = `No sale in ${lastSaleDaysAgo}d+ – capital better spent elsewhere`; priority = 'Low';
                } else if (isOverstock) {
                    bucket = 'OVERSTOCK – DO NOT REPLENISH'; reason = `${daysOfCover}d cover already on hand vs ${LEAD_TIME_DAYS}d lead time`; priority = 'Low';
                } else if (isStockoutRisk) {
                    bucket = 'BUY NOW'; reason = `Stocks out in ${Math.floor(daysOfCover)}d, replenishment takes ${LEAD_TIME_DAYS}d`; priority = 'Critical';
                } else if (daysOfCover <= LEAD_TIME_DAYS + 14) {
                    bucket = 'BUY SOON'; reason = `${daysOfCover}d cover approaching ${LEAD_TIME_DAYS}d lead time`; priority = 'High';
                } else {
                    bucket = 'MONITOR'; reason = `${daysOfCover === 999 ? 'No demand signal' : daysOfCover + 'd cover'} – healthy for now`; priority = 'Normal';
                }

                const status = isDead ? 'Dead'
                    : onHand === 0 ? 'Out of stock'
                    : isStockoutRisk ? 'Stockout risk'
                    : isOverstock ? 'Overstock'
                    : isSlowMover ? 'Slow mover'
                    : 'Healthy';

                const rawSku = v.sku || '';
                const skuLooksReal = rawSku && !/^\d+$/.test(rawSku.trim()) && rawSku.trim().length > 1;
                const skuCode = (skuLooksReal ? rawSku : `OC-${String(p.id).slice(-4)}-${String(v.title || 'DEF').replace(/[^A-Za-z0-9]+/g, '').slice(0, 6).toUpperCase() || 'DEF'}`).toUpperCase();

                return {
                    id: v.id,
                    title: v.title || 'Default',
                    sku: v.sku || '',
                    sku_code: skuCode,
                    price: v.price,
                    compare_at_price: v.compare_at_price,
                    on_hand: onHand,
                    in_circulation: s.in_circulation,
                    delivered: s.delivered,
                    rto_incoming: s.rto_incoming,
                    return_incoming: s.return_incoming,
                    exchange_incoming: s.exchange_incoming,
                    exchange_outgoing: s.exchange_outgoing,
                    final_available: finalAvailable,
                    stock_value: money(onHand * v.price),
                    rto_rate_pct: shippedUnits > 0 ? Math.round(s.rto_incoming / shippedUnits * 1000) / 10 : 0,
                    return_rate_pct: s.delivered > 0 ? Math.round(s.return_incoming / s.delivered * 1000) / 10 : 0,
                    low_stock: onHand <= 3,
                    // control-tower derivations
                    weekly_sales: weeklySales,
                    velocity,
                    sales7, sales14, sales30, sales60, sales90,
                    sell_through_30: onHand + sales30 > 0 ? +((sales30 / (onHand + sales30)) * 100).toFixed(1) : 0,
                    days_of_cover: daysOfCover,
                    weeks_of_supply: daysOfCover === 999 ? null : +(daysOfCover / 7).toFixed(1),
                    last_sale_days_ago: lastSaleDaysAgo,
                    xyz, cv: +cv.toFixed(2),
                    lead_time_days: LEAD_TIME_DAYS,
                    safety_stock: safetyStock,
                    reorder_point: reorderPoint,
                    incoming_qty: incomingQty,
                    incoming_eta_days: incomingEtaDays,
                    ageing_days: ageingDays,
                    age_bucket: ageingDays != null ? ageBucketOf(ageingDays) : null,
                    is_dead: isDead,
                    is_overstock: isOverstock,
                    is_stockout_risk: isStockoutRisk,
                    is_slow_mover: isSlowMover,
                    status,
                    replenishment: {
                        bucket, reason, priority,
                        recommended_qty: recommendedQty,
                        purchase_value: money(recommendedQty * v.price), // at selling price — no cost data
                        target_cover_days: TARGET_COVER_DAYS
                    },
                    value_at_price: money(onHand * v.price),
                    revenue_30: money(sales30 * v.price)
                };
            });
            const sum = (key) => variants.reduce((acc, v) => acc + (v[key] || 0), 0);
            const totals = {
                on_hand: sum('on_hand'),
                in_circulation: sum('in_circulation'),
                delivered: sum('delivered'),
                rto_incoming: sum('rto_incoming'),
                return_incoming: sum('return_incoming'),
                exchange_incoming: sum('exchange_incoming'),
                exchange_outgoing: sum('exchange_outgoing'),
                final_available: sum('final_available'),
                stock_value: money(sum('stock_value'))
            };
            const shippedUnits = totals.delivered + totals.rto_incoming + totals.in_circulation;
            return {
                id: p.id,
                title: p.title,
                image: p.image,
                handle: p.handle,
                variant_count: variants.length,
                ageing_days: ageingDays,
                totals,
                rto_rate_pct: shippedUnits > 0 ? Math.round(totals.rto_incoming / shippedUnits * 1000) / 10 : 0,
                variants
            };
        }).sort((a, b) => a.title.localeCompare(b.title));

        // ---------- ABC classification (30-day revenue share) ----------
        const flatVariants = products.flatMap(p => p.variants);
        const rankedByRevenue = flatVariants
            .map(v => ({ v, revenue30: v.revenue_30 }))
            .sort((a, b) => b.revenue30 - a.revenue30);
        const totalRevenue30 = rankedByRevenue.reduce((a, x) => a + x.revenue30, 0) || 1;
        let cumRevenue = 0;
        for (const x of rankedByRevenue) {
            cumRevenue += x.revenue30;
            const cumPct = cumRevenue / totalRevenue30;
            x.v.abc = cumPct <= 0.7 ? 'A' : cumPct <= 0.9 ? 'B' : 'C';
        }

        // ---------- Forecast accuracy (WMAPE across variants) ----------
        let errSum = 0, actualSum = 0, overBias = 0;
        for (const v of flatVariants) {
            const actual = v.weekly_sales[11] || 0;
            const forecast = weightedMovingForecast(v.weekly_sales);
            errSum += Math.abs(actual - forecast);
            actualSum += actual;
            if (forecast > actual) overBias += 1;
        }
        const wmape = actualSum > 0 ? (errSum / actualSum) * 100 : 0;

        // ---------- Portfolio summary ----------
        const agg = (key) => products.reduce((acc, p) => acc + p.totals[key], 0);
        const onHandUnits = agg('on_hand');
        const summary = {
            products: products.length,
            variants: products.reduce((acc, p) => acc + p.variant_count, 0),
            on_hand_units: onHandUnits,
            stock_value: money(agg('stock_value')),
            in_circulation_units: agg('in_circulation'),
            rto_incoming_units: agg('rto_incoming'),
            return_incoming_units: agg('return_incoming'),
            exchange_incoming_units: agg('exchange_incoming'),
            exchange_outgoing_units: agg('exchange_outgoing'),
            final_available_units: onHandUnits + agg('rto_incoming') + agg('return_incoming') + agg('exchange_incoming') - agg('exchange_outgoing'),
            delivered_units: agg('delivered'),
            low_stock_variants: products.reduce((acc, p) => acc + p.variants.filter(v => v.low_stock).length, 0),
            // control-tower portfolio derivations (monetary figures at selling price — no cost data)
            weekly_sales_total: Array.from({ length: 12 }, (_, w) => flatVariants.reduce((a, v) => a + (v.weekly_sales[w] || 0), 0)),
            sales_30_total: flatVariants.reduce((a, v) => a + v.sales30, 0),
            sales_7_total: flatVariants.reduce((a, v) => a + v.sales7, 0),
            velocity_units_per_day: +(flatVariants.reduce((a, v) => a + v.velocity, 0)).toFixed(2),
            lead_time_days: LEAD_TIME_DAYS,
            counts: {
                dead: flatVariants.filter(v => v.is_dead).length,
                out_of_stock: flatVariants.filter(v => v.on_hand === 0).length,
                stockout_risk: flatVariants.filter(v => v.is_stockout_risk).length,
                overstock: flatVariants.filter(v => v.is_overstock).length,
                slow_mover: flatVariants.filter(v => v.is_slow_mover).length,
                healthy: flatVariants.filter(v => v.status === 'Healthy').length,
                buy_now: flatVariants.filter(v => v.replenishment.bucket === 'BUY NOW').length,
                buy_soon: flatVariants.filter(v => v.replenishment.bucket === 'BUY SOON').length
            },
            forecast: {
                wmape_pct: +wmape.toFixed(1),
                accuracy_pct: +Math.max(0, Math.min(100, 100 - wmape)).toFixed(1),
                over_bias: overBias,
                under_bias: flatVariants.length - overBias
            }
        };

        const untrackedList = [...untracked.values()].filter(u => BUCKETS.some(b => u[b] > 0))
            .sort((a, b) => a.title.localeCompare(b.title));

        // Diagnostic: verify catalog stock coverage (confirms InventoryLevel API is working)
        let catalogWithStock = 0, catalogTotal = 0, catalogZeroVariants = 0;
        for (const p of activeCatalog) {
            catalogTotal++;
            const hasAnyStock = (p.variants || []).some(v => typeof v.inventory === 'number' && v.inventory > 0);
            const allZero = (p.variants || []).every(v => typeof v.inventory === 'number' && v.inventory === 0);
            if (hasAnyStock) catalogWithStock++;
            if (allZero && p.variants?.length) catalogZeroVariants++;
        }

        const response = {
            success: true,
            window_days: windowDays,
            generated_at: new Date().toISOString(),
            forecast_source: { ...forecastSource, as_of: new Date(nowTs).toISOString(), demand_statuses: ['shipped', 'delivered'], date_basis: 'order_created_at' },
            summary,
            products,
            untracked: untrackedList,
            catalog_diagnostics: {
                total_products: catalogTotal,
                products_with_stock: catalogWithStock,
                products_all_zero: catalogZeroVariants,
                stock_coverage_pct: catalogTotal > 0 ? Math.round(catalogWithStock / catalogTotal * 100) : 0
            },
            returns_server: {
                connected: rsPipeline.connected,
                reason: rsPipeline.connected ? null : (rsPipeline.reason || null),
                open_requests: rsPipeline.requests.length,
                units: rsUnits
            }
        };
        setCache(cacheKey, response, 'stats', 60 * 60 * 1000); // 1 hour — inventory data changes slowly, cache aggressively
        return { status: 200, body: response };
    } catch (error) {
        console.error('Inventory intelligence error:', error);
        return { status: 500, body: { success: false, error: 'Failed to compute inventory intelligence' } };
    }
}

// ── Inventory Name Aliases (admin) ──
// Human-confirmed mappings between order-item names and the real Shopify
// catalog variant.  Fixes "0 selling" SKUs whose stored order names no
// longer match the catalog.  Both /inventory and /inventory/movements
// consult these mappings with the highest priority.

// Drop cached inventory intelligence so a new/changed alias takes effect
const invalidateInventoryIntelCache = () => {
    for (const k of caches.stats.keys()) {
        if (String(k).startsWith('inventory_intel')) caches.stats.delete(k);
    }
};

router.get('/inventory/name-aliases', verifyToken, async (req, res) => {
    try {
        const rows = await dbAdapter.query(
            `SELECT id, raw_name, raw_size, product_id, variant_id, created_by, created_at
             FROM inventory_name_aliases ORDER BY created_at DESC`);
        // Resolve display titles from the live catalog (skips stale rows)
        const shopifyService = require('../services/shopifyService');
        const catalog = await shopifyService.getProductCatalog(false);
        const vById = new Map();
        for (const p of catalog) {
            for (const v of (p.variants || [])) vById.set(String(v.id), { p, v });
        }
        const aliases = rows.map(a => {
            const hit = vById.get(String(a.variant_id));
            return {
                ...a,
                product_title: hit ? hit.p.title : null,
                variant_title: hit ? hit.v.title : null,
                stale: !hit
            };
        });
        res.json({ success: true, aliases });
    } catch (error) {
        console.error('Name aliases fetch error:', error);
        res.status(500).json({ success: false, error: 'Failed to fetch name aliases' });
    }
});

router.post('/inventory/name-aliases', verifyToken, async (req, res) => {
    try {
        const { raw_name, raw_size, product_id, variant_id } = req.body;
        if (!raw_name || !product_id || !variant_id) {
            return res.status(400).json({ success: false, error: 'raw_name, product_id and variant_id are required' });
        }
        const performedBy = req.admin?.username || 'admin';
        await dbAdapter.query(
            `INSERT INTO inventory_name_aliases (raw_name, raw_size, product_id, variant_id, created_by)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (raw_name, raw_size)
             DO UPDATE SET product_id = EXCLUDED.product_id,
                           variant_id = EXCLUDED.variant_id,
                           created_by = EXCLUDED.created_by,
                           created_at = NOW()`,
            [String(raw_name).trim(), String(raw_size || '').trim(), product_id, variant_id, performedBy]
        );
        invalidateInventoryIntelCache();
        res.json({ success: true, message: `Mapped "${raw_name}" — inventory will refresh on next load` });
    } catch (error) {
        console.error('Name alias save error:', error);
        res.status(500).json({ success: false, error: 'Failed to save name alias' });
    }
});

router.delete('/inventory/name-aliases/:id', verifyToken, async (req, res) => {
    try {
        await dbAdapter.query('DELETE FROM inventory_name_aliases WHERE id = $1', [req.params.id]);
        invalidateInventoryIntelCache();
        res.json({ success: true });
    } catch (error) {
        console.error('Name alias delete error:', error);
        res.status(500).json({ success: false, error: 'Failed to delete name alias' });
    }
});

// ── Manual Inventory Management Endpoints ──
// These endpoints manage the manual inventory system independent of Shopify.
// Used for bulk inventory-in operations and syncing from external inventory sheets.

// GET /api/admin/inventory/manual - Get all manual inventory items
router.get('/inventory/manual', verifyToken, async (req, res) => {
    try {
        const { product, category, size, reorder_only } = req.query;
        let sql = 'SELECT * FROM manual_inventory';
        const conditions = [];
        const params = [];
        let paramIdx = 1;

        if (product) {
            conditions.push(`product_name ILIKE $${paramIdx++}`);
            params.push(`%${product}%`);
        }
        if (category) {
            conditions.push(`category = $${paramIdx++}`);
            params.push(category);
        }
        if (size) {
            conditions.push(`size = $${paramIdx++}`);
            params.push(size);
        }
        if (reorder_only === '1' || reorder_only === 'true') {
            conditions.push('quantity <= reorder_level');
        }

        if (conditions.length > 0) {
            sql += ' WHERE ' + conditions.join(' AND ');
        }
        sql += ' ORDER BY product_name, size';

        const items = await dbAdapter.query(sql, params);
        
        // Compute summary stats
        const totalSkus = items.length;
        const totalUnits = items.reduce((sum, i) => sum + (i.quantity || 0), 0);
        const reorderCount = items.filter(i => i.quantity <= (i.reorder_level || 0)).length;
        const zeroStock = items.filter(i => i.quantity === 0).length;

        res.json({
            success: true,
            items,
            summary: {
                total_skus: totalSkus,
                total_units: totalUnits,
                reorder_needed: reorderCount,
                zero_stock: zeroStock
            }
        });
    } catch (error) {
        console.error('Manual inventory fetch error:', error);
        res.status(500).json({ success: false, error: 'Failed to fetch manual inventory' });
    }
});

// PATCH /api/admin/inventory/manual/:sku_key/reorder-level - set a SKU's reorder point
// The column was only ever written by the sheet import, so SKUs created by the
// Shopify sync / bulk-in were stuck at 0 and never flagged REORDER. Operators
// can now set the threshold inline in the Stock Room.
router.patch('/inventory/manual/:sku_key/reorder-level', verifyToken, async (req, res) => {
    try {
        const skuKey = String(req.params.sku_key || '');
        const raw = req.body ? req.body.reorder_level : undefined;
        if (!skuKey) return res.status(400).json({ success: false, error: 'sku_key is required' });
        if (raw === undefined || raw === null || raw === '' || typeof raw === 'boolean') {
            return res.status(400).json({ success: false, error: 'reorder_level is required' });
        }
        const reorderLevel = Number(raw);
        if (!Number.isInteger(reorderLevel) || reorderLevel < 0 || reorderLevel > 100000) {
            return res.status(400).json({ success: false, error: 'reorder_level must be a whole number between 0 and 100000' });
        }

        const current = await dbAdapter.query('SELECT * FROM manual_inventory WHERE sku_key = $1', [skuKey]);
        if (!current.length) return res.status(404).json({ success: false, error: 'SKU not found' });

        // Same identity rule as every other manual_inventory writer: a reorder edit
        // on a stale duplicate row lands on the row that still tracks the shirt.
        const dupGuard = require('../services/inventoryDupGuard');
        const live = await dupGuard.resolveLiveRow(dbAdapter, {
            productName: current[0].product_name,
            size: current[0].size,
            skuKey,
            currentRow: current[0]
        });
        const target = live ? live.row : current[0];

        await dbAdapter.query(
            'UPDATE manual_inventory SET reorder_level = $1 WHERE sku_key = $2',
            [reorderLevel, target.sku_key]
        );

        const { invalidateCache } = require('../utils/cache');
        invalidateCache();

        res.json({
            success: true,
            sku_key: target.sku_key,
            reorder_level: reorderLevel,
            ...(String(target.sku_key) !== skuKey ? { redirected_from: skuKey } : {})
        });
    } catch (error) {
        console.error('Reorder level update error:', error);
        res.status(500).json({ success: false, error: 'Failed to update reorder level' });
    }
});

// POST /api/admin/inventory/bulk-in - Bulk inventory-in (add stock to existing quantities)
router.post('/inventory/bulk-in', verifyToken, async (req, res) => {
    try {
        const { items, reference, notes, performed_by, sync_shopify } = req.body;
        
        if (!items || !Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ success: false, error: 'items array is required' });
        }

        // Validate each item
        for (const item of items) {
            if (!item.sku_key || !item.product_name || !item.size || typeof item.quantity !== 'number' || item.quantity <= 0) {
                return res.status(400).json({ 
                    success: false, 
                    error: 'Each item requires sku_key, product_name, size, and positive quantity (number)' 
                });
            }
        }

        const results = [];
        const adjustmentRecords = [];
        const timestamp = new Date().toISOString();
        // New SKUs used to be inserted with reorder_level 0, so they never showed a
        // reorder point. Inherit the product's / size's threshold on create.
        const reorderDefaults = require('../services/reorderDefaults');
        let reorderIndex = null;

        for (const item of items) {
            const { sku_key, product_name, size, quantity, category } = item;
            
            // Get current inventory (or create if doesn't exist)
            let current = await dbAdapter.query(
                'SELECT * FROM manual_inventory WHERE sku_key = $1',
                [sku_key]
            );
            // One row per shirt, not one row per key. Every writer here used to match
            // on sku_key alone, so a renamed Shopify handle or a duplicated "- Copy"
            // product grew a second manual_inventory row for the same name+size; the
            // picker then listed one garment twice with different stock. Land the
            // stock on the row that is still being written and only create a new row
            // when nothing claims this product+size at all.
            const dupGuard = require('../services/inventoryDupGuard');
            const live = await dupGuard.resolveLiveRow(dbAdapter, { productName: product_name, size, skuKey: sku_key, currentRow: current[0] || null });
            const targetRow = live ? live.row : (current[0] || null);
            const targetKey = targetRow ? targetRow.sku_key : sku_key;
            const redirectedFrom = targetRow && String(targetRow.sku_key) !== String(sku_key) ? sku_key : null;
            current = targetRow ? [targetRow] : current;
            
            let quantityBefore = 0;
            let quantityAfter;
            
            if (current.length > 0) {
                quantityBefore = current[0].quantity || 0;
                quantityAfter = quantityBefore + quantity;
                
                // Update existing inventory
                await dbAdapter.query(
                    'UPDATE manual_inventory SET quantity = $1, updated_at = $2 WHERE sku_key = $3',
                    [quantityAfter, timestamp, targetKey]
                );
            } else {
                quantityAfter = quantity;
                if (!reorderIndex) reorderIndex = await reorderDefaults.loadReorderIndex(dbAdapter);
                const newReorderLevel = Number(item.reorder_level) > 0
                    ? Math.round(Number(item.reorder_level))
                    : reorderDefaults.defaultReorderLevel(reorderIndex, { productName: product_name, size });
                
                // Insert new inventory record
                await dbAdapter.query(
                    `INSERT INTO manual_inventory (product_name, category, size, sku_key, quantity, reorder_level, updated_at)
                     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
                    [product_name, category || null, size, sku_key, quantity, newReorderLevel, timestamp]
                );
            }
            
            // Log the adjustment
            await dbAdapter.query(
                `INSERT INTO inventory_adjustments 
                 (sku_key, product_name, size, adjustment_type, quantity_change, quantity_before, quantity_after, reference, notes, performed_by, created_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
                [targetKey, product_name, size, 'bulk_in', quantity, quantityBefore, quantityAfter, reference || null, notes || null, performed_by || 'admin', timestamp]
            );
            
            results.push({
                sku_key: targetKey,
                product_name,
                size,
                quantity_added: quantity,
                quantity_before: quantityBefore,
                quantity_after: quantityAfter,
                ...(redirectedFrom ? { redirected_from: redirectedFrom, duplicate_rows: live.all.map(r => r.sku_key) } : {})
            });
            
            adjustmentRecords.push({
                sku_key: targetKey,
                product_name,
                size,
                adjustment_type: 'bulk_in',
                quantity_change: quantity,
                quantity_before: quantityBefore,
                quantity_after: quantityAfter
            });
        }

        // Invalidate inventory cache
        const { invalidateCache } = require('../utils/cache');
        invalidateCache();

        // Optional mirror to Shopify: queue a rate-limited push job (same
        // pipeline the sync workbench uses). The Projected figure is the
        // target — Shopify is set to quantity_after, not shifted by our delta.
        // Non-blocking — the UI polls the job.
        let shopifySync = null;
        if (sync_shopify) {
            shopifySync = await queueBulkShopifyPush(results.map(r => ({
                sku_key: r.sku_key, product_name: r.product_name, size: r.size,
                delta: r.quantity_added, target: r.quantity_after,
            })), reference || 'bulk_in', performed_by || 'hub_operator');
        }

        res.json({
            success: true,
            message: `Bulk inventory-in completed for ${results.length} SKU(s)`,
            processed: results.length,
            // keys the operator picked that were stale twins — the UI names them so
            // the divergence is visible instead of silently absorbed
            redirected: results.filter(r => r.redirected_from)
                .map(r => ({ from: r.redirected_from, to: r.sku_key, duplicates: r.duplicate_rows })),
            items: results,
            adjustment_records: adjustmentRecords,
            reference: reference || null,
            shopify_sync: shopifySync,
            timestamp
        });
    } catch (error) {
        console.error('Bulk inventory-in error:', error);
        res.status(500).json({ success: false, error: 'Failed to process bulk inventory-in' });
    }
});

// POST /api/admin/inventory/bulk-out - Bulk inventory-out (subtract stock from existing quantities)
router.post('/inventory/bulk-out', verifyToken, async (req, res) => {
    try {
        const { items, reference, notes, performed_by, sync_shopify } = req.body;

        if (!items || !Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ success: false, error: 'items array is required' });
        }

        for (const item of items) {
            if (!item.sku_key || !item.product_name || !item.size || typeof item.quantity !== 'number' || item.quantity <= 0) {
                return res.status(400).json({
                    success: false,
                    error: 'Each item requires sku_key, product_name, size, and positive quantity (number)'
                });
            }
        }

        const results = [];
        const adjustmentRecords = [];
        const timestamp = new Date().toISOString();

        for (const item of items) {
            const { sku_key, product_name, size, quantity } = item;

            const current = await dbAdapter.query(
                'SELECT * FROM manual_inventory WHERE sku_key = $1',
                [sku_key]
            );
            // Same one-row-per-shirt rule as bulk-in: stock comes out of the row that
            // is still being written, not a stale twin the picker happens to list.
            const dupGuard = require('../services/inventoryDupGuard');
            const live = await dupGuard.resolveLiveRow(dbAdapter, { productName: product_name, size, skuKey: sku_key, currentRow: current[0] || null });
            const targetRow = live ? live.row : (current[0] || null);

            if (!targetRow) {
                return res.status(400).json({ success: false, error: `SKU ${sku_key} not found in inventory — cannot subtract from zero` });
            }

            const targetKey = targetRow.sku_key;
            const redirectedFrom = String(targetKey) !== String(sku_key) ? sku_key : null;
            const quantityBefore = targetRow.quantity || 0;
            const quantityAfter = Math.max(0, quantityBefore - quantity);
            const actualChange = quantityAfter - quantityBefore;

            await dbAdapter.query(
                'UPDATE manual_inventory SET quantity = $1, updated_at = $2 WHERE sku_key = $3',
                [quantityAfter, timestamp, targetKey]
            );

            await dbAdapter.query(
                `INSERT INTO inventory_adjustments
                 (sku_key, product_name, size, adjustment_type, quantity_change, quantity_before, quantity_after, reference, notes, performed_by, created_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
                [targetKey, product_name, size, 'bulk_out', actualChange, quantityBefore, quantityAfter, reference || null, notes || null, performed_by || 'admin', timestamp]
            );

            results.push({ sku_key: targetKey, product_name, size, quantity_removed: Math.abs(actualChange), quantity_before: quantityBefore, quantity_after: quantityAfter, ...(redirectedFrom ? { redirected_from: redirectedFrom, duplicate_rows: live.all.map(r => r.sku_key) } : {}) });
            adjustmentRecords.push({ sku_key: targetKey, product_name, size, adjustment_type: 'bulk_out', quantity_change: actualChange, quantity_before: quantityBefore, quantity_after: quantityAfter });
        }

        const { invalidateCache } = require('../utils/cache');
        invalidateCache();

        let shopifySync = null;
        if (sync_shopify) {
            shopifySync = await queueBulkShopifyPush(results.map(r => ({
                sku_key: r.sku_key, product_name: r.product_name, size: r.size,
                delta: -r.quantity_removed, target: r.quantity_after,
            })), reference || 'bulk_out', performed_by || 'hub_operator');
        }

        res.json({
            success: true,
            message: `Bulk inventory-out completed for ${results.length} SKU(s)`,
            processed: results.length,
            redirected: results.filter(r => r.redirected_from)
                .map(r => ({ from: r.redirected_from, to: r.sku_key, duplicates: r.duplicate_rows })),
            items: results,
            adjustment_records: adjustmentRecords,
            reference: reference || null,
            shopify_sync: shopifySync,
            timestamp
        });
    } catch (error) {
        console.error('Bulk inventory-out error:', error);
        res.status(500).json({ success: false, error: 'Failed to process bulk inventory-out' });
    }
});

// POST /api/admin/inventory/sync-from-shopify - Import new products from Shopify to manual inventory
// This fetches the Shopify product catalog and adds any products not already in manual_inventory
router.post('/inventory/sync-from-shopify', verifyToken, async (req, res) => {
    try {
        const shopifyService = require('../services/shopifyService');
        const catalog = await shopifyService.getProductCatalog(true); // Force refresh to get latest products
        
        if (!catalog || catalog.length === 0) {
            return res.status(400).json({ success: false, error: 'No products found in Shopify catalog' });
        }

        const dupGuard = require('../services/inventoryDupGuard');
        const reorderDefaults = require('../services/reorderDefaults');
        const reorderIndex = await reorderDefaults.loadReorderIndex(dbAdapter);
        const timestamp = new Date().toISOString();
        const results = [];
        let added = 0;
        let skipped = 0;
        let blockedDuplicates = 0;

        // Process each product and its variants
        for (const product of catalog) {
            const variants = product.variants || [];
            
            for (const variant of variants) {
                // Build SKU key: product_handle-variant_title or product_handle if no variant
                const variantTitle = variant.title && variant.title !== 'Default Title' 
                    ? variant.title 
                    : '';
                const skuKey = variantTitle 
                    ? `${product.handle}-${variantTitle}`.toLowerCase().replace(/\s+/g, '-')
                    : product.handle.toLowerCase();
                
                // Check if already exists in manual_inventory
                const existing = await dbAdapter.query(
                    'SELECT sku_key FROM manual_inventory WHERE sku_key = $1',
                    [skuKey]
                );

                if (existing.length > 0) {
                    skipped++;
                    continue; // Already exists, skip
                }

                // Key miss is not the same as "new product". This importer matched on
                // sku_key alone, so a duplicated "- Copy" product or a renamed handle
                // added a second row of zeros for a size the hub already tracked —
                // one garment listed twice with different stock. Compare the shirt.
                const size = variantTitle || 'FREE';
                const twin = await dupGuard.findTwinInDb(dbAdapter, { productName: product.title, size });
                if (twin) {
                    blockedDuplicates++;
                    results.push({
                        sku_key: skuKey,
                        product_name: product.title,
                        size: size,
                        existing_sku_key: twin.row.sku_key,
                        duplicate_rows: twin.all.map(r => r.sku_key),
                        action: 'skipped_duplicate'
                    });
                    continue;
                }

                // Determine category from product type or tags
                let category = null;
                const productType = (product.product_type || '').toUpperCase();
                if (productType.includes('SWEAT') || productType.includes('HOODIE')) {
                    category = 'SWEAT';
                } else if (productType.includes('T-SHIRT') || productType.includes('TEE')) {
                    category = 'T-SHIRT';
                } else if (productType.includes('PANT') || productType.includes('SHORT') || productType.includes('LOWER')) {
                    category = 'LOWER';
                } else if (productType.includes('BUNDLE') || productType.includes('SET')) {
                    category = 'BUNDLE';
                }

                // Insert new product into manual_inventory with zero quantity.
                // Reorder point comes from the product/size default, not 0.
                const newReorderLevel = reorderDefaults.defaultReorderLevel(reorderIndex, { productName: product.title, size });
                await dbAdapter.query(
                    `INSERT INTO manual_inventory (product_name, category, size, sku_key, quantity, reorder_level, updated_at)
                     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
                    [product.title, category, size, skuKey, 0, newReorderLevel, timestamp]
                );

                // Log the sync as an adjustment
                await dbAdapter.query(
                    `INSERT INTO inventory_adjustments 
                     (sku_key, product_name, size, adjustment_type, quantity_change, quantity_before, quantity_after, reference, notes, performed_by, created_at)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
                    [skuKey, product.title, size, 'sync', 0, 0, 0, 'shopify_sync', `Imported from Shopify catalog`, 'system', timestamp]
                );

                results.push({
                    sku_key: skuKey,
                    product_name: product.title,
                    size: size,
                    category: category,
                    inventory: variant.inventory || 0,
                    action: 'added'
                });
                added++;
            }
        }

        // Invalidate inventory cache
        const { invalidateCache } = require('../utils/cache');
        invalidateCache();

        res.json({
            success: true,
            message: `Synced ${added} new product(s) from Shopify (${skipped} already existed)`,
            added: added,
            skipped: skipped,
            // Shopify variants whose name+size is already tracked under another key
            blocked_duplicates: blockedDuplicates,
            total_products: catalog.length,
            items: results
        });
    } catch (error) {
        console.error('Shopify sync error:', error);
        res.status(500).json({ success: false, error: 'Failed to sync from Shopify: ' + error.message });
    }
});

// ── SHOPIFY ⇄ STOCK ROOM two-way sync workbench ──
// Pull: Shopify-side bulk edits land here (adds + quantity alignment) via
// batched SQL. Push: hub quantities (or Bulk In/Out projected targets) are
// written to Shopify through a rate-limited background job the UI polls for
// progress.

// Shared by bulk-in/bulk-out when sync_shopify is requested. Never throws —
// a Shopify mirror failure must not fail the local bulk operation.
async function queueBulkShopifyPush(deltas, reference, performedBy) {
    try {
        const sync = require('../services/shopifyInventorySync');
        const shopifyService = require('../services/shopifyService');
        const active = sync.getActivePushJob();
        if (active) return { queued: false, alreadyRunning: true, jobId: active.id };
        // Don't queue a job that is guaranteed to be refused by Shopify
        const readiness = await sync.getPushReadiness(shopifyService);
        if (!readiness.pushEnabled) {
            return { queued: false, scopeMissing: true, missingScopes: readiness.missingScopes, error: readiness.message };
        }
        const catalog = await shopifyService.getProductCatalog(false);
        const { job, unmatched, duplicates } = await sync.startDeltaPushJob({
            client: shopifyService, db: dbAdapter, catalog, deltas,
            reference: `${reference}_shopify_push`, performedBy,
        });
        // Which picks the mirror could not write, named — the hub-side totals are
        // already committed by the time this returns, so silence here is how a
        // storefront quantity drifts without anyone noticing.
        return { queued: job.total > 0, jobId: job.id, total: job.total, unmatched, duplicates };
    } catch (e) {
        console.error('[Bulk Shopify push] queue failed:', e.message);
        return { queued: false, error: e.message };
    }
}

// POST /api/admin/inventory/shopify-match-check
// Bulk In/Out asks this while the "also set Shopify stock" toggle is on, so the
// operator can see per pick whether the SKU has a live listing to write to.
// Without it a move on a retired or renamed product reads as a successful
// Shopify update and quietly is not. Read-only; the catalog comes from the
// service's 10-minute cache, so this never triggers a fresh crawl per pick.
router.post('/inventory/shopify-match-check', verifyToken, async (req, res) => {
    try {
        const sync = require('../services/shopifyInventorySync');
        const shopifyService = require('../services/shopifyService');
        const items = Array.isArray(req.body?.items) ? req.body.items : [];
        if (!items.length) return res.json({ success: true, checked: 0, matched: {}, unmatched: [] });

        let catalog = [];
        try {
            catalog = await shopifyService.getProductCatalog(false);
        } catch (e) {
            // No catalog read is not "nothing is listed": say so and let the
            // operator decide, rather than flagging every pick as broken.
            return res.json({
                success: true, catalog_available: false, reason: e.message,
                checked: items.length, matched: {}, unmatched: [],
            });
        }

        const index = sync.indexCatalog(catalog);
        const matched = {};
        const unmatched = [];
        for (const it of items) {
            if (!it || !it.sku_key) continue;
            const m = sync.matchHubRow(index, { sku_key: it.sku_key, product_name: it.product_name, size: it.size });
            if (!m || !m.entry.variant.inventory_item_id) { unmatched.push(it.sku_key); continue; }
            matched[it.sku_key] = {
                via: m.via,
                variant_id: m.entry.variant.id,
                product_id: m.entry.product.id,
                shopify_qty: Number(m.entry.variant.inventory) || 0,
                shopify_title: m.entry.product.title,
                variant_title: m.entry.variant.title,
            };
        }
        res.json({
            success: true, catalog_available: true, catalog_products: catalog.length,
            checked: items.length, matched, unmatched,
        });
    } catch (error) {
        console.error('Shopify match check error:', error);
        res.status(500).json({ success: false, error: 'Failed to check Shopify matches: ' + error.message });
    }
});

// GET /api/admin/inventory/shopify-sync/scopes - what may this app actually write?
// ?force=1 re-probes past the 60s cache — use it right after granting a scope in
// the Shopify admin to confirm the grant landed before running a push again.
router.get('/inventory/shopify-sync/scopes', verifyToken, async (req, res) => {
    try {
        const sync = require('../services/shopifyInventorySync');
        const shopifyService = require('../services/shopifyService');
        const force = req.query.force === '1' || req.query.force === 'true';
        const scopes = await shopifyService.getAppScopes(force);
        const readiness = sync.evaluatePushReadiness(scopes);
        res.json({
            success: true, pushReadiness: readiness,
            canReadInventory: !Array.isArray(scopes) || scopes.includes('read_inventory'),
            requiredScopes: sync.REQUIRED_PUSH_SCOPES,
        });
    } catch (error) {
        console.error('Shopify scopes probe error:', error);
        res.status(500).json({ success: false, error: 'Failed to probe Shopify scopes: ' + error.message });
    }
});

// POST /api/admin/inventory/shopify-sync/plan - read-only comparison preview
router.post('/inventory/shopify-sync/plan', verifyToken, async (req, res) => {
    try {
        const direction = req.body?.direction === 'push' ? 'push' : 'pull';
        const mode = ['match', 'fill_zero', 'new_only'].includes(req.body?.mode) ? req.body.mode : 'match';
        const force = req.body?.force === true;
        let planWarning = null;
        let totalsSource = null;
        const sync = require('../services/shopifyInventorySync');
        const shopifyService = require('../services/shopifyService');

        const catalog = await shopifyService.getProductCatalog(force);
        if (!catalog || catalog.length === 0) {
            return res.status(400).json({ success: false, error: 'Shopify catalog is empty — check Shopify credentials' });
        }
        const hubRows = await dbAdapter.query('SELECT product_name, category, size, sku_key, quantity, reorder_level, updated_at FROM manual_inventory');

        let plan;
        if (direction === 'push') {
            // Real Shopify-side totals from InventoryLevel (not the 10-min cache) so
            // the preview deltas match what the push will start from
            const index = sync.indexCatalog(catalog);
            const iids = [...index.byKey.values()].map(e => e.variant.inventory_item_id).filter(Boolean);
            let totals = new Map();
            totalsSource = 'shopify_levels';
            try {
                totals = (await shopifyService.getInventoryLevels(iids)).totals;
            } catch (e) {
                // Catalog cache is 10 minutes old and only approximates Shopify;
                // say so, because the deltas shown here drive what gets pushed.
                totalsSource = 'catalog_cache';
                planWarning = `Live Shopify stock levels could not be read (${e.message}). Deltas use the 10-minute catalog cache.`;
                console.warn('[ShopifySync] level read failed, falling back to catalog cache:', e.message);
            }
            const sinceMs = await lastPushWroteAt();
            plan = sync.buildPushPlan(catalog, hubRows, totals, { sinceMs });
            // The UI explains an empty preselection differently depending on whether
            // a push has ever happened at all.
            plan.pushWindow = { sinceIso: sinceMs ? new Date(sinceMs).toISOString() : null };
            // Tell the UI up front whether a push could even be written, so the
            // Start button explains itself instead of failing 230 SKUs later.
            plan.pushReadiness = await sync.getPushReadiness(shopifyService);
        } else {
            plan = sync.buildPullPlan(catalog, hubRows, { mode });
        }
        res.json({ success: true, plan, warning: planWarning || undefined, totalsSource });
    } catch (error) {
        console.error('Shopify sync plan error:', error);
        res.status(500).json({ success: false, error: 'Failed to build sync plan: ' + error.message });
    }
});

// When the last push actually wrote something. Hub rows edited after that are
// "my changes", which is what the workbench preselects for a push — preselecting
// every difference instead once overwrote 134 live SKUs on Shopify.
async function lastPushWroteAt() {
    try {
        // started_at, not finished_at: an edit made while a push was running is
        // still unsent, and a push takes minutes.
        const [row] = await dbAdapter.query(
            `SELECT COALESCE(started_at, finished_at, created_at) AS at
               FROM shopify_inventory_sync_runs
              WHERE direction IN ('push', 'push_delta') AND skus_applied > 0
              ORDER BY id DESC LIMIT 1`);
        const at = row && row.at ? Date.parse(row.at) : 0;
        return Number.isFinite(at) ? at : 0;
    } catch (e) {
        return 0; // no history table / no previous push → no recency hints
    }
}

// POST /api/admin/inventory/shopify-sync/pull/apply - apply selected pull rows
router.post('/inventory/shopify-sync/pull/apply', verifyToken, async (req, res) => {
    try {
        const rows = req.body?.rows;
        if (!Array.isArray(rows) || rows.length === 0) {
            return res.status(400).json({ success: false, error: 'rows array is required' });
        }
        if (rows.length > 2000) {
            return res.status(400).json({ success: false, error: 'Too many rows in one apply (max 2000) — trim the selection' });
        }
        const sync = require('../services/shopifyInventorySync');
        const result = await sync.applyPullPlan(dbAdapter, rows, {
            performedBy: req.admin?.username || 'hub_operator',
            reference: req.body?.reference || 'shopify_pull',
        });
        invalidateCache();

        // fire-and-forget run audit row; the pull itself is already committed
        const timestamp = new Date().toISOString();
        dbAdapter.query(
            `INSERT INTO shopify_inventory_sync_runs
                (direction, mode, status, skus_total, skus_applied, skus_failed, units_delta, detail, reference, performed_by, started_at, finished_at, created_at)
             VALUES ('pull', $1, 'done', $2, $3, $4, $5, $6, $7, $8, $9, $9, $9)`,
            [req.body?.mode || 'match', rows.length, result.added + result.updated, result.failures.length,
             result.unitsDelta, JSON.stringify(result.failures.slice(0, 100)),
             req.body?.reference || 'shopify_pull', req.admin?.username || 'hub_operator', timestamp]
        ).catch(e => console.warn('[ShopifySync] pull run persist failed:', e.message));

        res.json({ success: true, ...result, timestamp });
    } catch (error) {
        console.error('Shopify pull apply error:', error);
        res.status(500).json({ success: false, error: 'Failed to apply Shopify pull: ' + error.message });
    }
});

// POST /api/admin/inventory/shopify-sync/push/start - queue a background push job
router.post('/inventory/shopify-sync/push/start', verifyToken, async (req, res) => {
    try {
        const sync = require('../services/shopifyInventorySync');
        const shopifyService = require('../services/shopifyService');
        const active = sync.getActivePushJob();
        if (active) {
            return res.status(409).json({
                success: false, error: 'A Shopify push is already running', jobId: active.id,
                progress: sync.jobSnapshot(active),
            });
        }
        // Preflight the write scope: without it every SKU answers the same 403,
        // so refuse before creating a job whose only output would be failures.
        const readiness = await sync.getPushReadiness(shopifyService);
        if (!readiness.pushEnabled) {
            return res.status(403).json({
                success: false, code: 'shopify_scope_missing', jobId: null,
                error: readiness.message, missingScopes: readiness.missingScopes,
                fixSteps: readiness.fixSteps, pushReadiness: readiness,
            });
        }
        const catalog = await shopifyService.getProductCatalog(req.body?.force === true);
        if (!catalog || catalog.length === 0) {
            return res.status(400).json({ success: false, error: 'Shopify catalog is empty — check Shopify credentials' });
        }
        const skuKeys = Array.isArray(req.body?.sku_keys) && req.body.sku_keys.length ? req.body.sku_keys : null;
        const hubRows = skuKeys
            ? await dbAdapter.query('SELECT product_name, size, sku_key, quantity FROM manual_inventory WHERE sku_key = ANY($1::text[])', [skuKeys])
            : await dbAdapter.query('SELECT product_name, size, sku_key, quantity FROM manual_inventory');
        // Work out against live levels what this push would do to the storefront
        // before writing anything. An absolute push sets Shopify to the hub value,
        // so a hub row sitting at 0 clears a SKU that has real stock behind it —
        // that has to be confirmed, never a side effect of "select all".
        const prepared = await sync.planAbsolutePush({
            client: shopifyService, catalog, hubRows, selectedSkuKeys: skuKeys,
        });
        const impact = prepared.impact;
        if ((impact.units_removed > 0 || impact.will_clear > 0) && req.body?.acknowledgeRemoval !== true) {
            return res.status(400).json({
                success: false, code: 'shopify_push_needs_ack', jobId: null, impact,
                error: `This push takes ${impact.units_removed} unit(s) off Shopify across ${impact.skus_down} SKU(s)`
                    + (impact.will_clear ? ` and clears ${impact.will_clear} of them completely, because the hub holds 0 for them` : '')
                    + '. Nothing has been written yet.',
            });
        }
        const { job, unmatched, duplicates } = await sync.startAbsolutePushJob({
            client: shopifyService, db: dbAdapter, catalog, hubRows,
            selectedSkuKeys: skuKeys,
            reference: req.body?.reference || 'shopify_push',
            performedBy: req.admin?.username || 'hub_operator',
            preplan: prepared,
        });
        res.json({
            success: true, jobId: job.id, total: job.total, skippedEqual: job.skipped,
            unchanged: impact.unchanged, impact, unmatched, duplicates, status: job.status,
        });
    } catch (error) {
        console.error('Shopify push start error:', error);
        res.status(500).json({ success: false, error: 'Failed to start Shopify push: ' + error.message });
    }
});

// GET /api/admin/inventory/shopify-sync/jobs/:id - job progress for polling
router.get('/inventory/shopify-sync/jobs/:id', verifyToken, async (req, res) => {
    const sync = require('../services/shopifyInventorySync');
    const job = sync.getJob(req.params.id);
    if (!job) return res.status(404).json({ success: false, error: 'Job not found (it may have been pruned after completion)' });
    res.json({ success: true, job: sync.jobSnapshot(job) });
});

// POST /api/admin/inventory/shopify-sync/jobs/:id/cancel
router.post('/inventory/shopify-sync/jobs/:id/cancel', verifyToken, async (req, res) => {
    const sync = require('../services/shopifyInventorySync');
    const job = sync.cancelJob(req.params.id);
    if (!job) return res.status(404).json({ success: false, error: 'Running job not found' });
    res.json({ success: true, message: 'Cancellation requested — finishes the current SKU then stops' });
});

// GET /api/admin/inventory/shopify-sync/runs - sync history
router.get('/inventory/shopify-sync/runs', verifyToken, async (req, res) => {
    try {
        const limit = Math.min(parseInt(req.query.limit) || 20, 100);
        const runs = await dbAdapter.query(
            'SELECT id, direction, mode, status, skus_total, skus_applied, skus_failed, units_delta, reference, performed_by, started_at, finished_at FROM shopify_inventory_sync_runs ORDER BY id DESC LIMIT $1',
            [limit]
        );
        res.json({ success: true, runs });
    } catch (error) {
        console.error('Shopify sync runs error:', error);
        res.status(500).json({ success: false, error: 'Failed to fetch sync history' });
    }
});

// POST /api/admin/inventory/sync - Sync inventory from sheet data (set absolute quantities)
// This replaces existing quantities with the provided values and logs as 'sync' adjustment
router.post('/inventory/sync', verifyToken, async (req, res) => {
    try {
        const { items, reference, notes, performed_by, dry_run } = req.body;
        
        if (!items || !Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ success: false, error: 'items array is required' });
        }

        const results = [];
        const mismatches = [];
        const missing_in_hub = [];
        const timestamp = new Date().toISOString();

        // First pass: validate and collect existing SKUs
        const existingSkus = await dbAdapter.query('SELECT sku_key, product_name, size, quantity, reorder_level, updated_at FROM manual_inventory');
        const reorderDefaults = require('../services/reorderDefaults');
        const reorderIndex = reorderDefaults.buildReorderIndex(existingSkus);
        const existingSkuSet = new Set(existingSkus.map(r => r.sku_key));
        const incomingSkuSet = new Set(items.map(i => i.sku_key));
        // name+size index of the whole hub, so a key miss can be redirected onto the
        // row that already tracks the shirt instead of growing another one.
        const dupGuard = require('../services/inventoryDupGuard');
        const twinIndex = dupGuard.buildTwinIndex(existingSkus);

        // Check for SKUs in hub but not in sheet
        for (const sku of existingSkuSet) {
            if (!incomingSkuSet.has(sku)) {
                mismatches.push({ sku_key: sku, issue: 'present_in_hub_missing_in_sheet' });
            }
        }

        for (const item of items) {
            const { sku_key, product_name, size, quantity, category, reorder_level } = item;
            
            if (!sku_key || !product_name || !size || typeof quantity !== 'number') {
                mismatches.push({ item, issue: 'invalid_data' });
                continue;
            }

            const current = await dbAdapter.query(
                'SELECT * FROM manual_inventory WHERE sku_key = $1',
                [sku_key]
            );
            
            // A key miss is not a new product. If another row already claims this
            // name+size and is the one still being written, the count belongs there —
            // writing sheet figures onto stale keys is what split stock across twins.
            const self = current[0] || null;
            const twin = dupGuard.findTwin(twinIndex, product_name, size);
            const candidates = (twin ? twin.all : [])
                .filter(r => !self || String(r.sku_key) !== String(self.sku_key));
            if (self) candidates.push(self);
            const targetRow = candidates.length ? dupGuard.pickSurvivor(candidates) : null;
            const targetKey = targetRow ? targetRow.sku_key : sku_key;
            const redirectedFrom = targetRow && String(targetRow.sku_key) !== String(sku_key) ? sku_key : null;

            const quantityBefore = targetRow ? (targetRow.quantity || 0) : 0;
            const quantityAfter = quantity;
            const change = quantityAfter - quantityBefore;

            if (!dry_run) {
                if (targetRow) {
                    // A sheet row without a REORDER value must not wipe the stored point
                    // back to 0 — pass NULL so COALESCE keeps the current threshold.
                    await dbAdapter.query(
                        'UPDATE manual_inventory SET quantity = $1, category = COALESCE($2, category), reorder_level = COALESCE($3, reorder_level), updated_at = $4 WHERE sku_key = $5',
                        [quantityAfter, category || null, Number(reorder_level) > 0 ? Math.round(Number(reorder_level)) : null, timestamp, targetKey]
                    );
                } else {
                    const newReorderLevel = Number(reorder_level) > 0
                        ? Math.round(Number(reorder_level))
                        : reorderDefaults.defaultReorderLevel(reorderIndex, { productName: product_name, size });
                    await dbAdapter.query(
                        `INSERT INTO manual_inventory (product_name, category, size, sku_key, quantity, reorder_level, updated_at)
                         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
                        [product_name, category || null, size, sku_key, quantityAfter, newReorderLevel, timestamp]
                    );
                    missing_in_hub.push({ sku_key, product_name, size, quantity: quantityAfter });
                }

                // Log the sync adjustment
                await dbAdapter.query(
                    `INSERT INTO inventory_adjustments 
                     (sku_key, product_name, size, adjustment_type, quantity_change, quantity_before, quantity_after, reference, notes, performed_by, created_at)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
                    [targetKey, product_name, size, 'sync', change, quantityBefore, quantityAfter, reference || 'sheet_sync', notes || null, performed_by || 'admin', timestamp]
                );
            }

            results.push({
                sku_key: targetKey,
                product_name,
                size,
                quantity_before: quantityBefore,
                quantity_after: quantityAfter,
                change,
                ...(redirectedFrom ? { redirected_from: redirectedFrom, duplicate_rows: candidates.map(r => r.sku_key) } : {})
            });
        }

        if (!dry_run) {
            const { invalidateCache } = require('../utils/cache');
            invalidateCache();
        }

        res.json({
            success: true,
            dry_run: !!dry_run,
            message: dry_run 
                ? `Dry run: ${results.length} SKU(s) would be synced` 
                : `Sync completed for ${results.length} SKU(s)`,
            processed: results.length,
            redirected: results.filter(r => r.redirected_from)
                .map(r => ({ from: r.redirected_from, to: r.sku_key, duplicates: r.duplicate_rows })),
            items: results,
            mismatches,
            missing_in_hub,
            summary: {
                total_synced: results.length,
                new_skus: missing_in_hub.length,
                mismatches: mismatches.length,
                total_quantity_change: results.reduce((sum, r) => sum + r.change, 0)
            },
            reference: reference || 'sheet_sync',
            timestamp
        });
    } catch (error) {
        console.error('Inventory sync error:', error);
        res.status(500).json({ success: false, error: 'Failed to sync inventory' });
    }
});

// GET /api/admin/inventory/adjustments - Get inventory adjustment history
router.get('/inventory/adjustments', verifyToken, async (req, res) => {
    try {
        const { sku_key, type, limit, offset } = req.query;
        let sql = 'SELECT * FROM inventory_adjustments';
        const conditions = [];
        const params = [];
        let paramIdx = 1;

        if (sku_key) {
            conditions.push(`sku_key = $${paramIdx++}`);
            params.push(sku_key);
        }
        if (type) {
            conditions.push(`adjustment_type = $${paramIdx++}`);
            params.push(type);
        }

        if (conditions.length > 0) {
            sql += ' WHERE ' + conditions.join(' AND ');
        }
        sql += ' ORDER BY created_at DESC';
        
        const lim = Math.min(parseInt(limit) || 100, 500);
        const off = parseInt(offset) || 0;
        sql += ` LIMIT $${paramIdx++} OFFSET $${paramIdx++}`;
        params.push(lim, off);

        const adjustments = await dbAdapter.query(sql, params);
        
        // Get total count
        let countSql = 'SELECT COUNT(*) as total FROM inventory_adjustments';
        const countConditions = [];
        const countParams = [];
        let countIdx = 1;
        if (sku_key) {
            countConditions.push(`sku_key = $${countIdx++}`);
            countParams.push(sku_key);
        }
        if (type) {
            countConditions.push(`adjustment_type = $${countIdx++}`);
            countParams.push(type);
        }
        if (countConditions.length > 0) {
            countSql += ' WHERE ' + countConditions.join(' AND ');
        }
        const countResult = await dbAdapter.query(countSql, countParams);

        res.json({
            success: true,
            adjustments,
            pagination: {
                total: countResult[0]?.total || 0,
                limit: lim,
                offset: off
            }
        });
    } catch (error) {
        console.error('Adjustments fetch error:', error);
        res.status(500).json({ success: false, error: 'Failed to fetch adjustment history' });
    }
});

// ==========================================
// DATE-WISE INVENTORY MOVEMENTS
// Returns per-SKU inventory IN and OUT for a
// specific date or date range. Combines manual
// adjustments (inventory_adjustments) with
// order-derived movements (delivered = OUT,
// RTO/returns = IN, exchanges split both ways).
// ==========================================
router.get('/inventory/movements', verifyToken, async (req, res) => {
    try {
        const { from, to } = req.query;
        if (!from) return res.status(400).json({ success: false, error: 'from date is required (YYYY-MM-DD)' });

        const fromDate = new Date(from);
        const toDate = to ? new Date(to) : new Date(from);
        if (isNaN(fromDate.getTime()) || isNaN(toDate.getTime())) {
            return res.status(400).json({ success: false, error: 'Invalid date format — use YYYY-MM-DD' });
        }
        // Normalize: from = start of day, to = end of day
        const fromIso = fromDate.toISOString();
        const toEndIso = new Date(toDate.getFullYear(), toDate.getMonth(), toDate.getDate(), 23, 59, 59, 999).toISOString();

        // Cache key based on date range
        const cacheKey = `movements:${fromIso}:${toEndIso}`;
        const { caches } = require('../utils/cache');
        
        const cachedResult = await caches.inventory.getOrLoad(cacheKey, async () => {
            const { extractItemSize } = require('../utils/orderItems');
            const shopifyService = require('../services/shopifyService');
            const catalog = await shopifyService.getProductCatalog(false);

            // Build variant resolution indexes (same logic as /inventory endpoint)
            const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
            const skuIndex = new Map();
            const titleIndex = new Map();
            const variantById = new Map();
            for (const p of catalog) {
                titleIndex.set(norm(p.title), p);
                for (const v of (p.variants || [])) {
                    if (v.sku) skuIndex.set(norm(v.sku), { p, v });
                    variantById.set(String(v.id), { p, v });
                }
            }
            // Human-confirmed alias mappings (see /inventory endpoint)
            let aliasIndex = new Map();
            try {
                const aliasRows = await dbAdapter.query(`SELECT raw_name, raw_size, variant_id FROM inventory_name_aliases`);
                for (const a of aliasRows) {
                    aliasIndex.set(`${norm(a.raw_name)}|${norm(a.raw_size)}`, String(a.variant_id));
                }
            } catch (_) { /* table not migrated yet */ }
        const resolveItem = (item) => {
            if (!item || typeof item !== 'object') return null;

            // Strategy 0: human-confirmed alias mapping (highest priority)
            const aliasVariantId = aliasIndex.get(
                `${norm(item.title || item.product_name || item.name)}|${norm(extractItemSize(item))}`);
            const aliasHit = aliasVariantId ? variantById.get(aliasVariantId) : null;
            if (aliasHit) return aliasHit;

            const sku = norm(item.sku);
            if (sku && skuIndex.has(sku)) return skuIndex.get(sku);
            const title = norm(item.title || item.product_name || item.name);
            if (!title) return null;
            let product = titleIndex.get(title) || null;
            if (!product) {
                for (const [pTitle, p] of titleIndex) {
                    if (!pTitle) continue;
                    if (title.startsWith(pTitle) || pTitle.startsWith(title)) { product = p; break; }
                }
            }
            if (!product) return null;
            const variants = product.variants || [];
            if (variants.length === 1) return { p: product, v: variants[0] };
            const size = norm(extractItemSize(item));
            if (size) {
                const hit = variants.find(v => norm(v.title) && norm(v.title).split(' ').includes(size));
                if (hit) return { p: product, v: hit };
            }
            return { p: product, v: null };
        };
        const parseItems = (raw) => {
            if (!raw) return [];
            try { const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw; return Array.isArray(parsed) ? parsed : []; } catch (_) { return []; }
        };

        // Aggregate per SKU: variantKey -> { sku, product, color, size, in: {delivered, rto, returns, exchange_out, manual_out}, out: {...} }
        const movements = new Map();
        const ensureMov = (key, sku, product, color, size) => {
            if (!movements.has(key)) {
                movements.set(key, { sku, product, color, size, qty_in: 0, qty_out: 0, in_breakdown: { rto: 0, returns: 0, exchange_in: 0, manual_in: 0 }, out_breakdown: { delivered: 0, exchange_out: 0, manual_out: 0 } });
            }
            return movements.get(key);
        };

        // 1) Manual adjustments (inventory_adjustments table)
        const adjRows = await dbAdapter.query(
            `SELECT sku_key, product_name, size, adjustment_type, quantity_change, created_at
             FROM inventory_adjustments
             WHERE created_at >= $1 AND created_at <= $2
             ORDER BY created_at DESC`,
            [fromIso, toEndIso]
        );
        for (const row of adjRows) {
            const key = norm(row.sku_key);
            const m = ensureMov(key, row.sku_key, row.product_name, '', row.size || '');
            const qty = Math.abs(parseInt(row.quantity_change, 10) || 0);
            if (row.adjustment_type === 'stock_in') { m.qty_in += qty; m.in_breakdown.manual_in += qty; }
            else if (row.adjustment_type === 'stock_out') { m.qty_out += qty; m.out_breakdown.manual_out += qty; }
        }

        // 2) Order-derived movements: delivered (OUT), RTO (IN), returns (IN), exchanges (IN/OUT)
        //    + external returns server (Shopify portal submissions)
        const windowDays = Math.max(1, Math.ceil((toDate - fromDate) / 86400000) + 1);
        const [deliveredRows, rtoRows, returnRows, exchangeRows, rsPipeline] = await Promise.all([
            dbAdapter.query(`
                SELECT s.items_json FROM store_shoppers s
                INNER JOIN orders o ON o.order_id = s.order_id
                WHERE s.items_json IS NOT NULL AND o.status = 'delivered'
                  AND COALESCE(o.delivered_at, s.updated_at) >= $1 AND COALESCE(o.delivered_at, s.updated_at) <= $2
            `, [fromIso, toEndIso]),
            dbAdapter.query(`
                SELECT s.items_json FROM store_shoppers s
                LEFT JOIN orders o ON o.order_id = s.order_id
                WHERE s.items_json IS NOT NULL
                  AND (s.status = 'rto' OR o.status = 'rto')
                  AND s.updated_at >= $1 AND s.updated_at <= $2
            `, [fromIso, toEndIso]),
            dbAdapter.query(`
                SELECT items FROM returns
                WHERE status IN ('pending_approval','initiated','approved','pickup_scheduled','completed')
                  AND updated_at >= $1 AND updated_at <= $2
            `, [fromIso, toEndIso]),
            dbAdapter.query(`
                SELECT old_items, new_items FROM exchanges
                WHERE status IN ('pending_approval','initiated','pickup_scheduled','completed')
                  AND updated_at >= $1 AND updated_at <= $2
            `, [fromIso, toEndIso]),
            fetchReturnsServerPipeline(windowDays),
        ]);

        // Delivered = stock OUT
        for (const row of deliveredRows) {
            for (const item of parseItems(row.items_json)) {
                const qty = Math.max(1, parseInt(item.quantity ?? item.qty, 10) || 1);
                const resolved = resolveItem(item);
                if (resolved && resolved.v) {
                    const vKey = `${resolved.p.id}:${resolved.v.id}`;
                    const parts = String(resolved.v.title || '').split('/').map(x => x.trim()).filter(Boolean);
                    const color = parts[0] || '';
                    const size = parts.slice(1).join(' / ') || '';
                    const displayName = resolved.v.title ? `${resolved.p.title} — ${resolved.v.title}` : resolved.p.title;
                    const sku = resolved.v.sku || `${resolved.p.title}-${resolved.v.title}`.replace(/[^a-zA-Z0-9]/g, '-').replace(/-+/g, '-').slice(0, 40);
                    const m = ensureMov(vKey, sku, displayName, color, size);
                    m.qty_out += qty; m.out_breakdown.delivered += qty;
                }
            }
        }
        // RTO = stock IN (coming back)
        for (const row of rtoRows) {
            for (const item of parseItems(row.items_json)) {
                const qty = Math.max(1, parseInt(item.quantity ?? item.qty, 10) || 1);
                const resolved = resolveItem(item);
                if (resolved && resolved.v) {
                    const vKey = `${resolved.p.id}:${resolved.v.id}`;
                    const parts = String(resolved.v.title || '').split('/').map(x => x.trim()).filter(Boolean);
                    const color = parts[0] || '';
                    const size = parts.slice(1).join(' / ') || '';
                    const displayName = resolved.v.title ? `${resolved.p.title} — ${resolved.v.title}` : resolved.p.title;
                    const sku = resolved.v.sku || `${resolved.p.title}-${resolved.v.title}`.replace(/[^a-zA-Z0-9]/g, '-').replace(/-+/g, '-').slice(0, 40);
                    const m = ensureMov(vKey, sku, displayName, color, size);
                    m.qty_in += qty; m.in_breakdown.rto += qty;
                }
            }
        }
        // Returns = stock IN
        for (const row of returnRows) {
            for (const item of parseItems(row.items)) {
                const qty = Math.max(1, parseInt(item.quantity ?? item.qty, 10) || 1);
                const resolved = resolveItem(item);
                if (resolved && resolved.v) {
                    const vKey = `${resolved.p.id}:${resolved.v.id}`;
                    const parts = String(resolved.v.title || '').split('/').map(x => x.trim()).filter(Boolean);
                    const color = parts[0] || '';
                    const size = parts.slice(1).join(' / ') || '';
                    const displayName = resolved.v.title ? `${resolved.p.title} — ${resolved.v.title}` : resolved.p.title;
                    const sku = resolved.v.sku || `${resolved.p.title}-${resolved.v.title}`.replace(/[^a-zA-Z0-9]/g, '-').replace(/-+/g, '-').slice(0, 40);
                    const m = ensureMov(vKey, sku, displayName, color, size);
                    m.qty_in += qty; m.in_breakdown.returns += qty;
                }
            }
        }
        // Exchanges: old_items = IN, new_items = OUT
        for (const row of exchangeRows) {
            for (const item of parseItems(row.old_items)) {
                const qty = Math.max(1, parseInt(item.quantity ?? item.qty, 10) || 1);
                const resolved = resolveItem(item);
                if (resolved && resolved.v) {
                    const vKey = `${resolved.p.id}:${resolved.v.id}`;
                    const parts = String(resolved.v.title || '').split('/').map(x => x.trim()).filter(Boolean);
                    const color = parts[0] || '';
                    const size = parts.slice(1).join(' / ') || '';
                    const displayName = resolved.v.title ? `${resolved.p.title} — ${resolved.v.title}` : resolved.p.title;
                    const sku = resolved.v.sku || `${resolved.p.title}-${resolved.v.title}`.replace(/[^a-zA-Z0-9]/g, '-').replace(/-+/g, '-').slice(0, 40);
                    const m = ensureMov(vKey, sku, displayName, color, size);
                    m.qty_in += qty; m.in_breakdown.exchange_in += qty;
                }
            }
            for (const item of parseItems(row.new_items)) {
                const qty = Math.max(1, parseInt(item.quantity ?? item.qty, 10) || 1);
                const resolved = resolveItem(item);
                if (resolved && resolved.v) {
                    const vKey = `${resolved.p.id}:${resolved.v.id}`;
                    const parts = String(resolved.v.title || '').split('/').map(x => x.trim()).filter(Boolean);
                    const color = parts[0] || '';
                    const size = parts.slice(1).join(' / ') || '';
                    const displayName = resolved.v.title ? `${resolved.p.title} — ${resolved.v.title}` : resolved.p.title;
                    const sku = resolved.v.sku || `${resolved.p.title}-${resolved.v.title}`.replace(/[^a-zA-Z0-9]/g, '-').replace(/-+/g, '-').slice(0, 40);
                    const m = ensureMov(vKey, sku, displayName, color, size);
                    m.qty_out += qty; m.out_breakdown.exchange_out += qty;
                }
            }
        }

        // 3) External returns server — Shopify portal return/exchange requests
        //    (separate system; no overlap with the local returns/exchanges tables)
        if (rsPipeline.connected && Array.isArray(rsPipeline.requests)) {
            for (const request of rsPipeline.requests) {
                const items = Array.isArray(request.items) ? request.items : [];
                if (items.length === 0) continue;
                // Filter by date range using request.created_at
                const reqDate = new Date(request.created_at);
                if (reqDate < fromDate || reqDate > toDate) continue;

                if (request.type === 'return') {
                    // Return = stock IN
                    for (const item of items) {
                        const qty = Math.max(1, parseInt(item.quantity, 10) || 1);
                        const resolved = resolveItem(item);
                        if (resolved && resolved.v) {
                            const vKey = `${resolved.p.id}:${resolved.v.id}`;
                            const parts = String(resolved.v.title || '').split('/').map(x => x.trim()).filter(Boolean);
                            const color = parts[0] || '';
                            const size = parts.slice(1).join(' / ') || '';
                            const displayName = resolved.v.title ? `${resolved.p.title} — ${resolved.v.title}` : resolved.p.title;
                            const sku = resolved.v.sku || `${resolved.p.title}-${resolved.v.title}`.replace(/[^a-zA-Z0-9]/g, '-').replace(/-+/g, '-').slice(0, 40);
                            const m = ensureMov(vKey, sku, displayName, color, size);
                            m.qty_in += qty; m.in_breakdown.returns += qty;
                        }
                    }
                } else if (request.type === 'exchange') {
                    // Exchange: old item comes back (IN), replacement goes out (OUT)
                    for (const item of items) {
                        const qty = Math.max(1, parseInt(item.quantity, 10) || 1);
                        // Old item = stock IN
                        const resolved = resolveItem(item);
                        if (resolved && resolved.v) {
                            const vKey = `${resolved.p.id}:${resolved.v.id}`;
                            const parts = String(resolved.v.title || '').split('/').map(x => x.trim()).filter(Boolean);
                            const color = parts[0] || '';
                            const size = parts.slice(1).join(' / ') || '';
                            const displayName = resolved.v.title ? `${resolved.p.title} — ${resolved.v.title}` : resolved.p.title;
                            const sku = resolved.v.sku || `${resolved.p.title}-${resolved.v.title}`.replace(/[^a-zA-Z0-9]/g, '-').replace(/-+/g, '-').slice(0, 40);
                            const m = ensureMov(vKey, sku, displayName, color, size);
                            m.qty_in += qty; m.in_breakdown.exchange_in += qty;
                        }
                        // Replacement item = stock OUT
                        if (item.replacementProductTitle || item.replacementSku || item.replacementVariant) {
                            const replItem = {
                                title: item.replacementProductTitle || item.name || '',
                                sku: item.replacementSku || '',
                                variant: item.replacementVariant || '',
                                quantity: item.quantity
                            };
                            const replResolved = resolveItem(replItem);
                            if (replResolved && replResolved.v) {
                                const rvKey = `${replResolved.p.id}:${replResolved.v.id}`;
                                const rparts = String(replResolved.v.title || '').split('/').map(x => x.trim()).filter(Boolean);
                                const rcolor = rparts[0] || '';
                                const rsize = rparts.slice(1).join(' / ') || '';
                                const rdisplayName = replResolved.v.title ? `${replResolved.p.title} — ${replResolved.v.title}` : replResolved.p.title;
                                const rsku = replResolved.v.sku || `${replResolved.p.title}-${replResolved.v.title}`.replace(/[^a-zA-Z0-9]/g, '-').replace(/-+/g, '-').slice(0, 40);
                                const m = ensureMov(rvKey, rsku, rdisplayName, rcolor, rsize);
                                m.qty_out += qty; m.out_breakdown.exchange_out += qty;
                            }
                        }
                    }
                }
            }
        }

        // Convert map to sorted array
        const result = Array.from(movements.values())
            .filter(m => m.qty_in > 0 || m.qty_out > 0)
            .sort((a, b) => (a.product + a.sku).localeCompare(b.product + b.sku));

        const totals = result.reduce((acc, m) => ({ in: acc.in + m.qty_in, out: acc.out + m.qty_out }), { in: 0, out: 0 });

        return {
            from: fromDate.toISOString().slice(0, 10),
            to: toDate.toISOString().slice(0, 10),
            movements: result,
            totals,
            sku_count: result.length
        };
        }, 120000); // 2 minute TTL
        
        res.json({
            success: true,
            ...cachedResult
        });
    } catch (error) {
        console.error('Inventory movements error:', error);
        res.status(500).json({ success: false, error: 'Failed to compute inventory movements' });
    }
});

// POST /api/admin/inventory/reconcile - Verify inventory matches expected values
router.post('/inventory/reconcile', verifyToken, async (req, res) => {
    try {
        const { expected_items } = req.body;
        
        if (!expected_items || !Array.isArray(expected_items)) {
            return res.status(400).json({ success: false, error: 'expected_items array is required' });
        }

        const currentInventory = await dbAdapter.query('SELECT * FROM manual_inventory ORDER BY sku_key');
        const currentMap = new Map(currentInventory.map(i => [i.sku_key, i]));
        
        const expectedMap = new Map(expected_items.map(i => [i.sku_key, i]));
        
        const matched = [];
        const mismatched = [];
        const missing_in_hub = [];
        const extra_in_hub = [];

        // Check each expected item against current inventory
        for (const expected of expected_items) {
            const current = currentMap.get(expected.sku_key);
            if (!current) {
                missing_in_hub.push({
                    sku_key: expected.sku_key,
                    product_name: expected.product_name,
                    size: expected.size,
                    expected_quantity: expected.quantity,
                    actual_quantity: 0
                });
            } else if (current.quantity !== expected.quantity) {
                mismatched.push({
                    sku_key: expected.sku_key,
                    product_name: expected.product_name || current.product_name,
                    size: expected.size || current.size,
                    expected_quantity: expected.quantity,
                    actual_quantity: current.quantity,
                    difference: expected.quantity - current.quantity
                });
            } else {
                matched.push({
                    sku_key: expected.sku_key,
                    product_name: current.product_name,
                    size: current.size,
                    quantity: current.quantity
                });
            }
        }

        // Check for items in hub that aren't in expected list
        for (const [skuKey, current] of currentMap) {
            if (!expectedMap.has(skuKey)) {
                extra_in_hub.push({
                    sku_key: skuKey,
                    product_name: current.product_name,
                    size: current.size,
                    quantity: current.quantity
                });
            }
        }

        const isReconciled = mismatched.length === 0 && missing_in_hub.length === 0;

        res.json({
            success: true,
            reconciled: isReconciled,
            summary: {
                total_expected: expected_items.length,
                matched: matched.length,
                mismatched: mismatched.length,
                missing_in_hub: missing_in_hub.length,
                extra_in_hub: extra_in_hub.length
            },
            matched,
            mismatched,
            missing_in_hub,
            extra_in_hub,
            timestamp: new Date().toISOString()
        });
    } catch (error) {
        console.error('Reconciliation error:', error);
        res.status(500).json({ success: false, error: 'Failed to reconcile inventory' });
    }
});

// ============================================================
// INSTAGRAM COMMENTS CENTER
// Comment records + automation actions (via igCommentService).
// Admin-only section (see ROUTE_PERMISSIONS in middleware/auth).
// ============================================================

// Stats for the Comments Center header (declared before /:id)
router.get('/ig-comments/stats', verifyToken, async (req, res) => {
    try {
        const stats = await igCommentService.getStats();
        res.json({ success: true, stats });
    } catch (error) {
        console.error('IG comment stats error:', error);
        res.status(500).json({ success: false, error: 'Failed to fetch comment stats' });
    }
});

// List comments with filters / search / pagination
router.get('/ig-comments', verifyToken, async (req, res) => {
    try {
        const { status, intent, media_id, search, date_from, date_to, page, limit } = req.query;
        const result = await igCommentService.listComments({
            status,
            intent,
            mediaId: media_id,
            search,
            dateFrom: date_from,
            dateTo: date_to,
            page,
            limit
        });
        res.json({
            success: true,
            comments: result.comments,
            meta: {
                total: result.total,
                page: result.page,
                limit: result.limit,
                has_more: result.page * result.limit < result.total
            }
        });
    } catch (error) {
        console.error('Error fetching IG comments:', error);
        res.status(500).json({ success: false, error: 'Failed to fetch comments' });
    }
});

// Single comment detail
router.get('/ig-comments/:id', verifyToken, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (isNaN(id)) return res.status(400).json({ success: false, error: 'Invalid comment ID' });

        const comment = await igCommentService.getCommentById(id);
        if (!comment) return res.status(404).json({ success: false, error: 'Comment not found' });
        res.json({ success: true, comment });
    } catch (error) {
        console.error('Error fetching IG comment:', error);
        res.status(500).json({ success: false, error: 'Failed to fetch comment' });
    }
});

// Public reply to the comment (visible on the post)
router.post('/ig-comments/:id/reply', verifyToken, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (isNaN(id)) return res.status(400).json({ success: false, error: 'Invalid comment ID' });

        const result = await igCommentService.adminPublicReply(id, req.body.text, req.admin?.username);
        if (!result.ok) {
            const status = result.error === 'not_found' ? 404
                : result.error === 'empty_reply' ? 400 : 502;
            return res.status(status).json({ success: false, error: result.error });
        }
        logOperatorActivity(req, 'ig_comment_public_reply', `Comment #${id}`);
        res.json({ success: true, replyId: result.replyId });
    } catch (error) {
        console.error('IG comment reply error:', error);
        res.status(500).json({ success: false, error: 'Failed to post reply' });
    }
});

// Private reply (DM) to the commenter
router.post('/ig-comments/:id/private-reply', verifyToken, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (isNaN(id)) return res.status(400).json({ success: false, error: 'Invalid comment ID' });

        const result = await igCommentService.adminPrivateReply(id, req.body.text, req.admin?.username);
        if (!result.ok) {
            const status = result.error === 'not_found' ? 404
                : result.error === 'empty_reply' ? 400 : 502;
            return res.status(status).json({ success: false, error: result.error });
        }
        logOperatorActivity(req, 'ig_comment_private_reply', `Comment #${id}`);
        res.json({ success: true, messageId: result.messageId });
    } catch (error) {
        console.error('IG comment private reply error:', error);
        res.status(500).json({ success: false, error: 'Failed to send private reply' });
    }
});

// Mark comment ignored
router.post('/ig-comments/:id/ignore', verifyToken, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (isNaN(id)) return res.status(400).json({ success: false, error: 'Invalid comment ID' });

        await igCommentService.ignoreComment(id);
        logOperatorActivity(req, 'ig_comment_ignore', `Comment #${id}`);
        res.json({ success: true });
    } catch (error) {
        console.error('IG comment ignore error:', error);
        res.status(500).json({ success: false, error: 'Failed to ignore comment' });
    }
});

// Mark comment as spam
router.post('/ig-comments/:id/spam', verifyToken, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (isNaN(id)) return res.status(400).json({ success: false, error: 'Invalid comment ID' });

        await igCommentService.markSpam(id);
        logOperatorActivity(req, 'ig_comment_spam', `Comment #${id}`);
        res.json({ success: true });
    } catch (error) {
        console.error('IG comment spam error:', error);
        res.status(500).json({ success: false, error: 'Failed to mark spam' });
    }
});

// Mark comment resolved
router.post('/ig-comments/:id/resolve', verifyToken, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (isNaN(id)) return res.status(400).json({ success: false, error: 'Invalid comment ID' });

        await igCommentService.resolveComment(id);
        logOperatorActivity(req, 'ig_comment_resolve', `Comment #${id}`);
        res.json({ success: true });
    } catch (error) {
        console.error('IG comment resolve error:', error);
        res.status(500).json({ success: false, error: 'Failed to resolve comment' });
    }
});

// Create a support ticket from the comment (duplicate-safe)
router.post('/ig-comments/:id/create-ticket', verifyToken, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (isNaN(id)) return res.status(400).json({ success: false, error: 'Invalid comment ID' });

        const result = await igCommentService.createTicket(id, req.admin?.username);
        if (!result.ok) {
            const status = result.error === 'not_found' ? 404 : 500;
            return res.status(status).json({ success: false, error: result.error });
        }
        logOperatorActivity(req, 'ig_comment_ticket', `Comment #${id} → ${result.ticketNumber || ''}`);
        res.json({
            success: true,
            ticketId: result.ticketId,
            ticketNumber: result.ticketNumber,
            existing: !!result.existing
        });
    } catch (error) {
        console.error('IG comment ticket error:', error);
        res.status(500).json({ success: false, error: 'Failed to create ticket' });
    }
});

// Open a DM conversation with the commenter
router.post('/ig-comments/:id/open-dm', verifyToken, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (isNaN(id)) return res.status(400).json({ success: false, error: 'Invalid comment ID' });

        const result = await igCommentService.openDM(id, req.body.text, req.admin?.username);
        if (!result.ok) {
            const status = result.error === 'not_found' ? 404 : 502;
            return res.status(status).json({ success: false, error: result.error });
        }
        logOperatorActivity(req, 'ig_comment_open_dm', `Comment #${id} via ${result.via}`);
        res.json({ success: true, via: result.via });
    } catch (error) {
        console.error('IG comment open DM error:', error);
        res.status(500).json({ success: false, error: 'Failed to open DM' });
    }
});

// ════════════════════════════════════════════════════════════════
// Widget Chats — sessions, conversations, analytics, settings
// ════════════════════════════════════════════════════════════════

// GET /api/admin/widget-chats/sessions — paginated session list
router.get('/widget-chats/sessions', verifyToken, async (req, res) => {
    try {
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 50));
        const offset = (page - 1) * limit;
        const { has_ticket, date_from, date_to, search } = req.query;

        let where = 'WHERE 1=1';
        const params = [];
        let pi = 1;

        if (has_ticket === '1' || has_ticket === 'true') { where += ` AND has_ticket = TRUE`; }
        else if (has_ticket === '0' || has_ticket === 'false') { where += ` AND has_ticket = FALSE`; }

        if (date_from) { where += ` AND created_at >= $${pi}`; params.push(date_from); pi++; }
        if (date_to) { where += ` AND created_at <= $${pi}`; params.push(date_to + ' 23:59:59'); pi++; }

        if (search) {
            where += ` AND (session_id ILIKE $${pi} OR ticket_number ILIKE $${pi})`;
            params.push(`%${search}%`);
            pi++;
        }

        const cacheKey = `wcsess:${page}:${limit}:${has_ticket || ''}:${date_from || ''}:${date_to || ''}:${search || ''}`;
        const cached = getCached(cacheKey);
        if (cached) return res.json(cached);

        const [countRows, sessions] = await Promise.all([
            dbAdapter.query(`SELECT COUNT(*) AS total FROM widget_chat_sessions ${where}`, params),
            dbAdapter.query(
                `SELECT session_id, message_count, has_ticket, ticket_id, ticket_number,
                        total_prompt_tokens, total_completion_tokens, total_cost_usd,
                        last_message_at, created_at, visitor_id
                 FROM widget_chat_sessions ${where}
                 ORDER BY created_at DESC
                 LIMIT $${pi} OFFSET $${pi + 1}`,
                [...params, limit, offset]
            )
        ]);

        const total = parseInt(countRows[0]?.total) || 0;
        const response = {
            success: true,
            sessions,
            meta: { total, page, limit, has_more: offset + limit < total }
        };
        setCache(cacheKey, response, 'queries', 2 * 60 * 1000);
        res.json(response);
    } catch (error) {
        console.error('widget-chats/sessions error:', error.message);
        res.status(500).json({ success: false, error: 'Failed to load widget chat sessions' });
    }
});

// GET /api/admin/widget-chats/session/:sessionId — full conversation
router.get('/widget-chats/session/:sessionId', verifyToken, async (req, res) => {
    try {
        const { sessionId } = req.params;
        const [session, messages] = await Promise.all([
            dbAdapter.query('SELECT * FROM widget_chat_sessions WHERE session_id = $1', [sessionId]),
            dbAdapter.query(
                'SELECT id, sender, content, model, prompt_tokens, completion_tokens, cost_usd, tool_calls, suggested_action, entities, rich_content, created_at FROM widget_chats WHERE session_id = $1 ORDER BY created_at ASC, id ASC',
                [sessionId]
            )
        ]);
        if (!session.length) return res.status(404).json({ success: false, error: 'Session not found' });
        res.json({ success: true, session: session[0], messages });
    } catch (error) {
        console.error('widget-chats/session error:', error.message);
        res.status(500).json({ success: false, error: 'Failed to load conversation' });
    }
});

// GET /api/admin/widget-chats/related/:visitorId — other sessions from same visitor
router.get('/widget-chats/related/:visitorId', verifyToken, async (req, res) => {
    try {
        const { visitorId } = req.params;
        const excludeSessionId = req.query.exclude || null;

        let query = 'SELECT session_id, message_count, has_ticket, ticket_number, total_prompt_tokens, total_completion_tokens, total_cost_usd, last_message_at, created_at FROM widget_chat_sessions WHERE visitor_id = $1';
        const params = [visitorId];

        if (excludeSessionId) {
            query += ' AND session_id != $2';
            params.push(excludeSessionId);
        }
        query += ' ORDER BY created_at DESC LIMIT 20';

        const sessions = await dbAdapter.query(query, params);
        res.json({ success: true, sessions: sessions || [] });
    } catch (error) {
        console.error('widget-chats/related error:', error.message);
        res.status(500).json({ success: false, error: 'Failed to load related sessions' });
    }
});

// GET /api/admin/widget-chats/analytics — aggregated token/cost analytics
router.get('/widget-chats/analytics', verifyToken, async (req, res) => {
    try {
        const { date_from, date_to } = req.query;
        const cacheKey = `wcanalytics:${date_from || ''}:${date_to || ''}`;
        const cached = getCached(cacheKey);
        if (cached) return res.json(cached);

        let where = 'WHERE 1=1';
        const p = [];
        let pi = 1;
        if (date_from) { where += ` AND created_at >= $${pi}`; p.push(date_from); pi++; }
        if (date_to) { where += ` AND created_at <= $${pi}`; p.push(date_to + ' 23:59:59'); pi++; }

        let sessWhere = 'WHERE 1=1';
        const sp = [];
        let spi = 1;
        if (date_from) { sessWhere += ` AND created_at >= $${spi}`; sp.push(date_from); spi++; }
        if (date_to) { sessWhere += ` AND created_at <= $${spi}`; sp.push(date_to + ' 23:59:59'); spi++; }

        const [sessStats, msgStats, dailyUsage, hourly, modelUsage] = await Promise.all([
            // Session-level stats
            dbAdapter.query(
                `SELECT COUNT(*) AS total_sessions,
                        SUM(message_count) AS total_messages,
                        SUM(CASE WHEN has_ticket THEN 1 ELSE 0 END) AS sessions_with_tickets,
                        SUM(total_prompt_tokens) AS total_prompt_tokens,
                        SUM(total_completion_tokens) AS total_completion_tokens,
                        SUM(total_cost_usd) AS total_cost_usd,
                        AVG(total_cost_usd) AS avg_cost_per_session,
                        AVG(total_prompt_tokens + total_completion_tokens) AS avg_tokens_per_session
                 FROM widget_chat_sessions ${sessWhere}`, sp
            ),
            // Message-level stats
            dbAdapter.query(
                `SELECT COUNT(*) AS total_msgs, SUM(cost_usd) AS total_cost FROM widget_chats ${where} AND sender = 'bot'`, p
            ),
            // Daily usage (last 14 days)
            dbAdapter.query(
                `SELECT created_at::date AS day,
                        COUNT(*) AS sessions,
                        SUM(message_count) AS messages,
                        SUM(total_prompt_tokens + total_completion_tokens) AS tokens,
                        SUM(total_cost_usd) AS cost
                 FROM widget_chat_sessions ${sessWhere}
                 GROUP BY created_at::date ORDER BY day DESC LIMIT 14`, sp
            ),
            // Hourly distribution (IST = UTC+5:30)
            dbAdapter.query(
                `SELECT EXTRACT(HOUR FROM (created_at + INTERVAL '5 hours 30 minutes'))::int AS hour,
                        COUNT(*) AS count
                 FROM widget_chats ${where} AND sender = 'customer'
                 GROUP BY hour ORDER BY hour`, p
            ),
            // Model breakdown
            dbAdapter.query(
                `SELECT model,
                        COUNT(*) AS calls,
                        SUM(prompt_tokens) AS prompt_tokens,
                        SUM(completion_tokens) AS completion_tokens,
                        SUM(cost_usd) AS cost
                 FROM widget_chats ${where} AND sender = 'bot' AND model IS NOT NULL
                 GROUP BY model ORDER BY cost DESC`, p
            )
        ]);

        const s = sessStats[0] || {};
        const totalSessions = parseInt(s.total_sessions) || 0;
        const sessionsWithTickets = parseInt(s.sessions_with_tickets) || 0;

        const response = {
            success: true,
            analytics: {
                totalSessions,
                totalMessages: parseInt(s.total_messages) || 0,
                sessionsWithTickets,
                escalationRate: totalSessions > 0 ? Math.round(sessionsWithTickets / totalSessions * 100) : 0,
                totalPromptTokens: parseInt(s.total_prompt_tokens) || 0,
                totalCompletionTokens: parseInt(s.total_completion_tokens) || 0,
                totalTokens: (parseInt(s.total_prompt_tokens) || 0) + (parseInt(s.total_completion_tokens) || 0),
                totalCostUsd: parseFloat(s.total_cost_usd) || 0,
                avgCostPerSession: parseFloat(s.avg_cost_per_session) || 0,
                avgTokensPerSession: Math.round(parseFloat(s.avg_tokens_per_session) || 0),
                dailyUsage: (dailyUsage || []).reverse(),
                hourlyDistribution: hourly || [],
                modelUsage: modelUsage || []
            }
        };
        setCache(cacheKey, response, 'queries', 5 * 60 * 1000);
        res.json(response);
    } catch (error) {
        console.error('widget-chats/analytics error:', error.message);
        res.status(500).json({ success: false, error: 'Failed to load analytics' });
    }
});

// GET /api/admin/widget-chats/settings — current config
router.get('/widget-chats/settings', verifyToken, async (req, res) => {
    try {
        const { getConfig } = require('../services/ai/aiClient');
        const cfg = getConfig();
        res.json({
            success: true,
            settings: {
                provider: cfg.provider,
                model: cfg.model,
                inputCostPer1M: cfg.inputCostPer1M,
                outputCostPer1M: cfg.outputCostPer1M,
                sessionTtlMinutes: 15,
                maxSessions: 200,
                maxHistoryTurns: 10,
                retentionDays: 90
            }
        });
    } catch (error) {
        console.error('widget-chats/settings error:', error.message);
        res.status(500).json({ success: false, error: 'Failed to load settings' });
    }
});

// DELETE /api/admin/widget-chats/purge — purge chats older than N days
router.delete('/widget-chats/purge', verifyToken, async (req, res) => {
    try {
        const days = Math.max(1, parseInt(req.query.days) || 90);
        const cutoff = new Date(Date.now() - days * 86400000).toISOString();
        const [chatResult, sessResult] = await Promise.all([
            dbAdapter.run('DELETE FROM widget_chats WHERE created_at < $1', [cutoff]),
            dbAdapter.run('DELETE FROM widget_chat_sessions WHERE created_at < $1', [cutoff])
        ]);
        res.json({
            success: true,
            purged: { chats: chatResult.changes || 0, sessions: sessResult.changes || 0, olderThanDays: days }
        });
    } catch (error) {
        console.error('widget-chats/purge error:', error.message);
        res.status(500).json({ success: false, error: 'Failed to purge' });
    }
});

// ════════════════════════════════════════════════════════════════
// Live Chats — admin real-time monitoring + override
// ════════════════════════════════════════════════════════════════

// GET /api/admin/widget-chats/live — active sessions (last 15 min)
router.get('/widget-chats/live', verifyToken, async (req, res) => {
    try {
        const windowMs = 15 * 60 * 1000; // 15 minutes
        const cutoff = new Date(Date.now() - windowMs).toISOString();

        const sessions = await dbAdapter.query(
            `SELECT session_id, message_count, has_ticket, ticket_number,
                    total_prompt_tokens, total_completion_tokens, total_cost_usd,
                    last_message_at, created_at, visitor_id, admin_active
             FROM widget_chat_sessions
             WHERE last_message_at >= $1
             ORDER BY last_message_at DESC
             LIMIT 50`,
            [cutoff]
        );

        // Fetch last 4 messages per session for chat preview
        const enriched = [];
        for (const s of (sessions || [])) {
            const msgs = await dbAdapter.query(
                `SELECT id, sender, content, created_at FROM widget_chats
                 WHERE session_id = $1 ORDER BY id DESC LIMIT 4`,
                [s.session_id]
            );
            enriched.push({ ...s, preview_messages: (msgs || []).reverse() });
        }

        res.json({ success: true, sessions: enriched, activeCount: enriched.length });
    } catch (error) {
        console.error('widget-chats/live error:', error.message);
        res.status(500).json({ success: false, error: 'Failed to load live sessions' });
    }
});

// POST /api/admin/widget-chats/admin-message — admin sends override message
router.post('/widget-chats/admin-message', verifyToken, async (req, res) => {
    try {
        const { sessionId, message } = req.body;
        if (!sessionId || !message) {
            return res.status(400).json({ success: false, error: 'sessionId and message are required' });
        }
        if (String(message).length > 2000) {
            return res.status(400).json({ success: false, error: 'Message too long (max 2000 chars)' });
        }

        const now = new Date().toISOString();

        // Insert admin message with sender = 'admin'
        await dbAdapter.run(
            `INSERT INTO widget_chats (session_id, sender, content, created_at)
             VALUES ($1, 'admin', $2, $3)`,
            [sessionId, message, now]
        );

        // Update session: mark admin_active, bump message_count, update last_message_at
        await dbAdapter.run(
            `UPDATE widget_chat_sessions
             SET admin_active = TRUE, message_count = message_count + 1, last_message_at = $2
             WHERE session_id = $1`,
            [sessionId, now]
        );

        res.json({ success: true, timestamp: now });
    } catch (error) {
        console.error('widget-chats/admin-message error:', error.message);
        res.status(500).json({ success: false, error: 'Failed to send admin message' });
    }
});

// POST /api/admin/widget-chats/release/:sessionId — admin releases control back to AI
router.post('/widget-chats/release/:sessionId', verifyToken, async (req, res) => {
    try {
        const { sessionId } = req.params;
        await dbAdapter.run(
            `UPDATE widget_chat_sessions SET admin_active = FALSE WHERE session_id = $1`,
            [sessionId]
        );
        res.json({ success: true });
    } catch (error) {
        console.error('widget-chats/release error:', error.message);
        res.status(500).json({ success: false, error: 'Failed to release' });
    }
});

// ── Media Attachments (Admin Dashboard) ──────────────────────

// Get attachments for a customer phone
router.get('/support-tickets/:phone/attachments', verifyToken, async (req, res) => {
    try {
        const { phone } = req.params;
        const mediaService = require('../services/mediaService');
        const attachments = await mediaService.getAttachmentsForPhone(phone, 100);
        res.json({ success: true, attachments });
    } catch (error) {
        console.error('Admin attachments error:', error);
        res.status(500).json({ error: 'Failed to fetch attachments' });
    }
});

// Upload & send an image to a customer from admin dashboard
router.post('/support-tickets/send-image', verifyToken, uploadMedia.single('image'), async (req, res) => {
    try {
        const { phone, caption = '' } = req.body;
        console.log(`[SEND-IMAGE] Request received:`, { phone, caption, hasFile: !!req.file, fileName: req.file?.originalname, fileSize: req.file?.size });
        
        if (!phone || !req.file) return res.status(400).json({ error: 'Phone and image are required' });

        const mediaService = require('../services/mediaService');
        const uploaded = await mediaService.uploadFromFilePath(req.file.path, req.file.originalname, req.file.mimetype);
        console.log(`[SEND-IMAGE] Upload result:`, uploaded);

        // Cleanup multer temp file
        try { require('fs').unlinkSync(req.file.path); } catch (e) { /* ignore */ }

        const cleanPhone = phone.replace(/\D/g, '');
        const formattedPhone = cleanPhone.startsWith('91') ? `+${cleanPhone}` : `+91${cleanPhone}`;
        
        // Check if file is an image or document (PDF, DOC, etc.)
        const isImage = uploaded.mimeType?.startsWith('image/');
        console.log(`[SEND-IMAGE] Sending to WhatsApp:`, { 
            to: formattedPhone, 
            fileUrl: uploaded.fileUrl?.substring(0, 80) + '...', 
            mimeType: uploaded.mimeType,
            isImage,
            caption 
        });
        
        if (isImage) {
            await whatsappService.sendImage(formattedPhone, uploaded.fileUrl, caption, 'manual_reply');
        } else {
            await whatsappService.sendDocument(formattedPhone, uploaded.fileUrl, uploaded.fileName, caption, 'manual_reply');
        }

        // Save attachment record
        const ticketRows = await dbAdapter.query(
            'SELECT id FROM support_tickets WHERE customer_phone = ? AND status != ? ORDER BY created_at DESC LIMIT 1',
            [phone, 'closed']
        );
        await mediaService.saveAttachment({
            ticketId: ticketRows?.[0]?.id || null,
            customerPhone: phone,
            fileUrl: uploaded.fileUrl,
            thumbnailUrl: uploaded.thumbnailUrl,
            fileType: isImage ? 'image' : 'document',
            fileName: uploaded.fileName,
            fileSize: uploaded.fileSize,
            mimeType: uploaded.mimeType,
            caption,
            direction: 'outgoing'
        });

        console.log(`[SEND-IMAGE] ✓ Success for phone:`, phone);
        res.json({ success: true, message: isImage ? 'Image sent' : 'Document sent', fileUrl: uploaded.fileUrl });
    } catch (error) {
        console.error('[SEND-IMAGE] Error:', error);
        res.status(500).json({ error: 'Failed to send image', details: error.message });
    }
});

// Upload image and return URL only (for Shoppers Hub / preview use)
router.post('/media/upload', verifyToken, uploadMedia.single('image'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ error: 'Image file is required' });
        const mediaService = require('../services/mediaService');
        const uploaded = await mediaService.uploadFromFilePath(req.file.path, req.file.originalname, req.file.mimetype);

        // Cleanup multer temp file
        try { require('fs').unlinkSync(req.file.path); } catch (e) { /* ignore */ }

        res.json({ success: true, ...uploaded });
    } catch (error) {
        console.error('Admin media upload error:', error);
        res.status(500).json({ error: 'Upload failed', details: error.message });
    }
});

module.exports = router;
