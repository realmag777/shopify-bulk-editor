// Housekeeping that rides on the hourly reconciliation tick (I-060).
//
// Failed jobs older than a week are removed - except those of the mandatory
// privacy webhooks (D-052). A failed shop/redact means a shop's data was not
// erased; a failed customers/* means a customer's request went unanswered.
// Neither may vanish on a timer: they stay in the failed set, and the
// diagnostics page shows them in red, until a person has dealt with them
// (TROUBLESHOOTING, item 20).

import {getQueue, QUEUE_NAMES, QUEUE_WEBHOOK, cleanFailedJobs} from '../core/queue.js';
import {isComplianceTopic} from '../connectors/shopify/webhooks.js';

// The week that queue.js used to declare and BullMQ only honoured when some
// other job happened to fail (S-41).
export const FAILED_JOBS_KEPT_MS = 7 * 24 * 60 * 60 * 1000;

// A webhook job is named after its topic (http/routes/webhooks.js); the topic
// is also in its data. Either one marks it.
export function isProtectedFailure(job) {
  return isComplianceTopic(job?.name) || isComplianceTopic(job?.data?.topic);
}

export async function pruneFailedJobs(
  config,
  {now = Date.now(), queueFor = (name) => getQueue(config, name)} = {}
) {
  const result = {};
  for (const name of QUEUE_NAMES) {
    result[name] = await cleanFailedJobs(queueFor(name), {
      olderThanMs: FAILED_JOBS_KEPT_MS,
      now,
      keep: isProtectedFailure,
    });
  }
  return result;
}

// Every failed mandatory webhook, whatever its age. The failed set is small by
// construction - a week of ordinary failures plus these - so reading all of it
// is fine.
export async function complianceFailures(config, {queue = null} = {}) {
  const target = queue ?? getQueue(config, QUEUE_WEBHOOK);
  const failed = await target.getJobs(['failed'], 0, -1, true);

  return failed
    .filter((job) => job && isProtectedFailure(job))
    .map((job) => ({
      id: job.id,
      topic: job.name,
      shopDomain: job.data?.shopDomain ?? null,
      webhookId: job.data?.webhookId ?? null,
      failedAt: job.finishedOn ? new Date(job.finishedOn).toISOString() : null,
      attempts: job.attemptsMade ?? null,
      reason: String(job.failedReason ?? '').slice(0, 300),
    }));
}
