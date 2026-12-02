-- Stage 6, step 3 (D-114 item 3): why an operation stopped when no person
-- stopped it. The one check of access refused its author a portion - the right
-- taken away on Access, the Shopify permissions cut, the tool gone from the
-- registry - and the worker stopped it as a Stop does: what was written stays,
-- what was not sent is discarded. stop_reason is the check's code (no_right,
-- shopify_scope, not_registered, unknown_tool, tool_retired, ...); the bar and
-- the history say it in words. NULL for a person's Stop: stopped_by says who.
--
-- Safe to run again (migrate.js).

ALTER TABLE `batches`
  ADD COLUMN IF NOT EXISTS `stop_reason` VARCHAR(32) NULL AFTER `stopped_by`;
