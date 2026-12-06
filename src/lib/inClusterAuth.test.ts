import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Regression guard for Phase 11 (decision B): agent-api's cluster service token
 * goes only to a host ending with `.svc.cluster.local`. A provider row naming an
 * external endpoint gets no Authorization header, and the withholding is logged.
 */

const getAccessToken = vi.hoisted(() => vi.fn());
const info = vi.hoisted(() => vi.fn());

vi.mock("./tokenManager", () => ({ tokenManager: { getAccessToken } }));
vi.mock("./logger", () => ({
  createComponentLogger: () => ({ info, warn: vi.fn(), debug: vi.fn() }),
}));

const { isInClusterUrl, clusterTokenFor } = await import("./inClusterAuth");

beforeEach(() => {
  vi.clearAllMocks();
  getAccessToken.mockResolvedValue("service-token");
});

describe("isInClusterUrl", () => {
  it.each([
    "http://ollama-chart.default.svc.cluster.local",
    "http://ollama-chart.default.svc.cluster.local:11434/api/chat",
    "https://OLLAMA-CHART.default.svc.cluster.local./",
  ])("in-cluster: %s", (url) => {
    expect(isInClusterUrl(url)).toBe(true);
  });

  it.each([
    "https://api.example.com",
    "http://ollama-chart.default", // short form: works as an endpoint, gets no token
    "http://svc.cluster.local.evil.example",
    "http://evilsvc.cluster.local.attacker.io",
    "not a url",
  ])("not in-cluster: %s", (url) => {
    expect(isInClusterUrl(url)).toBe(false);
  });
});

describe("clusterTokenFor", () => {
  it("returns the service token for an in-cluster endpoint", async () => {
    expect(
      await clusterTokenFor("http://ollama-chart.default.svc.cluster.local"),
    ).toBe("service-token");
    expect(info).not.toHaveBeenCalled();
  });

  it("withholds it from an external endpoint, logs the host only", async () => {
    expect(await clusterTokenFor("https://llm.example.com/v1")).toBeNull();
    expect(getAccessToken).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "llm_auth_withheld",
        host: "llm.example.com",
      }),
      expect.stringContaining("llm_auth_withheld"),
    );
  });
});
