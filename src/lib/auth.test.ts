import { describe, it, expect, beforeEach, vi } from "vitest";
import type { Request, Response, NextFunction } from "express";

/**
 * Middleware-level tests for Phase 3. tokenVerifier is mocked, so these are
 * about what `authenticate` does with a verdict, not about the cryptography:
 * that is covered offline, end to end, in tokenVerifier.test.ts.
 */
const verifier = vi.hoisted(() => ({
  verifyAccessToken: vi.fn(),
}));

vi.mock("./tokenVerifier", () => verifier);

const makeReq = (headers: Record<string, string> = {}) =>
  ({ headers, path: "/v1/tools" }) as unknown as Request;

const makeRes = () => {
  const res = {
    statusCode: 0,
    body: undefined as unknown,
    headers: {} as Record<string, string>,
    setHeader(k: string, v: string) {
      res.headers[k] = v;
      return res;
    },
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      res.body = payload;
      return res;
    },
  };
  return res as unknown as Response & typeof res;
};

const ok = (payload: Record<string, unknown>) => ({
  ok: true as const,
  payload,
  alg: "RS256",
});

describe("authenticate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("attaches a context built only from verified claims", async () => {
    const { authenticate, getUserContextFromRequest } = await import("./auth");
    verifier.verifyAccessToken.mockResolvedValue(
      ok({
        preferred_username: "martin",
        sub: "a1b2",
        sid: "sess-9",
        azp: "agent-ui",
        org_id: "org-1",
        realm_access: { roles: ["bouc_admin", "bouc_user"] },
      }),
    );

    const req = makeReq({ authorization: "Bearer real.token.here" });
    const res = makeRes();
    const next = vi.fn() as unknown as NextFunction;

    await authenticate(req, res, next);

    expect(next).toHaveBeenCalledOnce();
    expect(res.statusCode).toBe(0);
    expect(getUserContextFromRequest(req)).toEqual({
      userId: "martin",
      orgId: "org-1",
      roles: ["bouc_admin", "bouc_user"],
      accessToken: "real.token.here",
      sub: "a1b2",
      sid: "sess-9",
      azp: "agent-ui",
    });
  });

  it("401s a token that does not verify, and sets no context", async () => {
    const { authenticate, getUserContextFromRequest } = await import("./auth");
    verifier.verifyAccessToken.mockResolvedValue({
      ok: false,
      reason: "ERR_JWS_SIGNATURE_VERIFICATION_FAILED",
    });

    const req = makeReq({ authorization: "Bearer forged.token.here" });
    const res = makeRes();
    const next = vi.fn() as unknown as NextFunction;

    await authenticate(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(401);
    expect(res.headers["WWW-Authenticate"]).toBe(
      'Bearer error="invalid_token"',
    );
    expect(getUserContextFromRequest(req)).toBeNull();
  });

  it("IGNORES x-auth-request-org and x-auth-request-roles", async () => {
    // The whole point of the phase. A verified token with no org and no roles
    // must not pick either up from a header the caller controls.
    const { authenticate, getUserContextFromRequest } = await import("./auth");
    verifier.verifyAccessToken.mockResolvedValue(
      ok({ preferred_username: "martin" }),
    );

    const req = makeReq({
      authorization: "Bearer real.token.here",
      "x-auth-request-org": "a0000000-0000-4000-8000-000000000001",
      "x-auth-request-roles": "bouc_admin,org_admin",
    });
    const res = makeRes();

    await authenticate(req, res, vi.fn() as unknown as NextFunction);

    const ctx = getUserContextFromRequest(req);
    expect(ctx?.orgId).toBeNull();
    expect(ctx?.roles).toEqual([]);
  });

  it("no longer accepts x-auth-request-access-token as a token source", async () => {
    const { authenticate, getUserContextFromRequest } = await import("./auth");

    const req = makeReq({ "x-auth-request-access-token": "real.token.here" });
    const res = makeRes();
    const next = vi.fn() as unknown as NextFunction;

    await authenticate(req, res, next);

    expect(verifier.verifyAccessToken).not.toHaveBeenCalled();
    expect(getUserContextFromRequest(req)).toBeNull();
    // Not a 401 here: the route's own guard answers that. See the next case.
    expect(next).toHaveBeenCalledOnce();
  });

  it("passes a request with no token through, leaving the route to 401", async () => {
    // This is what keeps /health, /metrics and /openapi.json reachable.
    const { authenticate, requireRoles } = await import("./auth");

    const req = makeReq();
    const res = makeRes();
    const next = vi.fn() as unknown as NextFunction;

    await authenticate(req, res, next);
    expect(next).toHaveBeenCalledOnce();
    expect(res.statusCode).toBe(0);

    const guard = requireRoles("bouc_admin");
    guard(req, res, vi.fn() as unknown as NextFunction);
    expect(res.statusCode).toBe(401);
  });

  it("treats a comma-joined Authorization header as no token (Phase 13)", async () => {
    // The tolerance existed only for oauth2-proxy's pass_authorization_header,
    // off since 2026-11-07. A malformed header is not parsed for a token.
    const { authenticate, getUserContextFromRequest } = await import("./auth");

    for (const authorization of [
      "Basic ignored, Bearer real.token.here",
      "Bearer real.token.here, Bearer other.token.here",
    ]) {
      const req = makeReq({ authorization });
      await authenticate(req, makeRes(), vi.fn() as unknown as NextFunction);
      expect(getUserContextFromRequest(req)).toBeNull();
    }
    expect(verifier.verifyAccessToken).not.toHaveBeenCalled();
  });

  it("accepts the scheme in any case (RFC 7235)", async () => {
    const { authenticate } = await import("./auth");
    verifier.verifyAccessToken.mockResolvedValue(
      ok({ preferred_username: "martin" }),
    );
    const req = makeReq({ authorization: "bearer real.token.here" });
    await authenticate(req, makeRes(), vi.fn() as unknown as NextFunction);
    expect(verifier.verifyAccessToken).toHaveBeenCalledWith("real.token.here");
  });

  it("401s rather than 500s when verification throws", async () => {
    // Express 4 does not catch a rejected promise from middleware, so an
    // uncaught error here would hang the request instead of answering it.
    const { authenticate } = await import("./auth");
    verifier.verifyAccessToken.mockRejectedValue(new Error("jwks exploded"));

    const req = makeReq({ authorization: "Bearer real.token.here" });
    const res = makeRes();
    const next = vi.fn() as unknown as NextFunction;

    await authenticate(req, res, next);

    expect(res.statusCode).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("401s a verified token that carries no preferred_username", async () => {
    const { authenticate } = await import("./auth");
    verifier.verifyAccessToken.mockResolvedValue(ok({ sub: "a1b2" }));

    const req = makeReq({ authorization: "Bearer real.token.here" });
    const res = makeRes();

    await authenticate(req, res, vi.fn() as unknown as NextFunction);
    expect(res.statusCode).toBe(401);
  });

  it("requireRoles still 403s a verified caller without the role", async () => {
    const { authenticate, requireRoles } = await import("./auth");
    verifier.verifyAccessToken.mockResolvedValue(
      ok({
        preferred_username: "piuser-1",
        realm_access: { roles: ["public_user"] },
      }),
    );

    const req = makeReq({ authorization: "Bearer real.token.here" });
    const res = makeRes();
    await authenticate(req, res, vi.fn() as unknown as NextFunction);

    requireRoles("bouc_admin")(req, res, vi.fn() as unknown as NextFunction);
    expect(res.statusCode).toBe(403);
  });
});
