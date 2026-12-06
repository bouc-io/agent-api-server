import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response } from "express";

/**
 * Regression guard for Phase 10 on the two enqueue paths (POST .../runs and
 * POST .../messages) and on the two refresh points (approve, client tool result).
 *
 * The assertions that matter: the BullMQ job never carries the token (scanned as
 * a string, so a renamed field cannot sneak it back), the token goes to the vault
 * under the run id, the run records who started it, and a token about to expire
 * is refused BEFORE anything is written.
 */

const nowS = () => Math.floor(Date.now() / 1000);
const jwt = (claims: Record<string, unknown>): string =>
  [
    Buffer.from('{"alg":"RS256"}').toString("base64url"),
    Buffer.from(JSON.stringify(claims)).toString("base64url"),
    "sig",
  ].join(".");

const caller = vi.hoisted(() => ({ token: "" }));

const prismaMock = vi.hoisted(() => ({
  assignment: { findFirst: vi.fn() },
  run: { findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
  message: { findFirst: vi.fn(), create: vi.fn() },
  approvalRequest: { findFirst: vi.fn(), update: vi.fn() },
}));
const enqueueRunExecution = vi.hoisted(() => vi.fn());
const vault = vi.hoisted(() => ({
  put: vi.fn(),
  get: vi.fn(),
  refresh: vi.fn(),
  copy: vi.fn(),
  delete: vi.fn(),
}));
const publish = vi.hoisted(() => vi.fn());
const audit = vi.hoisted(() => vi.fn());

vi.mock("../lib/prisma", () => ({ prisma: prismaMock }));
vi.mock("../lib/redis", () => ({ redis: { publish } }));
vi.mock("../lib/queue", () => ({ enqueueRunExecution }));
vi.mock("../lib/audit", () => ({ audit }));
vi.mock("../lib/runTokenVault", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/runTokenVault")>()),
  runTokenVault: vault,
}));
vi.mock("../lib/auth", () => ({
  getUserIdFromRequest: () => "piuser-1",
  getUserContextFromRequest: () => ({
    userId: "piuser-1",
    orgId: "org-1",
    roles: ["bouc_user"],
    accessToken: caller.token,
    sub: "sub-1",
    sid: "sid-1",
    azp: "agent-cli",
  }),
}));

const { createRun, approveRun, submitToolResult } =
  await import("./runController");
const { createMessage } = await import("./messageController");

function fakeRes() {
  const res = {
    json: vi.fn(() => res),
    status: vi.fn(() => res),
    send: vi.fn(() => res),
    setHeader: vi.fn(() => res),
  } as unknown as Response;
  return res;
}

const req = (over: Record<string, unknown>) =>
  ({ params: {}, body: {}, headers: {}, ...over }) as unknown as Request;

const RUN = {
  id: "run-1",
  assignment_id: "a-1",
  status: "queued",
  agent_id: "default",
  cancel_requested: false,
  plan: null,
  snapshot: {},
  created_at: new Date(),
  started_at: null,
  ended_at: null,
  error: null,
  prompt_tokens: 0,
  completion_tokens: 0,
  total_tokens: 0,
  llm_calls: 0,
};

const startPaths = [
  [
    "createRun",
    (res: Response) => createRun(req({ params: { assignmentId: "a-1" } }), res),
  ],
  [
    "createMessage",
    (res: Response) =>
      createMessage(
        req({ params: { assignment_id: "a-1" }, body: { content: "hi" } }),
        res,
      ),
  ],
] as const;

beforeEach(() => {
  vi.clearAllMocks();
  caller.token = jwt({ exp: nowS() + 3600 });
  prismaMock.assignment.findFirst.mockResolvedValue({ id: "a-1" });
  prismaMock.run.findFirst.mockResolvedValue(null);
  prismaMock.run.create.mockResolvedValue(RUN);
  prismaMock.message.create.mockResolvedValue({
    id: "m-1",
    assignment_id: "a-1",
    role: "user",
    content: "hi",
    created_at: new Date(),
    metadata: {},
  });
  enqueueRunExecution.mockResolvedValue("run-1");
  vault.put.mockResolvedValue(true);
  vault.refresh.mockResolvedValue(true);
});

describe.each(startPaths)("%s", (_name, start) => {
  const call = () => start(fakeRes());
  it("vaults the token under the run id and keeps it out of the job", async () => {
    await call();

    expect(vault.put).toHaveBeenCalledWith("run-1", caller.token);
    expect(enqueueRunExecution).toHaveBeenCalledOnce();
    const job = enqueueRunExecution.mock.calls[0][0];
    expect(JSON.stringify(job)).not.toContain(caller.token);
    expect(job).not.toHaveProperty("accessToken");
    expect(job.runId).toBe("run-1");
  });

  it("records who started the run, from the verified token", async () => {
    await call();

    expect(prismaMock.run.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        user_id: "piuser-1",
        org_id: "org-1",
        sub: "sub-1",
        session_id: "sid-1",
        client_id: "agent-cli",
      }),
    });
  });

  it("refuses a token about to expire with 401 token_near_expiry, before any write", async () => {
    caller.token = jwt({ exp: nowS() + 60 });
    const res = fakeRes();
    await start(res);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({
      error: expect.objectContaining({ code: "token_near_expiry" }),
    });
    expect(res.setHeader).toHaveBeenCalledWith(
      "WWW-Authenticate",
      expect.stringContaining('error="invalid_token"'),
    );
    expect(prismaMock.message.create).not.toHaveBeenCalled();
    expect(prismaMock.run.create).not.toHaveBeenCalled();
    expect(vault.put).not.toHaveBeenCalled();
    expect(enqueueRunExecution).not.toHaveBeenCalled();
  });

  it("does not enqueue a run whose token could not be vaulted", async () => {
    vault.put.mockResolvedValue(false);
    await call();

    expect(enqueueRunExecution).not.toHaveBeenCalled();
    expect(prismaMock.run.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "failed" }),
      }),
    );
  });
});

describe("refresh on the owner's later calls", () => {
  it("approveRun refreshes the vault before resuming the executor", async () => {
    prismaMock.run.findFirst.mockResolvedValue({ status: "pending_approval" });
    prismaMock.approvalRequest.findFirst.mockResolvedValue({ id: "ap-1" });

    await approveRun(
      req({
        params: { assignmentId: "a-1", runId: "run-1" },
        body: { approval_request_id: "ap-1", approved: true },
      }),
      fakeRes(),
    );

    expect(vault.refresh).toHaveBeenCalledWith("run-1", caller.token);
    expect(vault.refresh.mock.invocationCallOrder[0]).toBeLessThan(
      publish.mock.invocationCallOrder[0],
    );
  });

  it("submitToolResult refreshes the vault", async () => {
    prismaMock.run.findFirst.mockResolvedValue({ status: "running" });

    await submitToolResult(
      req({
        params: { assignmentId: "a-1", runId: "run-1" },
        body: { tool_call_id: "tc-1", output: "ok" },
      }),
      fakeRes(),
    );

    expect(vault.refresh).toHaveBeenCalledWith("run-1", caller.token);
  });

  it("does not refresh a run the caller does not own", async () => {
    prismaMock.run.findFirst.mockResolvedValue(null);

    await approveRun(
      req({
        params: { assignmentId: "a-1", runId: "someone-elses" },
        body: { approval_request_id: "ap-1", approved: true },
      }),
      fakeRes(),
    );

    expect(vault.refresh).not.toHaveBeenCalled();
  });

  it("a refresh failure never fails the approval", async () => {
    prismaMock.run.findFirst.mockResolvedValue({ status: "pending_approval" });
    prismaMock.approvalRequest.findFirst.mockResolvedValue({ id: "ap-1" });
    vault.refresh.mockRejectedValue(new Error("redis down"));
    const res = fakeRes();

    await approveRun(
      req({
        params: { assignmentId: "a-1", runId: "run-1" },
        body: { approval_request_id: "ap-1", approved: true },
      }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(204);
    expect(publish).toHaveBeenCalled();
  });
});

describe("audit (Phase 12)", () => {
  it("an approval writes one tool.approval record with actor and subject", async () => {
    prismaMock.run.findFirst.mockResolvedValue({ status: "pending_approval" });
    prismaMock.approvalRequest.findFirst.mockResolvedValue({
      id: "ap-1",
      tool_name: "http_request",
    });

    await approveRun(
      req({
        params: { assignmentId: "a-1", runId: "run-1" },
        body: { approval_request_id: "ap-1", approved: false },
      }),
      fakeRes(),
    );

    expect(audit).toHaveBeenCalledOnce();
    const [actor, event] = audit.mock.calls[0];
    expect(actor).toMatchObject({ userId: "piuser-1", sub: "sub-1" });
    expect(event).toMatchObject({
      action: "tool.approval",
      outcome: "success",
      subject: { type: "user", id: "piuser-1" },
      runId: "run-1",
      details: { tool_name: "http_request", decision: "rejected" },
    });
  });

  it("an approval on a run the caller does not own is audited as denied", async () => {
    prismaMock.run.findFirst.mockResolvedValue(null);

    await approveRun(
      req({
        params: { assignmentId: "a-1", runId: "someone-elses" },
        body: { approval_request_id: "ap-1", approved: true },
      }),
      fakeRes(),
    );

    expect(audit.mock.calls[0][1]).toMatchObject({
      action: "tool.approval",
      outcome: "denied",
      runId: "someone-elses",
    });
  });

  it("a client tool result is audited", async () => {
    prismaMock.run.findFirst.mockResolvedValue({ status: "running" });

    await submitToolResult(
      req({
        params: { assignmentId: "a-1", runId: "run-1" },
        body: { tool_call_id: "tc-1", output: "ok" },
      }),
      fakeRes(),
    );

    expect(audit.mock.calls[0][1]).toMatchObject({
      action: "tool.client_result",
      outcome: "success",
      runId: "run-1",
    });
  });
});
