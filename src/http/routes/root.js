// GET / - the app's entry point, and the one Shopify actually opens.
//
// Shopify loads the app at its application URL. In development the CLI points
// that at the tunnel root, so the first request is always to "/", never to
// "/app". Without a handler here the merchant sees an error instead of the app.
//
// What is forwarded, and what is not.
//
// The embedded load carries several query parameters. `host` is the one App
// Bridge needs, `shop` and `embedded` describe the context, and everything
// Shopify adds in future should keep working without an edit here - so the
// query string is forwarded as a whole, minus a deny list.
//
// The deny list is `id_token` and the signature parameters. An ID token is a
// live bearer credential, and carrying it across a redirect would put it in the
// browser history, in the Location header, in any proxy log along the way and
// in our own access log - for no benefit, because nothing in this app reads it
// from the URL. The page asks App Bridge for a fresh token when it needs one
// (see public/app/api.js), and tokens expire in about a minute anyway. Dropping
// them costs nothing and removes a credential from several places at once.
//
// A request that does not look like an embedded app load gets a short fixed
// response with no detail. Anyone who reaches the root directly - a scanner, a
// misconfigured link - learns nothing about the app from it.

import {isValidShopDomain} from '../../connectors/shopify/webhooks.js';

// Credentials and signatures. Everything else passes through.
const STRIPPED_PARAMS = new Set([
  'id_token',
  'hmac',
  'signature',
  'session',
  'access_token',
]);

export function looksLikeEmbeddedLoad(query) {
  if (!isValidShopDomain(query?.shop)) return false;
  return query.embedded !== undefined || query.host !== undefined;
}

export function forwardedQuery(query) {
  const params = new URLSearchParams();

  for (const [key, value] of Object.entries(query ?? {})) {
    if (STRIPPED_PARAMS.has(key)) continue;
    // Express turns a repeated parameter into an array.
    for (const single of Array.isArray(value) ? value : [value]) {
      params.append(key, String(single));
    }
  }

  return params.toString();
}

export function rootRedirect() {
  return function root(req, res) {
    if (!looksLikeEmbeddedLoad(req.query)) {
      // Fixed text, no detail, and no hint about what a valid request looks
      // like.
      res.status(404).type('text/plain').send('Not found');
      return;
    }

    const query = forwardedQuery(req.query);
    const target = query ? `/app?${query}` : '/app';

    // location().end() rather than redirect(): res.redirect writes a body of
    // "Found. Redirecting to <url>", which would print the forwarded query
    // string into the response. The Location header is enough.
    res.status(302).location(target).end();
  };
}

export {STRIPPED_PARAMS};
