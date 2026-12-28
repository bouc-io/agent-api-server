import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Who a log line is about, carried through the async call chain (Phase 12).
 *
 * `authenticate` opens a scope per request and the run worker opens one per run,
 * so every line logged inside either carries `user_id` and `org_id` without each
 * call site passing them. `trace_id` / `span_id` are NOT here: the OpenTelemetry
 * pino instrumentation already adds them from the active span.
 */
export interface LogIdentity {
  userId?: string | null;
  orgId?: string | null;
}

const store = new AsyncLocalStorage<LogIdentity>();

/** Run `fn` with this identity attached to every log line inside it. */
export const runWithLogIdentity = <T>(identity: LogIdentity, fn: () => T): T =>
  store.run(identity, fn);

/** Fields for pino's `mixin`: only the ones that are set. */
export const logIdentityFields = (): Record<string, string> => {
  const identity = store.getStore();
  if (!identity) return {};
  const fields: Record<string, string> = {};
  if (identity.userId) fields.user_id = identity.userId;
  if (identity.orgId) fields.org_id = identity.orgId;
  return fields;
};
