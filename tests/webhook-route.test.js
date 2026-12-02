// POST /webhooks (src/http/routes/webhooks.js) end to end over HTTP, with the
// journal and the queue as stand-ins: a delivery whose job could not be queued
// must not stay recorded, or Shopify's redelivery of it would be taken for a
// duplicate and the event lost - shop/redact too (App Store check 28.10).

import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import express from 'express';

import {webhookRouter} from '../src/http/routes/webhooks.js';
import {HEADER} from '../src/connectors/shopify/webhooks.js';
import {silentLog} from './helpers/env.js';

const SECRET = 'test-client-secret';
const config = {shopify: {apiSecret: SECRET}};

// webhook_log as the route uses it: insert or duplicate by webhook id, and
// the take-back of a row by its id while it is still queued.
function fakeJournal() {
  const rows = new Map();
  let next = 1;
  return {
    rows,
    async recordWebhook(cfg, {webhookId}) {
      if ([...rows.values()].some((row) => row.webhookId === webhookId)) return {id: null, duplicate: true};
      const id = next++;
      rows.set(id, {webhookId, status: 'queued'});
      return {id, duplicate: false};
    },
    async forgetWebhook(cfg, id) {
      const row = rows.get(id);
      if (!row || row.status !== 'queued') return 0;
      rows.delete(id);
      return 1;
    },
  };
}

async function serve(router) {
  const app = express();
  app.use('/webhooks', router);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  return {url: `http://127.0.0.1:${server.address().port}/webhooks`, close: () => new Promise((resolve) => server.close(resolve))};
}

function deliver(url, {webhookId = 'wh-1', topic = 'shop/redact'} = {}) {
  const body = Buffer.from(JSON.stringify({shop_domain: 'route-test.myshopify.com'}), 'utf8');
  return fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [HEADER.hmac]: createHmac('sha256', SECRET).update(body).digest('base64'),
      [HEADER.topic]: topic,
      [HEADER.domain]: 'route-test.myshopify.com',
      [HEADER.webhookId]: webhookId,
      [HEADER.eventId]: 'ev-1',
      [HEADER.apiVersion]: '2026-07',
      [HEADER.triggeredAt]: '2026-10-28T11:00:00.000000Z',
    },
    body,
  });
}

test('a delivery whose job could not be queued: 500, its record taken back, and the redelivery queued - not called a duplicate', async () => {
  const repo = fakeJournal();
  const jobs = [];
  let failing = 1;
  const queue = {async add(name, data, options) {
    if (failing > 0) { failing -= 1; throw new Error('Redis went away'); }
    jobs.push({name, jobId: options.jobId});
  }};
  const log = silentLog();
  const {url, close} = await serve(webhookRouter({config, log, repo, queue}));
  try {
    const first = await deliver(url);
    assert.equal(first.status, 500);
    assert.equal(repo.rows.size, 0, 'the record is taken back');
    const line = log.entries.find((entry) => entry.level === 'error');
    assert.equal(line.m, 'Webhook could not be queued');
    assert.equal(line.d.redeliveryAccepted, true);

    // Shopify redelivers with the same webhook id.
    const again = await deliver(url);
    assert.equal(again.status, 200);
    assert.deepEqual(await again.json(), {ok: true});
    assert.deepEqual(jobs, [{name: 'shop/redact', jobId: 'wh-1'}]);

    // Queued once, a third delivery is the duplicate it really is.
    const third = await deliver(url);
    assert.deepEqual(await third.json(), {ok: true, duplicate: true});
    assert.equal(jobs.length, 1);
  } finally {
    await close();
  }
});

test('the take-back failing too: still 500, and the error line says the redelivery will not be accepted', async () => {
  const repo = fakeJournal();
  repo.forgetWebhook = async () => { throw new Error('the database went away'); };
  const queue = {async add() { throw new Error('Redis went away'); }};
  const log = silentLog();
  const {url, close} = await serve(webhookRouter({config, log, repo, queue}));
  try {
    const answer = await deliver(url, {webhookId: 'wh-2'});
    assert.equal(answer.status, 500);
    const line = log.entries.find((entry) => entry.level === 'error');
    assert.equal(line.d.redeliveryAccepted, false);
    assert.equal(line.d.webhookId, 'wh-2');
  } finally {
    await close();
  }
});

// R-252: with Redis gone, ioredis gives up only after 10-74 s - past Shopify's
// five seconds. The route stops waiting at its limit and takes the record back.
// Its own timeout: without the route's limit the request would hang for good.
test('an add that does not answer: 500 within the limit, the record taken back; the redelivery is queued', {timeout: 10_000}, async () => {
  const repo = fakeJournal();
  const jobs = [];
  let hang = true;
  const queue = {add(name, data, options) {
    if (hang) { hang = false; return new Promise(() => {}); }
    jobs.push(options.jobId);
    return Promise.resolve();
  }};
  const {url, close} = await serve(webhookRouter({config, log: silentLog(), repo, queue, queueTimeoutMs: 100}));
  try {
    const started = Date.now();
    const first = await Promise.race([deliver(url, {webhookId: 'wh-3'}), new Promise((resolve) => setTimeout(() => resolve({status: 'no answer in 5 s'}), 5_000).unref())]);
    assert.equal(first.status, 500);
    assert.ok(Date.now() - started < 2_000, 'answered at the limit, not when Redis gives up');
    assert.equal(repo.rows.size, 0);
    const again = await deliver(url, {webhookId: 'wh-3'});
    assert.equal(again.status, 200);
    assert.deepEqual(jobs, ['wh-3']);
  } finally {
    await close();
  }
});

// R-253 a: once the job is queued, a failure after it - here the log line -
// must not take the record back: the redelivery is then the duplicate it is.
test('a failure after the job is queued keeps the record: the redelivery is a duplicate, the job queued once', async () => {
  const repo = fakeJournal();
  const jobs = [];
  const queue = {async add(name, data, options) { jobs.push(options.jobId); }};
  const log = silentLog();
  const info = log.info;
  log.info = (m, d) => { if (m === 'Webhook queued') throw new Error('the log went away'); return info(m, d); };
  const {url, close} = await serve(webhookRouter({config, log, repo, queue}));
  try {
    assert.equal((await deliver(url, {webhookId: 'wh-4'})).status, 500);
    assert.equal(repo.rows.size, 1, 'the record stays');
    assert.deepEqual(await (await deliver(url, {webhookId: 'wh-4'})).json(), {ok: true, duplicate: true});
    assert.deepEqual(jobs, ['wh-4']);
  } finally {
    await close();
  }
});

// R-261: the client secret signs more than webhooks. An ID token's signature
// is HMAC-SHA256 over "<header>.<payload>", the launch URL's hmac over its
// query - replayed as a webhook with a topic and a shop of the sender's choice.
function post(url, {body, hmac, topic, shop, webhookId}) {
  return fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [HEADER.hmac]: hmac,
      [HEADER.topic]: topic,
      [HEADER.domain]: shop,
      [HEADER.webhookId]: webhookId,
      [HEADER.triggeredAt]: '2026-10-28T11:00:00.000000Z',
    },
    body,
  });
}
const b64url = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

test('a body signed by the client secret but not a webhook of the shop is refused: an ID token, a launch URL, another shop in the body (R-261)', async () => {
  const repo = fakeJournal();
  const jobs = [];
  const queue = {async add(name, data, options) { jobs.push([name, options.jobId]); }};
  const {url, close} = await serve(webhookRouter({config, log: silentLog(), repo, queue}));
  const sign = (bytes) => createHmac('sha256', SECRET).update(bytes).digest();
  try {
    // An ID token of the attacker's own shop: its signing input and signature,
    // as App Bridge hands them out - the signature as is, base64url.
    const signingInput = `${b64url({alg: 'HS256', typ: 'JWT'})}.${b64url({iss: 'https://attacker.myshopify.com/admin', dest: 'https://attacker.myshopify.com', aud: 'key', sub: '1', exp: 2_000_000_000})}`;
    const tokenSignature = sign(signingInput).toString('base64url');
    // The same pair is a valid webhook signature by the bytes alone.
    const asToken = await post(url, {body: signingInput, hmac: tokenSignature, topic: 'shop/redact', shop: 'victim.myshopify.com', webhookId: 'forged-1'});
    assert.equal(asToken.status, 400);
    assert.deepEqual(await asToken.json(), {error: 'invalid_body'});

    // The launch URL: hmac in hex over the sorted query.
    const query = 'embedded=1&host=YWRtaW4&shop=attacker.myshopify.com&timestamp=1793180000';
    const asLaunch = await post(url, {body: query, hmac: sign(query).toString('base64'), topic: 'app/uninstalled', shop: 'victim.myshopify.com', webhookId: 'forged-2'});
    assert.equal(asLaunch.status, 400);

    // JSON that names another shop, or none where the topic must name one.
    const json = (value) => JSON.stringify(value);
    const another = json({shop_id: 1, shop_domain: 'attacker.myshopify.com'});
    assert.equal((await post(url, {body: another, hmac: sign(another).toString('base64'), topic: 'shop/redact', shop: 'victim.myshopify.com', webhookId: 'forged-3'})).status, 400);
    const none = json({shop_id: 1});
    assert.equal((await post(url, {body: none, hmac: sign(none).toString('base64'), topic: 'customers/redact', shop: 'victim.myshopify.com', webhookId: 'forged-4'})).status, 400);
    const array = json([{shop_domain: 'victim.myshopify.com'}]);
    assert.equal((await post(url, {body: array, hmac: sign(array).toString('base64'), topic: 'products/update', shop: 'victim.myshopify.com', webhookId: 'forged-5'})).status, 400);
    const uninstalledOther = json({id: 1, myshopify_domain: 'attacker.myshopify.com'});
    assert.equal((await post(url, {body: uninstalledOther, hmac: sign(uninstalledOther).toString('base64'), topic: 'app/uninstalled', shop: 'victim.myshopify.com', webhookId: 'forged-6'})).status, 400);
    assert.equal(repo.rows.size, 0, 'nothing recorded');
    assert.deepEqual(jobs, [], 'nothing queued');

    // The real shapes pass: the shop named is the header's (case aside).
    const redact = json({shop_id: 1, shop_domain: 'Victim.myshopify.com'});
    assert.equal((await post(url, {body: redact, hmac: sign(redact).toString('base64'), topic: 'shop/redact', shop: 'victim.myshopify.com', webhookId: 'real-1'})).status, 200);
    const uninstalled = json({id: 1, myshopify_domain: 'victim.myshopify.com'});
    assert.equal((await post(url, {body: uninstalled, hmac: sign(uninstalled).toString('base64'), topic: 'app/uninstalled', shop: 'victim.myshopify.com', webhookId: 'real-2'})).status, 200);
    const product = json({id: 5, title: 'Hat'});
    assert.equal((await post(url, {body: product, hmac: sign(product).toString('base64'), topic: 'products/update', shop: 'victim.myshopify.com', webhookId: 'real-3'})).status, 200);
    assert.deepEqual(jobs.map(([, id]) => id), ['real-1', 'real-2', 'real-3']);
  } finally {
    await close();
  }
});

test('a bad signature: 401, nothing recorded, nothing queued', async () => {
  const repo = fakeJournal();
  const jobs = [];
  const queue = {async add(name) { jobs.push(name); }};
  const {url, close} = await serve(webhookRouter({config: {shopify: {apiSecret: 'another-secret'}}, log: silentLog(), repo, queue}));
  try {
    const answer = await deliver(url);
    assert.equal(answer.status, 401);
    assert.equal(repo.rows.size, 0);
    assert.deepEqual(jobs, []);
  } finally {
    await close();
  }
});
