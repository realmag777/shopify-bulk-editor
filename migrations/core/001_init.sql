-- Core schema: the central database sbe_core.
--
-- Style follows reference/botoscope-engine/install.sql (REFERENCE) but never its
-- storage engine: MyISAM is not used anywhere, only InnoDB.
--
-- Every statement is written so that running this file again after a partial
-- failure is safe. DDL in MariaDB commits implicitly, so a migration cannot be
-- wrapped in a transaction and rolled back (ARCHITECTURE, section 5).

-- Shops known to the service. The numeric id is the only source of a tenant
-- database name: sbe_t_<id>. The shop domain never appears in a database name.
CREATE TABLE IF NOT EXISTS `shops` (
  `id`              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `shop_domain`     VARCHAR(255) NOT NULL,
  `status`          ENUM('installing','active','uninstalled','redacted') NOT NULL DEFAULT 'installing',
  -- needs_reauth: Admin API access is lost and will not recover on its own -
  -- refresh was rejected, the refresh token expired, or a forced refresh still
  -- ended in 401. The worker defers this shop's jobs while it is set (D-033).
  `auth_state`      ENUM('ok','needs_reauth') NOT NULL DEFAULT 'ok',
  -- Which database server holds this shop. Only 'default' exists today; the
  -- column is here so moving a large client later touches no code above db/.
  `db_host_key`     VARCHAR(32) NOT NULL DEFAULT 'default',
  `db_name`         VARCHAR(64) NULL,
  `plan`            VARCHAR(32) NULL,
  `shopify_plan`    VARCHAR(64) NULL,
  `currency`        VARCHAR(8) NULL,
  `installed_at`    DATETIME(3) NULL,
  `uninstalled_at`  DATETIME(3) NULL,
  `updated_at`      DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_shops_domain` (`shop_domain`),
  KEY `idx_shops_status` (`status`),
  KEY `idx_shops_auth_state` (`auth_state`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Access tokens, encrypted at rest with AES-256-GCM (iv + tag + ciphertext).
--
-- We always request expiring offline tokens, because public apps must use them
-- for Admin API requests from 1 January 2027 (DECISIONS S-05). That is why all
-- three lifetime columns are NOT NULL: a row without an expiry or a refresh
-- token is not a usable credential, it is a bug waiting for the next hour.
CREATE TABLE IF NOT EXISTS `shop_tokens` (
  `shop_id`                  BIGINT UNSIGNED NOT NULL,
  `access_token_enc`         VARBINARY(1024) NOT NULL,
  `refresh_token_enc`        VARBINARY(1024) NOT NULL,
  `scopes`                   VARCHAR(512) NOT NULL DEFAULT '',
  `expires_at`               DATETIME(3) NOT NULL,
  `refresh_token_expires_at` DATETIME(3) NOT NULL,
  `created_at`               DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at`               DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`shop_id`),
  CONSTRAINT `fk_shop_tokens_shop` FOREIGN KEY (`shop_id`) REFERENCES `shops` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Additional database servers. The 'default' host is NOT stored here: reading
-- this table already requires a connection, so its settings come from the
-- environment instead (DECISIONS D-023). The table is empty at first.
--
-- user_env and pass_env hold the NAMES of environment variables, never
-- credentials themselves.
CREATE TABLE IF NOT EXISTS `db_hosts` (
  `host_key`  VARCHAR(32) NOT NULL,
  `host`      VARCHAR(255) NOT NULL,
  `port`      INT NOT NULL DEFAULT 3306,
  `user_env`  VARCHAR(64) NOT NULL,
  `pass_env`  VARCHAR(64) NOT NULL,
  PRIMARY KEY (`host_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Webhook deliveries.
--
-- webhook_id is X-Shopify-Webhook-Id and is unique per delivery: a redelivery
-- of the same webhook carries the same value, which is exactly what makes it
-- the deduplication key. event_id is X-Shopify-Event-Id, which ties together
-- the deliveries caused by one merchant action and is therefore NOT unique -
-- it is kept for diagnostics only (D-032).
CREATE TABLE IF NOT EXISTS `webhook_log` (
  `id`           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `webhook_id`   VARCHAR(128) NOT NULL,
  `event_id`     VARCHAR(128) NULL,
  `shop_domain`  VARCHAR(255) NOT NULL,
  `topic`        VARCHAR(64) NOT NULL,
  `status`       ENUM('queued','done','ignored','failed') NOT NULL DEFAULT 'queued',
  `error`        TEXT NULL,
  `received_at`  DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `processed_at` DATETIME(3) NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_webhook_log_webhook_id` (`webhook_id`),
  KEY `idx_webhook_log_event_id` (`event_id`),
  KEY `idx_webhook_log_shop_topic` (`shop_domain`, `topic`),
  -- Rows older than 30 days are deleted by a scheduled job; this index is what
  -- makes that delete cheap.
  KEY `idx_webhook_log_received_at` (`received_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
