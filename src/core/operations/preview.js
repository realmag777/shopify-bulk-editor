// The preview of a mass operation (stage 5, step 2; D-093): what each item of
// a frozen selection would become, and the totals the person confirms.
//
// It reads the mirror - what the table shows - and writes nothing. An item is
// one product for a product field, and one variant for a variant field: every
// variant of each selected product. Its outcome:
// - `change`: the new value would go to Shopify;
// - `same`: Shopify would get the value it has - nothing to send, no point;
// - `invalid`: the action gives a value the field refuses (validate.js), or
//   an extension refuses it through change.value - with the reason, a word.
// A product is changed when any of its items is: it is a row of the operation
// and a point (D-077).
//
// The new value goes through what a typed one goes through - the field's
// checks, change.value, the checks again (api-changes.js, checkedValue) - so
// the preview shows what would be written, and a mass operation is no way
// around an extension.

import {validateFieldValue, sameFieldValue, canonicalDecimal} from '../fields/validate.js';
import {HookError} from '../hooks.js';
import {applyAction} from './bulk-ops.js';

const COMPARE_AT = 'compare_at_price';
const PRICE = Object.freeze({key: 'price', entity: 'variant', type: 'money'});
// The note of a compare-at price that is not above the price (stage 9).
export const AT_OR_BELOW_PRICE = 'at_or_below_price';

// Whether a compare-at price is not above the price - both decimal strings;
// none of them known - no note.
function notAbove(value, price) {
  if (value === null || value === undefined || price === null || price === undefined) return false;
  const a = canonicalDecimal(value);
  const b = canonicalDecimal(price);
  return a !== null && b !== null && Number(a) <= Number(b);
}

const READ_CHUNK = 500;

async function outcomeOf({ctx, hooks, field, action, params, oldValue, entityId, currency, price = null}) {
  const made = applyAction(field, action, params, oldValue, {currency, price});
  if (made.invalid) return {newValue: null, outcome: 'invalid', reason: made.invalid};

  const checked = validateFieldValue(field, made.value, {currency});
  if (!checked.ok) return {newValue: null, outcome: 'invalid', reason: checked.reason};

  let value = checked.value;
  if (hooks) {
    try {
      value = await hooks.applyFilters('change.value', value, ctx, {entity: field.entity, entityId, field: field.key, oldValue});
    } catch (error) {
      if (!(error instanceof HookError)) throw error;
      return {newValue: null, outcome: 'invalid', reason: 'refused', extension: error.owner ?? null};
    }
    const rechecked = validateFieldValue(field, value, {currency});
    if (!rechecked.ok) return {newValue: null, outcome: 'invalid', reason: rechecked.reason};
    value = rechecked.value;
  }

  return {newValue: value, outcome: sameFieldValue(field, oldValue, value) ? 'same' : 'change'};
}

// {totals}. `params` are what checkAction handed back; `portions` is the
// generator openSelection handed back. Each portion's items go to `onItems` -
// the draft - before the next portion is read, so a selection of any size
// takes the memory of one portion (D-095). A portion is whole products, so no
// product is split between two of them.
// `filters` - the table's (stage 9, step 4): on a variant's field, only the
// variants the filters on variants let through are items (R-206) - frozen
// here, with the draft (D-093).
// `onPortion(products)` - after each portion, the products it held: a build in
// the background says how far it has got (D-128).
export async function computePreview({ctx, hooks = null, field, action, params, filters = {}, portions, portionSize = READ_CHUNK, onItems = async () => {}, onPortion = async () => {}}) {
  const currency = ctx.shop?.currency ?? null;
  const totals = {products: 0, productsChanging: 0, productsUnchanged: 0, items: 0, change: 0, same: 0, invalid: 0, reasons: {}, notes: {}};
  // A compare-at price is set from the variant's price, and noted when it
  // would not be above it (stage 9, step 2b; R-212 e): Shopify takes it but
  // shows no sale.
  const compareAt = field.key === COMPARE_AT;

  for await (const part of portions(portionSize)) {
    // The values as the table shows them: money in the currency's digits
    // (D-109), the "was" the operation's rows keep.
    const allowed = field.entity === 'variant' ? await ctx.repo.products.variantIdsMatching(part, filters) : null;
    const rows = (await ctx.repo.mirror.fieldValues(field, part)).filter((row) => allowed === null || allowed.has(String(row.variantId)));
    const prices = compareAt ? new Map((await ctx.repo.mirror.fieldValues(PRICE, part)).map((row) => [String(row.variantId), row.value])) : null;

    const items = [];
    const products = new Set();
    const changing = new Set();
    for (const row of rows) {
      const productId = String(row.productId);
      const variantId = row.variantId === null ? null : String(row.variantId);
      const oldValue = row.value;
      // The entity id as the edit API hands it to change.value: a number.
      const price = prices ? prices.get(String(variantId)) ?? null : null;
      const result = await outcomeOf({ctx, hooks, field, action, params, oldValue, entityId: Number(variantId ?? productId), currency, price});
      if (compareAt && result.outcome === 'change' && notAbove(result.newValue, price)) {
        result.reason = AT_OR_BELOW_PRICE;
        totals.notes[AT_OR_BELOW_PRICE] = (totals.notes[AT_OR_BELOW_PRICE] ?? 0) + 1;
      }
      items.push({productId, variantId, oldValue, ...result});

      products.add(productId);
      totals[result.outcome] += 1;
      if (result.outcome === 'change') changing.add(productId);
      if (result.outcome === 'invalid') totals.reasons[result.reason] = (totals.reasons[result.reason] ?? 0) + 1;
    }
    totals.products += products.size;
    totals.productsChanging += changing.size;
    totals.items += items.length;
    await onItems(items);
    await onPortion(part.length);
  }

  totals.productsUnchanged = totals.products - totals.productsChanging;
  return {totals};
}

// The time the preview shows (STATUS, stage 5 plan, item 4; S-70, D-094): the
// upper bound, rounded up. The operation gets 80% of the shop's restore rate,
// at `pointsPerProduct` a product - the light answer's 10 - and never goes
// faster than 16 requests in flight at ~1.65 products a second each. Without
// a restore rate from Shopify it counts Standard's 100 and says so.
export const ESTIMATE = Object.freeze({
  share: 0.8,
  pointsPerProduct: 10,
  inFlightMax: 16,
  perRequest: 1.65,
  standardRestore: 100,
});

export function estimateTime(products, {restoreRate = null, pointsPerProduct = ESTIMATE.pointsPerProduct} = {}) {
  const known = Number.isFinite(restoreRate) && restoreRate > 0;
  const restore = known ? restoreRate : ESTIMATE.standardRestore;
  const perSecond = Math.min((restore * ESTIMATE.share) / pointsPerProduct, ESTIMATE.inFlightMax * ESTIMATE.perRequest);
  return {
    minutes: products > 0 ? Math.ceil(products / perSecond / 60) : 0,
    productsPerSecond: Math.round(perSecond * 100) / 100,
    restoreRate: restore,
    restoreRateKnown: known,
  };
}
