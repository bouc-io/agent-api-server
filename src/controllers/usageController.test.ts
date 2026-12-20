import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response } from "express";

/**
 * Token usage views: the run-based /v1/usage pair, scoped by org when the token has
 * one, and the message-based per-chat view kept for chatbot contract parity.
 */

const { mockPrisma, fakeReq, recordingRes, USER_CTX } = await vi.hoisted(
  () => import("../test/helpers"),
);

const prisma = vi.hoisted(() =>
  mockPrisma({
    run: ["aggregate", "groupBy", "findMany"],
    assignment: ["findFirst", "findUnique"],
    message: ["findMany"],
  }),
);
const state = vi.hoisted(() => ({ ctx: null as typeof USER_CTX | null }));

vi.mock("../lib/prisma", () => ({ prisma }));
vi.mock("../lib/auth", () => ({
  getUserContextFromRequest: () => state.ctx,
}));

const c = await import("./usageController");

const T = new Date("2026-01-01T00:00:00Z");
const SUM = {
  _sum: {
    prompt_tokens: 10,
    completion_tokens: 5,
    total_tokens: 15,
    llm_calls: 2,
  },
  _count: { id: 3 },
};
const EMPTY = {
  _sum: {
    prompt_tokens: null,
    completion_tokens: null,
    total_tokens: null,
    llm_calls: null,
  },
  _count: { id: null },
};
const ZERO_TOTALS = {
  prompt_tokens: 0,
  completion_tokens: 0,
  total_tokens: 0,
  llm_calls: 0,
  completed_runs: 0,
};

type Handler = (req: Request, res: Response) => Promise<unknown>;
async function call(handler: Handler, params: Record<string, string> = {}) {
  const r = recordingRes();
  await handler(fakeReq({ params }), r.res);
  return r;
}
const statusOf = (r: ReturnType<typeof recordingRes>) =>
  r.status.mock.calls[0]?.[0];
const bodyOf = (r: ReturnType<typeof recordingRes>) =>
  r.json.mock.calls[0]?.[0];

beforeEach(() => {
  vi.clearAllMocks();
  state.ctx = { ...USER_CTX };
});

describe("getUserUsage", () => {
  it("answers 401 without a user", async () => {
    state.ctx = null;
    const r = await call(c.getUserUsage);
    expect(statusOf(r)).toBe(401);
    expect(prisma.run.aggregate).not.toHaveBeenCalled();
  });

  it("totals completed runs in the caller's org, per assignment too", async () => {
    prisma.run.aggregate.mockResolvedValue(SUM);
    prisma.run.groupBy.mockResolvedValue([
      { assignment_id: "a-1", ...SUM },
      { assignment_id: "a-2", ...EMPTY },
    ]);

    const r = await call(c.getUserUsage);

    const where = { user_id: "piuser-1", status: "completed", org_id: "org-1" };
    expect(prisma.run.aggregate).toHaveBeenCalledWith(
      expect.objectContaining({ where }),
    );
    expect(prisma.run.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        by: ["assignment_id"],
        where,
        orderBy: { _sum: { total_tokens: "desc" } },
      }),
    );
    expect(bodyOf(r)).toEqual({
      user_id: "piuser-1",
      org_id: "org-1",
      totals: {
        prompt_tokens: 10,
        completion_tokens: 5,
        total_tokens: 15,
        llm_calls: 2,
        completed_runs: 3,
      },
      by_assignment: [
        {
          assignment_id: "a-1",
          prompt_tokens: 10,
          completion_tokens: 5,
          total_tokens: 15,
          llm_calls: 2,
          completed_runs: 3,
        },
        { assignment_id: "a-2", ...ZERO_TOTALS },
      ],
    });
  });

  it("does not filter by org when the token has none, and zero-fills nulls", async () => {
    state.ctx = { ...USER_CTX, orgId: null };
    prisma.run.aggregate.mockResolvedValue(EMPTY);
    prisma.run.groupBy.mockResolvedValue([]);

    const r = await call(c.getUserUsage);

    expect(prisma.run.aggregate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { user_id: "piuser-1", status: "completed" },
      }),
    );
    expect(bodyOf(r).totals).toEqual(ZERO_TOTALS);
  });

  it("answers 500 on a database error", async () => {
    prisma.run.aggregate.mockRejectedValue(new Error("db"));
    const r = await call(c.getUserUsage);
    expect(statusOf(r)).toBe(500);
    expect(bodyOf(r).error.message).toBe("Failed to get usage");
  });
});

describe("getAssignmentUsage", () => {
  const params = { assignmentId: "a-1" };

  it("answers 401 without a user", async () => {
    state.ctx = null;
    const r = await call(c.getAssignmentUsage, params);
    expect(statusOf(r)).toBe(401);
  });

  it("404s an assignment outside the caller's scope", async () => {
    prisma.assignment.findFirst.mockResolvedValue(null);
    const r = await call(c.getAssignmentUsage, params);
    expect(prisma.assignment.findFirst).toHaveBeenCalledWith({
      where: { id: "a-1", user_id: "piuser-1", org_id: "org-1" },
    });
    expect(statusOf(r)).toBe(404);
    expect(prisma.run.aggregate).not.toHaveBeenCalled();
  });

  it("scopes by user only when the token has no org", async () => {
    state.ctx = { ...USER_CTX, orgId: null };
    prisma.assignment.findFirst.mockResolvedValue(null);
    await call(c.getAssignmentUsage, params);
    expect(prisma.assignment.findFirst).toHaveBeenCalledWith({
      where: { id: "a-1", user_id: "piuser-1" },
    });
  });

  it("lists the completed runs with their token counts", async () => {
    prisma.assignment.findFirst.mockResolvedValue({ id: "a-1" });
    prisma.run.aggregate.mockResolvedValue(EMPTY);
    prisma.run.findMany.mockResolvedValue([
      {
        id: "run-1",
        created_at: T,
        ended_at: T,
        prompt_tokens: 1,
        completion_tokens: 2,
        total_tokens: 3,
        llm_calls: 1,
      },
      {
        id: "run-2",
        created_at: T,
        ended_at: null,
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
        llm_calls: 0,
      },
    ]);

    const r = await call(c.getAssignmentUsage, params);

    expect(prisma.run.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { assignment_id: "a-1", status: "completed" },
        orderBy: { created_at: "desc" },
      }),
    );
    const body = bodyOf(r);
    expect(body.assignment_id).toBe("a-1");
    expect(body.totals).toEqual(ZERO_TOTALS);
    expect(body.runs).toEqual([
      {
        run_id: "run-1",
        created_at: T.toISOString(),
        ended_at: T.toISOString(),
        prompt_tokens: 1,
        completion_tokens: 2,
        total_tokens: 3,
        llm_calls: 1,
      },
      expect.objectContaining({ run_id: "run-2", ended_at: null }),
    ]);
  });

  it("answers 500 on a database error", async () => {
    prisma.assignment.findFirst.mockRejectedValue(new Error("db"));
    const r = await call(c.getAssignmentUsage, params);
    expect(statusOf(r)).toBe(500);
    expect(bodyOf(r).error.message).toBe("Failed to get assignment usage");
  });
});

describe("getChatUsage", () => {
  const params = { chatId: "chat-1" };

  it("answers 401 in the chat surface's flat envelope", async () => {
    state.ctx = null;
    const r = await call(c.getChatUsage, params);
    expect(statusOf(r)).toBe(401);
    expect(bodyOf(r)).toEqual({ error: "Unauthorized: User ID missing" });
  });

  it.each([
    ["a missing chat", null],
    [
      "an assignment of the agent surface",
      { user_id: "piuser-1", surface: "agent" },
    ],
  ])("404s %s", async (_case, chat) => {
    prisma.assignment.findUnique.mockResolvedValue(chat);
    const r = await call(c.getChatUsage, params);
    expect(statusOf(r)).toBe(404);
    expect(bodyOf(r)).toEqual({ error: "Chat not found" });
  });

  it("403s another user's chat", async () => {
    prisma.assignment.findUnique.mockResolvedValue({
      user_id: "someone-else",
      surface: "chat",
    });
    const r = await call(c.getChatUsage, params);
    expect(statusOf(r)).toBe(403);
    expect(prisma.message.findMany).not.toHaveBeenCalled();
  });

  it("sums the assistant messages only, zero-filling null counts", async () => {
    prisma.assignment.findUnique.mockResolvedValue({
      user_id: "piuser-1",
      surface: "chat",
    });
    prisma.message.findMany.mockResolvedValue([
      { id: "m1", role: "user", prompt_tokens: 99, created_at: T },
      {
        id: "m2",
        role: "assistant",
        prompt_tokens: 4,
        completion_tokens: 6,
        total_tokens: 10,
        created_at: T,
      },
      {
        id: "m3",
        role: "assistant",
        prompt_tokens: null,
        completion_tokens: null,
        total_tokens: null,
        created_at: T,
      },
    ]);

    const r = await call(c.getChatUsage, params);

    expect(bodyOf(r)).toEqual({
      chat_id: "chat-1",
      totals: {
        prompt_tokens: 4,
        completion_tokens: 6,
        total_tokens: 10,
        assistant_messages: 2,
      },
      messages: [
        {
          id: "m2",
          prompt_tokens: 4,
          completion_tokens: 6,
          total_tokens: 10,
          created_at: T.toISOString(),
        },
        {
          id: "m3",
          prompt_tokens: 0,
          completion_tokens: 0,
          total_tokens: 0,
          created_at: T.toISOString(),
        },
      ],
    });
  });

  it("answers 500 on a database error", async () => {
    prisma.assignment.findUnique.mockRejectedValue(new Error("db"));
    const r = await call(c.getChatUsage, params);
    expect(statusOf(r)).toBe(500);
    expect(bodyOf(r)).toEqual({ error: "Failed to get chat usage" });
  });
});
