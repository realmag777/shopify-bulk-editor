-- Stage 9, step 4 (plan: "indexes only if the measurement shows the need";
-- S-96): a filter on the price - "price from / to" in the table and in a
-- mass operation's selection - picks the products that have a variant in
-- the range. Without an index it reads every variant: 690 ms on 100,000
-- products and 638,857 variants; with this one it reads the range alone,
-- product ids included - 30 ms.
--
-- Added before the code that relies on it (D-116 item 2); the queries are
-- already there (tenant.js, variantFiltered).
--
-- Safe to run again (migrate.js).

ALTER TABLE `variants`
  ADD INDEX IF NOT EXISTS `idx_variants_price` (`price`, `product_id`);
