// The feed of the app's events in the Partner API (stage 7, step 4c; S-90,
// R-18 a, R-108, R-119 a): read every plan_check.feed_interval_seconds by one
// job of the worker for the whole app (workers/plan.js).
//
// An event is a reason to ask, never the plan (R-7, R-18 a): an event about a
// subscription or the app's relationship with a shop queues a direct check of
// that shop. The one exception - a freeze (R-108, Q-073): only the feed says a
// subscription is frozen, so SUBSCRIPTION_FROZEN / _UNFROZEN set and lift the
// mark of the copy themselves (points.js, applyFreezeEvent), and the shop is
// asked as well.
//
// The cursor (partner_feed): the occurredAt of the newest event read -
// Shopify's clock, compared only with occurredAt (D-050) - and the ids of the
// events read within OVERLAP_MS before it. The next read starts OVERLAP_MS
// before the cursor, oldest first: an event Shopify puts in late is not
// missed, and one read before is not read twice. With no cursor yet - the app
// was never read - the newest event becomes the cursor and nothing older is
// followed: the feed is about changes from now on; the copies are made by the
// direct checks. A first read that found the feed empty is remembered
// (polled_at, no cursor; R-136 a): the next read is from the feed's start, and
// all it finds is new - the app's very first event is followed, not taken for
// the cursor. More than PAGES_PER_READ × PAGE_SIZE events within the overlap
// would hold the cursor where it is (R-136 b): some 100 events a day for 1 000
// shops are far from it.
//
// Its shop: by the number of ShopReference.id (gid://shopify/Shop/N, R-119 a)
// in shops.shopify_shop_id, else by myshopifyDomain. A shop we do not know -
// left alone. An event type not known here - logged and left alone: the list
// may grow (S-90).

import {applyFreezeEvent, readFeedCursor, saveFeedCursor, noteFeedFailure} from '../db/points.js';
import {shopNumberOf} from '../db/core-repo.js';
import {PartnerError} from '../../connectors/shopify/partner.js';

export const OVERLAP_MS = 5 * 60_000;
// At most so many pages a read: the rest is the next read's.
export const PAGES_PER_READ = 5;
export const PAGE_SIZE = 100;

// What an event means here.
const ASK = new Set([
  'SUBSCRIPTION_CREATED', 'SUBSCRIPTION_UPDATED', 'SUBSCRIPTION_CANCELED', 'SUBSCRIPTION_CANCELLATION_SCHEDULED',
  'RELATIONSHIP_INSTALLED', 'RELATIONSHIP_UNINSTALLED', 'RELATIONSHIP_DEACTIVATED', 'RELATIONSHIP_REACTIVATED',
  'CHARGE_RECURRING',
]);
const FREEZE = Object.freeze({SUBSCRIPTION_FROZEN: true, SUBSCRIPTION_UNFROZEN: false});
// Known, and nothing of the plan: money of single and usage charges, credits,
// earnings.
const LEAVE = new Set([
  'CHARGE_ONE_TIME', 'CHARGE_USAGE', 'CREDIT_PENDING', 'CREDIT_APPLIED', 'CREDIT_FAILED',
  'EARNING_CHARGE_ONE_TIME', 'EARNING_CHARGE_RECURRING', 'EARNING_CHARGE_USAGE', 'EARNING_REFUND', 'EARNING_ADJUSTMENT', 'EARNING_CREDIT',
]);

// One read of the feed. `enqueue(shop)` - a direct check of the shop
// (workers/plan.js). {outcome, events, asked, frozen, unknown}.
export async function readFeed({config, log, partner, planCheck, repo, enqueue, freeze = applyFreezeEvent, cursor = {read: readFeedCursor, save: saveFeedCursor, fail: noteFeedFailure}}) {
  if (!partner.configured) return {outcome: 'not_configured'};
  const appId = await planCheck.knownAppId();
  if (!appId) return {outcome: 'no_app_id'};
  const was = await cursor.read(config);
  try {
    if (!was.cursorAt && !was.polledAt) {
      const {events} = await partner.events({appId, first: 1, orderBy: 'OCCURRED_AT_DESC', priority: 'medium'});
      const newest = events[0] ?? null;
      await cursor.save(config, {cursorAt: newest?.occurredAt ?? null, seenIds: newest ? [newest.id] : []});
      return {outcome: 'started', events: 0};
    }
    const seen = new Set(was.seenIds ?? []);
    // From the cursor less the overlap - or, the feed empty when last read,
    // from its start.
    const since = was.cursorAt ? new Date(new Date(was.cursorAt).getTime() - OVERLAP_MS) : null;
    let cursorAt = was.cursorAt ? new Date(was.cursorAt) : null;
    const read = [];
    let after = null;
    for (let page = 0; page < PAGES_PER_READ; page += 1) {
      const {events, next} = await partner.events({appId, since, after, first: PAGE_SIZE, priority: 'medium'});
      read.push(...events);
      if (!next) break;
      after = next;
    }
    const tally = {outcome: 'read', events: 0, asked: 0, frozen: 0, unknown: 0};
    for (const event of read) {
      if (seen.has(event.id)) continue;
      seen.add(event.id);
      tally.events += 1;
      if (cursorAt === null || event.occurredAt.getTime() > cursorAt.getTime()) cursorAt = event.occurredAt;
      if (LEAVE.has(event.eventType)) continue;
      if (!ASK.has(event.eventType) && !(event.eventType in FREEZE)) {
        tally.unknown += 1;
        log.info('Partner API event of a type not known here: left alone', {eventType: event.eventType});
        continue;
      }
      const shop = await shopOf(config, repo, event);
      if (!shop) continue;
      if (event.eventType in FREEZE) {
        if (await freeze(config, shop.id, {frozen: FREEZE[event.eventType], occurredAt: event.occurredAt})) tally.frozen += 1;
      }
      await enqueue(shop);
      tally.asked += 1;
    }
    // The ids of the overlap after the new cursor: the next read starts there.
    // Still empty - no cursor, read from the start again next time.
    const keepFrom = cursorAt === null ? 0 : cursorAt.getTime() - OVERLAP_MS;
    const kept = read.filter((event) => event.occurredAt.getTime() >= keepFrom).map((event) => event.id);
    await cursor.save(config, {cursorAt, seenIds: [...new Set(kept)]});
    return tally;
  } catch (error) {
    if (!(error instanceof PartnerError)) throw error;
    await cursor.fail(config, error.code);
    log.info('Partner API feed not read: the cursor holds', {failure: error.code});
    return {outcome: 'failed', failure: error.code};
  }
}

async function shopOf(config, repo, event) {
  const number = shopNumberOf(event.shopGid);
  if (number !== null) {
    const shop = await repo.findShopByShopifyId(config, number);
    if (shop) return shop;
  }
  return event.shopDomain ? ((await repo.findShopByDomain(config, event.shopDomain)) ?? null) : null;
}
