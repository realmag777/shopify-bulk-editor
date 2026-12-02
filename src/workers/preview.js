// The queue `preview` (D-128): a large preview of a bulk edit or of a rollback,
// built here instead of inside the request (Q-075, option 2). Reading only -
// the shop's mirror and its draft; never Shopify.
//
// The job carries the shop and the draft, nothing else: what to build - the
// field, the action, its values, the selection - is what the request wrote
// into the draft after checking it (checkAction, parseFilters). The rights
// were the request's to check (`reading`); the job builds for the draft's
// author, whose draft it is.
//
// The draft is the job's state. Not building - replaced by a newer preview,
// failed, gone - the job ends quietly. A job BullMQ gives to another worker
// after a stall starts again from nothing: the items so far go (R-258). After
// each portion the draft says how far it has got, at the database's clock; a
// draft replaced meanwhile stops the build at the next portion. Whatever goes
// wrong once the draft is in hand fails the draft, so the page says so rather
// than waiting (R-268).

import * as coreRepo from '../core/db/core-repo.js';
import {createTenantContext} from '../core/db/tenant.js';
import {buildFieldRegistry} from '../core/fields/registry.js';
import {openSelection} from '../core/operations/selection.js';
import {buildBulkDraft, buildRollbackDraft} from '../core/operations/build.js';

// A build the draft no longer wants: stopped between two portions.
class Replaced extends Error {}

// `portionSize` - products a portion; a test makes it small to see a build
// stopped between two of them.
export function createPreviewProcessor({config, log, hooks = null, repo = coreRepo, createContext = createTenantContext, portionSize = undefined}) {
  return async function processPreview(job) {
    const {shopId, draftId} = job.data ?? {};
    const jobLog = log.child({job: job.name, shopId, draftId});
    let ctx = null;
    const started = Date.now();
    try {
      const shop = await repo.findShopById(config, shopId);
      if (!shop || shop.status !== 'active' || !shop.db_name) {
        jobLog.info('Preview job for a shop that is not active: nothing built');
        return {outcome: 'ignored', reason: 'shop_not_active'};
      }
      ctx = createContext(config, shop, {log: jobLog});
      const draft = await ctx.repo.drafts.byId(draftId);
      if (!draft || draft.status !== 'building') return {outcome: 'ignored', reason: 'not_building'};

      await ctx.repo.drafts.clearItems(draftId);
      const onPortion = async (done) => {
        if (!(await ctx.repo.drafts.progress(draftId, {done}))) throw new Replaced();
      };
      const fields = await buildFieldRegistry({hooks, ctx, log: jobLog});
      const field = fields.get(draft.field);
      if (!field) throw new Error(`the draft's field ${draft.field} is not in the registry`);

      let built;
      if (draft.selection?.kind === 'operation') {
        const operation = await ctx.repo.operations.byId(String(draft.selection.operationId));
        if (!operation) throw new Error('the operation of the rollback is gone');
        const written = await ctx.repo.operations.writtenCount(operation.id);
        if (!(await ctx.repo.drafts.progress(draftId, {done: 0, total: written.products}))) return {outcome: 'ignored', reason: 'replaced'};
        built = await buildRollbackDraft({ctx, draftId, operation, field, onPortion, portionSize});
      } else {
        const selection = await openSelection(ctx, draft.selection);
        // Everything the search found is gone since the request: an empty
        // preview, not an error.
        if (selection.error && selection.error !== 'empty_selection') throw new Error(`the draft's selection: ${selection.error}`);
        const opened = selection.error ? {kind: draft.selection.kind, count: 0, filters: {}, portions: async function* () {}} : selection;
        if (!(await ctx.repo.drafts.progress(draftId, {done: 0, total: opened.count}))) return {outcome: 'ignored', reason: 'replaced'};
        built = await buildBulkDraft({ctx, hooks, draftId, field, action: draft.action, params: draft.params, selection: opened, onPortion, portionSize});
      }
      if (!built.finished) return {outcome: 'ignored', reason: 'replaced'};
      jobLog.info('Preview built in the background', {products: built.totals.products, items: built.totals.items, ms: Date.now() - started});
      return {outcome: 'built', items: built.totals.items};
    } catch (error) {
      if (error instanceof Replaced) return {outcome: 'ignored', reason: 'replaced'};
      jobLog.error('Preview build failed', {error});
      // No shop or no database to say it in - the page's "waiting" words say
      // what to do (en.json, bulk.building.stuck).
      if (ctx) await ctx.repo.drafts.fail(draftId, 'internal').catch(() => {});
      return {outcome: 'failed'};
    }
  };
}
