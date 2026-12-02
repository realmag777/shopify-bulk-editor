// A test's shop in the tests' copy of sbe_core (stage 7, step 3; R-82 b, f):
// the points of a shop live there, and the primitives check the shop's row
// before they touch them.

import {getPool} from '../../src/core/db/pool.js';
import {SHOP_COLUMNS, shopRow} from './shop.js';

const core = (config, name) => getPool(config, 'default').withSchema(config.db.coreName).table(name);

// The row of `shopRow` into sbe_core.shops - a plain INSERT: another file of
// the run with the same id is a loud duplicate, never a quiet overwrite (R-82
// b). Its points, if a run left any, go with the shop's old row.
// shopRow()'s default domain is every file's: in the shared copy it becomes
// one of the shop's own, as the domain is unique there. `replace` - a file
// that makes the same shop in more than one test: its own row (the same id
// and domain) goes first; another file's is still a duplicate.
export async function coreShop(config, row, {replace = false} = {}) {
  await clearShopPoints(config, row.id);
  const values = Object.fromEntries(SHOP_COLUMNS.filter((key) => key !== 'updated_at').map((key) => [key, row[key]]));
  if (values.shop_domain === shopRow().shop_domain) values.shop_domain = `shop-${row.id}.myshopify.com`;
  if (replace) await core(config, 'shops').where({id: row.id, shop_domain: values.shop_domain}).del();
  await core(config, 'shops').insert(values);
}

// Back to no points at all - for a file that empties its shop's database
// between tests: the ids of batches and edits start again from 1, and an old
// reserve under the same id would be met as a conflict.
export async function clearShopPoints(config, shopId) {
  for (const name of ['point_reserves', 'point_cycles', 'shop_points', 'shop_plans', 'shop_plan_trials']) {
    await core(config, name).where({shop_id: shopId}).del();
  }
}

// More points for a file whose tests spend more than the 500 of Free (R-82
// f): a movement by hand, with its reason, as the owner of the service would
// make it.
export async function givePoints(ctx, points) {
  await ctx.points.ensure();
  return ctx.points.byHand({delta: points, note: 'test', subject: {kind: 'system'}});
}
