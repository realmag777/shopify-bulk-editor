// The @shopify/shopify-api instance, built once per process.
//
// The Admin GraphQL API version is pinned here from configuration and is never
// derived at runtime: bumping it is a decision recorded in DECISIONS (D-034),
// not a side effect of a library upgrade. That is why LATEST_API_VERSION is not
// used - it would move on its own the next time the package is updated.
//
// The library's own logging is routed into our logger, so a warning from it
// lands in the same stream with the same redaction as everything else. Its
// messages can carry request details, so they go through the same path as any
// other data we log.

// Side-effect import, and it must come first. The library keeps its platform
// primitives - crypto, fetch, string encoding - behind an adapter that some
// entry point has to install; without it shopifyApi() throws "Missing adapter
// implementation for 'abstractRuntimeString'" the moment it is called.
import '@shopify/shopify-api/adapters/node';

import {shopifyApi, ApiVersion, LogSeverity, ShopifyHeader, RequestedTokenType} from '@shopify/shopify-api';

// Version strings the installed library knows about. A pinned version that is
// not in this set means the library is too old for it, and the failure should
// happen at startup rather than on the first API call.
const KNOWN_VERSIONS = new Set(Object.values(ApiVersion));

const SEVERITY_TO_LEVEL = {
  [LogSeverity.Debug]: 'debug',
  [LogSeverity.Info]: 'info',
  [LogSeverity.Warning]: 'warn',
  [LogSeverity.Error]: 'error',
};

let instance = null;

export function createShopifyApi(config, log) {
  if (!KNOWN_VERSIONS.has(config.shopify.apiVersion)) {
    throw new Error(
      `SHOPIFY_API_VERSION "${config.shopify.apiVersion}" is not supported by the installed ` +
      `@shopify/shopify-api. Known versions: ${[...KNOWN_VERSIONS].join(', ')}`
    );
  }

  return shopifyApi({
    apiKey: config.shopify.apiKey,
    apiSecretKey: config.shopify.apiSecret,
    scopes: [...config.shopify.scopes],
    // hostName is a bare host: no scheme, no trailing slash.
    hostName: config.shopify.appUrl.replace(/^https?:\/\//, '').replace(/\/+$/, ''),
    apiVersion: config.shopify.apiVersion,
    isEmbeddedApp: true,
    // Managed installation handles install and scope updates for us, so the
    // app has no OAuth callback routes at all (DECISIONS S-07).
    future: {},
    logger: {
      level: config.isProduction ? LogSeverity.Warning : LogSeverity.Info,
      log: (severity, message) => {
        const level = SEVERITY_TO_LEVEL[severity] ?? 'info';
        log[level](`shopify-api: ${message}`);
      },
    },
  });
}

export function getShopifyApi(config, log) {
  if (instance === null) instance = createShopifyApi(config, log);
  return instance;
}

// Tests only.
export function resetShopifyApi() {
  instance = null;
}

export {ApiVersion, ShopifyHeader, RequestedTokenType};
