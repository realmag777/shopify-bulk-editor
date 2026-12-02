-- D-053. installed_at now means the start of the CURRENT installation and
-- moves on every transition to active; first_installed_at keeps the first
-- installation and never changes. uninstalled_at is kept through a reinstall
-- (it used to be cleared), because the shop/redact rule compares the two.
--
-- All three are written by the application from its own clock, never by a
-- column default: the redact rule compares installed_at with uninstalled_at,
-- and a comparison is only allowed between timestamps of the same clock
-- (D-050).
--
-- IF NOT EXISTS and a guarded UPDATE: safe to run twice (ARCHITECTURE, section 5).
ALTER TABLE `shops`
  ADD COLUMN IF NOT EXISTS `first_installed_at` DATETIME(3) NULL AFTER `currency`;

UPDATE `shops` SET `first_installed_at` = `installed_at` WHERE `first_installed_at` IS NULL;
