import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Job } from "bullmq";
import type { RunExecutionJobData } from "../lib/queue";

/**
 * The run worker end to end, every collaborator mocked: the direct-response path for a
 * zero-step plan, the executor path, history compaction, memory retrieval and its
 * snapshot, token accounting, distillation, the cancellation checkpoints, and the
 * BullMQ worker wiring. runOrchestrator.test.ts keeps the token-vault guards.
 */

const prisma = vi.hoisted(() => ({
  run: { findUnique: vi.fn(), update: vi.fn() },
  assignment: { findUnique: vi.fn() },
  message: { findMany: vi.fn(), create: vi.fn() },
  runStep: { create: vi.fn() },
}));
const state = vi.hoisted(() => ({
  redis: null as object | null,
  memoryEnabled: false,
  distillEnabled: false,
}));
const vault = vi.hoisted(() => ({ get: vi.fn(), delete: vi.fn() }));
const publishRunEvent = vi.hoisted(() => vi.fn());
const fetchAssignmentConfig = vi.hoisted(() => vi.fn());
const createLLMClientFromConfig = vi.hoisted(() => vi.fn());
const fetchInstructions = vi.hoisted(() => vi.fn());
const executePlanner = vi.hoisted(() => vi.fn());
const executeLoop = vi.hoisted(() => vi.fn());
const getToolDefinitions = vi.hoisted(() => vi.fn());
const retrieveMemories = vi.hoisted(() => vi.fn());
const triggerDistillation = vi.hoisted(() => vi.fn());
const compactHistory = vi.hoisted(() => vi.fn());
const workers = vi.hoisted(
  () =>
    [] as Array<{
      args: unknown[];
      handlers: Record<string, (...a: unknown[]) => void>;
    }>,
);

vi.mock("bullmq", async (importOriginal) => ({
  ...(await importOriginal<typeof import("bullmq")>()),
  Worker: class {
    handlers: Record<string, (...a: unknown[]) => void> = {};
    constructor(...args: unknown[]) {
      workers.push({ args, handlers: this.handlers });
    }
    on(event: string, cb: (...a: unknown[]) => void) {
      this.handlers[event] = cb;
      return this;
    }
  },
}));
vi.mock("../lib/prisma", () => ({ prisma }));
vi.mock("../lib/redis", () => ({
  get redis() {
    return state.redis;
  },
  isRedisAvailable: () => false,
}));
vi.mock("../lib/events", () => ({ publishRunEvent }));
vi.mock("../lib/runTokenVault", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/runTokenVault")>()),
  runTokenVault: vault,
}));
vi.mock("../services/llm/assignmentConfigClient", () => ({
  fetchAssignmentConfig,
  createLLMClientFromConfig,
}));
vi.mock("../services/instructionClient", () => ({ fetchInstructions }));
vi.mock("../services/planner", () => ({ executePlanner }));
vi.mock("../services/executor", () => ({ executeLoop, getToolDefinitions }));
vi.mock("../services/memory/memoryClient", () => ({
  memoryClient: {
    isEnabled: () => state.memoryEnabled,
    retrieveMemories,
  },
}));
vi.mock("../services/memory/distillationClient", () => ({
  distillationClient: {
    isEnabled: () => state.distillEnabled,
    triggerDistillation,
  },
}));
vi.mock("../services/llm/compaction", () => ({ compactHistory }));

const { processRunExecution, createRunOrchestratorWorker } =
  await import("./runOrchestrator");

const job = (data: Partial<RunExecutionJobData> = {}, attemptsMade = 0) =>
  ({
    data: {
      runId: "run-1",
      assignmentId: "a-1",
      userId: "piuser-1",
      orgId: "org-1",
      ...data,
    },
    opts: {},
    attemptsMade,
  }) as unknown as Job<RunExecutionJobData>;

const usage = (p: number, c: number) => ({
  prompt_tokens: p,
  completion_tokens: c,
  total_tokens: p + c,
  llm_calls: 1,
});
const PLAN_STEPS = {
  goal: "find",
  steps: [{ id: "s1", description: "search", tool_intent: "web_search" }],
};
const executor = { chat: vi.fn() };

const updates = () => prisma.run.update.mock.calls.map((c) => c[0].data);
const eventTypes = () => publishRunEvent.mock.calls.map((c) => c[1].type);

beforeEach(() => {
  vi.clearAllMocks();
  state.redis = null;
  state.memoryEnabled = false;
  state.distillEnabled = false;
  prisma.run.findUnique.mockResolvedValue({
    id: "run-1",
    user_id: "piuser-1",
    org_id: "org-1",
    status: "queued",
    cancel_requested: false,
  });
  prisma.assignment.findUnique.mockResolvedValue({
    settings: { enable_replanning: true, replan_interval: 2 },
  });
  prisma.message.findMany.mockResolvedValue([
    { role: "user", content: "earlier" },
    { role: "assistant", content: "reply" },
    { role: "user", content: "what now?" },
  ]);
  vault.get.mockResolvedValue("tok");
  vault.delete.mockResolvedValue(undefined);
  fetchAssignmentConfig.mockImplementation(async (purpose: string) =>
    purpose === "agent_plan"
      ? { provider: "anthropic", model: "plan-model" }
      : { provider: "openai", model: "exec-model" },
  );
  createLLMClientFromConfig.mockReturnValue(executor);
  fetchInstructions.mockResolvedValue([]);
  getToolDefinitions.mockResolvedValue([]);
  compactHistory.mockResolvedValue({ summarizedCount: 0 });
  executePlanner.mockResolvedValue({
    plan: { goal: "chat", steps: [] },
    rawResponse: "thinking",
    tokenUsage: usage(10, 5),
  });
  executor.chat.mockResolvedValue({
    content: "direct answer",
    usage: usage(3, 2),
  });
  executeLoop.mockResolvedValue({
    finalResponse: "executed answer",
    tokenUsage: usage(20, 8),
  });
  triggerDistillation.mockResolvedValue(undefined);
});

describe("run worker: completion paths", () => {
  it("answers a zero-step plan directly and records the run", async () => {
    await processRunExecution(job({ clientType: "cli" }));

    const [messages, options] = executor.chat.mock.calls[0];
    expect(options).toEqual({ think: false });
    expect(messages[0].role).toBe("system");
    expect(
      messages.slice(1).map((m: { content: string }) => m.content),
    ).toEqual(["earlier", "reply", "what now?"]);
    expect(executeLoop).not.toHaveBeenCalled();

    expect(prisma.message.create).toHaveBeenCalledWith({
      data: {
        assignment_id: "a-1",
        role: "assistant",
        content: "direct answer",
        provenance: { run_id: "run-1" },
      },
    });
    expect(updates().at(-1)).toMatchObject({
      status: "completed",
      model_name: "plan-model",
      prompt_tokens: 13,
      completion_tokens: 7,
      total_tokens: 20,
      llm_calls: 2,
    });
    expect(prisma.runStep.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: "plan",
        output: expect.objectContaining({ raw_reasoning: "thinking" }),
      }),
    });
    expect(eventTypes()).toEqual([
      "run.status",
      "step.reasoning",
      "plan.created",
      "message.created",
      "run.usage",
      "run.completed",
    ]);
    expect(vault.delete).toHaveBeenCalledWith("run-1");
  });

  it("runs the executor for a plan with steps, passing the run's settings", async () => {
    executePlanner.mockResolvedValue({
      plan: PLAN_STEPS,
      rawResponse: "",
      tokenUsage: usage(1, 1),
    });

    await processRunExecution(job({ evalMode: true }));

    expect(executeLoop).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "run-1",
        assignmentId: "a-1",
        plan: PLAN_STEPS,
        userId: "piuser-1",
        orgId: "org-1",
        enable_replanning: true,
        replan_interval: 2,
        llmClient: executor,
        model: "plan-model",
        evalMode: true,
        getToken: expect.any(Function),
      }),
    );
    expect(prisma.message.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ content: "executed answer" }),
    });
    // No reasoning event when the planner produced none.
    expect(eventTypes()).not.toContain("step.reasoning");
    expect(prisma.runStep.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        output: expect.objectContaining({ raw_reasoning: null }),
      }),
    });
  });

  it("falls back to the env model and defaults when the config lookups fail", async () => {
    fetchAssignmentConfig.mockRejectedValue(new Error("admin-api down"));
    fetchInstructions.mockRejectedValue(new Error("admin-api down"));
    prisma.assignment.findUnique.mockResolvedValue(null);
    executor.chat.mockResolvedValue({ content: undefined });

    await processRunExecution(job());

    expect(createLLMClientFromConfig).toHaveBeenCalledWith(null);
    expect(updates().at(-1)).toMatchObject({
      status: "completed",
      model_name: process.env.OLLAMA_MODEL || "unknown",
    });
    expect(prisma.message.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ content: "" }),
    });
  });

  it("uses the compacted history when older turns were summarized", async () => {
    compactHistory.mockResolvedValue({
      summarizedCount: 2,
      compacted: true,
      messages: [{ role: "system", content: "summary" }],
    });
    await processRunExecution(job());
    expect(executePlanner.mock.calls[0][0]).toEqual([
      { role: "system", content: "summary" },
    ]);
  });

  it("uses the truncated history when the summarizer was unavailable", async () => {
    compactHistory.mockResolvedValue({
      summarizedCount: 1,
      compacted: false,
      messages: [],
    });
    await processRunExecution(job());
    expect(executePlanner.mock.calls[0][0]).toEqual([]);
  });

  it("keeps the full history when compaction throws", async () => {
    compactHistory.mockRejectedValue(new Error("summarizer crashed"));
    await processRunExecution(job());
    expect(executePlanner.mock.calls[0][0]).toHaveLength(3);
    expect(updates().at(-1)?.status).toBe("completed");
  });
});

describe("run worker: memory and distillation", () => {
  it("retrieves memories for the last user message and snapshots them", async () => {
    state.memoryEnabled = true;
    retrieveMemories.mockResolvedValue([
      { id: "m1", content: "x".repeat(300) },
    ]);

    await processRunExecution(job());

    expect(retrieveMemories).toHaveBeenCalledWith(
      "what now?",
      "a-1",
      "piuser-1",
      "tok",
    );
    expect(updates()).toContainEqual({
      snapshot: { memories_used: ["m1"], memories_count: 1 },
    });
    const snapshot = publishRunEvent.mock.calls.find(
      (c) => c[1].type === "run.snapshot",
    )?.[1];
    expect(snapshot.data.memories[0].content).toHaveLength(200);
  });

  it("skips retrieval when the conversation has no user message", async () => {
    state.memoryEnabled = true;
    prisma.message.findMany.mockResolvedValue([
      { role: "assistant", content: "hello" },
    ]);
    await processRunExecution(job());
    expect(retrieveMemories).not.toHaveBeenCalled();
  });

  it("triggers distillation with the conversation and announces it", async () => {
    state.distillEnabled = true;
    await processRunExecution(job());
    expect(triggerDistillation).toHaveBeenCalledWith(
      expect.objectContaining({
        source: { type: "agent", id: "a-1" },
        metadata: { run_id: "run-1", user_id: "piuser-1" },
        context: {
          messages: expect.arrayContaining([
            { role: "user", content: "what now?" },
          ]),
        },
      }),
      "tok",
    );
    expect(eventTypes().at(-1)).toBe("distill.triggered");
  });

  it("logs, and does not fail the run, when distillation rejects", async () => {
    state.distillEnabled = true;
    triggerDistillation.mockRejectedValue(new Error("distiller down"));
    await processRunExecution(job());
    expect(updates().at(-1)?.status).toBe("completed");
  });

  it("skips distillation when the token ran out after completion", async () => {
    state.distillEnabled = true;
    vault.get.mockResolvedValueOnce("tok").mockResolvedValueOnce(null);
    await processRunExecution(job());
    expect(triggerDistillation).not.toHaveBeenCalled();
    expect(updates().some((u) => u.status === "completed")).toBe(true);
  });
});

describe("run worker: early exits and failures", () => {
  it("skips a run that no longer exists", async () => {
    prisma.run.findUnique.mockResolvedValue(null);
    await processRunExecution(job());
    expect(prisma.run.update).not.toHaveBeenCalled();
  });

  it("marks an already-cancelled run cancelled without starting it", async () => {
    prisma.run.findUnique.mockResolvedValue({
      id: "run-1",
      status: "cancelled",
      cancel_requested: false,
    });
    await processRunExecution(job());
    expect(updates()).toEqual([
      { status: "cancelled", ended_at: expect.any(Date) },
    ]);
    expect(eventTypes()).toEqual(["run.cancelled"]);
  });

  it("stops before planning when cancel is requested mid-run", async () => {
    prisma.run.findUnique
      .mockResolvedValueOnce({
        id: "run-1",
        status: "queued",
        cancel_requested: false,
      })
      .mockResolvedValueOnce({ cancel_requested: true });
    await processRunExecution(job());
    expect(executePlanner).not.toHaveBeenCalled();
    expect(updates().at(-1)?.status).toBe("cancelled");
  });

  it("stops before executing when cancel is requested after planning", async () => {
    prisma.run.findUnique
      .mockResolvedValueOnce({
        id: "run-1",
        status: "queued",
        cancel_requested: false,
      })
      .mockResolvedValueOnce({ cancel_requested: false })
      .mockResolvedValueOnce({ cancel_requested: true });
    await processRunExecution(job());
    expect(executePlanner).toHaveBeenCalled();
    expect(executor.chat).not.toHaveBeenCalled();
    expect(updates().at(-1)?.status).toBe("cancelled");
  });

  it("fails the run with a generic message for a non-Error throw", async () => {
    executePlanner.mockRejectedValue("weird");
    await expect(processRunExecution(job({}, 0))).rejects.toBe("weird");
    expect(updates().at(-1)).toMatchObject({
      status: "failed",
      error: "Unknown error",
    });
    // A job with no attempts option is its own last attempt.
    expect(vault.delete).toHaveBeenCalledWith("run-1");
  });

  it("logs, and does not throw, when the vault delete fails", async () => {
    vault.delete.mockRejectedValue(new Error("redis gone"));
    await expect(processRunExecution(job())).resolves.toBeUndefined();
  });

  it("runs without user or org on the job", async () => {
    prisma.run.findUnique.mockResolvedValue({
      id: "run-1",
      user_id: null,
      org_id: null,
      status: "queued",
      cancel_requested: false,
    });
    await processRunExecution(job({ userId: undefined, orgId: undefined }));
    expect(getToolDefinitions).toHaveBeenCalledWith(undefined, null);
  });
});

describe("createRunOrchestratorWorker", () => {
  it("starts no worker without Redis", () => {
    expect(createRunOrchestratorWorker()).toBeNull();
    expect(workers).toHaveLength(0);
  });

  it("starts a worker on the run queue and logs its lifecycle", () => {
    state.redis = { fake: true };
    const worker = createRunOrchestratorWorker();
    expect(worker).not.toBeNull();
    const { args, handlers } = workers[0];
    expect(args[1]).toBe(processRunExecution);
    expect(args[2]).toEqual({ connection: state.redis, concurrency: 5 });
    expect(Object.keys(handlers).sort()).toEqual([
      "completed",
      "error",
      "failed",
    ]);
    expect(() => {
      handlers.completed({ id: "j1", data: { runId: "run-1" } });
      handlers.failed({ id: "j1", data: { runId: "run-1" } }, new Error("x"));
      handlers.failed(undefined, new Error("x"));
      handlers.error(new Error("x"));
    }).not.toThrow();
  });
});
