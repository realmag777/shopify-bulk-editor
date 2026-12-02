// Session-token middleware: every /api/* request passes through here.
//
// The front end gets an ID token from App Bridge and sends it as
// `Authorization: Bearer <token>`. This middleware verifies it, turns it into a
// shop context, and puts that on req.ctx. Handlers downstream never see a token
// and never see a shop domain that came from the request body or query string
// (ARCHITECTURE, section 6).
//
// Two things worth stating plainly:
//
// * The shop domain comes from the token's `dest` claim, which the signature
//   covers. A `shop` parameter in the URL is not used for anything that selects
//   data - that is what would let one merchant read another's catalogue.
//
// * ID tokens live about a minute (DECISIONS S-02). They are verified on every
//   request and never cached, so an expired token simply produces 401 and the
//   front end fetches a fresh one.

import {SessionTokenError} from '../../connectors/shopify/auth.js';
import {clockHint} from '../../connectors/shopify/session-token.js';
import {createTenantContext, ShopNotReadyError} from '../../core/db/tenant.js';
import * as coreRepo from '../../core/db/core-repo.js';
import {TEST_SUBJECT_ID} from '../../core/access/check.js';
import {isRefused} from '../../core/access/people.js';

export function bearerToken(req) {
  const header = req.get?.('authorization') ?? req.headers?.authorization;
  if (typeof header !== 'string') return null;

  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

// `allowMissingShop` decides what happens when the token is valid but the shop
// has no database yet. Ordinary API routes want 409: they exist to read shop
// data and there is none. The status route wants to continue, because reaching
// it IS the install trigger - it holds a verified ID token, which is exactly
// what token exchange needs (see routes/api-system.js).
//
// `register` (stage 6, step 2; D-115 item 3) - the person of the request
// registered by an online exchange, at most once an hour
// (core/access/people.js, personRegistrar). The request goes on whatever
// happens to it; when Shopify refused the person, it is marked so and the
// check of access refuses it (D-117 item 1). Without it - in tests - nobody is
// registered.
//
// In development the `sub` of the scripts' tokens is the test subject, not a
// person (D-117 item 2): ctx.testSubject, and no exchange.
export function sessionMiddleware({config, auth, log, repo = coreRepo, allowMissingShop = false, register = null}) {
  return async function session(req, res, next) {
    const token = bearerToken(req);

    if (token === null) {
      res.status(401).json({error: 'missing_session_token'});
      return;
    }

    let payload;
    try {
      payload = await auth.verifySessionToken(token);
    } catch (error) {
      // Terse to the client - a rejected token is a rejected token, and the
      // reason belongs in our log, not in a response anyone can probe.
      //
      // In the log it is one WORD: expired, not_yet_valid, wrong_api_key,
      // bad_signature, malformed. Without it every misconfiguration looks the
      // same from the outside while having completely different fixes. The
      // token itself is never logged, and neither is the library's message,
      // which embeds the whole token.
      const reason = error.reason ?? 'unknown';
      const hint = clockHint(reason, error.skewSeconds ?? null);

      if (hint) {
        // A clock problem rejects every request forever and reloading never
        // helps, so it is a warning with the measured offset, not a debug line
        // somebody has to go looking for.
        log.warn(`Session token rejected: ${reason}. ${hint}`, {
          reason,
          skewSeconds: error.skewSeconds,
        });
      } else {
        log.debug(`Session token rejected: ${reason}`, {reason});
      }

      res.status(401).json({error: 'invalid_session_token'});
      return;
    }

    let shopDomain;
    try {
      shopDomain = auth.shopDomainFromPayload(payload);
    } catch (error) {
      if (error instanceof SessionTokenError) {
        res.status(401).json({error: 'invalid_session_token'});
        return;
      }
      next(error);
      return;
    }

    // Kept for the routes that need to act on the token itself rather than on
    // the shop it names - installation is the only one at stage 0.
    req.session = {token, payload, shopDomain};

    try {
      const shop = await repo.findShopByDomain(config, shopDomain);

      // A verified token for a shop we have never provisioned means the app was
      // opened before installation finished, or for the first time ever.
      if (!shop || !shop.db_name) {
        if (allowMissingShop) {
          req.ctx = null;
          next();
          return;
        }
        res.status(409).json({error: 'shop_not_ready'});
        return;
      }

      const userId = payload.sub ? String(payload.sub) : null;
      req.ctx = createTenantContext(config, shop, {
        // `sub` identifies the staff member. It is what user_prefs is keyed by,
        // so column layouts follow the person rather than the shop.
        userId,
        testSubject: Boolean(config.isDevelopment && userId === TEST_SUBJECT_ID),
        log,
      });

      if (register) {
        try {
          if (isRefused(await register(req))) req.personRefused = true;
        } catch (error) {
          log.warn('Could not register the person of the request', {shopId: shop.id, kind: error?.name ?? null});
        }
      }

      next();
    } catch (error) {
      if (error instanceof ShopNotReadyError) {
        res.status(409).json({error: 'shop_not_ready'});
        return;
      }
      next(error);
    }
  };
}
