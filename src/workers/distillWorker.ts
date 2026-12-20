import axios from "axios";
import { Job, UnrecoverableError, Worker } from "bullmq";
import { redis } from "../lib/redis";
import { createComponentLogger } from "../lib/logger";
import { withJobSpan } from "../lib/jobTrace";
import { runTokenVault } from "../lib/runTokenVault";
import { DISTILL_QUEUE_NAME, type DistillJobData } from "../lib/distillQueue";
import { distillationClient } from "../services/memory/distillationClient";

const log = createComponentLogger("distill-worker");

/** Statuses worth retrying: the distiller was busy, failed a step, or timed out. */
const isRetryableStatus = (status: number) =>
  status >= 500 || status === 408 || status === 429;

/**
 * One attempt: read the user's token from the vault, run the distillation
 * synchronously, and forget the token on success. A missing token (expired, or a
 * rotated vault key) and a 4xx answer other than 408/429 end the job without
 * further retries; everything else is retried with the queue's backoff.
 */
export async function processDistillJob(
  job: Job<DistillJobData>,
): Promise<unknown> {
  const { vaultId, request, traceparent, tracestate } = job.data;
  return withJobSpan(
    "distill.execute",
    { traceparent, tracestate },
    {
      "distill.job_id": job.id ?? vaultId,
      "distill.attempt": job.attemptsMade + 1,
    },
    async () => {
      const token = await runTokenVault.get(vaultId);
      if (!token) {
        throw new UnrecoverableError(
          "session_expired: the user's token is no longer available",
        );
      }
      try {
        const result = await distillationClient.distillSync(request, token);
        await runTokenVault.delete(vaultId);
        log.info(
          {
            job_id: job.id,
            source_id: request.source.id,
            attempt: job.attemptsMade + 1,
            result,
          },
          "Distillation completed",
        );
        return result;
      } catch (err) {
        const status = axios.isAxiosError(err)
          ? err.response?.status
          : undefined;
        if (status !== undefined && !isRetryableStatus(status)) {
          throw new UnrecoverableError(`distiller answered ${status}`);
        }
        throw err;
      }
    },
  );
}

export const createDistillWorker = (): Worker<DistillJobData> | null => {
  if (!redis) {
    log.warn("Redis not available, distill worker not started");
    return null;
  }
  const worker = new Worker<DistillJobData>(
    DISTILL_QUEUE_NAME,
    processDistillJob,
    {
      connection: redis,
      // The distiller caps concurrent sync runs (DISTILL_SYNC_CONCURRENCY) and
      // answers 503 past it; one per pod keeps us under that cap.
      concurrency: Math.max(
        1,
        Number(process.env.DISTILL_WORKER_CONCURRENCY) || 1,
      ),
    },
  );

  worker.on("failed", (job, err) => {
    if (!job) return;
    const final =
      err instanceof UnrecoverableError ||
      job.attemptsMade >= (job.opts.attempts ?? 1);
    log.warn(
      {
        job_id: job.id,
        source_id: job.data.request.source.id,
        attempt: job.attemptsMade,
        final,
        err: err.message,
      },
      final
        ? "Distillation failed for good"
        : "Distillation attempt failed, will retry",
    );
    // No further attempt will need the token.
    if (final) {
      runTokenVault.delete(job.data.vaultId).catch(() => undefined);
    }
  });
  worker.on("error", (err) => log.error({ err }, "Distill worker error"));
  return worker;
};
