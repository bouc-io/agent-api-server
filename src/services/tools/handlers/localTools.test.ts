import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ToolContext } from "../../../types/tool";

/**
 * The built-in tools that never leave the process (text_extract, json_query, echo)
 * or only talk to our own services (scratchpad, memory_search, spawn_subagent,
 * code_execute). Their collaborators are mocked at the module boundary.
 */

const { mockPrisma } = await vi.hoisted(() => import("../../../test/helpers"));
const prisma = vi.hoisted(() =>
  mockPrisma({
    scratchpad: ["upsert", "findUnique", "findMany"],
    run: ["findUnique"],
  }),
);
const sandbox = vi.hoisted(() => ({ run: vi.fn() }));
const memory = vi.hoisted(() => ({
  isEnabled: vi.fn(),
  searchMemories: vi.fn(),
}));
const runSubagent = vi.hoisted(() => vi.fn());
const register = vi.hoisted(() => {
  // builtinHandlers is computed at import time.
  process.env.ALLOW_CODE_EXECUTE = "true";
  return vi.fn();
});

vi.mock("../../../lib/prisma", () => ({ prisma }));
vi.mock("../../sandbox/dockerSandboxRunner", () => ({
  getSandboxRunner: () => sandbox,
}));
vi.mock("../../memory/memoryClient", () => ({ memoryClient: memory }));
vi.mock("../../subagent/subagentRunner", () => ({ runSubagent }));
vi.mock("../registry", () => ({ toolRegistry: { register } }));

const handlers = await import("./index");
const { getAvailableAPIIds, isValidAPIId, getPreConfiguredAPI } =
  await import("./apiRegistry");
const {
  textExtractTool,
  jsonQueryTool,
  echoTool,
  scratchpadWriteTool,
  scratchpadReadTool,
  codeExecuteTool,
  memorySearchTool,
  spawnSubagentTool,
} = handlers;

const CTX: ToolContext = {
  runId: "run-1",
  assignmentId: "a-1",
  userId: "piuser-1",
  accessToken: "user-jwt",
};

beforeEach(() => {
  vi.clearAllMocks();
  process.env.ALLOW_CODE_EXECUTE = "true";
});

describe("registerBuiltinTools", () => {
  it("registers every built-in handler, code_execute included when allowed", () => {
    handlers.registerBuiltinTools();
    const names = register.mock.calls.map(([h]) => h.name);
    expect(names).toEqual(handlers.builtinHandlers.map((h) => h.name));
    expect(names).toContain("code_execute");
    expect(names).toContain("scratchpad_read");
  });
});

describe("text_extract", () => {
  const run = (args: Record<string, unknown>) =>
    textExtractTool.execute({ text: "a1 b22 c333", ...args }, CTX);

  it.each([
    [{ text: "" }, "Missing required parameter: text"],
    [{ pattern: "" }, "Missing required parameter: pattern"],
    [{ pattern: "x" }, "Missing required parameter: operation"],
    [{ pattern: "x", operation: "split" }, /Invalid operation: "split"/],
    [
      { pattern: "x", operation: "find_all", text: "z".repeat(100_001) },
      /Text too long/,
    ],
    [
      { pattern: "x", operation: "find_all", flags: "gx" },
      /Invalid regex flags/,
    ],
    [{ pattern: "(", operation: "find_all" }, /Invalid regex pattern/],
    [{ pattern: "x", operation: "replace" }, /replacement \(required/],
  ])("rejects %j", async (args, error) => {
    const r = await run(args);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(error);
  });

  it("finds all matches, adding the global flag when missing", async () => {
    const r = await run({ pattern: "\\d+", operation: "find_all", flags: "i" });
    expect(r.output).toEqual({ matches: ["1", "22", "333"], count: 3 });
  });

  it("finds the first match and its index", async () => {
    expect(
      (await run({ pattern: "b\\d+", operation: "find_first" })).output,
    ).toEqual({
      match: "b22",
      index: 3,
    });
    expect(
      (await run({ pattern: "zzz", operation: "find_first" })).output,
    ).toEqual({
      match: null,
      index: null,
    });
  });

  it("extracts named and indexed groups", async () => {
    const r = await run({
      pattern: "(?<letter>[a-z])(\\d+)",
      operation: "extract_groups",
    });
    expect(r.output).toMatchObject({
      count: 3,
      matches: [
        { full: "a1", groups: { letter: "a" }, indexed: ["a", "1"] },
        expect.anything(),
        expect.anything(),
      ],
    });
  });

  it("replaces with backreferences and counts replacements", async () => {
    const r = await run({
      pattern: "([a-z])(\\d+)",
      operation: "replace",
      replacement: "$2$1",
      flags: "",
    });
    expect(r.output).toEqual({ result: "1a 22b 333c", replacement_count: 3 });
  });
});

describe("json_query", () => {
  const DATA = {
    results: [
      { url: "u1", n: 1 },
      { url: "u2", n: 2 },
    ],
    meta: null,
  };
  const run = (args: Record<string, unknown>) =>
    jsonQueryTool.execute(args, CTX);

  it.each([
    ["results[1].url", "u2", "string"],
    ["'results[0].n'", 1, "number"],
    ['"meta"', null, "object"],
  ])("resolves %s", async (path, result, type) => {
    const r = await run({ data: JSON.stringify(DATA), path });
    expect(r.output).toMatchObject({ result, type });
  });

  it("collects a wildcard into an array with a count", async () => {
    const r = await run({ data: DATA, path: "results[*].url" });
    expect(r.output).toMatchObject({
      result: ["u1", "u2"],
      type: "array",
      count: 2,
    });
  });

  it("uses default_value for a missing path", async () => {
    const r = await run({ data: DATA, path: "nope", default_value: 0 });
    expect(r.output).toMatchObject({ result: 0, used_default: true });
  });

  it.each([
    [{ path: "x" }, "Missing required parameter: data"],
    [{ data: DATA }, "Missing required parameter: path"],
    [
      { data: "{bad", path: "x" },
      "Invalid JSON string provided in data parameter",
    ],
    [
      { data: DATA, path: "results.0.url.deep" },
      'Path "results.0.url.deep" not found in data',
    ],
    [{ data: DATA, path: "meta.x" }, 'Path "meta.x" not found in data'],
    [
      { data: DATA, path: "results.x[*]" },
      'Path "results.x[*]" not found in data',
    ],
    [{ data: { a: 1 }, path: "a[*]" }, 'Path "a[*]" not found in data'],
    [{ data: { a: { b: 1 } }, path: "a[0]" }, 'Path "a[0]" not found in data'],
  ])("fails for %j", async (args, error) => {
    expect((await run(args)).error).toBe(error);
  });
});

describe("echo", () => {
  it("echoes a message and requires one", async () => {
    expect(
      (await echoTool.execute({ message: "hi" }, CTX)).output,
    ).toMatchObject({
      echoed_message: "hi",
    });
    expect((await echoTool.execute({}, CTX)).success).toBe(false);
  });
});

describe("apiRegistry", () => {
  it("lists and validates the pre-configured APIs", () => {
    expect(getAvailableAPIIds()).toEqual([
      "open_meteo_weather",
      "open_meteo_geocoding",
    ]);
    expect(isValidAPIId("open_meteo_geocoding")).toBe(true);
    expect(isValidAPIId("nope")).toBe(false);
    expect(getPreConfiguredAPI("nope")).toBeUndefined();
  });
});

describe("scratchpad", () => {
  it("upserts a note keyed by assignment", async () => {
    prisma.scratchpad.upsert.mockResolvedValue({});
    const r = await scratchpadWriteTool.execute(
      { key: " plan ", content: "step 1" },
      CTX,
    );
    expect(r.output).toEqual({ key: "plan", bytes: 6, status: "saved" });
    expect(prisma.scratchpad.upsert).toHaveBeenCalledWith({
      where: { assignment_id_key: { assignment_id: "a-1", key: "plan" } },
      update: { content: "step 1" },
      create: { assignment_id: "a-1", key: "plan", content: "step 1" },
    });
  });

  it.each([
    [{ key: " " }, 'A non-empty "key" is required.'],
    [{ key: "k", content: "x".repeat(100_001) }, /character limit/],
  ])("refuses to write %j", async (args, error) => {
    expect((await scratchpadWriteTool.execute(args, CTX)).error).toMatch(error);
  });

  it("reports a database error on write and on read", async () => {
    prisma.scratchpad.upsert.mockRejectedValue(new Error("db down"));
    prisma.scratchpad.findMany.mockRejectedValue("weird");
    expect(
      (await scratchpadWriteTool.execute({ key: "k", content: "c" }, CTX))
        .error,
    ).toBe("Failed to write scratchpad: db down");
    expect((await scratchpadReadTool.execute({}, CTX)).error).toBe(
      "Failed to read scratchpad: unknown error",
    );
  });

  it("reads one note, a missing note, or the list of keys", async () => {
    const updated_at = new Date();
    prisma.scratchpad.findUnique
      .mockResolvedValueOnce({ content: "step 1", updated_at })
      .mockResolvedValueOnce(null);
    prisma.scratchpad.findMany.mockResolvedValue([{ key: "plan", updated_at }]);

    expect(
      (await scratchpadReadTool.execute({ key: "plan" }, CTX)).output,
    ).toEqual({
      key: "plan",
      found: true,
      content: "step 1",
      updated_at,
    });
    expect(
      (await scratchpadReadTool.execute({ key: "gone" }, CTX)).output,
    ).toEqual({
      key: "gone",
      found: false,
      content: null,
    });
    expect((await scratchpadReadTool.execute({}, CTX)).output).toEqual({
      keys: [{ key: "plan", updated_at }],
    });
  });
});

describe("code_execute", () => {
  const run = (args: Record<string, unknown>) =>
    codeExecuteTool.execute(args, CTX);
  const result = (over: Record<string, unknown> = {}) => ({
    stdout: "4\n",
    stderr: "",
    exitCode: 0,
    timedOut: false,
    ...over,
  });

  it("is disabled unless ALLOW_CODE_EXECUTE is true", async () => {
    process.env.ALLOW_CODE_EXECUTE = "false";
    expect((await run({ code: "print(1)" })).error).toMatch(/disabled/);
  });

  it.each([
    [
      { language: "ruby", code: "p 1" },
      "Unsupported language 'ruby'. Supported: python, node.",
    ],
    [{ code: "   " }, "No code provided."],
  ])("refuses %j", async (args, error) => {
    expect((await run(args)).error).toBe(error);
  });

  it("runs python by default and clamps the timeout", async () => {
    sandbox.run.mockResolvedValue(result());
    const r = await run({ code: "print(2+2)", stdin: "in", timeout_ms: 5 });
    expect(sandbox.run).toHaveBeenCalledWith({
      language: "python",
      code: "print(2+2)",
      stdin: "in",
      timeoutMs: 1000,
    });
    expect(r).toMatchObject({
      success: true,
      output: { stdout: "4\n", exit_code: 0 },
    });
    expect(r.error).toBeUndefined();
  });

  it("reports a timeout, a non-zero exit and a sandbox failure", async () => {
    sandbox.run
      .mockResolvedValueOnce(result({ timedOut: true, exitCode: null }))
      .mockResolvedValueOnce(result({ exitCode: 2 }))
      .mockRejectedValueOnce(new Error("docker not found"));

    expect(
      (await run({ language: "NODE", code: "x", timeout_ms: 120_000 })).error,
    ).toBe("Execution timed out after 60000ms");
    expect((await run({ code: "x" })).error).toBe("Process exited with code 2");
    expect((await run({ code: "x" })).error).toBe(
      "Sandbox error: docker not found",
    );
  });
});

describe("memory_search", () => {
  const run = (args: Record<string, unknown>, ctx: ToolContext = CTX) =>
    memorySearchTool.execute(args, ctx);

  it("requires a query", async () => {
    expect((await run({ query: "  " })).error).toBe(
      "Missing required parameter: query",
    );
  });

  it("says when the memory service is off", async () => {
    memory.isEnabled.mockReturnValue(false);
    expect((await run({ query: "x" })).output).toMatchObject({
      available: false,
      count: 0,
    });
  });

  it("requires a user", async () => {
    memory.isEnabled.mockReturnValue(true);
    const r = await run({ query: "x" }, { ...CTX, userId: undefined });
    expect(r.error).toMatch(/requires a user context/);
  });

  it("forwards the user's token and caps the limit", async () => {
    memory.isEnabled.mockReturnValue(true);
    memory.searchMemories.mockResolvedValue([
      {
        id: "m1",
        content: "likes tea",
        confidence: 0.9,
        category: "preference",
      },
    ]);
    const r = await run({ query: "drinks", limit: 50 });

    expect(memory.searchMemories).toHaveBeenCalledWith(
      "drinks",
      "piuser-1",
      "user-jwt",
      10,
    );
    expect(r.output).toEqual({
      available: true,
      query: "drinks",
      memories: [{ id: "m1", content: "likes tea", confidence: 0.9 }],
      count: 1,
    });
  });

  it("reports a memory service failure", async () => {
    memory.isEnabled.mockReturnValue(true);
    memory.searchMemories
      .mockRejectedValueOnce(new Error("401"))
      .mockRejectedValueOnce(new Error(""));
    expect((await run({ query: "x" })).error).toBe("Memory search failed: 401");
    expect((await run({ query: "x" })).error).toBe(
      "Memory search failed: Unknown error contacting memory service",
    );
  });
});

describe("spawn_subagent", () => {
  it("requires a goal", async () => {
    expect((await spawnSubagentTool.execute({ goal: " " }, CTX)).success).toBe(
      false,
    );
  });

  it("runs a child with the parent's user and org and returns its answer", async () => {
    prisma.run.findUnique.mockResolvedValue({
      user_id: "owner",
      org_id: "org-9",
    });
    runSubagent.mockResolvedValue({
      success: true,
      response: "child answer",
      childRunId: "run-2",
      childAssignmentId: "a-2",
      status: "completed",
    });

    const r = await spawnSubagentTool.execute(
      { goal: " research ", context: "background" },
      { ...CTX, userId: undefined },
    );

    expect(runSubagent).toHaveBeenCalledWith({
      parentAssignmentId: "a-1",
      parentRunId: "run-1",
      userId: "owner",
      orgId: "org-9",
      goal: "research",
      contextText: "background",
    });
    expect(r.output).toEqual({
      response: "child answer",
      child_run_id: "run-2",
      child_assignment_id: "a-2",
      status: "completed",
    });
  });

  it("reports a failed child", async () => {
    prisma.run.findUnique.mockResolvedValue(null);
    runSubagent.mockResolvedValue({
      success: false,
      childRunId: "run-2",
      status: "failed",
      error: "depth limit",
    });
    const r = await spawnSubagentTool.execute({ goal: "g" }, CTX);
    expect(r).toEqual({
      success: false,
      output: { child_run_id: "run-2", status: "failed" },
      error: "depth limit",
    });
  });
});
