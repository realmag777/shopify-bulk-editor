// Routes contributed by extensions, mounted under /api/ext/<slug>/...
//
// Two guarantees this router provides, so that no extension has to implement
// them and no extension can forget them:
//
// * Authentication. The mount point already sits behind the session middleware,
//   so req.ctx is a verified shop context by the time a handler runs.
//
// * Enablement. A shop that has not switched an extension on cannot reach its
//   endpoints, even by guessing the URL. The check is per request, which is
//   what makes switching an extension on or off take effect without a restart
//   (HOOKS_AND_EXTENSIONS, section 3).
//
// * Rights of a development-only extension (stage 6, step 3). Diagnostics
//   switches the shop's webhooks and writing off and shows every shop's
//   failed privacy webhooks: its routes ask the one check of access for
//   everything - the owner, or the main checkbox in force (plan of stage 6,
//   the table of tools). The route of another extension gets its path to the
//   check with the first such extension (HOOKS_AND_EXTENSIONS, section 5).

import express from 'express';

import {isEnabledFor} from '../../core/extensions/loader.js';
import {AccessDeniedError, ALL_TOOLS} from '../../core/access/check.js';
import {checkRequest, refusal} from '../middleware/access.js';

export function extRouter({config, registry, log}) {
  const router = express.Router();

  for (const route of registry.routes) {
    // A route of an extension that is not for development only would answer
    // anyone of a shop that enabled the extension: no tool of its own to put
    // to the one check, no plan, no rights. The path "route -> its tool ->
    // checkAccess" comes with the first such extension (HOOKS §5, R-59); till
    // then the process does not start with one.
    if (!route.manifest?.dev_only) {
      throw new Error(`Extension route "${route.slug} ${route.method.toUpperCase()} ${route.path}" is not dev_only: routes of extensions have no tool to check yet (HOOKS_AND_EXTENSIONS §5)`);
    }
    const mountPath = `/${route.slug}${route.path.startsWith('/') ? route.path : `/${route.path}`}`;

    router[route.method](mountPath, async (req, res, next) => {
      try {
        if (!(await isEnabledFor(route.manifest, req.ctx, config))) {
          // 404 rather than 403: an extension this shop has not enabled should
          // look like a route that does not exist, not like one being withheld.
          res.status(404).json({error: 'not_found'});
          return;
        }
        if (route.manifest.dev_only) {
          try {
            await checkRequest(req, ALL_TOOLS, route.method === 'get' ? 'read' : 'read+write', {config, log});
          } catch (error) {
            if (error instanceof AccessDeniedError) {
              refusal(res, error);
              return;
            }
            throw error;
          }
        }

        await route.handler(req, res, next);
      } catch (error) {
        log.error(`Extension route failed: ${route.slug} ${route.method} ${route.path}`, {
          ext: route.slug,
          error,
        });
        next(error);
      }
    });
  }

  return router;
}
