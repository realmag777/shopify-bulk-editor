// GET /api/system/status
//
// Small on purpose at stage 0, and load-bearing: this is where installation
// actually happens.
//
// A document request to /app arrives with no Authorization header, so the
// server cannot identify the shop from it without trusting a query parameter.
// This request does carry one, verified by the session middleware, which means
// it holds exactly what token exchange needs. So the first call from a freshly
// installed shop performs the install - shop row, token, database, migrations -
// and every later call is a plain read.
//
// It is also the repair path for needs_reauth: a staff member opening the app
// supplies a fresh ID token, installOrRefreshShop exchanges it, and the flag
// clears without anyone being asked to do anything (D-033, requirement 4).
//
// It is also one of the two triggers of the reconciliation (ARCHITECTURE,
// section 7): opening the app queues one if the last run is more than an hour
// old. The other is the worker's hourly tick.
//
// And it notes when the app was opened, by the token's own iat (Q-025, D-086):
// the webhook worker judges a late app/uninstalled by it.
//
// GET /api/system/sync and POST /api/system/sync are the sync status and the
// "run a full sync" button of stage 1 (PLAN, stage 1, tasks 4 and 7). The
// button lives on Diagnostics, a development-only page, so POST is mounted in
// development only: elsewhere any staff member could queue full syncs with no
// check at all (Q-055, D-114). A merchant's "sync again" would be a tool.
//
// Rights (stage 6, step 3): /status needs none - it is how the app opens for
// anyone, and installs it. The sync status is catalog.view at read. The
// development-only actions of Diagnostics ask for everything - the owner, or
// the main checkbox in force (plan of stage 6, the table of tools).

import express from 'express';

import * as coreRepo from '../../core/db/core-repo.js';
import {NeedsReauthError, TokenRefreshUnavailableError} from '../../connectors/shopify/auth.js';
import {queueReconcileIfDue, readSyncStatus, requestFullSync} from '../../workers/sync.js';
import {ALL_TOOLS} from '../../core/access/check.js';
import {CORE_TOOLS} from '../../core/tools/registry.js';
import {requireTool} from '../middleware/access.js';
import {getBusinessConfig} from '../../core/points/business.js';
import {checkPlanQuietly} from '../../core/points/plan-check.js';

// What an online token exchange said about a person, as signs only (stage 6,
// step 1; D-114): which fields came, whether the session token's `sub` is the
// person's id, whether there is an address and whether it is verified, owner
// and collaborator, whether a name and a locale came, the scopes this person's
// permissions allow, how long the token would live. Never the address, the
// names, the id or the token: what goes to the journal goes to git.
export function onlineSigns({user = null, scope = null, expiresIn = null} = {}, sub = null) {
  return {
    fields: user ? Object.keys(user).sort() : [],
    subMatchesId: Boolean(user && sub !== null && sub !== undefined && String(user.id) === String(sub)),
    hasEmail: Boolean(user?.email),
    emailVerified: user?.email_verified === true,
    accountOwner: user?.account_owner === true,
    collaborator: user?.collaborator === true,
    hasName: Boolean(user?.first_name || user?.last_name),
    hasLocale: Boolean(user?.locale),
    scope: String(scope ?? '').split(',').map((s) => s.trim()).filter(Boolean).sort(),
    expiresIn: expiresIn === null || expiresIn === undefined || !Number.isFinite(Number(expiresIn)) ? null : Number(expiresIn),
  };
}

// `planCheck` (stage 7, step 4b) - the direct check of a shop's plan: on
// opening, when the copy is old, and on the return from the page of plans.
export function apiSystemRouter({
  config,
  auth,
  log,
  planCheck = null,
  repo = coreRepo,
  reconcileIfDue = queueReconcileIfDue,
  syncStatus = readSyncStatus,
  startFullSync = requestFullSync,
}) {
  const router = express.Router();
  const viewing = requireTool(CORE_TOOLS.VIEW, 'read', {config, log});
  const everything = requireTool(ALL_TOOLS, 'read+write', {config, log});

  router.get('/status', async (req, res, next) => {
    try {
      const {shopDomain, token} = req.session;

      let shop = req.ctx
        ? await repo.findShopById(config, req.ctx.shop.id)
        : null;

      // Any shop that is not active goes through installation - in
      // particular one reinstalled after an uninstall: its database was kept,
      // so a check on the database alone let it through as if nothing had
      // happened, and it stayed `uninstalled`, tokenless, with product
      // webhooks ignored and no full sync (D-047). Found before the stage 1
      // reinstall check, I-065.
      const needsInstall =
        !shop ||
        !shop.db_name ||
        shop.status !== 'active' ||
        shop.auth_state === 'needs_reauth';

      if (needsInstall) {
        shop = await auth.installOrRefreshShop({shopDomain, sessionToken: token});
      }

      // Q-025, option 2 (D-086): the app was opened with a token Shopify issued
      // at `iat`. A removed app cannot be opened, so an app/uninstalled
      // triggered before this moment belongs to an installation that has since
      // begun again, and the webhook worker leaves it alone. Failing to note it
      // is logged, not thrown: the page does not depend on it.
      const issuedAt = Number(req.session.payload?.iat);
      if (shop?.id && Number.isFinite(issuedAt)) {
        try {
          await repo.noteIdTokenIssued(config, shop.id, new Date(issuedAt * 1000));
        } catch (error) {
          log.warn('Could not note when the app was opened', {shopId: shop.id, error});
        }
      }

      // Only for a shop that already had a context: a first install queues a
      // full sync of its own (D-047). Failing to queue is logged, not thrown -
      // the page does not depend on it, and the hourly tick gets there anyway.
      if (req.ctx && shop.status === 'active') {
        try {
          await reconcileIfDue(config, req.ctx);
        } catch (error) {
          log.warn('Could not queue a reconciliation on app open', {shopId: shop.id, error});
        }
      }

      // The shop's plan asked of Shopify on opening when the copy is older
      // than plan_check.copy_max_age_minutes (D-124 item3; stage 7, step 4b).
      // Not waited for: the page opens with the last copy, and the requests
      // after it see the new one. Failing is logged, not thrown.
      if (req.ctx && shop.status === 'active' && planCheck) {
        try {
          if (await req.ctx.points.planStale(getBusinessConfig().planCheck.copyMaxAgeMinutes)) {
            checkPlanQuietly(planCheck, req.ctx, {via: 'open', priority: 'medium'});
          }
        } catch (error) {
          log.warn('Could not check the plan on app open', {shopId: shop.id, error});
        }
      }

      res.json({
        shop: {
          id: shop.id,
          domain: shop.shop_domain,
          status: shop.status,
          authState: shop.auth_state,
          dbName: shop.db_name,
          installedAt: shop.installed_at,
        },
        api: {version: config.shopify.apiVersion},
      });
    } catch (error) {
      log.error('Status request failed', {error});
      next(error);
    }
  });

  // This router is mounted with allowMissingShop, for the sake of /status. The
  // sync routes need a shop with a database, and say so the same way the rest
  // of /api does.
  function requireShop(req, res) {
    if (req.ctx) return true;
    res.status(409).json({error: 'shop_not_ready'});
    return false;
  }

  // The return from the page of plans (stage 7, step 4b; D-124 item3): the
  // plan asked of Shopify at once, whatever the copy's age - its plan_handle
  // is never read (D-125). At the highest priority of the limiter, so at most
  // one attempt a minute a shop, failed ones too (plan-check.js,
  // ATTEMPT_GAP_MS; R-129): a page that asks again and again must not take the
  // Partner API's slots from every other shop's confirmations. Whoever may
  // read the catalogue, as the sync status: the store owner, who chooses the
  // plan, always may.
  // {checked, failure?, plan: {handle, status} | null} - the copy after it.
  router.post('/plan/check', viewing, async (req, res, next) => {
    if (!requireShop(req, res)) return;
    try {
      const result = await checkPlanQuietly(planCheck, req.ctx, {via: 'return', priority: 'high'});
      const copy = await req.ctx.points.plan();
      res.json({
        checked: result.checked,
        ...(result.checked ? {} : {failure: result.failure}),
        plan: copy ? {handle: copy.handle, status: copy.status} : null,
      });
    } catch (error) {
      next(error);
    }
  });

  // What the interface shows about syncing: the last full sync and its
  // progress, a queued one, the reconciliation, the notices of D-046 and D-047,
  // and the measured cost of recent runs. Polled while a sync is running.
  router.get('/sync', viewing, async (req, res, next) => {
    if (!requireShop(req, res)) return;
    try {
      res.json(await syncStatus(config, req.ctx));
    } catch (error) {
      next(error);
    }
  });

  // Queues a full sync. One per shop at a time: pressing again while one is
  // queued or running changes nothing, and the answer says which it was.
  // For the owner, in production too (D-131; was development only, Q-055):
  // the button on Home and on Diagnostics.
  router.post('/sync', everything, async (req, res, next) => {
    if (!requireShop(req, res)) return;
    try {
      const result = await startFullSync(config, req.ctx, {reason: 'manual'});
      log.info('Full sync requested from the interface', {
        shopId: req.ctx.shop.id,
        userId: req.ctx.userId,
        queued: result.queued,
        jobId: result.jobId,
      });
      res.status(result.queued ? 202 : 200).json(result);
    } catch (error) {
      next(error);
    }
  });

  // Stage 6, step 1 (D-114): the live check of the online exchange, development
  // only, from two buttons on Diagnostics. The first exchanges the ID token of
  // whoever pressed it and answers with signs only. The second renews the
  // shop's offline token by its refresh token, the product's own path
  // (forceRefresh) - the question being whether the online exchange retired it.
  if (config.isDevelopment) {
    router.post('/online-probe', everything, async (req, res, next) => {
      if (!requireShop(req, res)) return;
      try {
        const answer = await auth.exchangeOnline(req.ctx.shop.id, req.session.shopDomain, req.session.token);
        const signs = onlineSigns(answer, req.session.payload?.sub ?? null);
        log.info('Online exchange probe', {shopId: req.ctx.shop.id, ...signs});
        res.json(signs);
      } catch (error) {
        const status = error?.response?.code ?? null;
        log.warn('Online exchange probe failed', {shopId: req.ctx.shop.id, status, kind: error?.name ?? null});
        if (status === null) return next(error);
        res.status(502).json({error: 'online_exchange_failed', status});
      }
    });

    router.post('/refresh-probe', everything, async (req, res, next) => {
      if (!requireShop(req, res)) return;
      try {
        // The token it returns is let go at once: the answer says only whether
        // Shopify renewed it.
        await auth.forceRefresh(req.ctx.shop.id);
        log.info('Offline token refresh probe', {shopId: req.ctx.shop.id, refreshed: true});
        res.json({refreshed: true});
      } catch (error) {
        // Refused: Shopify no longer takes the refresh token - the shop is
        // flagged needs_reauth, and opening the app exchanges a new one.
        // Unavailable: a passing failure, tried again later (D-062).
        const reason = error instanceof NeedsReauthError ? 'refused' : error instanceof TokenRefreshUnavailableError ? 'unavailable' : null;
        log.warn('Offline token refresh probe failed', {shopId: req.ctx.shop.id, reason, kind: error?.name ?? null});
        if (reason === null) return next(error);
        res.json({refreshed: false, reason});
      }
    });
  }

  return router;
}
