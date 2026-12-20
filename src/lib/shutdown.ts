import type { Server } from "node:http";
import type { Logger } from "pino";

export interface ShutdownStep {
  name: string;
  run: () => Promise<unknown> | unknown;
}

export interface ShutdownOptions {
  server: Server;
  /**
   * Already bound to its component (createComponentLogger("shutdown")). The lines
   * logged here add no `component` field of their own: pino does not merge a call's
   * fields with a child's bindings, so the line would carry the key twice.
   */
  logger: Logger;
  /** Run in order before the HTTP server closes (workers, open streams). */
  before?: ShutdownStep[];
  /** Run in order once the HTTP server has closed (clients, pools, Redis). */
  after?: ShutdownStep[];
  /** Forced exit. Must stay below terminationGracePeriodSeconds minus the preStop sleep. */
  timeoutMs?: number;
}

/**
 * On SIGTERM/SIGINT, once: run `before`, close the HTTP server (in-flight requests
 * finish, idle keep-alive sockets are dropped), run `after`, exit 0. A failing step
 * is logged and the rest still run. Past timeoutMs, exit 1 rather than wait for
 * the kubelet's SIGKILL. node must be PID 1 in its container (the Dockerfile execs
 * it) for SIGTERM to reach this at all.
 */
export function installGracefulShutdown({
  server,
  logger,
  before = [],
  after = [],
  timeoutMs = Number(process.env.SHUTDOWN_TIMEOUT_MS) || 10_000,
}: ShutdownOptions): (signal: string) => Promise<void> {
  let shuttingDown = false;

  const runSteps = async (steps: ShutdownStep[]) => {
    for (const { name, run } of steps) {
      try {
        await run();
        logger.info({ step: name }, "Shutdown step done");
      } catch (err) {
        logger.warn(
          { step: name, err: (err as Error).message },
          "Shutdown step failed",
        );
      }
    }
  };

  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "Shutting down gracefully");

    const timer = setTimeout(() => {
      logger.error({ timeout_ms: timeoutMs }, "Forced shutdown after timeout");
      process.exit(1);
    }, timeoutMs);
    timer.unref();

    await runSteps(before);

    server.close(async () => {
      logger.info("HTTP server closed");
      await runSteps(after);
      process.exit(0);
    });
    // Keep-alive sockets with no request in flight would otherwise hold close() open.
    server.closeIdleConnections();
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
  return shutdown;
}
