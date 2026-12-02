// Diagnostics: the first extension, and the one that proves the extension
// mechanism works end to end.
//
// It exercises every part of the api object on a real example rather than a
// toy: a menu entry through the nav.items filter, a page inside the shared
// layout, an API route behind the session middleware, its own tenant table
// through its own migration, and an action listener.
//
// dev_only, so it is neither loaded nor reachable in production.
//
// Stage 1, step 9: the page also shows sync - status, progress, the full sync
// button, notices and measured costs - from the core /api/system/sync, and
// owns the controls that must never exist in production: the switch that
// pauses the product webhook handlers (D-045), and since stage 3 the one that
// pauses writing to Shopify (D-064, item 3.4; D-069).
//
// Stage 3 also gives it the test filter PLAN names for the write path: an edit
// that would set a price of 0 is refused, in words.

import {queueHealth} from '../../src/core/queue.js';
import {t} from '../../src/core/i18n.js';
import {PRODUCT_WEBHOOKS_PAUSED_KEY} from '../../src/workers/webhook.js';
import {WRITES_PAUSED_KEY} from '../../src/workers/write.js';
import {complianceFailures} from '../../src/workers/maintenance.js';

const EVENTS_TABLE = 'ext_diagnostics_events';

// A price of 0 in any spelling the edit API lets through: 0, 0.00, -0.
const ZERO = /^-?0+(\.0+)?$/;

// A development-only switch kept in the shop's options: GET says whether it
// exists and is on, POST sets it. Checked here as well as where it acts - the
// webhook handler, the write worker: the extension is dev_only and absent in
// production, but a route that turns something off should not rely on one
// guard.
function addPauseSwitch(api, routePath, key, {pausedWords, resumedWords}) {
  api.addRoute('get', routePath, async (req, res) => {
    const available = api.config.isDevelopment;
    const paused = available && (await req.ctx.repo.options.get(key, false)) === true;
    res.json({available, paused});
  });

  api.addRoute('post', routePath, async (req, res) => {
    if (!api.config.isDevelopment) {
      res.status(404).json({error: 'not_found'});
      return;
    }

    // Only a literal true pauses. Anything else - a missing body, a string -
    // resumes, which is the safe way to misread a request.
    const paused = req.body?.paused === true;
    await req.ctx.repo.options.set(key, paused);

    // At warn either way: a pause that nobody remembers setting should be
    // findable in the log with who and when.
    api.log.warn(paused ? pausedWords : resumedWords, {shopId: req.ctx.shop.id, userId: req.ctx.userId});

    res.json({available: true, paused});
  });
}

export default {
  register(api) {
    // Menu entry plus page. The path is relative to /app/ext/diagnostics.
    // '*' - everything at once (ALL_TOOLS): the owner, or the main checkbox in
    // force - the same as its routes answer (src/http/routes/ext.js). Anyone
    // else has no entry (D-123 item 3).
    api.addPage('/', 'views/page.html', {label: 'Diagnostics', priority: 900, tool: '*'});

    // A tool of the lab for the live check of its notices (stage 8, step 4):
    // the core has none, and the extension is development only. It does
    // nothing; switched on at Access - Lab, it gets the yellow plate, and
    // from exit_notice_days and a day before its day the shop gets the
    // event lab.exit. The day is fixed - past it, the event closes by itself.
    api.addTool({
      id: 'diagnostics.lab.sample',
      title: 'Lab sample',
      description: 'A tool of the lab that does nothing, for the check of the lab\'s notices in development. Switching it on changes nothing in the catalogue.',
      stage: 'lab',
      levels: ['read'],
      cost: {points: 0, unit: 'request'},
      writes: 'none',
      preview: 'none',
      reversible: false,
      mcp: false,
      input: {type: 'object', properties: {}},
      output: {type: 'object', properties: {}},
      lab: {
        notice: 'This sample is leaving the lab: it is here to show how a lab tool says so.',
        exitsAt: '2026-10-26',
        toPlans: ['paid'],
      },
    });

    // Mounted at /api/ext/diagnostics/summary, already authenticated.
    api.addRoute('get', '/summary', async (req, res) => {
      const {ctx} = req;

      // Recording the visit is what makes the ext migration meaningful: if the
      // table were missing, this would fail loudly rather than quietly.
      await ctx.repo.raw(EVENTS_TABLE).insert({
        kind: 'page_open',
        user_id: ctx.userId,
        detail: JSON.stringify({path: req.originalUrl}),
      });

      // Sync is not read here any more: the page takes it from the core
      // /api/system/sync, the same source any future sync interface will use.
      const [schemaVersions, products, variants, recent] = await Promise.all([
        ctx.repo.schemaVersions(),
        ctx.repo.products.count(),
        ctx.repo.variants.count(),
        ctx.repo
          .raw(EVENTS_TABLE)
          .orderBy('created_at', 'desc')
          .limit(10)
          .select('id', 'kind', 'user_id', 'created_at'),
      ]);

      res.json({
        shop: {
          id: ctx.shop.id,
          domain: ctx.shop.domain,
          status: ctx.shop.status,
          authState: ctx.shop.authState,
          dbName: ctx.dbName,
        },
        schemaVersions,
        mirror: {products, variants},
        // With the last failure and the last day's count next to each failed
        // counter, so an old failure reads as history, not as news (D-052).
        queues: await queueHealth(api.config),
        // Every failed mandatory privacy webhook, of any shop and any age:
        // never cleaned away, shown in red until resolved by hand (D-052).
        complianceFailures: await complianceFailures(api.config),
        recentEvents: recent,
      });
    });

    // The pause of the product webhook handlers (D-045): product sync off, to
    // show reconciliation repairing a missed webhook.
    addPauseSwitch(api, '/product-webhooks-pause', PRODUCT_WEBHOOKS_PAUSED_KEY, {
      pausedWords: 'Product webhook handlers PAUSED from the Diagnostics page',
      resumedWords: 'Product webhook handlers resumed from the Diagnostics page',
    });

    // The pause of writing to Shopify (D-069): edits wait in the queue, to
    // stage a conflict by hand. The write worker holds them.
    addPauseSwitch(api, '/write-pause', WRITES_PAUSED_KEY, {
      pausedWords: 'Writing to Shopify PAUSED from the Diagnostics page',
      resumedWords: 'Writing to Shopify resumed from the Diagnostics page',
    });

    // The test filter of the write path (PLAN, stage 3, acceptance): a price
    // of 0 is refused. An error in a change.value filter is a refusal, which
    // the edit API answers 422 in these words (HOOKS, section 1; I-087).
    api.addFilter('change.value', (value, ctx, {field} = {}) => {
      if (field === 'price' && ZERO.test(String(value))) throw new Error(t('diagnostics.price_zero_refused'));
      return value;
    });

    // Proof that action listeners reach an extension, and a useful trace of
    // when a shop was set up.
    api.addAction('shop.installed', async (ctx) => {
      api.log.info('Shop installed', {shopId: ctx?.shop?.id ?? null});
    });
  },
};
