import {
  Attributes,
  ROOT_CONTEXT,
  SpanStatusCode,
  context,
  propagation,
  trace,
} from "@opentelemetry/api";

/**
 * W3C Trace Context across the run queue (Phase 12).
 *
 * BullMQ has no auto-instrumentation, so a worker used to start every run with
 * no context: its calls to admin-api, memory-api and the distiller each began a
 * separate root trace, and the request trace stopped at the enqueue. The
 * enqueueing side now writes `traceparent` (and `tracestate` when present) into
 * the job, and the worker runs the whole run as a child span of that request.
 * A sub-agent is enqueued from inside the worker, so it inherits the same trace
 * with no extra code. A job without the fields (queued before this deploy)
 * starts a root span, as before.
 *
 * Both functions are no-ops when the OpenTelemetry SDK is not started (local dev,
 * tests): the API's default propagator injects nothing and the tracer is a no-op.
 */
export interface TraceCarrier {
  traceparent?: string;
  tracestate?: string;
}

/** The active context as W3C headers, for a job payload. */
export const injectTraceContext = (): TraceCarrier => {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  const out: TraceCarrier = {};
  if (carrier.traceparent) out.traceparent = carrier.traceparent;
  if (carrier.tracestate) out.tracestate = carrier.tracestate;
  return out;
};

const tracer = trace.getTracer("agent-api-server");

/**
 * Run `fn` inside a span whose parent is the context in `carrier`. The parent is
 * set explicitly (never the worker's ambient context), so a run can only ever
 * join the trace of the request that queued it.
 */
export const withJobSpan = <T>(
  name: string,
  carrier: TraceCarrier,
  attributes: Attributes,
  fn: () => Promise<T>,
): Promise<T> => {
  const parent = carrier.traceparent
    ? propagation.extract(ROOT_CONTEXT, carrier)
    : ROOT_CONTEXT;
  return tracer.startActiveSpan(name, { attributes }, parent, async (span) => {
    try {
      return await fn();
    } catch (err) {
      span.recordException(err as Error);
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw err;
    } finally {
      span.end();
    }
  });
};

/** Trace id of the active span, or null when there is none (tracing off). */
export const activeTraceId = (): string | null => {
  const ctx = trace.getActiveSpan()?.spanContext();
  if (!ctx || !trace.isSpanContextValid(ctx)) return null;
  return ctx.traceId;
};
