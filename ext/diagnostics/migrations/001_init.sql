-- Diagnostics extension, tenant tables.
--
-- Table names must start with ext_<slug>_ (DATA_MODEL, section 2). Core
-- migrations never touch these, and they go when the shop database goes.
--
-- This one exists partly to be useful and partly to prove that extension
-- migrations run at all: stage 0 has no other ext migration to exercise the
-- third component of the migration runner.

CREATE TABLE IF NOT EXISTS `ext_diagnostics_events` (
  `id`         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  -- 'page_open' at stage 0; more kinds later.
  `kind`       VARCHAR(32) NOT NULL,
  -- Staff member from the ID token, null when raised by a worker.
  `user_id`    VARCHAR(64) NULL,
  `detail`     JSON NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  KEY `idx_ext_diagnostics_events_created` (`created_at`),
  KEY `idx_ext_diagnostics_events_kind` (`kind`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
