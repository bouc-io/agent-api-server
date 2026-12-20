import { Agent, fetch as undiciFetch } from "undici";
import {
  createRemoteJWKSet,
  customFetch,
  jwtVerify,
  decodeJwt,
  type FetchImplementation,
  type JWTPayload,
} from "jose";

/**
 * Phase 3: every inbound bearer token is VERIFIED before any of its claims are
 * trusted. Phase 0 built this file as audit-only logging; the audit entry points
 * are gone, because the request path now depends on the result.
 *
 * Identity comes from the verified payload and nothing else. The
 * `x-auth-request-org` / `x-auth-request-roles` headers oauth2-proxy injects are
 * no longer read: an HTTP header carries no proof of who wrote it, and the
 * in-mesh path reaches this service without passing the proxy at all.
 *
 * Required config. The process refuses to start without it (see
 * assertVerificationConfigured, called from index.ts), because the alternative
 * reading of "unconfigured" is "accept anything", which is the hole this phase
 * closes:
 *   OIDC_ISSUER     - expected `iss`: the PUBLIC issuer string exactly as it
 *                     appears in the token (https://sso.<domain>/realms/users),
 *                     even when the keys are fetched from inside the cluster
 *   OIDC_JWKS_URL   - where to fetch the signing keys; may be the in-cluster URL
 *   OIDC_AUDIENCES  - comma-separated acceptable `aud` values, i.e. `boucio-api`
 *   OIDC_ALGORITHMS - optional, comma-separated; defaults to RS256
 */
const ISSUER = process.env.OIDC_ISSUER || "";
const JWKS_URL = process.env.OIDC_JWKS_URL || "";
const AUDIENCES = (process.env.OIDC_AUDIENCES || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

// RFC 8725 section 3.1: perform algorithm verification against an expected list
// rather than trusting the token's own header. jose already refuses `alg: none`,
// but pinning matters here for a concrete reason: the realm also carries
// hmac-generated HS256 and HS512 key providers, so the set of algorithms
// Keycloak can sign with is wider than the set this service should accept.
// Realm `defaultSignatureAlgorithm` is RS256.
const ALGORITHMS = (process.env.OIDC_ALGORITHMS || "RS256")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

export const isVerificationConfigured = (): boolean =>
  ISSUER.length > 0 && JWKS_URL.length > 0 && AUDIENCES.length > 0;

/**
 * Fail fast at startup rather than 401 every request, or worse, accept every
 * request. Same shape as admin-api-server's assertEncryptionKeyConfigured.
 */
export const assertVerificationConfigured = (): void => {
  const missing = [
    ISSUER ? null : "OIDC_ISSUER",
    JWKS_URL ? null : "OIDC_JWKS_URL",
    AUDIENCES.length > 0 ? null : "OIDC_AUDIENCES",
  ].filter((v): v is string => v !== null);

  if (missing.length > 0) {
    throw new Error(
      `Token verification is not configured: ${missing.join(", ")} must be set. ` +
        "Every inbound token is verified since Phase 3, so an unconfigured " +
        "verifier can only either reject everything or trust everything.",
    );
  }
};

// The JWKS URL is usually the PUBLIC Keycloak host, which on local and sandbox
// serves a self-signed certificate. Same convention as every other outbound
// client here: honour ALLOW_SELF_SIGNED_CERTS. Without this the fetch fails with
// DEPTH_ZERO_SELF_SIGNED_CERT and every token looks unverifiable, which under
// enforcement means a 401 on every request.
const ALLOW_SELF_SIGNED_CERTS = process.env.ALLOW_SELF_SIGNED_CERTS === "true";

// jose 6 removed the `agent` option; a custom fetch is the supported way to change
// how the key set is fetched. undici's own fetch with a dispatcher that skips
// certificate verification, used only for an https JWKS URL with the flag on.
let insecureDispatcher: Agent | null = null;
const selfSignedFetch: FetchImplementation = (url, options) => {
  insecureDispatcher ??= new Agent({ connect: { rejectUnauthorized: false } });
  // jose hands over the global (Node-bundled) Headers type, which TypeScript sees as
  // distinct from the undici package's own; they are the same at runtime.
  const init = options as unknown as Parameters<typeof undiciFetch>[1];
  return undiciFetch(url, {
    ...init,
    dispatcher: insecureDispatcher,
  }) as unknown as Promise<Response>;
};

// Built once. jose caches the key set and refetches on an unknown `kid`, with its
// own cooldown, so this is safe to share across requests and across concurrent
// verifications.
let jwks: ReturnType<typeof createRemoteJWKSet> | null = null;
const getJwks = () => {
  if (!jwks) {
    const url = new URL(JWKS_URL);
    jwks = createRemoteJWKSet(
      url,
      url.protocol === "https:" && ALLOW_SELF_SIGNED_CERTS
        ? { [customFetch]: selfSignedFetch }
        : {},
    );
  }
  return jwks;
};

export interface VerifiedClaims {
  iss?: unknown;
  aud?: unknown;
  azp?: unknown;
}

export type VerifyResult =
  | { ok: true; payload: JWTPayload; alg: string }
  | { ok: false; reason: string; claimed?: VerifiedClaims };

/**
 * Verify a token's signature, issuer, audience, algorithm and expiry.
 *
 * Never throws: the caller turns `ok: false` into a 401, and an exception
 * escaping here would become a 500, which would report an authentication
 * failure as a server fault.
 */
export const verifyAccessToken = async (
  token: string,
): Promise<VerifyResult> => {
  if (!isVerificationConfigured()) {
    // Fail closed. assertVerificationConfigured should have stopped the process
    // long before any request arrived; this is the second line of defence.
    return { ok: false, reason: "not_configured" };
  }

  // Read the unverified claims too, so a rejection line can still say which
  // issuer and audience the token claimed. Untrusted by definition: used for
  // logging only, never for identity.
  let claimed: Record<string, unknown>;
  try {
    claimed = decodeJwt(token) as Record<string, unknown>;
  } catch {
    return { ok: false, reason: "malformed" };
  }

  try {
    const { protectedHeader, payload } = await jwtVerify(token, getJwks(), {
      issuer: ISSUER,
      audience: AUDIENCES,
      algorithms: ALGORITHMS,
    });
    return { ok: true, payload, alg: protectedHeader.alg };
  } catch (err) {
    // jose error codes are stable and far more useful than the message:
    // ERR_JWT_EXPIRED, ERR_JWT_CLAIM_VALIDATION_FAILED,
    // ERR_JWS_SIGNATURE_VERIFICATION_FAILED, ERR_JOSE_ALG_NOT_ALLOWED,
    // ERR_JWKS_NO_MATCHING_KEY, ERR_JWKS_TIMEOUT, ...
    const code =
      (err as { code?: string })?.code ||
      (err as { name?: string })?.name ||
      "unknown";
    return {
      ok: false,
      reason: code,
      claimed: { iss: claimed.iss, aud: claimed.aud, azp: claimed.azp },
    };
  }
};
