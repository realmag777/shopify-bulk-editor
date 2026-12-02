-- Stage 5, D-106 item 1, D-107: the cleanup of the journal after its term (D-073,
-- D-071 item 1; 90 days, core/changes/retention.js).
--
-- A batch older than the term goes with its rows - but not every batch goes
-- whole. A mass operation and a rollback keep their batch row: their rows of
-- the journal go, and batches.purged_at says when. The history and the details
-- go on showing them and say in words that they cannot be rolled back any
-- more (D-106 item 1: "they must not simply disappear in silence"); the API of
-- the rollback refuses them. An edit of a cell goes whole, batch and rows.
--
-- Safe to run again (migrate.js).

ALTER TABLE `batches`
  ADD COLUMN IF NOT EXISTS `purged_at` DATETIME(3) NULL AFTER `queue_released_for`;
