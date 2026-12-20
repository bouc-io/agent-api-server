import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response } from "express";

/**
 * Every runController handler outside the enqueue/refresh paths that runStart.test
 * already guards: auth, ownership scoping, state conflicts, response shapes and the
 * 500 envelope.
 */

const { mockPrisma, fakeReq, recordingRes, USER_CTX } = await vi.hoisted(
  () => import("../test/helpers"),
);

const prisma = vi.hoisted(() =>
  mockPrisma({
    assignment: ["findFirst"],
    run: ["findFirst", "findMany", "count", "create", "update", "updateMany"],
    message: ["findFirst"],
    approvalRequest: ["findFirst", "findMany", "update"],
    runFeedback: ["upsert"],
  }),
);
const state = vi.hoisted(() => ({
  ctx: null as typeof USER_CTX | null,
  redis: { publish: vi.fn() } as { publish: ReturnType<typeof vi.fn> } | null,
}));
const vault = vi.hoisted(() => ({
  put: vi.fn(),
  refresh: vi.fn(),
  delete: vi.fn(),
}));
const enqueueRunExecution = vi.hoisted(() => vi.fn());
const audit = vi.hoisted(() => vi.fn());

vi.mock("../lib/prisma", () => ({ prisma }));
vi.mock("../lib/redis", () => ({
  get redis() {
    return state.redis;
  },
}));
vi.mock("../lib/queue", () => ({ enqueueRunExecution }));
vi.mock("../lib/audit", () => ({ audit }));
vi.mock("../lib/runTokenVault", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/runTokenVault")>()),
  runTokenVault: vault,
}));
vi.mock("../lib/auth", () => ({
  getUserIdFromRequest: () => state.ctx?.userId ?? null,
  getUserContextFromRequest: () => state.ctx,
}));

const c = await import("./runController");

const T = new Date("2026-01-01T00:00:00Z");
const RUN = {
  id: "run-1",
  assignment_id: "a-1",
  status: "completed",
  agent_id: "default",
  cancel_requested: false,
  plan: { goal: "g", steps: [] },
  snapshot: {},
  created_at: T,
  started_at: T,
  ended_at: null,
  error: null,
  prompt_tokens: 1,
  completion_tokens: 2,
  total_tokens: 3,
  llm_calls: 1,
};
const PARAMS = { assignmentId: "a-1", runId: "run-1" };

type Handler = (req: Request, res: Response) => Promise<unknown>;
async function call(handler: Handler, over: Record<string, unknown> = {}) {
  const r = recordingRes();
  await handler(fakeReq({ params: PARAMS, ...over }), r.res);
  return r;
}
const statusOf = (r: ReturnType<typeof recordingRes>) =>
  r.status.mock.calls[0]?.[0];
const bodyOf = (r: ReturnType<typeof recordingRes>) =>
  r.json.mock.calls[0]?.[0];

beforeEach(() => {
  vi.clearAllMocks();
  state.ctx = { ...USER_CTX };
  state.redis = { publish: vi.fn() };
  vault.refresh.mockResolvedValue(true);
});

describe("every handler", () => {
  it.each([
    ["createRun", c.createRun],
    ["getRun", c.getRun],
    ["listRuns", c.listRuns],
    ["submitToolResult", c.submitToolResult],
    ["cancelRun", c.cancelRun],
    ["approveRun", c.approveRun],
    ["listApprovals", c.listApprovals],
    ["submitFeedback", c.submitFeedback],
  ])("%s refuses a caller with no identity", async (_n, handler) => {
    state.ctx = null;
    const r = await call(handler as Handler);
    expect(statusOf(r)).toBe(401);
  });

  const valid = {
    approveRun: { body: { approval_request_id: "ap-1", approved: true } },
    submitToolResult: { body: { tool_call_id: "tc-1" } },
    submitFeedback: { body: { rating: "positive" } },
  } as Record<string, Record<string, unknown>>;

  it.each([
    ["getRun", c.getRun, "Failed to get run"],
    ["listRuns", c.listRuns, "Failed to list runs"],
    ["submitToolResult", c.submitToolResult, "Failed to submit tool result"],
    ["cancelRun", c.cancelRun, "Failed to cancel run"],
    ["approveRun", c.approveRun, "Failed to submit approval decision"],
    ["listApprovals", c.listApprovals, "Failed to list approvals"],
    ["submitFeedback", c.submitFeedback, "Failed to submit feedback"],
  ])(
    "%s answers 500 when the database fails",
    async (name, handler, message) => {
      const boom = new Error("db down");
      for (const model of Object.values(prisma)) {
        if (typeof model === "object") {
          for (const fn of Object.values(model))
            (fn as ReturnType<typeof vi.fn>).mockRejectedValue(boom);
        }
      }
      const r = await call(handler as Handler, valid[name] ?? {});
      expect(statusOf(r)).toBe(500);
      expect(bodyOf(r)).toEqual({ error: { code: "INTERNAL_ERROR", message } });
      vi.resetAllMocks();
    },
  );
});

describe("createRun", () => {
  const token = () =>
    [
      "e30",
      Buffer.from(
        JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 }),
      ).toString("base64url"),
      "s",
    ].join(".");

  beforeEach(() => {
    state.ctx = { ...USER_CTX, accessToken: token() };
  });

  it("404s an assignment the caller does not own", async () => {
    prisma.assignment.findFirst.mockResolvedValue(null);
    expect(statusOf(await call(c.createRun))).toBe(404);
  });

  it("409s while another run is active", async () => {
    prisma.assignment.findFirst.mockResolvedValue({ id: "a-1" });
    prisma.run.findFirst.mockResolvedValue({ id: "run-0" });
    const r = await call(c.createRun);
    expect(statusOf(r)).toBe(409);
    expect(bodyOf(r).active_run_id).toBe("run-0");
  });

  it("400s a trigger message from another assignment", async () => {
    prisma.assignment.findFirst.mockResolvedValue({ id: "a-1" });
    prisma.run.findFirst.mockResolvedValue(null);
    prisma.message.findFirst.mockResolvedValue(null);
    const r = await call(c.createRun, { body: { trigger_message_id: "m-9" } });
    expect(bodyOf(r).error.code).toBe("INVALID_TRIGGER_MESSAGE");
  });

  it("returns 202 with a stream url and passes client type and eval mode to the job", async () => {
    prisma.assignment.findFirst.mockResolvedValue({ id: "a-1" });
    prisma.run.findFirst.mockResolvedValue(null);
    prisma.message.findFirst.mockResolvedValue({ id: "m-1" });
    prisma.run.create.mockResolvedValue({ ...RUN, status: "queued" });
    vault.put.mockResolvedValue(true);
    enqueueRunExecution.mockResolvedValue("job-1");

    const r = await call(c.createRun, {
      body: { trigger_message_id: "m-1", client_type: "cli", eval_mode: true },
    });

    expect(statusOf(r)).toBe(202);
    expect(bodyOf(r).stream_url).toBe("/v1/assignments/a-1/runs/run-1/stream");
    expect(enqueueRunExecution).toHaveBeenCalledWith(
      expect.objectContaining({ clientType: "cli", evalMode: true }),
    );
  });

  it("marks the run failed and 503s when the queue is down", async () => {
    prisma.assignment.findFirst.mockResolvedValue({ id: "a-1" });
    prisma.run.findFirst.mockResolvedValue(null);
    prisma.run.create.mockResolvedValue(RUN);
    vault.put.mockResolvedValue(true);
    enqueueRunExecution.mockResolvedValue(null);

    const r = await call(c.createRun);
    expect(statusOf(r)).toBe(503);
    expect(vault.delete).toHaveBeenCalledWith("run-1");
  });

  it("500s when the database fails", async () => {
    prisma.assignment.findFirst.mockRejectedValue(new Error("db"));
    expect(statusOf(await call(c.createRun))).toBe(500);
  });
});

describe("getRun", () => {
  it("404s a run outside the caller's assignments", async () => {
    prisma.run.findFirst.mockResolvedValue(null);
    expect(statusOf(await call(c.getRun))).toBe(404);
  });

  it("returns the run with steps, tool calls, approvals and feedback", async () => {
    prisma.run.findFirst.mockResolvedValue({
      ...RUN,
      ended_at: T,
      model_name: "ministral",
      steps: [
        {
          id: "s",
          run_id: "run-1",
          step_index: 0,
          type: "plan",
          input: null,
          output: {},
          created_at: T,
        },
      ],
      tool_calls: [
        {
          id: "t",
          run_id: "run-1",
          tool_name: "x",
          tool_input: {},
          tool_output: null,
          status: "completed",
          created_at: T,
          ended_at: null,
          duration_ms: 5,
        },
      ],
      approval_requests: [
        {
          id: "ap",
          run_id: "run-1",
          tool_name: "x",
          tool_args: {},
          status: "approved",
          decided_by: "u",
          reason: null,
          created_at: T,
          decided_at: T,
        },
      ],
      feedback: { rating: "positive", comment: "nice" },
    });

    const r = await call(c.getRun);
    const body = r.json.mock.calls[0][0];
    expect(prisma.run.findFirst.mock.calls[0][0].where).toEqual({
      id: "run-1",
      assignment_id: "a-1",
      assignment: { user_id: "piuser-1" },
    });
    expect(body).toMatchObject({
      id: "run-1",
      created_at: T.toISOString(),
      ended_at: T.toISOString(),
      model_name: "ministral",
      promptset_version: null,
      steps: [{ step_index: 0, created_at: T.toISOString() }],
      tool_calls: [{ ended_at: null, duration_ms: 5 }],
      approval_requests: [{ decided_at: T.toISOString() }],
      feedback: { rating: "positive", comment: "nice" },
    });
  });

  it("returns null feedback when there is none", async () => {
    prisma.run.findFirst.mockResolvedValue({
      ...RUN,
      started_at: null,
      steps: [],
      tool_calls: [],
      approval_requests: [
        {
          id: "ap",
          run_id: "run-1",
          tool_name: "x",
          tool_args: {},
          status: "pending",
          decided_by: null,
          reason: null,
          created_at: T,
          decided_at: null,
        },
      ],
      feedback: null,
    });
    const body = (await call(c.getRun)).json.mock.calls[0][0];
    expect(body).toMatchObject({ feedback: null, started_at: null });
  });
});

describe("listRuns", () => {
  it("404s an assignment the caller does not own", async () => {
    prisma.assignment.findFirst.mockResolvedValue(null);
    expect(statusOf(await call(c.listRuns))).toBe(404);
  });

  it("paginates", async () => {
    prisma.assignment.findFirst.mockResolvedValue({ id: "a-1" });
    prisma.run.findMany.mockResolvedValue([RUN]);
    prisma.run.count.mockResolvedValue(45);
    const r = await call(c.listRuns, { query: { page: "3", limit: "10" } });

    expect(prisma.run.findMany.mock.calls[0][0]).toMatchObject({
      take: 10,
      skip: 20,
    });
    expect(bodyOf(r).pagination).toEqual({
      page: 3,
      limit: 10,
      total: 45,
      total_pages: 5,
    });
    expect(bodyOf(r).data[0].id).toBe("run-1");
  });
});

describe("submitToolResult", () => {
  const body = { tool_call_id: "tc-1", output: { ok: 1 } };

  it("requires a tool_call_id", async () => {
    expect(statusOf(await call(c.submitToolResult))).toBe(400);
  });

  it("404s and audits a denial for a run the caller does not own", async () => {
    prisma.run.findFirst.mockResolvedValue(null);
    const r = await call(c.submitToolResult, { body });
    expect(statusOf(r)).toBe(404);
    expect(audit.mock.calls[0][1]).toMatchObject({ outcome: "denied" });
  });

  it("409s when the run is not running", async () => {
    prisma.run.findFirst.mockResolvedValue({ status: "completed" });
    expect(statusOf(await call(c.submitToolResult, { body }))).toBe(409);
  });

  it("503s without Redis", async () => {
    state.redis = null;
    prisma.run.findFirst.mockResolvedValue({ status: "running" });
    expect(statusOf(await call(c.submitToolResult, { body }))).toBe(503);
  });

  it("publishes the result on the tool call's channel", async () => {
    prisma.run.findFirst.mockResolvedValue({ status: "running" });
    const r = await call(c.submitToolResult, {
      body: { tool_call_id: "tc-1", error: "EACCES" },
    });
    expect(state.redis?.publish).toHaveBeenCalledWith(
      "run:run-1:tool-client-result:tc-1",
      JSON.stringify({ output: null, error: "EACCES" }),
    );
    expect(statusOf(r)).toBe(204);
    expect(audit.mock.calls[0][1].details).toEqual({
      tool_call_id: "tc-1",
      reported_error: true,
    });
  });
});

describe("cancelRun", () => {
  it("requests cancellation of an active run", async () => {
    prisma.run.updateMany.mockResolvedValue({ count: 1 });
    const r = await call(c.cancelRun);
    expect(statusOf(r)).toBe(202);
    expect(prisma.run.updateMany.mock.calls[0][0].where.status).toEqual({
      in: ["queued", "running", "pending_approval"],
    });
  });

  it("404s an unknown run and 409s a finished one", async () => {
    prisma.run.updateMany.mockResolvedValue({ count: 0 });
    prisma.run.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ status: "completed" });
    expect(statusOf(await call(c.cancelRun))).toBe(404);
    const conflict = await call(c.cancelRun);
    expect(statusOf(conflict)).toBe(409);
    expect(bodyOf(conflict).error.message).toBe(
      "Run is already completed and cannot be cancelled",
    );
  });
});

describe("approveRun", () => {
  const body = { approval_request_id: "ap-1", approved: true, reason: "ok" };

  it.each([[{}], [{ approval_request_id: "ap-1", approved: "yes" }]])(
    "400s an invalid body %j",
    async (b) => {
      expect(statusOf(await call(c.approveRun, { body: b }))).toBe(400);
    },
  );

  it("409s a run that is not waiting for approval", async () => {
    prisma.run.findFirst.mockResolvedValue({ status: "running" });
    expect(statusOf(await call(c.approveRun, { body }))).toBe(409);
  });

  it("404s an approval that is unknown or already resolved", async () => {
    prisma.run.findFirst.mockResolvedValue({ status: "pending_approval" });
    prisma.approvalRequest.findFirst.mockResolvedValue(null);
    expect(statusOf(await call(c.approveRun, { body }))).toBe(404);
  });

  it("records the decision, then 503s without Redis", async () => {
    state.redis = null;
    prisma.run.findFirst.mockResolvedValue({ status: "pending_approval" });
    prisma.approvalRequest.findFirst.mockResolvedValue({ id: "ap-1" });
    const r = await call(c.approveRun, { body });
    expect(prisma.approvalRequest.update.mock.calls[0][0].data).toMatchObject({
      status: "approved",
      decided_by: "piuser-1",
      reason: "ok",
    });
    expect(statusOf(r)).toBe(503);
  });

  it("publishes the decision to the parked executor", async () => {
    prisma.run.findFirst.mockResolvedValue({ status: "pending_approval" });
    prisma.approvalRequest.findFirst.mockResolvedValue({ id: "ap-1" });
    await call(c.approveRun, {
      body: { approval_request_id: "ap-1", approved: false },
    });
    expect(state.redis?.publish).toHaveBeenCalledWith(
      "run:run-1:approval-result:ap-1",
      JSON.stringify({ approved: false, reason: null }),
    );
  });
});

describe("listApprovals", () => {
  it("404s a run the caller does not own", async () => {
    prisma.run.findFirst.mockResolvedValue(null);
    expect(statusOf(await call(c.listApprovals))).toBe(404);
  });

  it("lists the run's approvals", async () => {
    prisma.run.findFirst.mockResolvedValue({ id: "run-1" });
    prisma.approvalRequest.findMany.mockResolvedValue([
      {
        id: "ap",
        run_id: "run-1",
        tool_name: "x",
        tool_args: { a: 1 },
        status: "pending",
        decided_by: null,
        reason: null,
        created_at: T,
        decided_at: null,
      },
      {
        id: "ap2",
        run_id: "run-1",
        tool_name: "x",
        tool_args: {},
        status: "approved",
        decided_by: "u",
        reason: "r",
        created_at: T,
        decided_at: T,
      },
    ]);
    const body = bodyOf(await call(c.listApprovals));
    expect(body.data).toHaveLength(2);
    expect(body.data[0]).toMatchObject({
      tool_args: { a: 1 },
      decided_at: null,
    });
    expect(body.data[1].decided_at).toBe(T.toISOString());
  });
});

describe("submitFeedback", () => {
  it("400s an invalid rating", async () => {
    expect(
      statusOf(await call(c.submitFeedback, { body: { rating: "meh" } })),
    ).toBe(400);
  });

  it("404s a run the caller does not own", async () => {
    prisma.run.findFirst.mockResolvedValue(null);
    expect(
      statusOf(await call(c.submitFeedback, { body: { rating: "positive" } })),
    ).toBe(404);
  });

  it("upserts the feedback", async () => {
    prisma.run.findFirst.mockResolvedValue({ status: "completed" });
    const r = await call(c.submitFeedback, { body: { rating: "negative" } });
    expect(prisma.runFeedback.upsert).toHaveBeenCalledWith({
      where: { run_id: "run-1" },
      create: { run_id: "run-1", rating: "negative", comment: null },
      update: { rating: "negative", comment: null },
    });
    expect(statusOf(r)).toBe(204);
  });
});
