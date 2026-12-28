import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Server } from "node:http";
import pino, { type Logger } from "pino";
import { installGracefulShutdown, type ShutdownStep } from "./shutdown";

/**
 * Graceful shutdown: once per process, `before` steps in order, then the HTTP
 * server, then `after` steps in order, then exit 0; a failing step does not stop
 * the rest; exit 1 when it has not finished within the timeout.
 */

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
} as unknown as Logger;

let server: {
  close: ReturnType<typeof vi.fn>;
  closeIdleConnections: ReturnType<typeof vi.fn>;
};
let exit: ReturnType<typeof vi.spyOn>;
let signals: Record<string, () => void>;
let order: string[];

beforeEach(() => {
  order = [];
  server = {
    close: vi.fn(() => order.push("server.close")),
    closeIdleConnections: vi.fn(),
  };
  signals = {};
  vi.spyOn(process, "on").mockImplementation(((
    event: string,
    fn: () => void,
  ) => {
    signals[event] = fn;
    return process;
  }) as typeof process.on);
  exit = vi
    .spyOn(process, "exit")
    .mockImplementation((() => undefined) as typeof process.exit);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const step = (name: string, fail = false): ShutdownStep => ({
  name,
  run: async () => {
    order.push(name);
    if (fail) throw new Error(`${name} failed`);
  },
});

const install = (before: ShutdownStep[] = [], after: ShutdownStep[] = []) =>
  installGracefulShutdown({
    server: server as unknown as Server,
    logger,
    before,
    after,
    timeoutMs: 110_000,
  });

describe("installGracefulShutdown", () => {
  it("listens for SIGTERM and SIGINT", () => {
    install();
    expect(Object.keys(signals)).toEqual(["SIGTERM", "SIGINT"]);
  });

  it("runs before-steps, closes the server, runs after-steps, exits 0", async () => {
    const shutdown = install(
      [step("worker"), step("streams")],
      [step("prisma"), step("redis")],
    );
    await shutdown("SIGTERM");
    expect(order).toEqual(["worker", "streams", "server.close"]);
    expect(server.closeIdleConnections).toHaveBeenCalledOnce();

    await server.close.mock.calls[0][0]();
    expect(order).toEqual([
      "worker",
      "streams",
      "server.close",
      "prisma",
      "redis",
    ]);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("keeps going when a step fails", async () => {
    const shutdown = install([step("worker", true), step("streams")]);
    await shutdown("SIGINT");
    expect(order).toEqual(["worker", "streams", "server.close"]);
  });

  it("handles only the first signal", async () => {
    const shutdown = install();
    await shutdown("SIGTERM");
    await shutdown("SIGINT");
    expect(server.close).toHaveBeenCalledOnce();
  });

  it("exits 1 when shutdown has not finished within the timeout", async () => {
    vi.useFakeTimers();
    const shutdown = install([
      { name: "stuck worker", run: () => new Promise(() => {}) },
    ]);
    void shutdown("SIGTERM");
    await vi.advanceTimersByTimeAsync(109_999);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("logs every line with a single component key", async () => {
    // Raw lines: JSON.parse keeps only the last of two duplicate keys.
    const lines: string[] = [];
    const real = pino(
      { base: undefined },
      { write: (l) => lines.push(l) },
    ).child({ component: "shutdown" });
    vi.useFakeTimers();
    const shutdown = installGracefulShutdown({
      server: server as unknown as Server,
      logger: real,
      before: [step("worker"), step("streams", true)],
      after: [step("prisma")],
      timeoutMs: 1_000,
    });
    await shutdown("SIGTERM");
    await server.close.mock.calls[0][0]();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(lines.map((l) => JSON.parse(l).msg)).toEqual([
      "Shutting down gracefully",
      "Shutdown step done",
      "Shutdown step failed",
      "HTTP server closed",
      "Shutdown step done",
      "Forced shutdown after timeout",
    ]);
    for (const line of lines) {
      expect(line.match(/"component":/g)).toHaveLength(1);
    }
  });
});
