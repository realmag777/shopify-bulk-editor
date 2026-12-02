// Redis availability for tests that genuinely need it.
//
// The token-lifecycle tests are about a lock, and a fake lock would only prove
// the fake works. They run against the Redis from docker-compose. When it is
// not up, they skip with a message that says how to start it rather than
// failing for an unrelated reason.

import Redis from 'ioredis';

export async function connectRedis(config) {
  const client = new Redis({
    host: config.redis.host,
    port: config.redis.port,
    password: config.redis.password || undefined,
    maxRetriesPerRequest: 1,
    retryStrategy: () => null,
    lazyConnect: true,
    enableOfflineQueue: false,
  });

  try {
    await client.connect();
    await client.ping();
    return client;
  } catch {
    client.disconnect();
    return null;
  }
}

export const SKIP_MESSAGE =
  'Redis is not reachable - start it with "docker compose up -d" and run the tests again';

// Clears anything this test run left behind, so a failed run does not poison
// the next one with a lock that is still held.
export async function clearKeys(client, pattern) {
  const found = await client.keys(pattern);
  if (found.length > 0) await client.del(...found);
}
