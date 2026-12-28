import { Request, Response, NextFunction } from "express";
import { createComponentLogger } from "./logger";
import { verifyAccessToken } from "./tokenVerifier";
import { runWithLogIdentity } from "./logContext";

const log = createComponentLogger("auth");

export interface UserContext {
  userId: string;
  orgId: string | null;
  roles: string[];
  accessToken: string;
  /** `sub`: the stable Keycloak user id. `userId` is the username, which can be renamed. */
  sub: string | null;
  /** `sid`: the SSO session this token belongs to. */
  sid: string | null;
  /** `azp`: the client that requested the token. */
  azp: string | null;
}

/**
 * Request carrying the context `authenticate` resolved. Declared locally rather
 * than through a global Express augmentation so the type stays visible where it
 * is used.
 */
interface AuthedRequest extends Request {
  userContext?: UserContext;
}

/**
 * Pull the bearer token out of the Authorization header: exactly
 * `Bearer <token>` (scheme case-insensitive, RFC 7235 section 2.1), nothing else.
 *
 * Phase 13 removed the comma-joined tolerance. It existed only because
 * oauth2-proxy's `pass_authorization_header` added a second Authorization header
 * beside the caller's and Envoy joined them with ", ". That flag has been off
 * since 2026-11-07 (and `set_authorization_header` since 2026-11-15), so a
 * comma-joined header is now malformed and is treated as no token at all.
 *
 * `x-auth-request-access-token` is deliberately NOT read. It carried the same
 * signed JWT, so it was never a forgery risk, but one token source is the point:
 * every client (the six UIs and agent-cli) already sends Authorization as well.
 */
const extractBearer = (req: Request): string | null => {
  const authHeader = req.headers.authorization;
  if (!authHeader) return null;

  const match = /^Bearer +(\S+)$/i.exec(authHeader.trim());
  return match ? match[1] : null;
};

/**
 * Build the user context from VERIFIED claims only.
 *
 * The `x-auth-request-org` and `x-auth-request-roles` fallbacks are gone. They
 * were an `||` over two authorities, which makes a system's strength the weaker
 * of the two: with signature verification in place they would have become the
 * only remaining way to assert an org or a role without proving it.
 */
const contextFromClaims = (
  payload: Record<string, unknown>,
  token: string,
): UserContext | null => {
  const userId =
    typeof payload.preferred_username === "string"
      ? payload.preferred_username
      : null;
  if (!userId) return null;

  const realmAccess = payload.realm_access as
    | { roles?: unknown[] }
    | undefined
    | null;

  return {
    userId,
    orgId: typeof payload.org_id === "string" ? payload.org_id : null,
    roles: Array.isArray(realmAccess?.roles)
      ? realmAccess.roles.filter((r): r is string => typeof r === "string")
      : [],
    accessToken: token,
    sub: typeof payload.sub === "string" ? payload.sub : null,
    sid: typeof payload.sid === "string" ? payload.sid : null,
    azp: typeof payload.azp === "string" ? payload.azp : null,
  };
};

/**
 * Verify the bearer token once per request and attach the resulting context.
 *
 * Two deliberate behaviours:
 *  - **No token: continue without a context.** Routes that need identity still
 *    answer 401, through `requireRoles` or their own null check, so the
 *    public/private split of every existing route is unchanged. Making this
 *    middleware reject outright would put /health and /openapi.json behind auth.
 *  - **A token that fails verification: 401 immediately.** A presented-but-invalid
 *    token is never acceptable, and treating it as anonymous would make an expired
 *    session indistinguishable from no session.
 *
 * Verifying here rather than in `getUserContextFromRequest` also fixes the
 * double work Phase 0 observed: that helper is called twice per request, once by
 * `requireRoles` and once by the controller, so inline verification would have
 * meant two verifications per request.
 */
export const authenticate = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  const token = extractBearer(req);
  if (!token) return next();

  try {
    const result = await verifyAccessToken(token);

    if (!result.ok) {
      log.warn(
        {
          verify_reason: result.reason,
          iss: result.claimed?.iss,
          aud: result.claimed?.aud,
          azp: result.claimed?.azp,
          path: req.path,
        },
        "Rejected an unverifiable token",
      );
      res.setHeader("WWW-Authenticate", 'Bearer error="invalid_token"');
      res.status(401).json({
        error: { code: "UNAUTHORIZED", message: "Missing or invalid token" },
      });
      return;
    }

    const ctx = contextFromClaims(
      result.payload as Record<string, unknown>,
      token,
    );
    if (!ctx) {
      log.warn(
        { azp: result.payload.azp, path: req.path },
        "Verified token carries no preferred_username",
      );
      res.setHeader("WWW-Authenticate", 'Bearer error="invalid_token"');
      res.status(401).json({
        error: { code: "UNAUTHORIZED", message: "Missing or invalid token" },
      });
      return;
    }

    (req as AuthedRequest).userContext = ctx;
    // Every line logged for the rest of this request carries user_id and org_id.
    runWithLogIdentity({ userId: ctx.userId, orgId: ctx.orgId }, () => next());
  } catch (err) {
    // Express 4 does not catch a rejected promise from middleware, so an error
    // escaping here would hang the request rather than answer it.
    log.error({ err, path: req.path }, "Token verification errored");
    res.status(401).json({
      error: { code: "UNAUTHORIZED", message: "Missing or invalid token" },
    });
  }
};

/**
 * Read the context `authenticate` resolved. Synchronous, so the ~75 call sites
 * in controllers and routes are unchanged; the verification they depend on has
 * already happened in middleware.
 */
export const getUserContextFromRequest = (req: Request): UserContext | null =>
  (req as AuthedRequest).userContext ?? null;

/**
 * Extract userId from request (backward compatible wrapper).
 */
export const getUserIdFromRequest = (req: Request): string | null => {
  const context = getUserContextFromRequest(req);
  return context?.userId || null;
};

/**
 * Middleware: require at least one of the specified roles.
 * Pass no roles to require only a valid token (any authenticated user).
 * Must run after `authenticate`.
 */
export const requireRoles =
  (...allowed: string[]) =>
  (req: Request, res: Response, next: NextFunction) => {
    const ctx = getUserContextFromRequest(req);
    if (!ctx) {
      return res.status(401).json({
        error: { code: "UNAUTHORIZED", message: "Missing or invalid token" },
      });
    }
    if (allowed.length > 0 && !ctx.roles.some((r) => allowed.includes(r))) {
      return res.status(403).json({
        error: { code: "FORBIDDEN", message: "Insufficient permissions" },
      });
    }
    next();
  };
