-- Tombstones for deleted products (D-049).
--
-- A product deleted in Shopify cannot be restored: "Product deletion is
-- irreversible. After a product is deleted, it can't be recovered" (S-33). But
-- Shopify does not deliver webhooks in order, and it redelivers a failed one
-- for up to four hours. So a products/update can arrive AFTER the
-- products/delete for the same product - and an update handler that simply
-- upserts would bring the deleted product back to life in the mirror.
--
-- A row here says "this product is gone; ignore anything that says otherwise".
-- The mirror layer checks it on every write (src/core/db/tenant.js).
--
-- Kept for seven days and pruned opportunistically. Against a redelivery window
-- of four hours that is 168 h / 4 h = a margin of 42 times.

CREATE TABLE IF NOT EXISTS `product_tombstones` (
  -- Numeric Shopify id, the same key as products.id. A products/delete body
  -- carries this and nothing else (S-32).
  `product_id`  BIGINT UNSIGNED NOT NULL,
  -- When WE learned of the deletion: the moment the delete was processed, or
  -- the moment a complete full sync found the product missing.
  `deleted_at`  DATETIME(3) NOT NULL,
  PRIMARY KEY (`product_id`),
  KEY `idx_tombstones_deleted_at` (`deleted_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
