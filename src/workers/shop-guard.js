// Whether a job may run for a shop right now.
//
// A shop flagged needs_reauth has no usable Admin API credential and cannot get
// one without a staff member opening the app. Failing its jobs would burn the
// retry budget and eventually drop real work; running them would produce a
// stream of 401s. So they are DEFERRED: pushed back with a delay, keeping their
// place, until access is restored and they carry on (D-033, requirement 4).
//
// The guard applies only to work that actually needs Shopify. Compliance
// webhooks in particular must never be deferred: shop/redact is a legal
// obligation, it touches only our own database, and it has to run whatever
// state the credential is in.

import {DelayedError} from 'bullmq';

import * as coreRepo from '../core/db/core-repo.js';

// How long to wait before looking again. Access comes back when a human opens
// the app, so polling faster than this achieves nothing.
export const DEFER_MS = 5 * 60 * 1000;

// How long a job waits after a token refresh that met passing trouble - the
// network, a 429, a 5xx (D-062). Nobody has to act for that to clear, and a
// network blip is over in seconds, so the next try comes sooner than above.
export const REFRESH_RETRY_MS = 60 * 1000;

// Topics whose handling calls the Admin API.
//
// Empty, and deliberately so. The stage 0 plan was to put the product topics
// here, but their handlers turned out not to call the Admin API at all: a body
// is written from what Shopify sent, and when a body cannot be trusted the
// handler QUEUES a re-fetch rather than making it (D-043). That re-fetch job is
// the one that needs a token, and it runs this same guard in workers/sync.js.
// Deferring the webhooks themselves would only hold back data that needs no
// credential to write.
export const TOPICS_NEEDING_SHOPIFY = new Set([]);

export function topicNeedsShopify(topic) {
  return TOPICS_NEEDING_SHOPIFY.has(topic);
}

// Catalogue webhooks are only meaningful for a shop that is installed and set
// up. For anything else - uninstalled, redacted, or still installing - the
// event is dropped.
//
// This is not merely defensive. Shopify has no "app installed" webhook (S-31),
// so between a reinstall and the first time somebody opens the app, a shop is
// live in Shopify and still `uninstalled` here. Product events arriving in that
// window have nowhere to go: the database may be gone, and if it is not, its
// mirror is as old as the gap. Writing them would produce a mirror that is part
// fresh and part stale, which is worse than one that is plainly old.
//
// What makes dropping them safe is the other half of D-047: a shop becoming
// active ALWAYS triggers a full sync, so the gap is closed in one go rather
// than event by event.
export function shopAcceptsCatalogueEvents(shop) {
  return Boolean(shop) && shop.status === 'active' && Boolean(shop.db_name);
}

// The sync_state key holding how many catalogue events were dropped this way.
export const IGNORED_WEBHOOKS_KEY = 'webhooks_ignored';

// Counts a dropped event, so the diagnostics page can say "seventeen product
// events arrived while the app was not open" rather than leaving a silence.
//
// Best effort by design: a redacted shop has no database to count in, and a
// counter is never a reason to fail a webhook.
export async function recordIgnoredCatalogueWebhook({ctx, topic, status, log}) {
  if (!ctx) return null;

  try {
    const current = (await ctx.repo.syncState.get(IGNORED_WEBHOOKS_KEY)) ?? {};
    const next = {
      count: Number(current.count ?? 0) + 1,
      lastAt: new Date().toISOString(),
      lastTopic: topic,
      shopStatus: status,
    };
    await ctx.repo.syncState.set(IGNORED_WEBHOOKS_KEY, next);
    return next;
  } catch (error) {
    log?.debug('Could not count an ignored catalogue webhook', {topic, error});
    return null;
  }
}

// Returns the shop row, or defers the job and throws DelayedError.
//
// DelayedError is how BullMQ is told the job was rescheduled rather than
// failed; without it the job would also be counted as a failed attempt.
export async function requireUsableShop(config, {shopDomain, job, token, log, repo = coreRepo}) {
  const shop = await repo.findShopByDomain(config, shopDomain);

  if (!shop) return null;

  if (shop.auth_state === 'needs_reauth') {
    log.warn('Job deferred: shop needs re-authentication', {
      shopId: shop.id,
      shop: shopDomain,
      job: job.name,
      retryInMs: DEFER_MS,
    });

    await job.moveToDelayed(Date.now() + DEFER_MS, token);
    throw new DelayedError();
  }

  return shop;
}

export {DelayedError};
