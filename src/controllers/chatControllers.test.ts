import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response } from "express";

/**
 * The /v1/chats compatibility surface (chats and chat messages). Its contract is the
 * chatbot UI's flat { error: "..." } envelope, and every lookup must stay scoped to
 * surface = "chat" and to the caller.
 */

const { mockPrisma, fakeReq, recordingRes, USER_CTX } = await vi.hoisted(
  () => import("../test/helpers"),
);

const prisma = vi.hoisted(() =>
  mockPrisma({
    assignment: [
      "create",
      "findMany",
      "count",
      "findUnique",
      "update",
      "delete",
    ],
    message: ["findMany", "count", "create", "findFirst", "delete"],
    messageFeedback: ["upsert"],
  }),
);
const state = vi.hoisted(() => ({ ctx: null as typeof USER_CTX | null }));
const maybeDistillChat = vi.hoisted(() => vi.fn());

vi.mock("../lib/prisma", () => ({ prisma }));
vi.mock("../lib/auth", () => ({
  getUserContextFromRequest: () => state.ctx,
}));
vi.mock("../services/chat/distillation", () => ({ maybeDistillChat }));

const chats = await import("./chatController");
const messages = await import("./chatMessageController");

const T = new Date("2026-01-01T00:00:00Z");
const CHAT = {
  id: "chat-1",
  title: "Hello",
  summary: "",
  user_id: "piuser-1",
  created_at: T,
  updated_at: T,
  metadata: { model_id: "m" },
};
const OWNED = { id: "chat-1", user_id: "piuser-1", surface: "chat" };
const MSG = {
  id: "msg-1",
  assignment_id: "chat-1",
  role: "user",
  content: "hi",
  created_at: T,
  metadata: {},
  prompt_tokens: 0,
  completion_tokens: 0,
  total_tokens: 0,
  feedback: null,
};

type Handler = (req: Request, res: Response) => Promise<unknown>;
async function call(handler: Handler, over: Record<string, unknown> = {}) {
  const r = recordingRes();
  await handler(
    fakeReq({ params: { id: "chat-1", messageId: "msg-1" }, ...over }),
    r.res,
  );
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

const ALL: Array<[string, Handler]> = [
  ["createChat", chats.createChat],
  ["getChats", chats.getChats],
  ["getChatById", chats.getChatById],
  ["updateChat", chats.updateChat],
  ["deleteChat", chats.deleteChat],
  ["getMessagesByChatId", messages.getMessagesByChatId],
  ["createMessage", messages.createMessage],
  ["getMessageById", messages.getMessageById],
  ["deleteMessage", messages.deleteMessage],
  ["submitFeedback", messages.submitFeedback],
];

const VALID_BODY: Record<string, unknown> = {
  createChat: { title: "t", model_id: "m" },
  createMessage: { role: "user", content: "hi" },
  submitFeedback: { rating: "positive" },
};

describe("every chat handler", () => {
  it.each(ALL)("%s refuses a caller with no identity", async (_n, handler) => {
    state.ctx = null;
    const r = await call(handler);
    expect(statusOf(r)).toBe(401);
    expect(bodyOf(r)).toEqual({ error: "Unauthorized: User ID missing" });
  });

  it.each(ALL)(
    "%s answers 500 with a flat error when the database fails",
    async (name, handler) => {
      for (const model of [
        prisma.assignment,
        prisma.message,
        prisma.messageFeedback,
      ]) {
        for (const fn of Object.values(model))
          fn.mockRejectedValue(new Error("db"));
      }
      const r = await call(handler, { body: VALID_BODY[name] ?? {} });
      expect(statusOf(r)).toBe(500);
      expect(typeof bodyOf(r).error).toBe("string");
      vi.resetAllMocks();
    },
  );

  const OWNED_LOOKUPS = ALL.filter(
    ([n]) => n !== "createChat" && n !== "getChats",
  );

  it.each(OWNED_LOOKUPS)(
    "%s 404s an agent assignment posing as a chat",
    async (name, handler) => {
      prisma.assignment.findUnique.mockResolvedValue({
        ...OWNED,
        ...CHAT,
        surface: "agent",
      });
      const r = await call(handler, { body: VALID_BODY[name] ?? {} });
      expect(statusOf(r)).toBe(404);
      expect(bodyOf(r)).toEqual({ error: "Chat not found" });
    },
  );

  it.each(OWNED_LOOKUPS)(
    "%s 403s someone else's chat",
    async (name, handler) => {
      prisma.assignment.findUnique.mockResolvedValue({
        ...CHAT,
        ...OWNED,
        user_id: "other",
      });
      const r = await call(handler, { body: VALID_BODY[name] ?? {} });
      expect(statusOf(r)).toBe(403);
    },
  );
});

describe("chats", () => {
  it("createChat requires a title", async () => {
    const r = await call(chats.createChat, { body: { model_id: "m" } });
    expect(statusOf(r)).toBe(400);
    expect(bodyOf(r)).toEqual({ error: "Title is required" });
  });

  it("createChat needs no model_id and stores no label without one", async () => {
    prisma.assignment.create.mockResolvedValue({ ...CHAT, metadata: {} });
    const r = await call(chats.createChat, { body: { title: "Hello" } });
    expect(prisma.assignment.create.mock.calls[0][0].data.metadata).toEqual({});
    expect(statusOf(r)).toBe(201);
  });

  it("createChat stores a chat-surface assignment for the caller's org", async () => {
    prisma.assignment.create.mockResolvedValue(CHAT);
    const r = await call(chats.createChat, {
      body: { title: "Hello", model_id: "m", summary: "s" },
    });
    expect(prisma.assignment.create.mock.calls[0][0].data).toEqual({
      title: "Hello",
      user_id: "piuser-1",
      org_id: "org-1",
      surface: "chat",
      summary: "s",
      metadata: { model_id: "m" },
    });
    expect(statusOf(r)).toBe(201);
    expect(bodyOf(r)).toMatchObject({ id: "chat-1", title: "Hello" });
  });

  it("getChats paginates, caps the limit and falls back on an unknown sort", async () => {
    prisma.assignment.findMany.mockResolvedValue([CHAT]);
    prisma.assignment.count.mockResolvedValue(1);
    await call(chats.getChats, {
      query: { page: "2", limit: "500", sort: "password", order: "asc" },
    });
    expect(prisma.assignment.findMany.mock.calls[0][0]).toMatchObject({
      where: { user_id: "piuser-1", surface: "chat", org_id: "org-1" },
      orderBy: { updated_at: "asc" },
      skip: 100,
      take: 100,
    });
  });

  it("getChats reports the model of each chat's latest run, not the create-time label", async () => {
    prisma.assignment.findMany.mockResolvedValue([
      { ...CHAT, runs: [{ model_name: "ministral-3:3b" }] },
    ]);
    prisma.assignment.count.mockResolvedValue(1);
    const r = await call(chats.getChats);
    expect(prisma.assignment.findMany.mock.calls[0][0].select.runs).toEqual({
      where: { model_name: { not: null } },
      orderBy: { created_at: "desc" },
      take: 1,
      select: { model_name: true },
    });
    expect(bodyOf(r).data[0].model_id).toBe("ministral-3:3b");
    expect(bodyOf(r).data[0]).not.toHaveProperty("runs");
    expect(bodyOf(r).data[0].metadata).not.toHaveProperty("model_id");
  });

  it("getChats sorts by an allowed column, newest first by default", async () => {
    state.ctx = { ...USER_CTX, orgId: null as unknown as string };
    prisma.assignment.findMany.mockResolvedValue([]);
    prisma.assignment.count.mockResolvedValue(0);
    await call(chats.getChats, { query: { sort: "title" } });
    const args = prisma.assignment.findMany.mock.calls[0][0];
    expect(args.orderBy).toEqual({ title: "desc" });
    expect(args.where).not.toHaveProperty("org_id");
  });

  it("getChatById returns the caller's chat", async () => {
    prisma.assignment.findUnique.mockResolvedValue({
      ...CHAT,
      surface: "chat",
    });
    expect(bodyOf(await call(chats.getChatById))).toMatchObject({
      id: "chat-1",
    });
  });

  it("updateChat writes only the given fields", async () => {
    prisma.assignment.findUnique.mockResolvedValue(OWNED);
    prisma.assignment.update.mockResolvedValue({ ...CHAT, title: "New" });
    const r = await call(chats.updateChat, { body: { title: "New" } });
    expect(prisma.assignment.update.mock.calls[0][0].data).toEqual({
      title: "New",
      summary: undefined,
    });
    expect(bodyOf(r).title).toBe("New");
  });

  it("deleteChat deletes the assignment", async () => {
    prisma.assignment.findUnique.mockResolvedValue(OWNED);
    const r = await call(chats.deleteChat);
    expect(prisma.assignment.delete).toHaveBeenCalledWith({
      where: { id: "chat-1" },
    });
    expect(statusOf(r)).toBe(204);
  });
});

describe("chat messages", () => {
  beforeEach(() => {
    prisma.assignment.findUnique.mockResolvedValue(OWNED);
  });

  it("lists only the conversational roles, oldest first", async () => {
    prisma.message.findMany.mockResolvedValue([MSG]);
    prisma.message.count.mockResolvedValue(1);
    const r = await call(messages.getMessagesByChatId, {
      query: { page: "1", limit: "5" },
    });
    expect(prisma.message.findMany.mock.calls[0][0]).toMatchObject({
      where: { assignment_id: "chat-1", role: { in: ["user", "assistant"] } },
      orderBy: { created_at: "asc" },
      take: 5,
    });
    expect(bodyOf(r).data[0].id).toBe("msg-1");
  });

  it("createMessage requires a role and content", async () => {
    expect(
      statusOf(await call(messages.createMessage, { body: { role: "user" } })),
    ).toBe(400);
  });

  it("creates a user message without triggering distillation", async () => {
    prisma.message.create.mockResolvedValue(MSG);
    const r = await call(messages.createMessage, {
      body: { role: "user", content: "hi" },
    });
    expect(prisma.message.create.mock.calls[0][0].data).toMatchObject({
      metadata: {},
      prompt_tokens: 0,
      total_tokens: 0,
    });
    expect(statusOf(r)).toBe(201);
    expect(maybeDistillChat).not.toHaveBeenCalled();
  });

  it("considers distillation after an assistant message", async () => {
    prisma.message.create.mockResolvedValue({ ...MSG, role: "assistant" });
    prisma.assignment.findUnique
      .mockResolvedValueOnce(OWNED)
      .mockResolvedValueOnce({
        id: "chat-1",
        last_distilled_at: null,
        distilled_message_count: 0,
      });
    await call(messages.createMessage, {
      body: {
        role: "assistant",
        content: "a",
        prompt_tokens: 3,
        completion_tokens: 4,
      },
    });
    expect(prisma.message.create.mock.calls[0][0].data.total_tokens).toBe(7);
    expect(maybeDistillChat).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({ id: "chat-1" }),
      "piuser-1",
      "tok",
    );
  });

  it("skips distillation if the chat vanished, and never double-sends on a late error", async () => {
    prisma.message.create.mockResolvedValue({ ...MSG, role: "assistant" });
    prisma.assignment.findUnique
      .mockResolvedValueOnce(OWNED)
      .mockResolvedValueOnce(null);
    await call(messages.createMessage, {
      body: { role: "assistant", content: "a" },
    });
    expect(maybeDistillChat).not.toHaveBeenCalled();

    prisma.assignment.findUnique
      .mockResolvedValueOnce(OWNED)
      .mockRejectedValueOnce(new Error("db"));
    const r = recordingRes();
    r.status.mockImplementation(() => {
      (r.res as { headersSent: boolean }).headersSent = true;
      return r.res;
    });
    await messages.createMessage(
      fakeReq({
        params: { id: "chat-1" },
        body: { role: "assistant", content: "a" },
      }),
      r.res,
    );
    expect(r.status).toHaveBeenCalledTimes(1);
    expect(r.status).toHaveBeenCalledWith(201);
  });

  it.each([
    ["getMessageById", messages.getMessageById, {}],
    ["deleteMessage", messages.deleteMessage, {}],
    ["submitFeedback", messages.submitFeedback, { rating: "positive" }],
  ])("%s 404s a message from another chat", async (_n, handler, body) => {
    prisma.message.findFirst.mockResolvedValue(null);
    const r = await call(handler, { body });
    expect(statusOf(r)).toBe(404);
    expect(prisma.message.findFirst.mock.calls[0][0].where).toEqual({
      id: "msg-1",
      assignment_id: "chat-1",
    });
  });

  it("returns and deletes a message in the chat", async () => {
    prisma.message.findFirst.mockResolvedValue(MSG);
    expect(bodyOf(await call(messages.getMessageById)).id).toBe("msg-1");
    const del = await call(messages.deleteMessage);
    expect(prisma.message.delete).toHaveBeenCalledWith({
      where: { id: "msg-1" },
    });
    expect(statusOf(del)).toBe(204);
  });

  it("validates and upserts message feedback", async () => {
    expect(
      statusOf(await call(messages.submitFeedback, { body: { rating: "5" } })),
    ).toBe(400);

    prisma.message.findFirst.mockResolvedValue({ id: "msg-1" });
    const r = await call(messages.submitFeedback, {
      body: { rating: "negative", comment: "wrong" },
    });
    expect(prisma.messageFeedback.upsert).toHaveBeenCalledWith({
      where: { message_id: "msg-1" },
      create: { message_id: "msg-1", rating: "negative", comment: "wrong" },
      update: { rating: "negative", comment: "wrong" },
    });
    expect(statusOf(r)).toBe(204);
  });
});
