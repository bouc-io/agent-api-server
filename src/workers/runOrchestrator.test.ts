import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Job } from "bullmq";
import { UnrecoverableError } from "bullmq";
import type { RunExecutionJobData } from "../lib/queue";

/**
 * Regression guard for Phase 10, decision G, in the worker: a run with no usable
 * token FAILS as session_expired. Before, a run without a token (every sub-agent)
 * quietly skipped the org's LLM assignment and instructions and ran on the env-var
 * model as nobody. Also pins vault cleanup: a terminal failure drops the entry, a
 * retryable attempt keeps it, because the retry needs it.
 */

const prismaMock = vi.hoisted(() => ({
  run: { findUnique: vi.fn(), update: vi.fn() },
  assignment: { findUnique: vi.fn() },
  message: { findMany: vi.fn() },
}));
const vault = vi.hoisted(() => ({
  put: vi.fn(),
  get: vi.fn(),
  refresh: vi.fn(),
  copy: vi.fn(),
  delete: vi.fn(),
}));
const fetchAssignmentConfig = vi.hoisted(() => vi.fn());
const fetchInstructions = vi.hoisted(() => vi.fn());
const executePlanner = vi.hoisted(() => vi.fn());

vi.mock("../lib/prisma", () => ({ prisma: prismaMock }));
vi.mock("../lib/redis", () => ({ redis: null, isRedisAvailable: () => false }));
vi.mock("../lib/events", () => ({ publishRunEvent: vi.fn() }));
vi.mock("../lib/runTokenVault", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/runTokenVault")>()),
  runTokenVault: vault,
}));
vi.mock("../services/llm/assignmentConfigClient", () => ({
  fetchAssignmentConfig,
  createLLMClientFromConfig: vi.fn(() => ({})),
}));
vi.mock("../services/instructionClient", () => ({ fetchInstructions }));
vi.mock("../services/planner", () => ({ executePlanner }));
vi.mock("../services/executor", () => ({
  executeLoop: vi.fn(),
  getToolDefinitions: vi.fn(async () => []),
}));
vi.mock("../services/memory/memoryClient", () => ({
  memoryClient: { isEnabled: () => false },
}));
vi.mock("../services/memory/distillationClient", () => ({
  distillationClient: { isEnabled: () => false },
}));
vi.mock("../services/llm/compaction", () => ({
  compactHistory: vi.fn(async () => ({ summarizedCount: 0 })),
}));

const { processRunExecution } = await import("./runOrchestrator");
const { getToolDefinitions } = await import("../services/executor");
const { SessionExpiredError } = await import("../lib/runTokenVault");

const job = (
  data: Partial<RunExecutionJobData> & Record<string, unknown> = {},
  attemptsMade = 0,
) =>
  ({
    data: { runId: "run-1", assignmentId: "a-1", userId: "piuser-1", ...data },
    opts: { attempts: 3 },
    attemptsMade,
  }) as unknown as Job<RunExecutionJobData>;

const failedWith = () =>
  prismaMock.run.update.mock.calls
    .map((c) => c[0].data)
    .find((d) => d.status === "failed");

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.run.findUnique.mockResolvedValue({
    id: "run-1",
    user_id: "piuser-1",
    status: "queued",
    cancel_requested: false,
  });
  prismaMock.assignment.findUnique.mockResolvedValue({ settings: {} });
  prismaMock.message.findMany.mockResolvedValue([]);
  vault.get.mockResolvedValue("vaulted-token");
  vault.delete.mockResolvedValue(undefined);
  fetchAssignmentConfig.mockResolvedValue(null);
  fetchInstructions.mockResolvedValue([]);
  // Stop the run right after the config lookups; nothing past them matters here.
  executePlanner.mockRejectedValue(new Error("stop here"));
});

describe("run worker and the token vault", () => {
  it("fails as session_expired, without retry, when the vault has no token", async () => {
    vault.get.mockResolvedValue(null);

    await expect(processRunExecution(job())).rejects.toBeInstanceOf(
      UnrecoverableError,
    );

    expect(failedWith()?.error).toMatch(/^session_expired/);
    expect(fetchAssignmentConfig).not.toHaveBeenCalled();
    expect(vault.delete).toHaveBeenCalledWith("run-1");
  });

  it("fails as session_expired when admin-api refuses the token, instead of falling back", async () => {
    fetchAssignmentConfig.mockRejectedValue(new SessionExpiredError("401"));

    await expect(processRunExecution(job())).rejects.toBeInstanceOf(
      UnrecoverableError,
    );

    expect(failedWith()?.error).toMatch(/^session_expired/);
    expect(executePlanner).not.toHaveBeenCalled();
  });

  it("uses the vaulted token for the lookups", async () => {
    await expect(processRunExecution(job())).rejects.toThrow("stop here");

    expect(fetchAssignmentConfig).toHaveBeenCalledWith(
      "agent_plan",
      "vaulted-token",
    );
    expect(fetchInstructions).toHaveBeenCalledWith("vaulted-token");
  });

  it("never reads a token left in the job payload (Phase 13)", async () => {
    // The Phase 10 fallback is gone: with an empty vault, a payload token does not
    // rescue the run, it fails as session_expired.
    vault.get.mockResolvedValue(null);

    await expect(
      processRunExecution(job({ accessToken: "legacy-token" })),
    ).rejects.toBeInstanceOf(UnrecoverableError);

    expect(failedWith()?.error).toMatch(/^session_expired/);
    expect(fetchAssignmentConfig).not.toHaveBeenCalled();
  });

  it("keeps the entry after a retryable failure, since the retry needs it", async () => {
    await expect(processRunExecution(job({}, 0))).rejects.toThrow("stop here");

    expect(vault.delete).not.toHaveBeenCalled();
  });

  it("drops the entry when the last attempt fails", async () => {
    await expect(processRunExecution(job({}, 2))).rejects.toThrow("stop here");

    expect(vault.delete).toHaveBeenCalledWith("run-1");
  });

  it("drops the entry when the run was cancelled before it started", async () => {
    prismaMock.run.findUnique.mockResolvedValue({
      id: "run-1",
      status: "queued",
      cancel_requested: true,
    });

    await processRunExecution(job());

    expect(vault.delete).toHaveBeenCalledWith("run-1");
  });
});

describe("MCP org scope (Phase 9, step 9.4)", () => {
  it("asks for the tools of the run's org, read from the Run row, not the job", async () => {
    prismaMock.run.findUnique.mockResolvedValue({
      id: "run-1",
      user_id: "piuser-1",
      org_id: "org-from-run-row",
      status: "queued",
      cancel_requested: false,
    });

    await expect(
      processRunExecution(job({ orgId: "org-from-job-payload" })),
    ).rejects.toThrow("stop here");

    expect(getToolDefinitions).toHaveBeenCalledWith(
      undefined,
      "org-from-run-row",
    );
  });
});
