-- Stage 6 (D-121, S-88): what Shopify answered the person's own online token
-- on the probe of each kind of field we write - the cap over our rights by
-- field. Shopify's scope cannot tell a "View only" role from an editor (S-87);
-- a request with the person's token can (src/core/access/edit-probe.js).
--
-- Named by what was checked:
-- - shopify_edits_products - productUpdate with a title: the person may change
--   the product's own fields that probe covers (the field registry says which);
-- - shopify_edits_prices - productVariantsBulkUpdate with a price.
-- 1 - Shopify let it through, 0 - ACCESS_DENIED or an answer not understood,
-- NULL - not probed yet: nothing written by a person until a probe answers.
-- shopify_probed_at - when the probes last answered, on the database's clock
-- (D-050). A probe Shopify did not answer leaves all three as they were.
--
-- Added before the code that uses it (D-116 item 2).
--
-- Safe to run again (migrate.js).

ALTER TABLE `people`
  ADD COLUMN IF NOT EXISTS `shopify_edits_products` TINYINT(1) NULL AFTER `shopify_scope`,
  ADD COLUMN IF NOT EXISTS `shopify_edits_prices` TINYINT(1) NULL AFTER `shopify_edits_products`,
  ADD COLUMN IF NOT EXISTS `shopify_probed_at` DATETIME(3) NULL AFTER `shopify_edits_prices`;
