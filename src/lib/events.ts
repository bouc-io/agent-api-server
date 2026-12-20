import { redis } from "./redis";
import { createComponentLogger } from "./logger";

const log = createComponentLogger("events");

/**
 * Event types for run lifecycle
 */
export type RunEventType =
  | "run.status"
  | "run.snapshot"
  | "plan.created"
  | "plan.updated"
  | "step.reasoning"
  | "tool.call"
  | "tool.result"
  | "tool.client_call"
  | "tool.approval_required"
  | "tool.approval_resolved"
  | "message.created"
  | "run.completed"
  | "run.failed"
  | "run.cancelled"
  | "run.usage"
  | "distill.triggered";

/**
 * Run event structure
 */
export interface RunEvent {
  type: RunEventType;
  data: Record<string, unknown>;
  timestamp: string;
  /** Per-run sequence number, 1-based. Sent as the SSE `id:` so a reconnecting
   *  client can say what it last saw (Last-Event-ID). Absent if Redis INCR failed. */
  seq?: number;
}

/**
 * Get Redis PubSub channel name for a run
 */
export const getChannelName = (runId: string): string => {
  return `run:${runId}:events`;
};

/** Counter behind RunEvent.seq. Kept a day, far past any run, then dropped. */
export const getSequenceKey = (runId: string): string => `run:${runId}:seq`;
const SEQUENCE_TTL_S = 24 * 3600;

/**
 * Publish an event to a run's channel via Redis PubSub
 */
export const publishRunEvent = async (
  runId: string,
  event: { type: RunEventType; data: Record<string, unknown> },
): Promise<void> => {
  if (!redis) {
    log.warn("Redis not available, skipping event publish");
    return;
  }

  const channel = getChannelName(runId);
  const fullEvent: RunEvent = {
    type: event.type,
    data: event.data,
    timestamp: new Date().toISOString(),
  };

  try {
    try {
      const seqKey = getSequenceKey(runId);
      fullEvent.seq = await redis.incr(seqKey);
      if (fullEvent.seq === 1) await redis.expire(seqKey, SEQUENCE_TTL_S);
    } catch (err) {
      log.warn(
        { err, runId },
        "Event sequence unavailable, publishing without",
      );
    }
    await redis.publish(channel, JSON.stringify(fullEvent));
  } catch (error) {
    log.error({ err: error, channel }, "Failed to publish event");
  }
};
