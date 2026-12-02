// Origin: sbe-reference/new-wolf-site/start.js (ADAPT, as the framework)
//
// The donor's section order is kept, because it encodes real ordering
// constraints: environment, configuration, Nunjucks, body parsers, compression,
// static files with a dev/prod cache policy, middleware, extension routes, core
// routes, 404 last (SOURCES, section 3.1).
//
// What is not carried over, all of it public-site machinery: host policy, the
// www and trailing-slash redirects, moved pages, locale prefixes, visit
// logging, maintenance mode, and the inlined critical CSS (SOURCES 3.2, D-030).
//
// Converted to ESM, and with no globals: the donor assigned siteOptions and
// every helper onto `global`, which CLAUDE.md forbids. Configuration, hooks and
// the logger are built here and passed explicitly to whatever needs them.
//
// One ordering point that is ours rather than the donor's: the webhook route is
// mounted BEFORE express.json(). Webhook HMAC is computed over the raw bytes,
// and a JSON parser that has already consumed and re-serialised the body
// destroys them (DECISIONS S-08).

import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {fileURLToPath, pathToFileURL} from 'node:url';

import express from 'express';
import compression from 'compression';
import nunjucks from 'nunjucks';

import {getConfig} from './config.js';
import {getLogger} from './core/log.js';
import {Hooks} from './core/hooks.js';
import {getBusinessConfig, billingEnabled} from './core/points/business.js';
import {loadCoreTools} from './core/tools/registry.js';
import {registerShutdown} from './core/shutdown.js';
import {closePools} from './core/db/pool.js';
import {assertDatabaseServers} from './core/db/server-checks.js';
import {closeRedis, getProducerClient} from './core/redis.js';
import {personRegistrar} from './core/access/people.js';
import {closeQueues} from './core/queue.js';
import {getShopifyApi} from './connectors/shopify/api.js';
import {createAuth} from './connectors/shopify/auth.js';
import {createGraphqlClient} from './connectors/shopify/graphql.js';
import {createPartnerClient} from './connectors/shopify/partner.js';
import {createPartnerLimiter} from './connectors/shopify/partner-limit.js';
import {createPlanCheck} from './core/points/plan-check.js';
import {requestMoment} from './core/db/points.js';
import {cspMiddleware} from './http/middleware/csp.js';
import {sessionMiddleware} from './http/middleware/session.js';
import {pagesRouter} from './http/routes/pages.js';
import {clientDirs, clientVersionHeader, clientVersionKeeper} from './http/client-version.js';
import {apiSystemRouter} from './http/routes/api-system.js';
import {apiProductsRouter} from './http/routes/api-products.js';
import {apiPrefsRouter} from './http/routes/api-prefs.js';
import {apiChangesRouter} from './http/routes/api-changes.js';
import {apiToolsRouter} from './http/routes/api-tools.js';
import {apiOperationsRouter} from './http/routes/api-operations.js';
import {apiAccessRouter} from './http/routes/api-access.js';
import {apiPointsRouter} from './http/routes/api-points.js';
import {apiEventsRouter} from './http/routes/api-events.js';
import {extRouter} from './http/routes/ext.js';
import {loadExtensions} from './core/extensions/loader.js';
import {registerSyncTriggers} from './workers/sync.js';
import {webhookRouter} from './http/routes/webhooks.js';
import {rootRedirect} from './http/routes/root.js';
import {t} from './core/i18n.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

// `register` - the person of a request registered by an online exchange
// (core/access/people.js, personRegistrar); main() hands it in. Without it -
// the tests that build the whole app - nobody is registered. `planCheck` - the
// direct check of a shop's plan (stage 7, step 4b; core/points/plan-check.js);
// without it no plan is checked and the last copy holds.
export function createApp({config, log, hooks, auth, registry = null, register = null, planCheck = null}) {
  const app = express();

  // ─── App settings ───────────────────────────────────────────────────────────
  // One proxy hop in production (nginx); in dev the Shopify CLI tunnel.
  app.set('trust proxy', 1);
  app.set('view engine', 'html');
  app.disable('x-powered-by');

  // ─── Nunjucks ───────────────────────────────────────────────────────────────
  // Two search paths: core templates, and the ext directory so an extension can
  // keep its page next to its code and refer to it as
  // "<slug>/views/page.html". Extension templates still extend layout.html, so
  // they get navigation, App Bridge and the client state for free.
  const env = nunjucks.configure([path.join(ROOT, 'views'), path.join(ROOT, 'ext')], {
    autoescape: true,
    express: app,
    noCache: !config.isProduction,
  });

  env.addGlobal('appVersion', process.env.npm_package_version ?? '0.1.0');

  // Safer than the built-in dump filter for embedding in a <script>: a string
  // containing "</script>" would otherwise close the tag early, which is how a
  // product title becomes script injection.
  env.addFilter('json', (value) =>
    JSON.stringify(value ?? null)
      .replace(/</g, '\\u003c')
      .replace(/>/g, '\\u003e')
      .replace(/&/g, '\\u0026')
  );

  // ─── Framing policy, before anything that can answer ────────────────────────
  // Mounted first on purpose. Every response that a browser might frame has to
  // carry the header, including ones written by middleware further down that
  // knows nothing about framing: a static file, the root redirect, a 404, an
  // error page. Scoping this to /app was what let a request to /app without a
  // ?shop parameter answer with a policy that refused to be framed at all.
  app.use(cspMiddleware());

  // ─── Webhooks: before any JSON parsing ──────────────────────────────────────
  app.use('/webhooks', webhookRouter({config, log}));

  // ─── Body parsers ───────────────────────────────────────────────────────────
  app.use(express.json({limit: '1mb'}));

  // ─── Compression ────────────────────────────────────────────────────────────
  app.use(compression());

  // ─── Static files ───────────────────────────────────────────────────────────
  // Same two-branch policy as the donor: cache hard in production, not at all
  // in development, where a stale asset costs more time than it saves.
  //
  // redirect: false matters more than it looks. public/ contains an `app`
  // directory (the browser modules), and the page router is mounted at /app.
  // With the default setting, a request for /app finds that directory and gets
  // a 301 to /app/ from serve-static - an extra round trip on every single app
  // load, answered with serve-static's own `default-src 'none'` instead of our
  // frame-ancestors header, because it never reaches the CSP middleware. Worse,
  // an index.html dropped into public/app/ would shadow the real page
  // completely. With redirect off, a directory request falls through to the
  // routes below, where it belongs.
  const staticOptions = config.isProduction
    ? {
      maxAge: '1y',
      immutable: true,
      redirect: false,
      setHeaders: (res, filePath) => {
        if (/\.(jpg|jpeg|png|webp|gif|svg|ico|woff2)$/i.test(filePath)) {
          res.setHeader('Cache-Control', 'public, max-age=2592000');
        }
      },
    }
    : {
      maxAge: 0,
      etag: false,
      lastModified: false,
      redirect: false,
      setHeaders: (res) => res.setHeader('Cache-Control', 'no-store'),
    };

  app.use(express.static(path.join(ROOT, 'public'), staticOptions));

  // ─── Extension assets ───────────────────────────────────────────────────────
  // /ext-assets/<slug>/... serves ext/<slug>/ui/ and nothing else: an extension
  // can publish only what it put in its own ui directory, never its index.js,
  // its manifest or its migrations (HOOKS_AND_EXTENSIONS, section 3).
  for (const {manifest} of registry?.extensions ?? []) {
    app.use(
      `/ext-assets/${manifest.slug}`,
      express.static(path.join(manifest.dir, 'ui'), {
        maxAge: config.isProduction ? '1y' : 0,
        redirect: false,
        setHeaders: (res) => {
          if (!config.isProduction) res.setHeader('Cache-Control', 'no-store');
        },
      })
    );
  }

  // ─── Health, before anything that needs a shop ──────────────────────────────
  app.get('/health', (req, res) => res.json({ok: true, env: config.env}));

  // ─── API ────────────────────────────────────────────────────────────────────
  // Every /api/* request is authenticated, and its person registered by an
  // online exchange at most once an hour (stage 6, step 2; D-115 item3) - when
  // `register` is given. The status route additionally tolerates a shop that
  // has no database yet, because reaching it is what creates one (see
  // routes/api-system.js).
  const session = (options = {}) => sessionMiddleware({config, auth, log, register, ...options});

  // The client's version (stage 9, step 6): in every /api answer, and in the
  // page (routes/pages.js), so a tab older than the server is asked to reload.
  const clientVersion = clientVersionKeeper({
    root: ROOT,
    dirs: clientDirs(ROOT, (registry?.extensions ?? []).map(({manifest}) => manifest.dir)),
    production: config.isProduction,
  });
  app.use('/api', clientVersionHeader(clientVersion));

  app.use(
    '/api/system',
    session({allowMissingShop: true}),
    apiSystemRouter({config, auth, log, planCheck})
  );

  // The product table (stage 2): the list and a product's variants from the
  // mirror, and each staff member's column layout. Both need a shop with a
  // database, so no allowMissingShop: without one they answer 409.
  app.use('/api/products', session(), apiProductsRouter({config, hooks, log}));
  app.use('/api/prefs', session(), apiPrefsRouter({hooks, log}));

  // Inline edits (stage 3): an edit into the journal and the write queue, the
  // status of edits for the page's poll, the two ways out of a conflict. The
  // write to Shopify is the worker's.
  app.use('/api/changes', session(), apiChangesRouter({config, hooks, log, planCheck}));

  // The tool registry, with what the person may do with each tool (stage 5,
  // step 1): the panel's way into the one check of access (D-089, §2.5).
  app.use('/api/tools', session(), apiToolsRouter({config, hooks, log}));

  // A mass operation: the preview freezes the selection into the author's
  // draft, the confirmation checks its number (stage 5, step 2; D-095). Before
  // the confirmation starts it, the person is exchanged for anew (D-115 item3).
  app.use('/api/operations', session(), apiOperationsRouter({config, hooks, log, registerPerson: register, planCheck}));

  // Who may use which tool (stage 6, step 4): the tool access.manage - the
  // people, their rights, the journal of changes.
  app.use('/api/access', session(), apiAccessRouter({config, hooks, log}));

  // The shop's points and plan (stage 7, step 5): the figures, what comes
  // next, the address of the page of plans; the history for the owner.
  app.use('/api/points', session(), apiPointsRouter({config, hooks, log, planCheck}));

  // The inbox (stage 8, step 1): what the tools and the platform tell the
  // shop's staff, and their reactions.
  app.use('/api/events', session(), apiEventsRouter({config, hooks, log}));

  // Extension routes, mounted before the core catch-all below so an extension
  // can add an endpoint without touching this file. They sit behind the same
  // session middleware, so an extension never handles authentication itself,
  // and behind the enablement check, so a shop that has not switched the
  // extension on cannot reach it.
  if (registry && registry.routes.length > 0) {
    app.use('/api/ext', session(), extRouter({config, registry, log}));
  }

  // Anything else under /api that has not been mounted above still has to pass
  // the session check before it can 404, so an unauthenticated probe cannot map
  // out which routes exist.
  app.use('/api', session(), (req, res) => {
    res.status(404).json({error: 'not_found'});
  });

  // ─── Pages ──────────────────────────────────────────────────────────────────
  // The framing policy is already set, globally, above.
  app.use('/app', pagesRouter({config, hooks, log, registry, clientVersion}).router);

  // ─── Root ───────────────────────────────────────────────────────────────────
  // Shopify opens the app at its application URL, which is the tunnel root in
  // development and the site root in production - not /app. So the root has to
  // lead somewhere.
  //
  // A redirect here rather than an application_url with a /app path
  // (DECISIONS D-036): in dev the CLI points the app URL at the tunnel root on
  // every run, so a path written in the toml would not survive, and dev and
  // production would end up configured differently.
  app.get('/', rootRedirect());

  // ─── 404, last ──────────────────────────────────────────────────────────────
  // Fixed text only. Nothing from the request - not the path, not the query,
  // not a header - is reflected back. An embedded app is opened with an ID
  // token in the URL, and echoing the URL into an error page would put a live
  // credential on screen and into whatever captures that page.
  app.use((req, res) => {
    if (req.path.startsWith('/api/')) {
      res.status(404).json({error: 'not_found'});
      return;
    }
    res.status(404).type('text/plain').send(t('errors.not_found'));
  });

  // ─── Errors ─────────────────────────────────────────────────────────────────
  // Four arguments: Express identifies an error handler by arity.
  //
  // The client gets a code and a short error id and nothing else. The id is the
  // only link between what the user saw and what the log holds, which is what
  // makes a fixed, detail-free response practical to support.
  app.use((error, req, res, _next) => {
    const errorId = randomBytes(6).toString('hex');

    // A malformed JSON body is the client's mistake, not ours, and express.json
    // puts the offending body on the error. It is answered as 400 and the error
    // object is deliberately NOT passed to the logger's data field.
    if (error?.type === 'entity.parse.failed') {
      log.warn('Malformed JSON body', {path: req.path, errorId});
      if (!res.headersSent) res.status(400).json({error: 'invalid_json', errorId});
      return;
    }

    log.error('Unhandled request error', {path: req.path, errorId, error});
    if (res.headersSent) return;
    res.status(500).json({error: 'internal_error', errorId});
  });

  return app;
}

async function main() {
  // Configuration first, so a missing variable fails here with a list of what
  // to fix rather than somewhere deep in a request an hour from now.
  const config = getConfig();
  // Named: the log file is logs/web-<day>.log (D-076).
  const log = getLogger(config, {processName: 'web'});

  // The settings of the service's owner (config/business.json, AUTOPILOT §4):
  // a wrong value stops the start with words naming the key, as a wrong .env
  // does - not a service running on a mistyped number of points.
  const business = getBusinessConfig({tools: loadCoreTools()});
  log.info('Business settings read', {plans: Object.keys(business.plans.handles), default: business.plans.default});

  // The database server has to take this code's transactions: a binary log in
  // the STATEMENT format would refuse every edit (DECISIONS D-072). Checked
  // before anything else; without it the process does not start.
  await assertDatabaseServers(config, {log});

  const hooks = new Hooks({log});
  const shopify = getShopifyApi(config, log);
  const auth = createAuth({config, log, shopify, hooks});

  // Extensions register once, here, before any route is mounted: their filters
  // and their routes have to exist by the time the first request arrives.
  // Core listeners first, extensions second, so an extension listening to the
  // same event sees the core one has already run.
  //
  // This is what starts a full sync when a shop becomes active. It lives in
  // the web process because that is where a shop becomes active: with no
  // "app installed" webhook to hear (S-31), the first authenticated request is
  // the event (D-047). With the client, installation also reads the shop's
  // currency for the product table (D-060).
  const client = createGraphqlClient({config, log, auth});
  registerSyncTriggers({config, hooks, log, client});

  // The direct check of a shop's plan (stage 7, step 4b): the Partner API,
  // its one limiter shared with the worker, and the Admin API for the app's id.
  // BILLING - off in the open edition (D-129): no plan is ever asked of
  // Shopify - no check is made, the routes get none (null) and step aside.
  const planCheck = !billingEnabled() ? null : createPlanCheck({
    config,
    log,
    client,
    redis: getProducerClient(config),
    partner: createPartnerClient({
      config,
      limiter: createPartnerLimiter({config, redis: getProducerClient(config)}),
      moment: () => requestMoment(config),
    }),
  });
  log.info('Billing', {enabled: billingEnabled(), partnerApi: planCheck?.configured ?? false});

  const registry = await loadExtensions({config, log, hooks});

  // The people of the shops (stage 6, step 2): who opened the app, from the
  // online exchange, at least once an hour and before every mass operation.
  const register = personRegistrar({config, auth, redis: getProducerClient(config), log});

  const app = createApp({config, log, hooks, auth, registry, register, planCheck});

  const server = app.listen(config.port, () => {
    log.info(`Web process listening on port ${config.port}`, {
      env: config.env,
      apiVersion: config.shopify.apiVersion,
      accessRights: config.access.mode,
    });
    // An emergency rollback, never a mode to run in (D-114 item4): said loudly.
    if (config.access.mode === 'open') log.warn('ACCESS_RIGHTS=open: every staff member may use every tool');
  });

  registerShutdown({
    log,
    tasks: {
      server: () => new Promise((resolve) => server.close(resolve)),
      queues: closeQueues,
      database: closePools,
      redis: closeRedis,
    },
  });
}

// pathToFileURL, not string concatenation: on Windows import.meta.url is
// file:///D:/... with three slashes, and a hand-built file://D:/... never
// matches - the process would start and immediately exit having done nothing.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    // A wrong config/business.json is the owner's to fix: its words, not a stack.
    process.stderr.write(`${error.name === 'BusinessConfigError' ? error.message : (error.stack ?? error.message)}\n`);
    process.exit(1);
  });
}
