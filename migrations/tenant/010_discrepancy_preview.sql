-- Stage 5, D-104 item 3: a discrepancy a rollback's preview showed.
--
-- A rollback leaves alone a value another program changed after the operation
-- and records it as a discrepancy of the rollback - its source `preview`: the
-- person saw it in the preview and confirmed the rollback, so it does not hold
-- the queue again when the rollback ends. Only the discrepancies found while
-- the rollback writes (`before_write`) or after it (`after_write`) hold it, as
-- an operation's do (tenant.js, settleBatch).
--
-- Safe to run again (migrate.js).

ALTER TABLE `discrepancies`
  MODIFY COLUMN `source` ENUM('before_write','after_write','preview') NOT NULL;
