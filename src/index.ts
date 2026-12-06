// Initialize OpenTelemetry FIRST so auto-instrumentation can patch http/express
// before they are imported below. No-op unless OTEL is configured (see lib/tracing.ts).
import "./lib/tracing";
// Load .env before ./app pulls in ./lib/prisma: the pg adapter reads DATABASE_URL when the
// module loads, and Prisma 7 no longer loads .env on its own (Prisma 6 did, which is the only
// reason local runs of this server ever saw .env values).
import "dotenv/config";
import app from "./app";
import { closeRedis, isRedisAvailable } from "./lib/redis";
import { closeQueues } from "./lib/queue";
import { createRunOrchestratorWorker } from "./workers/runOrchestrator";
import { registerBuiltinTools } from "./services/tools/handlers";
import { mcpClientManager } from "./services/mcp";
import { createComponentLogger } from "./lib/logger";
import { assertVerificationConfigured } from "./lib/tokenVerifier";
import { assertRunTokenVaultConfigured } from "./lib/runTokenVault";

const log = createComponentLogger("server");
const port = process.env.PORT || 3000;

// Fail fast rather than starting a server that cannot verify a token. The only
// alternatives for an unconfigured verifier are rejecting every request or
// trusting every request, and the second one is the hole this closes.
try {
  assertVerificationConfigured();
} catch (err) {
  log.error(
    { err: (err as Error).message },
    "Refusing to start: token verification is not configured",
  );
  process.exit(1);
}

// Same reasoning for the run token vault: without its key no queued run could
// act for its user, and every run would end as session_expired.
try {
  assertRunTokenVaultConfigured();
} catch (err) {
  log.error(
    { err: (err as Error).message },
    "Refusing to start: the run token vault is not configured",
  );
  process.exit(1);
}

// Register built-in tools before starting worker
registerBuiltinTools();

// Connect to configured MCP servers and discover their tools. Fire-and-forget:
// MCP being unavailable at boot is non-fatal and must not block startup.
mcpClientManager
  .initialize()
  .catch((err) =>
    log.warn({ err }, "MCP init failed — continuing without MCP tools"),
  );

// Start the Run Orchestrator worker
const worker = createRunOrchestratorWorker();

const server = app.listen(port, () => {
  log.info({ port }, "Server running");
  if (isRedisAvailable()) {
    log.info("Redis connection available, BullMQ queues initialized");
    if (worker) {
      log.info("Run Orchestrator worker started");
    }
  } else {
    log.warn("Redis not available, queue features disabled");
  }
});

// Graceful shutdown handler
const shutdown = async (signal: string) => {
  log.info({ signal }, "Shutting down gracefully...");

  server.close(async () => {
    log.info("HTTP server closed");

    try {
      // Close worker first
      if (worker) {
        await worker.close();
        log.info("Run Orchestrator worker closed");
      }

      await mcpClientManager.shutdown();
      log.info("MCP client manager closed");

      await closeQueues();
      log.info("BullMQ queues closed");

      await closeRedis();
      log.info("Redis connection closed");
    } catch (error) {
      log.error({ err: error }, "Error during shutdown");
    }

    process.exit(0);
  });

  // Force exit if graceful shutdown takes too long
  setTimeout(() => {
    log.error("Forced shutdown after timeout");
    process.exit(1);
  }, 10000);
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
