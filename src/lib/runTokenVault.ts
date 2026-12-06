import crypto from "crypto";
import type Redis from "ioredis";
import { redis as defaultRedis } from "./redis";
import { createComponentLogger } from "./logger";

const log = createComponentLogger("run-token-vault");

/**
 * Run token vault: the one place a user's access token is kept for deferred work.
 *
 * A queued run executes after the request that started it has gone, sometimes
 * much later (BullMQ retries, a stalled job re-run after a worker restart, a
 * 30-minute approval wait). It still needs the user's token for the calls it
 * makes on their behalf: the LLM assignment lookups, the instructions, memory
 * retrieval, tools such as memory_search, and the distillation trigger.
 *
 * Before Phase 10 the token rode inside the BullMQ job payload, so it was copied
 * into every job record and kept there long after the run, because BullMQ's
 * removeOnComplete / removeOnFail are applied lazily. Now the job carries only a
 * reference (the run id) and the token lives here:
 *
 * - key `run:token:<runId>`, one entry per run, deleted when the run reaches a
 *   terminal state;
 * - Redis `EX` equal to the token's own remaining lifetime, read from its `exp`.
 *   The vault therefore has no lifetime setting of its own: the access token
 *   lifespan is Keycloak's, the refresh interval is oauth2-proxy's
 *   `cookie_refresh`, and changing either needs no change here;
 * - AES-256-GCM, so a Redis dump, AOF file, backup, or any other client holding
 *   the Redis password (BullMQ's own data lives in the same instance) sees
 *   ciphertext. The key sits in the same pod that reads the entries, so this does
 *   not protect against a compromised agent-api.
 *
 * The key is RUN_TOKEN_VAULT_KEY, any secret of at least 32 characters. It is
 * stretched to 32 bytes with HKDF-SHA256, so a generated alphanumeric password
 * (the ESO Password generator used on sandbox) works as well as `openssl rand
 * -hex 32`. It is NOT admin-api's ENCRYPTION_KEY, so it can be rotated freely:
 * rotating it costs only the runs in flight, whose entries then fail to decrypt
 * and end as `session_expired`.
 *
 * Token values are never logged here. Log lines carry the run id only.
 */

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const FORMAT_VERSION = "v1";
const MIN_KEY_LENGTH = 32;
const HKDF_INFO = "bouc.io agent-api run token vault v1";

const vaultKeyName = (runId: string): string => `run:token:${runId}`;

/**
 * Raised when a run has no usable user token: none in the vault, one that no
 * longer decrypts, or a downstream service answering 401. Decision G of Phase 10:
 * such a run FAILS with `session_expired`. It never continues on the env-var LLM
 * fallback with no instructions and no memory, which is the silent degradation
 * sub-agents had before.
 */
export class SessionExpiredError extends Error {
  readonly code = "session_expired";
  constructor(detail?: string) {
    super(detail ? `session_expired: ${detail}` : "session_expired");
    this.name = "SessionExpiredError";
  }
}

export const isSessionExpiredError = (
  err: unknown,
): err is SessionExpiredError => err instanceof SessionExpiredError;

function getKey(): Buffer {
  const secret = process.env.RUN_TOKEN_VAULT_KEY;
  if (!secret) {
    throw new Error(
      `RUN_TOKEN_VAULT_KEY is required (at least ${MIN_KEY_LENGTH} characters) and is not set`,
    );
  }
  if (secret.length < MIN_KEY_LENGTH) {
    throw new Error(
      `RUN_TOKEN_VAULT_KEY must be at least ${MIN_KEY_LENGTH} characters, got ${secret.length}`,
    );
  }
  return Buffer.from(
    crypto.hkdfSync("sha256", secret, Buffer.alloc(0), HKDF_INFO, 32),
  );
}

/**
 * Validate the key at startup, before the server listens, so a missing key is
 * one clear message and not a failure on the first run. Throws with the reason.
 */
export function assertRunTokenVaultConfigured(): void {
  getKey();
}

/**
 * Minimum remaining validity, in seconds, for a token to start a run.
 * A token arriving with less than this left is refused at enqueue with
 * `401 token_near_expiry`, so the client refreshes and retries instead of
 * starting a run that would expire before its first downstream call.
 * Must stay comfortably below (access token lifespan - oauth2-proxy
 * cookie_refresh), or browser sessions would be refused near the end of every
 * refresh interval.
 */
export function getMinValiditySeconds(): number {
  const raw = Number(process.env.RUN_TOKEN_MIN_VALIDITY_S);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 300;
}

/**
 * The token's `exp`, in seconds since the epoch, or null when it cannot be read.
 *
 * Decoded without verification on purpose: every token that reaches the vault
 * has already been verified by the `authenticate` middleware, and `exp` is used
 * here only to size the Redis TTL. It grants nothing.
 */
export function tokenExpiry(token: string): number | null {
  const payload = token.split(".")[1];
  if (!payload) return null;
  try {
    const claims = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8"),
    ) as { exp?: unknown };
    return typeof claims.exp === "number" ? claims.exp : null;
  } catch {
    return null;
  }
}

/** Seconds the token has left (negative once expired), or null without an `exp`. */
export function secondsRemaining(
  token: string,
  nowMs: number = Date.now(),
): number | null {
  const exp = tokenExpiry(token);
  return exp === null ? null : Math.floor(exp - nowMs / 1000);
}

/**
 * Whether a token has enough life left to start a run: at least
 * RUN_TOKEN_MIN_VALIDITY_S. A token without `exp` is refused: the vault could not
 * size its entry, and RFC 9068 section 2.2 makes `exp` required anyway.
 */
export function hasStartValidity(
  token: string,
  nowMs: number = Date.now(),
): boolean {
  const left = secondsRemaining(token, nowMs);
  return left !== null && left >= getMinValiditySeconds();
}

function encrypt(plaintext: string): string {
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, getKey(), iv, {
    authTagLength: TAG_LENGTH,
  });
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  return [
    FORMAT_VERSION,
    iv.toString("base64"),
    cipher.getAuthTag().toString("base64"),
    ciphertext.toString("base64"),
  ].join(":");
}

function decrypt(stored: string): string {
  const parts = stored.split(":");
  if (parts.length !== 4 || parts[0] !== FORMAT_VERSION) {
    throw new Error("Unrecognised run token vault entry format");
  }
  const [, ivB64, tagB64, ctB64] = parts;
  const decipher = crypto.createDecipheriv(
    ALGORITHM,
    getKey(),
    Buffer.from(ivB64, "base64"),
    { authTagLength: TAG_LENGTH },
  );
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return (
    decipher.update(Buffer.from(ctB64, "base64")).toString("utf8") +
    decipher.final("utf8")
  );
}

export interface RunTokenVault {
  /** Store the token for a run, for exactly as long as the token is valid. False if it was not stored. */
  put(runId: string, token: string): Promise<boolean>;
  /** The run's token, or null when absent, expired, or undecryptable. */
  get(runId: string): Promise<string | null>;
  /**
   * Replace a run's token with a newer one from the run's owner (approval, client
   * tool result). Only while an entry exists, and only when the new token outlives
   * the stored one, so a stale token can never shorten a run's authority.
   */
  refresh(runId: string, token: string): Promise<boolean>;
  /** Give a child run (sub-agent) its own copy of the parent's entry. */
  copy(fromRunId: string, toRunId: string): Promise<boolean>;
  /** Drop the entry. Called on every terminal state. */
  delete(runId: string): Promise<void>;
}

export function createRunTokenVault(
  client: Redis | null,
  now: () => number = Date.now,
): RunTokenVault {
  const put = async (runId: string, token: string): Promise<boolean> => {
    if (!client) return false;
    const ttl = secondsRemaining(token, now());
    if (ttl === null || ttl <= 0) {
      log.warn(
        { runId, has_exp: ttl !== null },
        "Run token not vaulted: expired or without exp",
      );
      return false;
    }
    await client.set(vaultKeyName(runId), encrypt(token), "EX", ttl);
    return true;
  };

  const get = async (runId: string): Promise<string | null> => {
    if (!client) return null;
    const stored = await client.get(vaultKeyName(runId));
    if (!stored) return null;
    try {
      return decrypt(stored);
    } catch (err) {
      // A rotated key, or a corrupted entry. Either way the run cannot act for the
      // user any more, which the caller turns into session_expired.
      log.warn(
        { runId, err: (err as Error).message },
        "Run token vault entry could not be decrypted",
      );
      return null;
    }
  };

  const refresh = async (runId: string, token: string): Promise<boolean> => {
    if (!client) return false;
    const newTtl = secondsRemaining(token, now());
    if (newTtl === null || newTtl <= 0) return false;
    const currentTtl = await client.ttl(vaultKeyName(runId));
    // -2: no entry (run terminal, or never vaulted). -1: no expiry, which this
    // module never writes; leave such an entry alone rather than guess.
    if (currentTtl < 0 || newTtl <= currentTtl) return false;
    // XX: only overwrite, never resurrect an entry deleted in the meantime.
    const res = await client.set(
      vaultKeyName(runId),
      encrypt(token),
      "EX",
      newTtl,
      "XX",
    );
    return res === "OK";
  };

  const copy = async (fromRunId: string, toRunId: string): Promise<boolean> => {
    const token = await get(fromRunId);
    return token ? put(toRunId, token) : false;
  };

  const del = async (runId: string): Promise<void> => {
    if (!client) return;
    await client.del(vaultKeyName(runId));
  };

  return { put, get, refresh, copy, delete: del };
}

export const runTokenVault: RunTokenVault = createRunTokenVault(defaultRedis);
