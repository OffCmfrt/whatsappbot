const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const whatsappService = require('../services/whatsappService');
const Support = require('../services/supportService');
const { dbAdapter } = require('../database/db');
const { caches } = require('../utils/cache');
const supportMedia = require('../services/supportMediaService');
const supportCloudinary = require('../services/supportCloudinaryService');

// Multer config: disk storage (avoids holding files in RAM)
const upload = multer({
    storage: multer.diskStorage({
        dest: require('os').tmpdir() + '/whatsapp-media-uploads',
        filename: (req, file, cb) => cb(null, `portal_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`)
    }),
    limits: { fileSize: 25 * 1024 * 1024 }
});

// Allowed ticket status values — 'follow_up' parks a ticket for later action.
// It is NOT resolved and still counts as active work for the portal.
const SUPPORT_TICKET_STATUSES = ['open', 'resolved', 'closed', 'follow_up'];

// Portal auth middleware
async function verifyPortalToken(req, res, next) {
    const token = req.headers['authorization']?.split(' ')[1];

    if (!token) {
        return res.status(401).json({ error: 'Access denied. No portal token provided.' });
    }

    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        if (!decoded.portalId || !decoded.slug) {
            return res.status(401).json({ error: 'Invalid portal token.' });
        }

        // Single-session enforcement: only the newest portal login is valid.
        // Tokens missing a sid (issued before this enforcement) are rejected
        // so every portal must re-login once.
        const portals = await dbAdapter.query(
            'SELECT active_session_id FROM support_portals WHERE id = ?',
            [decoded.portalId]
        );
        const portal = portals && portals[0];
        if (!portal || !decoded.sid || decoded.sid !== portal.active_session_id) {
            return res.status(401).json({ error: 'Your session was ended — this portal is logged in somewhere else. Only one active session is allowed.' });
        }

        req.portal = decoded;
        next();
    } catch (error) {
        return res.status(401).json({ error: 'Invalid or expired portal token.' });
    }
}

// Cache Intl.DateTimeFormat per timezone — each instance allocates native ICU memory
// outside the V8 heap, so re-creating them on every check bloats RSS
const timeFormatterCache = new Map();
function getTimeFormatter(timezone) {
    let fmt = timeFormatterCache.get(timezone);
    if (!fmt) {
        fmt = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour12: false, hour: '2-digit', minute: '2-digit' });
        timeFormatterCache.set(timezone, fmt);
    }
    return fmt;
}

// Helper to check if a ticket's created time falls within portal time range
function isTicketInTimeRange(ticket, config) {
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

    if (startMinutes <= endMinutes) {
        // Normal range (e.g., 06:00 to 18:00)
        return ticketMinutes >= startMinutes && ticketMinutes < endMinutes;
    } else {
        // Overnight range (e.g., 18:00 to 06:00)
        return ticketMinutes >= startMinutes || ticketMinutes < endMinutes;
    }
}

// Build a Postgres WHERE fragment matching tickets whose created_at (stored as UTC) falls
// within the portal's IST time-of-day window. Returns null when the config has no range.
// Bounds are validated integers and the timezone is whitelisted, so inlining is injection-safe.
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

// Every ticket column the portal consumes: the sidebar card in
// public/portal/support/js/main.js reads id / ticket_number / customer_phone /
// customer_name / message / status / is_read / channel / created_at /
// follow_up_at / follow_up_note, and verifyPhoneInPortal() below needs
// portal_id + ig_user_id. Same set the admin ticket list already ships
// (adminRoutes buildDataSql), plus the two the ownership checks need.
//
// This replaces `SELECT *, LEFT(message, 600) AS message`, which looked like it
// truncated the blob but did not: Postgres allows the duplicate output name and
// the wire carries both columns, so every 15s poll still transferred the full
// message text (128kB of the 175kB payload for a 200-row page) before the
// driver threw the wide copy away.
const PORTAL_TICKET_COLUMNS = `id, ticket_number, customer_phone, customer_name,
        LEFT(message, 600) AS message, status, is_read, portal_id, ig_user_id, sentiment,
        ai_scenario, ai_confidence, source, channel, follow_up_at, follow_up_note,
        order_id, created_at, updated_at`;

// Helper to get portal tickets (cached for 30s to reduce query frequency)
async function getPortalTickets(portalId, portalType, portalConfig, status, channel) {
    const cacheKey = `portal_tickets_full:${portalId}:${status || 'all'}:${channel || 'all'}`;
    
    return await caches.tickets.getOrLoad(cacheKey, async () => {
        const filterParams = [];
        let filterSql = '';
        if (status) {
            filterSql += ' AND status = ?';
            filterParams.push(status);
        }
        if (channel) {
            filterSql += " AND (channel = ? OR (channel IS NULL AND ? = 'whatsapp'))";
            filterParams.push(channel, channel);
        }

        const rangeClause = portalType === 'time_based'
            ? timeRangeSqlClause(portalConfig
                ? (typeof portalConfig === 'string' ? JSON.parse(portalConfig) : portalConfig)
                : {})
            : null;

        if (!rangeClause) {
            // Manual/auto portals only ever see their own tickets, so the
            // "assigned first, then newest" ordering collapses to newest-first
            // and idx_support_tickets_portal_created serves it without a sort.
            return await dbAdapter.query(
                `SELECT ${PORTAL_TICKET_COLUMNS} FROM support_tickets
                 WHERE portal_id = ?${filterSql}
                 ORDER BY created_at DESC LIMIT 200`,
                [portalId, ...filterParams]
            );
        }

        // Time-based portals see their assigned tickets PLUS unassigned ones
        // created inside their shift window, assigned-first. Written as one OR'd
        // predicate that ordering cannot come from an index, so Postgres fetched
        // and top-N sorted every match (measured: 6367 rows, 434kB sort, 52ms).
        // Splitting the branches lets each one stop at 200 rows through its own
        // index; the outer pass then only re-orders <=400 slim rows (19ms) and
        // reproduces the old order exactly, since the global top-200 under
        // (assigned?, created_at DESC) must lie inside the two branch top-200s.
        const branch = (where, grp) => `(SELECT ${PORTAL_TICKET_COLUMNS}, ${grp} AS __portal_group
            FROM support_tickets WHERE ${where}${filterSql}
            ORDER BY created_at DESC LIMIT 200)`;

        return await dbAdapter.query(
            `SELECT ${PORTAL_TICKET_COLUMNS} FROM (
                ${branch('portal_id = ?', 0)}
                UNION ALL
                ${branch(`portal_id IS NULL AND (${rangeClause})`, 1)}
            ) u ORDER BY __portal_group, created_at DESC LIMIT 200`,
            [portalId, ...filterParams, ...filterParams]
        );
    }, 30000); // 30 second TTL
}

// Helper to verify a phone belongs to the portal
async function verifyPhoneInPortal(phone, portal) {
    const tickets = await getPortalTickets(portal.portalId, portal.type, portal.config);
    
    // Instagram customers: phone is the raw IG user ID (numeric).
    // Match via channel = 'instagram' AND ig_user_id = phone.
    const isIG = tickets.some(t => (t.channel || 'whatsapp') === 'instagram' && t.ig_user_id === phone);
    if (isIG) return true;

    // Normalize the input phone number
    const cleanPhone = phone.replace(/\D/g, '');
    const possibleFormats = [
        cleanPhone,
        `+${cleanPhone}`,
        `91${cleanPhone}`,
        `+91${cleanPhone}`
    ];
    
    // Check if any ticket's customer_phone matches any of the possible formats
    return tickets.some(t => {
        const ticketPhone = t.customer_phone.replace(/\D/g, '');
        return possibleFormats.some(format => format.replace(/\D/g, '') === ticketPhone);
    });
}

// Ticket ownership rule, shared by every per-ticket route below. A ticket is in
// the portal when portal_id matches; a time_based portal additionally sees
// unassigned tickets created inside its shift window. Returns the row or null.
// (Extracted from the identical blocks that PUT /tickets/:id and
// PATCH /tickets/:id/mark-read each carried.)
async function ticketInPortalOr403(portal, id) {
    let ticketQuery = 'SELECT * FROM support_tickets WHERE id = ?';
    const ticketParams = [id];

    if (portal.type !== 'time_based') {
        ticketQuery += ' AND portal_id = ?';
        ticketParams.push(portal.id);
    }

    const tickets = await dbAdapter.query(ticketQuery, ticketParams);
    if (!tickets || tickets.length === 0) return null;

    const t = tickets[0];
    if (portal.type === 'time_based') {
        if (t.portal_id) {
            if (String(t.portal_id) !== String(portal.id)) return null;
        } else {
            const config = portal.config ? JSON.parse(portal.config) : {};
            if (!isTicketInTimeRange(t, config)) return null;
        }
    }
    return t;
}

// Portal authentication
router.post('/auth', async (req, res) => {
    try {
        const { slug, password } = req.body;

        if (!slug || !password) {
            return res.status(400).json({ success: false, error: 'Slug and password are required' });
        }

        const portals = await dbAdapter.query(
            'SELECT * FROM support_portals WHERE slug = ?',
            [slug]
        );

        if (!portals || portals.length === 0) {
            return res.status(401).json({ success: false, error: 'Invalid portal credentials' });
        }

        const portal = portals[0];
        const validPassword = await bcrypt.compare(password, portal.password_hash);

        if (!validPassword) {
            return res.status(401).json({ success: false, error: 'Invalid portal credentials' });
        }

        // Single-session enforcement: mint a session id and store it on the
        // portal — any earlier portal session stops working immediately.
        const crypto = require('crypto');
        const sid = crypto.randomBytes(24).toString('hex');
        await dbAdapter.run(
            'UPDATE support_portals SET active_session_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
            [sid, portal.id]
        );

        const token = jwt.sign(
            { portalId: portal.id, slug: portal.slug, type: portal.type, config: portal.config, sid },
            process.env.JWT_SECRET,
            { expiresIn: '8h' }
        );

        res.json({
            success: true,
            token,
            portal: {
                id: portal.id,
                name: portal.name,
                slug: portal.slug,
                type: portal.type
            }
        });
    } catch (error) {
        console.error('Portal auth error:', error);
        res.status(500).json({ success: false, error: 'Authentication failed' });
    }
});

// Verify portal token is still valid
router.get('/:slug/verify', verifyPortalToken, async (req, res) => {
    res.json({ success: true, portal: { slug: req.portal.slug, name: req.portal.name || req.portal.slug } });
});

// Get tickets for a portal
router.get('/:slug/tickets', verifyPortalToken, async (req, res) => {
    try {
        const { slug } = req.params;

        if (slug !== req.portal.slug) {
            return res.status(403).json({ error: 'Portal mismatch' });
        }

        const portals = await dbAdapter.query(
            'SELECT * FROM support_portals WHERE slug = ?',
            [slug]
        );

        if (!portals || portals.length === 0) {
            return res.status(404).json({ error: 'Portal not found' });
        }

        const portal = portals[0];
        const { status, channel } = req.query;
        const tickets = await getPortalTickets(portal.id, portal.type, portal.config, status, channel);

        // thread_mode is decided server-side from the same predicate the desk uses
        // (Support.isStorefrontTicket), so the UI never re-derives which tickets are
        // worked as a thread instead of a WhatsApp chat. Mapping a copy keeps the
        // 30s cache entry free of the extra field.
        const withMode = tickets.map(t => ({
            ...t,
            thread_mode: Support.isStorefrontTicket(t) ? 'thread' : 'chat'
        }));

        res.json({ success: true, tickets: withMode });
    } catch (error) {
        console.error('Portal tickets error:', error);
        res.status(500).json({ success: false, error: 'Failed to fetch tickets' });
    }
});

// Get chat history for a phone (portal-scoped)
router.get('/:slug/chat/:phone', verifyPortalToken, async (req, res) => {
    try {
        const { slug, phone } = req.params;

        if (slug !== req.portal.slug) {
            return res.status(403).json({ error: 'Portal mismatch' });
        }

        // Verify this phone has a ticket in the portal
        const hasAccess = await verifyPhoneInPortal(phone, req.portal);
        if (!hasAccess) {
            return res.status(403).json({ error: 'Phone not associated with this portal' });
        }

        // Determine if this is an Instagram customer by checking ticket channel.
        // phone param is the raw IG user ID for Instagram, or phone number for WhatsApp.
        const igTicket = await dbAdapter.query(
            `SELECT channel, ig_user_id FROM support_tickets 
             WHERE ig_user_id = ? AND status != 'resolved'
             ORDER BY created_at DESC LIMIT 1`,
            [phone]
        );
        const isInstagram = !!(igTicket?.[0]?.ig_user_id && (igTicket[0].channel || 'whatsapp') === 'instagram');
        let formattedPhone, customerInfo, messages, channel = 'whatsapp';

        if (isInstagram) {
            // Instagram customer — phone is the raw IG user ID
            const igUserId = phone;
            channel = 'instagram';

            // Get customer by IG PSID
            customerInfo = await dbAdapter.query(
                `SELECT name, phone, email, ig_username, ig_psid, primary_channel FROM customers 
                 WHERE ig_psid = ? LIMIT 1`,
                [igUserId]
            );

            // Get messages for this IG customer
            messages = await dbAdapter.query(
                `SELECT id, customer_phone, message_type, message_content, status, wa_message_id, channel, external_message_id, created_at
                 FROM messages
                 WHERE customer_phone = ?
                 ORDER BY created_at DESC
                 LIMIT 200`,
                [igUserId]
            );

            formattedPhone = igUserId;
        } else {
            // WhatsApp customer — original logic
            const cleanPhone = phone.replace(/\D/g, '');
            formattedPhone = cleanPhone.startsWith('91') ? `+${cleanPhone}` : `+91${cleanPhone}`;

            // Get customer info - try multiple phone format variations
            customerInfo = await dbAdapter.query(
                `SELECT name, phone, email FROM customers 
                 WHERE phone = ? OR phone = ? OR phone = ? OR phone = ?
                 LIMIT 1`,
                [formattedPhone, `+${cleanPhone}`, `91${cleanPhone}`, cleanPhone]
            );

            // Get messages - try multiple phone format variations and get most recent 200
            messages = await dbAdapter.query(
                `SELECT id, customer_phone, message_type, message_content, status, wa_message_id, created_at
                 FROM messages
                 WHERE customer_phone = ? OR customer_phone = ? OR customer_phone = ? OR customer_phone = ?
                 ORDER BY created_at DESC
                 LIMIT 200`,
                [formattedPhone, `+${cleanPhone}`, `91${cleanPhone}`, cleanPhone]
            );
        }

        const formattedMessages = messages.reverse().map(msg => ({
            id: msg.id,
            type: msg.message_type,
            content: msg.message_content,
            status: msg.status,
            waMessageId: msg.wa_message_id,
            channel: msg.channel || 'whatsapp',
            externalMessageId: msg.external_message_id || null,
            timestamp: msg.created_at,
            isAdmin: msg.message_type === 'manual_reply' || msg.message_type === 'outgoing'
        }));

        // Mark ticket as read when chat is opened
        if (isInstagram) {
            await dbAdapter.query(
                `UPDATE support_tickets SET is_read = true WHERE ig_user_id = ? AND is_read = false`,
                [phone]
            );
            // Invalidate portal ticket cache
            caches.tickets.keys().filter(k => k.startsWith('portal_tickets_full:')).forEach(k => caches.tickets.delete(k));
        } else {
            const cleanPhone = phone.replace(/\D/g, '');
            await dbAdapter.query(
                `UPDATE support_tickets SET is_read = true WHERE customer_phone IN (?, ?, ?, ?) AND is_read = false`,
                [cleanPhone, `+${cleanPhone}`, `91${cleanPhone}`, `+91${cleanPhone}`]
            );
            // Invalidate portal ticket cache
            caches.tickets.keys().filter(k => k.startsWith('portal_tickets_full:')).forEach(k => caches.tickets.delete(k));
        }

        res.json({
            success: true,
            phone: formattedPhone,
            channel,
            customer: customerInfo?.[0] || null,
            messages: formattedMessages
        });
    } catch (error) {
        console.error('Portal chat history error:', error);
        res.status(500).json({ error: 'Failed to fetch chat history' });
    }
});

// AI reply suggestions for a portal chat (drafts only — never auto-sent).
// Same engine as the admin dashboard, scoped to phones that belong to this portal.
router.post('/:slug/ai/suggest-reply', verifyPortalToken, async (req, res) => {
    try {
        const { slug } = req.params;
        const { phone, ticketId, prefetch } = req.body;

        if (slug !== req.portal.slug) {
            return res.status(403).json({ error: 'Portal mismatch' });
        }

        if (!phone) {
            return res.status(400).json({ success: false, error: 'Customer phone is required' });
        }

        // Verify this phone has a ticket in the portal
        const hasAccess = await verifyPhoneInPortal(phone, req.portal);
        if (!hasAccess) {
            return res.status(403).json({ error: 'Phone not associated with this portal' });
        }

        const { suggestReply } = require('../services/ai/suggestReply');
        const result = await suggestReply({
            actor: `portal:${slug}`,
            phone,
            ticketId: ticketId || null,
            prefetch: Boolean(prefetch)
        });
        res.json({ success: true, suggestions: result.suggestions });
    } catch (error) {
        console.error('Portal AI suggest-reply error:', error.message);
        const known = ['AI_NOT_CONFIGURED', 'AI_DISABLED', 'AI_LIMIT', 'NO_HISTORY', 'AI_RATE_LIMIT', 'AI_UNAVAILABLE'];
        const status = known.includes(error.code) ? 400 : 500;
        res.status(status).json({ success: false, error: known.includes(error.code) ? error.message : 'Failed to generate suggestions' });
    }
});

// Send message via portal
router.post('/:slug/chat/send', verifyPortalToken, async (req, res) => {
    try {
        const { slug } = req.params;
        const { phone, message, type = 'text', suggestedText = null } = req.body;

        if (slug !== req.portal.slug) {
            return res.status(403).json({ error: 'Portal mismatch' });
        }

        if (!phone || !message) {
            return res.status(400).json({ error: 'Phone and message are required' });
        }

        // Verify this phone has a ticket in the portal
        const hasAccess = await verifyPhoneInPortal(phone, req.portal);
        if (!hasAccess) {
            return res.status(403).json({ error: 'Phone not associated with this portal' });
        }

        // Check if this is an Instagram ticket
        const ticketRows = await dbAdapter.query(
            `SELECT channel, ig_user_id FROM support_tickets 
             WHERE customer_phone = ? AND status != 'resolved'
             ORDER BY created_at DESC LIMIT 1`,
            [phone]
        );
        const ticketChannel = ticketRows?.[0]?.channel || 'whatsapp';
        const igUserId = ticketRows?.[0]?.ig_user_id;

        let result;

        if (ticketChannel === 'instagram' && igUserId) {
            // Route through Instagram
            const instagramService = require('../services/instagramService');
            const igResult = await instagramService.sendMessage(igUserId, message, 'manual_reply');
            result = { messages: [{ id: igResult?.message_id || null }] };
        } else {
            // Route through WhatsApp (original logic)
            const cleanPhone = phone.replace(/\D/g, '');
            const formattedPhone = cleanPhone.startsWith('91') ? `+${cleanPhone}` : `+91${cleanPhone}`;

            if (type === 'template' && req.body.templateName) {
                const templateData = {
                    name: req.body.templateName,
                    language: { code: req.body.language || 'en_US' },
                    components: req.body.components || []
                };
                result = await whatsappService.sendTemplate(formattedPhone, templateData, 'manual_reply');
            } else {
                result = await whatsappService.sendMessage(formattedPhone, message, 'manual_reply');
            }

            // Update the WhatsApp shopper record using normalized phone variants.
            await dbAdapter.run(
                `UPDATE store_shoppers
                 SET last_response_at = ?,
                     response_count = COALESCE(response_count, 0) + 1
                 WHERE phone = ? OR phone = ? OR phone = ? OR phone = ?`,
                [new Date().toISOString(), formattedPhone, `+${cleanPhone}`, `91${cleanPhone}`, cleanPhone]
            );
        }

        // AI learning: pair this human reply with the customer's latest question
        // so future suggestions imitate approved answers (fire-and-forget).
        // suggestedText tells us if an AI draft was accepted as-is or corrected.
        if (type === 'text' && message) {
            const aiLearning = require('../services/ai/learning');
            aiLearning.learnFromAgentReply({ phone, replyText: message, suggestedText }).catch(() => {});
        }

        res.json({
            success: true,
            message: 'Message sent successfully',
            messageId: result?.messages?.[0]?.id || null
        });
    } catch (error) {
        console.error('Portal send message error:', error);
        res.status(500).json({ error: 'Failed to send message', details: error.message });
    }
});

// Update ticket status via portal
router.put('/:slug/tickets/:id', verifyPortalToken, async (req, res) => {
    try {
        const { slug, id } = req.params;
        const { status, follow_up_at, follow_up_note } = req.body;

        if (slug !== req.portal.slug) {
            return res.status(403).json({ error: 'Portal mismatch' });
        }

        if (!status) {
            return res.status(400).json({ success: false, error: 'Status is required' });
        }

        if (!SUPPORT_TICKET_STATUSES.includes(status)) {
            return res.status(400).json({ success: false, error: `Invalid status. Allowed: ${SUPPORT_TICKET_STATUSES.join(', ')}` });
        }

        // Verify ticket belongs to portal
        const portals = await dbAdapter.query(
            'SELECT * FROM support_portals WHERE slug = ?',
            [slug]
        );

        if (!portals || portals.length === 0) {
            return res.status(404).json({ error: 'Portal not found' });
        }

        const portal = portals[0];
        const ownedTicket = await ticketInPortalOr403(portal, id);
        if (!ownedTicket) {
            return res.status(403).json({ error: 'Ticket not found in this portal' });
        }

        // Build the status update. Marking follow-up stores the optional reminder
        // date + note; resolving closes the follow-up loop and drops the reminder.
        const updates = ['status = ?'];
        const updateParams = [status];

        if (status === 'follow_up') {
            if (follow_up_at !== undefined) {
                updates.push('follow_up_at = ?');
                updateParams.push(follow_up_at || null);
            }
            if (follow_up_note !== undefined) {
                updates.push('follow_up_note = ?');
                updateParams.push(follow_up_note || null);
            }
        } else if (status === 'resolved' || status === 'closed') {
            updates.push('follow_up_at = NULL', 'follow_up_note = NULL');
            // Canonical closure timestamp — the 45-day media retention timer
            // reads resolution_at, so it must be stamped here (previously it
            // was never set on the portal/admin path).
            updates.push('resolution_at = CURRENT_TIMESTAMP');
        } else if (status === 'open') {
            // Reopening clears the closure stamp so retention can be cancelled.
            updates.push('resolution_at = NULL');
        }

        updateParams.push(id);
        await dbAdapter.run(
            `UPDATE support_tickets SET ${updates.join(', ')} WHERE id = ?`,
            updateParams
        );

        // Drive the media retention timer off the new status.
        const closedNow = (status === 'resolved' || status === 'closed');
        const reopened = (status === 'open' || status === 'follow_up');
        if (closedNow || reopened) {
            try {
                const ticketNumber = tickets[0]?.ticket_number;
                if (closedNow) {
                    const fresh = await dbAdapter.query('SELECT resolution_at FROM support_tickets WHERE id = ?', [id]);
                    await supportMedia.armRetention(ticketNumber, fresh?.[0]?.resolution_at);
                } else {
                    await supportMedia.clearRetention(ticketNumber);
                }
            } catch (retErr) {
                console.error('[Portal] retention timer update failed:', retErr.message);
            }
        }

        // Invalidate portal ticket cache
        caches.tickets.keys().filter(k => k.startsWith('portal_tickets_full:')).forEach(k => caches.tickets.delete(k));

        // Keep the portal's assigned_count in sync (open + follow-up = active work)
        const countResult = await dbAdapter.query(
            `SELECT COUNT(*) as count FROM support_tickets WHERE portal_id = ? AND status IN ('open', 'follow_up')`,
            [portal.id]
        );
        await dbAdapter.run(
            'UPDATE support_portals SET assigned_count = ? WHERE id = ?',
            [countResult[0]?.count || 0, portal.id]
        );

        res.json({ success: true, message: 'Ticket updated successfully' });
    } catch (error) {
        console.error('Portal update ticket error:', error);
        res.status(500).json({ success: false, error: 'Failed to update ticket' });
    }
});

// ── Help & Tickets (storefront) thread ──
// A storefront ticket's whole conversation lives in this row's `thread`, not in
// `messages`, so /chat/:phone can neither show nor answer it: the team member got
// the customer's unrelated WhatsApp history instead of the request. These routes
// give the portal that lane. Widget (WDG-) tickets deliberately keep the chat view
// - Support.isStorefrontTicket is the single switch, shared with the desk.

// Read the ticket thread (staff view: internal events included).
router.get('/:slug/tickets/:id/thread', verifyPortalToken, async (req, res) => {
    try {
        const { slug, id } = req.params;

        if (slug !== req.portal.slug) {
            return res.status(403).json({ error: 'Portal mismatch' });
        }

        const portals = await dbAdapter.query(
            'SELECT * FROM support_portals WHERE slug = ?',
            [slug]
        );

        if (!portals || portals.length === 0) {
            return res.status(404).json({ error: 'Portal not found' });
        }

        const ticket = await ticketInPortalOr403(portals[0], id);
        if (!ticket) {
            return res.status(403).json({ error: 'Ticket not found in this portal' });
        }

        // Opening the thread counts as reading it, exactly like opening a chat
        if (!ticket.is_read) {
            await dbAdapter.run(
                'UPDATE support_tickets SET is_read = true WHERE id = ? AND is_read = false',
                [ticket.id]
            );
            // Invalidate portal ticket cache
            caches.tickets.keys().filter(k => k.startsWith('portal_tickets_full:')).forEach(k => caches.tickets.delete(k));
        }

        const images = await Support.listTicketImages(ticket.id);
        // Inline thread photos live in the support_media lifecycle (anchored to
        // entries by media_ids), not ticket_attachments, so hydrate them here the
        // same way the desk detail endpoint does. Opening the thread is also the
        // agent's 'seen' receipt for customer media.
        const media = (await supportMedia.listForTicket(ticket.ticket_number)).map(supportMedia.publicView);
        await supportMedia.markSeen(ticket.ticket_number, 'outgoing');

        res.json({
            success: true,
            mode: Support.isStorefrontTicket(ticket) ? 'thread' : 'chat',
            ticket: {
                id: ticket.id, ticket_number: ticket.ticket_number, order_id: ticket.order_id,
                reason_label: ticket.reason_label, sub_label: ticket.sub_label, other_text: ticket.other_text,
                preference: ticket.preference, contact_via: ticket.contact_via,
                new_address: ticket.new_address, video_url: ticket.video_url,
                status: ticket.status, priority: ticket.priority, team: ticket.team,
                created_at: ticket.created_at,
                images
            },
            media,
            entries: Support.portalThreadView(ticket)
        });
    } catch (error) {
        console.error('Portal ticket thread error:', error);
        res.status(500).json({ success: false, error: 'Failed to fetch ticket thread' });
    }
});

// Reply into the thread. Nothing is sent on WhatsApp: for a storefront ticket the
// Help & Tickets tab the customer is already reading IS the delivery channel, and
// an outbound template there would need an approved template outside the 24h window.
router.post('/:slug/tickets/:id/reply', verifyPortalToken, async (req, res) => {
    try {
        const { slug, id } = req.params;
        // The portal composer posts { message }; { text } is the desk's spelling.
        const body = req.body || {};
        const text = String(body.text != null ? body.text : (body.message || '')).trim();
        const mediaIds = Array.isArray(body.media_ids) ? body.media_ids.map(Number).filter(Boolean) : [];

        if (slug !== req.portal.slug) {
            return res.status(403).json({ error: 'Portal mismatch' });
        }

        if (!text && !mediaIds.length) {
            return res.status(400).json({ success: false, error: 'Reply text is required' });
        }
        if (mediaIds.length > supportMedia.MAX_PER_MESSAGE) {
            return res.status(400).json({ success: false, error: `Only ${supportMedia.MAX_PER_MESSAGE} images per message` });
        }
        if (text.length > 5000) {
            return res.status(400).json({ success: false, error: 'Reply is too long (5000 characters max)' });
        }

        const portals = await dbAdapter.query(
            'SELECT * FROM support_portals WHERE slug = ?',
            [slug]
        );

        if (!portals || portals.length === 0) {
            return res.status(404).json({ error: 'Portal not found' });
        }

        const ticket = await ticketInPortalOr403(portals[0], id);
        if (!ticket) {
            return res.status(403).json({ error: 'Ticket not found in this portal' });
        }

        const entryIdx = Array.isArray(ticket.thread) ? ticket.thread.length : 0;
        const patch = Support.portalAgentReplyPatch(ticket, {
            text,
            mediaIds,
            agentId: 'portal:' + slug,
            now: Date.now()
        });
        if (!patch) {
            return res.status(400).json({ success: false, error: 'Reply text is required' });
        }

        const updated = await Support.updateTicket(ticket.id, patch);
        if (!updated) {
            return res.status(500).json({ success: false, error: 'Failed to save reply' });
        }

        // Bind the uploaded media to this ticket and stamp its thread position,
        // mirroring the desk composer. attachToTicket (not attachToMessage) so
        // ticket_ref is guaranteed for later listForTicket hydration.
        if (mediaIds.length) {
            await supportMedia.attachToTicket(mediaIds, { ticketRef: ticket.ticket_number, threadEntryIdx: entryIdx });
        }

        // Invalidate portal ticket cache
        caches.tickets.keys().filter(k => k.startsWith('portal_tickets_full:')).forEach(k => caches.tickets.delete(k));

        // The ticket just left 'open', so refresh the portal's active-work counter
        // the same way the status route does - auto-routing reads it for capacity.
        const countResult = await dbAdapter.query(
            `SELECT COUNT(*) as count FROM support_tickets WHERE portal_id = ? AND status IN ('open', 'follow_up')`,
            [portals[0].id]
        );
        await dbAdapter.run(
            'UPDATE support_portals SET assigned_count = ? WHERE id = ?',
            [countResult[0]?.count || 0, portals[0].id]
        );

        // Re-hydrate the whole ticket media so the client can render the just-sent
        // photo inline without a separate thread fetch.
        const replyMedia = (await supportMedia.listForTicket(ticket.ticket_number)).map(supportMedia.publicView);
        res.json({ success: true, entries: Support.portalThreadView(updated), media: replyMedia });
    } catch (error) {
        console.error('Portal ticket reply error:', error);
        res.status(500).json({ success: false, error: 'Failed to send reply' });
    }
});

// Mark ticket as read via portal
router.patch('/:slug/tickets/:id/mark-read', verifyPortalToken, async (req, res) => {
    try {
        const { slug, id } = req.params;

        if (slug !== req.portal.slug) {
            return res.status(403).json({ error: 'Portal mismatch' });
        }

        // Verify ticket belongs to portal
        const portals = await dbAdapter.query(
            'SELECT * FROM support_portals WHERE slug = ?',
            [slug]
        );

        if (!portals || portals.length === 0) {
            return res.status(404).json({ error: 'Portal not found' });
        }

        const portal = portals[0];
        const ownedTicket = await ticketInPortalOr403(portal, id);
        if (!ownedTicket) {
            return res.status(403).json({ error: 'Ticket not found in this portal' });
        }

        await dbAdapter.query(
            `UPDATE support_tickets SET is_read = true WHERE id = ?`,
            [id]
        );

        // Invalidate portal ticket cache
        caches.tickets.keys().filter(k => k.startsWith('portal_tickets_full:')).forEach(k => caches.tickets.delete(k));

        res.json({ success: true, message: 'Ticket marked as read' });
    } catch (error) {
        console.error('Portal mark ticket as read error:', error);
        res.status(500).json({ success: false, error: 'Failed to mark ticket as read' });
    }
});

// ── Customer Details (aggregated: customer info + orders + returns) ──
// Phone numbers are stored in wildly different formats across tables:
//   tickets: 917499609179  (digits, country code)
//   store_shoppers: +91 8756560652, +916386146008 (+ prefix, spaces)
//   orders: 916000525998  (digits, country code)
// Solution: normalize by stripping all non-digits in SQL via REGEXP_REPLACE,
// then compare against the cleaned input phone.
//
// store_shoppers is the primary order source (every Shopify order creates a row).
// The orders table adds tracking data (AWB, courier, tracking_url).
// We merge both: store_shoppers for order details + orders for tracking info.
router.get('/:slug/customers/:phone/details', verifyPortalToken, async (req, res) => {
    try {
        const { slug, phone } = req.params;
        if (slug !== req.portal.slug) {
            return res.status(403).json({ error: 'Portal mismatch' });
        }

        // Strip to digits only — this is the canonical comparison key
        const digits = phone.replace(/\D/g, '');
        const localDigits = digits.startsWith('91') && digits.length > 10 ? digits.slice(2) : digits;
        const intlDigits = !digits.startsWith('91') ? '91' + digits : digits;
        const digitVariants = [...new Set([digits, localDigits, intlDigits])];
        const placeholders = digitVariants.map(() => '?').join(',');

        console.log(`[PORTAL DETAILS] Looking up customer for phone=${phone}, digitVariants=${digitVariants.join(',')}`);

        // Parallel fetch: store_shoppers (orders+customer info), orders (tracking), returns server
        const [shoppers, trackingOrders, returnsResult] = await Promise.all([
            // ALL store_shoppers rows for this phone — these are the customer's orders
            dbAdapter.query(
                `SELECT phone, name, email, order_id, items_json, order_total, payment_method,
                        status, address, city, province, zip, country, delivery_type, source,
                        customer_message, created_at
                 FROM store_shoppers
                 WHERE REGEXP_REPLACE(COALESCE(phone, ''), '[^0-9]', '', 'g') IN (${placeholders})
                 ORDER BY created_at DESC LIMIT 50`,
                digitVariants
            ),
            // Tracking data from orders table — match by phone OR by order_id from shoppers
            dbAdapter.query(
                `SELECT * FROM orders
                 WHERE customer_phone IN (${placeholders})
                    OR REGEXP_REPLACE(COALESCE(customer_phone, ''), '[^0-9]', '', 'g') IN (${placeholders})
                 ORDER BY created_at DESC LIMIT 50`,
                [...digitVariants, ...digitVariants]
            ),
            // Returns/exchanges from external server
            (async () => {
                const baseUrl = process.env.RETURNS_SERVER_URL;
                const token = process.env.WHATSAPP_INTERNAL_TOKEN;
                if (!baseUrl) return { connected: false, requests: [] };
                try {
                    const axios = require('axios');
                    const resp = await axios.get(
                        `${baseUrl.replace(/\/$/, '')}/api/internal/inventory-open-requests`,
                        { params: { window: 60 }, headers: { 'x-internal-token': token || '' }, timeout: 15000 }
                    );
                    if (!resp.data?.success) return { connected: false, requests: [] };
                    return { connected: true, requests: Array.isArray(resp.data.requests) ? resp.data.requests : [] };
                } catch (err) {
                    console.warn(`[PORTAL DETAILS] Returns server fetch failed: ${err.message}`);
                    return { connected: false, requests: [] };
                }
            })()
        ]);

        // Build tracking lookup by order_id — start with orders table
        const trackingByOrderId = new Map();
        for (const o of (trackingOrders || [])) {
            if (o.order_id) trackingByOrderId.set(String(o.order_id), o);
        }

        // Also query shipments table (authoritative source for tracking data)
        const shopperOrderIds = [...new Set((shoppers || []).map(s => String(s.order_id)))];
        if (shopperOrderIds.length > 0) {
            const oidPlaceholders = shopperOrderIds.map(() => '?').join(',');
            try {
                const shipments = await dbAdapter.query(
                    `SELECT order_id, awb, courier_name, tracking_url, status, carrier
                     FROM shipments
                     WHERE order_id IN (${oidPlaceholders})
                       AND status NOT IN ('cancelled', 'failed')
                     ORDER BY created_at DESC`,
                    [...shopperOrderIds]
                );
                for (const s of (shipments || [])) {
                    const oid = String(s.order_id);
                    const existing = trackingByOrderId.get(oid) || {};
                    // Shipments data takes priority for tracking fields
                    trackingByOrderId.set(oid, {
                        ...existing,
                        order_id: s.order_id,
                        awb: s.awb || existing.awb,
                        courier_name: s.courier_name || s.carrier || existing.courier_name,
                        tracking_url: s.tracking_url || existing.tracking_url,
                        shiprocket_order_id: existing.shiprocket_order_id,
                        expected_delivery: existing.expected_delivery
                    });
                }
                console.log(`[PORTAL DETAILS] Shipments lookup: ${shipments?.length || 0} rows for ${shopperOrderIds.size} orders`);
            } catch (err) {
                console.warn(`[PORTAL DETAILS] Shipments lookup failed: ${err.message}`);
            }
        }

        // Build unified order list from store_shoppers, enriched with tracking data
        const orders = (shoppers || []).map(s => {
            const tracking = trackingByOrderId.get(String(s.order_id));
            // Parse items_json if present
            let items = [];
            try {
                if (s.items_json) {
                    const parsed = JSON.parse(s.items_json);
                    items = Array.isArray(parsed) ? parsed : [parsed];
                }
            } catch (_) {}

            return {
                order_id: s.order_id,
                status: s.status || 'pending',
                created_at: s.created_at,
                total: s.order_total,
                payment_method: s.payment_method,
                product_name: items.length ? items.map(i => i.name || i.title || '').filter(Boolean).join(', ') : null,
                items,
                address: s.address ? [s.address, s.city, s.province, s.zip, s.country].filter(Boolean).join(', ') : null,
                city: s.city,
                province: s.province,
                delivery_type: s.delivery_type,
                // Tracking data from orders + shipments tables
                awb: tracking?.awb || null,
                courier_name: tracking?.courier_name || null,
                tracking_url: tracking?.tracking_url || null,
                shiprocket_order_id: tracking?.shiprocket_order_id || null,
                expected_delivery: tracking?.expected_delivery || null
            };
        });

        // If store_shoppers had no rows but orders table did, include those too
        const includedOrderIds = new Set(orders.map(o => String(o.order_id)));
        for (const to of (trackingOrders || [])) {
            if (!includedOrderIds.has(String(to.order_id))) {
                orders.push({
                    order_id: to.order_id,
                    status: to.status || 'pending',
                    created_at: to.created_at,
                    total: to.total,
                    payment_method: to.payment_method,
                    product_name: to.product_name || null,
                    items: [],
                    address: null,
                    awb: to.awb || null,
                    courier_name: to.courier_name || null,
                    tracking_url: to.tracking_url || null,
                    shiprocket_order_id: to.shiprocket_order_id || null,
                    expected_delivery: to.expected_delivery || null
                });
            }
        }

        // Sort by date descending
        orders.sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));

        // Build customer profile from first store_shoppers row
        const firstShopper = shoppers?.[0];
        const customer = {
            name: firstShopper?.name || null,
            phone: firstShopper?.phone || phone,
            email: firstShopper?.email || null,
            city: firstShopper?.city || null,
            province: firstShopper?.province || null,
            totalOrders: orders.length,
            firstOrderAt: orders.length ? orders[orders.length - 1].created_at : null,
            lastOrderAt: orders.length ? orders[0].created_at : null
        };

        // Filter returns/exchanges to this customer's orders (fuzzy match on order_number)
        const allOrderIds = orders.map(o => String(o.order_id));
        const orderNums = new Set(allOrderIds);
        allOrderIds.forEach(id => {
            const numeric = id.replace(/\D/g, '');
            if (numeric) orderNums.add(numeric);
        });
        const customerReturns = (returnsResult.requests || []).filter(r => {
            const rn = String(r.order_number);
            const rnNumeric = rn.replace(/\D/g, '');
            return orderNums.has(rn) || orderNums.has(rnNumeric);
        });

        console.log(`[PORTAL DETAILS] ${orders.length} orders (${shoppers?.length || 0} from shoppers, ${trackingOrders?.length || 0} tracking), ${customerReturns.length} returns for ${phone}`);

        res.json({
            success: true,
            customer,
            orders: orders.slice(0, 50),
            returns: customerReturns,
            returnsConnected: returnsResult.connected
        });
    } catch (error) {
        console.error('[PORTAL DETAILS] Error:', error);
        res.status(500).json({ success: false, error: 'Failed to fetch customer details', details: error.message });
    }
});

// Get all-time orders by phone from local database (portal-scoped)
router.get('/:slug/customers/:phone/all-orders', verifyPortalToken, async (req, res) => {
    try {
        const { slug, phone } = req.params;
        
        if (slug !== req.portal.slug) {
            return res.status(403).json({ error: 'Portal mismatch' });
        }
        
        console.log(`[PORTAL ALL ORDERS] Fetching all-time orders from database for: ${phone}`);
        
        // Capped at 50 most recent orders to bound DB egress (portal history use)
        const orders = await dbAdapter.query(
            'SELECT * FROM orders WHERE customer_phone = ? ORDER BY created_at DESC LIMIT 50',
            [phone]
        );
        
        const cleanPhone = phone.replace(/\D/g, '');
        const formattedPhone = cleanPhone.startsWith('91') ? `+${cleanPhone}` : `+91${cleanPhone}`;
        
        console.log(`[PORTAL ALL ORDERS] Found ${(orders || []).length} orders for ${phone}`);
        
        res.json({ success: true, phone: formattedPhone, orders: orders || [], source: 'database' });
    } catch (error) {
        console.error('Portal all orders error:', error);
        res.status(500).json({ 
            success: false,
            error: 'Failed to fetch orders from database',
            details: error.message 
        });
    }
});

// ── Media Attachments ────────────────────────────────────────

// Get attachments for a customer phone (portal-scoped)
router.get('/:slug/attachments/:phone', verifyPortalToken, async (req, res) => {
    try {
        const { slug, phone } = req.params;
        if (slug !== req.portal.slug) return res.status(403).json({ error: 'Portal mismatch' });

        const hasAccess = await verifyPhoneInPortal(phone, req.portal);
        if (!hasAccess) return res.status(403).json({ error: 'Phone not associated with this portal' });

        const mediaService = require('../services/mediaService');
        const attachments = await mediaService.getAttachmentsForPhone(phone, 100);

        // Merge in Cloudinary-backed lifecycle media (with live delivery
        // status) so the portal chat renders real status chips, not a
        // hard-coded tick. Shaped like a legacy attachment so the existing
        // chronological merge keeps working.
        let lifecycle = [];
        try {
            const rows = await supportMedia.listForPortalPhone(phone);
            lifecycle = rows.map(r => {
                const v = supportMedia.publicView(r);
                return {
                    id: v.id,
                    source: 'support_media',
                    file_type: 'image',
                    file_url: v.full_url,
                    thumbnail_url: v.thumb_url,
                    direction: r.direction,
                    mime_type: r.mime_type,
                    file_size: r.file_size,
                    upload_status: v.upload_status,
                    delivery_status: v.delivery_status,
                    // dimensions let the chat lay the photo bubble out before
                    // the picture finishes decoding (no layout jump)
                    width: v.width,
                    height: v.height,
                    expired: v.expired,
                    created_at: r.created_at
                };
            });
        } catch (mediaErr) {
            console.error('[Portal] lifecycle media merge skipped:', mediaErr.message);
        }

        res.json({ success: true, attachments, media: lifecycle });
    } catch (error) {
        console.error('Portal attachments error:', error);
        res.status(500).json({ error: 'Failed to fetch attachments' });
    }
});

// Upload & send an image to a customer from the portal
router.post('/:slug/chat/send-image', verifyPortalToken, upload.single('image'), async (req, res) => {
    try {
        const { slug } = req.params;
        const { phone, caption = '' } = req.body;

        if (slug !== req.portal.slug) return res.status(403).json({ error: 'Portal mismatch' });
        if (!phone || !req.file) return res.status(400).json({ error: 'Phone and image file are required' });

        const hasAccess = await verifyPhoneInPortal(phone, req.portal);
        if (!hasAccess) return res.status(403).json({ error: 'Phone not associated with this portal' });

        // Upload to Supabase Storage (pass file path — avoids buffer copy)
        const mediaService = require('../services/mediaService');
        const uploaded = await mediaService.uploadFromFilePath(req.file.path, req.file.originalname, req.file.mimetype);

        // Cleanup multer temp file
        try { require('fs').unlinkSync(req.file.path); } catch (e) { /* ignore */ }

        // Send via WhatsApp
        const cleanPhone = phone.replace(/\D/g, '');
        const formattedPhone = cleanPhone.startsWith('91') ? `+${cleanPhone}` : `+91${cleanPhone}`;
        await whatsappService.sendImage(formattedPhone, uploaded.fileUrl, caption, 'manual_reply');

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
            fileType: 'image',
            fileName: uploaded.fileName,
            fileSize: uploaded.fileSize,
            mimeType: uploaded.mimeType,
            caption,
            direction: 'outgoing'
        });

        res.json({ success: true, message: 'Image sent', fileUrl: uploaded.fileUrl });
    } catch (error) {
        console.error('Portal send image error:', error);
        res.status(500).json({ error: 'Failed to send image', details: error.message });
    }
});

// Upload & send ANY file type (document, video, audio, image) from the portal
router.post('/:slug/chat/send-file', verifyPortalToken, upload.single('file'), async (req, res) => {
    try {
        const { slug } = req.params;
        const { phone, caption = '' } = req.body;

        if (slug !== req.portal.slug) return res.status(403).json({ error: 'Portal mismatch' });
        if (!phone || !req.file) return res.status(400).json({ error: 'Phone and file are required' });

        const hasAccess = await verifyPhoneInPortal(phone, req.portal);
        if (!hasAccess) return res.status(403).json({ error: 'Phone not associated with this portal' });

        const mediaService = require('../services/mediaService');
        const mimeType = req.file.mimetype || 'application/octet-stream';
        const uploaded = await mediaService.uploadFromFilePath(req.file.path, req.file.originalname, mimeType);

        // Cleanup multer temp file
        try { require('fs').unlinkSync(req.file.path); } catch (e) { /* ignore */ }

        // Send via WhatsApp using the correct media type
        const cleanPhone = phone.replace(/\D/g, '');
        const formattedPhone = cleanPhone.startsWith('91') ? `+${cleanPhone}` : `+91${cleanPhone}`;
        await mediaService.sendMediaToCustomer(formattedPhone, uploaded.fileUrl, mimeType, uploaded.fileName, caption);

        // Determine file type category for DB record
        let fileType = 'document';
        if (mimeType.startsWith('image/')) fileType = 'image';
        else if (mimeType.startsWith('video/')) fileType = 'video';
        else if (mimeType.startsWith('audio/')) fileType = 'audio';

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
            fileType,
            fileName: uploaded.fileName,
            fileSize: uploaded.fileSize,
            mimeType: uploaded.mimeType,
            caption,
            direction: 'outgoing'
        });

        res.json({ success: true, message: `${fileType} sent`, fileUrl: uploaded.fileUrl });
    } catch (error) {
        console.error('Portal send file error:', error);
        res.status(500).json({ error: 'Failed to send file', details: error.message });
    }
});

// ============================================================
// Cloudinary signed browser direct-upload + send-media (portal)
// ============================================================

// 1. Signed upload intent for one image the agent is about to attach.
router.post('/:slug/chat/media/intent', verifyPortalToken, async (req, res) => {
    try {
        const { slug } = req.params;
        if (slug !== req.portal.slug) return res.status(403).json({ error: 'Portal mismatch' });
        if (!supportCloudinary.isConfigured()) {
            return res.status(503).json({ error: 'Image upload is not configured' });
        }
        const intent = await supportMedia.createIntent({
            channel: req.body && req.body.channel ? req.body.channel : 'whatsapp',
            ticketRef: (req.body && req.body.ticket_ref) || null,
            direction: 'outgoing',
            actor: `portal:${slug}`
        });
        res.json(intent);
    } catch (error) {
        console.error('Portal media intent error:', error.message);
        res.status(500).json({ error: 'Failed to start upload' });
    }
});

// 2. Confirm a browser upload landed in our Cloudinary before sending.
router.post('/:slug/chat/media/:id/finalize', verifyPortalToken, async (req, res) => {
    try {
        const { slug } = req.params;
        if (slug !== req.portal.slug) return res.status(403).json({ error: 'Portal mismatch' });
        const row = await supportMedia.getById(req.params.id);
        if (!row) return res.status(404).json({ error: 'Media not found' });
        const updated = await supportMedia.finalize({ mediaId: row.id });
        res.json({ media: supportMedia.publicView(updated) });
    } catch (error) {
        console.error('Portal media finalize error:', error.message);
        res.status(400).json({ error: error.message || 'Failed to confirm upload' });
    }
});

// 3. Retry a failed upload.
router.post('/:slug/chat/media/:id/retry', verifyPortalToken, async (req, res) => {
    try {
        const { slug } = req.params;
        if (slug !== req.portal.slug) return res.status(403).json({ error: 'Portal mismatch' });
        const row = await supportMedia.getById(req.params.id);
        if (!row) return res.status(404).json({ error: 'Media not found' });
        const fresh = await supportMedia.retry({ mediaId: row.id });
        res.json(fresh);
    } catch (error) {
        console.error('Portal media retry error:', error.message);
        res.status(400).json({ error: error.message || 'Failed to retry upload' });
    }
});

// 4. Send one or more already-finalized images to the customer over the
//    ticket's own channel (WhatsApp or Instagram), correlating the WhatsApp
//    message id so the async delivery webhook can advance the status.
router.post('/:slug/chat/send-media', verifyPortalToken, async (req, res) => {
    try {
        const { slug } = req.params;
        const { phone, caption = '', media_ids = [] } = req.body;

        if (slug !== req.portal.slug) return res.status(403).json({ error: 'Portal mismatch' });
        if (!phone || !Array.isArray(media_ids) || !media_ids.length) {
            return res.status(400).json({ error: 'Phone and media_ids are required' });
        }
        if (media_ids.length > supportMedia.MAX_PER_MESSAGE) {
            return res.status(400).json({ error: `Only ${supportMedia.MAX_PER_MESSAGE} images per message` });
        }

        const hasAccess = await verifyPhoneInPortal(phone, req.portal);
        if (!hasAccess) return res.status(403).json({ error: 'Phone not associated with this portal' });

        // Resolve the ticket's channel + identity.
        const ticketRows = await dbAdapter.query(
            `SELECT id, ticket_number, channel, ig_user_id FROM support_tickets
             WHERE customer_phone = ? AND status != 'resolved'
             ORDER BY created_at DESC LIMIT 1`,
            [phone]
        );
        const ticket = ticketRows?.[0] || null;
        const ticketChannel = ticket?.channel || 'whatsapp';
        const igUserId = ticket?.ig_user_id;

        const cleanPhone = phone.replace(/\D/g, '');
        const formattedPhone = cleanPhone.startsWith('91') ? `+${cleanPhone}` : `+91${cleanPhone}`;

        const rows = await supportMedia.getByIds(media_ids);
        const results = [];

        for (const row of rows) {
            // Never send media that hasn't finalized into our account.
            if (row.upload_status !== supportMedia.STATUS.UPLOADED) {
                results.push({ id: row.id, status: 'failed', error: 'Not uploaded' });
                continue;
            }

            await supportMedia.setStatus(row.id, supportMedia.STATUS.SENDING);
            const url = supportCloudinary.optimizedUrl(row.public_id);

            try {
                if (ticketChannel === 'instagram' && igUserId) {
                    const instagramService = require('../services/instagramService');
                    const igResult = await instagramService.sendImage(igUserId, url, caption || null);
                    if (igResult && igResult.blocked) {
                        await supportMedia.markFailed(row.id, igResult.reason || 'IG window expired');
                        results.push({ id: row.id, status: 'failed', error: igResult.reason });
                        continue;
                    }
                    // Instagram has no delivery-receipt webhook → stay at 'sent'.
                    // Persist ticket_ref too so listForPortalPhone can find the
                    // row (the lifecycle chat list joins on ticket_number).
                    await dbAdapter.run(
                        `UPDATE support_media SET upload_status = 'sent', ticket_ref = ?, thread_entry_idx = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
                        [ticket?.ticket_number || row.ticket_ref, row.id]
                    );
                    results.push({ id: row.id, status: 'sent', channel: 'instagram' });
                } else {
                    const wa = await whatsappService.sendImage(formattedPhone, url, caption || '', 'manual_reply');
                    const waMsgId = wa?.messages?.[0]?.id || null;
                    // Persist ticket_ref + correlate the wamid so the async
                    // webhook resolves delivered/read/failed on this row.
                    await dbAdapter.run(
                        `UPDATE support_media SET ticket_ref = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
                        [ticket?.ticket_number || row.ticket_ref, row.id]
                    );
                    await supportMedia.recordWaMessageId(row.id, waMsgId);
                    results.push({ id: row.id, status: 'sent', channel: 'whatsapp', wa_message_id: waMsgId });
                }
            } catch (sendErr) {
                await supportMedia.markFailed(row.id, sendErr.message);
                results.push({ id: row.id, status: 'failed', error: sendErr.message });
            }
        }

        res.json({ success: true, sent: results });
    } catch (error) {
        console.error('Portal send media error:', error);
        res.status(500).json({ error: 'Failed to send media', details: error.message });
    }
});

// 5. Re-arm a media row that failed at the SEND stage (asset is already in
//    Cloudinary) so the client can re-invoke send-media for it.
router.post('/:slug/chat/retry-media/:id', verifyPortalToken, async (req, res) => {
    try {
        const { slug } = req.params;
        if (slug !== req.portal.slug) return res.status(403).json({ error: 'Portal mismatch' });
        const row = await supportMedia.getById(req.params.id);
        if (!row) return res.status(404).json({ error: 'Media not found' });
        if (row.upload_status !== supportMedia.STATUS.FAILED) {
            return res.status(400).json({ error: 'Only failed media can be retried' });
        }
        // Only push back to 'uploaded' if the asset really made it to Cloudinary.
        try {
            const fresh = await supportMedia.finalize({ mediaId: row.id });
            res.json({ media: supportMedia.publicView(fresh) });
        } catch (e) {
            res.status(400).json({ error: 'Asset missing from Cloudinary — re-upload required' });
        }
    } catch (error) {
        console.error('Portal retry media error:', error.message);
        res.status(400).json({ error: error.message || 'Failed to retry send' });
    }
});

module.exports = router;
