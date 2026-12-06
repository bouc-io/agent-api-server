import { Response } from "express";
import type { UserContext } from "../lib/auth";
import { getMinValiditySeconds, hasStartValidity } from "../lib/runTokenVault";

/**
 * Shared by the two paths that start a queued run (POST .../runs and
 * POST .../messages), so the enqueue rules cannot drift between them.
 */

/**
 * Refuse to start a run with a token about to expire. Answers
 * `401 token_near_expiry` with an RFC 6750 section 3 challenge and returns true
 * when it did.
 *
 * Called BEFORE anything is written: a client that refreshes and retries must not
 * leave a duplicate message or an orphan run behind. agent-cli refreshes and
 * retries once on a 401; the UIs ask /oauth2/auth again.
 */
export function refuseNearExpiry(res: Response, token: string): boolean {
  if (hasStartValidity(token)) return false;
  const min = getMinValiditySeconds();
  res.setHeader(
    "WWW-Authenticate",
    `Bearer error="invalid_token", error_description="The access token expires in less than ${min}s; refresh it and retry"`,
  );
  res.status(401).json({
    error: {
      code: "token_near_expiry",
      message: `The access token expires in less than ${min} seconds. Refresh it and retry.`,
    },
  });
  return true;
}

/** The identity columns a run records from the verified token. */
export function runIdentity(ctx: UserContext): {
  sub: string | null;
  session_id: string | null;
  client_id: string | null;
} {
  return { sub: ctx.sub, session_id: ctx.sid, client_id: ctx.azp };
}
