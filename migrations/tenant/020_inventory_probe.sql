-- Stage 9, step 2 (R-205, R-212; D-121, D-122): what Shopify answered the
-- person's own online token on the probe of the variant's inventory item
-- fields - the SKU and the barcode, written by productVariantsBulkUpdate
-- (inventoryItem.sku, barcode). Named, as tenant/015's, by what was checked:
-- - shopify_edits_inventory - 1 Shopify let it through, 0 - ACCESS_DENIED or
--   an answer not understood, NULL - not probed yet.
-- shopify_probed_at (tenant/015) covers it too.
--
-- Added before the code that uses it (D-116 item 2).
--
-- Safe to run again (migrate.js).

ALTER TABLE `people`
  ADD COLUMN IF NOT EXISTS `shopify_edits_inventory` TINYINT(1) NULL AFTER `shopify_edits_prices`;
