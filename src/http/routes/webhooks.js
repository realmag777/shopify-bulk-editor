// POST /webhooks - the single endpoint every Shopify webhook arrives at.
//
// The sequence is fixed and short, because Shopify allows five seconds for the
// whole request and treats anything outside 2xx as a failure (DECISIONS S-08):
//
//   1. verify HMAC over the raw body        -> 401 and nothing else happens
//   2. check the headers we need are there  -> 400
//   3. record the delivery                  -> a duplicate stops here with 200
//   4. enqueue                              -> 200
//
// Order matters at step 1. Nothing is parsed, logged as content, written, or
// enqueued before the signature checks out, because an unverified body is an
// unauthenticated stranger's input (CLAUDE.md).
//
// Step 3 is what makes redelivery safe. Shopify redelivers on any non-2xx, and
// a redelivery carries the same X-Shopify-Webhook-Id; the unique index on that
// column is what rejects it. The uniqueness check is the insert itself, not a
// preceding SELECT, so two workers racing on the same redelivery still produce
// one job.

import express from 'express';

import {
  verifyHmac,
  readHeaders,
  validateHeaders,
  isValidShopDomain,
} from '../../connectors/shopify/webhooks.js';
import * as coreRepo from '../../core/db/core-repo.js';
import {getQueue, QUEUE_WEBHOOK} from '../../core/queue.js';

// How long the job may take to be queued. Shopify gives the whole request five
// seconds (S-08); ioredis, with Redis gone, gives up only after its retries -
// 10 to 74 s (the Revizor, R-252) - when Shopify has long counted a failure and
// may already be redelivering. Past this the delivery is taken back and
// answered 500, inside Shopify's five seconds.
export const QUEUE_TIMEOUT_MS = 3_000;

// The shop a body names, by topic: the compliance payloads carry shop_domain
// (privacy-law-compliance: "shop_domain": "{shop}.myshopify.com"; I-178);
// app/uninstalled is the shop itself, its myshopify_domain - checked when
// there: the reference's own example of 2026-07 has it null (the Revizor).
const BODY_SHOP = Object.freeze({
  'shop/redact': {key: 'shop_domain', required: true},
  'customers/redact': {key: 'shop_domain', required: true},
  'customers/data_request': {key: 'shop_domain', required: true},
  'app/uninstalled': {key: 'myshopify_domain', required: false},
});

// Why a signed body is not a webhook of the header's shop, or null (R-261).
export function bodyRefusal(raw, headers) {
  let body;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    return 'not_json';
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return 'not_an_object';
  const rule = BODY_SHOP[headers.topic];
  if (!rule) return null;
  const named = body[rule.key];
  if (named === undefined || named === null) return rule.required ? 'no_shop_in_body' : null;
  return String(named).toLowerCase() === String(headers.shopDomain).toLowerCase() ? null : 'another_shop_in_body';
}

export function webhookRouter({config, log, repo = coreRepo, queue = null, queueTimeoutMs = QUEUE_TIMEOUT_MS}) {
  const router = express.Router();

  // express.raw, not express.json: HMAC is computed over the exact bytes
  // Shopify sent, and a parse-then-reserialise loses them.
  router.post(
    '/',
    express.raw({type: '*/*', limit: '5mb'}),
    async (req, res) => {
      const headers = readHeaders(req.headers);

      if (!verifyHmac(req.body, headers.hmac, config.shopify.apiSecret)) {
        log.warn('Webhook rejected: bad HMAC', {
          topic: headers.topic ?? null,
          shop: headers.shopDomain ?? null,
        });
        res.status(401).json({error: 'invalid_hmac'});
        return;
      }

      const missing = validateHeaders(headers);
      if (missing.length > 0) {
        log.warn('Webhook rejected: missing headers', {missing});
        res.status(400).json({error: 'missing_headers', missing});
        return;
      }

      if (!isValidShopDomain(headers.shopDomain)) {
        log.warn('Webhook rejected: shop domain is not a myshopify.com host', {
          shop: headers.shopDomain,
        });
        res.status(400).json({error: 'invalid_shop_domain'});
        return;
      }

      // The signature covers the body only, and the client secret signs more
      // than webhooks: an ID token (HS256 over "<header>.<payload>") and the
      // admin's launch URL (hmac over its query) are pairs of bytes and their
      // HMAC too. Replayed here with a topic and a shop of the sender's
      // choosing, they would pass - shop/redact of another shop (the Revizor,
      // R-261). Neither is JSON; every Shopify webhook is a JSON object. And
      // where the body names the shop, it must name the header's.
      const refused = bodyRefusal(req.body, headers);
      if (refused) {
        log.warn('Webhook rejected: the body is not a webhook of this shop', {topic: headers.topic, shop: headers.shopDomain, reason: refused});
        res.status(400).json({error: 'invalid_body'});
        return;
      }

      // The row this request recorded, until its job is queued.
      let recorded = null;
      try {
        const {id, duplicate} = await repo.recordWebhook(config, {
          webhookId: headers.webhookId,
          eventId: headers.eventId,
          shopDomain: headers.shopDomain,
          topic: headers.topic,
        });

        if (duplicate) {
          // A redelivery of something already accepted. 200, silently: asking
          // Shopify to try again would only bring it back.
          log.debug('Webhook already seen, ignoring', {
            webhookId: headers.webhookId,
            topic: headers.topic,
          });
          res.status(200).json({ok: true, duplicate: true});
          return;
        }
        recorded = id;

        const target = queue ?? getQueue(config, QUEUE_WEBHOOK);

        // An add that outlives the limit may still land later: the job then
        // runs once - its id is the webhook id, so a redelivery's add of the
        // same id is a no-op.
        let timer = null;
        const late = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`the job was not queued within ${queueTimeoutMs} ms`)), queueTimeoutMs);
        });
        await Promise.race([late, target.add(
          headers.topic,
          {
            webhookId: headers.webhookId,
            eventId: headers.eventId,
            topic: headers.topic,
            shopDomain: headers.shopDomain,
            triggeredAt: headers.triggeredAt,
            apiVersion: headers.apiVersion,
            // The body is parsed in the worker, not here: this handler's only
            // job is to get the event safely off the wire.
            body: req.body.toString('utf8'),
          },
          {jobId: headers.webhookId}
        )]).finally(() => clearTimeout(timer));

        recorded = null;
        log.info('Webhook queued', {topic: headers.topic, shop: headers.shopDomain});
        res.status(200).json({ok: true});
      } catch (error) {
        // 500 makes Shopify redeliver, which is what we want: the event is real
        // and we failed to store it. The row recorded for it goes first - left,
        // it would turn the redelivery into a "duplicate" and lose the event
        // (shop/redact too; App Store check 28.10). Should that fail as well,
        // the line below names the delivery to queue by hand.
        let forgotten = recorded === null;
        if (recorded !== null) {
          forgotten = await repo.forgetWebhook(config, recorded).then(() => true, () => false);
        }
        log.error('Webhook could not be queued', {
          topic: headers.topic,
          shop: headers.shopDomain,
          webhookId: headers.webhookId,
          redeliveryAccepted: forgotten,
          error,
        });
        res.status(500).json({error: 'internal_error'});
      }
    }
  );

  return router;
}
