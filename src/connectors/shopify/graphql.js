// The Admin GraphQL client.
//
// Everything that talks to Shopify goes through here, and it does three things
// nothing else should have to think about (ARCHITECTURE, section 8):
//
//   1. The token. Taken from auth.getAccessToken(shopId) on every call and
//      never cached here - the lifecycle, the lock and the refresh are all
//      somebody else's job (D-033, requirement 1).
//   2. The budget. Every response carries the cost of the query and the state
//      of the leaky bucket, so the client knows before the NEXT request whether
//      there is room for it, and waits rather than being refused (S-24).
//   3. Renewal after a 401. One forced refresh, one retry, and a second 401
//      flags the shop needs_reauth (D-033, requirement 3).
//
// Nothing here is hardcoded per plan: limits differ between Basic and Plus by
// an order of magnitude, and the response says what they are.

import {setTimeout as delay} from 'node:timers/promises';

import {isValidShopDomain} from './webhooks.js';

// From the docs: a single query may not exceed this cost on any plan (S-24).
// Waiting cannot fix a query over the ceiling, so we do not wait for one.
export const MAX_SINGLE_QUERY_COST = 1000;

// What we assume a query costs before we have ever seen it. Only used to
// decide whether to pause first; the real figure replaces it after one call.
const DEFAULT_COST_ESTIMATE = 50;

// Retries for a throttled or briefly broken request. Past this the job's own
// retry (BullMQ, five attempts with backoff) takes over, which is the right
// place for a wait measured in minutes.
const MAX_ATTEMPTS = 5;

// Never sleep longer than this inside one request. A longer wait belongs to the
// queue, where it is visible and cancellable.
const MAX_WAIT_MS = 30_000;

export class GraphqlError extends Error {
  constructor(message, {code = null, status = null, errors = null, requestId = null} = {}) {
    super(message);
    this.name = 'GraphqlError';
    this.code = code;
    this.status = status;
    this.errors = errors;
    this.requestId = requestId;
  }
}

export class ThrottledError extends GraphqlError {
  constructor(message, options = {}) {
    super(message, {...options, code: 'THROTTLED'});
    this.name = 'ThrottledError';
  }
}

// A request that is not safe to repeat - a mutation - got no answer, or a 5xx:
// it may have run and it may not (D-048). The client does not repeat it; the
// caller finds out by reading what Shopify holds.
export class OutcomeUnknownError extends GraphqlError {
  constructor(message, options = {}) {
    super(message, options);
    this.name = 'OutcomeUnknownError';
  }
}

export function endpointFor(shopDomain, apiVersion) {
  return `https://${shopDomain}/admin/api/${apiVersion}/graphql.json`;
}

// An auth failure arrives in two shapes: a 401 with `errors` as a plain string
// ("[API] Invalid API key or access token"), or a GraphQL error with the code.
function isAuthFailure(status, body) {
  if (status === 401) return true;
  if (typeof body?.errors === 'string') return /access token|api key/i.test(body.errors);
  return false;
}

// Node's fetch reports every failure to get a response - DNS, refused
// connection, TLS, timeout - as the same TypeError("fetch failed"), with the
// actual reason one level down in `cause`. Without this the only thing a failed
// job says is "fetch failed", which is how a missing shop domain once passed for
// a network problem.
function networkReason(error) {
  const cause = error?.cause;
  const code = cause?.code ?? error?.code ?? null;
  const message = cause?.message ?? error?.message ?? 'unknown';
  return code ? `${code}: ${message}` : message;
}

function errorList(body) {
  if (Array.isArray(body?.errors)) return body.errors;
  if (typeof body?.errors === 'string') return [{message: body.errors}];
  return [];
}

function firstCode(errors) {
  for (const error of errors) {
    const code = error?.extensions?.code;
    if (code) return code;
  }
  return null;
}

// Hands one answer's cost to whoever keeps the books on a run. A throttled
// answer executed nothing, so it is reported as throttled rather than counted.
// A broken callback must not break the request it is only watching.
function reportCost(onCost, cost, {status, body, log}) {
  if (typeof onCost !== 'function' || !cost) return;

  const throttled = status === 429 || firstCode(errorList(body)) === 'THROTTLED';
  try {
    onCost({
      requested: Number(cost.requestedQueryCost) || 0,
      actual: Number(cost.actualQueryCost) || 0,
      throttled,
    });
  } catch (error) {
    log.warn('Query cost callback failed', {error});
  }
}

// Keeps the books for one run: the requested and the actual cost of every
// answer, how many requests went through, how many were throttled. The run
// wraps its client with it and reads totals() at the end - that is what lands
// in sync_state, so stage 4 works with measured figures instead of estimates.
//
// Requested and actual are both kept because they answer different questions:
// requested is what had to be free in the bucket before Shopify would run the
// query, actual is what the query really took out of it (S-37).
export function createCostMeter() {
  const totals = {requested: 0, actual: 0, requests: 0, throttled: 0};

  function record({requested, actual, throttled}) {
    if (throttled) {
      totals.throttled += 1;
      return;
    }
    totals.requests += 1;
    totals.requested += requested;
    totals.actual += actual;
  }

  return {
    totals: () => ({...totals}),
    // The same client, reporting every answer here as well as to any callback
    // the caller passed itself.
    wrap(client) {
      return {
        ...client,
        request: (shop, query, options = {}) =>
          client.request(shop, query, {
            ...options,
            onCost: (cost) => {
              record(cost);
              options.onCost?.(cost);
            },
          }),
      };
    },
  };
}

// The leaky bucket, as last reported by Shopify for one shop.
export class ThrottleState {
  constructor(now) {
    this.maximumAvailable = null;
    this.currentlyAvailable = null;
    this.restoreRate = null;
    this.at = now;
    this.lastRequestedCost = null;
  }

  update(cost, now) {
    const status = cost?.throttleStatus;
    if (!status) return;

    this.maximumAvailable = Number(status.maximumAvailable ?? this.maximumAvailable);
    this.currentlyAvailable = Number(status.currentlyAvailable ?? this.currentlyAvailable);
    this.restoreRate = Number(status.restoreRate ?? this.restoreRate);
    this.at = now;

    if (Number.isFinite(Number(cost.requestedQueryCost))) {
      this.lastRequestedCost = Number(cost.requestedQueryCost);
    }
  }

  // Points available right now, accounting for what has leaked back since the
  // last answer.
  availableAt(now) {
    if (this.currentlyAvailable === null || this.restoreRate === null) return null;
    const restored = ((now - this.at) / 1000) * this.restoreRate;
    return Math.min(this.maximumAvailable ?? Infinity, this.currentlyAvailable + restored);
  }

  // How long to wait before a query of this cost has room. Zero when there is
  // room already, null when we cannot tell or when waiting cannot help.
  waitForCost(cost, now) {
    const available = this.availableAt(now);
    if (available === null || !this.restoreRate) return null;
    if (this.maximumAvailable !== null && cost > this.maximumAvailable) return null;
    if (available >= cost) return 0;

    // A little over the exact figure: landing on the boundary and being
    // refused would cost a whole round trip to learn nothing.
    return Math.ceil(((cost - available) / this.restoreRate) * 1000) + 50;
  }
}

// `onBudget(shop, {maximumAvailable, restoreRate, currentlyAvailable})` hears
// the bucket after every answer that reports it - the worker keeps it for the
// preview's time estimate (operations/budget.js). Its failure is logged and
// never fails the request.
export function createGraphqlClient({
  config,
  log,
  auth,
  fetchImpl = globalThis.fetch,
  sleep = (ms) => delay(ms),
  now = () => Date.now(),
  onBudget = null,
}) {
  // One bucket per shop: the limit is per shop, not per process.
  const throttleByShop = new Map();

  function stateFor(shopId) {
    let state = throttleByShop.get(shopId);
    if (!state) {
      state = new ThrottleState(now());
      throttleByShop.set(shopId, state);
    }
    return state;
  }

  async function waitForBudget(shop, state, estimatedCost, requestLog) {
    const waitMs = state.waitForCost(estimatedCost, now());
    if (waitMs === null || waitMs <= 0) return;

    const capped = Math.min(waitMs, MAX_WAIT_MS);
    requestLog.debug('Waiting for API budget', {
      shopId: shop.id,
      estimatedCost,
      waitMs: capped,
      available: Math.round(state.availableAt(now())),
    });
    await sleep(capped);
  }

  // One HTTP round trip. Returns {status, body, requestId}; never throws for a
  // status code, because the decision about what a status means belongs to the
  // caller below.
  async function send(shop, token, query, variables) {
    const response = await fetchImpl(endpointFor(shop.domain, config.shopify.apiVersion), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Shopify-Access-Token': token,
        Accept: 'application/json',
      },
      body: JSON.stringify({query, variables}),
    });

    const requestId = response.headers?.get?.('x-request-id') ?? null;
    // Shopify's own account of the time it spent, when it sends one. Kept
    // short: it is a header of theirs, not ours.
    const serverTiming = response.headers?.get?.('server-timing')?.slice(0, 200) ?? null;

    let body = null;
    try {
      body = await response.json();
    } catch {
      // A non-JSON body is either an outage page or a proxy. It is not quoted
      // into the error: it is somebody else's text and could be anything.
      body = null;
    }

    return {status: response.status, body, requestId, serverTiming};
  }

  // Runs one GraphQL document and returns `data`.
  //
  // `estimatedCost` lets a caller that knows its query is expensive pause
  // before sending rather than after being refused. Without it the client uses
  // what this shop's last query actually cost.
  //
  // `onCost` receives {requested, actual, throttled} for every answer that
  // carries a cost - retries included, since each one is a real request.
  //
  // `idempotent: false` is for a request that must not run twice - a
  // mutation. What Shopify did not run is still repeated: a throttled answer,
  // a 401 before the token is renewed. What it may have run - no answer at all,
  // a 5xx - is not: OutcomeUnknownError goes to the caller at once (D-048).
  async function request(
    shop,
    query,
    {variables = {}, estimatedCost = null, label = null, onCost = null, idempotent = true} = {}
  ) {
    // A programming error, reported as one. The alternative is a request to
    // https://undefined/... and a DNS failure five attempts later.
    if (!isValidShopDomain(shop?.domain)) {
      throw new GraphqlError('No valid shop domain for the Admin API request', {
        code: 'NO_SHOP_DOMAIN',
      });
    }

    const requestLog = log.child({shopId: shop.id, query: label});
    const state = stateFor(shop.id);

    let refreshed = false;
    let lastError = null;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      const cost = estimatedCost ?? state.lastRequestedCost ?? DEFAULT_COST_ESTIMATE;
      await waitForBudget(shop, state, cost, requestLog);

      const token = await auth.getAccessToken(shop.id);

      // One DEBUG line a request, retries included (D-080): how long the round
      // trip took and what it cost. The query's label, never its variables.
      const sentAt = performance.now();
      let sent;
      try {
        sent = await send(shop, token, query, variables);
        const cost = sent.body?.extensions?.cost ?? null;
        requestLog.debug('Admin API answered', {
          attempt,
          status: sent.status,
          ms: Math.round(performance.now() - sentAt),
          requested: cost?.requestedQueryCost ?? null,
          actual: cost?.actualQueryCost ?? null,
          requestId: sent.requestId,
          ...(sent.serverTiming ? {serverTiming: sent.serverTiming} : {}),
        });
      } catch (error) {
        if (!idempotent) {
          requestLog.warn('Admin API request got no response; not repeated, it may have run', {
            attempt,
            reason: networkReason(error),
          });
          throw new OutcomeUnknownError(
            `Admin API request got no response (${networkReason(error)}); it may have run`,
            {code: 'NETWORK', status: 0}
          );
        }
        // No response at all. Treated like a 5xx - retried with backoff - but
        // with the real reason in the message, so a failed job says what failed.
        lastError = new GraphqlError(
          `Admin API request got no response (${networkReason(error)})`,
          {code: 'NETWORK', status: 0}
        );
        requestLog.warn('Admin API request got no response', {
          attempt,
          reason: networkReason(error),
        });
        if (attempt === MAX_ATTEMPTS) break;
        await sleep(Math.min(2 ** attempt * 500, MAX_WAIT_MS));
        continue;
      }

      const {status, body, requestId} = sent;

      // Cost comes back even on a throttled answer, and it is the freshest
      // picture of the bucket we will get.
      state.update(body?.extensions?.cost, now());
      reportCost(onCost, body?.extensions?.cost, {status, body, log: requestLog});
      if (onBudget && body?.extensions?.cost?.throttleStatus && state.restoreRate > 0) {
        Promise.resolve()
          .then(() => onBudget(shop, {
            maximumAvailable: state.maximumAvailable,
            restoreRate: state.restoreRate,
            currentlyAvailable: state.currentlyAvailable,
          }))
          .catch((error) => requestLog.debug('Budget not kept', {error: error?.message ?? String(error)}));
      }

      if (isAuthFailure(status, body)) {
        if (!refreshed) {
          // Shopify says the token is not good, whatever our stored expiry
          // thinks. One forced renewal, then exactly one more try.
          requestLog.warn('Admin API rejected the token, forcing a refresh', {requestId});
          refreshed = true;
          await auth.forceRefresh(shop.id);
          continue;
        }

        requestLog.error('Admin API rejected the token after a refresh', {requestId});
        throw await auth.markNeedsReauth(shop.id, 'Admin API rejected the token twice');
      }

      const errors = errorList(body);
      const code = firstCode(errors);

      if (code === 'THROTTLED' || status === 429) {
        lastError = new ThrottledError('Admin API throttled the request', {
          status,
          errors,
          requestId,
        });

        if (attempt === MAX_ATTEMPTS) break;

        // Prefer the bucket's own arithmetic over a blind backoff: it knows
        // the restore rate, and it is usually a shorter wait.
        const requested = Number(body?.extensions?.cost?.requestedQueryCost) || cost;
        const computed = state.waitForCost(requested, now());
        const waitMs = computed === null || computed === 0
          ? Math.min(2 ** attempt * 500, MAX_WAIT_MS)
          : Math.min(computed, MAX_WAIT_MS);

        requestLog.debug('Throttled, waiting before retry', {attempt, waitMs, requestId});
        await sleep(waitMs);
        continue;
      }

      if (code === 'MAX_COST_EXCEEDED') {
        // Not retryable at any speed: the query is too big for any plan, and
        // the fix is a smaller page (S-24).
        throw new GraphqlError('Query cost exceeds the per-query ceiling', {
          code,
          status,
          errors,
          requestId,
        });
      }

      if ((status >= 500 || status === 0) && !idempotent) {
        requestLog.warn('Admin API returned a server error; not repeated, the request may have run', {
          status,
          requestId,
        });
        throw new OutcomeUnknownError(`Admin API returned ${status}; the request may have run`, {
          status,
          requestId,
        });
      }

      if (status >= 500 || status === 0) {
        lastError = new GraphqlError(`Admin API returned ${status}`, {status, requestId});
        if (attempt === MAX_ATTEMPTS) break;
        await sleep(Math.min(2 ** attempt * 500, MAX_WAIT_MS));
        continue;
      }

      if (errors.length > 0) {
        // Everything else - ACCESS_DENIED, a bad document, an unknown field -
        // is a fault in what we sent. Retrying sends the same thing again.
        throw new GraphqlError(errors[0]?.message ?? 'Admin API returned errors', {
          code,
          status,
          errors,
          requestId,
        });
      }

      if (!body || body.data === undefined || body.data === null) {
        // With no data and no errors there is nothing to say whether a
        // mutation ran.
        if (!idempotent) {
          throw new OutcomeUnknownError('Admin API returned no data; the request may have run', {status, requestId});
        }
        throw new GraphqlError('Admin API returned no data', {status, requestId});
      }

      if (attempt > 1) {
        requestLog.debug('Request succeeded after a retry', {attempt});
      }

      return body.data;
    }

    throw lastError ?? new GraphqlError('Admin API request failed');
  }

  return {
    request,
    // Diagnostics and tests. Reading the bucket is not a way to bypass it.
    throttleStateFor: (shopId) => throttleByShop.get(shopId) ?? null,
    endpointFor: (shopDomain) => endpointFor(shopDomain, config.shopify.apiVersion),
  };
}
