// A shop's request budget as Shopify last reported it (stage 5, step 2): the
// throttleStatus of the latest answer, which the worker's GraphQL client hands
// over after each request. The preview's time estimate reads it; the web
// process does not ask Shopify for it (STATUS, stage 5 plan, item 4).
//
// Kept a day: past that a plan may have changed, and the estimate falls back
// to Standard and says so.

import {keys} from '../redis.js';

export const BUDGET_TTL_SECONDS = 86_400;

export async function rememberBudget(redis, config, shopId, {maximumAvailable, restoreRate}) {
  if (!(restoreRate > 0) || !(maximumAvailable > 0)) return;
  await redis.set(
    keys.budget(config, shopId),
    JSON.stringify({maximumAvailable, restoreRate, at: Date.now()}),
    'EX',
    BUDGET_TTL_SECONDS
  );
}

// {maximumAvailable, restoreRate, at} or null.
export async function readBudget(redis, config, shopId) {
  const text = await redis.get(keys.budget(config, shopId));
  if (!text) return null;
  try {
    const value = JSON.parse(text);
    return value.restoreRate > 0 && value.maximumAvailable > 0 ? value : null;
  } catch {
    return null;
  }
}
