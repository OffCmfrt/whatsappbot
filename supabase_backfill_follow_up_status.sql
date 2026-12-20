-- Backfill website-channel tickets into the new follow_up lifecycle state.
--
-- Background: the Support Desk introduced a fourth queue tab "Follow-up"
-- that captures tickets where the agent has already replied and the customer
-- then spoke last. Live traffic already writes that state via
-- src/routes/supportRoutes.js (customer reply path) and both reopen paths
-- (customer portal + desk agent). This script reclassifies historical tickets
-- that were created under the older "awaiting -> open" rule so they surface
-- under the new tab.
--
-- Idempotent: only touches status='open' rows matching the predicate, so
-- re-running is a no-op once the backfill cohort is cleared.
--
-- Blast radius: rows where channel='website' AND ticket_number NOT LIKE
-- 'WDG-%' only (matches DESK_WEBSITE_COND in src/services/supportService.js).
-- WhatsApp-channel tickets and WDG- chat-widget tickets are untouched. The
-- follow_up value is already an accepted string on this column (portalRoutes
-- writes it today), so no CHECK constraint blocks the update.

BEGIN;

-- Preview first: this SELECT's count must equal the rowcount of the UPDATE below.
SELECT COUNT(*) AS preview_follow_up
FROM support_tickets
WHERE channel = 'website'
  AND ticket_number NOT LIKE 'WDG-%'
  AND status = 'open'
  AND first_response_at IS NOT NULL
  AND last_agent_at IS NOT NULL
  AND last_customer_at IS NOT NULL
  AND last_customer_at > last_agent_at;

UPDATE support_tickets
SET status = 'follow_up',
    updated_at = now()
WHERE channel = 'website'
  AND ticket_number NOT LIKE 'WDG-%'
  AND status = 'open'
  AND first_response_at IS NOT NULL
  AND last_agent_at IS NOT NULL
  AND last_customer_at IS NOT NULL
  AND last_customer_at > last_agent_at;

COMMIT;

-- Rollback (undo only this backfill cohort; live traffic that later entered
-- follow_up through the new awaiting -> customer-reply path will also match,
-- so use only if you are reverting immediately after the migration):
--   UPDATE support_tickets SET status = 'open'
--   WHERE channel = 'website' AND ticket_number NOT LIKE 'WDG-%'
--     AND status = 'follow_up'
--     AND first_response_at IS NOT NULL
--     AND last_customer_at > last_agent_at;
