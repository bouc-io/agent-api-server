// .env first (local development only; the cluster sets real env vars): lib/tracing
// reads process.env when it loads, and the pg adapter in ./lib/prisma reads
// DATABASE_URL when that module loads (Prisma 7 no longer loads .env on its own).
import "dotenv/config";
// Initialize OpenTelemetry before express is imported, so auto-instrumentation can
// patch http/express. No-op unless OTEL is configured (see lib/tracing.ts).
import "./lib/tracing";
import app from "./app";
import { closeRedis, isRedisAvailable } from "./lib/redis";
import { closeQueues } from "./lib/queue";
import { closeDistillQueue } from "./lib/distillQueue";
import { prisma } from "./lib/prisma";
import { installGracefulShutdown } from "./lib/shutdown";
import { endAllStreams } from "./lib/sseRegistry";
import { createRunOrchestratorWorker } from "./workers/runOrchestrator";
import { createDistillWorker } from "./workers/distillWorker";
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

// Start the Run Orchestrator worker, and the worker for durable distillation jobs
const worker = createRunOrchestratorWorker();
const distillWorker = createDistillWorker();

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

// Graceful shutdown. Order matters:
// 1. The distill worker is force-closed: its job (a sync call that may run minutes)
//    is not waited for; it goes back to the queue as stalled and is retried.
// 2. The run worker stops taking jobs and waits for its active runs, so a rollout
//    does not re-run their tool calls. Their open streams still relay the ending.
// 3. Remaining run streams are ended: an SSE response never ends by itself, and
//    server.close() would wait on it. Clients reconnect with Last-Event-ID.
// 4. The HTTP server closes, then MCP connections, queues, Prisma and Redis.
// SHUTDOWN_TIMEOUT_MS (chart: 110s) sits under the 120s grace period.
installGracefulShutdown({
  server,
  logger: createComponentLogger("shutdown"),
  before: [
    { name: "distill worker", run: () => distillWorker?.close(true) },
    { name: "run worker", run: () => worker?.close() },
    { name: "run streams", run: () => endAllStreams() },
  ],
  after: [
    { name: "mcp clients", run: () => mcpClientManager.shutdown() },
    { name: "run queue", run: () => closeQueues() },
    { name: "distill queue", run: () => closeDistillQueue() },
    { name: "prisma", run: () => prisma.$disconnect() },
    { name: "redis", run: () => closeRedis() },
  ],
});
