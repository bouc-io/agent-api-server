import type { Response } from "express";

/**
 * Open run streams (GET .../runs/:runId/stream). An SSE response never ends on its
 * own while its run is alive, so server.close() would wait on it forever; shutdown
 * ends them through endAllStreams() before closing the server. Clients reconnect to
 * another pod with Last-Event-ID and get a fresh snapshot.
 */
const open = new Map<Response, () => void>();

/** Track a stream. `cleanup` runs when it is ended here; untrack on normal close. */
export function trackStream(res: Response, cleanup: () => void): () => void {
  open.set(res, cleanup);
  return () => {
    open.delete(res);
  };
}

export function openStreamCount(): number {
  return open.size;
}

/** End every tracked stream (shutdown). Returns how many were ended. */
export function endAllStreams(): number {
  const count = open.size;
  for (const [res, cleanup] of open) {
    try {
      cleanup();
    } finally {
      if (!res.writableEnded) res.end();
    }
  }
  open.clear();
  return count;
}
