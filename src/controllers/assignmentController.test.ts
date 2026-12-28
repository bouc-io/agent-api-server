import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response } from "express";

/**
 * Guards the surface separation. The chat surface shares the Assignment table, so
 * listAssignments must exclude surface='chat' rows or the agent's conversation list
 * shows every chat. This was observed leaking against a real database before the
 * filter was added, so it is worth a regression test rather than a comment.
 *
 * The rest of the file covers the CRUD handlers: every lookup scoped to the caller
 * (and to their org when the token has one), 404 on a zero-row write, 500 envelope.
 */

const { mockPrisma, fakeReq, fakeRes, recordingRes, USER_CTX } =
  await vi.hoisted(() => import("../test/helpers"));

const prisma = vi.hoisted(() =>
  mockPrisma({
    assignment: [
      "create",
      "findMany",
      "count",
      "findFirst",
      "updateMany",
      "deleteMany",
    ],
  }),
);
const state = vi.hoisted(() => ({ ctx: null as typeof USER_CTX | null }));

vi.mock("../lib/prisma", () => ({ prisma }));
vi.mock("../lib/auth", () => ({
  getUserContextFromRequest: () => state.ctx,
}));

const c = await import("./assignmentController");
const { listAssignments } = c;

beforeEach(() => {
  vi.clearAllMocks();
  state.ctx = { ...USER_CTX, orgId: null };
  prisma.assignment.findMany.mockResolvedValue([]);
  prisma.assignment.count.mockResolvedValue(0);
});

describe("listAssignments surface separation", () => {
  it("excludes chat conversations from the agent list", async () => {
    await listAssignments({ query: {} } as unknown as Request, fakeRes());

    expect(prisma.assignment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ surface: "agent" }),
      }),
    );
  });

  it("applies the same filter to the pagination count", async () => {
    await listAssignments({ query: {} } as unknown as Request, fakeRes());

    expect(prisma.assignment.count).toHaveBeenCalledWith({
      where: expect.objectContaining({ surface: "agent" }),
    });
  });

  it("still scopes by user, and by org when the caller has one", async () => {
    await listAssignments({ query: {} } as unknown as Request, fakeRes());
    const { where } = prisma.assignment.findMany.mock.calls[0][0];
    expect(where.user_id).toBe("piuser-1");
    // orgId is null for this caller, so no org_id key at all rather than org_id: null.
    expect("org_id" in where).toBe(false);
  });
});

type Handler = (req: Request, res: Response) => Promise<unknown>;
async function call(handler: Handler, over: Record<string, unknown> = {}) {
  const r = recordingRes();
  await handler(fakeReq({ params: { id: "a-1" }, ...over }), r.res);
  return r;
}
const statusOf = (r: ReturnType<typeof recordingRes>) =>
  r.status.mock.calls[0]?.[0];
const bodyOf = (r: ReturnType<typeof recordingRes>) =>
  r.json.mock.calls[0]?.[0];

const ALL: Array<[string, Handler]> = [
  ["createAssignment", c.createAssignment],
  ["listAssignments", c.listAssignments],
  ["getAssignment", c.getAssignment],
  ["updateAssignment", c.updateAssignment],
  ["deleteAssignment", c.deleteAssignment],
  ["archiveAssignment", c.archiveAssignment],
  ["unarchiveAssignment", c.unarchiveAssignment],
];

describe("assignment CRUD: auth and errors", () => {
  it.each(ALL)("%s answers 401 without a user", async (_n, handler) => {
    state.ctx = null;
    const r = await call(handler);
    expect(statusOf(r)).toBe(401);
    expect(bodyOf(r).error.code).toBe("UNAUTHORIZED");
  });

  it.each<[string, Handler, string, string]>([
    [
      "createAssignment",
      c.createAssignment,
      "create",
      "Failed to create assignment",
    ],
    [
      "listAssignments",
      c.listAssignments,
      "findMany",
      "Failed to list assignments",
    ],
    ["getAssignment", c.getAssignment, "findFirst", "Failed to get assignment"],
    [
      "updateAssignment",
      c.updateAssignment,
      "updateMany",
      "Failed to update assignment",
    ],
    [
      "deleteAssignment",
      c.deleteAssignment,
      "deleteMany",
      "Failed to delete assignment",
    ],
    [
      "archiveAssignment",
      c.archiveAssignment,
      "updateMany",
      "Failed to archive assignment",
    ],
    [
      "unarchiveAssignment",
      c.unarchiveAssignment,
      "updateMany",
      "Failed to unarchive assignment",
    ],
  ])(
    "%s answers 500 on a database error",
    async (_n, handler, method, message) => {
      const fn = prisma.assignment[method as "create"];
      fn.mockRejectedValue(new Error("db"));
      const r = await call(handler);
      expect(statusOf(r)).toBe(500);
      expect(bodyOf(r)).toEqual({
        error: { code: "INTERNAL_ERROR", message },
      });
    },
  );

  it.each<[string, Handler]>([
    ["updateAssignment", c.updateAssignment],
    ["deleteAssignment", c.deleteAssignment],
    ["archiveAssignment", c.archiveAssignment],
    ["unarchiveAssignment", c.unarchiveAssignment],
  ])(
    "%s 404s when no row in the caller's scope matched",
    async (_n, handler) => {
      prisma.assignment.updateMany.mockResolvedValue({ count: 0 });
      prisma.assignment.deleteMany.mockResolvedValue({ count: 0 });
      const r = await call(handler);
      expect(statusOf(r)).toBe(404);
      expect(bodyOf(r).error.message).toBe("Assignment not found");
    },
  );
});

describe("createAssignment", () => {
  it("defaults the title and metadata and stamps user and org", async () => {
    state.ctx = { ...USER_CTX };
    prisma.assignment.create.mockResolvedValue({ id: "a-1" });
    const r = await call(c.createAssignment);
    expect(prisma.assignment.create).toHaveBeenCalledWith({
      data: {
        title: "New Conversation",
        metadata: {},
        user_id: "piuser-1",
        org_id: "org-1",
      },
    });
    expect(bodyOf(r)).toEqual({ id: "a-1" });
  });

  it("keeps a given title and metadata", async () => {
    await call(c.createAssignment, {
      body: { title: "Trip", metadata: { k: 1 } },
    });
    expect(prisma.assignment.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ title: "Trip", metadata: { k: 1 } }),
    });
  });
});

describe("listAssignments: paging and sorting", () => {
  it("pages, sorts and reports the total pages", async () => {
    state.ctx = { ...USER_CTX };
    prisma.assignment.findMany.mockResolvedValue([{ id: "a-1" }]);
    prisma.assignment.count.mockResolvedValue(45);

    const r = await call(c.listAssignments, {
      query: { page: "2", limit: "20", sort: "created_at", order: "asc" },
    });

    expect(prisma.assignment.findMany).toHaveBeenCalledWith({
      where: { user_id: "piuser-1", surface: "agent", org_id: "org-1" },
      take: 20,
      skip: 20,
      orderBy: { created_at: "asc" },
    });
    expect(bodyOf(r)).toEqual({
      data: [{ id: "a-1" }],
      pagination: { page: 2, limit: 20, total: 45, total_pages: 3 },
    });
  });
});

describe("single-assignment handlers", () => {
  it("getAssignment returns the row scoped to user and org", async () => {
    state.ctx = { ...USER_CTX };
    prisma.assignment.findFirst.mockResolvedValue({ id: "a-1" });
    const r = await call(c.getAssignment);
    expect(prisma.assignment.findFirst).toHaveBeenCalledWith({
      where: { id: "a-1", user_id: "piuser-1", org_id: "org-1" },
    });
    expect(bodyOf(r)).toEqual({ id: "a-1" });
  });

  it("getAssignment 404s a row outside the caller's scope", async () => {
    prisma.assignment.findFirst.mockResolvedValue(null);
    const r = await call(c.getAssignment);
    expect(statusOf(r)).toBe(404);
  });

  it("updateAssignment writes only title and metadata", async () => {
    prisma.assignment.updateMany.mockResolvedValue({ count: 1 });
    const r = await call(c.updateAssignment, {
      body: { title: "T", metadata: { a: 1 }, user_id: "someone-else" },
    });
    expect(prisma.assignment.updateMany).toHaveBeenCalledWith({
      where: { id: "a-1", user_id: "piuser-1" },
      data: { title: "T", metadata: { a: 1 } },
    });
    expect(bodyOf(r)).toEqual({ success: true });
  });

  it("deleteAssignment answers 204", async () => {
    prisma.assignment.deleteMany.mockResolvedValue({ count: 1 });
    const r = await call(c.deleteAssignment);
    expect(statusOf(r)).toBe(204);
    expect(r.send).toHaveBeenCalled();
  });

  it.each<[string, Handler, boolean]>([
    ["archiveAssignment", c.archiveAssignment, true],
    ["unarchiveAssignment", c.unarchiveAssignment, false],
  ])("%s sets is_archived=%s", async (_n, handler, archived) => {
    prisma.assignment.updateMany.mockResolvedValue({ count: 1 });
    const r = await call(handler);
    expect(prisma.assignment.updateMany).toHaveBeenCalledWith({
      where: { id: "a-1", user_id: "piuser-1" },
      data: { is_archived: archived },
    });
    expect(bodyOf(r)).toEqual({ success: true });
  });
});
