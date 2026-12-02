// The one limiter of the Partner API's requests, shared by every process -
// web and worker (stage 7, step 4b; S-90: 4 requests a second per client, for
// all shops at once; R-110, R-117).
//
// A window of one second by the clock of Redis itself (TIME), never by the
// processes' clocks: windows of processes on different machines would drift
// apart. One Lua call takes a slot - the window, its count and its expiry
// together - so a process that dies between two commands leaves no key without
// an expiry behind ("taken" for ever).
//
// SLOTS_PER_WINDOW is 3, not Shopify's 4: two fixed windows back to back may
// let a whole window through at the end of one second and another at the start
// of the next - 3 + 3 = 6 in one second rather than 4 + 4 = 8. "Too many
// requests" from Shopify is an ordinary outcome all the same (partner.js): the
// last copy holds.
//
// Priorities (the plan of step 4, 4b item1): a request takes a slot only while
// fewer than its ceiling are taken in the window, and waits for the next
// window at most so long:
//   high   - the confirmation of a mass operation, the return from the page of
//            plans: any of the 3, up to 1 s;
//   medium - opening the app, an event of the feed: while fewer than 2 are
//            taken, up to 2 s;
//   low    - the daily round, an edit of a cell (direct_on_cell_edit): while
//            none is taken, no wait - it is put off.
// No slot in time - false: the caller keeps the last copy (D-090 item2).

import {setTimeout as delay} from 'node:timers/promises';

import {keys} from '../../core/redis.js';

export const SLOTS_PER_WINDOW = 3;

export const PRIORITIES = Object.freeze({
  high: Object.freeze({ceiling: 3, waitMs: 1_000}),
  medium: Object.freeze({ceiling: 2, waitMs: 2_000}),
  low: Object.freeze({ceiling: 1, waitMs: 0}),
});

// KEYS[1] - the limiter's hash {w: the window's second, n: taken in it};
// ARGV[1] - the ceiling of the asker's priority. {1, 0} - taken; {0, µs} -
// refused, and how long until the next window.
const TAKE_SCRIPT = `
local now = redis.call("TIME")
local window = now[1]
if redis.call("HGET", KEYS[1], "w") ~= window then
  redis.call("HSET", KEYS[1], "w", window, "n", 0)
end
local taken = tonumber(redis.call("HGET", KEYS[1], "n"))
redis.call("PEXPIRE", KEYS[1], 2000)
if taken >= tonumber(ARGV[1]) then
  return {0, 1000000 - tonumber(now[2])}
end
redis.call("HINCRBY", KEYS[1], "n", 1)
return {1, 0}
`;

// `redis` - an ioredis client (getProducerClient in web, the consumer's in the
// worker); `sleep` - the tests'.
export function createPartnerLimiter({config, redis, sleep = delay}) {
  const key = keys.partnerSlots(config);
  return Object.freeze({
    async take(priority) {
      const rule = PRIORITIES[priority];
      if (!rule) throw new TypeError(`Unknown priority of a Partner API request: ${priority}`);
      let waited = 0;
      for (;;) {
        const [taken, waitUs] = await redis.eval(TAKE_SCRIPT, 1, key, String(rule.ceiling));
        if (Number(taken) === 1) return true;
        const waitMs = Math.ceil(Number(waitUs) / 1000) + 1;
        if (waited + waitMs > rule.waitMs) return false;
        await sleep(waitMs);
        waited += waitMs;
      }
    },
  });
}
