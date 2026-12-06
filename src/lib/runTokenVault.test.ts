import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Redis from "ioredis";
import {
  createRunTokenVault,
  assertRunTokenVaultConfigured,
  hasStartValidity,
  secondsRemaining,
  SessionExpiredError,
  isSessionExpiredError,
} from "./runTokenVault";

/**
 * Regression guard for Phase 10: the user's access token used to ride in every
 * BullMQ job record, measured on LOCAL still sitting in a failed job 76 days after
 * its run. The vault is now the only place a deferred run keeps it, so these tests
 * pin what makes that acceptable: ciphertext at rest, a lifetime that is the
 * token's own, no stale token replacing a newer one, and a clean delete.
 */

const NOW_MS = 1_800_000_000_000;
const NOW_S = NOW_MS / 1000;

/** A JWT-shaped string. Only the payload matters to the vault, which never verifies. */
const jwt = (claims: Record<string, unknown>): string =>
  [
    Buffer.from('{"alg":"RS256","typ":"JWT"}').toString("base64url"),
    Buffer.from(JSON.stringify(claims)).toString("base64url"),
    "signature",
  ].join(".");

/** The subset of ioredis the vault uses, with real EX/XX/TTL semantics. */
function fakeRedis() {
  const store = new Map<string, { value: string; expiresAt: number }>();
  let clock = NOW_MS;
  const live = (key: string) => {
    const e = store.get(key);
    if (e && e.expiresAt <= clock) store.delete(key);
    return store.get(key);
  };
  const client = {
    async set(key: string, value: string, ex: "EX", ttl: number, xx?: "XX") {
      if (xx === "XX" && !live(key)) return null;
      store.set(key, { value, expiresAt: clock + ttl * 1000 });
      return "OK";
    },
    async get(key: string) {
      return live(key)?.value ?? null;
    },
    async ttl(key: string) {
      const e = live(key);
      return e ? Math.ceil((e.expiresAt - clock) / 1000) : -2;
    },
    async del(key: string) {
      return store.delete(key) ? 1 : 0;
    },
  };
  return {
    client: client as unknown as Redis,
    store,
    advance: (ms: number) => {
      clock += ms;
    },
    now: () => clock,
  };
}

const KEY = "0123456789abcdef0123456789abcdef-test-only";

describe("run token vault", () => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.RUN_TOKEN_VAULT_KEY;
    process.env.RUN_TOKEN_VAULT_KEY = KEY;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.RUN_TOKEN_VAULT_KEY;
    else process.env.RUN_TOKEN_VAULT_KEY = saved;
  });

  it("stores ciphertext, never the JWT, under run:token:<runId>", async () => {
    const r = fakeRedis();
    const vault = createRunTokenVault(r.client, r.now);
    const token = jwt({ exp: NOW_S + 3600, sub: "u1" });

    expect(await vault.put("run-1", token)).toBe(true);

    const stored = r.store.get("run:token:run-1")?.value ?? "";
    expect(stored).not.toContain("eyJ");
    expect(stored).not.toContain(token.split(".")[1]);
    expect(stored.startsWith("v1:")).toBe(true);
    expect(await vault.get("run-1")).toBe(token);
  });

  it("sets the Redis TTL to the token's own remaining lifetime", async () => {
    const r = fakeRedis();
    const vault = createRunTokenVault(r.client, r.now);
    await vault.put("run-1", jwt({ exp: NOW_S + 1234 }));

    expect(await r.client.ttl("run:token:run-1")).toBe(1234);
  });

  it("forgets the token when it expires, with no setting of its own", async () => {
    const r = fakeRedis();
    const vault = createRunTokenVault(r.client, r.now);
    await vault.put("run-1", jwt({ exp: NOW_S + 60 }));

    r.advance(61_000);
    expect(await vault.get("run-1")).toBeNull();
  });

  it("refuses to store an expired token or one without exp", async () => {
    const r = fakeRedis();
    const vault = createRunTokenVault(r.client, r.now);

    expect(await vault.put("a", jwt({ exp: NOW_S - 1 }))).toBe(false);
    expect(await vault.put("b", jwt({ sub: "no-exp" }))).toBe(false);
    expect(await vault.put("c", "not-a-jwt")).toBe(false);
    expect(r.store.size).toBe(0);
  });

  it("refresh replaces the token only with one that lives longer", async () => {
    const r = fakeRedis();
    const vault = createRunTokenVault(r.client, r.now);
    const older = jwt({ exp: NOW_S + 600, jti: "old" });
    const newer = jwt({ exp: NOW_S + 7200, jti: "new" });
    await vault.put("run-1", older);

    expect(await vault.refresh("run-1", newer)).toBe(true);
    expect(await vault.get("run-1")).toBe(newer);
    expect(await r.client.ttl("run:token:run-1")).toBe(7200);

    // A stale token arriving later must not shorten the run's authority.
    expect(await vault.refresh("run-1", older)).toBe(false);
    expect(await vault.get("run-1")).toBe(newer);
  });

  it("refresh never resurrects an entry that is gone (run already terminal)", async () => {
    const r = fakeRedis();
    const vault = createRunTokenVault(r.client, r.now);

    expect(await vault.refresh("run-1", jwt({ exp: NOW_S + 7200 }))).toBe(
      false,
    );
    expect(r.store.size).toBe(0);
  });

  it("copy gives a child its own entry, independent of the parent's", async () => {
    const r = fakeRedis();
    const vault = createRunTokenVault(r.client, r.now);
    const token = jwt({ exp: NOW_S + 3600 });
    await vault.put("parent", token);

    expect(await vault.copy("parent", "child")).toBe(true);
    await vault.delete("parent");

    expect(await vault.get("parent")).toBeNull();
    expect(await vault.get("child")).toBe(token);
  });

  it("copy fails when the parent has nothing to give", async () => {
    const r = fakeRedis();
    const vault = createRunTokenVault(r.client, r.now);

    expect(await vault.copy("parent", "child")).toBe(false);
    expect(r.store.size).toBe(0);
  });

  it("an entry written under another key reads as absent, not as garbage", async () => {
    const r = fakeRedis();
    const vault = createRunTokenVault(r.client, r.now);
    await vault.put("run-1", jwt({ exp: NOW_S + 3600 }));

    process.env.RUN_TOKEN_VAULT_KEY = "a-rotated-key-of-at-least-32-characters";
    expect(await vault.get("run-1")).toBeNull();
  });

  it("does nothing, and stores nothing, without Redis", async () => {
    const vault = createRunTokenVault(null);

    expect(await vault.put("run-1", jwt({ exp: NOW_S + 3600 }))).toBe(false);
    expect(await vault.get("run-1")).toBeNull();
  });

  it("requires a key of at least 32 characters at startup", () => {
    expect(() => assertRunTokenVaultConfigured()).not.toThrow();

    process.env.RUN_TOKEN_VAULT_KEY = "too-short";
    expect(() => assertRunTokenVaultConfigured()).toThrow(/at least 32/);

    delete process.env.RUN_TOKEN_VAULT_KEY;
    expect(() => assertRunTokenVaultConfigured()).toThrow(/not set/);
  });
});

describe("start validity (token_near_expiry)", () => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.RUN_TOKEN_MIN_VALIDITY_S;
    delete process.env.RUN_TOKEN_MIN_VALIDITY_S;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.RUN_TOKEN_MIN_VALIDITY_S;
    else process.env.RUN_TOKEN_MIN_VALIDITY_S = saved;
  });

  it("defaults to 300 seconds", () => {
    expect(hasStartValidity(jwt({ exp: NOW_S + 300 }), NOW_MS)).toBe(true);
    expect(hasStartValidity(jwt({ exp: NOW_S + 299 }), NOW_MS)).toBe(false);
  });

  it("follows RUN_TOKEN_MIN_VALIDITY_S", () => {
    process.env.RUN_TOKEN_MIN_VALIDITY_S = "60";
    expect(hasStartValidity(jwt({ exp: NOW_S + 61 }), NOW_MS)).toBe(true);
    expect(hasStartValidity(jwt({ exp: NOW_S + 59 }), NOW_MS)).toBe(false);
  });

  it("refuses a token without exp", () => {
    expect(hasStartValidity(jwt({ sub: "x" }), NOW_MS)).toBe(false);
    expect(secondsRemaining("garbage", NOW_MS)).toBeNull();
  });
});

describe("SessionExpiredError", () => {
  it("carries the session_expired code in its message", () => {
    const err = new SessionExpiredError("detail");
    expect(isSessionExpiredError(err)).toBe(true);
    expect(err.message).toBe("session_expired: detail");
    expect(isSessionExpiredError(new Error("session_expired"))).toBe(false);
  });
});
