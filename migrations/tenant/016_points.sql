-- Stage 7, step 1: the history of points and the lab's switches - the shop's
-- data with people in it, so it lives in the shop's database and shop/redact
-- erases it with the rest (D-090 item 8). The figures themselves - balance,
-- reserved, the cycle - are in sbe_core (core/005, shop_points): they outlive
-- the shop's database on purpose.
--
-- points_ledger: one movement of a shop's points, written in the same
-- transaction as the figures it changes (one pool, one server: the shop's
-- database and sbe_core are two schemas of the same MariaDB; I-144). kind:
--   accrual - a cycle's points (a top-up on a plan up, a trial, a joined cycle
--     and entering Free too, said in the note);
--   manual - a credit or a debit by us, with its reason (§3.5);
--   reserve - points held for a spend;
--   spend / release - its settlement: what was really written (applied) and
--     what came back;
--   lapse - what was left of a reserve that does not come back: a past cycle's
--     (§3.1), or above the Free month's ceiling (R-35);
--   cut - the balance narrowed on leaving for Free (Q-068, Q-069);
--   overdraft - the overdraft beyond the plan, later (D-124 item 7).
-- balance_delta and reserved_delta - how the two figures moved; *_after - the
-- figures right after, as sbe_core had them in that transaction.
-- Who: subject_kind and subject_id - a person (the session token's `sub`; the
-- test subject of development too), an agent, or the system (a credit, a
-- release by the worker).
--
-- lab_tools: a tool of the lab the shop has switched on or off (§1.5 item 2):
-- off unless a row says on. lab_tool_changes: who switched, and when.
--
-- created_at, changed_at - the database's clock, NOW(3) (D-050).
--
-- Safe to run again (migrate.js).

CREATE TABLE IF NOT EXISTS `points_ledger` (
  `id`              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `kind`            ENUM('accrual','manual','reserve','spend','release','lapse','cut','overdraft') NOT NULL,
  `balance_delta`   INT NOT NULL DEFAULT 0,
  `reserved_delta`  INT NOT NULL DEFAULT 0,
  `balance_after`   INT NOT NULL,
  `reserved_after`  INT NOT NULL,
  `cycle_key`       VARCHAR(255) NOT NULL,
  `tool_id`         VARCHAR(64) NULL,
  `batch_id`        BIGINT UNSIGNED NULL,
  `change_id`       BIGINT UNSIGNED NULL,
  `subject_kind`    ENUM('person','agent','system') NOT NULL,
  `subject_id`      VARCHAR(64) NULL,
  `note`            VARCHAR(255) NULL,
  `created_at`      DATETIME(3) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_points_ledger_created` (`created_at`),
  KEY `idx_points_ledger_batch` (`batch_id`),
  KEY `idx_points_ledger_tool` (`tool_id`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `lab_tools` (
  `tool_id`     VARCHAR(64) NOT NULL,
  `enabled`     TINYINT(1)  NOT NULL DEFAULT 0,
  `changed_by`  VARCHAR(64) NULL,
  `changed_at`  DATETIME(3) NOT NULL,
  PRIMARY KEY (`tool_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `lab_tool_changes` (
  `id`          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `tool_id`     VARCHAR(64) NOT NULL,
  `enabled`     TINYINT(1)  NOT NULL,
  `changed_by`  VARCHAR(64) NULL,
  `changed_at`  DATETIME(3) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_lab_tool_changes_tool` (`tool_id`, `changed_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
