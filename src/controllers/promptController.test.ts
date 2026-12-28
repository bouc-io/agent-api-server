import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response } from "express";

/**
 * The read-only prompt registry endpoints, run against the real generated promptset
 * (so fixtureRender is exercised for every assembled prompt) and the tool listing.
 * The registry is wrapped only so a test can make it throw for the 500 paths.
 */

const { fakeReq, recordingRes, mockPrisma } = await vi.hoisted(
  () => import("../test/helpers"),
);

const fail = vi.hoisted(() => ({ on: false }));
const prisma = vi.hoisted(() => mockPrisma({ tool: ["findMany"] }));

vi.mock("../lib/prisma", () => ({ prisma }));
vi.mock("../prompts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../prompts")>();
  const guard =
    <A extends unknown[], R>(fn: (...args: A) => R) =>
    (...args: A): R => {
      if (fail.on) throw new Error("registry broken");
      return fn(...args);
    };
  return {
    ...real,
    listPrompts: guard(real.listPrompts),
    getPrompt: guard(real.getPrompt),
  };
});

const c = await import("./promptController");
const { listTools } = await import("./toolController");
const { PROMPTSET_HASH, PROMPTSET_VERSION, listPrompts } =
  await import("../prompts");

type Handler = (req: Request, res: Response) => Promise<unknown>;
async function call(handler: Handler, over: Record<string, unknown> = {}) {
  const r = recordingRes();
  await handler(fakeReq(over), r.res);
  return r;
}
const statusOf = (r: ReturnType<typeof recordingRes>) =>
  r.status.mock.calls[0]?.[0];
const bodyOf = (r: ReturnType<typeof recordingRes>) =>
  r.json.mock.calls[0]?.[0];

beforeEach(() => {
  vi.clearAllMocks();
  fail.on = false;
});

describe("listPrompts", () => {
  it("lists every unit with the promptset handle", async () => {
    const r = await call(c.listPrompts);
    const body = bodyOf(r);
    expect(body.promptset_version).toBe(PROMPTSET_VERSION);
    expect(body.promptset_hash).toBe(PROMPTSET_HASH);
    expect(body.count).toBe(listPrompts().length);
    expect(body.prompts).toContainEqual(
      expect.objectContaining({
        id: "executor.system",
        includes: expect.any(Array),
        variables: expect.any(Array),
      }),
    );
  });
});

describe("getPromptById", () => {
  it("404s an unknown id", async () => {
    const r = await call(c.getPromptById, { params: { id: "nope" } });
    expect(statusOf(r)).toBe(404);
    expect(bodyOf(r).error.message).toBe("Unknown prompt id: nope");
  });

  it("marks an assembled prompt and lists nothing that includes it", async () => {
    const r = await call(c.getPromptById, {
      params: { id: "executor.system" },
    });
    expect(bodyOf(r)).toMatchObject({
      id: "executor.system",
      assembled_by_builder: true,
      included_by: [],
      renderable: true,
      template: expect.any(String),
    });
  });

  it("lists the prompts a fragment feeds into", async () => {
    const r = await call(c.getPromptById, {
      params: { id: "frag.security-untrusted" },
    });
    const body = bodyOf(r);
    expect(body.assembled_by_builder).toBe(false);
    expect(body.included_by.length).toBeGreaterThan(0);
  });
});

describe("getRenderedPrompt", () => {
  it("404s an unknown id", async () => {
    const r = await call(c.getRenderedPrompt, { params: { id: "nope" } });
    expect(statusOf(r)).toBe(404);
  });

  it.each([
    "executor.system",
    "direct.system",
    "planner.system",
    "chat.system",
    "replanner.input",
    "frag.tool-error",
  ])("renders %s against the fixture", async (id) => {
    const r = await call(c.getRenderedPrompt, { params: { id } });
    const body = bodyOf(r);
    expect(body).toMatchObject({ id, client_type: "web", fixture: "default" });
    expect(body.rendered.length).toBeGreaterThan(0);
    expect(body.rendered_length).toBe(body.rendered.length);
    expect(body.rendered).not.toMatch(/\{\{/);
  });

  it("renders the CLI variant only for client_type=cli", async () => {
    const cli = bodyOf(
      await call(c.getRenderedPrompt, {
        params: { id: "executor.system" },
        query: { client_type: "cli" },
      }),
    );
    const other = bodyOf(
      await call(c.getRenderedPrompt, {
        params: { id: "executor.system" },
        query: { client_type: "tv" },
      }),
    );
    expect(cli.client_type).toBe("cli");
    expect(other.client_type).toBe("web");
    expect(cli.rendered).not.toBe(other.rendered);
  });
});

describe("getPromptset", () => {
  it("answers the version handle and the service identity", async () => {
    const r = await call(c.getPromptset);
    expect(bodyOf(r)).toMatchObject({
      promptset_version: PROMPTSET_VERSION,
      promptset_hash: PROMPTSET_HASH,
      service: "bouc.io-agent-api-server",
      service_version: expect.any(String),
    });
  });
});

describe("500 envelope", () => {
  it.each<[string, Handler, string]>([
    ["listPrompts", c.listPrompts, "Failed to list prompts"],
    ["getPromptById", c.getPromptById, "Failed to get prompt"],
    ["getRenderedPrompt", c.getRenderedPrompt, "Failed to render prompt"],
    ["getPromptset", c.getPromptset, "Failed to get promptset"],
  ])("%s answers 500 when the registry throws", async (_n, handler, msg) => {
    fail.on = true;
    const r = await call(handler, { params: { id: "frag.tool-error" } });
    expect(statusOf(r)).toBe(500);
    expect(bodyOf(r)).toEqual({
      error: { code: "INTERNAL_ERROR", message: msg },
    });
  });
});

describe("listTools", () => {
  it("returns the tool rows", async () => {
    prisma.tool.findMany.mockResolvedValue([{ name: "echo" }]);
    const r = await call(listTools);
    expect(bodyOf(r)).toEqual({ tools: [{ name: "echo" }] });
  });

  it("answers 500 on a database error", async () => {
    prisma.tool.findMany.mockRejectedValue(new Error("db"));
    const r = await call(listTools);
    expect(statusOf(r)).toBe(500);
    expect(bodyOf(r).error.message).toBe("Failed to list tools");
  });
});
