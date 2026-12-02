// Page routes.
//
// Origin, in shape: sbe-reference/new-wolf-site/controllers/*.js (ADAPT) -
// a module exporting register() that mounts its own routes, which is also how
// extensions add pages.
//
// Pages are documents: they carry no Authorization header and therefore
// identify nothing. They render the shell - layout, navigation, App Bridge -
// and the data arrives over /api/*, where a verified ID token says which shop
// is asking.
//
// One consequence worth stating, because it is a real limit rather than an
// oversight: a document request has no shop context, so the menu and the list
// of client modules can only include extensions that are on for everyone
// (core, and dev_only in development). An optional extension's page renders,
// but its API answers 404 for a shop that has not enabled it, which is the
// conservative direction. When stage 2 needs per-shop menus, the shop will come
// from the client after App Bridge has produced a token.

import express from 'express';

import {t, getStrings} from '../../core/i18n.js';
import {billingEnabled} from '../../core/points/business.js';

// Core menu. Settings is not a page yet, so it is not listed - a menu entry
// that leads to a 404 is worse than none.
// Each entry names the tool its page needs, if any: the page hides what the
// person may not use (public/app/nav.js; stage 6, step 4) - 'catalog.*' for
// any tool of the catalogue.
function coreNavItems() {
  return [
    {path: '/app', label: t('nav.home'), priority: 10},
    {path: '/app/products', label: t('nav.products'), priority: 20, tool: 'catalog.view'},
    {path: '/app/operations', label: t('nav.operations'), priority: 30, tool: 'catalog.*'},
    {path: '/app/inbox', label: t('nav.inbox'), priority: 35, tool: 'inbox.events'},
    {path: '/app/access', label: t('nav.access'), priority: 40, tool: 'access.manage'},
  ];
}

// On every page: the bar of the running operations and the panel of an
// operation's details (D-097) - the sidebar's own stylesheet, the icon font of
// its close button, and the app's operations.css, last. Not base.css: it
// restyles plain elements, and the pages without the table are not made for it
// (I-077).
export const OPERATION_STYLES = Object.freeze([
  '/ui/css/lib/sidebar.css',
  '/ui/css/vendor/fontello.css',
  '/css/operations.css',
]);

// A page's own stylesheets, then those of the operations, each once.
export function pageStyles(own = []) {
  return [...new Set([...own, ...OPERATION_STYLES])];
}

// The stylesheets of the UI library (public/ui), in the order the plugin
// loaded them, its theme last (SOURCES 2.3). Only pages built on the library
// get them: base.css restyles plain elements - body, links, inputs - and the
// other pages are not made for it (I-077).
export const UI_STYLES = Object.freeze([
  '/ui/css/lib/sidebar.css',
  '/ui/css/vendor/fontello.css',
  '/ui/css/vendor/growls.css',
  '/ui/css/base.css',
  '/ui/css/mobile.css',
  '/ui/css/theme.css',
]);

export function pagesRouter({config, hooks, log, registry = null, clientVersion = () => null}) {
  const router = express.Router();

  async function clientState(req, extra = {}) {
    return {
      apiVersion: config.shopify.apiVersion,
      // The client this page is loaded with (stage 9, step 6): api.js holds
      // every /api answer's version against it.
      clientVersion: clientVersion(),
      lang: getStrings(),
      // Filtered on the server, so a module that reaches the browser is one
      // this shop may run. ext-loader.js imports each and calls its init().
      extensions: registry ? await registry.enabledFor(null) : [],
      ...extra,
    };
  }

  async function renderPage(req, res, template, locals = {}) {
    const navItems = await hooks.applyFilters('nav.items', coreNavItems(), null, {req});

    res.render(template, {
      appName: t('app.name'),
      shopifyApiKey: config.shopify.apiKey,
      navItems: [...navItems].sort((a, b) => (a.priority ?? 10) - (b.priority ?? 10)),
      activePath: req.baseUrl + req.path,
      clientState: await clientState(req, locals.clientState),
      t,
      // BILLING - off in the open edition (D-129): the pages say nothing of points.
      billing: billingEnabled(),
      ...locals,
      extraStyles: pageStyles(locals.extraStyles),
    });
  }

  router.get('/', (req, res, next) => {
    // The menu's word, as the other pages: the page opens with the welcome
    // now, the installation's facts below it (stage 9, step 5; R-235 d).
    renderPage(req, res, 'pages/home.html', {pageTitle: t('nav.home')}).catch(next);
  });

  // The product table. The document is only the shell; the rows come from
  // /api/products, asked with the ID token (see views/pages/products.html).
  // products.css comes last: the page's own layout over the library's - the
  // full width of the frame, the alignment of the columns (I-079).
  router.get('/products', (req, res, next) => {
    renderPage(req, res, 'pages/products.html', {
      pageTitle: t('products.title'),
      pageClass: 'sbe-page-products',
      extraStyles: [...UI_STYLES, '/css/products.css'],
    }).catch(next);
  });

  // The history of the shop's operations (D-097 item 5). A shell again: the rows
  // come from /api/operations, asked by /app/operations.js.
  router.get('/operations', (req, res, next) => {
    renderPage(req, res, 'pages/operations.html', {
      pageTitle: t('operations.title'),
      pageClass: 'sbe-page-operations',
    }).catch(next);
  });

  // The inbox (stage 8, step 2): a shell again, the events come from
  // /api/events, asked by /app/inbox.js.
  router.get('/inbox', (req, res, next) => {
    renderPage(req, res, 'pages/inbox.html', {
      pageTitle: t('inbox.title'),
      pageClass: 'sbe-page-inbox',
      extraStyles: ['/css/inbox.css'],
    }).catch(next);
  });

  // Who may use which tool (stage 6, step 4): a shell again, the people and
  // their rights come from /api/access, asked by /app/access.js.
  router.get('/access', (req, res, next) => {
    renderPage(req, res, 'pages/access.html', {
      pageTitle: t('access.title'),
      pageClass: 'sbe-page-access',
      extraStyles: ['/css/access.css'],
    }).catch(next);
  });

  // Extension pages at /app/ext/<slug><path>. The template name is resolved
  // against the ext directory, which is a Nunjucks search path, so an extension
  // keeps its page next to its code.
  for (const page of registry?.pages ?? []) {
    const routePath = `/ext/${page.slug}${page.path === '/' ? '' : page.path}`;
    const template = `${page.slug}/${page.template}`;

    router.get(routePath, (req, res, next) => {
      renderPage(req, res, template, {
        pageTitle: page.navItem?.label ?? page.slug,
        ext: {slug: page.slug},
      }).catch(next);
    });

    log.debug(`Extension page mounted: /app${routePath}`, {ext: page.slug, template});
  }

  return {router, renderPage, coreNavItems};
}
