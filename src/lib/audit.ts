import { logger } from "./logger";
import { activeTraceId } from "./jobTrace";
import type { UserContext } from "./auth";

/**
 * Audit trail (Phase 12). One JSON line per security-relevant action, written
 * through the service logger with `component: "audit"` and `audit: true`, so a
 * single query (`audit = true`) finds every record across services.
 *
 * The record separates WHO acted (`actor`, from the verified token) from WHAT
 * or WHOM it was done to (`subject`), which is the subject/actor split of
 * RFC 8693 section 4.1 without minting delegation tokens. Denials are recorded
 * too: they are what shows an authorization probe.
 *
 * Never put a token, a secret or a request body in `details`. Secret fields are
 * named (`changed: ["api_key"]`), never valued. Same helper, copied, in
 * admin-api-server (code is shared by copy in this workspace).
 */
export type AuditOutcome = "success" | "denied" | "failed";

export interface AuditSubject {
  type: string;
  id?: string | null;
  [key: string]: unknown;
}

export interface AuditEvent {
  action: string;
  outcome: AuditOutcome;
  subject?: AuditSubject;
  orgId?: string | null;
  runId?: string | null;
  reason?: string;
  details?: Record<string, unknown>;
}

const auditLog = logger.child({ component: "audit", audit: true });

export const audit = (
  actor: UserContext | null | undefined,
  event: AuditEvent,
): void => {
  const record: Record<string, unknown> = {
    action: event.action,
    outcome: event.outcome,
    actor: actor
      ? { sub: actor.sub, preferred_username: actor.userId }
      : { sub: null, preferred_username: null },
    subject: event.subject ?? null,
    org_id: event.orgId ?? actor?.orgId ?? null,
    session_id: actor?.sid ?? null,
  };
  if (event.runId) record.run_id = event.runId;
  if (event.reason) record.reason = event.reason;
  if (event.details) record.details = event.details;
  const traceId = activeTraceId();
  if (traceId) record.trace_id = traceId;

  auditLog.info(record, `audit: ${event.action} ${event.outcome}`);
};
