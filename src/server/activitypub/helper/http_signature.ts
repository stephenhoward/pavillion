import { Request, Response, NextFunction } from 'express';
import httpSignature from 'http-signature';
import axios from 'axios';
import { URL } from 'url';
import { ClientRequest } from 'http';
import crypto from 'crypto';
import config from 'config';
import { Cache } from '@/server/activitypub/helper/cache';
import { PUBLIC_KEY_FETCH_TIMEOUT_MS, MAX_REQUEST_AGE_MS } from '@/server/common/constants';
import { ACTOR_PROFILE_MAX_BYTES } from '@/server/activitypub/helper/fetch-limits';
import { objectUriSchema } from '@/server/activitypub/validation/schemas';
import { resolvePublicAddress } from '@/server/common/helper/ip-validation';
import { createPinnedHttpsAgent } from '@/server/common/helper/pinned-agent';
import { federationRequestBounds } from '@/server/common/helper/request-bounds';
import { logError } from '@/server/common/helper/error-logger';
import { createLogger } from '@/server/common/helper/logger';
import { flagActorLogUri } from '@/server/activitypub/helper/flag-actor-host';
import { carriesFlag } from '@/server/activitypub/helper/inbox-acceptance-log';

const logger = createLogger('activitypub');

const KEY_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour expiration

/**
 * Upper bound on cached public keys. The cache is keyed by the keyId of any
 * inbound signed request, i.e. by remote input, and Cache only frees expired
 * entries lazily on read — so without a bound, keyIds that are never seen
 * again accumulate for the life of the process. 5,000 PEM keys is a few
 * megabytes at most, comfortably above the number of remote actors an
 * instance hears from within one TTL; overflow evicts least-recently-used
 * keys, and an evicted key costs only a refetch on its next request.
 */
export const KEY_CACHE_MAX_SIZE = 5000;

/**
 * Builds the public-key cache with its TTL and size bound.
 * Exported so the bound can be tested against the real configuration.
 */
export function createKeyCache(): Cache<string> {
  return new Cache<string>(KEY_CACHE_TTL_MS, KEY_CACHE_MAX_SIZE);
}

// A key cache to prevent frequent key fetching
const keyCache = createKeyCache();

// Flag to track if we've already logged the bypass warning
let bypassWarningLogged = false;


/**
 * Checks if HTTP signature verification should be skipped.
 * This is used for local federation testing where managing certificates is complex.
 *
 * WARNING: Never enable this in production environments!
 *
 * @returns {boolean} True if signature verification should be skipped
 * @throws {Error} If skip signatures is enabled in production environment
 */
function shouldSkipSignatures(): boolean {
  const isProduction = process.env.NODE_ENV === 'production';
  let shouldSkip = false;

  // Check environment variable first (highest priority)
  if (process.env.SKIP_SIGNATURES === 'true') {
    shouldSkip = true;
  }

  // Check config file setting
  if (!shouldSkip) {
    try {
      if (config.has('federation.skipSignatures') && config.get('federation.skipSignatures') === 'true') {
        shouldSkip = true;
      }
    }
    catch {
      // Config key doesn't exist, that's fine
    }
  }

  // CRITICAL SECURITY CHECK: Never allow skipping signatures in production
  if (shouldSkip && isProduction) {
    throw new Error(
      'CRITICAL SECURITY ERROR: HTTP signature verification cannot be disabled in production. ' +
      'Remove SKIP_SIGNATURES environment variable or federation.skipSignatures config setting.',
    );
  }

  return shouldSkip;
}

/**
 * Logs a warning when HTTP signature bypass is active.
 * Only logs once per process to avoid spamming the logs.
 */
function logBypassWarning(): void {
  if (!bypassWarningLogged) {
    logger.warn('HTTP Signature verification DISABLED - should ONLY be used for local testing, never in production');
    bypassWarningLogged = true;
  }
}

/**
 * http-signature error types that mean the *sender's* signature is at fault.
 *
 * The library (v1.4.0) does not export its error classes; each one is a
 * subclass of its internal `HttpSignatureError` that sets `name` to the
 * constructor name, so the catch in `verifyHttpSignature` keys on `name`:
 *
 * - InvalidHeaderError: unparseable header, unsupported scheme (anything but
 *   `Signature`, including RFC 9421 structured-field headers), or a missing
 *   keyId/algorithm/signature param
 * - InvalidParamsError: the algorithm param names an unsupported algorithm
 * - StrictParsingError: legacy attributes used under strict parsing
 * - ExpiredRequestError: date/created/expires outside the allowed skew
 * - InvalidAlgorithmError: raised by verifySignature when the algorithm does
 *   not fit the key
 *
 * MissingHeaderError is handled separately (400). The parser can also throw a
 * plain `Error('Invalid substate')`, an internal state-machine assertion that
 * is not reachable from input; it deliberately falls through to 500.
 */
const SENDER_SIGNATURE_ERRORS = new Set([
  'InvalidHeaderError',
  'InvalidParamsError',
  'StrictParsingError',
  'ExpiredRequestError',
  'InvalidAlgorithmError',
]);

/** The SHA-256 a digest header claims for the body, or why it cannot be used. */
type ClaimedDigest = { hash: string } | { error: string };

/**
 * Reads a legacy RFC 3230 `Digest: SHA-256=<base64>` header. The algorithm
 * token is case-insensitive.
 */
function parseLegacyDigest(header: string): ClaimedDigest {
  const match = header.trim().match(/^([a-zA-Z0-9-]+)=(.+)$/);
  if (!match) {
    return { error: 'Invalid digest' };
  }
  if (match[1].toLowerCase() !== 'sha-256') {
    return { error: 'Unsupported digest algorithm' };
  }
  return { hash: match[2] };
}

/**
 * Reads an RFC 9530 `Content-Digest` header, a structured-field dictionary of
 * byte sequences such as `sha-256=:<base64>:`. Members for other algorithms
 * are ignored; without a `sha-256` member the header is unsupported.
 */
function parseContentDigest(header: string): ClaimedDigest {
  let sha256: string | null = null;
  for (const member of header.split(',')) {
    const match = member.trim().match(/^([a-z0-9_.*-]+)=:([A-Za-z0-9+/]*={0,2}):(?:;.*)?$/i);
    if (!match) {
      return { error: 'Invalid digest' };
    }
    if (match[1].toLowerCase() === 'sha-256') {
      sha256 = match[2];
    }
  }
  return sha256 === null ? { error: 'Unsupported digest algorithm' } : { hash: sha256 };
}

/**
 * Checks the `Digest` and `Content-Digest` headers, whichever are present,
 * against a SHA-256 of `req.rawBody`, the bytes as received. Every header
 * present must parse and match. A digest is optional: with neither header
 * the check passes.
 *
 * Fails closed when a digest is sent but no raw body was captured (a
 * Content-Type the body parser does not take, or a route mounted without
 * `activityJsonBodyParser`): hashing a re-serialization of the parsed body
 * instead would reject peers whose encoder differs from V8's.
 *
 * @returns null when the body digest is absent or verified, else the error
 *   message for the 401 response
 */
function checkBodyDigest(req: Request): string | null {
  const claims: ClaimedDigest[] = [];
  const legacy = req.headers.digest;
  const contentDigest = req.headers['content-digest'];
  if (typeof legacy === 'string') {
    claims.push(parseLegacyDigest(legacy));
  }
  if (typeof contentDigest === 'string') {
    claims.push(parseContentDigest(contentDigest));
  }
  if (claims.length === 0) {
    return null;
  }

  if (!Buffer.isBuffer(req.rawBody)) {
    logger.warn(
      { path: req.path, contentType: req.headers['content-type'] },
      'Rejected inbound request with a digest header: no raw body was captured to verify it against',
    );
    return 'Invalid digest';
  }

  const actual = crypto.createHash('sha256').update(req.rawBody).digest('base64');
  for (const claim of claims) {
    if ('error' in claim) {
      return claim.error;
    }
    if (claim.hash !== actual) {
      return 'Invalid digest';
    }
  }
  return null;
}

/**
 * Express middleware for verifying HTTP signatures in ActivityPub requests.
 * Implements the HTTP Signature verification spec for securing ActivityPub interactions.
 *
 * If SKIP_SIGNATURES environment variable is set to 'true', signature verification
 * is bypassed entirely. This is useful for local federation testing but should
 * NEVER be used in production.
 *
 * @param {Request} req - Express request object
 * @param {Response} res - Express response object
 * @param {NextFunction} next - Express next middleware function
 * @returns {Promise<void>}
 */
export async function verifyHttpSignature(req: Request, res: Response, next: NextFunction) {
  // Check if signature verification should be bypassed for testing
  if (shouldSkipSignatures()) {
    logBypassWarning();
    return next();
  }

  try {
    // Parse the signature header
    const parsedSignature = httpSignature.parseRequest(req as unknown as ClientRequest);
    if ( ! parsedSignature ) {
      return res.status(401).json({error: 'Signature required'});
    }

    // Validate required signature parameters
    if ( ! parsedSignature.params.keyId || ! parsedSignature.params.signature ) {
      return res.status(401).json({ error: 'Invalid signature format - missing required parameters' });
    }

    // Validate required headers are included in the signature
    const requiredHeaders = ['(request-target)', 'host', 'date'];

    if (!requiredHeaders.every(header => parsedSignature.params.headers.includes(header))) {
      return res.status(401).json({ error: 'Invalid signature format - missing required headers in signature' });
    }

    // Check if date header is recent to prevent replay attacks
    if (req.headers.date) {
      const requestDate = new Date(req.headers.date as string).getTime();
      const currentDate = new Date().getTime();
      if (Math.abs(currentDate - requestDate) > MAX_REQUEST_AGE_MS) {
        return res.status(401).json({ error: 'Request date is too old or in the future' });
      }
    }

    // Verify the body digest, if one is sent, against the bytes received
    const digestError = checkBodyDigest(req);
    if (digestError) {
      return res.status(401).json({ error: digestError });
    }

    // Fetch the public key from the keyId URL (with caching)
    const publicKey = await getPublicKey(parsedSignature.params.keyId);
    if (!publicKey) {
      return res.status(401).json({ error: 'Could not retrieve public key' });
    }

    // Verify the signature
    if (! httpSignature.verifySignature(parsedSignature, publicKey) ) {
      return res.status(401).json({ error: 'Invalid signature' });
    }

    // Check if the actor has permission for this operation
    const actorPermission = await verifyActorPermission(
      req.body.actor,
      parsedSignature.params.keyId,
      carriesFlag(req.body),
    );
    if (!actorPermission) {
      return res.status(403).json({ error: 'Actor does not have permission for this operation' });
    }

    next();
  }
  catch(error) {
    // Handle missing signature header as a 400 Bad Request
    if (error instanceof Error && error.name === 'MissingHeaderError') {
      return res.status(400).json({ error: 'Missing required signature header' });
    }

    // The sender's signature could not be understood: answer 401 so the peer
    // does not retry, and log at warn so a new signature scheme arriving
    // (e.g. RFC 9421 structured-field headers) is visible to operators.
    if (error instanceof Error && SENDER_SIGNATURE_ERRORS.has(error.name)) {
      logger.warn(
        { errorName: error.name, reason: error.message },
        'Rejected inbound request with an HTTP signature we cannot parse',
      );
      return res.status(401).json({ error: 'Unparseable HTTP signature' });
    }

    // Anything else is this server's failure (e.g. a database or network
    // error while resolving the key) and stays a 500.
    logError(error, '[ActivityPub] Failed to verify HTTP signature');
    res.status(500).json({error: 'Error verifying HTTP signature'});
  }
}

/**
 * Extracts the verified keyId origin (scheme + host) from an inbound request
 * for DEC-013 inbox auth-source tracking.
 *
 * This is called from the live inbox POST handler and the per-peer inbox rate
 * limiter, both mounted **after** `verifyHttpSignature` has already accepted
 * the request, so the signature itself is known-good.
 * The function re-parses the Signature header solely to recover the keyId
 * value, since the middleware does not surface the parsed signature on `req`.
 *
 * Returns `null` if the header is missing, unparseable, or the keyId is not
 * a valid URL — the inbox row still writes because the signature was verified
 * upstream; we just lose the verified-origin breadcrumb for that row.
 *
 * @param req Express request object whose Signature header should be parsed.
 * @returns The keyId origin (e.g. `https://example.com`), or `null` on failure.
 */
export function extractKeyIdOrigin(req: Request): string | null {
  try {
    const parsed = httpSignature.parseRequest(req as unknown as ClientRequest);
    const keyId = parsed?.params?.keyId;
    if (!keyId) {
      return null;
    }
    const url = new URL(keyId);
    return `${url.protocol}//${url.host}`;
  }
  catch {
    return null;
  }
}

/**
 * Gets a public key with caching support to reduce network requests.
 *
 * @param {string} keyId - The key identifier URL
 * @returns {Promise<string|null>} The public key as a string, or null if retrieval fails
 */
async function getPublicKey(keyId: string): Promise<string | null> {
  // Check cache first
  const cachedKey = keyCache.get(keyId);
  if (cachedKey) {
    return cachedKey;
  }

  try {
    const publicKey = await fetchPublicKey(keyId);
    if (publicKey) {
      // Cached before verifyActorPermission runs, deliberately: the cached
      // value is what the keyId URL resolved to, which is true regardless of
      // which actor presents the key. The permission check is a per-request
      // question (does this request's actor own this key?) and is re-asked on
      // every request, cache hit or not — so caching here never lets a key
      // authorize a request it would not otherwise authorize. Growth from
      // keys that fail that check is bounded by KEY_CACHE_MAX_SIZE.
      keyCache.set(keyId, publicKey);
    }
    return publicKey;
  }
  catch (error) {
    logError(error, `[ActivityPub] Failed to fetch public key for keyId ${keyId}`);
    return null;
  }
}

/**
 * Fetches the public key from the keyId URL.
 * Handles different formats of public keys in ActivityPub implementations.
 *
 * SECURITY: Validates that the keyId URL does not point to private IP addresses
 * to prevent SSRF (Server-Side Request Forgery) attacks.
 *
 * SECURITY: the connection is pinned to the address that passed validation,
 * so a hostname that resolves differently at connect time (DNS rebinding)
 * cannot steer the request to a private address.
 *
 * SECURITY: maxRedirects is set to 0 to prevent redirect-based SSRF attacks
 * where a redirect could lead to a private IP address after the initial URL
 * validation has passed.
 *
 * SECURITY: Both fetches carry a response-body cap (ACTOR_PROFILE_MAX_BYTES)
 * and an overall deadline because they run before the signature is verified —
 * nothing about the sender has been authenticated when the body is read.
 *
 * @param {string} keyId - The key identifier URL
 * @returns {Promise<string|null>} The public key as a string, or null if fetching fails
 */
async function fetchPublicKey(keyId: string): Promise<string | null> {
  let actorUrl: string | undefined;
  try {
    // Validate keyId URL before fetching
    const validationResult = objectUriSchema.safeParse(keyId);
    if (!validationResult.success) {
      logError(new Error(`Invalid keyId URL: ${keyId}`), '[ActivityPub] keyId validation failed');
      return null;
    }

    // Extract the actor URL from the keyId
    const url = new URL(keyId);
    actorUrl = `${url.protocol}//${url.host}${url.pathname.split('#')[0]}`;

    // SECURITY: Validate that the URL does not point to a private IP address
    // This prevents SSRF attacks where an attacker could probe internal networks.
    // The address that passed is kept so the connection is pinned to it below.
    let actorIp: string;
    try {
      actorIp = await resolvePublicAddress(actorUrl);
    }
    catch (error) {
      if (error instanceof Error) {
        logError(error, `[ActivityPub] Failed to fetch public key for keyId ${keyId}: private IP blocked`);
      }
      return null;
    }

    // Fetch the actor object with proper Accept headers
    // TODO: find a better shared place to put the user agent identifier and use that variable here
    const response = await axios.get(actorUrl, {
      headers: {
        'Accept': 'application/activity+json, application/ld+json',
        'User-Agent': 'Pavillion ActivityPub Server',
      },
      timeout: PUBLIC_KEY_FETCH_TIMEOUT_MS,
      maxRedirects: 0,
      // SECURITY: connect to the address validated above rather than letting
      // the transport resolve the hostname a second time (DNS rebinding).
      httpsAgent: createPinnedHttpsAgent(actorIp, PUBLIC_KEY_FETCH_TIMEOUT_MS),
      // SECURITY: This fetch runs before the signature is verified, so the
      // URL is chosen by an unauthenticated sender. The bounds cap the
      // *response* body and the request's total time; an over-size or
      // over-deadline response rejects, which the catch below logs once and
      // turns into a null return (a refused signature).
      ...federationRequestBounds(ACTOR_PROFILE_MAX_BYTES),
    });

    if (response.status !== 200) {
      logError(new Error(`Failed to fetch actor from ${actorUrl}, status: ${response.status}`), '[ActivityPub] Actor fetch failed');
      return null;
    }

    const actor = response.data;

    // Handle both common key structures in ActivityPub implementations
    if (actor.publicKey && actor.publicKey.publicKeyPem) {
      return actor.publicKey.publicKeyPem;
    }

    if (actor.publicKey && typeof actor.publicKey === 'string') {
      // SECURITY: Validate the publicKey URL as well if it's a string
      let keyIp: string;
      try {
        keyIp = await resolvePublicAddress(actor.publicKey);
      }
      catch (error) {
        if (error instanceof Error) {
          logError(error, `[SECURITY] Blocked fetch of public key URL (private IP) for actor ${String(actor.publicKey).substring(0, 200)}`);
        }
        return null;
      }

      // Some implementations provide direct URL to the key
      const keyResponse = await axios.get(actor.publicKey, {
        headers: {
          'Accept': 'application/activity+json, application/ld+json',
          'User-Agent': 'Pavillion ActivityPub Server',
        },
        timeout: PUBLIC_KEY_FETCH_TIMEOUT_MS,
        maxRedirects: 0,
        // SECURITY: pinned to the address validated above, as for the actor fetch.
        httpsAgent: createPinnedHttpsAgent(keyIp, PUBLIC_KEY_FETCH_TIMEOUT_MS),
        // SECURITY: same pre-authentication bounds as the actor fetch above;
        // the key URL comes from an unverified actor document.
        ...federationRequestBounds(ACTOR_PROFILE_MAX_BYTES),
      });

      if (keyResponse.status === 200 && keyResponse.data.publicKeyPem) {
        return keyResponse.data.publicKeyPem;
      }
    }

    logError(new Error(`Could not find public key in actor object from ${actorUrl}`), '[ActivityPub] Public key not found');
    return null;
  }
  catch (error) {
    logError(error, `[ActivityPub] Failed to fetch public key from ${actorUrl ?? keyId}`);
    return null;
  }
}

/**
 * Verifies if the activitypub actor has permission for the operation in the request.
 * Basic check to ensure the request actor matches the actor associated with the key.
 *
 * @param {string|null} requestActor - The actor identifier from the request
 * @param {string} keyId - The key identifier URL
 * @param {boolean} isFlag - Log a mismatch by server only; does not affect the result
 * @returns {Promise<boolean>} True if the actor has permission, false otherwise
 */
async function verifyActorPermission(requestActor: string|null, keyId: string, isFlag: boolean): Promise<boolean> {
  if(!requestActor || !keyId) {
    return false;
  }

  const keyIdUrl = new URL(keyId);
  const actorUrl = `${keyIdUrl.protocol}//${keyIdUrl.host}${keyIdUrl.pathname.split('#')[0]}`;

  // Security fix: Use exact match instead of startsWith to prevent bypass attacks
  // where an attacker could use an actor URL like "https://example.com/users/alice-fake"
  // to match "https://example.com/users/alice"
  if (requestActor !== actorUrl) {
    const logged = isFlag
      ? { requestActor: flagActorLogUri(requestActor), actorUrl: flagActorLogUri(actorUrl) }
      : { requestActor, actorUrl };
    logger.warn(logged, 'Actor mismatch: request actor does not match key actor');
    return false;
  }

  return true;
}
