// The shop, in the two shapes the code really sees it.
//
// shopRow() is a row of sbe_core.shops, with every column the real table has;
// tests/shop-helper.test.js holds the list against the live table. ctxShop() is
// ctx.shop exactly as production builds it - through createTenantContext -
// never a hand-written {id, domain}.
//
// A hand-written shape is how I-051 stayed green in the tests and failed on the
// first live run: the fakes said `domain`, the worker handed the API client a
// row that says `shop_domain`. A test that needs a shop takes it from here.

import {createTenantContext} from '../../src/core/db/tenant.js';
import {buildTenantDbName} from '../../src/core/db/provision.js';
import {testConfig, silentLog} from './env.js';

// In table order, as migrations core/001 to core/008 leave it.
export const SHOP_COLUMNS = Object.freeze([
  'id',
  'shop_domain',
  'shopify_shop_id',
  'status',
  'auth_state',
  'db_host_key',
  'db_name',
  'plan',
  'shopify_plan',
  'currency',
  'first_installed_at',
  'installed_at',
  'uninstalled_at',
  'last_id_token_iat',
  'revived_at',
  'revived_count',
  'updated_at',
]);

// An active, healthy shop unless told otherwise. An override that is not a
// column is refused: `{domain: ...}` here is exactly the mistake this file
// exists to prevent.
export function shopRow(overrides = {}, config = testConfig()) {
  const unknown = Object.keys(overrides).filter((key) => !SHOP_COLUMNS.includes(key));
  if (unknown.length > 0) {
    throw new Error(`shopRow(): not a column of sbe_core.shops: ${unknown.join(', ')}`);
  }

  const id = overrides.id ?? 1;
  return {
    id,
    shop_domain: 'example.myshopify.com',
    // Shopify's number of the shop (core/008): not asked yet.
    shopify_shop_id: null,
    status: 'active',
    auth_state: 'ok',
    db_host_key: 'default',
    db_name: buildTenantDbName(config, id),
    plan: null,
    shopify_plan: null,
    currency: null,
    // A shop on its first installation (D-053). In real life installed_at is a
    // few seconds after first_installed_at (row created, then activated).
    first_installed_at: new Date('2026-09-22T17:16:20.000Z'),
    installed_at: new Date('2026-09-22T17:16:20.000Z'),
    uninstalled_at: null,
    // Q-025, option 2: no ID token noted yet (D-086).
    last_id_token_iat: null,
    revived_at: null,
    revived_count: 0,
    updated_at: new Date('2026-09-22T17:16:20.000Z'),
    ...overrides,
  };
}

// ctx.shop for a row, built by the production function.
export function ctxShop(row = shopRow(), config = testConfig()) {
  return createTenantContext(config, row, {log: silentLog()}).shop;
}
