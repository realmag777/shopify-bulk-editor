-- Stage 8, step 3: the catalogue's checks (STATUS, the plan of stage 8,
-- accepted by the Revizor 17.10; S-91).
--
-- products.has_description: whether the product's description says anything
-- once its markup is gone - 1 yes, 0 empty, NULL not known yet. A read asks
-- Shopify for `description(truncateAt: 1)`, a webhook brings `body_html`; the
-- products already in the mirror learn it from their next read, and once a
-- shop from one full sync (sync_state `description_backfill`). The check of
-- empty descriptions counts only the known ones and says how many it knows.
-- Not a column of the product table and not a field anyone edits (R-154).
--
-- Safe to run again (migrate.js).

ALTER TABLE `products`
  ADD COLUMN IF NOT EXISTS `has_description` TINYINT(1) NULL AFTER `image_url`;
