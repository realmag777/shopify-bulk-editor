// The settlement of a shop's spends of points (stage 7, step 3; foundations
// §3.3, §3.4; I-155): every open reserve of the shop whose spend is over is
// charged for what was really written, and the rest comes back.
//
// One rule for a mass operation and an edit of a cell (R-77, R-85): the
// different products written - applied, with the moment Shopify recorded our
// write; a value found already in Shopify costs nothing (I-106) - at the price
// the reserve was made for: (reserve / products reserved) x written. The
// reserve was the tool's price times the products, so the division is whole;
// and settleReserve never takes more than the reserve.
//
// Idempotent: a reserve settles once (settled_at), so the callers may meet -
// the worker after a portion and after the answers to edits, the stop of an
// operation, the sweep once a minute (a settlement a crash cut off), and
// shop/redact. The rows of the shop's database are read through its
// repository, before the settlement's own transaction (R-95): those of a
// spend that is over are final.
//
// `all` - every open reserve, over or not (shop/redact, R-78): an operation
// the uninstall left running pays for what it wrote, the rest comes back. A
// reserve whose spend is not in the database at all - lost, or of a test -
// is let go, said in the log.

import {subjectOfActor} from '../db/points.js';

export async function settleOverReserves(ctx, {all = false} = {}) {
  const log = ctx.log;
  let settled = 0;
  for (const reserve of await ctx.points.openReserves()) {
    const ref = {kind: reserve.ref_kind, id: Number(reserve.ref_id)};
    const spend = ref.kind === 'operation' ? await ctx.repo.spending.operation(ref.id) : await ctx.repo.spending.edit(ref.id);
    if (spend && !spend.over && !all) continue;
    if (!spend) log.warn('A reserve of points without its spend: let go', {ref: ref.kind, refId: ref.id, points: reserve.points});
    const written = spend?.written ?? 0;
    const spent = spend && spend.products > 0 ? (reserve.points / spend.products) * written : 0;
    const result = await ctx.points.settle({
      ref,
      spent: Math.round(spent),
      toolId: spend?.toolId ?? null,
      batchId: spend?.batchId ?? null,
      changeId: ref.kind === 'edit' ? ref.id : null,
      subject: subjectOfActor(spend?.actor),
    });
    if (result.settled) settled += 1;
    if (result.overReserve > 0) {
      log.warn('A spend wrote more than its reserve: the reserve is charged, no more', {ref: ref.kind, refId: ref.id, over: result.overReserve});
    }
  }
  return settled;
}
