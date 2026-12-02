-- Stage 9, step 2b (R-212 e): what a preview notes about values it will
-- write without refusing them - by kind, how many: {"at_or_below_price": 3}
-- for compare-at prices not above the variant's price (Shopify takes them,
-- but shows no sale: help.shopify.com, sale pricing). The row's own note is
-- its `reason` on a `change` (operation_draft_items).
--
-- Added before the code that uses it (D-116 item 2).
--
-- Safe to run again (migrate.js).

ALTER TABLE `operation_drafts`
  ADD COLUMN IF NOT EXISTS `notes` JSON NULL AFTER `reasons`;
