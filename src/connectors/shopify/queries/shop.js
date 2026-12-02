// The shop's own facts that the app keeps in sbe_core.
//
// The currency the shop sells in, which is the currency of every price in the
// Admin API (Shop.currencyCode, CurrencyCode!, 2026-07; DECISIONS S-46), and -
// from stage 7, step 4b - the shop's own id (Shop.id, gid://shopify/Shop/N):
// the Partner API takes the shop by it (S-90). Two fields, one point. Asked on
// installation, at the start of every full sync and once a day with the
// reconciliation's count (D-060).
export const SHOP_CURRENCY = `
query shopCurrency {
  shop {
    id
    currencyCode
  }
}`.trim();

// The id of the app itself (S-90, R-10: the Admin API's `app` without an id is
// the app that asks, gid://shopify/App/N - the form activeSubscription takes).
// The same for every shop; asked once a process (core/points/plan-check.js).
// Its handle (stage 7, step 5; R-141) - the app's part of the address of the
// page of plans of managed pricing, .../charges/<handle>/pricing_plans.
export const CURRENT_APP = `
query currentApp {
  app {
    id
    handle
  }
}`.trim();
