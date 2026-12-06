import { describe, expect, it } from "vitest";
import { isUntracedPath } from "./tracing";

describe("isUntracedPath", () => {
  it.each([
    "/health",
    "/health/live",
    "/health/ready",
    "/healthz",
    "/metrics",
    "/metrics/",
    "/metrics?x=1",
    "/v1/portal/health/live",
    "/v1/portal/health/ready",
  ])("ignores probe and scrape path %s", (path) => {
    expect(isUntracedPath(path)).toBe(true);
  });

  it.each([
    undefined,
    "/",
    "/v1/admin/system/health",
    "/v1/chats/health",
    "/v1/admin/llm-providers/1",
    "/healthcheck",
    "/health/live/extra",
    "/metrics.json",
  ])("traces %s", (path) => {
    expect(isUntracedPath(path)).toBe(false);
  });
});
