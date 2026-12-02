// The build of a preview's draft (D-128): inside the request when it is small,
// in a job of the queue `preview` when it is not - the same functions, the same
// draft, so the two paths cannot drift apart.
//
// How big is measured in rows, not products (R-256): a product may hold up to
// 2 048 variants (Shopify, 2025), so a price over 2 000 products can be four
// million rows. A field of the product - a row a product; of a variant - the
// variants the selection reads; a rollback - the rows its operation wrote.

import {computePreview} from './preview.js';
import {computeRollbackPreview} from './rollback.js';

export const PREVIEW_JOB = 'preview_build';

// How long the request waits for the job to be queued - as a webhook does
// (I-177): past it the draft fails and the person is told, not left waiting.
export const PREVIEW_QUEUE_TIMEOUT_MS = 3_000;

// A draft whose build has not moved for this long is shown as waiting for the
// background work (R-258): the worker stopped, or the job was lost. One
// portion of 500 products takes well under a second (S-96).
export const PREVIEW_STUCK_SECONDS = 60;

// Rows the preview of `field` over an opened selection reads - counted no
// further than past `cap`: the caller asks only whether it is over (S-97).
export async function previewRows(ctx, field, selection, {cap = null} = {}) {
  if (field.entity !== 'variant') return selection.count;
  return selection.kind === 'search'
    ? ctx.repo.products.searchVariantCount(selection.search, selection.filters ?? {}, {cap})
    : ctx.repo.products.idsVariantCount(selection.ids, selection.filters ?? {}, {cap});
}

// The selection as the draft keeps it - what the job opens again. The ids of
// checked rows only for a draft built in the background: one built in the
// request never needs them again.
export function draftSelection(selection, {withIds = false} = {}) {
  return {
    kind: selection.kind,
    ...(selection.kind === 'search' ? {search: selection.search} : {}),
    ...(selection.kind === 'ids' && withIds ? {ids: selection.ids} : {}),
    ...(Object.keys(selection.filters ?? {}).length > 0 ? {filters: selection.filters} : {}),
    count: selection.count,
    missing: selection.missing,
  };
}

// The items of a bulk edit's preview into the draft, then its totals. `onPortion`
// - the products done so far. {finished, totals}: not finished - a newer
// preview replaced the draft meanwhile.
export async function buildBulkDraft({ctx, hooks, draftId, field, action, params, selection, onPortion = async () => {}, portionSize = undefined}) {
  let seq = 0;
  let done = 0;
  const {totals} = await computePreview({
    ctx,
    hooks,
    field,
    action,
    params,
    filters: selection.filters ?? {},
    portions: (size) => selection.portions(size),
    portionSize,
    onItems: async (items) => {
      await ctx.repo.drafts.addItems(draftId, seq, items);
      seq += items.length;
    },
    onPortion: async (products) => {
      done += products;
      await onPortion(done);
    },
  });
  return {finished: await ctx.repo.drafts.finish(draftId, totals), totals};
}

// The same for a rollback (R-257).
export async function buildRollbackDraft({ctx, draftId, operation, field, onPortion = async () => {}, portionSize = undefined}) {
  let seq = 0;
  let done = 0;
  const {totals} = await computeRollbackPreview({
    ctx,
    operation,
    field,
    portionSize,
    onItems: async (items) => {
      await ctx.repo.drafts.addItems(draftId, seq, items);
      seq += items.length;
    },
    onPortion: async (products) => {
      done += products;
      await onPortion(done);
    },
  });
  return {finished: await ctx.repo.drafts.finish(draftId, totals), totals};
}

// The job of a draft, queued within the limit. Its id names the shop and the
// draft: queued twice, it runs once. One attempt - a build that failed says
// so in the draft, and the person previews again.
export async function enqueuePreview(queue, {shopId, draftId}, {timeoutMs = PREVIEW_QUEUE_TIMEOUT_MS} = {}) {
  let timer = null;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`the preview was not queued within ${timeoutMs} ms`)), timeoutMs);
  });
  try {
    await Promise.race([late, queue.add(PREVIEW_JOB, {shopId, draftId}, {jobId: `preview-${shopId}-${draftId}`, attempts: 1})]);
  } finally {
    clearTimeout(timer);
  }
}
