// The people of the shop (stage 6, step 2; D-112, D-114, D-115): who opened
// the app, from the online token exchange (S-86) - the only way a Basic shop
// tells an app about its staff (S-65: staffMembers needs read_users, Plus or
// Advanced only).
//
// A person is exchanged for at least once an hour and before every start of a
// mass operation (D-115 item3): rights Shopify took away must not live on here
// for a day. The exchange runs in web, with the ID token of the person's own
// request; the online token itself is dropped by auth.exchangeOnline, and
// what stays is what Shopify said about the person:
// - the address, only when Shopify says it is verified (D-090 item7);
// - the names and the locale - not documented by Shopify, kept for show only,
//   nothing decides on them (D-115 item1);
// - owner, collaborator, and the scope the person's permissions allow;
// - what the person may change, by the probes with their own token (D-121,
//   edit-probe.js): titles, prices. The scope cannot tell (S-87).
//
// An exchange that does not give a token is one of two things (D-117 item1):
// - Shopify is not available - no connection, a timeout, 5xx, 429. The
//   person stays as the last exchange that worked saved them, and the rights
//   are those (D-115 item3);
// - Shopify refused - any other answer, 400, 401, 403 and the rest of 4xx, or
//   an answer about another person. That is a refusal, not a failure: the
//   request is refused, and so is the confirmation of an operation
//   (core/access/rights.js, `shopify_refused`).
// Either way the next exchange of that person, unless forced, waits a minute:
// a Shopify that does not answer is not asked by every request, nor one that
// refuses. The test subject of development (perf-script, D-117 item2) is not a
// person and is never exchanged for.

import {keys, withLock} from '../redis.js';
import {probeEditRights} from './edit-probe.js';

// An exchange is good for an hour (D-115 item3).
export const SEEN_TTL_MS = 60 * 60 * 1000;
// After a failed or refused one, the next waits this long unless forced.
export const FAILED_TTL_MS = 60 * 1000;
// Longer than this, Shopify is taken as not available.
export const EXCHANGE_TIMEOUT_MS = 10_000;
const LOCK_TTL_MS = 15_000;
const LOCK_WAIT_MS = 15_000;

// What registerPerson answers when Shopify refused the person, now or within
// the minute: the request is refused (session.js, api-operations.js).
export const REFUSED = Object.freeze(['exchange_refused', 'not_this_person', 'recent_refusal']);
export const isRefused = (result) => REFUSED.includes(result?.reason);

// Why an exchange gave no token: 'unavailable' or 'refused' (D-117 item1). No
// answer at all - a network error, the timeout - is Shopify not available.
export function exchangeTrouble(error) {
  const status = Number(error?.response?.code ?? NaN);
  if (!Number.isInteger(status)) return 'unavailable';
  return status === 429 || status >= 500 ? 'unavailable' : 'refused';
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('The online exchange did not answer in time'), {name: 'ExchangeTimeoutError'})), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// The levels Shopify's scope allows, by resource: "write_products" ->
// {products: 'read+write'}, "read_products" -> {products: 'read'}. write_X
// includes read_X, and Shopify sends write_products alone (S-86); a scope that
// names both means the same (D-115 item2).
export function shopifyLevels(scope) {
  const levels = {};
  for (const part of String(scope ?? '').split(',')) {
    const match = /^(read|write)_([a-z0-9_]+)$/.exec(part.trim());
    if (!match) continue;
    const [, access, resource] = match;
    if (access === 'write') levels[resource] = 'read+write';
    else if (levels[resource] !== 'read+write') levels[resource] = 'read';
  }
  return levels;
}

// How a person is shown (D-115 item1): the name, if Shopify gave one; else the
// address, which is kept only when verified; else the id - the page writes it
// "User #id". {kind: 'name' | 'email' | 'id', text, also?} - `also`, the
// address or the id, when two people go by one name.
export function personLabel(person) {
  const name = [person?.first_name, person?.last_name].map((part) => String(part ?? '').trim()).filter(Boolean).join(' ');
  // Another person of the shop goes by the same name (people.byIds and
  // people.all say so, `name_shared`): the address beside it, kept only when
  // verified, else the id (the message of 07.10, 11:35).
  if (name && person?.name_shared) {
    const also = person.email ? {kind: 'email', text: String(person.email)} : {kind: 'id', text: String(person.user_id ?? '')};
    return {kind: 'name', text: name, also};
  }
  if (name) return {kind: 'name', text: name};
  if (person?.email) return {kind: 'email', text: String(person.email)};
  return {kind: 'id', text: String(person?.user_id ?? '')};
}

// The test subject (D-117 item2): the `sub` the measuring and checking scripts
// mint their session tokens with (D-078). Not a person: it exists only in
// development, is never exchanged for with Shopify and has its own rows of
// rights (subject_kind 'test'). core/access/check.js decides who is it.
export const TEST_SUBJECT_ID = 'perf-script';

// How whoever an id names is shown - the author of an operation, the one who
// changed rights and the one whose rights changed: the test subject as such,
// a person by personLabel. `people` - people.byIds's Map; null for no id.
export function subjectLabel(id, people = null) {
  if (id === null || id === undefined || id === '') return null;
  if (String(id) === TEST_SUBJECT_ID) return {kind: 'test', text: TEST_SUBJECT_ID};
  return personLabel(people?.get(String(id)) ?? {user_id: String(id)});
}

// The probe of each exchange (D-121; edit-probe.js): what Shopify lets the
// person change, asked with their own token, and what it answered - the
// signs - in the log at debug. Nothing is written; the token is not logged.
export function editProbe(config, log, shopId, userId) {
  return async ({shopDomain, accessToken}) => {
    const probes = await probeEditRights({shopDomain, accessToken, apiVersion: config?.shopify?.apiVersion});
    log?.debug('Edit probe', {shopId, userId, ...Object.fromEntries(Object.entries(probes).map(([name, probe]) => [name, {verdict: probe.verdict, ...probe.sign}]))});
    return probes;
  };
}

// The verdicts of a probe as people keeps them: true, false, or undefined -
// not answered, the last one stays (D-121).
export function probeVerdicts(probed) {
  const verdict = (name) => {
    const value = probed?.[name]?.verdict;
    return value === 'yes' ? true : (value === 'no' ? false : undefined);
  };
  return {products: verdict('products'), prices: verdict('prices'), inventory: verdict('inventory')};
}

// Exchanges for the person of `ctx` and saves what Shopify said. Without
// `force`, only if the last exchange is an hour old or more; with it, always -
// the confirmation of a mass operation. One exchange of a person at a time: a
// request that waited for another one's exchange takes it as its own.
// {exchanged: true} or {exchanged: false, reason}; a refusal - isRefused.
export async function registerPerson({config, ctx, auth, redis, sessionToken, shopDomain, log = null, force = false, timeoutMs = EXCHANGE_TIMEOUT_MS}) {
  const userId = ctx?.userId ?? null;
  if (ctx?.testSubject) return {exchanged: false, reason: 'test_subject'};
  if (!ctx?.shop || !userId || !sessionToken) return {exchanged: false, reason: 'no_person'};
  const shopId = ctx.shop.id;
  const seenKey = keys.personSeen(config, shopId, userId);
  const failedKey = keys.personFailed(config, shopId, userId);
  const refusedKey = keys.personRefused(config, shopId, userId);
  if (!force && (await redis.exists(seenKey))) return {exchanged: false, reason: 'recent'};
  if (!force && (await redis.exists(refusedKey))) return {exchanged: false, reason: 'recent_refusal'};
  if (!force && (await redis.exists(failedKey))) return {exchanged: false, reason: 'recent_failure'};

  const {result} = await withLock(
    redis,
    keys.lockPerson(config, shopId, userId),
    LOCK_TTL_MS,
    async ({acquired}) => {
      // Another request of this person was exchanging: its answer is ours. A
      // failure of it is not retried by every request that waited; a refusal
      // of it is this request's too.
      if (!acquired && !force) {
        return (await redis.exists(refusedKey)) ? {exchanged: false, reason: 'recent_refusal'} : {exchanged: false, reason: 'concurrent'};
      }

      let answer;
      try {
        answer = await withTimeout(auth.exchangeOnline(shopId, shopDomain, sessionToken, {probe: editProbe(config, log, shopId, userId)}), timeoutMs);
      } catch (error) {
        const status = error?.response?.code ?? null;
        if (exchangeTrouble(error) === 'refused') {
          log?.warn('Online exchange refused by Shopify; the person is refused', {shopId, userId, status, kind: error?.name ?? null});
          await redis.set(refusedKey, String(status), 'PX', FAILED_TTL_MS);
          return {exchanged: false, reason: 'exchange_refused', status};
        }
        log?.warn('Shopify did not answer the online exchange; the person stays as last saved', {shopId, userId, status, kind: error?.name ?? null});
        await redis.set(failedKey, '1', 'PX', FAILED_TTL_MS);
        return {exchanged: false, reason: 'exchange_failed', status};
      }

      const user = answer?.user ?? null;
      if (!user || String(user.id) !== String(userId)) {
        log?.warn('Online exchange answered for another person; nothing saved, the person is refused', {shopId, userId});
        await redis.set(refusedKey, 'other', 'PX', FAILED_TTL_MS);
        return {exchanged: false, reason: 'not_this_person'};
      }

      await ctx.repo.people.saveExchange(userId, {
        email: user.email_verified === true && user.email ? String(user.email) : null,
        firstName: user.first_name ?? null,
        lastName: user.last_name ?? null,
        locale: user.locale ?? null,
        accountOwner: user.account_owner === true,
        collaborator: user.collaborator === true,
        scope: String(answer.scope ?? ''),
        probes: probeVerdicts(answer.probed),
      });
      await redis.set(seenKey, '1', 'PX', SEEN_TTL_MS);
      // Shopify took the person: a refusal or a failure of a minute ago is over.
      await redis.del(refusedKey, failedKey);
      log?.debug('Person registered by an online exchange', {shopId, userId, forced: force});
      return {exchanged: true};
    },
    {onBusy: 'waitForRelease', waitMs: LOCK_WAIT_MS}
  );

  return result;
}

// registerPerson for a request that passed the session middleware: its shop
// context, its own ID token. What server.js hands the middleware and the
// routes of the mass operations.
export function personRegistrar({config, auth, redis, log}) {
  return (req, {force = false} = {}) =>
    registerPerson({
      config,
      ctx: req.ctx,
      auth,
      redis,
      sessionToken: req.session?.token ?? null,
      shopDomain: req.session?.shopDomain ?? null,
      log,
      force,
    });
}
