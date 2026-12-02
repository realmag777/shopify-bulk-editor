// Client module for the Diagnostics page.
//
// Served from /ext-assets/diagnostics/app.js, which maps to ext/diagnostics/ui/
// and to nothing else - an extension can only publish files it put in its own
// ui directory.
//
// It imports the shared api module rather than calling fetch itself, so the ID
// token is obtained the same way here as everywhere else.
//
// Three sources: /api/ext/diagnostics/summary (this page's own facts),
// /api/system/sync (everything about syncing, core) and the two pause switches
// - product webhooks (D-045) and writing to Shopify (D-069) - of this
// extension, development only. While a full sync is queued or running the sync
// status is polled every two seconds, and only then.

import {api, t, ApiError} from '/app/api.js';

const POLL_MS = 2000;

let root = null;
let pollTimer = null;
// Set by the button: the next idle status replaces "queued" with how the run
// ended, instead of leaving "queued" on screen after it is long done.
let watchingButtonRun = false;

function pick(object, dottedPath) {
  return dottedPath.split('.').reduce((acc, part) => acc?.[part], object);
}

function setFacts(data) {
  for (const node of root.querySelectorAll('[data-fact]')) {
    const value = pick(data, node.dataset.fact);
    if (value === undefined) continue;
    // textContent, never innerHTML: these values come from the database and
    // from Shopify, and neither is a source of trusted markup.
    node.textContent = value === null ? '—' : String(value);
  }
}

function fillTable(name, rows, columns) {
  const body = root.querySelector(`[data-table="${name}"] tbody`);
  body.replaceChildren();

  if (rows.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = columns.length;
    td.textContent = t('common.no_data');
    tr.append(td);
    body.append(tr);
    return;
  }

  for (const row of rows) {
    const tr = document.createElement('tr');
    for (const column of columns) {
      const td = document.createElement('td');
      const value = typeof column === 'function' ? column(row) : row[column];
      td.textContent = value === null || value === undefined ? '—' : String(value);
      tr.append(td);
    }
    body.append(tr);
  }
}

function slot(name) {
  return root.querySelector(`[data-slot="${name}"]`);
}

function show(name) {
  const section = root.querySelector(`[data-section="${name}"]`);
  if (section) section.hidden = false;
}

function fail(message) {
  root.dataset.state = 'error';
  root.querySelector('.sbe-loading').hidden = true;
  root.querySelector('[data-fact="error"]').textContent = message;
  root.querySelector('.sbe-error-slot').hidden = false;
}

function errorText(error) {
  return error instanceof ApiError ? `${t('common.error')} (${error.code})` : t('common.error');
}

function formatTime(value) {
  return value ? new Date(value).toLocaleString() : '—';
}

// Our clock, local, to a tenth of a second. Whole seconds made a 4.2-second
// run read as 5: 46.937 shows as 46 and 51.077 as 51.
function formatServerTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  const time = date.toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    fractionalSecondDigits: 1,
  });
  return `${date.toLocaleDateString()} ${time}`;
}

// Shopify's clock, shown as Shopify gave it - UTC - and never converted into
// the viewer's zone, so it cannot be mistaken for one of ours (D-050).
function formatShopifyTime(value) {
  if (!value) return '—';
  return `${String(value).replace('T', ' ').replace(/(\.\d+)?Z$/, '')} UTC`;
}

function formatDuration(ms) {
  if (ms === null || ms === undefined) return '—';
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

function formatCost(cost) {
  if (!cost) return '—';
  const line = t('diagnostics.cost_line', cost.requested, cost.actual, cost.requests);
  return cost.throttled ? line + t('diagnostics.cost_throttled', cost.throttled) : line;
}

function yesNo(value) {
  if (value === undefined || value === null) return '—';
  return value ? t('common.yes') : t('common.no');
}

// ─── Sync ─────────────────────────────────────────────────────────────────────

function renderSync(status) {
  const full = status.fullSync;
  const reconcile = status.reconcile;

  const reasonText = full?.reason
    ? (t(`diagnostics.reason_${full.reason}`) === `diagnostics.reason_${full.reason}`
      ? full.reason
      : t(`diagnostics.reason_${full.reason}`))
    : null;

  setFacts({
    sync: {
      status: full ? full.status : t('diagnostics.never'),
      // Started, Finished and Duration: one clock, ours. The export's creation
      // time is Shopify's and has a row of its own.
      startedAt: formatServerTime(full?.startedAt),
      finishedAt: formatServerTime(full?.finishedAt),
      duration: formatDuration(full?.durationMs),
      exportCreatedAt: formatShopifyTime(full?.operationCreatedAt),
      products: full?.parsedProducts === undefined
        ? '—'
        : `${full.parsedProducts} / ${full.productsCount ?? '—'}${full.productsCountPrecision && full.productsCountPrecision !== 'EXACT' ? ` (${full.productsCountPrecision})` : ''}`,
      variants: full?.parsedVariants ?? '—',
      mirrorCurrent: yesNo(full?.mirrorCurrent),
      complete: yesNo(full?.complete),
      reason: reasonText ?? '—',
      cost: formatCost(full?.cost),
    },
    reconcile: {
      lastRunAt: formatServerTime(reconcile?.lastRunAt),
      outcome: reconcile?.lastOutcome
        ? `${reconcile.lastOutcome}${reconcile.lastReason ? ` (${reconcile.lastReason})` : ''}`
        : '—',
      changed: reconcile?.lastChanged ?? '—',
      written: reconcile?.lastWritten ?? '—',
      mark: reconcile?.highWater
        ? `${formatShopifyTime(reconcile.highWater)}${reconcile.highWaterFrom ? ` (${reconcile.highWaterFrom})` : ''}`
        : '—',
      dailyCount: reconcile?.lastCount
        ? `${reconcile.lastCount.shopify} / ${reconcile.lastCount.mirror} (${formatServerTime(reconcile.countCheckedAt)})`
        : '—',
      cost: formatCost(reconcile?.lastCost),
    },
    mirror: status.mirror,
  });

  // Progress: queued, exporting (objects so far), or writing the file.
  const progress = slot('progress');
  const running = full?.status === 'running';
  const queued = status.fullSyncQueued;

  // objectCount is the last figure the export poll saw; it stays on the record
  // while the file is written, so it is reported as "exported so far".
  if (running && full.objectCount !== undefined) {
    progress.textContent = t('diagnostics.progress_running', full.objectCount);
  } else if (running) {
    progress.textContent = t('diagnostics.progress_started');
  } else if (queued) {
    progress.textContent = t('diagnostics.progress_queued', queued.state);
  }
  progress.hidden = !(running || queued);

  root.querySelector('[data-action="full-sync"]').disabled = Boolean(running || queued);

  // D-046: a notice, not an alarm.
  const deletion = slot('deletion-notice');
  const notice = status.deletionNotice;
  if (notice) {
    deletion.textContent = notice.reason === 'drift_streak'
      ? t('diagnostics.deletion_notice_drifts', notice.consecutiveDrifts, formatTime(notice.lastDeletionAt))
      : t('diagnostics.deletion_notice_stale', notice.daysSinceDeletion, formatTime(notice.lastDeletionAt));
  }
  deletion.hidden = !notice;

  // D-047: webhooks dropped while the shop was not active.
  const ignored = slot('ignored-notice');
  const counter = status.webhooksIgnored;
  if (counter?.count) {
    ignored.textContent = t(
      'diagnostics.ignored_notice',
      counter.count,
      formatTime(counter.lastAt),
      counter.lastTopic ?? '—',
      counter.shopStatus ?? '—'
    );
  }
  ignored.hidden = !counter?.count;

  fillTable('runs', status.runs, [
    'kind',
    (run) => formatTime(run.startedAt),
    (run) => `${run.outcome}${run.reason ? ` (${run.reason})` : ''}`,
    (run) => formatDuration(run.durationMs),
    (run) => run.cost?.requests,
    (run) => run.cost?.requested,
    (run) => run.cost?.actual,
    (run) => run.cost?.throttled,
    (run) => run.jobReason,
  ]);

  return Boolean(running || queued);
}

async function refreshSync() {
  clearTimeout(pollTimer);

  let busy = false;
  let status = null;
  try {
    status = await api.get('/api/system/sync');
    busy = renderSync(status);
  } catch (error) {
    slot('full-sync-result').textContent = errorText(error);
    return;
  }

  // The message under the button follows the run: "queued" while it waits,
  // nothing while it runs (the progress line speaks then), and how it ended
  // once it is done.
  if (busy && watchingButtonRun && status.fullSync?.status === 'running') {
    slot('full-sync-result').textContent = '';
  }
  if (!busy && watchingButtonRun) {
    watchingButtonRun = false;
    slot('full-sync-result').textContent = t(
      'diagnostics.full_sync_finished',
      status.fullSync?.status ?? '—'
    );
  }

  // Poll only while there is something to watch.
  if (busy) pollTimer = setTimeout(refreshSync, POLL_MS);
}

async function runFullSync(event) {
  const button = event.currentTarget;
  button.disabled = true;
  const result = slot('full-sync-result');

  try {
    const answer = await api.post('/api/system/sync', {});
    result.textContent = answer.queued
      ? t('diagnostics.full_sync_queued')
      : t('diagnostics.full_sync_already');
    watchingButtonRun = true;
  } catch (error) {
    result.textContent = errorText(error);
  }

  await refreshSync();
}

// ─── The pause switches (D-045, D-069) ────────────────────────────────────────

// Each: its section and checkbox (name), its route, and the banner shown at the
// top of the page while it is on.
const PAUSES = Object.freeze([
  {name: 'pause', path: '/api/ext/diagnostics/product-webhooks-pause', banner: 'paused-banner'},
  {name: 'write-pause', path: '/api/ext/diagnostics/write-pause', banner: 'write-paused-banner'},
]);

function renderPause(pause, state) {
  const toggle = root.querySelector(`[data-action="${pause.name}"]`);
  toggle.checked = Boolean(state.paused);
  slot(pause.banner).hidden = !state.paused;
  if (state.available) show(pause.name);
}

async function setPause(pause, event) {
  const toggle = event.currentTarget;
  toggle.disabled = true;
  try {
    renderPause(pause, await api.post(pause.path, {paused: toggle.checked}));
  } catch (error) {
    // Put the switch back to what the server last said rather than leave it
    // showing a state that was never saved.
    toggle.checked = !toggle.checked;
    slot('full-sync-result').textContent = errorText(error);
  } finally {
    toggle.disabled = false;
  }
}

// ─── Page ─────────────────────────────────────────────────────────────────────

async function load() {
  let summary;
  let pauses;
  try {
    [summary, ...pauses] = await Promise.all([
      api.get('/api/ext/diagnostics/summary'),
      ...PAUSES.map((pause) => api.get(pause.path)),
    ]);
  } catch (error) {
    fail(errorText(error));
    return;
  }

  root.dataset.state = 'ready';
  root.querySelector('.sbe-loading').hidden = true;

  setFacts({shop: summary.shop, mirror: summary.mirror});

  fillTable('schema', summary.schemaVersions, [
    'component',
    'version',
    (row) => formatTime(row.applied_at),
  ]);

  // The failed counter comes with when and what the last failure was, and how
  // many happened in the last day - so an old failure reads as history rather
  // than as something happening now (D-052).
  fillTable(
    'queues',
    Object.entries(summary.queues).map(([name, counts]) => ({name, ...counts})),
    [
      'name',
      'waiting',
      'active',
      'delayed',
      'failed',
      (row) => (row.lastFailure
        ? `${formatServerTime(row.lastFailure.at)} · ${row.lastFailure.name} · ${row.lastFailure.reason}`
        : '—'),
      'failedLast24h',
      'completed',
    ]
  );

  // Failed mandatory privacy webhooks: shown only when there are any, first
  // on the page, in red (D-052).
  const compliance = summary.complianceFailures ?? [];
  if (compliance.length > 0) {
    fillTable('compliance', compliance, [
      'topic',
      'shopDomain',
      (row) => formatServerTime(row.failedAt),
      'attempts',
      'reason',
      'id',
    ]);
    show('compliance');
  }

  fillTable('events', summary.recentEvents, [
    'kind',
    'user_id',
    (row) => formatTime(row.created_at),
  ]);

  PAUSES.forEach((pause, index) => renderPause(pause, pauses[index]));

  root.querySelector('[data-action="full-sync"]').addEventListener('click', runFullSync);
  root.querySelector('[data-action="online-probe"]').addEventListener('click', runOnlineProbe);
  root.querySelector('[data-action="refresh-probe"]').addEventListener('click', runRefreshProbe);
  for (const pause of PAUSES) {
    root.querySelector(`[data-action="${pause.name}"]`).addEventListener('change', (event) => setPause(pause, event));
  }

  for (const name of ['sync', 'reconcile', 'runs', 'shop', 'schema', 'mirror', 'queues', 'events']) {
    show(name);
  }

  await refreshSync();
}

// ─── Stage 6, step 1: the online exchange probe (D-114) ───────────────────────

// The signs the server answers with, each a yes or a no. Nothing else of the
// person is in the answer: no address, no name, no id, no token.
const PROBE_SIGNS = Object.freeze([
  ['subMatchesId', 'probe_sub_matches'],
  ['hasEmail', 'probe_has_email'],
  ['emailVerified', 'probe_email_verified'],
  ['accountOwner', 'probe_account_owner'],
  ['collaborator', 'probe_collaborator'],
  ['hasName', 'probe_has_name'],
  ['hasLocale', 'probe_has_locale'],
]);

async function runOnlineProbe(event) {
  const button = event.currentTarget;
  button.disabled = true;
  const list = slot('online-probe-result');
  list.replaceChildren();
  try {
    const signs = await api.post('/api/system/online-probe', {});
    const rows = [
      ...PROBE_SIGNS.map(([key, words]) => [t(`diagnostics.${words}`), t(signs[key] ? 'diagnostics.probe_yes' : 'diagnostics.probe_no')]),
      [t('diagnostics.probe_fields'), (signs.fields ?? []).join(', ')],
      [t('diagnostics.probe_scope'), (signs.scope ?? []).join(', ')],
      [t('diagnostics.probe_expires_in'), signs.expiresIn === null ? '—' : String(signs.expiresIn)],
    ];
    for (const [name, value] of rows) {
      const dt = document.createElement('dt');
      dt.textContent = name;
      const dd = document.createElement('dd');
      dd.textContent = value;
      list.append(dt, dd);
    }
  } catch (error) {
    const dd = document.createElement('dd');
    dd.textContent = errorText(error);
    list.append(dd);
  } finally {
    list.hidden = false;
    button.disabled = false;
  }
}

async function runRefreshProbe(event) {
  const button = event.currentTarget;
  button.disabled = true;
  const result = slot('refresh-probe-result');
  try {
    const answer = await api.post('/api/system/refresh-probe', {});
    result.textContent = answer.refreshed
      ? t('diagnostics.refresh_probe_ok')
      : t(answer.reason === 'refused' ? 'diagnostics.refresh_probe_refused' : 'diagnostics.refresh_probe_unavailable');
  } catch (error) {
    result.textContent = errorText(error);
  } finally {
    button.disabled = false;
  }
}

// ext-loader.js imports this module on every page of an enabled extension, so
// init() has to be a no-op anywhere but the Diagnostics page. Checking for the
// root element is that check.
export default {
  init() {
    root = document.getElementById('sbe-diagnostics');
    if (!root) return;
    load();
  },
};
