-- D-128 (Q-075, option 2): a large preview - of a bulk edit or of a rollback -
-- is built by a job of the queue `preview`, not inside the request. The draft
-- says how far the job has got:
--   progress_products - products of the selection done so far;
--   progress_total    - how many the job counted when it started (M of
--                       "N of M"; its own count, so N never passes it);
--   progress_at       - when it last moved, on the database's clock (D-050) -
--                       a draft that has not moved for a while is shown as
--                       waiting for the background work (R-258);
--   failure           - why the job gave up, a code; with status 'failed'.
--
-- Added before the code that uses it (D-116 item 2).
--
-- Safe to run again (migrate.js).

ALTER TABLE `operation_drafts`
  MODIFY COLUMN `status` ENUM('building','ready','failed') NOT NULL DEFAULT 'building',
  ADD COLUMN IF NOT EXISTS `progress_products` INT UNSIGNED NULL AFTER `status`,
  ADD COLUMN IF NOT EXISTS `progress_total` INT UNSIGNED NULL AFTER `progress_products`,
  ADD COLUMN IF NOT EXISTS `progress_at` DATETIME(3) NULL AFTER `progress_total`,
  ADD COLUMN IF NOT EXISTS `failure` VARCHAR(64) NULL AFTER `progress_at`;
