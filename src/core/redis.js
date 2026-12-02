// Origin: sbe-reference/botoscope-engine/classes/storage.js (REFERENCE)
//
// Only the idea is carried over - a thin wrapper over ioredis with TTLs. The
// donor's chat:* keys are Telegram-specific and are not brought across. Key
// namespaces follow DATA_MODEL, section 3, and every lock carries a TTL: there
// are no keys here that can outlive the process that made them.
//
// Two clients, not one. BullMQ requires maxRetriesPerRequest: null on the
// connection a Worker uses, and throws if it is not set. The producer side is
// the opposite case: it enqueues from inside an HTTP request, and a caller
// cannot wait forever for a Redis that is down, so it keeps the default retry
// behaviour and fails fast (DECISIONS S-13).

import Redis from 'ioredis';
import {randomUUID} from 'node:crypto';

// Compare-and-delete. Releasing by key alone would let a process whose lock had
// already expired delete a lock that now belongs to someone else.
const RELEASE_SCRIPT = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
else
  return 0
end
`;

// Extends a lock only while we still hold it, for work that outruns the TTL.
const EXTEND_SCRIPT = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("PEXPIRE", KEYS[1], ARGV[2])
else
  return 0
end
`;

export function buildKey(config, ...parts) {
  return config.redis.keyPrefix + parts.join(':');
}

export const keys = {
  lockInstall: (config, shopDomain) => buildKey(config, 'lock', 'install', shopDomain),
  lockToken: (config, shopId) => buildKey(config, 'lock', 'token', shopId),
  lockWrite: (config, shopId) => buildKey(config, 'lock', 'write', shopId),
  lockSync: (config, shopId) => buildKey(config, 'lock', 'sync', shopId),
  // Set by the webhook worker when Shopify reports a bulk operation finished,
  // read by the sync job that is waiting for it (ARCHITECTURE, section 7).
  syncSignal: (config, shopId) => buildKey(config, 'sync', 'finished', shopId),
  cache: (config, shopId, name) => buildKey(config, 'cache', shopId, name),
  // The shop's request budget as Shopify last reported it, written by the
  // worker's GraphQL client, read by the preview's estimate (operations/budget.js).
  budget: (config, shopId) => buildKey(config, 'budget', shopId),
  // A person whose online exchange is less than an hour old (stage 6, D-115
  // item 3; core/access/people.js), and the lock that keeps one exchange of a
  // person at a time.
  personSeen: (config, shopId, userId) => buildKey(config, 'person', 'seen', shopId, userId),
  lockPerson: (config, shopId, userId) => buildKey(config, 'lock', 'person', shopId, userId),
  // A person whose exchange failed less than a minute ago - Shopify did not
  // answer: the next waits for it, not every request of theirs (stage 6,
  // step 3). And one Shopify refused less than a minute ago: refused till then
  // (D-117 item 1).
  personFailed: (config, shopId, userId) => buildKey(config, 'person', 'failed', shopId, userId),
  personRefused: (config, shopId, userId) => buildKey(config, 'person', 'refused', shopId, userId),
  // The Partner API's requests of the current second, for every process at
  // once (stage 7, step 4b; connectors/shopify/partner-limit.js).
  partnerSlots: (config) => buildKey(config, 'partner', 'slots'),
  // A shop's last attempt to ask its plan by one way (core/points/plan-check.js;
  // R-129): one attempt a shop in the gap of that way, whatever came of it.
  partnerAsked: (config, shopId, via) => buildKey(config, 'partner', 'asked', shopId, via),
  // The app's own id, gid://shopify/App/N, once read (step 4c): no expiry.
  partnerAppId: (config) => buildKey(config, 'partner', 'app-id'),
  // The app's handle, for the address of the page of plans (step 5): a day.
  appHandle: (config) => buildKey(config, 'app', 'handle'),
  // A plan handle config/business.json does not name, once the owner has been
  // signalled about it (C-11; plan-check.js): no expiry - one signal a handle.
  unknownPlanHandle: (config, handle) => buildKey(config, 'partner', 'unknown-handle', handle),
};

function connectionOptions(config, {forWorker}) {
  return {
    host: config.redis.host,
    port: config.redis.port,
    password: config.redis.password || undefined,
    // BullMQ Workers block on Redis for long stretches; a retry limit here makes
    // BullMQ refuse the connection outright.
    maxRetriesPerRequest: forWorker ? null : 20,
    enableReadyCheck: true,
    lazyConnect: false,
  };
}

export function createRedisClient(config, {forWorker = false} = {}) {
  return new Redis(connectionOptions(config, {forWorker}));
}

// Process-wide clients, created on first use and closed by shutdown().
let producer = null;
let consumer = null;

export function getProducerClient(config) {
  if (producer === null) producer = createRedisClient(config, {forWorker: false});
  return producer;
}

export function getConsumerClient(config) {
  if (consumer === null) consumer = createRedisClient(config, {forWorker: true});
  return consumer;
}

export async function closeRedis() {
  const clients = [producer, consumer].filter(Boolean);
  producer = null;
  consumer = null;
  await Promise.all(clients.map((c) => c.quit().catch(() => c.disconnect())));
}

// ─── Locks ────────────────────────────────────────────────────────────────────

// Returns an opaque token on success, null when someone else holds the lock.
// The token is what release() checks, so a lock can only be released by its
// owner.
export async function acquireLock(redis, key, ttlMs) {
  const token = randomUUID();
  const result = await redis.set(key, token, 'PX', ttlMs, 'NX');
  return result === 'OK' ? token : null;
}

export async function releaseLock(redis, key, token) {
  const released = await redis.eval(RELEASE_SCRIPT, 1, key, token);
  return released === 1;
}

export async function extendLock(redis, key, token, ttlMs) {
  const extended = await redis.eval(EXTEND_SCRIPT, 1, key, token, String(ttlMs));
  return extended === 1;
}

export class LockLostError extends Error {
  constructor(key) {
    super(`Lock "${key}" was lost while the work was still running`);
    this.name = 'LockLostError';
    this.key = key;
  }
}

// Keeps a held lock alive for as long as the work takes.
//
// A full sync of a large catalogue runs for minutes, and a lock TTL long enough
// to cover the worst case would also be the time a CRASHED worker keeps the
// shop blocked. So the TTL stays short and is renewed from here while the
// process is alive: a healthy run holds the lock indefinitely, a dead one lets
// go within one TTL.
//
// Losing the lock is not survivable and must not be ignored. If a renewal finds
// the key owned by somebody else, `lost` goes true and assertHeld() throws;
// the sync worker checks it before every write and before deleting anything,
// because two runs deleting each other's products is precisely the outcome the
// lock exists to prevent.
export function startLockHeartbeat(redis, key, token, {ttlMs, everyMs = null, log = null} = {}) {
  const interval = everyMs ?? Math.max(1000, Math.floor(ttlMs / 3));
  let lost = false;

  const timer = setInterval(() => {
    extendLock(redis, key, token, ttlMs)
      .then((extended) => {
        if (!extended) {
          lost = true;
          log?.error('Lock heartbeat failed: the lock is held by somebody else now', {key});
        }
      })
      .catch((error) => {
        // A transient Redis error is not proof that the lock is gone. The next
        // tick tries again; if Redis stays down the TTL expires on its own and
        // the next renewal will find the key missing.
        log?.warn('Lock heartbeat could not reach Redis', {key, error});
      });
  }, interval);

  // Never keep the process alive on account of a heartbeat.
  timer.unref?.();

  return {
    get lost() {
      return lost;
    },
    assertHeld() {
      if (lost) throw new LockLostError(key);
    },
    stop() {
      clearInterval(timer);
    },
  };
}

// Waits until nobody holds `key`, or until timeoutMs runs out.
//
// Polling rather than keyspace notifications: notifications have to be enabled
// on the server, are fire-and-forget, and would need a third connection in
// subscriber mode. The waits here are short and rare - a token refresh, an
// install - so a 50 ms poll costs nothing and has no setup.
//
// Returns true if the lock is free, false on timeout.
export async function waitForRelease(redis, key, {timeoutMs = 10_000, pollMs = 50} = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const exists = await redis.exists(key);
    if (exists === 0) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

// Runs `fn` while holding the lock, releasing it whatever happens.
//
// When the lock is taken by someone else the behaviour depends on `onBusy`:
//   'throw' (default)  - raise LockBusyError
//   'waitForRelease'   - wait for the holder to let go, then run `fn` WITHOUT
//                        taking the lock
//
// The second mode is named for what it does rather than for how it feels,
// because the difference matters. Waiting for release is not a critical
// section: the waiters are serialised against the HOLDER but not against each
// other, so when the holder releases, every waiter proceeds at once. `fn`
// receives `{acquired}` to tell which side it is on, and at most one caller
// ever sees acquired: true.
//
// That is exactly what a token refresh wants. The holder refreshes; the waiters
// only re-read the row the holder wrote, which is a read and is safe to do
// concurrently. The point is not to do the work twice
// (DECISIONS D-033, requirement 2).
//
// It is NOT what a critical section wants. Anything where the waiters must also
// run one at a time - the per-shop write lock, for instance - uses 'throw' and
// re-queues, the way ARCHITECTURE section 8 describes.
export class LockBusyError extends Error {
  constructor(key) {
    super(`Lock "${key}" is held by another process`);
    this.name = 'LockBusyError';
    this.key = key;
  }
}

export async function withLock(redis, key, ttlMs, fn, {onBusy = 'throw', waitMs = 10_000} = {}) {
  if (onBusy !== 'throw' && onBusy !== 'waitForRelease') {
    throw new TypeError(
      `Unknown onBusy mode "${onBusy}". Use 'throw' or 'waitForRelease'.`
    );
  }

  const token = await acquireLock(redis, key, ttlMs);

  if (token === null) {
    if (onBusy === 'waitForRelease') {
      await waitForRelease(redis, key, {timeoutMs: waitMs});
      return {acquired: false, result: await fn({acquired: false})};
    }
    throw new LockBusyError(key);
  }

  try {
    return {acquired: true, result: await fn({acquired: true, token})};
  } finally {
    await releaseLock(redis, key, token).catch(() => {});
  }
}
