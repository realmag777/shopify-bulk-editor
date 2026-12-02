// The direct check of a shop's plan (stage 7, step 4b; D-124 item3, D-125, R-7):
// the Partner API asked about the shop, its answer written as the copy and
// followed by the figures - one transaction (points.js, applyAnswer) - or the
// failure noted, and the last copy holds (D-090 item2).
//
// When it is asked (the plan of step 4, 4b item3):
//   - the confirmation of a mass operation - always, high priority; a
//     rollback never: it costs nothing and a plan never refuses it (I-154);
//   - opening the app, when the copy is older than copy_max_age_minutes -
//     medium priority, not waited for by the page;
//   - the return from the page of plans - high priority (its plan_handle is
//     never taken for the plan, D-125);
//   - an edit of a cell while direct_on_cell_edit is true - low priority.
//
// One attempt a shop by one way in its gap (ATTEMPT_GAP_MS; R-129), whatever
// came of it: a shop asking again and again - a page, a confirmation refused
// for points - does not take the Partner API's slots from every other shop,
// failures included. A request whose gap has not passed is not sent:
// `checked_recently`, nothing noted.
//
// The moment of the request is the one the connector takes just before it
// goes out (partner.js, R-130): an answer to an earlier request that comes back
// later changes nothing (R-56 a). Every failure - not configured, the shop's
// number not known yet, the limiter, a timeout, an answer not of the
// documented shape, the app's id not read - is noted as its code in the order
// of its request and returned; the caller goes on with the last copy. Nothing
// of the token, a header or a body is logged.

import {PartnerError} from '../../connectors/shopify/partner.js';
import {CURRENT_APP} from '../../connectors/shopify/queries/shop.js';
import {keys} from '../redis.js';
import {requestMoment} from '../db/points.js';
import {getBusinessConfig, planOf} from './business.js';

const APP_GID = /^gid:\/\/shopify\/App\/[1-9]\d{0,19}$/;
// An app's handle as it goes into an address: lower case, digits, dashes.
export const APP_HANDLE = /^[a-z0-9][a-z0-9-]{0,99}$/;
// How long the handle read is kept: it names a page, not money - a handle
// changed in the app's settings is picked up within the day.
export const APP_HANDLE_TTL_SECONDS = 86_400;
// How long a failed read is kept (R-142): every page asks GET /api/points, and
// a read that keeps failing must not cost an Admin API request each time.
export const APP_HANDLE_MISS_SECONDS = 300;
const NO_HANDLE = '-';

// The least time between two attempts of a shop by one way. The worker's
// (step 4c): after app/uninstalled, after an event of the feed, the daily
// round - an hour, so a round run again the same day asks nothing twice.
export const ATTEMPT_GAP_MS = Object.freeze({
  confirm: 10_000,
  edit: 10_000,
  open: 60_000,
  return: 60_000,
  uninstall: 60_000,
  feed: 60_000,
  daily: 3_600_000,
});

// `partner` - createPartnerClient; `client` - the Admin GraphQL client, for
// the app's own id (S-90, R-10: the Admin API's `app`, gid://shopify/App/N).
// It is the same for every shop: read once, by any shop's token, and kept in
// Redis with no expiry (step 4c) - a removed shop has no token to read it by,
// and a fresh worker asks about removed shops (the Revizor, 04:59). `redis` -
// for that and for the gap between a shop's attempts.
export function createPlanCheck({config, log, partner, client, redis}) {
  let appId = null;

  // The app's id as known - this process's, or Redis's - or null.
  async function knownAppId() {
    if (appId !== null) return appId;
    const kept = await redis.get(keys.partnerAppId(config));
    if (typeof kept === 'string' && APP_GID.test(kept)) appId = kept;
    return appId;
  }

  // The app as the Admin API says, by the shop's token; what of it is well
  // formed is kept - the id with no expiry, the handle for a day. null when
  // it could not be read.
  async function readApp(ctx) {
    let data;
    try {
      data = await client.request(ctx.shop, CURRENT_APP, {label: 'currentApp'});
    } catch {
      return null;
    }
    const id = typeof data?.app?.id === 'string' && APP_GID.test(data.app.id) ? data.app.id : null;
    const handle = typeof data?.app?.handle === 'string' && APP_HANDLE.test(data.app.handle) ? data.app.handle : null;
    if (id !== null) {
      await redis.set(keys.partnerAppId(config), id);
      appId = id;
    }
    if (handle !== null) await redis.set(keys.appHandle(config), handle, 'EX', APP_HANDLE_TTL_SECONDS);
    return {id, handle};
  }

  async function appIdFor(ctx) {
    if ((await knownAppId()) !== null) return appId;
    const app = await readApp(ctx);
    if (app === null) throw new PartnerError('no_app_id', 'The app\'s id could not be read from the Admin API');
    if (app.id === null) throw new PartnerError('no_app_id', 'The Admin API gave no gid://shopify/App/N');
    return app.id;
  }

  // The app's handle (step 5; R-141), for the address of the page of plans:
  // kept, or read by the shop's token - with or without the Partner API. null
  // when it could not be read: the panel shows no button rather than a guess,
  // and the failure is kept for a few minutes (R-142).
  async function appHandle(ctx) {
    const kept = await redis.get(keys.appHandle(config));
    if (kept === NO_HANDLE) return null;
    if (typeof kept === 'string' && APP_HANDLE.test(kept)) return kept;
    const handle = (await readApp(ctx))?.handle ?? null;
    if (handle === null) await redis.set(keys.appHandle(config), NO_HANDLE, 'EX', APP_HANDLE_MISS_SECONDS);
    return handle;
  }

  // Whether this attempt may go: the gap of its way taken in one SET NX PX.
  async function mayAttempt(ctx, via) {
    const gap = ATTEMPT_GAP_MS[via];
    if (!gap) throw new TypeError(`No gap for a check of the plan by "${via}"`);
    return (await redis.set(keys.partnerAsked(config, ctx.shop.id, via), '1', 'PX', gap, 'NX')) === 'OK';
  }

  // A handle config/business.json does not name (C-11): the shop is on the
  // default plan - safe for the money, but a paying shop would get the free
  // plan's points. Every such answer is an error line with the handle and the
  // shop; the first of a handle, for every process at once (Redis, no
  // expiry), is the owner's signal - one line of its own, not one a request.
  async function noteUnknownHandle(ctx, handle) {
    if (handle === null || handle === undefined || planOf(getBusinessConfig(), handle).known) return;
    ctx.log.error('Plan handle not in config/business.json: the shop is on the default plan', {shopId: ctx.shop.id, handle});
    if ((await redis.set(keys.unknownPlanHandle(config, handle), '1', 'NX')) !== 'OK') return;
    ctx.log.error('OWNER SIGNAL: a plan handle the service does not know - add it to plans.handles in config/business.json', {signal: 'plan_handle_unknown', shopId: ctx.shop.id, handle});
  }

  return Object.freeze({
    configured: partner.configured,
    knownAppId,
    appHandle,
    // {checked: true, applied, followed} or {checked: false, failure}.
    async check(ctx, {via, priority}) {
      if (!(await mayAttempt(ctx, via))) return {checked: false, failure: 'checked_recently'};
      let answer;
      try {
        if (!partner.configured) throw new PartnerError('not_configured');
        answer = await partner.activeSubscription({appId: await appIdFor(ctx), shopifyShopId: ctx.shop.shopifyShopId, priority});
      } catch (error) {
        if (!(error instanceof PartnerError)) throw error;
        // A request that never went out is noted by the moment of its failure.
        await ctx.points.noteFailure(error.code, {requestedAt: error.requestedAt ?? await requestMoment(config)});
        ctx.log.info('Plan not checked: the last copy holds', {via, failure: error.code});
        return {checked: false, failure: error.code};
      }
      await ctx.points.ensure();
      const result = await ctx.points.applyAnswer(answer.copy, {requestedAt: answer.requestedAt, via});
      ctx.log.info('Plan checked', {via, applied: result.applied, followed: result.followed, status: answer.copy.status, handle: answer.copy.handle});
      await noteUnknownHandle(ctx, answer.copy.handle);
      if (answer.copy.pendingHandle !== answer.copy.handle) await noteUnknownHandle(ctx, answer.copy.pendingHandle);
      return {checked: true, applied: result.applied, followed: result.followed};
    },
  });
}

// A check whose own trouble - the database, Redis, a bug - must not stop what
// asked for it (a confirmation, an edit, the opening of the app): logged, and
// the last copy holds.
export async function checkPlanQuietly(planCheck, ctx, options) {
  if (!planCheck) return {checked: false, failure: 'no_plan_check'};
  try {
    return await planCheck.check(ctx, options);
  } catch (error) {
    ctx.log.warn('Plan check failed: the last copy holds', {via: options.via, error});
    return {checked: false, failure: 'error'};
  }
}
