-- Stage 3: the change journal as D-048 and D-064 have it.
--
-- batches.started_at: when the worker began the batch, apart from created_at,
-- when it was made. Between the two the batch waits in the queue; without both
-- the time it ran cannot be told from the time it waited. Both are MariaDB's
-- NOW(3): the web process writes one, the worker the other (D-050, D-064).
--
-- changes.replaced_by: the edit that closed this one. A newer edit of the same
-- field closes a waiting one as `discarded`, and whoever made the waiting one
-- sees "replaced", not an edit that vanished (D-064).
--
-- changes.after_id: the edit of the same field this one waits behind. A field
-- has at most two active edits - one sending, one waiting behind it - and the
-- waiting one's expected value is settled only when it is sent: the one ahead
-- applied, its new value; otherwise what the one ahead expected (D-064). The
-- link is written when the edit is made. A search afterwards could not tell
-- whether an earlier edit of the field was still under way at that moment.
--
-- idx_changes_field_status: the active edits of one field, which every new
-- edit reads under a lock (D-064).

ALTER TABLE `batches`
  ADD COLUMN IF NOT EXISTS `started_at` DATETIME(3) NULL AFTER `created_at`;

ALTER TABLE `changes`
  ADD COLUMN IF NOT EXISTS `replaced_by` BIGINT UNSIGNED NULL AFTER `status`,
  ADD COLUMN IF NOT EXISTS `after_id` BIGINT UNSIGNED NULL AFTER `replaced_by`,
  ADD INDEX IF NOT EXISTS `idx_changes_field_status` (`entity`, `entity_id`, `field`, `status`);
