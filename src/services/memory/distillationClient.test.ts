import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * triggerDistillation queues and never throws; distillSync posts to the sync
 * endpoint with the user's bearer and lets failures through to the worker.
 */

const h = vi.hoisted(() => ({
  post: vi.fn(),
  enqueue: vi.fn(),
  serviceToken: vi.fn(),
}));

vi.mock("axios", () => ({ default: { create: () => ({ post: h.post }) } }));
vi.mock("../../lib/distillQueue", () => ({ enqueueDistillation: h.enqueue }));
vi.mock("../../lib/tokenManager", () => ({
  tokenManager: { getAccessToken: h.serviceToken },
}));

process.env.DISTILLATION_SERVICE_URL = "http://distiller:8000";
process.env.DISTILLATION_ENABLED = "true";
const { distillationClient } = await import("./distillationClient");

const request = { source: { type: "chat" as const, id: "c-1" } };

beforeEach(() => {
  vi.clearAllMocks();
  h.enqueue.mockResolvedValue("job-1");
});

describe("triggerDistillation", () => {
  it("queues the request with the caller's token", async () => {
    await distillationClient.triggerDistillation(request, "user-tok");
    expect(h.enqueue).toHaveBeenCalledWith(request, "user-tok");
    expect(h.post).not.toHaveBeenCalled();
  });

  it("falls back to the service token", async () => {
    h.serviceToken.mockResolvedValue("svc");
    await distillationClient.triggerDistillation(request);
    expect(h.enqueue).toHaveBeenCalledWith(request, "svc");
  });

  it("queues nothing without any token", async () => {
    h.serviceToken.mockResolvedValue(null);
    await distillationClient.triggerDistillation(request);
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it("swallows a queueing failure", async () => {
    h.enqueue.mockRejectedValue(new Error("redis down"));
    await expect(
      distillationClient.triggerDistillation(request, "t"),
    ).resolves.toBeUndefined();
  });
});

describe("distillSync", () => {
  it("posts to /v1/distill/sync with the bearer and returns the result", async () => {
    h.post.mockResolvedValue({ data: { status: "completed" } });
    await expect(distillationClient.distillSync(request, "t")).resolves.toEqual(
      { status: "completed" },
    );
    expect(h.post).toHaveBeenCalledWith(
      "http://distiller:8000/v1/distill/sync",
      request,
      {
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer t",
        },
      },
    );
  });

  it("throws on failure", async () => {
    h.post.mockRejectedValue(new Error("503"));
    await expect(distillationClient.distillSync(request, "t")).rejects.toThrow(
      "503",
    );
  });
});
