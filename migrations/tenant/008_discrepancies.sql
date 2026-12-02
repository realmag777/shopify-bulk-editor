-- Stage 5, step 5 (D-071 items 5-6, accepted by D-073; plan of stage 5, step 5,
-- D-093): discrepancies with changes made outside Mintwort, the queue of
-- operations held by them, and the model of events
-- (docs/mintwort-platform-foundations.md, §5).
--
-- discrepancies: a value of a field an operation writes that another program
-- set - neither history nor the journal (D-071 item 5).
--   before_write - the compare before the write found another value in
--     Shopify: the operation's row went to conflict, the product was not
--     written. `our_value` is what the operation expected there - the row's
--     old value, what the preview showed; `their_value` what Shopify held.
--   after_write - a products/update webhook of a product the operation wrote
--     carried another value of the field, later than our last write of it and
--     inside the operation's window. `our_value` is the value we wrote last,
--     from any batch; `their_value` the webhook's.
--   change_id - the operation's journal row of that value.
--   detected_at - the database's clock. shopify_updated_at (the webhook's
--     updated_at) and written_at (when Shopify recorded our last write) are
--     Shopify's clock and are compared only with each other (D-050): the
--     difference is how long after our write the other program came (item 6).
--   dedupe_key - before:<change id> or after:<change id>:<shopify_updated_at>:
--     a webhook delivered again adds nothing.
--
-- events: what a tool or the platform tells the shop's staff - the inbox of
-- stage 8, modelled now (§5): the source (a tool id or `platform`), the type,
-- the severity, a key against duplicates, the status, and the reactions the
-- event offers - of apply, delegate to an agent, snooze, dismiss. The first
-- producer is the report of an operation's discrepancies: one event per
-- operation, its data updated and the event opened again as more are found.
-- The database's clock.
--
-- batches.queue_held_at, queue_released_at, queue_released_by: an operation
-- with discrepancies holds the shop's queue of operations when it ends, and
-- again when one is found after its end, inside its window (D-071 item 5). The
-- queue stands while an operation holds it unreleased; "Continue the queue"
-- releases it and keeps who did. The database's clock.
--
-- Safe to run again (migrate.js).

CREATE TABLE IF NOT EXISTS `discrepancies` (
  `id`                 BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `batch_id`           BIGINT UNSIGNED NOT NULL,
  `change_id`          BIGINT UNSIGNED NOT NULL,
  `product_id`         BIGINT UNSIGNED NOT NULL,
  `variant_id`         BIGINT UNSIGNED NULL,
  `field`              VARCHAR(64) NOT NULL,
  `our_value`          JSON NULL,
  `their_value`        JSON NULL,
  `source`             ENUM('before_write','after_write') NOT NULL,
  `detected_at`        DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `shopify_updated_at` DATETIME(3) NULL,
  `written_at`         DATETIME(3) NULL,
  `dedupe_key`         VARCHAR(128) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_discrepancies_dedupe` (`dedupe_key`),
  KEY `idx_discrepancies_batch` (`batch_id`, `id`),
  KEY `idx_discrepancies_source_detected` (`source`, `detected_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `events` (
  `id`            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `source`        VARCHAR(64) NOT NULL,
  `type`          VARCHAR(64) NOT NULL,
  `severity`      ENUM('info','warning','critical') NOT NULL,
  `dedupe_key`    VARCHAR(191) NOT NULL,
  `status`        ENUM('open','snoozed','applied','delegated','dismissed') NOT NULL DEFAULT 'open',
  `reactions`     JSON NOT NULL,
  `data`          JSON NOT NULL,
  `created_at`    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at`    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `snoozed_until` DATETIME(3) NULL,
  `resolved_at`   DATETIME(3) NULL,
  `resolved_by`   VARCHAR(64) NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_events_dedupe` (`dedupe_key`),
  KEY `idx_events_status_updated` (`status`, `updated_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE `batches`
  ADD COLUMN IF NOT EXISTS `queue_held_at` DATETIME(3) NULL AFTER `stopped_by`,
  ADD COLUMN IF NOT EXISTS `queue_released_at` DATETIME(3) NULL AFTER `queue_held_at`,
  ADD COLUMN IF NOT EXISTS `queue_released_by` VARCHAR(64) NULL AFTER `queue_released_at`;
