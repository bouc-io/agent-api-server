import { Queue, QueueEvents } from "bullmq";
import { redis, isRedisAvailable } from "./redis";
import { createComponentLogger } from "./logger";
import { TraceCarrier, injectTraceContext } from "./jobTrace";

const log = createComponentLogger("queue");

// Queue names
export const QUEUE_NAMES = {
  RUN_EXECUTION: "run-execution",
} as const;

// Run execution queue with enhanced retry configuration
export const runExecutionQueue =
  isRedisAvailable() && redis
    ? new Queue(QUEUE_NAMES.RUN_EXECUTION, {
        connection: redis,
        defaultJobOptions: {
          attempts: 3, // Max 3 attempts
          backoff: {
            type: "exponential",
            delay: 5000, // 5s initial delay: 5s, 10s, 20s
          },
          removeOnComplete: {
            age: 24 * 3600, // Keep completed jobs for 24 hours
            count: 100, // Keep last 100 completed jobs
          },
          removeOnFail: {
            age: 7 * 24 * 3600, // Keep failed jobs for 7 days
            count: 500, // Keep last 500 failed jobs
          },
        },
      })
    : null;

// Queue events for monitoring (optional, useful for debugging)
export const runExecutionQueueEvents =
  isRedisAvailable() && redis
    ? new QueueEvents(QUEUE_NAMES.RUN_EXECUTION, { connection: redis })
    : null;

/**
 * Type definition for run execution job data.
 *
 * Carries NO credential. The user's access token lives in the run token vault
 * (lib/runTokenVault.ts), keyed by runId; the job is only a reference to it.
 * BullMQ keeps job records long after the run (removeOnComplete/removeOnFail are
 * applied lazily), so anything put here persists where nobody decided it should.
 */
export interface RunExecutionJobData extends TraceCarrier {
  runId: string;
  assignmentId: string;
  userId: string;
  orgId?: string;
  clientType?: string; // 'cli' | 'web' — controls which tools are visible to the LLM
  /** Set by headless eval clients to request HITL auto-approval. Only honored when
   *  the server has EVAL_AUTO_APPROVE=true; ignored in production. */
  evalMode?: boolean;
  // traceparent / tracestate (TraceCarrier): the W3C context of the request that
  // queued the run, written by enqueueRunExecution (Phase 12). Not a credential.
}

/**
 * Enqueue a run for execution
 * @param data - The run execution job data
 * @returns The job ID if successful, null if queue is not available
 */
export const enqueueRunExecution = async (
  data: RunExecutionJobData,
): Promise<string | null> => {
  if (!runExecutionQueue) {
    log.warn("Run execution queue not available, Redis may not be configured");
    return null;
  }

  log.debug(
    {
      runId: data.runId,
      assignmentId: data.assignmentId,
      userId: data.userId,
      orgId: data.orgId,
      clientType: data.clientType,
      evalMode: data.evalMode,
    },
    "Enqueueing run execution job",
  );
  // The enqueueing request's trace context, so the worker's run.execute span is
  // its child (lib/jobTrace.ts). Taken from the ACTIVE context: a sub-agent
  // enqueued from inside a run joins that run's trace.
  const job = await runExecutionQueue.add(
    "execute",
    { ...data, ...injectTraceContext() },
    {
      jobId: data.runId, // Use runId as jobId for idempotency
    },
  );

  return job.id || null;
};

/**
 * Gracefully close all queues
 */
export const closeQueues = async (): Promise<void> => {
  if (runExecutionQueue) {
    await runExecutionQueue.close();
  }
  if (runExecutionQueueEvents) {
    await runExecutionQueueEvents.close();
  }
};
