-- Stage 6, step 2 (D-112, D-114, D-115): the people of the shop and the model
-- of rights. All of it lives in the shop's database: these are the shop's data
-- and personal data, and shop/redact erases them with the database (D-090
-- item 8). sbe_core holds no people.
--
-- people: each staff member who opened the app, as the online token exchange
-- told (S-86). user_id is the session token's `sub`, which is the
-- associated_user's id. The address only when Shopify says it is verified
-- (D-090 item 7). The names and the locale are not documented by Shopify: they
-- are kept for show only, nothing decides on them (D-115 item 1).
-- shopify_scope is associated_user_scope of the last exchange that worked -
-- the app's scopes this person's Shopify permissions allow; write_X includes
-- read_X (D-115 item 2). exchanged_at is when that exchange was; last_seen_at
-- when the person was last here - both on the database's clock (D-050).
--
-- access_subjects: a subject of rights - a person, later an agent (§2.4) - and
-- the main checkbox "allow everything" (§2.1). access_rights: a subject and a
-- tool of the registry; no row is `none`. access_changes: who changed whose
-- rights, what it was and what it became (Q-059); the journal's cleanup by
-- term does not touch it (D-114).
--
-- "The owner saved the settings on Access" (Q-057) is the option
-- access.configured - {by} - with the option's own updated_at.
--
-- Safe to run again (migrate.js).

CREATE TABLE IF NOT EXISTS `people` (
  `user_id`        VARCHAR(64)   NOT NULL,
  `email`          VARCHAR(320)  NULL,
  `first_name`     VARCHAR(255)  NULL,
  `last_name`      VARCHAR(255)  NULL,
  `locale`         VARCHAR(32)   NULL,
  `account_owner`  TINYINT(1)    NOT NULL DEFAULT 0,
  `collaborator`   TINYINT(1)    NOT NULL DEFAULT 0,
  `shopify_scope`  VARCHAR(1024) NOT NULL DEFAULT '',
  `exchanged_at`   DATETIME(3)   NOT NULL,
  `first_seen_at`  DATETIME(3)   NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `last_seen_at`   DATETIME(3)   NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`user_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `access_subjects` (
  `subject_kind`  ENUM('person','agent') NOT NULL,
  `subject_id`    VARCHAR(64)  NOT NULL,
  `allow_all`     TINYINT(1)   NOT NULL DEFAULT 0,
  `updated_by`    VARCHAR(64)  NULL,
  `updated_at`    DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`subject_kind`, `subject_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `access_rights` (
  `subject_kind`  ENUM('person','agent') NOT NULL,
  `subject_id`    VARCHAR(64)  NOT NULL,
  `tool_id`       VARCHAR(64)  NOT NULL,
  `level`         ENUM('read','read+write') NOT NULL,
  `granted_by`    VARCHAR(64)  NULL,
  `granted_at`    DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`subject_kind`, `subject_id`, `tool_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `access_changes` (
  `id`            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `changed_by`    VARCHAR(64)  NOT NULL,
  `subject_kind`  ENUM('person','agent') NOT NULL,
  `subject_id`    VARCHAR(64)  NOT NULL,
  -- 'allow_all', 'tool', or 'configured' - the owner's first save (Q-057).
  `what`          VARCHAR(32)  NOT NULL,
  `tool_id`       VARCHAR(64)  NULL,
  -- 'none', 'read', 'read+write'; '0' and '1' for allow_all.
  `level_before`  VARCHAR(16)  NULL,
  `level_after`   VARCHAR(16)  NULL,
  `changed_at`    DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  KEY `idx_access_changes_subject` (`subject_kind`, `subject_id`, `id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
