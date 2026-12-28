import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Request } from "express";

/**
 * GET .../runs/:runId/stream: the SSE relay from the run's Redis channel. Each test
 * drives a fake ioredis subscriber; the response records what was written and flips
 * writableEnded on end(), as a real one does.
 */

const { mockPrisma, fakeReq, recordingRes } = await vi.hoisted(
  () => import("../test/helpers"),
);

const prisma = vi.hoisted(() => mockPrisma({ run: ["findFirst"] }));
const state = vi.hoisted(() => ({ userId: "piuser-1" as string | null }));

const redis = await vi.hoisted(async () => {
  process.env.SSE_HEARTBEAT_MS = "1000";
  const { EventEmitter } = await import("node:events");
  class FakeSubscriber extends EventEmitter {
    url: string;
    subscribeError: Error | null = null;
    subscribe = vi.fn((_ch: string, cb: (err: Error | null) => void) =>
      cb(this.subscribeError),
    );
    unsubscribe = vi.fn();
    disconnect = vi.fn();
    constructor(url: string) {
      super();
      this.url = url;
      redis.last = this;
      if (redis.nextSubscribeError) {
        this.subscribeError = redis.nextSubscribeError;
        redis.nextSubscribeError = null;
      }
    }
  }
  const redis = {
    FakeSubscriber,
    last: null as InstanceType<typeof FakeSubscriber> | null,
    nextSubscribeError: null as Error | null,
  };
  return redis;
});

vi.mock("ioredis", () => ({ default: redis.FakeSubscriber }));
vi.mock("../lib/prisma", () => ({ prisma }));
vi.mock("../lib/auth", () => ({
  getUserIdFromRequest: () => state.userId,
}));

const { streamRun } = await import("./streamController");
const { endAllStreams, openStreamCount } = await import("../lib/sseRegistry");

const PARAMS = { assignmentId: "a-1", runId: "run-1" };

function setup(headers: Record<string, string> = {}) {
  const r = recordingRes();
  const res = r.res as unknown as { writableEnded: boolean };
  res.writableEnded = false;
  r.end.mockImplementation(() => {
    res.writableEnded = true;
    return r.res;
  });
  const closers: Array<() => void> = [];
  const req = fakeReq({
    params: PARAMS,
    headers,
    on: vi.fn((event: string, cb: () => void) => {
      if (event === "close") closers.push(cb);
    }),
  });
  return { r, res, req, close: () => closers.forEach((cb) => cb()) };
}

/** The SSE events written so far, as [event, data] pairs. */
function events(chunks: string[]): Array<[string, Record<string, unknown>]> {
  const out: Array<[string, Record<string, unknown>]> = [];
  for (let i = 0; i < chunks.length; i++) {
    if (chunks[i].startsWith("event: ")) {
      out.push([
        chunks[i].slice(7).trim(),
        JSON.parse(chunks[i + 1].slice(6).trim()),
      ]);
    }
  }
  return out;
}

async function open(run: Record<string, unknown> | null) {
  prisma.run.findFirst.mockResolvedValue(run);
  const s = setup();
  await streamRun(s.req as Request, s.r.res);
  return s;
}

const publish = (type: string, data: unknown, seq?: number) =>
  redis.last?.emit(
    "message",
    "run:run-1:events",
    JSON.stringify({ type, data, seq }),
  );

/** The `id:` lines written so far, as numbers. */
const ids = (chunks: string[]) =>
  chunks.filter((c) => c.startsWith("id: ")).map((c) => Number(c.slice(4)));

beforeEach(() => {
  endAllStreams(); // no stream from an earlier test stays registered
  vi.clearAllMocks();
  state.userId = "piuser-1";
  redis.last = null;
  process.env.REDIS_URL = "redis://fake:6379";
});
afterEach(() => {
  vi.useRealTimers();
  delete process.env.REDIS_URL;
});

describe("streamRun: before streaming", () => {
  it("answers 401 without a user", async () => {
    state.userId = null;
    const { r } = await open(null);
    expect(r.status).toHaveBeenCalledWith(401);
    expect(prisma.run.findFirst).not.toHaveBeenCalled();
  });

  it("404s a run the caller does not own", async () => {
    const { r } = await open(null);
    expect(prisma.run.findFirst).toHaveBeenCalledWith({
      where: {
        id: "run-1",
        assignment_id: "a-1",
        assignment: { user_id: "piuser-1" },
      },
    });
    expect(r.status).toHaveBeenCalledWith(404);
    expect(r.setHeader).not.toHaveBeenCalled();
  });

  it("answers 500 on a database error", async () => {
    prisma.run.findFirst.mockRejectedValue(new Error("db"));
    const s = setup();
    await streamRun(s.req as Request, s.r.res);
    expect(s.r.status).toHaveBeenCalledWith(500);
    expect(s.r.json.mock.calls[0][0].error.message).toBe(
      "Failed to stream run",
    );
  });
});

describe("streamRun: a run that already ended", () => {
  it.each([
    [
      { status: "completed" },
      ["run.status", "run.completed"],
      { run_id: "run-1" },
    ],
    [
      { status: "failed", error: "boom" },
      ["run.status", "run.failed"],
      { run_id: "run-1", error: "boom" },
    ],
    [
      { status: "cancelled" },
      ["run.status", "run.cancelled"],
      { run_id: "run-1" },
    ],
    [{ status: "failed", error: null }, ["run.status"], null],
  ])("replays %j and closes without subscribing", async (run, names, last) => {
    const { r } = await open(run);
    const ev = events(r.chunks);
    expect(ev.map(([e]) => e)).toEqual(names);
    expect(ev[0][1]).toEqual({ status: run.status, type: "run.status" });
    if (last) expect(ev[1][1]).toMatchObject(last);
    expect(r.end).toHaveBeenCalled();
    expect(redis.last).toBeNull();
  });

  it("sets the SSE headers, nginx buffering off", async () => {
    const { r } = await open({ status: "completed" });
    expect(r.setHeader).toHaveBeenCalledWith(
      "Content-Type",
      "text/event-stream",
    );
    expect(r.setHeader).toHaveBeenCalledWith("X-Accel-Buffering", "no");
  });
});

describe("streamRun: a live run", () => {
  it("reports streaming unavailable when Redis is not configured", async () => {
    delete process.env.REDIS_URL;
    const { r } = await open({ status: "running" });
    expect(events(r.chunks).at(-1)).toEqual([
      "error",
      { message: "Streaming not available", type: "error" },
    ]);
    expect(r.end).toHaveBeenCalled();
  });

  it("relays events and closes on a terminal one", async () => {
    const { r } = await open({ status: "running" });
    expect(redis.last?.url).toBe("redis://fake:6379");
    expect(redis.last?.subscribe).toHaveBeenCalledWith(
      "run:run-1:events",
      expect.any(Function),
    );

    publish("tool.call", { tool: "echo" });
    publish("message.created", "plain value");
    expect(r.end).not.toHaveBeenCalled();
    publish("run.completed", { run_id: "run-1" });

    expect(events(r.chunks).map(([e, d]) => [e, d])).toEqual([
      ["run.status", { status: "running", type: "run.status" }],
      ["tool.call", { tool: "echo", type: "tool.call" }],
      ["message.created", { value: "plain value", type: "message.created" }],
      ["run.completed", { run_id: "run-1", type: "run.completed" }],
    ]);
    expect(r.end).toHaveBeenCalledTimes(1);
    expect(redis.last?.unsubscribe).toHaveBeenCalledTimes(1);
    expect(redis.last?.disconnect).toHaveBeenCalledTimes(1);

    // Nothing more is written once the response has ended.
    const written = r.chunks.length;
    publish("tool.call", {});
    expect(r.chunks.length).toBe(written);
  });

  it("skips an unparseable message and keeps streaming", async () => {
    const { r } = await open({ status: "queued" });
    redis.last?.emit("message", "run:run-1:events", "{not json");
    publish("run.failed", { error: "x" });
    expect(events(r.chunks).map(([e]) => e)).toEqual([
      "run.status",
      "run.failed",
    ]);
  });

  it("reports a subscribe failure and cleans up", async () => {
    redis.nextSubscribeError = new Error("NOAUTH");
    const { r } = await open({ status: "running" });
    expect(events(r.chunks).at(-1)?.[1]).toEqual({
      message: "Failed to subscribe to events",
      type: "error",
    });
    expect(r.end).toHaveBeenCalled();
    expect(redis.last?.disconnect).toHaveBeenCalledTimes(1);
  });

  it("reports a subscriber error and cleans up once", async () => {
    const { r } = await open({ status: "running" });
    redis.last?.emit("error", new Error("ECONNRESET"));
    redis.last?.emit("error", new Error("again"));
    expect(events(r.chunks)[1][1]).toEqual({
      message: "Connection error",
      type: "error",
    });
    expect(r.end).toHaveBeenCalledTimes(1);
    expect(redis.last?.disconnect).toHaveBeenCalledTimes(1);
  });

  it("cleans up when the client disconnects, swallowing cleanup errors", async () => {
    const s = await open({ status: "running" });
    redis.last?.unsubscribe.mockImplementation(() => {
      throw new Error("already closed");
    });
    expect(() => s.close()).not.toThrow();
    expect(redis.last?.unsubscribe).toHaveBeenCalledTimes(1);
    s.close();
    expect(redis.last?.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("sends keep-alive comments until the response ends", async () => {
    vi.useFakeTimers();
    const s = await open({ status: "running" });
    await vi.advanceTimersByTimeAsync(2500);
    expect(s.r.chunks.filter((c) => c === ": keepalive\n\n")).toHaveLength(2);

    s.res.writableEnded = true;
    await vi.advanceTimersByTimeAsync(1000);
    expect(redis.last?.disconnect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(s.r.chunks.filter((c) => c === ": keepalive\n\n")).toHaveLength(2);
  });
});

describe("streamRun: the subscribe/status race", () => {
  it("ends a run that finished between the first read and the subscription", async () => {
    // First read: running. By the time the subscription is live the run has
    // completed and its run.completed went out to nobody.
    prisma.run.findFirst
      .mockResolvedValueOnce({ status: "running" })
      .mockResolvedValueOnce({ status: "completed" });
    const s = setup();
    await streamRun(s.req as Request, s.r.res);
    expect(events(s.r.chunks).map(([e]) => e)).toEqual([
      "run.status",
      "run.completed",
    ]);
    expect(s.r.end).toHaveBeenCalledTimes(1);
    expect(redis.last?.disconnect).toHaveBeenCalledTimes(1);
  });

  it("holds events that arrive before the status re-check, then relays them in order", async () => {
    let release!: (v: unknown) => void;
    prisma.run.findFirst
      .mockResolvedValueOnce({ status: "running" })
      .mockReturnValueOnce(new Promise((r) => (release = r)));
    const s = setup();
    const done = streamRun(s.req as Request, s.r.res);
    await vi.waitFor(() => expect(redis.last?.subscribe).toHaveBeenCalled());

    publish("tool.call", { tool: "echo" }, 7);
    publish("run.completed", { run_id: "run-1" }, 8);
    expect(events(s.r.chunks).map(([e]) => e)).toEqual(["run.status"]);

    release({ status: "completed" });
    await done;
    expect(events(s.r.chunks).map(([e]) => e)).toEqual([
      "run.status",
      "tool.call",
      "run.completed",
    ]);
    // The buffered terminal event closed the stream; no synthesized duplicate.
    expect(s.r.end).toHaveBeenCalledTimes(1);
  });
});

describe("streamRun: event ids and reconnects", () => {
  it("sends each event's sequence number as its SSE id", async () => {
    const { r } = await open({ status: "running" });
    publish("tool.call", {}, 3);
    publish("run.completed", {}, 4);
    expect(ids(r.chunks)).toEqual([3, 4]);
  });

  it("on Last-Event-ID, sends a fresh snapshot and only newer events", async () => {
    prisma.run.findFirst.mockResolvedValue({
      status: "running",
      plan: { steps: [] },
      snapshot: { memories_count: 2 },
    });
    const s = setup({ "last-event-id": "5" });
    await streamRun(s.req as Request, s.r.res);

    publish("tool.call", { n: 5 }, 5); // already seen
    publish("tool.result", { n: 6 }, 6);
    publish("run.completed", {}, 7);

    const ev = events(s.r.chunks);
    expect(ev.map(([e]) => e)).toEqual([
      "run.snapshot",
      "run.status",
      "tool.result",
      "run.completed",
    ]);
    expect(ev[0][1]).toEqual({
      run_id: "run-1",
      resumed: true,
      status: "running",
      plan: { steps: [] },
      memories_count: 2,
      type: "run.snapshot",
    });
    expect(ids(s.r.chunks)).toEqual([6, 7]);
  });

  it("ignores a Last-Event-ID that is not a number", async () => {
    prisma.run.findFirst.mockResolvedValue({ status: "completed" });
    const s = setup({ "last-event-id": "abc" });
    await streamRun(s.req as Request, s.r.res);
    expect(events(s.r.chunks)[0][0]).toBe("run.status");
  });
});

describe("streamRun: shutdown", () => {
  it("is tracked while open and ended by endAllStreams", async () => {
    const { r } = await open({ status: "running" });
    expect(openStreamCount()).toBe(1);
    expect(endAllStreams()).toBe(1);
    expect(r.end).toHaveBeenCalledTimes(1);
    expect(redis.last?.disconnect).toHaveBeenCalledTimes(1);
    expect(openStreamCount()).toBe(0);
  });

  it("is untracked when the run ends normally", async () => {
    await open({ status: "running" });
    publish("run.completed", {});
    expect(openStreamCount()).toBe(0);
  });
});
