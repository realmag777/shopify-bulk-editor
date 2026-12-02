// Origin: sbe-reference/botoscope-engine/classes/extensions.js (REFERENCE) and
// sbe-reference/new-wolf-site/custom/index.js -> register(app) (REFERENCE)
//
// Only the ideas are taken: a list of extensions discovered on disk, each
// registering itself through one entry point. Three things the donors did are
// deliberately not repeated (SOURCES, section 1):
//
// * The Botoscope loader used eval() to bring an extension in. Here it is a
//   dynamic import(), which gives real module semantics and real stack traces.
//
// * It required `pm2 restart` for an extension to become active for a user.
//   That is unacceptable for a hosted service: restarting the process for one
//   merchant interrupts every other merchant. Instead every callback is wrapped
//   with an enablement check, so switching an extension on or off for one shop
//   takes effect on the next request, with no restart at all.
//
// * Its enabled list was global. Here it is per shop, read from that shop's
//   options table.
//
// Registration happens once per process at startup. A callback then decides,
// per invocation, whether it applies to the shop in the context it was handed.
//
// When there is no context - a page render, which is a document request that
// identifies no shop - only implicitly enabled extensions run. That is the
// conservative direction: an optional extension is left out rather than shown
// to a shop that never enabled it.

import {readdir, readFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

import {
  EXT_DIR,
  isImplicitlyEnabled,
  migrateExtension,
  loadExtensionManifests,
} from '../db/migrate.js';
import {mergeStrings} from '../i18n.js';

export const OPTION_ENABLED = 'extensions.enabled';

// Reading the options row on every hook invocation would put a query in front
// of every filter. The answer is stable for the life of a context - a request
// or a job - so it is cached against that context and thrown away with it.
const enabledCache = new WeakMap();

async function enabledSlugsFor(ctx) {
  const cached = enabledCache.get(ctx);
  if (cached) return cached;

  const promise = ctx.repo.options
    .get(OPTION_ENABLED, [])
    .then((value) => new Set(Array.isArray(value) ? value : []))
    .catch(() => new Set());

  enabledCache.set(ctx, promise);
  return promise;
}

export async function isEnabledFor(manifest, ctx, config) {
  if (isImplicitlyEnabled(manifest, config)) return true;

  // dev_only never runs outside development, whatever the options row says.
  if (manifest.dev_only === true && !config.isDevelopment) return false;

  // No shop in hand: run only what is on for everyone.
  if (!ctx?.repo) return false;

  return (await enabledSlugsFor(ctx)).has(manifest.slug);
}

// ─── Registry ─────────────────────────────────────────────────────────────────

export class ExtensionRegistry {
  constructor({config, log, hooks}) {
    this.config = config;
    this.log = log;
    this.hooks = hooks;
    this.extensions = [];
    this.routes = [];
    this.pages = [];
  }

  get loaded() {
    return this.extensions.map(({manifest}) => ({
      slug: manifest.slug,
      name: manifest.name ?? manifest.slug,
      version: manifest.version ?? '0.0.0',
      core: manifest.core === true,
      devOnly: manifest.dev_only === true,
    }));
  }

  // Which extensions apply to this shop, with their client modules. The page
  // hands this to ext-loader.js in the browser.
  async enabledFor(ctx) {
    const out = [];
    for (const {manifest} of this.extensions) {
      if (await isEnabledFor(manifest, ctx, this.config)) {
        out.push({
          slug: manifest.slug,
          name: manifest.name ?? manifest.slug,
          ui: manifest.ui === false ? null : `/ext-assets/${manifest.slug}/app.js`,
        });
      }
    }
    return out;
  }
}

// The object an extension's register() receives.
export function createApi(registry, manifest) {
  const {config, log, hooks} = registry;
  const slug = manifest.slug;
  const extLog = log.child({ext: slug});

  // Every filter and action goes through here. The check is per invocation,
  // not per registration, which is what removes the restart.
  const gate = (fn, passthrough) => async (...args) => {
    // applyFilters passes (value, ctx, ...); doAction passes (ctx, ...).
    const ctx = passthrough ? args[1] : args[0];

    if (!(await isEnabledFor(manifest, ctx, config))) {
      // A filter must hand the value on untouched; an action just does nothing.
      return passthrough ? args[0] : undefined;
    }

    return fn(...args);
  };

  return {
    addFilter(name, fn, priority = 10) {
      hooks.addFilter(name, gate(fn, true), priority, slug);
    },

    addAction(name, fn, priority = 10) {
      hooks.addAction(name, gate(fn, false), priority, slug);
    },

    // Mounted at /api/ext/<slug><path>, behind the session middleware. An
    // extension never has to think about authentication.
    addRoute(method, routePath, handler) {
      registry.routes.push({
        slug,
        method: method.toLowerCase(),
        path: routePath,
        handler,
        manifest,
      });
    },

    // A page at /app/ext/<slug><path>, rendered inside the shared layout.
    // navItem, when given, is added to the nav.items filter, which is how an
    // extension gets a menu entry without anyone editing partials/nav.html.
    addPage(pagePath, template, navItem = null) {
      registry.pages.push({slug, path: pagePath, template, navItem, manifest});

      if (navItem) {
        const item = {
          path: `/app/ext/${slug}${pagePath === '/' ? '' : pagePath}`,
          label: navItem.label ?? manifest.name ?? slug,
          priority: navItem.priority ?? 100,
          // The tool the page needs, as a core entry names its own: the menu
          // takes the entry away from one who may not use it (public/app/nav.js).
          tool: navItem.tool ?? null,
        };

        hooks.addFilter('nav.items', gate(
          async (items) => [...items, item],
          true
        ), item.priority, slug);
      }
    },

    // Fields of the extension in the field registry (core/fields/registry.js).
    // Through the gated `fields.registry` filter, as addTool: a shop's
    // registry has them only while the shop has the extension enabled, and a
    // bad or duplicate one is dropped there with a warning (D-091, Q-047).
    addFields(fieldsArray) {
      const own = fieldsArray.map((f) => ({...f, ext: slug}));
      hooks.addFilter('fields.registry', gate(async (fields) => [...fields, ...own], true), 10, slug);
    },

    // A tool of the extension in the tool registry (core/tools/registry.js).
    // Through the gated `tools.registry` filter, so the tool is in a shop's
    // registry only while the shop has the extension enabled - and so the one
    // check of access never sees it otherwise (D-089, §1.1, §2.5).
    addTool(tool) {
      const own = {...tool, ext: slug};
      hooks.addFilter('tools.registry', gate(async (tools) => [...tools, own], true), 10, slug);
    },

    addStrings(strings) {
      mergeStrings(slug, strings);
    },

    log: extLog,
    config,
  };
}

// ─── Loading ──────────────────────────────────────────────────────────────────

export async function loadExtensions({config, log, hooks, extDir = EXT_DIR}) {
  const registry = new ExtensionRegistry({config, log, hooks});

  if (!existsSync(extDir)) return registry;

  const manifests = await loadExtensionManifests(extDir);

  for (const manifest of manifests) {
    // A dev-only extension is not loaded at all in production: not registered,
    // not importable, not reachable.
    if (manifest.dev_only === true && !config.isDevelopment) {
      log.debug(`Extension ${manifest.slug} skipped: dev_only outside development`);
      continue;
    }

    const entry = path.join(manifest.dir, 'index.js');
    if (!existsSync(entry)) {
      log.warn(`Extension ${manifest.slug} has no index.js, skipping`);
      continue;
    }

    try {
      const module = await import(pathToFileURL(entry).href);
      const extension = module.default ?? module;

      if (typeof extension.register !== 'function') {
        log.warn(`Extension ${manifest.slug} exports no register(), skipping`);
        continue;
      }

      const api = createApi(registry, manifest);
      await extension.register(api);

      // Extension strings live under their own slug, so they cannot collide
      // with core keys or with another extension's.
      const stringsFile = path.join(manifest.dir, 'languages', 'en.json');
      if (existsSync(stringsFile)) {
        api.addStrings(JSON.parse(await readFile(stringsFile, 'utf8')));
      }

      registry.extensions.push({manifest, extension});
      log.info(`Extension loaded: ${manifest.slug}`, {version: manifest.version});
    } catch (error) {
      // One broken extension must not stop the process from starting. The
      // others load, and this one is simply absent.
      log.error(`Extension ${manifest.slug} failed to register`, {error});
    }
  }

  return registry;
}

// ─── Enabling and disabling for a shop ────────────────────────────────────────

// The only supported way to switch an extension on for a shop (D-027).
//
// Migrations first, flag second. If the migrations fail the flag is not set, so
// an enabled extension always has its tables and its code never has to check
// whether they exist.
export async function enableExtension(config, ctx, slug, {registry, log} = {}) {
  const manifest = registry?.extensions.find((e) => e.manifest.slug === slug)?.manifest
    ?? (await loadExtensionManifests()).find((m) => m.slug === slug);

  if (!manifest) {
    throw new Error(`Unknown extension "${slug}"`);
  }

  if (manifest.dev_only === true && !config.isDevelopment) {
    throw new Error(`Extension "${slug}" is dev_only and cannot be enabled in ${config.env}`);
  }

  const result = await migrateExtension(config, ctx.dbName, manifest, {log});
  if (result.error) {
    throw new Error(
      `Cannot enable "${slug}" for shop ${ctx.shop.id}: migration ${result.failedAt} failed - ` +
      result.error.message
    );
  }

  const current = await ctx.repo.options.get(OPTION_ENABLED, []);
  const next = new Set(Array.isArray(current) ? current : []);
  next.add(slug);
  await ctx.repo.options.set(OPTION_ENABLED, [...next]);

  enabledCache.delete(ctx);
  log?.info(`Extension "${slug}" enabled`, {shopId: ctx.shop.id});

  return [...next];
}

// Clears the flag only. The ext_<slug>_* tables stay, so re-enabling does not
// lose data; they go when the shop database goes.
export async function disableExtension(config, ctx, slug, {log} = {}) {
  const current = await ctx.repo.options.get(OPTION_ENABLED, []);
  const next = new Set(Array.isArray(current) ? current : []);
  next.delete(slug);
  await ctx.repo.options.set(OPTION_ENABLED, [...next]);

  enabledCache.delete(ctx);
  log?.info(`Extension "${slug}" disabled`, {shopId: ctx.shop.id});

  return [...next];
}

// Tests only.
export function clearEnabledCache(ctx) {
  enabledCache.delete(ctx);
}
