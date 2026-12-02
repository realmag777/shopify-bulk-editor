// Content-Security-Policy for embedded pages.
//
// The app renders inside an iframe in the Shopify admin, so the browser needs
// permission to frame it - and permission for the right origins, not for
// anyone who asks (ARCHITECTURE, section 4).
//
// The hard-won part is where the shop domain comes from.
//
// The first version read `?shop` and nothing else, and answered
// `frame-ancestors 'none'` when it was absent. That looked safe and was
// actually a way to make the app unloadable: the parameter is present on the
// load Shopify initiates, but any navigation inside the frame - a reload, a
// link, App Bridge rewriting the URL - can arrive at /app without it, and the
// browser then refuses to frame our own page. So the domain is now resolved
// from three places in order of trust, and the fallback is not 'none'.
//
//   1. req.ctx - the shop from a verified ID token. Trustworthy, but only
//      present on /api/* requests, never on a document request.
//   2. ?shop - what Shopify puts on the initial load.
//   3. ?host - base64 of the admin URL, which also names the shop. Present on
//      embedded loads even in some cases where `shop` is not.
//
// When none of them yields a real myshopify host, the policy still names only
// Shopify: the admin plus any myshopify store. That is a deliberate trade. It
// lets a different merchant's admin frame the page, which gains them nothing -
// every byte of shop data is behind an ID token check, and a framed page
// without a valid token shows nothing. The alternative, 'none', does not
// protect data; it just breaks the app.

import {isValidShopDomain} from '../../connectors/shopify/webhooks.js';

// Used when the specific shop cannot be determined.
//
// Just the admin, no myshopify wildcard (Q-015): an embedded app is always
// framed by admin.shopify.com, and a shop's storefront never frames us, so the
// wildcard would only have let any Shopify store frame the page without
// enabling a single real case. If a genuine situation turns up where the shop
// cannot be resolved and its own domain is required, it belongs here with the
// evidence, not on the off chance.
export const SHOPIFY_ONLY = 'frame-ancestors https://admin.shopify.com;';

export function frameAncestorsFor(shopDomain) {
  if (!isValidShopDomain(shopDomain)) return SHOPIFY_ONLY;
  return `frame-ancestors https://${shopDomain.toLowerCase()} https://admin.shopify.com;`;
}

// `host` is base64 of the admin URL, in one of two shapes:
//   admin.shopify.com/store/<handle>
//   <shop>.myshopify.com/admin
// Both name the shop; neither is trusted for anything but building this header.
export function shopFromHostParam(host) {
  if (typeof host !== 'string' || host.length === 0) return null;

  let decoded;
  try {
    decoded = Buffer.from(host, 'base64').toString('utf8');
  } catch {
    return null;
  }

  const viaAdmin = /^admin\.shopify\.com\/store\/([a-z0-9][a-z0-9-]*)/i.exec(decoded);
  if (viaAdmin) return `${viaAdmin[1].toLowerCase()}.myshopify.com`;

  const viaShop = /^([a-z0-9][a-z0-9-]*\.myshopify\.com)/i.exec(decoded);
  if (viaShop) return viaShop[1].toLowerCase();

  return null;
}

export function shopDomainFromRequest(req) {
  // Verified first: on an /api/* request this came out of a signed token.
  if (req.ctx?.shop?.domain) return req.ctx.shop.domain;

  const fromQuery = req.query?.shop;
  if (typeof fromQuery === 'string' && isValidShopDomain(fromQuery)) return fromQuery;

  const fromHost = shopFromHostParam(req.query?.host);
  if (fromHost && isValidShopDomain(fromHost)) return fromHost;

  return null;
}

// Mounted globally, ahead of everything that can produce a response - static
// files, the root redirect, the page router, the 404. A header set here is
// present on every response, including the ones a later handler writes without
// thinking about framing.
export function cspMiddleware() {
  return function csp(req, res, next) {
    res.setHeader('Content-Security-Policy', frameAncestorsFor(shopDomainFromRequest(req)));
    // The CSP above governs framing. These two cover the rest of the usual
    // ground and cost nothing.
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'origin-when-cross-origin');
    next();
  };
}
