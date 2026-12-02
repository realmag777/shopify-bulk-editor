// BullMQ queue definitions.
//
// The web process only ever ENQUEUES. Anything slow, anything that writes to
// Shopify, anything that can be retried belongs to the worker
// (ARCHITECTURE, section 2). A webhook handler in particular has five seconds
// for the whole request before Shopify calls it a failure (DECISIONS S-08), so
// it verifies, records, enqueues and answers 200.
//
// The two sides use different Redis clients: a Worker needs
// maxRetriesPerRequest null, a producer must not wait forever inside an HTTP
// request. core/redis.js keeps them apart.

import {Queue} from 'bullmq';

import {getProducerClient} from './redis.js';

export const QUEUE_WEBHOOK = 'webhook';
export const QUEUE_SYNC = 'sync';
export const QUEUE_WRITE = 'write';
// Large previews of bulk edits and rollbacks, built in the background (D-128):
// reading only, never Shopify; a queue of their own, so a long sync of one
// shop never holds up the preview of another (the Revizor, 28.10).
export const QUEUE_PREVIEW = 'preview';

export const QUEUE_NAMES = [QUEUE_WEBHOOK, QUEUE_SYNC, QUEUE_WRITE, QUEUE_PREVIEW];

// Retries with backoff: a shop database being briefly unreachable, or Shopify
// throttling, should cost a delay rather than a lost event. Completed jobs are
// trimmed so Redis does not grow without bound.
//
// Failed jobs are NOT trimmed by BullMQ (D-052). Its own trimming,
// removeOnFail: {age}, is set-wide: whenever any job fails, every failed job
// older than the age is deleted from that queue, whatever that job's own
// options say (includes/removeJobsByMaxAge.lua, run from moveToFinished). It
// cannot spare one kind of job - and a failed shop/redact is exactly what must
// not disappear on a timer. So failed jobs are trimmed by cleanFailedJobs
// below, with the exceptions the caller names (workers/maintenance.js).
const DEFAULT_JOB_OPTIONS = {
  attempts: 5,
  backoff: {type: 'exponential', delay: 2_000},
  removeOnComplete: {count: 1_000},
  removeOnFail: false,
};

const queues = new Map();

export function getQueue(config, name) {
  if (!QUEUE_NAMES.includes(name)) {
    throw new Error(`Unknown queue "${name}". Known: ${QUEUE_NAMES.join(', ')}`);
  }

  const existing = queues.get(name);
  if (existing) return existing;

  const queue = new Queue(name, {
    connection: getProducerClient(config),
    prefix: config.redis.queuePrefix,
    defaultJobOptions: DEFAULT_JOB_OPTIONS,
  });

  queues.set(name, queue);
  return queue;
}

export async function closeQueues() {
  const instances = [...queues.values()];
  queues.clear();
  await Promise.all(instances.map((q) => q.close()));
}

// Removes failed jobs older than `olderThanMs`, oldest first, except those
// `keep(job)` says to leave. Returns {removed, kept}; `kept` counts the old
// jobs that were spared.
//
// Walks the failed set oldest first and stops at the first job young enough
// to stay, so an hourly run touches only what has aged out since the last one.
// Spared jobs stay in the set, so the next page starts after them.
export async function cleanFailedJobs(
  queue,
  {olderThanMs, now = Date.now(), keep = () => false, batch = 200}
) {
  const cutoff = now - olderThanMs;
  let offset = 0;
  let removed = 0;
  let kept = 0;

  for (;;) {
    const jobs = await queue.getJobs(['failed'], offset, offset + batch - 1, true);
    if (jobs.length === 0) break;

    let reachedRecent = false;
    for (const job of jobs) {
      if (!job) {
        // Its id is in the set but the job is gone - removed by someone else
        // a moment ago. Step over it.
        offset += 1;
        continue;
      }

      const failedAt = job.finishedOn ?? job.timestamp ?? 0;
      if (failedAt > cutoff) {
        reachedRecent = true;
        break;
      }

      if (keep(job)) {
        kept += 1;
        offset += 1;
        continue;
      }

      await job.remove();
      removed += 1;
    }

    if (reachedRecent || jobs.length < batch) break;
  }

  return {removed, kept};
}

// The newest failure's reason, cut short: a failure reason is somebody's
// error message and can run long.
function shortReason(reason) {
  const text = String(reason ?? '');
  return text.length > 160 ? `${text.slice(0, 160)}…` : text;
}

// Counts per queue plus enough about its failures to tell an old one from a
// new one: when the last failure happened, what it was, and how many failed
// in the last 24 hours (D-052). For the diagnostics page.
export async function queueHealth(config, {now = Date.now(), scan = 500} = {}) {
  const out = {};
  const dayAgo = now - 24 * 60 * 60 * 1000;

  for (const name of QUEUE_NAMES) {
    try {
      const queue = getQueue(config, name);
      const counts = await queue.getJobCounts('waiting', 'active', 'delayed', 'failed', 'completed');
      const recent = counts.failed > 0
        ? (await queue.getJobs(['failed'], 0, scan - 1, false)).filter(Boolean)
        : [];
      const newest = recent[0] ?? null;

      out[name] = {
        ...counts,
        lastFailure: newest
          ? {
            at: new Date(newest.finishedOn ?? newest.timestamp).toISOString(),
            name: newest.name,
            reason: shortReason(newest.failedReason),
          }
          : null,
        failedLast24h: recent.filter((job) => (job.finishedOn ?? 0) > dayAgo).length,
      };
    } catch (error) {
      out[name] = {error: error.message};
    }
  }

  return out;
}

// Counts per queue, for the diagnostics page.
export async function queueCounts(config) {
  const out = {};
  for (const name of QUEUE_NAMES) {
    try {
      out[name] = await getQueue(config, name).getJobCounts(
        'waiting', 'active', 'delayed', 'failed', 'completed'
      );
    } catch (error) {
      out[name] = {error: error.message};
    }
  }
  return out;
}

export {DEFAULT_JOB_OPTIONS};
