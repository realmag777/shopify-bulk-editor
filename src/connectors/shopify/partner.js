// The Partner API (stage 7, step 4b; S-90, I-139): the plan a shop is on -
// activeSubscription - and the feed of the app's events. Only its answer is
// the copy of a subscription (D-125); the plan_handle of a return URL never is.
//
// What it never does: log, throw or keep anything of the token, a header or a
// body - a failure is a code (PLAN_FAILURES), which is what the copy notes
// (noteShopPlanFailure). Every request takes a slot of the one limiter shared
// by every process (partner-limit.js, R-110, R-117); no slot in time - the
// last copy holds, as for any failure.
//
// Not configured - no PARTNER_API_TOKEN or PARTNER_ORG_ID in .env: every
// request fails with `not_configured`, nothing goes out (R-7: paid points wait).

export const PARTNER_API_VERSION = '2026-07';

// How long one request may take before the last copy is used instead (R-110).
export const PARTNER_TIMEOUT_MS = 5_000;
// The feed's window from a moment (R-244; EventFilterInput 2026-07): with
// occurredAtMin alone Shopify ends the window at "the earlier of this date +
// 30 days or now", so after 30 days without an event the feed would never see
// the next one. The upper bound is given: the widest window allowed - "Maximum
// range between occurred_at_min and occurred_at_max is 365 days" - all on
// Shopify's clock, from the cursor; our clock is not compared with it (D-050).
export const FEED_WINDOW_MS = 365 * 24 * 60 * 60_000;

export const PARTNER_FAILURES = Object.freeze([
  'not_configured', // no token or organisation in .env
  'no_shop_id', // the shop's number in Shopify not known yet (shops.shopify_shop_id)
  'no_app_id', // the app's id could not be read from the Admin API
  'rate_limited', // our limiter, an HTTP 429, or "Too many requests" in errors
  'timeout',
  'network',
  'bad_answer', // not JSON, or not the shape the docs give
  'graphql', // errors in the answer other than the limit
]);

// `requestedAt` - the moment the request went out, when it did (R-130): a
// failure is noted in the order of the requests, as an answer is.
export class PartnerError extends Error {
  constructor(code, message = code, {status = null, requestedAt = null} = {}) {
    super(message);
    this.name = 'PartnerError';
    this.code = code;
    this.status = status;
    this.requestedAt = requestedAt;
  }
}

export const partnerEndpoint = (orgId) => `https://partners.shopify.com/${orgId}/api/${PARTNER_API_VERSION}/graphql.json`;

export const ACTIVE_SUBSCRIPTION = `query ActiveSubscription($appId: ID!, $shopId: ID!) {
  activeSubscription(appId: $appId, shopId: $shopId) {
    billingPeriod
    cancelAtEndOfCycle
    trialEndsAt
    currentBillingCycle { startTime endTime }
    items { handle }
    pendingUpdate { items { handle } }
  }
}`;

// The feed of the app's events (step 4c; S-90 and its addition of 17.10):
// PartnerEventConnection - edges {cursor, node: PartnerEvent {id, eventType,
// occurredAt, shop: ShopReference}} and pageInfo. Filtered by the app
// (subjectId - gid://shopify/App/N, subjectType APP), from a moment of
// Shopify's clock, oldest first.
export const EVENTS = `query Events($first: Int!, $after: String, $filter: EventFilterInput, $orderBy: EventOrder) {
  events(first: $first, after: $after, filter: $filter, orderBy: $orderBy) {
    edges { cursor node { id eventType occurredAt shop { id myshopifyDomain } } }
    pageInfo { hasNextPage endCursor }
  }
}`;

// "Too many requests" may come as a 429 or as a 200 with errors (R-110;
// https://shopify.dev/docs/api/partner).
const TOO_MANY = /too many requests/i;

// The answer of activeSubscription as the copy keeps it (points.js,
// saveShopPlan): {status, handle, billingPeriod, trialEndsAt, cycleStartAt,
// cycleEndAt, pendingHandle, cancelAtEndOfCycle}. No subscription (null) - the
// status `none`. In a trial currentBillingCycle is null (the docs:
// "Returns null if the subscription is still in trial"). The plan is the first
// item with a handle: SubscriptionItem.handle is "the plan or event handle",
// and while there is no usage pricing every item is the plan. When the
// overdraft comes by usage (D-124 item 7), the plan is the item without `usage`
// (R-131 a, I-157).
export function copyOfAnswer(subscription) {
  if (subscription === null) {
    return {status: 'none', handle: null, billingPeriod: null, trialEndsAt: null, cycleStartAt: null, cycleEndAt: null, pendingHandle: null, cancelAtEndOfCycle: false};
  }
  if (typeof subscription !== 'object' || !Array.isArray(subscription.items)) throw new PartnerError('bad_answer', 'activeSubscription is not an object with items');
  const handle = subscription.items.map((item) => item?.handle).find((value) => typeof value === 'string' && value !== '') ?? null;
  const pending = subscription.pendingUpdate?.items?.map((item) => item?.handle).find((value) => typeof value === 'string' && value !== '') ?? null;
  const cycle = subscription.currentBillingCycle ?? null;
  const date = (value, name) => {
    if (value === null || value === undefined) return null;
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) throw new PartnerError('bad_answer', `${name} is not a date`);
    return parsed;
  };
  return {
    status: cycle === null && subscription.trialEndsAt ? 'trial' : 'active',
    handle,
    billingPeriod: subscription.billingPeriod ?? null,
    trialEndsAt: date(subscription.trialEndsAt, 'trialEndsAt'),
    cycleStartAt: date(cycle?.startTime, 'currentBillingCycle.startTime'),
    cycleEndAt: date(cycle?.endTime, 'currentBillingCycle.endTime'),
    pendingHandle: pending,
    cancelAtEndOfCycle: subscription.cancelAtEndOfCycle === true,
  };
}

// `limiter` - take(priority) → true when a slot was had in time
// (partner-limit.js). `moment` - the database's NOW(3) (points.js,
// requestMoment): taken once the slot is had, just before the request goes out
// (R-130) - the order of the answers is the order the requests left in, not
// the order they asked for a slot.
export function createPartnerClient({config, limiter = null, moment = null, fetchImpl = globalThis.fetch, timeoutMs = PARTNER_TIMEOUT_MS}) {
  const token = config.partner?.token ?? '';
  const orgId = config.partner?.orgId ?? '';
  const configured = token !== '' && orgId !== '';

  // {data, requestedAt}
  async function request(query, variables, {priority}) {
    if (!configured) throw new PartnerError('not_configured');
    if (!moment) throw new TypeError('createPartnerClient: a request needs `moment`, the database\'s clock');
    if (limiter && !(await limiter.take(priority))) throw new PartnerError('rate_limited', 'No slot of the limiter in time');
    const requestedAt = await moment();
    const failed = (code, message = code, options = {}) => new PartnerError(code, message, {...options, requestedAt});
    let response;
    try {
      response = await fetchImpl(partnerEndpoint(orgId), {
        method: 'POST',
        headers: {'Content-Type': 'application/json', 'X-Shopify-Access-Token': token},
        body: JSON.stringify({query, variables}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      // Never the error itself: undici puts the request in its cause.
      throw failed(error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'timeout' : 'network');
    }
    if (response.status === 429) throw failed('rate_limited', 'HTTP 429', {status: 429});
    if (!response.ok) throw failed('graphql', `HTTP ${response.status}`, {status: response.status});
    let body;
    try {
      body = await response.json();
    } catch {
      throw failed('bad_answer', 'Not JSON');
    }
    const errors = Array.isArray(body?.errors) ? body.errors : [];
    if (errors.some((error) => TOO_MANY.test(String(error?.message ?? '')))) throw failed('rate_limited', 'Too many requests');
    if (errors.length > 0) throw failed('graphql', `${errors.length} error(s) in the answer`);
    if (!body || typeof body.data !== 'object' || body.data === null) throw failed('bad_answer', 'No data');
    return {data: body.data, requestedAt};
  }

  return Object.freeze({
    configured,
    // The copy of a shop's subscription and the moment its request went out:
    // {copy, requestedAt}. `appId` - gid://shopify/App/N of the Admin API
    // (S-90, R-10); `shopifyShopId` - N of shops.shopify_shop_id.
    async activeSubscription({appId, shopifyShopId, priority}) {
      if (!configured) throw new PartnerError('not_configured');
      if (!shopifyShopId) throw new PartnerError('no_shop_id');
      if (!appId) throw new PartnerError('no_app_id');
      const {data, requestedAt} = await request(ACTIVE_SUBSCRIPTION, {appId, shopId: `gid://shopify/Shop/${shopifyShopId}`}, {priority});
      if (!('activeSubscription' in data)) throw new PartnerError('bad_answer', 'No activeSubscription', {requestedAt});
      try {
        return {copy: copyOfAnswer(data.activeSubscription), requestedAt};
      } catch (error) {
        throw new PartnerError(error.code ?? 'bad_answer', error.message, {requestedAt});
      }
    },
    // One page of the feed: {events: [{id, eventType, occurredAt (Date),
    // shopGid, shopDomain}], next: cursor | null}.
    async events({appId, since = null, after = null, first = 100, orderBy = 'OCCURRED_AT_ASC', priority = 'medium'}) {
      if (!configured) throw new PartnerError('not_configured');
      if (!appId) throw new PartnerError('no_app_id');
      const filter = {subjectId: appId, subjectType: 'APP', ...(since ? {occurredAtMin: since.toISOString(), occurredAtMax: new Date(since.getTime() + FEED_WINDOW_MS).toISOString()} : {})};
      const {data, requestedAt} = await request(EVENTS, {first, after, filter, orderBy}, {priority});
      const connection = data.events;
      if (!connection || !Array.isArray(connection.edges)) throw new PartnerError('bad_answer', 'No events', {requestedAt});
      const events = connection.edges.map(({node}) => {
        const occurredAt = new Date(node?.occurredAt);
        if (typeof node?.id !== 'string' || typeof node?.eventType !== 'string' || Number.isNaN(occurredAt.getTime())) {
          throw new PartnerError('bad_answer', 'An event without its id, type or moment', {requestedAt});
        }
        return {id: node.id, eventType: node.eventType, occurredAt, shopGid: node.shop?.id ?? null, shopDomain: node.shop?.myshopifyDomain ?? null};
      });
      const page = connection.pageInfo ?? {};
      return {events, next: page.hasNextPage && page.endCursor ? page.endCursor : null};
    },
    request,
  });
}
