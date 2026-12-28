import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { SignJWT, generateKeyPair, exportJWK, customFetch } from "jose";

/**
 * These tests run entirely offline: a key pair is generated in-process and
 * createRemoteJWKSet is swapped for jose's local key set, so nothing reaches
 * Keycloak or the network. Signature, issuer, audience, algorithm and expiry are
 * still checked by the real jwtVerify.
 */
const stub = vi.hoisted(() => ({
  keys: { keys: [] as unknown[] },
  lastOptions: undefined as Record<string, unknown> | undefined,
}));

vi.mock("jose", async (importOriginal) => {
  const actual = await importOriginal<typeof import("jose")>();
  return {
    ...actual,
    createRemoteJWKSet: (_url: URL, options?: Record<string, unknown>) => {
      stub.lastOptions = options;
      return actual.createLocalJWKSet(
        stub.keys as Parameters<typeof actual.createLocalJWKSet>[0],
      );
    },
  };
});

const ISSUER = "https://sso.example.test/realms/users";
const JWKS_URL =
  "https://sso.example.test/realms/users/protocol/openid-connect/certs";

type Keys = Awaited<ReturnType<typeof generateKeyPair>>;

const loadVerifier = async () => {
  vi.resetModules();
  process.env.OIDC_ISSUER = ISSUER;
  process.env.OIDC_JWKS_URL = JWKS_URL;
  process.env.OIDC_AUDIENCES = "boucio-api";
  return import("./tokenVerifier");
};

const signToken = async (
  keys: Keys,
  claims: Record<string, unknown> = {},
  { issuer = ISSUER, audience = "boucio-api", expires = "5m" } = {},
) =>
  new SignJWT({ preferred_username: "martin", ...claims })
    .setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .setIssuedAt()
    .setIssuer(issuer)
    .setAudience(audience)
    .setExpirationTime(expires)
    .sign(keys.privateKey);

describe("token verification (enforced)", () => {
  let keys: Keys;

  beforeEach(async () => {
    keys = await generateKeyPair("RS256");
    stub.keys = {
      keys: [
        { ...(await exportJWK(keys.publicKey)), kid: "test-key", alg: "RS256" },
      ],
    };
  });

  afterEach(() => {
    delete process.env.OIDC_ISSUER;
    delete process.env.OIDC_JWKS_URL;
    delete process.env.OIDC_AUDIENCES;
    delete process.env.OIDC_ALGORITHMS;
  });

  it("accepts a properly signed token and returns its claims", async () => {
    const { verifyAccessToken } = await loadVerifier();
    const result = await verifyAccessToken(
      await signToken(keys, {
        org_id: "org-1",
        sid: "sess-1",
        azp: "agent-ui",
      }),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload.preferred_username).toBe("martin");
    expect(result.payload.org_id).toBe("org-1");
    expect(result.payload.aud).toBe("boucio-api");
    expect(result.alg).toBe("RS256");
  });

  it("rejects an unsigned alg:none token, which jwt.decode accepted", async () => {
    const { verifyAccessToken } = await loadVerifier();
    const b64 = (o: unknown) =>
      Buffer.from(JSON.stringify(o)).toString("base64url");
    const forged = `${b64({ alg: "none", typ: "JWT" })}.${b64({
      preferred_username: "martin",
      realm_access: { roles: ["bouc_admin"] },
      exp: 9999999999,
    })}.`;

    const result = await verifyAccessToken(forged);
    expect(result.ok).toBe(false);
  });

  it("rejects a token signed by the wrong key", async () => {
    const { verifyAccessToken } = await loadVerifier();
    const attacker = await generateKeyPair("RS256");

    const result = await verifyAccessToken(await signToken(attacker));
    expect(result.ok).toBe(false);
  });

  it("rejects the wrong issuer and reports what it claimed", async () => {
    const { verifyAccessToken } = await loadVerifier();
    const token = await signToken(
      keys,
      {},
      { issuer: "https://evil.test/realms/users" },
    );

    const result = await verifyAccessToken(token);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("ERR_JWT_CLAIM_VALIDATION_FAILED");
    expect(result.claimed?.iss).toBe("https://evil.test/realms/users");
  });

  it("rejects an audience that is not boucio-api", async () => {
    // What Phase 2 bought: a token minted for another resource is not usable here
    // even though it is correctly signed by the same realm.
    const { verifyAccessToken } = await loadVerifier();
    const token = await signToken(keys, {}, { audience: "some-other-client" });

    const result = await verifyAccessToken(token);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("ERR_JWT_CLAIM_VALIDATION_FAILED");
  });

  it("accepts a token whose aud array merely contains boucio-api", async () => {
    // Real tokens carry several audiences: boucio-api, the SPA client,
    // oauth2-proxy and account. Any one match is enough.
    const { verifyAccessToken } = await loadVerifier();
    const token = await signToken(
      keys,
      {},
      { audience: ["boucio-api", "agent-ui", "oauth2-proxy", "account"] },
    );

    const result = await verifyAccessToken(token);
    expect(result.ok).toBe(true);
  });

  it("reports an expired token distinctly", async () => {
    const { verifyAccessToken } = await loadVerifier();
    const token = await signToken(keys, {}, { expires: "-1m" });

    const result = await verifyAccessToken(token);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("ERR_JWT_EXPIRED");
  });

  it("reports garbage as malformed without throwing", async () => {
    const { verifyAccessToken } = await loadVerifier();
    const result = await verifyAccessToken("not-a-jwt");
    expect(result).toEqual({ ok: false, reason: "malformed" });
  });

  it("refuses an algorithm outside the allowlist (RFC 8725 section 3.1)", async () => {
    // The realm also carries hmac-generated HS256/HS512 key providers, so the
    // set of algorithms Keycloak can sign with is wider than the set this
    // service accepts.
    const { verifyAccessToken } = await loadVerifier();
    const secret = new Uint8Array(32).fill(7);
    const hs256 = await new SignJWT({ preferred_username: "martin" })
      .setProtectedHeader({ alg: "HS256", kid: "test-key" })
      .setIssuedAt()
      .setIssuer(ISSUER)
      .setAudience("boucio-api")
      .setExpirationTime("5m")
      .sign(secret);

    const result = await verifyAccessToken(hs256);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("ERR_JOSE_ALG_NOT_ALLOWED");
  });

  it("trusts a self-signed JWKS host only when ALLOW_SELF_SIGNED_CERTS is set", async () => {
    // Local and sandbox serve Keycloak behind a self-signed cert. Without this
    // the JWKS fetch fails with DEPTH_ZERO_SELF_SIGNED_CERT and, now that the
    // result is enforced, every request would 401.
    process.env.ALLOW_SELF_SIGNED_CERTS = "true";
    const withAgent = await loadVerifier();
    await withAgent.verifyAccessToken(await signToken(keys));
    expect(stub.lastOptions?.[customFetch as unknown as string]).toBeTypeOf(
      "function",
    );

    process.env.ALLOW_SELF_SIGNED_CERTS = "false";
    const withoutAgent = await loadVerifier();
    await withoutAgent.verifyAccessToken(await signToken(keys));
    expect(
      stub.lastOptions?.[customFetch as unknown as string],
    ).toBeUndefined();

    delete process.env.ALLOW_SELF_SIGNED_CERTS;
  });

  it("fails CLOSED when unconfigured, and says so at startup", async () => {
    // Phase 0 skipped verification when OIDC_JWKS_URL was unset. Under
    // enforcement "skip" would mean "accept anything", so an unconfigured
    // verifier rejects instead, and the process refuses to start at all.
    vi.resetModules();
    delete process.env.OIDC_JWKS_URL;
    delete process.env.OIDC_ISSUER;
    delete process.env.OIDC_AUDIENCES;
    const {
      verifyAccessToken,
      isVerificationConfigured,
      assertVerificationConfigured,
    } = await import("./tokenVerifier");

    expect(isVerificationConfigured()).toBe(false);
    expect(await verifyAccessToken("anything")).toEqual({
      ok: false,
      reason: "not_configured",
    });
    expect(() => assertVerificationConfigured()).toThrow(
      /OIDC_ISSUER, OIDC_JWKS_URL, OIDC_AUDIENCES/,
    );
  });

  it("passes the startup assertion once fully configured", async () => {
    const { assertVerificationConfigured } = await loadVerifier();
    expect(() => assertVerificationConfigured()).not.toThrow();
  });
});
