import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * enqueueDistillation: the token goes to the vault (never into the job), the job
 * id doubles as the vault id, and an expired token queues nothing.
 */

const h = vi.hoisted(() => ({
  add: vi.fn(),
  close: vi.fn(),
  put: vi.fn(),
  queueOpts: null as unknown,
}));

vi.mock("bullmq", () => ({
  Queue: class {
    add = h.add;
    close = h.close;
    constructor(_name: string, opts: unknown) {
      h.queueOpts = opts;
    }
  },
}));
vi.mock("./redis", () => ({ redis: {}, isRedisAvailable: () => true }));
vi.mock("./runTokenVault", () => ({ runTokenVault: { put: h.put } }));
vi.mock("./jobTrace", () => ({
  injectTraceContext: () => ({ traceparent: "00-t-s-01" }),
}));

const { enqueueDistillation, closeDistillQueue } =
  await import("./distillQueue");

beforeEach(() => {
  vi.clearAllMocks();
  h.put.mockResolvedValue(true);
});

describe("distill queue", () => {
  it("retries with exponential backoff", () => {
    expect(h.queueOpts).toMatchObject({
      defaultJobOptions: {
        attempts: 6,
        backoff: { type: "exponential", delay: 30_000 },
      },
    });
  });

  it("keys a run's job and vault entry by run id, with no token in the job", async () => {
    const request = {
      source: { type: "agent" as const, id: "a-1" },
      metadata: { run_id: "run-1", user_id: "u" },
    };
    expect(await enqueueDistillation(request, "tok")).toBe("distill-run-run-1");
    expect(h.put).toHaveBeenCalledWith("distill-run-run-1", "tok");
    expect(h.add).toHaveBeenCalledWith(
      "distill",
      {
        vaultId: "distill-run-run-1",
        request,
        traceparent: "00-t-s-01",
      },
      { jobId: "distill-run-run-1" },
    );
    expect(JSON.stringify(h.add.mock.calls[0])).not.toContain('tok"');
  });

  it("gives each chat trigger its own id", async () => {
    const request = { source: { type: "chat" as const, id: "c-1" } };
    expect(await enqueueDistillation(request, "tok", 42)).toBe(
      "distill-chat-c-1-42",
    );
  });

  it("queues nothing when the vault refuses the token (expired)", async () => {
    h.put.mockResolvedValue(false);
    const request = { source: { type: "chat" as const, id: "c-1" } };
    expect(await enqueueDistillation(request, "old")).toBeNull();
    expect(h.add).not.toHaveBeenCalled();
  });

  it("closes the queue", async () => {
    await closeDistillQueue();
    expect(h.close).toHaveBeenCalled();
  });
});
