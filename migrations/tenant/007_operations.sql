-- Stage 5, step 3 (Q-050, D-097, D-098): a mass operation is a batch of the
-- journal, kind `bulk_edit`, and waits its turn.
--
-- batches.status gets `queued`: one mass operation runs in a shop at a time,
-- for all its staff, and the rest wait in the order the server took them -
-- by id (D-071 item3, D-098 item2). A stopped operation ends `cancelled`, as a
-- batch whose every edit was discarded always has.
--
-- batches.description: what was started - the field, the action and its
-- parameters. The bar and the history say it in words ("Price +100%, rounded
-- up to the ending .89 - 100 products").
--
-- batches.products_total: the N of "37 of 100" - the products the operation
-- changes, as the confirmation counted them. products_applied is the X
-- (tenant/005).
--
-- batches.stop_requested_at, stopped_by: when a stop was asked, on the
-- database's clock (D-050), and by whom. Rows not sent yet are discarded
-- then; the one being sent finishes.
--
-- operation_drafts.batch_id: the draft of a confirmed operation keeps its
-- frozen selection until the operation starts - the journal rows are made at
-- the start, not in the queue (D-071 item7). Such a draft has no hour
-- (expires_at NULL): the operation may wait longer than that. The rule of one
-- draft per author and tool (D-095) holds among drafts not confirmed only:
-- open_key is 1 for those and NULL for the rest, and a unique key does not
-- count NULLs - so a new preview replaces the author's open draft, never the
-- selection of an operation waiting in the queue.
--
-- The indexes by product: whether a new selection meets the products of an
-- operation queued or running on the same field (D-098 item4), and where a
-- start that was cut off goes on from.
--
-- Safe to run again (migrate.js).

ALTER TABLE `batches`
  MODIFY COLUMN `status` ENUM('queued','pending','running','done','done_with_errors','cancelled') NOT NULL DEFAULT 'pending';

ALTER TABLE `batches`
  ADD COLUMN IF NOT EXISTS `description` JSON NULL AFTER `actor`,
  ADD COLUMN IF NOT EXISTS `products_total` INT UNSIGNED NOT NULL DEFAULT 0 AFTER `total`,
  ADD COLUMN IF NOT EXISTS `stop_requested_at` DATETIME(3) NULL AFTER `finished_at`,
  ADD COLUMN IF NOT EXISTS `stopped_by` VARCHAR(64) NULL AFTER `stop_requested_at`;

ALTER TABLE `batches`
  ADD INDEX IF NOT EXISTS `idx_batches_kind_status` (`kind`, `status`, `id`);

ALTER TABLE `changes`
  ADD INDEX IF NOT EXISTS `idx_changes_batch_product` (`batch_id`, `product_id`);

ALTER TABLE `operation_drafts`
  ADD COLUMN IF NOT EXISTS `batch_id` BIGINT UNSIGNED NULL AFTER `tool_id`,
  MODIFY COLUMN `expires_at` DATETIME(3) NULL;

ALTER TABLE `operation_drafts`
  ADD COLUMN IF NOT EXISTS `open_key` TINYINT AS (IF(`batch_id` IS NULL, 1, NULL)) PERSISTENT AFTER `batch_id`;

ALTER TABLE `operation_drafts`
  DROP INDEX IF EXISTS `uq_operation_drafts_actor_tool`,
  ADD UNIQUE KEY IF NOT EXISTS `uq_operation_drafts_open` (`actor`, `tool_id`, `open_key`),
  ADD INDEX IF NOT EXISTS `idx_operation_drafts_batch` (`batch_id`);

ALTER TABLE `operation_draft_items`
  ADD INDEX IF NOT EXISTS `idx_operation_draft_items_product` (`draft_id`, `product_id`);
