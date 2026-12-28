import axios, { AxiosInstance } from "axios";
import https from "https";
import { tokenManager } from "../../lib/tokenManager";
import { createComponentLogger } from "../../lib/logger";
import { enqueueDistillation } from "../../lib/distillQueue";

const log = createComponentLogger("distillation-client");

/**
 * Distillation source (matches memory-distiller API)
 */
export interface DistillSource {
  type: "chat" | "agent";
  id: string;
}

/**
 * Distillation context (matches memory-distiller API)
 */
export interface DistillContext {
  text?: string;
  messages?: Array<{
    role: string;
    content: string;
  }>;
  tool_calls?: unknown[];
}

/**
 * Distillation request payload (matches memory-distiller API)
 */
export interface DistillRequest {
  source: DistillSource;
  context?: DistillContext;
  metadata?: {
    run_id?: string;
    user_id?: string;
    [key: string]: unknown;
  };
  options?: {
    max_memories?: number;
  };
}

/** What POST /v1/distill/sync answers on success. */
export interface DistillSyncResult {
  source_id: string;
  status: "completed" | "skipped";
  memories_stored?: number;
  segments_stored?: number;
  reason?: string;
}

/**
 * Distillation Service Client.
 *
 * triggerDistillation queues a durable job (lib/distillQueue.ts); the distill
 * worker (workers/distillWorker.ts) then calls distillSync, retrying with backoff
 * until the distiller reports the memories stored. Before this, the trigger was a
 * fire-and-forget POST answered 202, and a distiller restart lost the run's
 * memories without anyone knowing.
 */
export class DistillationClient {
  private baseUrl: string;
  private enabled: boolean;
  private axiosInstance: AxiosInstance;

  constructor() {
    this.baseUrl = process.env.DISTILLATION_SERVICE_URL || "";
    this.enabled = process.env.DISTILLATION_ENABLED === "true";

    const allowSelfSigned = process.env.ALLOW_SELF_SIGNED_CERTS === "true";
    this.axiosInstance = axios.create({
      httpsAgent: new https.Agent({
        rejectUnauthorized: !allowSelfSigned,
      }),
      // A sync distillation holds the request for the whole pipeline (several LLM
      // calls), so this is the per-attempt ceiling, not a connect timeout.
      timeout: parseInt(process.env.DISTILLATION_TIMEOUT_MS || "600000", 10),
    });
  }

  /**
   * Check if distillation service is enabled
   */
  isEnabled(): boolean {
    return this.enabled && !!this.baseUrl;
  }

  /**
   * Queue memory distillation for a completed run or chat. Never throws:
   * distillation must not fail or delay the run that triggered it.
   *
   * @param request - The distillation request with run data
   * @param requestToken - The user's token (falls back to the service token)
   */
  async triggerDistillation(
    request: DistillRequest,
    requestToken?: string,
  ): Promise<void> {
    if (!this.isEnabled()) {
      log.debug("Distillation service disabled, skipping");
      return;
    }

    try {
      const accessToken = requestToken || (await tokenManager.getAccessToken());
      if (!accessToken) {
        log.warn(
          { source_id: request.source.id },
          "Distillation not queued: no token",
        );
        return;
      }
      const jobId = await enqueueDistillation(request, accessToken);
      if (jobId) {
        log.info(
          { source_id: request.source.id, job_id: jobId },
          "Distillation queued",
        );
      }
    } catch (error) {
      log.error({ err: error }, "Distillation could not be queued");
    }
  }

  /**
   * Run one distillation and wait for its outcome. Throws on any non-2xx answer
   * or transport error; the distill worker decides whether to retry.
   */
  async distillSync(
    request: DistillRequest,
    accessToken: string,
  ): Promise<DistillSyncResult> {
    const response = await this.axiosInstance.post<DistillSyncResult>(
      `${this.baseUrl}/v1/distill/sync`,
      request,
      {
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
      },
    );
    return response.data;
  }
}

// Export singleton instance
export const distillationClient = new DistillationClient();
