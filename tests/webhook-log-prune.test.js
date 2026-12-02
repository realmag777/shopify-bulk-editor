// The webhook journal cleanup, run for real: a DELETE on real MariaDB.
//
// tests/maintenance.test.js checks the SQL of webhookLogPruneQuery as text.
// Since the hourly tick now runs the cleanup (workers/sync.js), the exemptions
// are worth seeing hold on a real table: the compliance records (D-041, D-053)
// and the failed deliveries of the mandatory privacy topics (D-052) survive,
// everything else older than 30 days goes.
//
// On a throwaway copy of the sbe_core schema, as in tests/install-dates.test.js
// and for the same reasons: the real sbe_core belongs to the running app, and
// the application user may create only sbe\_t\_% databases (D-022).

import test from 'node:test';
import assert from 'node:assert/strict';

import {getPool, closePools, quoteIdentifier} from '../src/core/db/pool.js';
import {migrateCore} from '../src/core/db/migrate.js';
import {pruneWebhookLog, WEBHOOK_LOG_KEPT_DAYS, recordWebhook, finishWebhook, forgetWebhook} from '../src/core/db/core-repo.js';
import {testConfig, silentLog} from './helpers/env.js';

const CORE_COPY = 'sbe_t_993';
const config = testConfig({DB_CORE_NAME: CORE_COPY});
const SKIP = 'MariaDB is not reachable - start it with "docker compose up -d"';

// received_at is the database's clock (D-050), and so is the cutoff: ages are
// given relative to the server's NOW(3), never to this process's clock.
const daysAgo = (days) => getPool(config, 'default').raw('NOW(3) - INTERVAL ? DAY', [days]);
const OLD = 40;

let reachable = false;

test.before(async () => {
  const pool = getPool(config, 'default');
  try {
    await pool.raw('SELECT 1');
    reachable = true;
  } catch {
    return;
  }

  await pool.raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(CORE_COPY)}`);
  await pool.raw(
    `CREATE DATABASE ${quoteIdentifier(CORE_COPY)} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
  );
  const report = await migrateCore(config, {log: silentLog()});
  if (report.error) throw report.error;
});

test.after(async () => {
  if (reachable) {
    await getPool(config, 'default')
      .raw(`DROP DATABASE IF EXISTS ${quoteIdentifier(CORE_COPY)}`)
      .catch(() => {});
  }
  await closePools();
});

// R-252: the take-back of a delivery whose job was not queued (I-177), on the
// real table - its own row only, and only while it is queued.
test('recordWebhook and forgetWebhook: a duplicate refused; the take-back removes that row only, and only while queued', async (t) => {
  if (!reachable) return t.skip(SKIP);
  const first = await recordWebhook(config, {webhookId: 'forget-1', eventId: 'e', shopDomain: 'forget.myshopify.com', topic: 'shop/redact'});
  const other = await recordWebhook(config, {webhookId: 'forget-2', eventId: 'e', shopDomain: 'forget.myshopify.com', topic: 'shop/redact'});
  const done = await recordWebhook(config, {webhookId: 'forget-3', eventId: 'e', shopDomain: 'forget.myshopify.com', topic: 'shop/redact'});
  assert.equal(first.duplicate, false);
  assert.deepEqual(await recordWebhook(config, {webhookId: 'forget-1', eventId: 'e', shopDomain: 'forget.myshopify.com', topic: 'shop/redact'}), {id: null, duplicate: true});
  await finishWebhook(config, 'forget-3', 'done');

  assert.equal(await forgetWebhook(config, first.id), 1);
  assert.equal(await forgetWebhook(config, done.id), 0, 'a delivery already handled is never taken back');
  const left = await getPool(config, 'default').withSchema(CORE_COPY).table('webhook_log').whereIn('webhook_id', ['forget-1', 'forget-2', 'forget-3']).orderBy('webhook_id').pluck('webhook_id');
  assert.deepEqual(left, ['forget-2', 'forget-3']);
  // Taken back, the redelivery records anew.
  assert.equal((await recordWebhook(config, {webhookId: 'forget-1', eventId: 'e', shopDomain: 'forget.myshopify.com', topic: 'shop/redact'})).duplicate, false);
  assert.ok(other.id);
  // The cleanup test below counts the whole table.
  await getPool(config, 'default').withSchema(CORE_COPY).table('webhook_log').where('webhook_id', 'like', 'forget-%').delete();
});

function row(webhookId, topic, status, ageDays, complianceAction = null) {
  return {
    webhook_id: webhookId,
    shop_domain: 'prune.myshopify.com',
    topic,
    status,
    compliance_action: complianceAction,
    received_at: daysAgo(ageDays),
  };
}

test('the journal cleanup removes old traffic and keeps what a legal request left behind', async (t) => {
  if (!reachable) return t.skip(SKIP);

  const journal = getPool(config, 'default').withSchema(CORE_COPY).table('webhook_log');
  await journal.insert([
    // Goes: older than 30 days, and nothing makes it evidence.
    row('old-product', 'products/update', 'done', OLD),
    row('old-product-failed', 'products/update', 'failed', OLD),
    row('old-customers-answered', 'customers/data_request', 'ignored', OLD),
    row('just-past', 'products/update', 'done', WEBHOOK_LOG_KEPT_DAYS + 1),
    // Stays: evidence that a request was carried out, or decided (D-041, D-053).
    row('old-redact-done', 'shop/redact', 'done', OLD, 'shop_redact'),
    row('old-redact-skipped', 'shop/redact', 'ignored', OLD, 'shop_redact_skipped'),
    // Stays: a request NOT carried out (D-052).
    row('old-redact-failed', 'shop/redact', 'failed', OLD),
    row('old-customers-failed', 'customers/redact', 'failed', OLD),
    // Stays: not old enough.
    row('not-yet', 'products/update', 'done', WEBHOOK_LOG_KEPT_DAYS - 1),
    row('fresh', 'products/update', 'done', 1),
  ]);

  const removed = await pruneWebhookLog(config);

  assert.equal(removed, 4);
  const left = (await getPool(config, 'default').withSchema(CORE_COPY).table('webhook_log').select('webhook_id'))
    .map((r) => r.webhook_id)
    .sort();
  assert.deepEqual(left, [
    'fresh',
    'not-yet',
    'old-customers-failed',
    'old-redact-done',
    'old-redact-failed',
    'old-redact-skipped',
  ]);

  // Hourly, so it must be harmless to repeat.
  assert.equal(await pruneWebhookLog(config), 0);
});
