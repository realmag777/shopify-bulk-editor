-- Q-025, option 2 (D-086). The iat of the newest ID token the app verified for
-- the shop, written when the app is opened and only ever moved forward. It is
-- Shopify's clock, and it is compared only with Shopify's clock - the
-- X-Shopify-Triggered-At of an app/uninstalled (D-050): an uninstall
-- triggered before the app was last opened belongs to an installation that has
-- ended and begun again, because a removed app cannot be opened.
--
-- IF NOT EXISTS: safe to run twice (ARCHITECTURE, section 5).
ALTER TABLE `shops`
  ADD COLUMN IF NOT EXISTS `last_id_token_iat` DATETIME(3) NULL AFTER `uninstalled_at`;
