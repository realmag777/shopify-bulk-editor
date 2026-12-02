-- Stage 7, step 1, the reviewer's round 2 on the code (R-43) and the
-- Director's C-3.
--
-- What a trial's piece remembers of the cycle it left (I-153), in place of
-- carry_absorb (core/006): a reserve open when the piece began settles first
-- against this picture - as it would have settled just before the piece - and
-- then the piece's max is taken again: max(B* + ΔB, T* + ΔT) − max(B*, T*).
--   carry_key          - the cycle left (core/006);
--   carry_balance      - B*: the balance then, and what such reserves have
--                        brought back to it since;
--   carry_points       - T*: the piece's points, and what the trial's own
--                        reserves have left since (the trial's remaining);
--   carry_reserve_id   - the shop's last reserve then: only reserves up to it
--                        are of the picture;
--   carry_free_index, carry_free_allotted, carry_free_spent - when the cycle
--                        left was Free: its month, its ceiling and what the
--                        month had spent, so that a reserve of the plan the
--                        shop had left for Free comes back up to that ceiling
--                        as it would have then.
-- NULL - nothing carries. Every change of cycle other than a top-up and a join
-- sets them all to NULL; a trial's piece sets them anew.
--
-- free_only_spent goes (C-3): what the Free month has spent is every spend
-- since it began, on any plan - Q-068 (a), the default and the recommendation;
-- the other variant is not built.
--
-- IF EXISTS / IF NOT EXISTS: safe to run again after a partial failure
-- (ARCHITECTURE, section 5).

ALTER TABLE `shop_points`
  DROP COLUMN IF EXISTS `carry_absorb`,
  DROP COLUMN IF EXISTS `free_only_spent`,
  ADD COLUMN IF NOT EXISTS `carry_balance`       INT NULL AFTER `carry_key`,
  ADD COLUMN IF NOT EXISTS `carry_points`        INT NULL AFTER `carry_balance`,
  ADD COLUMN IF NOT EXISTS `carry_reserve_id`    BIGINT UNSIGNED NULL AFTER `carry_points`,
  ADD COLUMN IF NOT EXISTS `carry_free_index`    INT NULL AFTER `carry_reserve_id`,
  ADD COLUMN IF NOT EXISTS `carry_free_allotted` INT NULL AFTER `carry_free_index`,
  ADD COLUMN IF NOT EXISTS `carry_free_spent`    INT NULL AFTER `carry_free_allotted`;
