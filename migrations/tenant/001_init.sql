-- Tenant schema: one database per shop, sbe_t_<shops.id>.
--
-- The mirror tables hold CONFIRMED Shopify state and nothing else. Unsent edits
-- live in `changes` and are drawn on top of the mirror in the interface. That
-- is what lets a webhook write Shopify's truth into the mirror unconditionally,
-- without ever having to recognise the echo of our own write
-- (ARCHITECTURE, section 7).
--
-- No foreign keys between tenant tables: they would get in the way of the bulk
-- upserts a full sync does. Deleting a product also deletes its variants, and
-- that is done in code, in one transaction (DATA_MODEL, section 2).

-- Products: confirmed Shopify state.
CREATE TABLE IF NOT EXISTS `products` (
  -- Numeric Shopify id, taken out of the GID.
  `id`                BIGINT UNSIGNED NOT NULL,
  `gid`               VARCHAR(64) NOT NULL,
  `title`             VARCHAR(255) NOT NULL DEFAULT '',
  `handle`            VARCHAR(255) NOT NULL DEFAULT '',
  `status`            VARCHAR(16) NOT NULL DEFAULT '',
  `vendor`            VARCHAR(255) NULL,
  `product_type`      VARCHAR(255) NULL,
  `tags`              TEXT NULL,
  `variants_count`    INT NOT NULL DEFAULT 0,
  -- Price range, so a multi-variant product can show "min - max" in the table
  -- without joining variants on every list request.
  `price_min`         DECIMAL(18,4) NULL,
  `price_max`         DECIMAL(18,4) NULL,
  `image_url`         VARCHAR(1024) NULL,
  -- Fields not promoted to columns yet. Keeping the node means a new column
  -- later does not require a full resync.
  `raw`               JSON NULL,
  `updated_at_remote` DATETIME(3) NOT NULL,
  `synced_at`         DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  KEY `idx_products_title` (`title`),
  KEY `idx_products_status` (`status`),
  KEY `idx_products_vendor` (`vendor`),
  KEY `idx_products_type` (`product_type`),
  KEY `idx_products_updated_remote` (`updated_at_remote`),
  -- Search by title uses FULLTEXT; the plain index above still serves sorting.
  FULLTEXT KEY `ft_products_title` (`title`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `variants` (
  `id`                 BIGINT UNSIGNED NOT NULL,
  `gid`                VARCHAR(64) NOT NULL,
  `product_id`         BIGINT UNSIGNED NOT NULL,
  -- 'Default Title' on a single-variant product.
  `title`              VARCHAR(255) NOT NULL DEFAULT '',
  `sku`                VARCHAR(255) NULL,
  `barcode`            VARCHAR(255) NULL,
  `price`              DECIMAL(18,4) NOT NULL DEFAULT 0,
  `compare_at_price`   DECIMAL(18,4) NULL,
  `position`           INT NOT NULL DEFAULT 1,
  `selected_options`   JSON NULL,
  -- Kept for stock work on later stages.
  `inventory_item_id`  BIGINT UNSIGNED NULL,
  `raw`                JSON NULL,
  `updated_at_remote`  DATETIME(3) NOT NULL,
  `synced_at`          DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  KEY `idx_variants_product` (`product_id`),
  KEY `idx_variants_sku` (`sku`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- One user or agent operation.
CREATE TABLE IF NOT EXISTS `batches` (
  `id`          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  -- inline_edit on stage 3; later bulk, rollback, mcp.
  `kind`        VARCHAR(32) NOT NULL,
  `source`      ENUM('ui','mcp','ext','system') NOT NULL DEFAULT 'ui',
  -- Staff member id from the ID token, or an extension name.
  `actor`       VARCHAR(64) NULL,
  `total`       INT NOT NULL DEFAULT 0,
  `applied`     INT NOT NULL DEFAULT 0,
  `failed`      INT NOT NULL DEFAULT 0,
  `conflicts`   INT NOT NULL DEFAULT 0,
  `status`      ENUM('pending','running','done','done_with_errors','cancelled') NOT NULL DEFAULT 'pending',
  `created_at`  DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `finished_at` DATETIME(3) NULL,
  PRIMARY KEY (`id`),
  KEY `idx_batches_status` (`status`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- The change journal: the basis of status display now and of rollback later.
--
-- old_value is the value the USER saw, not the value we last read. That is what
-- compare-and-set checks against before writing to Shopify, which is how an
-- edit made in the Shopify admin in the meantime becomes a conflict instead of
-- being silently overwritten (ARCHITECTURE, section 8).
CREATE TABLE IF NOT EXISTS `changes` (
  `id`                       BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `batch_id`                 BIGINT UNSIGNED NOT NULL,
  `entity`                   ENUM('product','variant') NOT NULL,
  `entity_id`                BIGINT UNSIGNED NOT NULL,
  -- Kept alongside entity_id so mutations can be grouped per product.
  `product_id`               BIGINT UNSIGNED NOT NULL,
  -- Key from the core field registry, not a Shopify field name.
  `field`                    VARCHAR(64) NOT NULL,
  `old_value`                JSON NOT NULL,
  `new_value`                JSON NOT NULL,
  `status`                   ENUM('pending','sending','applied','failed','conflict','discarded') NOT NULL DEFAULT 'pending',
  `error`                    TEXT NULL,
  `remote_value_at_conflict` JSON NULL,
  `created_at`               DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `applied_at`               DATETIME(3) NULL,
  PRIMARY KEY (`id`),
  -- Drawing unsent edits over the mirror is the hottest read on this table.
  KEY `idx_changes_entity_status` (`entity`, `entity_id`, `status`),
  KEY `idx_changes_batch_status` (`batch_id`, `status`),
  KEY `idx_changes_product` (`product_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Sync bookkeeping. Keys: full_sync, last_reconcile_at, products_count_remote.
CREATE TABLE IF NOT EXISTS `sync_state` (
  `state_key`   VARCHAR(64) NOT NULL,
  `state_value` JSON NULL,
  `updated_at`  DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`state_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Shop-level settings. Keys at launch: extensions.enabled.
CREATE TABLE IF NOT EXISTS `options` (
  `option_key`   VARCHAR(64) NOT NULL,
  `option_value` JSON NULL,
  `updated_at`   DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`option_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Per-staff-member settings: column order and widths, replacing the plugin's
-- botoscope_set_table_col_positions.
CREATE TABLE IF NOT EXISTS `user_prefs` (
  `user_id`    VARCHAR(64) NOT NULL,
  `pref_key`   VARCHAR(128) NOT NULL,
  `pref_value` JSON NULL,
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`user_id`, `pref_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
