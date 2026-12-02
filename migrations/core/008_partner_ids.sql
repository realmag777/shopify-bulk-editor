-- Stage 7, step 4b (plan of step 4, the reviewer's rounds 1-3: R-106 a,
-- R-109 d, R-119 d).
--
-- shops.shopify_shop_id - the number of the shop in Shopify: N of the Admin
-- API's shop { id } (gid://shopify/Shop/N). The Partner API's
-- activeSubscription takes the shop by it (S-90), and the feed of events
-- names the shop with it (ShopReference). It is written by the same request
-- as the shop's currency (sync.js, refreshShopCurrency): on installation, at
-- the start of a full sync and once a day. It is kept when the app is removed
-- - the token goes at app/uninstalled, and a removed shop is asked about by
-- this number - and cleared by shop/redact with the rest that identifies the
-- shop (D-025, markShopRedacted); a shop that comes back gets it again.
--
-- point_cycles.after_trial - the key of the trial's piece that this first paid
-- cycle ended, whether it joined it (trial.own_cycle = false, joined_with) or
-- began its own (reset). "This handle and trialEndsAt have become a paid
-- cycle" is told by it (R-56 b), not by comparing Shopify's clock with ours.
--
-- IF NOT EXISTS: safe to run again after a partial failure (ARCHITECTURE,
-- section 5).

-- An event of the feed finds its shop by this number first (4c), hence the
-- index; not unique - the domain is the shop's key (001_init).
ALTER TABLE `shops`
  ADD COLUMN IF NOT EXISTS `shopify_shop_id` BIGINT UNSIGNED NULL AFTER `shop_domain`,
  ADD INDEX IF NOT EXISTS `idx_shops_shopify_shop_id` (`shopify_shop_id`);

ALTER TABLE `point_cycles`
  ADD COLUMN IF NOT EXISTS `after_trial` VARCHAR(255) NULL AFTER `joined_with`;
