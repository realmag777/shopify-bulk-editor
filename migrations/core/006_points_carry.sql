-- Stage 7, step 1, the reviewer's round 1 on the code (R-38): the outcome of
-- leaving a plan must not depend on whether a running operation settles
-- before the change or after it.
--
-- shop_points.carry_key, carry_absorb (I-151). A trial piece begins with
-- max(the balance, the piece's points) - the shop keeps the points of the
-- cycle it left when they are more (R-34). What an operation of that cycle
-- leaves, settled after the piece began, comes back as it would have had it
-- settled just before: the first carry_absorb points of it are taken up by
-- the piece (carry_absorb = max(0, the piece's points − the balance then)),
-- the rest comes back. carry_key - the cycle left; NULL - nothing carries.
-- Every other change of cycle sets both to NULL; a top-up and a join keep them.
--
-- point_reserves.free_cycle_index NULL (I-148). Free afresh after a paid
-- cycle ended (Q-069 option 1) starts the month's count from 0: the reserves
-- open at that moment count towards no Free month any more, and what is left
-- of them lapses with the cycle they were made in.
--
-- The plan's handle stays VARCHAR(64) (R-37): Shopify does not document its
-- length, so 64 is ours - config/business.json refuses a longer handle, and
-- so does saveShopPlan, with a code, rather than the column with an error.
--
-- IF NOT EXISTS and MODIFY: safe to run again after a partial failure
-- (ARCHITECTURE, section 5).

ALTER TABLE `shop_points`
  ADD COLUMN IF NOT EXISTS `carry_key`    VARCHAR(255) NULL AFTER `paid_month_index`,
  ADD COLUMN IF NOT EXISTS `carry_absorb` INT NULL AFTER `carry_key`;

ALTER TABLE `point_reserves`
  MODIFY `free_cycle_index` INT NULL;
