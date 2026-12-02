// The live check of stage 6, step 1 (D-114), without Shopify: the online
// exchange probe answers with signs only - never the address, the names, the
// id or a token, in the answer or in the log - and both probes exist in
// development only.

import test from 'node:test';
import assert from 'node:assert/strict';

import express from 'express';

import {apiSystemRouter, onlineSigns} from '../src/http/routes/api-system.js';
import {NeedsReauthError, TokenRefreshUnavailableError} from '../src/connectors/shopify/auth.js';
import {testConfig, silentLog} from './helpers/env.js';
import {asAuth} from './helpers/fakes.js';
import {ctxShop} from './helpers/shop.js';

const devConfig = testConfig({NODE_ENV: 'development'});
const ADDRESS = 'ada.lovelace@example.com';
const PERSON = {id: 73105506373, first_name: 'Ada', last_name: 'Lovelace', email: ADDRESS, email_verified: true, account_owner: true, locale: 'en-GB', collaborator: false};

test('the signs: what came and whether it holds, and nothing of the person itself', () => {
  const signs = onlineSigns({user: PERSON, scope: 'write_products, read_products', expiresIn: 86399}, '73105506373');
  assert.deepEqual(signs, {
    fields: ['account_owner', 'collaborator', 'email', 'email_verified', 'first_name', 'id', 'last_name', 'locale'],
    subMatchesId: true,
    hasEmail: true,
    emailVerified: true,
    accountOwner: true,
    collaborator: false,
    hasName: true,
    hasLocale: true,
    scope: ['read_products', 'write_products'],
    expiresIn: 86399,
  });
  const text = JSON.stringify(signs);
  for (const secret of [ADDRESS, 'Ada', 'Lovelace', '73105506373', 'en-GB']) assert.ok(!text.includes(secret), secret);
});

test('the signs say no where Shopify gave less or something else', () => {
  assert.equal(onlineSigns({user: PERSON}, '42').subMatchesId, false);
  assert.equal(onlineSigns({user: PERSON}, null).subMatchesId, false);
  const bare = onlineSigns({user: {id: 7, email: 'x@example.com', email_verified: false}, scope: null, expiresIn: undefined}, 7);
  assert.equal(bare.subMatchesId, true);
  assert.equal(bare.emailVerified, false);
  assert.equal(bare.accountOwner, false);
  assert.equal(bare.hasName, false);
  assert.equal(bare.hasLocale, false);
  assert.deepEqual(bare.scope, []);
  assert.equal(bare.expiresIn, null);
  assert.deepEqual(onlineSigns({}, '1'), {fields: [], subMatchesId: false, hasEmail: false, emailVerified: false, accountOwner: false, collaborator: false, hasName: false, hasLocale: false, scope: [], expiresIn: null});
});

async function serve(auth, {withConfig = devConfig, log = silentLog()} = {}) {
  const app = express();
  app.use(express.json());
  // Stands in for the session middleware: a verified shop and its session token.
  app.use((req, res, next) => {
    req.ctx = {shop: ctxShop(), userId: '73105506373'};
    req.session = {shopDomain: 'example.myshopify.com', token: 'the-id-token', payload: {sub: '73105506373'}};
    next();
  });
  app.use('/api/system', apiSystemRouter({config: withConfig, auth, log}));
  app.use((error, req, res, next) => res.status(500).json({error: 'internal'}));
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  return {server, base: `http://127.0.0.1:${server.address().port}/api/system`, log};
}

const post = (url) => fetch(url, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{}'});

test('the online probe exchanges the token of whoever pressed it and answers with signs only, the log too', async () => {
  const asked = [];
  const auth = asAuth({
    exchangeOnline: async (shopId, shopDomain, sessionToken) => {
      asked.push({shopId, shopDomain, sessionToken});
      return {user: PERSON, scope: 'read_products,write_products', expiresIn: 86399};
    },
  });
  const {server, base, log} = await serve(auth);
  try {
    const response = await post(`${base}/online-probe`);
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.deepEqual(asked, [{shopId: 1, shopDomain: 'example.myshopify.com', sessionToken: 'the-id-token'}]);
    assert.equal(JSON.parse(text).subMatchesId, true);
    assert.equal(JSON.parse(text).accountOwner, true);
    const logged = JSON.stringify(log.entries);
    for (const secret of [ADDRESS, 'Ada', 'Lovelace', 'the-id-token']) {
      assert.ok(!text.includes(secret), `answer: ${secret}`);
      assert.ok(!logged.includes(secret), `log: ${secret}`);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('an exchange Shopify refuses answers 502 with its status, and nothing more', async () => {
  const auth = asAuth({exchangeOnline: async () => { throw Object.assign(new Error('Bad Request: invalid_subject_token'), {name: 'HttpResponseError', response: {code: 400}}); }});
  const {server, base} = await serve(auth);
  try {
    const response = await post(`${base}/online-probe`);
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), {error: 'online_exchange_failed', status: 400});
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('the refresh probe renews by the product path and says only whether it did', async () => {
  const outcomes = [
    [async () => 'the-new-offline-token', {refreshed: true}],
    [async () => { throw new NeedsReauthError(1, 'refresh was rejected'); }, {refreshed: false, reason: 'refused'}],
    [async () => { throw new TokenRefreshUnavailableError(1, 'network'); }, {refreshed: false, reason: 'unavailable'}],
  ];
  for (const [forceRefresh, expected] of outcomes) {
    const calls = [];
    const {server, base} = await serve(asAuth({forceRefresh: async (shopId) => { calls.push(shopId); return forceRefresh(); }}));
    try {
      const response = await post(`${base}/refresh-probe`);
      assert.equal(response.status, 200);
      const text = await response.text();
      assert.deepEqual(JSON.parse(text), expected);
      assert.ok(!text.includes('the-new-offline-token'), 'the token is let go');
      assert.deepEqual(calls, [1]);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }
});

test('outside development neither probe exists', async () => {
  for (const env of ['production', 'test']) {
    const auth = asAuth({
      exchangeOnline: async () => assert.fail(`no online exchange in ${env}`),
      forceRefresh: async () => assert.fail(`no forced refresh in ${env}`),
    });
    const {server, base} = await serve(auth, {withConfig: testConfig({NODE_ENV: env})});
    try {
      for (const path of ['online-probe', 'refresh-probe']) {
        assert.equal((await post(`${base}/${path}`)).status, 404, `${env} ${path}`);
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }
});
