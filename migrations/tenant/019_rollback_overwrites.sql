-- D-127 (Rostislav, 17.10): a rollback puts back the value before the
-- operation for every product and field it wrote - always, whatever was
-- changed since, with no check of "changed after" and no conflicts. What
-- tenant/009 and tenant/010 added for the old rule goes. The code that stops
-- using it went first, this after it (I-167): the old code writes
-- items_later and would fail on the new tables, the new code on the old ones
-- does no harm. (D-116 item 2 says the other way round only for what code
-- starts to use.)
--
-- operation_draft_items.outcome: a rollback's preview no longer says `later`
-- (changed later through Mintwort) or `outside` (by another program). An item
-- with one of them - a preview made on the old code - is a value that returns
-- under D-127: it becomes `change`, before the ENUM narrows, so the ALTER
-- finds no value it would refuse in strict mode (R-178 d).
--
-- operation_drafts.items_later, items_outside: their counts go.
--
-- discrepancies.source: no rollback's preview records a discrepancy any more.
-- The one it did (dev store, id 14) is a discrepancy found before the write,
-- not written - `before_write` - before the ENUM narrows (R-165).
--
-- The rows of rollbacks left alone under the old rule (changes, `discarded`,
-- error 'later': 91 on the dev store, rollbacks 411, 436, 486) stay as they
-- are: the code shows them as replaced by a later edit, which they were
-- (tenant.js, OLD_LATER; R-178 c).
--
-- Safe to run again (migrate.js).

UPDATE `operation_draft_items` SET `outcome` = 'change' WHERE `outcome` IN ('later', 'outside');

ALTER TABLE `operation_draft_items`
  MODIFY COLUMN `outcome` ENUM('change','same','invalid') NOT NULL;

ALTER TABLE `operation_drafts`
  DROP COLUMN IF EXISTS `items_later`,
  DROP COLUMN IF EXISTS `items_outside`;

UPDATE `discrepancies` SET `source` = 'before_write' WHERE `source` = 'preview';

ALTER TABLE `discrepancies`
  MODIFY COLUMN `source` ENUM('before_write','after_write') NOT NULL;
