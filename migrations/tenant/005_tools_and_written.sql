-- Stage 5, step 1: the tool registry reaches the journal (D-089, D-090).
--
-- batches.tool_id: which tool of the registry made the batch -
-- `catalog.edit.inline` for an edit of a cell. The usage of each tool is
-- counted from it, and the points of stage 7 are charged by it
-- (docs/mintwort-platform-foundations.md, §1.5 item 7).
--
-- batches.products_applied: how many different products the batch wrote -
-- by our own mutation, or by one whose answer was lost and a read then found
-- our value in Shopify (Q-045). A value Shopify already held, with nothing
-- sent, is not counted. It is what a batch will cost in points (§3.3: one
-- point is one changed product, whatever the number of its fields and
-- variants). Settled with the batch's other counters, from its changes.
--
-- changes.remote_applied_at: when Shopify recorded our write - the product's
-- updatedAt as the mutation answered, or as the read that settled a lost
-- answer saw it. Shopify's clock: compared only with Shopify's own times,
-- the `updated_at` of a later webhook (D-050; D-071 item 5). NULL for a change
-- that was not written by us, including every change made before this step.
--
-- Batches made before this step are edits of a cell - the only kind there
-- was - and get that tool. Their products_applied stays 0: which of their
-- changes were written by us and which were already in Shopify was not
-- recorded.

ALTER TABLE `batches`
  ADD COLUMN IF NOT EXISTS `tool_id` VARCHAR(64) NULL AFTER `kind`,
  ADD COLUMN IF NOT EXISTS `products_applied` INT UNSIGNED NOT NULL DEFAULT 0 AFTER `applied`,
  ADD INDEX IF NOT EXISTS `idx_batches_tool` (`tool_id`, `created_at`);

ALTER TABLE `changes`
  ADD COLUMN IF NOT EXISTS `remote_applied_at` DATETIME(3) NULL AFTER `applied_at`;

UPDATE `batches` SET `tool_id` = 'catalog.edit.inline' WHERE `tool_id` IS NULL AND `kind` = 'inline_edit';
