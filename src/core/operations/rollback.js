// The rollback of a mass operation (stage 5, step 6; D-101 item 5, D-102; D-127):
// its preview. A rollback is an operation of its own - the tool
// catalog.bulk.rollback, free - that puts back, for every product and field
// the operation wrote, the value before it. Always, whatever was changed since
// - in the Shopify admin, by another app, by another operation (D-127): no
// check of "changed after" and no conflicts. The person who starts it answers
// for it.
//
// Only what the operation wrote itself goes back: its applied rows stamped
// with Shopify's moment of our write. A value Shopify already held, with
// nothing sent, was not written by it (I-106); a stopped operation's rows not
// sent were never written. Each such row, by the mirror - what the table
// shows:
// - `change` - the mirror holds something other than the value before: it
//   returns;
// - `same` - the mirror holds the value before already. It gets a row too
//   (D-127: "for each product and field. Always"): the mirror may be behind
//   Shopify, and the product may change while the rollback waits. Shopify
//   holding the value before at the write - applied, nothing sent (I-106);
// - `invalid`, `gone` - the product or variant is gone from the mirror.
//
// The rows are made when the rollback starts, from this frozen preview, as an
// operation's are (D-071 item 7), by the rule of the journal (D-064), and written
// by the same portions - over whatever Shopify holds (write.js, compareAndSet).
// A rollback is not rolled back in turn (D-102 item 1): its tool is not
// reversible.

import {sameFieldValue} from '../fields/validate.js';

const READ_CHUNK = 500;

// One row the operation wrote - {id, old_value, new_value} - against the
// mirror now (`present`, `now`). {outcome, reason?}.
export function rollbackOutcome({field, row, present, now}) {
  if (!present) return {outcome: 'invalid', reason: 'gone'};
  if (sameFieldValue(field, now, row.old_value)) return {outcome: 'same'};
  return {outcome: 'change'};
}

// {totals}, as computePreview's (preview.js). Each portion's items go to
// `onItems` - the draft - before the next portion is read: an item is one row
// the operation wrote, with what stands now (the mirror's value) as its old
// value, the value before the operation as its new one, and the row as its
// source. A portion is whole products. The values come as the repositories
// hand them out - money in the currency's digits (D-109).
// `onPortion(products)` - as computePreview's (D-128).
export async function computeRollbackPreview({ctx, operation, field, portionSize = READ_CHUNK, onItems = async () => {}, onPortion = async () => {}}) {
  const totals = {products: 0, productsChanging: 0, productsUnchanged: 0, items: 0, change: 0, same: 0, invalid: 0, reasons: {}};
  let after = 0;

  for (;;) {
    const {productIds, rows} = await ctx.repo.operations.writtenRows(operation.id, {afterProductId: after, products: portionSize});
    if (productIds.length === 0) break;
    after = productIds.at(-1);

    // The mirror now, by "entity:id": the value and the product it belongs to.
    const mirror = new Map();
    for (const held of await ctx.repo.mirror.fieldValues(field, productIds)) {
      mirror.set(held.variantId === null ? `product:${held.productId}` : `variant:${held.variantId}`, held);
    }

    const items = [];
    const products = new Set();
    const changing = new Set();
    for (const row of rows) {
      const held = mirror.get(`${row.entity}:${row.entity_id}`);
      const present = Boolean(held) && held.productId === row.product_id;
      const now = present ? held.value : null;
      const result = rollbackOutcome({field, row, present, now});
      items.push({
        productId: String(row.product_id),
        variantId: row.entity === 'variant' ? String(row.entity_id) : null,
        oldValue: now,
        newValue: row.old_value,
        outcome: result.outcome,
        reason: result.reason ?? null,
        sourceChangeId: row.id,
      });
      products.add(row.product_id);
      totals[result.outcome] += 1;
      if (result.outcome === 'change') changing.add(row.product_id);
      if (result.reason) totals.reasons[result.reason] = (totals.reasons[result.reason] ?? 0) + 1;
    }
    totals.products += products.size;
    totals.productsChanging += changing.size;
    totals.items += items.length;
    await onItems(items);
    await onPortion(productIds.length);
  }

  totals.productsUnchanged = totals.products - totals.productsChanging;
  return {totals};
}
