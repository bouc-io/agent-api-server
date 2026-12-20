import express from "express";
import helmet from "helmet";
import swaggerUi from "swagger-ui-express";
import { openApiSpec } from "./lib/swagger";
import { register as metricsRegister } from "./lib/promMetrics";
import assignmentRoutes from "./routes/assignmentRoutes";
import messageRoutes from "./routes/messageRoutes";
import toolRoutes from "./routes/toolRoutes";
import runRoutes from "./routes/runRoutes";
import healthRoutes from "./routes/healthRoutes";
import usageRoutes from "./routes/usageRoutes";
import chatRoutes from "./routes/chatRoutes";
import chatMessageRoutes from "./routes/chatMessageRoutes";
import chatStreamRoutes from "./routes/chatStreamRoutes";
import { getChatUsage } from "./controllers/usageController";
import { authenticate, requireRoles } from "./lib/auth";
import { AI_APP_ROLES } from "./lib/roles";
import promptRoutes from "./routes/promptRoutes";
import { errorHandler, notFoundHandler } from "./middleware/errorHandler";

const app = express();

app.use(helmet());
// No cors(): browsers reach this API only through api.<domain>, where the Istio
// VirtualService's corsPolicy answers CORS with an exact-origin allowlist. The
// package's default here was `Access-Control-Allow-Origin: *`.
app.use(express.json());

// Swagger UI needs inline script and styles that the default helmet CSP blocks, which
// renders a blank page (measured on apidocs-api-server). Relax the policy on the docs
// path only; every other response keeps the default set above.
const docsCsp = helmet.contentSecurityPolicy({
  directives: {
    ...helmet.contentSecurityPolicy.getDefaultDirectives(),
    "script-src": ["'self'", "'unsafe-inline'"],
    "style-src": ["'self'", "'unsafe-inline'", "https:"],
    "img-src": ["'self'", "data:", "https:"],
  },
});

// Interactive API docs. Served in every environment: exposure is gated at the edge
// (Istio + oauth2-proxy), not by NODE_ENV, and neither path is routed externally.
// /openapi.json is read in-mesh by apidocs-api-server, which aggregates every
// service's spec at api.<domain>/v1/api-docs.
app.use("/api-docs", docsCsp, swaggerUi.serve, swaggerUi.setup(openApiSpec));
app.get("/openapi.json", (_req, res) => res.json(openApiSpec));

// Prometheus metrics (scraped via the chart's prometheus.io/scrape annotation)
app.get("/metrics", async (_req, res) => {
  res.set("Content-Type", metricsRegister.contentType);
  res.end(await metricsRegister.metrics());
});

// Health routes (before other routes for k8s probes)
app.use("/health", healthRoutes);

// Verify the bearer token once, here, and attach the verified context to the
// request. Mounted after /health, /metrics, /openapi.json and /api-docs so those
// stay reachable without a token, and before every /v1 route so no route can
// read identity that was not verified. A request with no token still passes
// through: the route's own guard answers 401. A request with a token that does
// not verify is rejected here with 401.
app.use(authenticate);

// API Routes
// Prompt registry (read-only, bouc.io staff roles only). Must be mounted BEFORE assignmentRoutes:
// its routes are literal ("/prompts", "/promptset") and would otherwise be swallowed by
// assignmentRoutes' "/:id". Unmatched paths fall through to assignmentRoutes.
app.use("/v1/assignments", promptRoutes);
app.use("/v1/assignments", assignmentRoutes);
app.use("/v1/assignments/:assignmentId/runs", runRoutes);
// Chat surface (formerly chatbot-api-server). Mounted before the broad "/v1" mount for
// the same reason promptRoutes precedes assignmentRoutes: literal prefixes first. This is
// the order chatbot-api-server used in production, and it is safe because chatRoutes only
// declares single-segment "/:id" verbs, so ".../messages" and ".../stream" fall through.
app.use("/v1/chats", chatRoutes);
app.use("/v1/chats/:id/messages", chatMessageRoutes);
app.use("/v1/chats/:chatId/stream", chatStreamRoutes);
app.get("/v1/chats/:chatId/usage", requireRoles(...AI_APP_ROLES), getChatUsage);

app.use("/v1", messageRoutes); // Handles /messages and /assignments/:id/messages
app.use("/v1/tools", toolRoutes);
app.use("/v1/usage", usageRoutes);

// 404 + global error handler (must be last)
app.use(notFoundHandler);
app.use(errorHandler);

export default app;
