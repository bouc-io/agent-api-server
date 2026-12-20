import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * Regression guard for Phase 10, step 10.4. Measured before it: sub-agent runs were
 * enqueued with no token at all, so a child lost the org's LLM assignment, its
 * instructions, and made its memory calls as the service account. A child now gets
 * its own copy of the parent's vault entry and the parent's identity, and a parent
 * with nothing to give cannot start one.
 */

const prismaMock = vi.hoisted(() => ({
  assignment: { findUnique: vi.fn(), create: vi.fn() },
  message: { create: vi.fn() },
  run: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
}));
prismaMock.message = Object.assign(prismaMock.message, {
  findFirst: vi.fn(),
});
const vault = vi.hoisted(() => ({ copy: vi.fn(), delete: vi.fn() }));
const enqueueRunExecution = vi.hoisted(() => vi.fn());

vi.mock("../../lib/prisma", () => ({ prisma: prismaMock }));
vi.mock("../../lib/queue", () => ({ enqueueRunExecution }));
vi.mock("../../lib/events", () => ({ getChannelName: (id: string) => id }));
vi.mock("../../lib/runTokenVault", () => ({ runTokenVault: vault }));

/** A fake ioredis subscriber; each test scripts it through `sub`. */
const sub = await vi.hoisted(async () => {
  const { EventEmitter } = await import("node:events");
  class FakeSubscriber extends EventEmitter {
    subscribe = vi.fn((_ch: string, cb: (err: Error | null) => void) =>
      cb(sub.subscribeError),
    );
    unsubscribe = vi.fn(() => Promise.reject(new Error("gone")));
    quit = vi.fn(() => Promise.reject(new Error("gone")));
    constructor() {
      super();
      sub.last = this;
      sub.all.push(this);
    }
  }
  const sub = {
    FakeSubscriber,
    last: null as InstanceType<typeof FakeSubscriber> | null,
    all: [] as Array<InstanceType<typeof FakeSubscriber>>,
    subscribeError: null as Error | null,
  };
  return sub;
});
vi.mock("ioredis", () => ({ default: sub.FakeSubscriber }));

const { runSubagent } = await import("./subagentRunner");

const input = {
  parentAssignmentId: "parent-a",
  parentRunId: "parent-run",
  userId: "piuser-1",
  orgId: "org-1",
  goal: "look something up",
};

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.REDIS_URL;
  prismaMock.assignment.findUnique.mockResolvedValue({ settings: {} });
  prismaMock.assignment.create.mockResolvedValue({ id: "child-a" });
  prismaMock.message.create.mockResolvedValue({ id: "m-1" });
  prismaMock.run.findUnique.mockResolvedValue({
    sub: "sub-1",
    session_id: "sid-1",
    client_id: "agent-cli",
  });
  prismaMock.run.create.mockResolvedValue({ id: "child-run" });
});

describe("sub-agent identity", () => {
  it("records the parent's identity and parent_run_id on the child run", async () => {
    vault.copy.mockResolvedValue(true);
    await runSubagent(input);

    expect(prismaMock.run.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          user_id: "piuser-1",
          org_id: "org-1",
          sub: "sub-1",
          session_id: "sid-1",
          client_id: "agent-cli",
          parent_run_id: "parent-run",
        }),
      }),
    );
  });

  it("copies the parent's vault entry to the child's own key", async () => {
    vault.copy.mockResolvedValue(true);
    await runSubagent(input);

    expect(vault.copy).toHaveBeenCalledWith("parent-run", "child-run");
  });

  it("does not start a child when the parent has no usable token", async () => {
    vault.copy.mockResolvedValue(false);
    const res = await runSubagent(input);

    expect(res.success).toBe(false);
    expect(res.error).toMatch(/^session_expired/);
    expect(enqueueRunExecution).not.toHaveBeenCalled();
    expect(prismaMock.run.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "child-run" },
        data: expect.objectContaining({ status: "failed" }),
      }),
    );
  });
});

describe("sub-agent guards", () => {
  it("refuses past the depth limit", async () => {
    prismaMock.assignment.findUnique.mockResolvedValue({
      settings: { subagent_depth: 2 },
    });
    const res = await runSubagent(input);
    expect(res).toEqual({
      success: false,
      error:
        "Sub-agent depth limit (2) reached; cannot spawn further sub-agents.",
    });
    expect(prismaMock.assignment.create).not.toHaveBeenCalled();
  });

  it("treats a missing or odd settings value as depth 0", async () => {
    vault.copy.mockResolvedValue(true);
    prismaMock.assignment.findUnique.mockResolvedValue({
      settings: { subagent_depth: "1" },
    });
    await runSubagent({ ...input, contextText: "ctx" });
    expect(prismaMock.assignment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          title: "Sub-agent: look something up",
          settings: { subagent_depth: 1, parent_run_id: "parent-run" },
        }),
      }),
    );
    expect(prismaMock.message.create).toHaveBeenCalledWith({
      data: {
        assignment_id: "child-a",
        role: "user",
        content: "look something up\n\nContext:\nctx",
      },
      select: { id: true },
    });
  });

  it("fills defaults when the caller has no user or org", async () => {
    vault.copy.mockResolvedValue(true);
    prismaMock.assignment.findUnique.mockResolvedValue(null);
    prismaMock.run.findUnique.mockResolvedValue(null);
    await runSubagent({ ...input, userId: undefined, orgId: undefined });
    expect(prismaMock.assignment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ user_id: "subagent", org_id: null }),
      }),
    );
    expect(prismaMock.run.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          user_id: null,
          sub: null,
          session_id: null,
          client_id: null,
        }),
      }),
    );
  });

  it("reports a database failure instead of throwing", async () => {
    prismaMock.assignment.create.mockRejectedValue(new Error("db down"));
    expect(await runSubagent(input)).toEqual({
      success: false,
      error: "db down",
    });
  });

  it("reports an unknown error for a non-Error throw", async () => {
    prismaMock.assignment.create.mockRejectedValue("nope");
    expect((await runSubagent(input)).error).toBe("unknown error");
  });

  it("answers without Redis that orchestration is unavailable", async () => {
    vault.copy.mockResolvedValue(true);
    expect(await runSubagent(input)).toEqual({
      success: false,
      error: "Redis not available for sub-agent orchestration",
      childRunId: "child-run",
      childAssignmentId: "child-a",
    });
  });
});

describe("sub-agent wait", () => {
  const base = { childRunId: "child-run", childAssignmentId: "child-a" };
  const emit = (type: string) =>
    sub.last?.emit("message", "child-run", JSON.stringify({ type }));

  beforeEach(() => {
    process.env.REDIS_URL = "redis://fake";
    sub.last = null;
    sub.all = [];
    sub.subscribeError = null;
    vault.copy.mockResolvedValue(true);
    vault.delete.mockResolvedValue(undefined);
    enqueueRunExecution.mockResolvedValue("job-1");
  });
  afterEach(() => vi.useRealTimers());

  it("enqueues the child and returns its last assistant message", async () => {
    prismaMock.message.findFirst.mockResolvedValue({ content: "found it" });
    const p = runSubagent({ ...input, clientType: "cli" });
    await vi.waitFor(() => expect(enqueueRunExecution).toHaveBeenCalled());
    expect(enqueueRunExecution).toHaveBeenCalledWith({
      runId: "child-run",
      assignmentId: "child-a",
      userId: "piuser-1",
      orgId: "org-1",
      clientType: "cli",
    });
    sub.last?.emit("message", "child-run", "{not json");
    emit("tool.call");
    emit("run.completed");
    emit("run.failed");

    expect(await p).toEqual({
      success: true,
      status: "completed",
      response: "found it",
      ...base,
    });
    expect(sub.last?.unsubscribe).toHaveBeenCalledTimes(1);
    expect(sub.last?.quit).toHaveBeenCalledTimes(1);
  });

  it("answers an empty response when the child wrote no message", async () => {
    prismaMock.message.findFirst.mockResolvedValue(null);
    const p = runSubagent(input);
    await vi.waitFor(() => expect(sub.last).not.toBeNull());
    emit("run.completed");
    expect((await p).response).toBe("");
  });

  it.each([
    ["run.failed", "failed"],
    ["run.cancelled", "cancelled"],
  ])("reports %s as a failure", async (type, status) => {
    const p = runSubagent(input);
    await vi.waitFor(() => expect(sub.last).not.toBeNull());
    emit(type);
    expect(await p).toEqual({
      success: false,
      status,
      error: `Sub-agent run ${status}`,
      ...base,
    });
  });

  it("falls back to polling the run status", async () => {
    vi.useFakeTimers();
    prismaMock.message.findFirst.mockResolvedValue({ content: "polled" });
    const p = runSubagent(input);
    await vi.advanceTimersByTimeAsync(0);
    prismaMock.run.findUnique
      .mockRejectedValueOnce(new Error("transient"))
      .mockResolvedValueOnce({ status: "running" })
      .mockResolvedValueOnce({ status: "completed" });
    await vi.advanceTimersByTimeAsync(9000);
    expect(await p).toMatchObject({ success: true, response: "polled" });
  });

  it("times out a child that never finishes", async () => {
    vi.useFakeTimers();
    prismaMock.run.findUnique.mockResolvedValue({ status: "running" });
    const p = runSubagent(input);
    await vi.advanceTimersByTimeAsync(300000);
    expect(await p).toEqual({
      success: false,
      status: "timeout",
      error: "Sub-agent timed out after 300000ms",
      ...base,
    });
  });

  it("reports a subscribe failure", async () => {
    sub.subscribeError = new Error("NOAUTH");
    expect(await runSubagent(input)).toEqual({
      success: false,
      error: "Failed to subscribe to sub-agent channel: NOAUTH",
      ...base,
    });
  });

  it.each([
    [
      "the queue is unavailable",
      () => enqueueRunExecution.mockResolvedValue(null),
      "Failed to enqueue sub-agent run (queue unavailable)",
    ],
    [
      "enqueue throws",
      () => enqueueRunExecution.mockRejectedValue(new Error("bullmq")),
      "Failed to enqueue sub-agent: bullmq",
    ],
    [
      "enqueue throws a non-Error",
      () => enqueueRunExecution.mockRejectedValue("x"),
      "Failed to enqueue sub-agent: unknown",
    ],
  ])("drops the child's token when %s", async (_c, arrange, error) => {
    arrange();
    vault.delete.mockRejectedValue(new Error("redis gone"));
    expect(await runSubagent(input)).toEqual({
      success: false,
      error,
      ...base,
    });
    expect(vault.delete).toHaveBeenCalledWith("child-run");
  });

  it("caps concurrent sub-agents", async () => {
    const running = [
      runSubagent(input),
      runSubagent(input),
      runSubagent(input),
    ];
    await vi.waitFor(() =>
      expect(enqueueRunExecution).toHaveBeenCalledTimes(3),
    );
    expect(await runSubagent(input)).toEqual({
      success: false,
      error: "Too many concurrent sub-agents (max 3); run them sequentially.",
    });
    for (const s of sub.all) {
      s.emit("message", "child-run", JSON.stringify({ type: "run.cancelled" }));
    }
    const results = await Promise.all(running);
    expect(results.map((r) => r.status)).toEqual([
      "cancelled",
      "cancelled",
      "cancelled",
    ]);
  });
});
