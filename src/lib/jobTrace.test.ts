import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  ROOT_CONTEXT,
  TraceFlags,
  context,
  propagation,
  trace,
} from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { activeTraceId, injectTraceContext, withJobSpan } from "./jobTrace";

/**
 * Regression guard for Phase 12, decision A. Measured before (B3): 0 of 30 worker
 * log lines of a run carried a trace_id, because the trace stopped at the enqueue.
 * The job now carries the request's traceparent and the worker runs inside a
 * child of it. No SDK is started here: the API's no-op tracer still propagates a
 * parent span context, which is exactly the property under test.
 */

const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const SPAN_ID = "00f067aa0ba902b7";

beforeAll(() => {
  context.setGlobalContextManager(
    new AsyncLocalStorageContextManager().enable(),
  );
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
});

afterAll(() => {
  context.disable();
  propagation.disable();
});

const requestContext = () =>
  trace.setSpanContext(ROOT_CONTEXT, {
    traceId: TRACE_ID,
    spanId: SPAN_ID,
    traceFlags: TraceFlags.SAMPLED,
  });

describe("injectTraceContext", () => {
  it("writes the active request's traceparent", () => {
    const carrier = context.with(requestContext(), () => injectTraceContext());
    expect(carrier.traceparent).toBe(`00-${TRACE_ID}-${SPAN_ID}-01`);
  });

  it("writes nothing outside a trace", () => {
    expect(injectTraceContext()).toEqual({});
  });
});

describe("withJobSpan", () => {
  it("runs the job inside the request's trace", async () => {
    const carrier = context.with(requestContext(), () => injectTraceContext());

    const seen = await withJobSpan("run.execute", carrier, {}, async () => {
      await new Promise((r) => setTimeout(r, 1));
      return activeTraceId();
    });

    expect(seen).toBe(TRACE_ID);
  });

  it("ignores the worker's ambient context: no carrier, no parent", async () => {
    const seen = await context.with(requestContext(), () =>
      withJobSpan("run.execute", {}, {}, async () => activeTraceId()),
    );
    expect(seen).toBeNull();
  });

  it("rethrows the job's error", async () => {
    await expect(
      withJobSpan("run.execute", {}, {}, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
  });
});
