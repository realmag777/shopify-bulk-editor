-- Stage 5, step 2 (Q-048, D-095): the draft of a mass operation - the frozen
-- selection between the preview and the confirmation.
--
-- The preview writes the draft: its heading, then its items in portions - one
-- per product for a product field, one per variant for a variant field - so
-- no selection is held in memory, whatever its size (D-095: no limit). The
-- browser reads the totals and pages through the items.
--
-- One active draft per author and tool: a new preview replaces the previous
-- one (UNIQUE actor, tool_id), so ten previews while picking a percent leave
-- one draft, not ten. A draft lives an hour by the database's clock (D-050);
-- the shop's hourly reconciliation removes it after that. Only its author may
-- confirm it, and only while it has not expired. At step 3 the confirmation
-- turns its `change` items into the batch and the journal rows.
--
-- Safe to run again (migrate.js).

CREATE TABLE IF NOT EXISTS `operation_drafts` (
  `id`                BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `tool_id`           VARCHAR(64) NOT NULL,
  `actor`             VARCHAR(64) NOT NULL,
  `field`             VARCHAR(64) NOT NULL,
  `action`            VARCHAR(32) NOT NULL,
  `params`            JSON NOT NULL,
  `selection`         JSON NOT NULL,
  `status`            ENUM('building','ready') NOT NULL DEFAULT 'building',
  `products`          INT UNSIGNED NOT NULL DEFAULT 0,
  `products_changing` INT UNSIGNED NOT NULL DEFAULT 0,
  `items`             INT UNSIGNED NOT NULL DEFAULT 0,
  `items_change`      INT UNSIGNED NOT NULL DEFAULT 0,
  `items_same`        INT UNSIGNED NOT NULL DEFAULT 0,
  `items_invalid`     INT UNSIGNED NOT NULL DEFAULT 0,
  `reasons`           JSON NULL,
  `created_at`        DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `expires_at`        DATETIME(3) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_operation_drafts_actor_tool` (`actor`, `tool_id`),
  KEY `idx_operation_drafts_expires` (`expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `operation_draft_items` (
  `draft_id`   BIGINT UNSIGNED NOT NULL,
  `seq`        INT UNSIGNED NOT NULL,
  `product_id` BIGINT UNSIGNED NOT NULL,
  `variant_id` BIGINT UNSIGNED NULL,
  `outcome`    ENUM('change','same','invalid') NOT NULL,
  `old_value`  JSON NULL,
  `new_value`  JSON NULL,
  `reason`     VARCHAR(64) NULL,
  `extension`  VARCHAR(64) NULL,
  PRIMARY KEY (`draft_id`, `seq`),
  KEY `idx_operation_draft_items_outcome` (`draft_id`, `outcome`, `seq`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
