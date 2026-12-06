import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Regression guard for Phase 9, step 9.4. Before it, agent-api kept one global
 * pool of MCP tools and offered every one of them to every run, whatever the
 * run's org. Now a tool carries its server's org: a run is offered its own org's
 * tools plus the platform-wide ones, and the proxy refuses a call to another
 * org's server even when the model names that tool without being offered it.
 */

const axiosGet = vi.hoisted(() => vi.fn());
const callTool = vi.hoisted(() => vi.fn());

vi.mock("axios", () => ({ default: { get: axiosGet } }));
vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
  Client: class {
    async connect() {}
    async close() {}
    async listTools() {
      return {
        tools: [{ name: "lookup", inputSchema: { type: "object" } }],
      };
    }
    callTool = callTool;
  },
}));
vi.mock("@modelcontextprotocol/sdk/client/streamableHttp.js", () => ({
  StreamableHTTPClientTransport: class {},
}));
vi.mock("@modelcontextprotocol/sdk/client/sse.js", () => ({
  SSEClientTransport: class {},
}));
vi.mock("../../lib/prisma", () => ({ prisma: {} }));

const { McpClientManager } = await import("./mcpClientManager");
const { toolRegistry } = await import("../tools/registry");

const ORG_A = "a0000000-0000-4000-8000-000000000001";
const ORG_B = "a0000000-0000-4000-8000-000000000002";

const server = (name: string, org_id: string | null | undefined) => ({
  id: name,
  name,
  url: `https://${name}.example/mcp`,
  transport: "http",
  auth_token: null,
  ...(org_id !== undefined && { org_id }),
});

const names = (defs: Array<{ function: { name: string } }>) =>
  defs.map((d) => d.function.name).sort();

let manager: InstanceType<typeof McpClientManager>;

beforeEach(async () => {
  vi.clearAllMocks();
  process.env.ADMIN_API_URL = "http://admin.test";
  process.env.MCP_SYNC_INTERVAL_MS = "0";
  callTool.mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
  axiosGet.mockResolvedValue({
    data: {
      servers: [
        server("shared", null),
        server("alpha", ORG_A),
        server("beta", ORG_B),
      ],
    },
  });
  await manager?.shutdown();
  manager = new McpClientManager();
  await manager.initialize();
});

describe("which MCP tools a run is offered", () => {
  it("its own org's tools plus the platform-wide ones", () => {
    expect(names(manager.getMcpToolDefinitions(ORG_A))).toEqual([
      "alpha__lookup",
      "shared__lookup",
    ]);
    expect(names(manager.getMcpToolDefinitions(ORG_B))).toEqual([
      "beta__lookup",
      "shared__lookup",
    ]);
  });

  it("a run with no org gets the platform-wide tools only", () => {
    expect(names(manager.getMcpToolDefinitions(null))).toEqual([
      "shared__lookup",
    ]);
  });

  it("an admin-api without org_id (before 9.4) makes every server platform-wide", async () => {
    axiosGet.mockResolvedValue({
      data: { servers: [server("legacy", undefined)] },
    });
    await manager.reload();

    expect(names(manager.getMcpToolDefinitions(ORG_B))).toEqual([
      "legacy__lookup",
    ]);
  });
});

describe("the proxy enforces the org at call time", () => {
  const call = (tool: string, orgId: string | null) =>
    toolRegistry.execute(
      tool,
      {},
      { runId: "r1", assignmentId: "a1", orgId, timeout: 1000 },
    );

  it("refuses another org's tool, without calling the server", async () => {
    const res = await call("beta__lookup", ORG_A);

    expect(res.success).toBe(false);
    expect(res.error).toMatch(/not available to this organization/);
    expect(callTool).not.toHaveBeenCalled();
  });

  it("refuses an org's tool to a run with no org", async () => {
    const res = await call("alpha__lookup", null);

    expect(res.success).toBe(false);
    expect(callTool).not.toHaveBeenCalled();
  });

  it("runs the run's own org's tool and the platform-wide one", async () => {
    expect((await call("alpha__lookup", ORG_A)).success).toBe(true);
    expect((await call("shared__lookup", ORG_B)).success).toBe(true);
    expect(callTool).toHaveBeenCalledTimes(2);
  });
});
