// Webhook processing.
//
// By the time a job reaches here the HTTP layer has already verified the HMAC,
// rejected duplicates by X-Shopify-Webhook-Id and answered 200. This side does
// the work, with retries and without a five-second ceiling over its head.
//
// Every outcome is written back to webhook_log, so the journal says what became
// of each delivery rather than only that it arrived.

import {UnrecoverableError} from 'bullmq';

import {TOPIC, eventTimeFromHeader} from '../connectors/shopify/webhooks.js';
import {rowsFromWebhookBody, looksTruncated} from '../connectors/shopify/mapper.js';
import * as coreRepo from '../core/db/core-repo.js';
import {getProducerClient} from '../core/redis.js';
import {signalBulkFinished, enqueueProductRefetch} from './sync.js';
import {dropShopDatabase} from '../core/db/provision.js';
import {createTenantContext} from '../core/db/tenant.js';
import {releaseReservesOfShop} from '../core/db/points.js';
import {settleOverReserves} from '../core/points/settle.js';
import {findAfterWrite} from '../core/operations/discrepancies.js';
import {
  requireUsableShop,
  topicNeedsShopify,
  shopAcceptsCatalogueEvents,
  recordIgnoredCatalogueWebhook,
} from './shop-guard.js';

// The switch on the Diagnostics page that pauses the product handlers, so that
// "a missed webhook is repaired by reconciliation" can be demonstrated on
// purpose (D-045).
export const PRODUCT_WEBHOOKS_PAUSED_KEY = 'sync.product_webhooks_paused';

// app/uninstalled: the merchant removed the app.
//
// The token is deleted immediately - it is dead anyway, and a credential we no
// longer need is a credential we should not be storing. The shop's DATABASE
// stays: a merchant who reinstalls next week should find their history, and
// Shopify sends shop/redact separately when the data really must go
// (ARCHITECTURE, section 9).
//
// Unless it is late (Q-025, option 2; D-086): an uninstall triggered before
// the app was last opened belongs to an installation that has ended and begun
// again - a removed app cannot be opened - and applying it would mark a
// working shop uninstalled. It happens when the worker was down through an
// uninstall and a quick reinstall.
async function handleUninstalled({config, log, hooks, shop, repo, triggeredAt}) {
  if (uninstallPredatesLastOpen(shop, triggeredAt)) {
    const openedAt = new Date(shop.last_id_token_iat).toISOString();
    log.warn('App uninstall NOT applied: the app was opened again after it', {
      shopId: shop.id,
      shop: shop.shop_domain,
      triggeredAt,
      openedAt,
    });
    return {outcome: 'ignored', note: `skipped: app opened again at ${openedAt}`};
  }

  await repo.markShopUninstalled(config, shop.id);

  log.info('App uninstalled', {shopId: shop.id, shop: shop.shop_domain});

  await hooks?.doAction('shop.uninstalled', {
    shop: {id: shop.id, domain: shop.shop_domain},
  });

  return 'done';
}

// Q-025, option 2 (D-086). Both times are Shopify's: X-Shopify-Triggered-At
// and the iat of the newest verified ID token (D-050). Without either there
// is nothing to judge by, and the uninstall is applied, as before.
export function uninstallPredatesLastOpen(shop, triggeredAt) {
  const triggered = Date.parse(triggeredAt ?? '');
  const opened = shop?.last_id_token_iat ? new Date(shop.last_id_token_iat).getTime() : Number.NaN;
  return Number.isFinite(triggered) && Number.isFinite(opened) && triggered < opened;
}

// D-053. A shop/redact refers to the data an uninstall left behind. If the
// shop has since installed the app again - it is active, and its current
// installation began after that uninstall - that data is the merchant's live
// data again, and erasing it would break a working shop. The web writes
// installed_at on activation, the worker writes uninstalled_at on
// app/uninstalled - possibly on different machines - so both are the
// database's NOW(3), and comparing them is allowed (D-050).
export function reinstalledSinceUninstall(shop) {
  if (shop?.status !== 'active' || !shop.installed_at || !shop.uninstalled_at) return false;
  return new Date(shop.installed_at).getTime() > new Date(shop.uninstalled_at).getTime();
}

// The points of a shop shop/redact erases (stage 7, step 3; R-78): each open
// reserve of its spends charged for what was written, over or not, then
// whatever is still held let go. A redelivery after the database is gone has
// nothing left to read: only the letting go (releaseReservesOfShop; the write
// sweep lets go such reserves too). Any other failure fails the job, which is
// run again: settling for free what was written would give it away.
// The shop's database gone: a table of a database that is not there is 1146
// (ER_NO_SUCH_TABLE) through withSchema, as every query here goes; 1049
// (ER_BAD_DB_ERROR) only for a connection opened on that database, kept for
// one (R-101 b).
const DATABASE_GONE = [1049, 1146];
export async function settlePointsOfRedacted(config, shop, {log}) {
  if (shop.db_name) {
    try {
      await settleOverReserves(createTenantContext(config, shop, {log}), {all: true});
    } catch (error) {
      if (!DATABASE_GONE.includes(error?.errno)) throw error;
    }
  }
  await releaseReservesOfShop(config, shop.id);
}

// shop/redact: erase the shop's data. Arrives some time after uninstall.
//
// The row in shops survives as a tombstone - status redacted, db_name null - so
// the status has somewhere to live and an audit trail remains, while everything
// identifying or usable is gone (D-025).
async function handleShopRedact({config, log, shop, repo, dropDatabase, settleRedacted, webhookId}) {
  if (reinstalledSinceUninstall(shop)) {
    const installedAt = new Date(shop.installed_at).toISOString();
    // The request was received and decided; the trace of that stays, tagged so
    // routine pruning never takes it (D-041, D-052).
    await repo.markComplianceRecord(config, webhookId, 'shop_redact_skipped');
    log.warn('Shop redact NOT carried out: the shop reinstalled the app after the uninstall it refers to', {
      shopId: shop.id,
      shop: shop.shop_domain,
      installedAt,
      uninstalledAt: new Date(shop.uninstalled_at).toISOString(),
    });
    return {outcome: 'ignored', note: `skipped: shop reinstalled at ${installedAt}`};
  }

  // Its points first, while its database is there to say what was written
  // (stage 7, step 3; R-78): every spend - an operation the uninstall left
  // running too - pays for what it wrote, the rest comes back.
  await settleRedacted(config, shop, {log});
  await dropDatabase(config, shop.id, {log});
  await repo.deleteShopToken(config, shop.id);
  await repo.markShopRedacted(config, shop.id);

  // Every delivery of this shop's goes, except this one (Q-017). The row
  // recording that the erasure was carried out is the evidence that it was, and
  // deleting it along with the rest left nothing in the database at all - plus
  // it dropped deduplication for this delivery, so a redelivery would have run
  // the whole thing again.
  const removed = await repo.deleteWebhookLogForShop(config, shop.shop_domain, {
    exceptWebhookId: webhookId,
  });

  // Tagged before the outcome is written, so the row is already marked as
  // evidence by the time anything else can touch it. Topic, shop domain and
  // processed_at are already on the row; together they are the trace.
  await repo.markComplianceRecord(config, webhookId, 'shop_redact');

  // Deliberately loud: this is destructive and irreversible, and someone
  // answering a data-protection question later needs to find it.
  log.warn('Shop redacted: database dropped, token and webhook log removed', {
    shopId: shop.id,
    shop: shop.shop_domain,
    webhookRowsRemoved: removed,
    traceKept: webhookId,
  });

  return 'done';
}

// customers/redact and customers/data_request.
//
// We hold no customer data at all - the mirror is products and variants - so
// there is nothing to erase and nothing to hand over. Both are still mandatory
// subscriptions and still have to be answered, so they are recorded as ignored
// with the reason, rather than silently dropped (ARCHITECTURE, section 9).
async function handleCustomerCompliance({log, topic, shopDomain}) {
  log.info('Customer compliance webhook: no customer data is stored', {
    topic,
    shop: shopDomain,
  });
  return 'ignored';
}

// `dropDatabase` is injected rather than imported at the point of use. It is
// the single most destructive call in the process, and a test that exercises
// the redact path should be able to assert it was requested without a real
// DROP DATABASE and a real connection pool being involved.
// bulk_operations/finish: an export this app started has finished.
//
// The body says "done" and nothing more - no download URL, no counts (S-23) -
// so there is nothing to collect here. All this does is wake the sync job that
// is already waiting, which then asks the API for the URL. If no job is
// waiting (a worker restarted, say), the signal simply expires: the sync job
// resumes from the operation id in sync_state instead.
async function handleBulkFinish({config, log, shop, body, redis, signal}) {
  let payload = {};
  try {
    payload = JSON.parse(body ?? '{}');
  } catch {
    // The signal does not depend on the body, so an unparseable one is worth a
    // line and nothing more.
    log.warn('bulk_operations/finish body could not be parsed');
  }

  await signal(config, redis, shop.id, {
    operationId: payload.admin_graphql_api_id ?? null,
    status: payload.status ?? null,
  });

  log.debug('Bulk operation finish signalled', {
    shopId: shop.id,
    status: payload.status ?? null,
  });

  return 'done';
}

// ─── Products ─────────────────────────────────────────────────────────────────
//
// The mirror holds confirmed Shopify state, so a product webhook simply writes
// Shopify's truth - there is no echo of our own edits to recognise
// (ARCHITECTURE, section 7). What makes these handlers more than a write is
// everything a body cannot be trusted with:
//
//   - it may be cut short at 100 variants (S-34), so a body that looks
//     incomplete is not written at all and a full re-fetch is queued instead
//     (D-043, I-043);
//   - it never deletes a variant by leaving it out (D-043);
//   - it may arrive after the product was deleted, so a tombstone beats it
//     (D-049);
//   - it may arrive older than what the mirror holds, and then it loses
//     (ARCHITECTURE, section 7) - that comparison lives in the mirror layer,
//     where every path shares it.

function parseProductBody(topic, raw) {
  try {
    return JSON.parse(raw ?? '');
  } catch {
    // Retrying does not make a body parse. UnrecoverableError tells BullMQ to
    // stop at the first attempt rather than spend all five on it.
    throw new UnrecoverableError(`${topic} body is not valid JSON`);
  }
}

// Checked in the handler, not only in the UI, and only in development: a
// value that somehow reached a production database must switch nothing off
// (D-045).
async function productHandlersPaused(config, ctx) {
  if (!config.isDevelopment) return false;
  return (await ctx.repo.options.get(PRODUCT_WEBHOOKS_PAUSED_KEY, false)) === true;
}

async function handleProductDelete({ctx, body, log}) {
  // The whole body is {"id": <number>} (S-32): no GID, no timestamp. The id is
  // the mirror's primary key, so it is all that is needed.
  const productId = Number(body?.id);
  if (!Number.isSafeInteger(productId) || productId <= 0) {
    throw new UnrecoverableError('products/delete body has no usable product id');
  }

  // Unconditional: deletion in Shopify is irreversible (S-33), so no update,
  // however late or however new it claims to be, can undo it. The tombstone
  // written here is what makes that stick (D-049).
  const removed = await ctx.repo.mirror.deleteProducts([productId]);

  log.info('Product deleted', {productId, ...removed});
  return 'done';
}

async function handleProductUpsert({config, ctx, shop, topic, body, eventAt, log, enqueueRefetch}) {
  let rows;
  try {
    rows = rowsFromWebhookBody(body);
  } catch (error) {
    throw new UnrecoverableError(`${topic} body could not be mapped: ${error.message}`);
  }

  const {product, variants, variantsInBody, variantGidsInBody} = rows;

  // Checked here as well as in the mirror layer, so a deleted product does not
  // earn a re-fetch on its way to being refused.
  if (await ctx.repo.mirror.isTombstoned(product.id)) {
    log.debug('Product webhook for a deleted product, ignored', {productId: product.id});
    return 'ignored';
  }

  const mirrorVariantCount = await ctx.repo.products.variantsCount(product.id);

  if (looksTruncated({variantsInBody, mirrorVariantCount, variantGidsInBody})) {
    // Not written, not even partially: aggregates computed from a third of the
    // variants are wrong (S-34), and the re-fetch is seconds away. This also
    // covers a deleted variant - the mirror knows one more than the body - and
    // the re-fetch, being complete, is what removes it.
    await enqueueRefetch(config, {
      shopId: shop.id,
      shopDomain: shop.shop_domain,
      productId: product.id,
      reason: `${topic}:incomplete_body`,
    });

    log.info('Product webhook body looks incomplete; full re-fetch queued', {
      productId: product.id,
      variantsInBody,
      variantGidsInBody,
      mirrorVariantCount,
    });
    return 'done';
  }

  // eventAt is Shopify's X-Shopify-Triggered-At, used only to order this
  // webhook against another webhook of the same product and the same second
  // (Q-021, D-050).
  const result = await ctx.repo.mirror.writeProduct({product, variants, complete: false, eventAt});

  // A value a mass operation wrote, changed by another program after it
  // (D-071 item 5; core/operations/discrepancies.js). Also for a body the mirror
  // held already: a job run again after a failure here finds the mirror
  // written, and the rule must still run - its key keeps it from counting
  // twice. Not for a deleted product.
  if (result.skipped !== 'tombstoned') await findAfterWrite({repo: ctx.repo, product, variants, log});

  if (result.skipped) {
    log.debug('Product webhook not written', {productId: product.id, skipped: result.skipped});
    return 'ignored';
  }

  log.debug('Product written from webhook', {productId: product.id, variants: variants.length});
  return 'done';
}

async function handleProductEvent({config, log, shop, topic, job, createContext, enqueueRefetch}) {
  // D-047: a shop that is not active has nowhere to put this, and its mirror is
  // due a full sync the moment it becomes active again anyway.
  if (!shopAcceptsCatalogueEvents(shop)) {
    let ctx = null;
    if (shop?.db_name) {
      try {
        ctx = createContext(config, shop, {log});
      } catch {
        ctx = null;
      }
    }

    await recordIgnoredCatalogueWebhook({ctx, topic, status: shop?.status ?? null, log});
    log.debug('Product webhook for a shop that is not active, ignored', {
      status: shop?.status ?? null,
    });
    return 'ignored';
  }

  const ctx = createContext(config, shop, {log});

  if (await productHandlersPaused(config, ctx)) {
    // Every single one, at warn: a forgotten switch has to look like a
    // forgotten switch, not like a broken sync (D-045).
    log.warn('Product webhook skipped: product handlers are paused on the Diagnostics page', {topic});
    return 'ignored';
  }

  const body = parseProductBody(topic, job.data.body);

  if (topic === TOPIC.PRODUCTS_DELETE) {
    return handleProductDelete({ctx, body, log});
  }

  return handleProductUpsert({
    config,
    ctx,
    shop,
    topic,
    body,
    eventAt: eventTimeFromHeader(job.data.triggeredAt),
    log,
    enqueueRefetch,
  });
}

export function createWebhookProcessor({
  config,
  log,
  hooks,
  repo = coreRepo,
  dropDatabase = dropShopDatabase,
  // The points of a shop before its database goes (stage 7, step 3) -
  // injected as dropDatabase is: it reads the database and writes sbe_core.
  settleRedacted = settlePointsOfRedacted,
  redis = null,
  signal = signalBulkFinished,
  createContext = createTenantContext,
  enqueueRefetch = enqueueProductRefetch,
}) {
  return async function processWebhook(job, token) {
    const {topic, shopDomain, webhookId} = job.data;
    const jobLog = log.child({topic, shop: shopDomain});

    try {
      // Compliance topics are never gated on credentials: they touch only our
      // own database and they are a legal obligation.
      const shop = topicNeedsShopify(topic)
        ? await requireUsableShop(config, {shopDomain, job, token, log: jobLog, repo})
        : await repo.findShopByDomain(config, shopDomain);

      // Happens on every fresh `shopify app dev`: Shopify delivers
      // app/uninstalled for the previous install before this shop exists in our
      // database. There is nothing to do and nothing wrong, but a completely
      // silent skip is hard to tell apart from a job that never ran, so it
      // leaves one debug line.
      if (!shop && topic !== TOPIC.CUSTOMERS_REDACT && topic !== TOPIC.CUSTOMERS_DATA_REQUEST) {
        jobLog.debug('Webhook for a shop that is not in sbe_core, skipping');
      }

      // A handler returns its outcome, or {outcome, note} when the journal row
      // should also say why (D-053: a redact that was not carried out).
      let result;

      switch (topic) {
        case TOPIC.APP_UNINSTALLED:
          result = shop
            ? await handleUninstalled({config, log: jobLog, hooks, shop, repo, triggeredAt: job.data.triggeredAt})
            : 'ignored';
          break;

        case TOPIC.SHOP_REDACT:
          result = shop
            ? await handleShopRedact({config, log: jobLog, shop, repo, dropDatabase, settleRedacted, webhookId})
            : 'ignored';
          break;

        case TOPIC.CUSTOMERS_REDACT:
        case TOPIC.CUSTOMERS_DATA_REQUEST:
          result = await handleCustomerCompliance({log: jobLog, topic, shopDomain});
          break;

        case TOPIC.PRODUCTS_CREATE:
        case TOPIC.PRODUCTS_UPDATE:
        case TOPIC.PRODUCTS_DELETE:
          result = await handleProductEvent({
            config,
            log: jobLog,
            shop,
            topic,
            job,
            createContext,
            enqueueRefetch,
          });
          break;

        case TOPIC.BULK_OPERATIONS_FINISH:
          result = shop
            ? await handleBulkFinish({
              config,
              log: jobLog,
              shop,
              body: job.data.body,
              redis: redis ?? getProducerClient(config),
              signal,
            })
            : 'ignored';
          break;

        default:
          // A topic we have not implemented yet. Recorded rather than retried:
          // retrying would not make the handler appear.
          jobLog.warn('Webhook topic has no handler', {topic});
          result = 'ignored';
      }

      // The note goes to webhook_log.error, the journal's only text column.
      const {outcome, note} = typeof result === 'string' ? {outcome: result, note: null} : result;
      const marked = await repo.finishWebhook(config, webhookId, outcome, note);

      // Zero rows means the journal entry vanished while we were working on it.
      // That used to happen on every redact, silently, and it is what Q-017
      // was about - so it is now noticed rather than assumed away.
      if (marked === 0) {
        jobLog.warn('Webhook journal entry was gone when the outcome was written', {
          webhookId,
          outcome,
        });
      }

      return outcome;
    } catch (error) {
      // A deferral is not a failure: rethrow it untouched so BullMQ reschedules
      // the job instead of counting an attempt, and leave the log row alone so
      // the retry can still complete it.
      if (error.name === 'DelayedError') throw error;

      await repo
        .finishWebhook(config, webhookId, 'failed', error.message)
        .catch(() => {});

      jobLog.error('Webhook processing failed', {error});
      throw error;
    }
  };
}

// Builds a shop context for handlers that need one. Not used by the stage 0
// topics, which work on sbe_core alone; stage 1 handlers use it.
export async function contextForShop(config, shopDomain, {log, repo = coreRepo}) {
  const shop = await repo.findShopByDomain(config, shopDomain);
  if (!shop || !shop.db_name) return null;
  return createTenantContext(config, shop, {log});
}
