-- Stage 7, step 4c (plan of step 4, the reviewer's rounds 1-3: R-106, R-108,
-- R-115, R-116, R-120, R-122, R-123; Q-068, Q-069, Q-073).
--
-- shop_points.leave_at, leave_rule - the shop goes over to Free at leave_at
-- (our clock: NOW(3) or worked out from it) by leave_rule (enterFree: cut or
-- fresh). Until then its figures are those of the cycle it is leaving. Every
-- leaving goes this one way (R-116): set by a direct answer - no subscription
-- or the default plan, after a trial or an active one (R-115 a) - and carried
-- out by catchUpWithin in the order of time, whenever it comes:
--   - a trial cancelled, or a paid plan left early with `cut` - the moment the
--     shop left: shops.uninstalled_at when the app was removed after the last
--     live answer, otherwise NOW(3) of the answer;
--   - keep_until_cycle_end, or a paid cycle that ended on its own - the end of
--     the cycle in our clock: paid_anchor_at plus the length Shopify gives
--     (cycle_end_at - cycle_start_at, both Shopify's: never compared with ours,
--     D-050); of a year - the end of its month of points (Q-068, a)).
-- Any live answer lifts it (R-115 b, R-120). NULL - no leaving set.
--
-- shop_plans.frozen, frozen_event_at - a subscription frozen by Shopify (R-108,
-- Q-073): only the feed says so (SUBSCRIPTION_FROZEN / _UNFROZEN); a direct
-- answer has no status of it and never touches it. frozen_event_at is
-- Shopify's clock - the occurredAt of the last event applied - compared only
-- with another event's occurredAt.
--
-- IF NOT EXISTS: safe to run again after a partial failure (ARCHITECTURE,
-- section 5).

ALTER TABLE `shop_points`
  ADD COLUMN IF NOT EXISTS `leave_at`   DATETIME(3) NULL AFTER `paid_month_index`,
  ADD COLUMN IF NOT EXISTS `leave_rule` ENUM('cut','fresh') NULL AFTER `leave_at`;

ALTER TABLE `shop_plans`
  ADD COLUMN IF NOT EXISTS `frozen`          TINYINT(1) NOT NULL DEFAULT 0 AFTER `cancel_at_end_of_cycle`,
  ADD COLUMN IF NOT EXISTS `frozen_event_at` DATETIME(3) NULL AFTER `frozen`;
