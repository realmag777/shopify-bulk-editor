// Turning a rejected session token into something an operator can act on.
//
// Two problems this solves, both learned the hard way.
//
// First, @shopify/shopify-api reports a rejection as
//
//     Failed to parse session token '<the entire token>': <reason>
//
// so logging that message logs a live credential. Nothing here ever passes the
// library's message onward; it is classified into one word and discarded.
//
// Second, "invalid_session_token" on its own is nearly useless when every
// request fails. A wrong client secret, a clock a few seconds out and a
// mismatched client id all look identical from the outside and have completely
// different fixes. The reason word tells them apart at a glance.
//
// Clock skew deserves special treatment because it is silent, constant and
// easy to misread as a broken app: the library allows exactly 10 seconds of
// skew (JWT_PERMITTED_CLOCK_TOLERANCE, hardcoded and not configurable), and
// Shopify stamps `nbf` with its own clock. A host running more than ten seconds
// behind therefore rejects every token as "not yet valid", forever, and
// reloading the page never helps. So when the reason is a timestamp check, the
// offset is measured and logged as a number.

export const REASON = {
  MISSING: 'missing',
  EXPIRED: 'expired',
  NOT_YET_VALID: 'not_yet_valid',
  WRONG_API_KEY: 'wrong_api_key',
  BAD_SIGNATURE: 'bad_signature',
  MALFORMED: 'malformed',
  NO_DEST_CLAIM: 'no_dest_claim',
  BAD_DEST_CLAIM: 'bad_dest_claim',
  UNKNOWN: 'unknown',
};

// Reasons that mean "the clocks disagree", not "the token is bad".
export const CLOCK_REASONS = new Set([REASON.EXPIRED, REASON.NOT_YET_VALID]);

// Maps the library's message to one word. Matching on message text is
// unfortunate but it is the only signal the library gives: every failure is the
// same InvalidJwtError class.
export function classifyTokenError(message = '') {
  if (message.includes('"exp" claim')) return REASON.EXPIRED;
  if (message.includes('"nbf" claim') || message.includes('"iat" claim')) return REASON.NOT_YET_VALID;
  if (message.includes('invalid API key')) return REASON.WRONG_API_KEY;
  if (message.includes('signature verification failed')) return REASON.BAD_SIGNATURE;
  if (message.includes('Invalid Compact JWS') || message.includes('Invalid JWT')) return REASON.MALFORMED;
  return REASON.UNKNOWN;
}

// Reads nbf/iat/exp out of a token WITHOUT verifying it, purely to report how
// far apart the clocks are.
//
// Reading an unverified payload is only safe because none of it is trusted or
// stored: the sole output is a number of seconds that goes into a log line.
// Nothing here decides anything.
//
// Returns seconds by which OUR clock is behind the issuer: positive means we
// are behind and tokens look "not yet valid"; negative means we are ahead and
// tokens look expired early. Null when the token cannot be read at all.
export function measureClockSkew(token, now = Date.now()) {
  if (typeof token !== 'string') return null;

  const segments = token.split('.');
  if (segments.length !== 3) return null;

  let payload;
  try {
    payload = JSON.parse(Buffer.from(segments[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }

  const issuedAt = typeof payload.nbf === 'number' ? payload.nbf
    : typeof payload.iat === 'number' ? payload.iat
      : null;

  if (issuedAt === null) return null;

  // Both sides floored to whole seconds. `nbf` is already an integer, so
  // flooring our own clock the same way makes the result deterministic instead
  // of drifting by one depending on where in the current second we happen to
  // be - which matters for a number that goes into a log and into a test.
  return issuedAt - Math.floor(now / 1000);
}

// A one-line hint, or null when the reason has nothing to do with clocks.
export function clockHint(reason, skewSeconds) {
  if (!CLOCK_REASONS.has(reason) || skewSeconds === null) return null;
  if (Math.abs(skewSeconds) <= 10) return null;

  const direction = skewSeconds > 0 ? 'behind' : 'ahead of';
  return (
    `This host's clock is about ${Math.abs(skewSeconds)}s ${direction} Shopify's. ` +
    'The session token library allows 10s and is not configurable, so every ' +
    'request will fail until the clock is resynchronised (w32tm /resync).'
  );
}
