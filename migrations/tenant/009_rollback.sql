-- Stage 5, step 6 (D-101 item 5, D-102): the rollback of a mass operation - an
-- operation of its own, with a preview, a confirmation by number, the bar, the
-- queue and the rule of overlap, written by the same portions.
--
-- batches.kind 'rollback' (DATA_MODEL named it in advance), tool_id
-- catalog.bulk.rollback: free, and not itself rolled back (D-102 item 1).
-- batches.rollback_of: the operation it rolls back. Its index answers "which
-- rollbacks has this operation had".
--
-- batches.queue_released_for: the rollback whose confirmation released the
-- queue this operation held with its discrepancies (D-101 item 5: "the start of
-- the rollback releases the pause; record who and why"). Who is
-- queue_released_by, as for "Continue the queue"; why is this column - NULL
-- for that button, the rollback's id for a rollback.
--
-- operation_draft_items.outcome gets two outcomes of a rollback's preview, a
-- value it will not touch because it changed after the operation: `later` -
-- through Mintwort, a newer edit of the field; `outside` - by another program,
-- the mirror holds a value that is neither the operation's nor the one before
-- it. source_change_id: the row of the operation rolled back that the item
-- returns - what it expects in Shopify, and which of the field's edits are
-- newer than it. operation_drafts counts the two outcomes as it counts the
-- others.
--
-- Safe to run again (migrate.js).

ALTER TABLE `batches`
  ADD COLUMN IF NOT EXISTS `rollback_of` BIGINT UNSIGNED NULL AFTER `tool_id`,
  ADD COLUMN IF NOT EXISTS `queue_released_for` BIGINT UNSIGNED NULL AFTER `queue_released_by`;

ALTER TABLE `batches`
  ADD INDEX IF NOT EXISTS `idx_batches_rollback_of` (`rollback_of`);

ALTER TABLE `operation_drafts`
  ADD COLUMN IF NOT EXISTS `items_later` INT UNSIGNED NOT NULL DEFAULT 0 AFTER `items_invalid`,
  ADD COLUMN IF NOT EXISTS `items_outside` INT UNSIGNED NOT NULL DEFAULT 0 AFTER `items_later`;

ALTER TABLE `operation_draft_items`
  MODIFY COLUMN `outcome` ENUM('change','same','invalid','later','outside') NOT NULL,
  ADD COLUMN IF NOT EXISTS `source_change_id` BIGINT UNSIGNED NULL AFTER `extension`;
