import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response } from "express";

/**
 * The assignment message endpoints. createMessage is the second path that starts a
 * run (beside POST .../runs), so it must keep the same rules: near-expiry refusal
 * before any write, one active run per assignment, the token vaulted and never on
 * the job, and a failed run when the queue is down.
 */

const { mockPrisma, fakeReq, recordingRes, USER_CTX } = await vi.hoisted(
  () => import("../test/helpers"),
);

const prisma = vi.hoisted(() =>
  mockPrisma({
    assignment: ["findFirst"],
    message: ["findMany", "create", "findUnique", "delete"],
    run: ["findFirst", "create", "update"],
  }),
);
const state = vi.hoisted(() => ({ ctx: null as typeof USER_CTX | null }));
const vault = vi.hoisted(() => ({ put: vi.fn(), delete: vi.fn() }));
const enqueueRunExecution = vi.hoisted(() => vi.fn());

vi.mock("../lib/prisma", () => ({ prisma }));
vi.mock("../lib/queue", () => ({ enqueueRunExecution }));
vi.mock("../lib/runTokenVault", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/runTokenVault")>()),
  runTokenVault: vault,
}));
vi.mock("../lib/auth", () => ({
  getUserIdFromRequest: () => state.ctx?.userId ?? null,
  getUserContextFromRequest: () => state.ctx,
}));

const c = await import("./messageController");

const T = new Date("2026-01-01T00:00:00Z");
const MSG = {
  id: "msg-1",
  assignment_id: "a-1",
  role: "user",
  content: "hi",
  metadata: null,
  created_at: T,
};
const PARAMS = { assignment_id: "a-1", message_id: "msg-1" };

/** An unsigned JWT that is valid for an hour: enough for hasStartValidity. */
const freshToken = () =>
  [
    "e30",
    Buffer.from(
      JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 }),
    ).toString("base64url"),
    "s",
  ].join(".");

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
  state.ctx = { ...USER_CTX, accessToken: freshToken() };
  prisma.assignment.findFirst.mockResolvedValue({ id: "a-1" });
});

describe("auth and ownership", () => {
  it.each<[string, Handler]>([
    ["listMessages", c.listMessages],
    ["createMessage", c.createMessage],
    ["getMessage", c.getMessage],
    ["deleteMessage", c.deleteMessage],
  ])("%s answers 401 without a user", async (_name, handler) => {
    state.ctx = null;
    const r = await call(handler);
    expect(statusOf(r)).toBe(401);
    expect(bodyOf(r).error.code).toBe("UNAUTHORIZED");
    expect(prisma.assignment.findFirst).not.toHaveBeenCalled();
  });

  it.each<[string, Handler]>([
    ["listMessages", c.listMessages],
    ["createMessage", c.createMessage],
    ["getMessage", c.getMessage],
    ["deleteMessage", c.deleteMessage],
  ])(
    "%s 404s an assignment the caller does not own",
    async (_name, handler) => {
      prisma.assignment.findFirst.mockResolvedValue(null);
      const r = await call(handler, { body: { content: "x" } });
      expect(statusOf(r)).toBe(404);
      expect(bodyOf(r).error.message).toBe("Assignment not found");
      expect(prisma.assignment.findFirst).toHaveBeenCalledWith({
        where: { id: "a-1", user_id: "piuser-1" },
      });
    },
  );

  it.each<[string, Handler, string]>([
    ["listMessages", c.listMessages, "Failed to list messages"],
    ["createMessage", c.createMessage, "Failed to create message"],
    ["getMessage", c.getMessage, "Failed to get message"],
    ["deleteMessage", c.deleteMessage, "Failed to delete message"],
  ])("%s answers 500 on a database error", async (_name, handler, message) => {
    prisma.assignment.findFirst.mockRejectedValue(new Error("db down"));
    const r = await call(handler, { body: { content: "x" } });
    expect(statusOf(r)).toBe(500);
    expect(bodyOf(r)).toEqual({
      error: { code: "INTERNAL_ERROR", message },
    });
  });
});

describe("listMessages", () => {
  it("pages the assignment's messages oldest first", async () => {
    prisma.message.findMany.mockResolvedValue([MSG]);
    const r = await call(c.listMessages, { query: { page: "3", limit: "10" } });
    expect(prisma.message.findMany).toHaveBeenCalledWith({
      where: { assignment_id: "a-1" },
      orderBy: { created_at: "asc" },
      take: 10,
      skip: 20,
    });
    expect(bodyOf(r)).toEqual({
      data: [MSG],
      pagination: { has_more: false },
    });
  });

  it("defaults to the first page of 20", async () => {
    prisma.message.findMany.mockResolvedValue([]);
    await call(c.listMessages);
    expect(prisma.message.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 20, skip: 0 }),
    );
  });
});

describe("createMessage", () => {
  beforeEach(() => {
    prisma.message.create.mockResolvedValue(MSG);
    prisma.run.findFirst.mockResolvedValue(null);
    prisma.run.create.mockResolvedValue({ id: "run-1", status: "queued" });
    vault.put.mockResolvedValue(true);
    enqueueRunExecution.mockResolvedValue("job-1");
  });

  it("refuses a near-expiry token before writing anything", async () => {
    state.ctx = { ...USER_CTX, accessToken: "not-a-jwt" };
    const r = await call(c.createMessage, { body: { content: "hi" } });
    expect(statusOf(r)).toBe(401);
    expect(bodyOf(r).error.code).toBe("token_near_expiry");
    expect(r.setHeader).toHaveBeenCalledWith(
      "WWW-Authenticate",
      expect.stringContaining('error="invalid_token"'),
    );
    expect(prisma.assignment.findFirst).not.toHaveBeenCalled();
    expect(prisma.message.create).not.toHaveBeenCalled();
  });

  it("writes the message, starts a run and answers 202", async () => {
    const r = await call(c.createMessage, {
      body: {
        content: "hi",
        options: { agent_id: "researcher", client_type: "cli" },
      },
    });

    expect(prisma.message.create).toHaveBeenCalledWith({
      data: {
        assignment_id: "a-1",
        role: "user",
        content: "hi",
        metadata: {},
      },
    });
    expect(prisma.run.create).toHaveBeenCalledWith({
      data: {
        assignment_id: "a-1",
        user_id: "piuser-1",
        org_id: "org-1",
        sub: "sub-1",
        session_id: "sid-1",
        client_id: "monochrome-agent-ui",
        agent_id: "researcher",
        trigger_message_id: "msg-1",
        status: "queued",
      },
    });
    expect(vault.put).toHaveBeenCalledWith("run-1", state.ctx?.accessToken);
    // The job carries the run id, never the token.
    expect(enqueueRunExecution).toHaveBeenCalledWith({
      runId: "run-1",
      assignmentId: "a-1",
      userId: "piuser-1",
      orgId: "org-1",
      clientType: "cli",
      evalMode: false,
    });
    expect(statusOf(r)).toBe(202);
    expect(bodyOf(r)).toEqual({
      assignment_id: "a-1",
      user_message: {
        id: "msg-1",
        assignment_id: "a-1",
        role: "user",
        content: "hi",
        created_at: T.toISOString(),
        metadata: {},
      },
      run: {
        id: "run-1",
        status: "queued",
        stream_url: "/v1/assignments/a-1/runs/run-1/stream",
      },
    });
  });

  it("keeps an explicit role and metadata, and passes eval_mode only when true", async () => {
    await call(c.createMessage, {
      body: {
        content: "x",
        role: "system",
        metadata: { k: 1 },
        options: { eval_mode: true },
      },
    });
    expect(prisma.message.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ role: "system", metadata: { k: 1 } }),
    });
    expect(prisma.run.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ agent_id: "default" }),
    });
    expect(enqueueRunExecution).toHaveBeenCalledWith(
      expect.objectContaining({ clientType: "web", evalMode: true }),
    );
  });

  it("omits the org from the job when the token has none", async () => {
    state.ctx = { ...USER_CTX, orgId: null, accessToken: freshToken() };
    await call(c.createMessage, { body: { content: "x" } });
    expect(enqueueRunExecution).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: undefined }),
    );
  });

  it("409s when the assignment already has an active run", async () => {
    prisma.run.findFirst.mockResolvedValue({ id: "run-0" });
    const r = await call(c.createMessage, { body: { content: "x" } });
    expect(statusOf(r)).toBe(409);
    expect(bodyOf(r)).toMatchObject({
      error: { code: "CONFLICT" },
      active_run_id: "run-0",
    });
    expect(prisma.run.create).not.toHaveBeenCalled();
  });

  it.each([
    ["the queue is unavailable", true, null],
    ["the vault refused the token", false, "job-1"],
  ])("fails the run and answers 503 when %s", async (_case, vaulted, jobId) => {
    vault.put.mockResolvedValue(vaulted);
    enqueueRunExecution.mockResolvedValue(jobId);
    const r = await call(c.createMessage, { body: { content: "x" } });

    expect(vault.delete).toHaveBeenCalledWith("run-1");
    expect(prisma.run.update).toHaveBeenCalledWith({
      where: { id: "run-1" },
      data: {
        status: "failed",
        error: "Queue service unavailable",
        ended_at: expect.any(Date),
      },
    });
    expect(statusOf(r)).toBe(503);
    expect(bodyOf(r).error.code).toBe("SERVICE_UNAVAILABLE");
    if (!vaulted) expect(enqueueRunExecution).not.toHaveBeenCalled();
  });
});

describe("getMessage and deleteMessage", () => {
  it.each<[string, Handler]>([
    ["getMessage", c.getMessage],
    ["deleteMessage", c.deleteMessage],
  ])("%s 404s a missing message", async (_name, handler) => {
    prisma.message.findUnique.mockResolvedValue(null);
    const r = await call(handler);
    expect(statusOf(r)).toBe(404);
    expect(bodyOf(r).error.message).toBe("Message not found");
    expect(prisma.message.delete).not.toHaveBeenCalled();
  });

  it.each<[string, Handler]>([
    ["getMessage", c.getMessage],
    ["deleteMessage", c.deleteMessage],
  ])("%s 404s a message from another assignment", async (_name, handler) => {
    prisma.message.findUnique.mockResolvedValue({
      ...MSG,
      assignment_id: "a-2",
    });
    const r = await call(handler);
    expect(statusOf(r)).toBe(404);
    expect(bodyOf(r).error.message).toBe(
      "Message not found in this assignment",
    );
    expect(prisma.message.delete).not.toHaveBeenCalled();
  });

  it("returns the message", async () => {
    prisma.message.findUnique.mockResolvedValue(MSG);
    const r = await call(c.getMessage);
    expect(prisma.message.findUnique).toHaveBeenCalledWith({
      where: { id: "msg-1" },
    });
    expect(bodyOf(r)).toEqual(MSG);
  });

  it("deletes the message and answers 204", async () => {
    prisma.message.findUnique.mockResolvedValue(MSG);
    const r = await call(c.deleteMessage);
    expect(prisma.message.delete).toHaveBeenCalledWith({
      where: { id: "msg-1" },
    });
    expect(statusOf(r)).toBe(204);
    expect(r.send).toHaveBeenCalled();
  });
});

describe("getConversationSummary", () => {
  it("answers the placeholder summary", async () => {
    const r = await call(c.getConversationSummary);
    expect(bodyOf(r)).toEqual({
      summary: "Conversation summary not implemented yet.",
    });
  });
});
