// Discrepancies after the write (D-071 item 5; plan of stage 5, step 5): a
// products/update webhook of a product a mass operation wrote carries, for a
// value the operation wrote, something other than ours - later than our last
// write of it and inside the operation's window. The webhook worker calls
// findAfterWrite with the rows the body maps to, once the mirror took them.
//
// - Ours is the journal's last word on the value, from any batch: an edit
//   through Mintwort after the operation is ours, not theirs.
// - Later than our last write, Shopify's clock on both sides (D-050): the
//   webhook of our own write carries our moment and our value, and is none.
// - The window: from the operation's write of the product to its last write
//   plus DISCREPANCY_WINDOW_MINUTES, by the webhook's updated_at - when the
//   change was made, not when the webhook came: Shopify delivers one again for
//   up to four hours (S-33). A running operation's window is open.
// - A value with a row of ours still to be sent is left alone: the webhook may
//   be that write on its way, whose moment the journal does not have yet.
// - Their value, once found, comes back in every later webhook of the product,
//   whatever else changed: it is found once. Another value of theirs is new.
// - Values compare as compare-and-set compares them (sameFieldValue): money by
//   its decimal value, text in one Unicode form. A shift of updatedAt with no
//   field changed (S-49) is no discrepancy: the values are the same.
//
// An operation over that gets one holds the queue again (D-071 item 5); a
// running one holds it when it ends (tenant.js, settleBatch).
import {loadCoreFields} from '../fields/registry.js';
import {sameFieldValue} from '../fields/validate.js';
import {DISCREPANCY_WINDOW_MINUTES, dbDateTime} from '../db/tenant.js';

const WINDOW_MS = DISCREPANCY_WINDOW_MINUTES * 60_000;

// A DATETIME text - the mapper's form - or a Date, both UTC, in milliseconds.
function ms(value) {
  if (value instanceof Date) return value.getTime();
  return Date.parse(`${String(value).replace(' ', 'T')}Z`);
}

let coreFields = null;
const fieldsByKey = () => (coreFields ??= new Map(loadCoreFields().map((field) => [field.key, field])));

// The rule on products the mirror took at once - `groups`, [{product,
// variants}], the rows a webhook's body maps to (mapper.js,
// rowsFromWebhookBody) or a page's: the product's fields and
// updated_at_remote, each variant's fields by its id - for the operations
// `watched`. Two queries for them all, whatever their number: what the
// operations wrote of them, and the journal's last word on those values.
// `windowEnds` - the ends of the windows of operations over, read once: a
// caller that runs the rule many times keeps them (the full sync, a run).
// The number of discrepancies new.
async function findOn({repo, groups, watched, windowEnds = new Map(), log, fields}) {
  const written = await repo.discrepancies.writtenOf(watched.map((operation) => operation.id), groups.map((group) => Number(group.product.id)));
  if (written.length === 0) return 0;
  const running = new Set(watched.filter((operation) => operation.running).map((operation) => operation.id));

  // Of each value, the operations' latest row: the one whose window counts.
  const byValue = new Map();
  for (const change of written) byValue.set(`${change.entity}:${change.entity_id}:${change.field}`, change);
  const last = await repo.discrepancies.lastOf([...byValue.values()].map((change) => ({
    entity: change.entity, entityId: change.entity_id, field: change.field,
  })));
  const products = new Map(groups.map((group) => [Number(group.product.id), group.product]));
  const variants = new Map(groups.flatMap((group) => (group.variants ?? []).map((variant) => [Number(variant.id), variant])));

  let found = 0;
  for (const [key, change] of byValue) {
    const field = fields.get(change.field);
    const product = products.get(Number(change.product_id));
    const row = change.entity === 'variant' ? variants.get(Number(change.entity_id)) : product;
    // A field not in the registry, or a variant the body did not bring.
    if (!field || !product || !row || !Object.hasOwn(row, change.field)) continue;
    const at = ms(product.updated_at_remote);
    if (Number.isNaN(at)) continue;
    const ours = last.get(key);
    if (!ours || ours.open || ours.value === undefined || !ours.writtenAt) continue;
    const theirs = row[change.field];
    if (sameFieldValue(field, theirs, ours.value)) continue;
    if (at <= ours.writtenAt.getTime()) continue;

    const over = !running.has(change.batch_id);
    if (over) {
      if (!windowEnds.has(change.batch_id)) windowEnds.set(change.batch_id, await repo.discrepancies.lastWrittenAt(change.batch_id));
      const end = windowEnds.get(change.batch_id);
      if (!end || at > end.getTime() + WINDOW_MS) continue;
    }
    // Their value found already: every later webhook of the product brings it
    // back, whatever else changed. Only another value of theirs is new.
    const before = await repo.discrepancies.lastTheirs(change.batch_id, change.id);
    if (before !== undefined && sameFieldValue(field, theirs, before)) continue;

    const isNew = await repo.discrepancies.recordAfterWrite({
      batchId: change.batch_id,
      change,
      ourValue: ours.value,
      // In the mirror's form - money a number; the journal keeps it in the
      // currency's digits, as it hands every value out (tenant.js, D-109).
      theirValue: theirs,
      writtenAt: dbDateTime(ours.writtenAt),
      shopifyUpdatedAt: product.updated_at_remote,
      hold: over,
    });
    if (!isNew) continue;
    found += 1;
    log?.info('Discrepancy after the write', {batchId: change.batch_id, productId: change.product_id, entity: change.entity, entityId: change.entity_id, field: change.field});
  }
  return found;
}

// `product`, `variants` - the mirror's rows of the webhook's body (mapper.js,
// rowsFromWebhookBody). The number of discrepancies new.
export async function findAfterWrite({repo, product, variants = [], log = null, fields = fieldsByKey()}) {
  const watched = await repo.discrepancies.watched();
  if (watched.length === 0) return 0;
  return findOn({repo, groups: [{product, variants}], watched, log, fields});
}

// The rule for products the mirror took as the truth many at a time: a page
// of the hourly reconciliation (D-102 item 2; I-116 item 8), a batch of the full
// sync (D-104 item 4). Another program's change inside an operation's window
// whose webhook was lost reaches the mirror by one of them - their values now
// and Shopify's updatedAt, the rows a webhook's body maps to (sync.js,
// mapGroup). The rule runs on them as on a webhook's: the window is Shopify's
// clock, so a change found an hour late is still inside it, and the queue is
// held as by a late webhook - after the operation running now, never in its
// middle.
//
// Outside every window it costs one query - the operations watched - or none
// when the caller read them already (`watched`; the full sync, once a run).
// Inside one, two for the whole group: what the operations wrote of it, and
// the journal's last word on those values. Not a product the write left out as
// deleted (`tombstoned`), as a re-fetch leaves its deleted one. Nothing more
// is asked of Shopify. `groups` - [{product, variants}]; `windowEnds` - see
// findOn. The number new.
export async function findAfterWriteOnPage({
  repo, groups, tombstoned = [], log = null, fields = fieldsByKey(), watched: given = null, windowEnds = new Map(),
}) {
  if (groups.length === 0) return 0;
  const watched = given ?? await repo.discrepancies.watched();
  if (watched.length === 0) return 0;
  // A deleted product is not even asked about: what the query answers is some
  // of what it was asked.
  const gone = new Set(tombstoned.map(Number));
  const candidates = groups.filter((group) => !gone.has(Number(group.product.id)));
  if (candidates.length === 0) return 0;
  return findOn({repo, groups: candidates, watched, windowEnds, log, fields});
}
