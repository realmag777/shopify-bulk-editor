-- Traces for the two things stage 0 acceptance found missing around
-- shop/redact (Q-016, Q-017).
--
-- IF NOT EXISTS on every clause: DDL in MariaDB commits implicitly, so a file
-- that fails halfway must still be safe to run again (ARCHITECTURE, section 5).

-- Q-016. A redacted shop can come back: for an embedded app, opening it with a
-- verified ID token IS the installation, so the revival path is the same code
-- as a first install and we cannot tell the two apart. Reviving is allowed, but
-- it stops being invisible - it is counted and timestamped here, in sbe_core,
-- so the record outlives the shop database it refers to.
ALTER TABLE `shops`
  ADD COLUMN IF NOT EXISTS `revived_at` DATETIME(3) NULL AFTER `uninstalled_at`,
  ADD COLUMN IF NOT EXISTS `revived_count` INT NOT NULL DEFAULT 0 AFTER `revived_at`;

-- Q-017. Until now shop/redact deleted its own journal row along with the rest
-- of the shop's, so nothing in the database recorded that the erasure had been
-- carried out, and deduplication for that delivery was lost with it.
--
-- The row is now kept and tagged. Topic, shop domain and processed_at are
-- already on it, which is the whole trace: what was asked, for which shop, and
-- when it was done.
ALTER TABLE `webhook_log`
  ADD COLUMN IF NOT EXISTS `compliance_action` VARCHAR(32) NULL AFTER `status`;

-- Routine pruning removes deliveries older than 30 days. A compliance record is
-- evidence that a legal request was honoured and must not disappear on a
-- schedule, so the pruning query skips these rows; this index keeps that cheap.
CREATE INDEX IF NOT EXISTS `idx_webhook_log_compliance`
  ON `webhook_log` (`compliance_action`, `received_at`);
