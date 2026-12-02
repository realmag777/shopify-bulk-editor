-- The event time of the last webhook applied to a product (Q-021, D-050).
--
-- `updated_at` in a webhook body has one-second precision, and creating a
-- product in the admin produced a create and an update with the SAME updated_at
-- (S-32). Shopify does not guarantee delivery order, so the two could arrive the
-- other way round, and updated_at alone cannot say which is newer.
--
-- X-Shopify-Triggered-At can: it arrives on every delivery with nanoseconds.
-- This column keeps it - truncated to microseconds - for exactly one purpose:
-- ordering two webhooks of the SAME product whose updated_at is equal.
--
-- It is Shopify's clock. It is never compared with a time taken on our side
-- (synced_at, a tombstone, the start of a run), and never with the result of a
-- bulk export or a re-fetch, which carry no event time at all (D-050).
--
-- NULL means "no webhook to order against": the row was last written by an
-- export or a re-fetch that moved updated_at, or it arrived without the header.

ALTER TABLE `products`
  ADD COLUMN IF NOT EXISTS `remote_event_at` DATETIME(6) NULL AFTER `updated_at_remote`;
