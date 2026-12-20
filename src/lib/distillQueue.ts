import { Queue } from "bullmq";
import { redis, isRedisAvailable } from "./redis";
import { createComponentLogger } from "./logger";
import { TraceCarrier, injectTraceContext } from "./jobTrace";
import { runTokenVault } from "./runTokenVault";
import type { DistillRequest } from "../services/memory/distillationClient";

const log = createComponentLogger("distill-queue");

export const DISTILL_QUEUE_NAME = "distill";

/**
 * A durable distillation request. Like a run job it carries NO credential: the
 * user's token sits in the run token vault under `vaultId` (encrypted, expiring
 * with the token itself), and the worker reads it on every attempt. A retry
 * therefore either has a still-valid token or ends as session_expired; it never
 * sends a stale one.
 */
export interface DistillJobData extends TraceCarrier {
  vaultId: string;
  request: DistillRequest;
}

const attempts = Math.max(1, Number(process.env.DISTILL_JOB_ATTEMPTS) || 6);

/**
 * 6 attempts, 30s exponential backoff: retries at about 30s, 1m, 2m, 4m and 8m, so
 * a distiller restart or a busy spell (503 from its concurrency cap) is absorbed.
 * Retries past the token's lifetime stop as session_expired.
 */
export const distillQueue =
  isRedisAvailable() && redis
    ? new Queue<DistillJobData>(DISTILL_QUEUE_NAME, {
        connection: redis,
        defaultJobOptions: {
          attempts,
          backoff: { type: "exponential", delay: 30_000 },
          removeOnComplete: { age: 24 * 3600, count: 100 },
          removeOnFail: { age: 7 * 24 * 3600, count: 500 },
        },
      })
    : null;

/**
 * Queue a distillation. The job id doubles as the vault id: one per run (so a
 * re-queued run cannot distill twice), one per trigger for chats. Returns the job
 * id, or null when nothing was queued (no Redis, or a token that has already
 * expired).
 */
export async function enqueueDistillation(
  request: DistillRequest,
  token: string,
  nowMs: number = Date.now(),
): Promise<string | null> {
  if (!distillQueue) {
    log.warn("Distill queue not available, Redis may not be configured");
    return null;
  }
  const runId = request.metadata?.run_id;
  const jobId = runId
    ? `distill-run-${runId}`
    : `distill-${request.source.type}-${request.source.id}-${nowMs}`;

  if (!(await runTokenVault.put(jobId, token))) {
    log.warn(
      { job_id: jobId },
      "Distillation not queued: the token has expired or has no exp",
    );
    return null;
  }
  await distillQueue.add(
    "distill",
    { vaultId: jobId, request, ...injectTraceContext() },
    { jobId },
  );
  return jobId;
}

export const closeDistillQueue = async (): Promise<void> => {
  if (distillQueue) await distillQueue.close();
};
