-- Stage 7, step 1: plans and points - numbers only (D-090 item 8).
--
-- Everything here is figures and Shopify's facts about a subscription, never
-- a person: who spent what is history with people in it, and that lives in
-- the shop's database (tenant/016, points_ledger), erased by shop/redact.
-- These rows outlive shop/redact on purpose (D-090 items 6 and 8): a
-- reinstall must not hand the Free month or its points back.
--
-- Two clocks meet here and are never compared (D-050):
--   Shopify's - trial_ends_at, cycle_start_at, cycle_end_at,
--     paid_cycle_start, cursor_at: copied from the Partner API, compared only
--     with each other;
--   the database's - checked_at, failed_at, free_cycle_started_at,
--     paid_anchor_at, created_at, settled_at, started_at, first_seen_at,
--     polled_at: NOW(3), or worked out from a NOW(3) value (I-141, I-142).
--
-- A cycle's key is up to 255 characters: a plan's handle comes from Shopify
-- and its length is not documented; trial:<handle>:<trialEndsAt> and
-- <key>:up:<handle> hold one or two of them.
--
-- IF NOT EXISTS everywhere: safe to run again after a partial failure
-- (ARCHITECTURE, section 5).

-- The copy of a shop's subscription, one row per shop. Only the Partner API's
-- answer writes it (D-125): the plan_handle of a return URL is not signed and
-- is never copied here - hence `handle`, not `plan_handle`. NULL handle - no
-- subscription: the default plan of config/business.json. `failure` - a code
-- only (http_429, network, graphql): never a body or a header, which carry the
-- Partner API's token.
CREATE TABLE IF NOT EXISTS `shop_plans` (
  `shop_id`                BIGINT UNSIGNED NOT NULL,
  `handle`                 VARCHAR(64) NULL,
  `status`                 ENUM('none','trial','active','frozen') NOT NULL DEFAULT 'none',
  `billing_period`         VARCHAR(32) NULL,
  `trial_ends_at`          DATETIME(3) NULL,
  `cycle_start_at`         DATETIME(3) NULL,
  `cycle_end_at`           DATETIME(3) NULL,
  `pending_handle`         VARCHAR(64) NULL,
  `cancel_at_end_of_cycle` TINYINT(1) NOT NULL DEFAULT 0,
  `checked_at`             DATETIME(3) NOT NULL,
  `checked_via`            VARCHAR(16) NOT NULL,
  `failed_at`              DATETIME(3) NULL,
  `failure`                VARCHAR(64) NULL,
  PRIMARY KEY (`shop_id`),
  CONSTRAINT `fk_shop_plans_shop` FOREIGN KEY (`shop_id`) REFERENCES `shops` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- A shop's points, one row per shop; every number signed (I-143).
-- A reserve moves points from `balance` to `reserved`: what may be spent now is
-- balance + overdraft_allowed (D-124 item 7: 0 for now). A cut or a new cycle
-- sets `balance` only - the free part - so a running operation lives on within
-- its reserve and nothing goes below zero (D-124 item 2). The CHECKs are the
-- last line: MariaDB enforces them.
-- cycle_allotted - the points of the current cycle; on Free after leaving a
-- paid plan or a trial, the Free plan's points: the ceiling of the month that
-- a reserve of the plan left behind may come back to (R-35).
CREATE TABLE IF NOT EXISTS `shop_points` (
  `shop_id`               BIGINT UNSIGNED NOT NULL,
  `balance`               INT NOT NULL DEFAULT 0,
  `reserved`              INT NOT NULL DEFAULT 0,
  `overdraft_allowed`     INT NOT NULL DEFAULT 0,
  `cycle_kind`            ENUM('free','trial','paid') NOT NULL DEFAULT 'free',
  `cycle_key`             VARCHAR(255) NOT NULL,
  `cycle_handle`          VARCHAR(64) NULL,
  `cycle_allotted`        INT NOT NULL DEFAULT 0,
  `spent_in_cycle`        INT NOT NULL DEFAULT 0,
  `free_cycle_index`      INT NOT NULL DEFAULT 0,
  `free_cycle_started_at` DATETIME(3) NOT NULL,
  `free_cycle_spent`      INT NOT NULL DEFAULT 0,
  `free_only_spent`       INT NOT NULL DEFAULT 0,
  `paid_cycle_start`      DATETIME(3) NULL,
  `paid_anchor_at`        DATETIME(3) NULL,
  `paid_month_index`      INT NULL,
  `updated_at`            DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`shop_id`),
  CONSTRAINT `fk_shop_points_shop` FOREIGN KEY (`shop_id`) REFERENCES `shops` (`id`) ON DELETE CASCADE,
  CONSTRAINT `ck_shop_points_balance` CHECK (`balance` + `overdraft_allowed` >= 0),
  CONSTRAINT `ck_shop_points_reserved` CHECK (`reserved` >= 0),
  CONSTRAINT `ck_shop_points_overdraft` CHECK (`overdraft_allowed` >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Points held for a spend that has not settled: an operation from its
-- confirmation to its end, an edit of a cell from the edit to its write.
-- ref_id is the batch or the change in the shop's database - a number, not a
-- person. db_generation is shops.revived_count when the reserve was made: a
-- shop that comes back after shop/redact gets a new database whose batches
-- count from 1 again, and the generation keeps them apart from the old ones
-- (R-22). The unique key makes a repeated reserve of the same thing one.
-- cycle_key and free_cycle_index - the cycle and the Free month the points
-- came from: what is left of a reserve comes back at settlement only within
-- them, and what it spent counts only towards them while they are current
-- (I-143, §3.1).
CREATE TABLE IF NOT EXISTS `point_reserves` (
  `id`               BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `shop_id`          BIGINT UNSIGNED NOT NULL,
  `db_generation`    INT NOT NULL,
  `ref_kind`         ENUM('operation','edit') NOT NULL,
  `ref_id`           BIGINT UNSIGNED NOT NULL,
  `points`           INT NOT NULL,
  `cycle_key`        VARCHAR(255) NOT NULL,
  `free_cycle_index` INT NOT NULL,
  `created_at`       DATETIME(3) NOT NULL,
  `settled_at`       DATETIME(3) NULL,
  `spent`            INT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_point_reserves_ref` (`shop_id`, `db_generation`, `ref_kind`, `ref_id`),
  KEY `idx_point_reserves_open` (`shop_id`, `settled_at`),
  CONSTRAINT `ck_point_reserves_points` CHECK (`points` >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Every credit of a cycle. The primary key is the guarantee that a cycle is
-- credited once, however many processes see it begin and however many times
-- they restart. cycle_key (I-141, I-142, I-145): free:<k>,
-- free:<k>:after:<paid cycle key>, trial:<handle>:<trialEndsAt>,
-- paid:<startTime>:m<k>, and <key>:up:<handle> for a top-up on a plan up
-- within the same cycle. allotted 0 - a cycle recorded without a credit:
-- joined_with names the trial the first paid cycle is one with (Q-066,
-- trial.own_cycle = false); a Free month that turned while the shop was on a
-- paid plan or a trial (R-36) has no joined_with.
CREATE TABLE IF NOT EXISTS `point_cycles` (
  `shop_id`     BIGINT UNSIGNED NOT NULL,
  `cycle_key`   VARCHAR(255) NOT NULL,
  `cycle_kind`  ENUM('free','trial','paid') NOT NULL,
  `handle`      VARCHAR(64) NULL,
  `allotted`    INT NOT NULL,
  `joined_with` VARCHAR(255) NULL,
  `started_at`  DATETIME(3) NOT NULL,
  PRIMARY KEY (`shop_id`, `cycle_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- "Tried this plan" (foundations §3.6): a fact for support and statistics,
-- never a ban - Shopify itself counts trial days per plan over 180 days.
-- points_credited and points_spent - the trial's points on this plan over all
-- its pieces (a reinstall, an extension): credited in full once, a later piece
-- by trial.on_resume (I-145, Q-070).
CREATE TABLE IF NOT EXISTS `shop_plan_trials` (
  `shop_id`         BIGINT UNSIGNED NOT NULL,
  `handle`          VARCHAR(64) NOT NULL,
  `first_seen_at`   DATETIME(3) NOT NULL,
  `points_credited` INT NOT NULL DEFAULT 0,
  `points_spent`    INT NOT NULL DEFAULT 0,
  PRIMARY KEY (`shop_id`, `handle`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Where the reading of the Partner API's events feed stands (Q-065, the
-- default): one row for the whole app. cursor_at is Shopify's occurredAt of
-- the newest event read; the ids at that instant let the next read overlap
-- the window and drop what it has already seen. `failure` - a code only.
CREATE TABLE IF NOT EXISTS `partner_feed` (
  `id`         TINYINT UNSIGNED NOT NULL,
  `cursor_at`  DATETIME(3) NULL,
  `seen_ids`   JSON NULL,
  `polled_at`  DATETIME(3) NULL,
  `failed_at`  DATETIME(3) NULL,
  `failure`    VARCHAR(64) NULL,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
