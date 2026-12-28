import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * The audit record shape (Phase 12, decision E): actor from the verified token,
 * subject apart, outcome, and never a token. Also the log identity scope that
 * puts user_id / org_id on every line (decision B).
 */

const info = vi.hoisted(() => vi.fn());
const child = vi.hoisted(() => vi.fn(() => ({ info })));
vi.mock("./logger", () => ({ logger: { child } }));

const { audit } = await import("./audit");
const { runWithLogIdentity, logIdentityFields } = await import("./logContext");

const actor = {
  userId: "piuser-1",
  orgId: "org-1",
  roles: ["bouc_admin"],
  accessToken: "eyJ.secret.token",
  sub: "sub-1",
  sid: "sid-1",
  azp: "oauth2-proxy",
};

beforeEach(() => info.mockClear());

describe("audit", () => {
  it("writes through a child logger tagged component=audit, audit=true", () => {
    expect(child).toHaveBeenCalledWith({ component: "audit", audit: true });
  });

  it("separates actor and subject, and carries the session", () => {
    audit(actor, {
      action: "tool.approval",
      outcome: "success",
      subject: { type: "user", id: "piuser-2" },
      runId: "run-1",
      details: { decision: "approved" },
    });

    const [record, msg] = info.mock.calls[0];
    expect(record).toMatchObject({
      action: "tool.approval",
      outcome: "success",
      actor: { sub: "sub-1", preferred_username: "piuser-1" },
      subject: { type: "user", id: "piuser-2" },
      org_id: "org-1",
      session_id: "sid-1",
      run_id: "run-1",
      details: { decision: "approved" },
    });
    expect(msg).toBe("audit: tool.approval success");
  });

  it("never writes the actor's token", () => {
    audit(actor, { action: "x", outcome: "denied" });
    expect(JSON.stringify(info.mock.calls[0])).not.toContain("eyJ");
  });

  it("records a system actor as nulls", () => {
    audit(null, { action: "tool.approval", outcome: "success" });
    expect(info.mock.calls[0][0].actor).toEqual({
      sub: null,
      preferred_username: null,
    });
  });
});

describe("log identity scope", () => {
  it("adds user_id and org_id inside the scope only", async () => {
    expect(logIdentityFields()).toEqual({});
    await runWithLogIdentity({ userId: "u1", orgId: "o1" }, async () => {
      await new Promise((r) => setTimeout(r, 1));
      expect(logIdentityFields()).toEqual({ user_id: "u1", org_id: "o1" });
    });
    expect(logIdentityFields()).toEqual({});
  });

  it("omits an org that is not set", () => {
    runWithLogIdentity({ userId: "u1", orgId: null }, () => {
      expect(logIdentityFields()).toEqual({ user_id: "u1" });
    });
  });
});
