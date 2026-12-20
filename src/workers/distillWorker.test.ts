import { describe, it, expect, vi, beforeEach } from "vitest";
import { AxiosError, AxiosHeaders } from "axios";
import { UnrecoverableError, type Job } from "bullmq";
import type { DistillJobData } from "../lib/distillQueue";

/**
 * One distill attempt: token from the vault, sync call, token forgotten on
 * success. A missing token or a 4xx (other than 408/429) is final; the rest retry.
 */

const h = vi.hoisted(() => ({
  get: vi.fn(),
  del: vi.fn(),
  distillSync: vi.fn(),
  handlers: {} as Record<string, (...a: unknown[]) => void>,
  workerOpts: null as unknown,
}));

vi.mock("bullmq", async (orig) => ({
  ...(await orig<typeof import("bullmq")>()),
  Worker: class {
    constructor(_n: string, _p: unknown, opts: unknown) {
      h.workerOpts = opts;
    }
    on(event: string, fn: (...a: unknown[]) => void) {
      h.handlers[event] = fn;
      return this;
    }
  },
}));
vi.mock("../lib/redis", () => ({ redis: {}, isRedisAvailable: () => false }));
vi.mock("../lib/runTokenVault", () => ({
  runTokenVault: { get: h.get, delete: h.del },
}));
vi.mock("../lib/jobTrace", () => ({
  withJobSpan: (_n: string, _c: unknown, _a: unknown, fn: () => unknown) =>
    fn(),
}));
vi.mock("../services/memory/distillationClient", () => ({
  distillationClient: { distillSync: h.distillSync },
}));

const { processDistillJob, createDistillWorker } =
  await import("./distillWorker");

const request = {
  source: { type: "agent" as const, id: "a-1" },
  metadata: { run_id: "run-1" },
};
const job = (over: Partial<Job<DistillJobData>> = {}) =>
  ({
    id: "distill-run-run-1",
    attemptsMade: 0,
    opts: { attempts: 6 },
    data: { vaultId: "distill-run-run-1", request },
    ...over,
  }) as unknown as Job<DistillJobData>;

const httpError = (status: number) =>
  new AxiosError("http", "ERR", undefined, undefined, {
    status,
    statusText: "",
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: {},
  });

beforeEach(() => {
  vi.clearAllMocks();
  h.get.mockResolvedValue("tok");
  h.del.mockResolvedValue(undefined);
  h.distillSync.mockResolvedValue({ status: "completed", memories_stored: 2 });
});

describe("processDistillJob", () => {
  it("distills with the vaulted token and then forgets it", async () => {
    await expect(processDistillJob(job())).resolves.toMatchObject({
      memories_stored: 2,
    });
    expect(h.get).toHaveBeenCalledWith("distill-run-run-1");
    expect(h.distillSync).toHaveBeenCalledWith(request, "tok");
    expect(h.del).toHaveBeenCalledWith("distill-run-run-1");
  });

  it("stops for good when the token is gone (session expired)", async () => {
    h.get.mockResolvedValue(null);
    await expect(processDistillJob(job())).rejects.toBeInstanceOf(
      UnrecoverableError,
    );
    expect(h.distillSync).not.toHaveBeenCalled();
  });

  it.each([400, 401, 403, 422])("does not retry a %i", async (status) => {
    h.distillSync.mockRejectedValue(httpError(status));
    await expect(processDistillJob(job())).rejects.toBeInstanceOf(
      UnrecoverableError,
    );
    expect(h.del).not.toHaveBeenCalled();
  });

  it.each([408, 429, 502, 503])("retries a %i", async (status) => {
    const err = httpError(status);
    h.distillSync.mockRejectedValue(err);
    await expect(processDistillJob(job())).rejects.toBe(err);
  });

  it("retries a transport error", async () => {
    const err = new Error("ECONNREFUSED");
    h.distillSync.mockRejectedValue(err);
    await expect(processDistillJob(job())).rejects.toBe(err);
  });
});

describe("createDistillWorker", () => {
  it("runs one job at a time by default", () => {
    createDistillWorker();
    expect(h.workerOpts).toMatchObject({ concurrency: 1 });
  });

  it("forgets the token after the last attempt, not before", () => {
    createDistillWorker();
    h.handlers.failed(job({ attemptsMade: 3 }), new Error("x"));
    expect(h.del).not.toHaveBeenCalled();
    h.handlers.failed(job({ attemptsMade: 6 }), new Error("x"));
    expect(h.del).toHaveBeenCalledWith("distill-run-run-1");
  });

  it("forgets the token when the failure is unrecoverable", () => {
    createDistillWorker();
    h.handlers.failed(job({ attemptsMade: 1 }), new UnrecoverableError("x"));
    expect(h.del).toHaveBeenCalledWith("distill-run-run-1");
  });
});
