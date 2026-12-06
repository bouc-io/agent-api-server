import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Regression guard for Phase 10, step 10.4. Measured before it: sub-agent runs were
 * enqueued with no token at all, so a child lost the org's LLM assignment, its
 * instructions, and made its memory calls as the service account. A child now gets
 * its own copy of the parent's vault entry and the parent's identity, and a parent
 * with nothing to give cannot start one.
 */

const prismaMock = vi.hoisted(() => ({
  assignment: { findUnique: vi.fn(), create: vi.fn() },
  message: { create: vi.fn() },
  run: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
}));
const vault = vi.hoisted(() => ({ copy: vi.fn(), delete: vi.fn() }));
const enqueueRunExecution = vi.hoisted(() => vi.fn());

vi.mock("../../lib/prisma", () => ({ prisma: prismaMock }));
vi.mock("../../lib/queue", () => ({ enqueueRunExecution }));
vi.mock("../../lib/events", () => ({ getChannelName: (id: string) => id }));
vi.mock("../../lib/runTokenVault", () => ({ runTokenVault: vault }));

const { runSubagent } = await import("./subagentRunner");

const input = {
  parentAssignmentId: "parent-a",
  parentRunId: "parent-run",
  userId: "piuser-1",
  orgId: "org-1",
  goal: "look something up",
};

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.REDIS_URL;
  prismaMock.assignment.findUnique.mockResolvedValue({ settings: {} });
  prismaMock.assignment.create.mockResolvedValue({ id: "child-a" });
  prismaMock.message.create.mockResolvedValue({ id: "m-1" });
  prismaMock.run.findUnique.mockResolvedValue({
    sub: "sub-1",
    session_id: "sid-1",
    client_id: "agent-cli",
  });
  prismaMock.run.create.mockResolvedValue({ id: "child-run" });
});

describe("sub-agent identity", () => {
  it("records the parent's identity and parent_run_id on the child run", async () => {
    vault.copy.mockResolvedValue(true);
    await runSubagent(input);

    expect(prismaMock.run.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          user_id: "piuser-1",
          org_id: "org-1",
          sub: "sub-1",
          session_id: "sid-1",
          client_id: "agent-cli",
          parent_run_id: "parent-run",
        }),
      }),
    );
  });

  it("copies the parent's vault entry to the child's own key", async () => {
    vault.copy.mockResolvedValue(true);
    await runSubagent(input);

    expect(vault.copy).toHaveBeenCalledWith("parent-run", "child-run");
  });

  it("does not start a child when the parent has no usable token", async () => {
    vault.copy.mockResolvedValue(false);
    const res = await runSubagent(input);

    expect(res.success).toBe(false);
    expect(res.error).toMatch(/^session_expired/);
    expect(enqueueRunExecution).not.toHaveBeenCalled();
    expect(prismaMock.run.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "child-run" },
        data: expect.objectContaining({ status: "failed" }),
      }),
    );
  });
});
