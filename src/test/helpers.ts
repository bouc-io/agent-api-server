import { vi, type Mock } from "vitest";
import type { Request, Response } from "express";

/**
 * Shared unit-test helpers. Test-only: excluded from the build (tsconfig) and from
 * coverage (vitest.config.ts).
 *
 * vi.mock factories are hoisted above imports, so a test that needs these inside a
 * factory loads them with `await vi.hoisted(() => import("../test/helpers"))`.
 */

/** A recording Express response. Every method returns `res`, so calls chain. */
export interface FakeRes {
  res: Response;
  json: Mock;
  status: Mock;
  send: Mock;
  setHeader: Mock;
  write: Mock;
  end: Mock;
  flushHeaders: Mock;
  on: Mock;
  /** Chunks passed to res.write, in order. */
  chunks: string[];
  /** Fire a listener registered with res.on (e.g. "close"). */
  emit: (event: string) => void;
}

export function fakeRes(): Response {
  return recordingRes().res;
}

export function recordingRes(): FakeRes {
  const chunks: string[] = [];
  const listeners: Record<string, Array<() => void>> = {};
  const res = {} as Response;
  const chain = () => vi.fn(() => res);
  const fake: FakeRes = {
    res,
    json: chain(),
    status: chain(),
    send: chain(),
    setHeader: chain(),
    write: vi.fn((c: string) => {
      chunks.push(c);
      return true;
    }),
    end: chain(),
    flushHeaders: chain(),
    on: vi.fn((event: string, cb: () => void) => {
      (listeners[event] ??= []).push(cb);
      return res;
    }),
    chunks,
    emit: (event) => (listeners[event] ?? []).forEach((cb) => cb()),
  };
  Object.assign(res, {
    json: fake.json,
    status: fake.status,
    send: fake.send,
    setHeader: fake.setHeader,
    write: fake.write,
    end: fake.end,
    flushHeaders: fake.flushHeaders,
    on: fake.on,
    headersSent: false,
  });
  return fake;
}

/** An Express request with empty params, query, body and headers, plus overrides. */
export function fakeReq(over: Record<string, unknown> = {}): Request {
  return {
    params: {},
    query: {},
    body: {},
    headers: {},
    ...over,
  } as unknown as Request;
}

/**
 * Build a Prisma client mock from a model-to-methods map, e.g.
 * `mockPrisma({ run: ["findFirst", "update"] })`. Every method is a bare vi.fn();
 * `$transaction` runs a callback against the same mock, or awaits an array.
 */
export function mockPrisma<const S extends Record<string, readonly string[]>>(
  spec: S,
): { [M in keyof S]: { [F in S[M][number]]: Mock } } & {
  $transaction: Mock;
  $queryRaw: Mock;
  $executeRaw: Mock;
} {
  const client: Record<string, unknown> = {};
  for (const [model, methods] of Object.entries(spec)) {
    client[model] = Object.fromEntries(methods.map((m) => [m, vi.fn()]));
  }
  client.$queryRaw = vi.fn();
  client.$executeRaw = vi.fn();
  client.$transaction = vi.fn(async (arg: unknown) =>
    typeof arg === "function"
      ? (arg as (tx: unknown) => unknown)(client)
      : Promise.all(arg as unknown[]),
  );
  return client as ReturnType<typeof mockPrisma<S>>;
}

/** The caller context getUserContextFromRequest returns in controller tests. */
export const USER_CTX = {
  userId: "piuser-1",
  orgId: "org-1",
  roles: ["bouc_user"],
  accessToken: "tok",
  sub: "sub-1",
  sid: "sid-1",
  azp: "monochrome-agent-ui",
};
