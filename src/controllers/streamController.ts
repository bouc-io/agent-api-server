import { Request, Response } from "express";
import Redis from "ioredis";
import { prisma } from "../lib/prisma";
import { getUserIdFromRequest } from "../lib/auth";
import { getChannelName, type RunEvent } from "../lib/events";
import { trackStream } from "../lib/sseRegistry";
import { createComponentLogger } from "../lib/logger";

const log = createComponentLogger("stream-controller");

/** SSE keep-alive interval (ms). Comment pings keep proxies from closing idle streams. */
const SSE_HEARTBEAT_MS = parseInt(process.env.SSE_HEARTBEAT_MS || "15000", 10);

const TERMINAL_STATUSES = ["completed", "failed", "cancelled"];
const TERMINAL_EVENTS = ["run.completed", "run.failed", "run.cancelled"];

/**
 * Send an SSE event to the response. `id` is the run event's sequence number; the
 * browser echoes the last one it saw as Last-Event-ID when it reconnects.
 */
const sendSSE = (
  res: Response,
  event: string,
  data: unknown,
  id?: number,
): void => {
  // Guard: don't write to a closed or ended response
  if (res.writableEnded || res.writableFinished) return;

  // Embed type in data payload as fallback for client-side SSE parser recovery
  const payload =
    typeof data === "object" && data !== null
      ? { ...(data as Record<string, unknown>), type: event }
      : { value: data, type: event };
  if (id !== undefined) res.write(`id: ${id}\n`);
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
};

/** The terminal event for a run that has already ended, from its database row. */
const sendTerminalFromRow = (
  res: Response,
  runId: string,
  run: { status: string; error?: string | null },
): void => {
  if (run.status === "failed" && run.error) {
    sendSSE(res, "run.failed", { run_id: runId, error: run.error });
  } else if (run.status === "completed") {
    sendSSE(res, "run.completed", { run_id: runId });
  } else if (run.status === "cancelled") {
    sendSSE(res, "run.cancelled", { run_id: runId });
  }
};

/** Last-Event-ID as a sequence number, or null when absent or not a number. */
const lastEventIdOf = (req: Request): number | null => {
  const raw = req.headers?.["last-event-id"];
  const n = Number(Array.isArray(raw) ? raw[0] : raw);
  return raw !== undefined && Number.isInteger(n) && n >= 0 ? n : null;
};

/**
 * Stream run events via Server-Sent Events (SSE)
 * GET /v1/assignments/:assignmentId/runs/:runId/stream
 *
 * Ordering matters. The stream subscribes to the run's channel FIRST, buffering
 * what arrives, and only then reads the run's status again. Reading first (as this
 * did before) left a gap: a run that ended between the read and the subscribe
 * published its terminal event to nobody, and the UI waited forever. Now either
 * the second read sees the terminal status, or the buffer holds the event.
 *
 * Every relayed event carries its per-run sequence number as the SSE id. A client
 * that reconnects with Last-Event-ID gets a run.snapshot of the run as it stands
 * (status, plan, memory count) and then only events newer than that id.
 */
export const streamRun = async (req: Request, res: Response) => {
  const userId = getUserIdFromRequest(req);
  if (!userId) {
    return res.status(401).json({
      error: { code: "UNAUTHORIZED", message: "Missing or invalid token" },
    });
  }

  const assignmentId = String(req.params.assignmentId);
  const runId = String(req.params.runId);
  const where = {
    id: runId,
    assignment_id: assignmentId,
    assignment: { user_id: userId },
  };

  try {
    // Verify run exists and belongs to user
    const run = await prisma.run.findFirst({ where });

    if (!run) {
      return res.status(404).json({
        error: { code: "NOT_FOUND", message: "Run not found" },
      });
    }

    // Set SSE headers
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no"); // Disable nginx buffering

    const lastEventId = lastEventIdOf(req);
    if (lastEventId !== null) {
      // A reconnect: resynchronise the client with the run as it stands now.
      const snapshot = (run.snapshot ?? {}) as Record<string, unknown>;
      sendSSE(res, "run.snapshot", {
        run_id: runId,
        resumed: true,
        status: run.status,
        plan: run.plan ?? null,
        memories_count: snapshot.memories_count,
      });
    }

    // Send initial status
    sendSSE(res, "run.status", { status: run.status });

    // Already terminal: replay the ending and close, no subscription needed.
    if (TERMINAL_STATUSES.includes(run.status)) {
      sendTerminalFromRow(res, runId, run);
      res.end();
      return;
    }

    // Create dedicated subscriber for this stream
    const redisUrl = process.env.REDIS_URL;
    if (!redisUrl) {
      sendSSE(res, "error", { message: "Streaming not available" });
      res.end();
      return;
    }

    const subscriber = new Redis(redisUrl, {
      maxRetriesPerRequest: null,
    });
    const channel = getChannelName(runId);
    let isCleanedUp = false;
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    let untrack = () => {};

    // Cleanup helper to prevent multiple disconnects
    const cleanup = () => {
      if (isCleanedUp) return;
      isCleanedUp = true;

      untrack();
      if (heartbeat) clearInterval(heartbeat);
      try {
        subscriber.unsubscribe();
        subscriber.disconnect();
      } catch {
        // Ignore errors during cleanup
      }
    };
    untrack = trackStream(res, cleanup);

    const finish = () => {
      cleanup();
      if (!res.writableEnded) res.end();
    };

    /** Relay one event; true when it ended the stream. */
    const relay = (event: RunEvent): boolean => {
      if (
        lastEventId !== null &&
        event.seq !== undefined &&
        event.seq <= lastEventId
      ) {
        return false; // the client already has it
      }
      sendSSE(res, event.type, event.data, event.seq);
      if (TERMINAL_EVENTS.includes(event.type)) {
        finish();
        return true;
      }
      return false;
    };

    // Until the status re-check below, events are held here instead of written.
    let buffer: RunEvent[] | null = [];

    // Periodic keep-alive comment so idle streams aren't closed by proxies.
    heartbeat = setInterval(() => {
      if (res.writableEnded || res.writableFinished) {
        cleanup();
        return;
      }
      res.write(": keepalive\n\n");
    }, SSE_HEARTBEAT_MS);

    subscriber.on("message", (_ch: string, message: string) => {
      try {
        const event = JSON.parse(message) as RunEvent;
        if (buffer) buffer.push(event);
        else relay(event);
      } catch (e) {
        log.error({ err: e }, "Parse error");
      }
    });

    subscriber.on("error", (err) => {
      log.error({ err }, "Redis subscriber error");
      sendSSE(res, "error", { message: "Connection error" });
      finish();
    });

    // Cleanup on client disconnect
    req.on("close", () => {
      cleanup();
    });

    try {
      await new Promise<void>((resolve, reject) => {
        subscriber.subscribe(channel, (err) => (err ? reject(err) : resolve()));
      });
    } catch (err) {
      log.error({ err }, "Subscribe error");
      sendSSE(res, "error", { message: "Failed to subscribe to events" });
      finish();
      return;
    }

    // Subscribed: anything published from now on is in the buffer. Re-read the
    // status to catch a run that ended before the subscription took effect.
    const current = await prisma.run.findFirst({ where });
    const pending = buffer;
    buffer = null;
    for (const event of pending) {
      if (relay(event)) return;
    }
    if (current && TERMINAL_STATUSES.includes(current.status)) {
      sendTerminalFromRow(res, runId, current);
      finish();
    }
  } catch (error) {
    log.error({ err: error }, "Error streaming run");
    if (!res.headersSent) {
      res.status(500).json({
        error: { code: "INTERNAL_ERROR", message: "Failed to stream run" },
      });
    } else if (!res.writableEnded) {
      res.end();
    }
  }
};
