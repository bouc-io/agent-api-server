# Agent API Server

A Node.js RESTful API server for building AI Agent applications with PostgreSQL database integration (including `pgvector` for semantic memory), Prisma ORM, BullMQ job queues, and real-time SSE streaming.

## Features

- **Two-Phase LLM Loop**: Planner analyzes context, Executor iteratively calls tools
- **Async Run Execution**: BullMQ job queues with Redis for reliable processing
- **Real-Time Streaming**: Server-Sent Events (SSE) for run progress updates
- **Tool Execution Framework**: Extensible tool registry with timeout handling
- **Memory Integration**: Context retrieval from external Memory Service
- **Distillation Support**: Post-run memory extraction via Distillation Service
- **Robust Error Handling**: Structured errors with automatic retry logic
- **Observability**: Structured logging (Pino) and metrics collection
- **Health Checks**: Kubernetes-ready liveness and readiness probes
- **PostgreSQL database** with Prisma ORM and `pgvector` support
- **Docker containerization** for easy deployment

## Architecture

```mermaid
graph TD
    subgraph "Client Application"
        A[Agent UI]
    end

    subgraph "Agent API Server (Node.js)"
        B[Routes/Controllers]
        C[Run Orchestrator Worker]
        D[Prisma ORM]
        E[Tool Registry]
        F[SSE Streaming]
    end

    subgraph "Infrastructure"
        G[Redis + BullMQ]
        H[PostgreSQL + pgvector]
    end

    subgraph "External Services"
        I[Ollama LLM]
        J[Memory Service]
        K[Distillation Service]
    end

    A -- API Requests --> B
    A -- SSE Subscribe --> F
    B -- Enqueue Job --> G
    G -- Dequeue --> C
    C -- Query/Persist --> D
    C -- Execute Tools --> E
    C -- LLM Calls --> I
    C -- Context Retrieval --> J
    C -- Post-Run --> K
    D -- Database --> H
    C -- Publish Events --> G
    G -- Subscribe --> F
```

## Project Structure

```
agent-api-server/
├── src/
│   ├── controllers/              # Request handlers
│   │   ├── assignmentController.ts
│   │   ├── messageController.ts
│   │   ├── runController.ts      # Run management
│   │   ├── streamController.ts   # SSE streaming
│   │   └── toolController.ts
│   ├── routes/                   # API routes
│   │   ├── assignmentRoutes.ts
│   │   ├── messageRoutes.ts
│   │   ├── runRoutes.ts          # Run & stream routes
│   │   ├── healthRoutes.ts       # Health check endpoints
│   │   └── toolRoutes.ts
│   ├── workers/                  # Background workers
│   │   └── runOrchestrator.ts    # BullMQ job processor
│   ├── services/                 # Business logic
│   │   ├── planner.ts            # LLM Phase 1 - Planning
│   │   ├── executor.ts           # LLM Phase 2 - Execution
│   │   ├── llm/
│   │   │   └── ollamaClient.ts   # Ollama LLM client
│   │   ├── tools/
│   │   │   ├── registry.ts       # Tool registry
│   │   │   └── handlers/         # Built-in tool handlers
│   │   └── memory/
│   │       ├── memoryClient.ts   # Memory search client
│   │       └── distillationClient.ts
│   ├── types/                    # TypeScript definitions
│   │   ├── run.ts
│   │   ├── llm.ts
│   │   ├── tool.ts
│   │   └── errors.ts
│   ├── lib/                      # Shared utilities
│   │   ├── prisma.ts
│   │   ├── redis.ts
│   │   ├── queue.ts
│   │   ├── events.ts
│   │   ├── logger.ts
│   │   ├── metrics.ts
│   │   └── tokenManager.ts
│   ├── app.ts                    # Express app setup
│   └── index.ts                  # Main server entry
├── prisma/
│   └── schema.prisma             # Database schema
├── Dockerfile                    # Container configuration
└── package.json                  # Dependencies and scripts
```

## Quick Start

### Prerequisites

- Node.js 22.12+
- PostgreSQL 14+ with `pgvector` extension
- Redis 7+
- Ollama (or compatible LLM API)

### Using Docker (Recommended)

1. Clone the repository and navigate to the project directory.
2. Build the Docker image:
   ```bash
   docker build -t agent-api .
   ```
3. Run with required services:
   ```bash
   docker run -p 3000:3000 \
     -e DATABASE_URL="postgresql://user:password@host.docker.internal:5432/agentdb" \
     -e REDIS_URL="redis://host.docker.internal:6379" \
     -e OLLAMA_URL="http://host.docker.internal:11434" \
     agent-api
   ```

The API will be available at `http://localhost:3000`.

### Manual Setup

1. Install dependencies:
   ```bash
   npm install
   ```

2. Set up environment variables in `.env`:
   ```bash
   # Database
   DATABASE_URL="postgresql://user:password@localhost:5432/agentdb"

   # Redis
   REDIS_URL="redis://localhost:6379"

   # LLM
   OLLAMA_URL="http://localhost:11434"
   OLLAMA_MODEL="llama3.2"

   # Optional: Memory/Distillation services
   MEMORY_SERVICE_URL="https://memory.example.com"
   MEMORY_SERVICE_ENABLED="true"
   DISTILLATION_SERVICE_URL="https://memory.example.com"
   DISTILLATION_ENABLED="true"
   ```

3. Set up the database. `migrate dev` no longer generates the client or seeds, so both are
   explicit steps:
   ```bash
   npm run db:migrate
   npm run build    # prisma generate (→ src/generated/prisma, gitignored) + tsc
   npm run db:seed  # Seed tools into database (runs the compiled dist/scripts/seed.js)
   ```

4. Start the development server:
   ```bash
   npm run dev
   ```

### Prisma

Prisma ORM 7, with the `prisma-client` generator and CommonJS output. A few rules to keep in mind:

- **Connection settings live in `prisma.config.ts`, not in the schema.** It loads `.env` itself
  and reads `DATABASE_URL`. The seed command (`npx prisma db seed`) is configured there too.
- **The app connects through the `pg` driver adapter (`@prisma/adapter-pg`)**, created in
  `src/lib/prisma.ts`. Import `PrismaClient`, `Prisma` and model types from
  `src/generated/prisma/client`, never from `@prisma/client`.
- **Upgrade `prisma`, `@prisma/client` and `@prisma/adapter-pg` together.** They are pinned to the
  same exact version because they are released in lockstep. Check the result with
  `npm ls prisma @prisma/client @prisma/adapter-pg pg`.

## Quality Gates

```bash
npm run lint          # ESLint (flat config, eslint.config.mjs)
npm run lint:fix      # auto-fix what is mechanically fixable
npm run format:check  # prettier, check only
npm run format        # prettier, write
npm run build         # prisma generate + tsc
npm test              # vitest, unit tests only
npm run test:ci       # vitest + coverage, writes junit.xml and coverage/
```

The generated Prisma client (`src/generated/`) is excluded from ESLint, prettier
(`.prettierignore`) and coverage.

CI runs `lint` and `unit-test` from the shared `bouc-io/ci-templates` project. Two
things about that pipeline are worth knowing before you change code here:

- **Lint uses a warning ratchet.** ESLint *errors* always fail the build. Warnings are
  capped by `max_warnings` in `.gitlab-ci.yml`, currently **13** (7
  `no-unused-vars`, 6 `no-explicit-any`). When you clean some up, lower the number.
  Never raise it, and never silence a rule repo-wide to get green.
- **Formatting is enforced.** `format:check` gates, using prettier defaults with no
  config file. Two things to know if you ever reformat: prettier needs *two* passes to
  converge here (it breaks `res.status(x).json({...})` chains on the first pass and
  collapses them on the second), and it can wrap a statement out from under an
  `eslint-disable-next-line`. That is why the `no-require-imports` suppressions in
  `src/lib/tracing.ts`, `src/lib/swagger.ts`, and `src/routes/assignmentRoutes.ts` use
  block `/* eslint-disable */ ... /* eslint-enable */` pairs, which survive re-wrapping.
  Keep them that way.

Integration tests are deliberately not in CI: they need live Postgres, Redis, and
Ollama. Unit tests must stay free of those dependencies.

## API Endpoints

### Assignments
| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/v1/assignments` | Create new assignment |
| `GET` | `/v1/assignments` | List all assignments |
| `GET` | `/v1/assignments/:id` | Get assignment by ID |
| `PATCH` | `/v1/assignments/:id` | Update assignment |
| `DELETE` | `/v1/assignments/:id` | Delete assignment |
| `POST` | `/v1/assignments/:id/archive` | Archive assignment |
| `POST` | `/v1/assignments/:id/unarchive` | Unarchive assignment |

### Messages
| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/v1/assignments/:id/messages` | List messages |
| `POST` | `/v1/assignments/:id/messages` | Create message & trigger run |
| `GET` | `/v1/assignments/:id/messages/:msgId` | Get specific message |
| `DELETE` | `/v1/assignments/:id/messages/:msgId` | Delete message |
| `GET` | `/v1/assignments/:id/summary` | Get conversation summary |

### Runs
| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/v1/assignments/:id/runs` | Create new run |
| `GET` | `/v1/assignments/:id/runs` | List runs |
| `GET` | `/v1/assignments/:id/runs/:runId` | Get run details |
| `POST` | `/v1/assignments/:id/runs/:runId/cancel` | Cancel run |
| `GET` | `/v1/assignments/:id/runs/:runId/stream` | SSE stream |

### Tools
| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/v1/tools` | List available tools |

### Health
| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/health` | Basic health check |
| `GET` | `/health/detailed` | Detailed health with metrics |
| `GET` | `/health/ready` | Kubernetes readiness probe |
| `GET` | `/health/live` | Kubernetes liveness probe |

## SSE Event Types

When streaming run progress via `/v1/assignments/:id/runs/:runId/stream`:

| Event | Data | Description |
|-------|------|-------------|
| `run.status` | `{ status }` | Run status changed |
| `run.snapshot` | `{ memories_count }` | Context loaded |
| `plan.created` | `{ goal, steps_count }` | Planning complete |
| `tool.call` | `{ tool_name, args }` | Tool being called |
| `tool.result` | `{ tool_name, success }` | Tool execution done |
| `message.created` | `{ message_id, role }` | Message created |
| `run.completed` | `{ run_id }` | Run finished |
| `run.failed` | `{ error }` | Run failed |
| `run.cancelled` | `{ run_id }` | Run cancelled |
| `distill.triggered` | `{ run_id }` | Distillation queued |

## API Examples

### Create an Assignment and Send a Message
```bash
# Create assignment
ASSIGNMENT_ID=$(curl -s -X POST http://localhost:3000/v1/assignments \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <token>" \
  -d '{"title": "Research Task"}' | jq -r '.id')

# Send message (automatically triggers a run)
curl -X POST "http://localhost:3000/v1/assignments/${ASSIGNMENT_ID}/messages" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <token>" \
  -d '{"role": "user", "content": "What is the capital of France?"}'
```

### Stream Run Progress
```bash
# Get run ID from message creation response, then stream
curl -N "http://localhost:3000/v1/assignments/${ASSIGNMENT_ID}/runs/${RUN_ID}/stream" \
  -H "Authorization: Bearer <token>"
```

### Cancel a Running Run
```bash
curl -X POST "http://localhost:3000/v1/assignments/${ASSIGNMENT_ID}/runs/${RUN_ID}/cancel" \
  -H "Authorization: Bearer <token>"
```

## Environment Variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `DATABASE_URL` | ✅ | - | PostgreSQL connection string |
| `PORT` | ❌ | `3000` | Server port |
| `REDIS_URL` | ✅ | - | Redis connection string |
| `OLLAMA_URL` | ✅ | `http://localhost:11434` | Ollama API URL |
| `OLLAMA_MODEL` | ❌ | `llama3.2` | LLM model name |
| `OLLAMA_API_TOKEN` | ❌ | - | JWT token for Ollama |
| `OLLAMA_REFRESH_TOKEN` | ❌ | - | Refresh token |
| `OAUTH_TOKEN_ENDPOINT` | ❌ | - | OAuth token endpoint |
| `OAUTH_CLIENT_ID` | ❌ | - | OAuth client ID |
| `ALLOW_SELF_SIGNED_CERTS` | ❌ | `false` | Allow self-signed SSL |
| `TOOL_DEFAULT_TIMEOUT_MS` | ❌ | `30000` | Tool execution timeout |
| `MEMORY_SERVICE_URL` | ❌ | - | Memory service URL |
| `MEMORY_SERVICE_ENABLED` | ❌ | `false` | Enable memory integration |
| `DISTILLATION_SERVICE_URL` | ❌ | - | Distillation service URL |
| `DISTILLATION_ENABLED` | ❌ | `false` | Enable distillation |
| `RUN_TOKEN_VAULT_KEY` | ✅ | - | Key for the run token vault (at least 32 characters, e.g. `openssl rand -hex 32`). The server refuses to start without it. See "Run token vault" below. |
| `RUN_TOKEN_MIN_VALIDITY_S` | ❌ | `300` | A token with less time left is refused when starting a run (`401 token_near_expiry`). Keep it well below the access token lifespan minus oauth2-proxy's `cookie_refresh`. |
| `EVAL_AUTO_APPROVE` | ❌ | `false` | Master switch for HITL auto-approval. When `true`, runs that opt in via `options.eval_mode=true` auto-approve tools behind the approval gate instead of parking for a human (for headless eval harnesses). Keep `false` in production. |
| `LOG_LEVEL` | ❌ | `info` | Logging level |
| `NODE_ENV` | ❌ | `development` | Environment mode |

## Database Schema

- **Assignment**: Represents a task or conversation context
- **Message**: Individual interactions within an assignment
- **Run**: Execution instance tracking status, plan, and timestamps
- **RunStep**: Audit log for each step in a run
- **ToolCall**: Individual tool invocation records
- **Tool**: Registry of available tools with schemas and policies

## Tool Execution Setup

The tool execution system uses a **dual-registry architecture** that requires both in-memory handlers and database records to function properly.

### Architecture Overview

1. **In-Memory Handler Registry**
   - Tool handlers (`echoTool`, `webSearchTool`) are registered on server startup
   - Location: `src/services/tools/handlers/`
   - Registered in: `src/index.ts:10` via `registerBuiltinTools()`

2. **Database Tool Registry**
   - Tool metadata stored in PostgreSQL `Tool` table
   - Required for LLM to know what tools are available
   - Queried via `getToolDefinitionsFromDB()` during run execution

**Important:** Both registries must be synchronized. If the database `Tool` table is empty, the LLM will have no tools available even though handlers are registered in memory!

### Initial Setup: Seeding Tools

After running database migrations, you must seed the Tool table. Migrations never seed on their
own.

**Local Development:**
```bash
npm run build && npm run db:seed   # db:seed runs the compiled dist/scripts/seed.js
# or, without a build:
npm run db:seed:dev                # ts-node src/scripts/seed.ts
```

**Kubernetes:** migrations run at container start, so seed once the pod is up.
```bash
kubectl exec -n default deploy/agent-api-chart -c agent-api-chart -- npm run db:seed
```
`-c agent-api-chart` selects the app container; the pod also runs the Istio sidecar. On a fresh
cluster, seed admin-api-server and then portal-api-server first (organizations, LLM assignment
use cases, subscriptions), then this service.

**Using Prisma directly:**
```bash
npx prisma db seed   # runs `npm run db:seed` (configured in prisma.config.ts), so build first
```

**Re-seeding resets the Tool table.** `src/scripts/seed.ts` starts with `tool.deleteMany`, then
upserts every tool. Each re-run discards runtime edits to tool rows (for example a toggled
`enabled` flag or a changed `policy`), and every tool gets a new ID. Nothing references tool IDs
(`Tool` has no relations and tools are looked up by `name`), so this is safe, but re-apply any
runtime tool changes afterwards.

### Verify Tools Are Loaded

**Via API:**
```bash
curl http://localhost:3000/v1/tools \
  -H "Authorization: Bearer <token>"
```

Expected response:
```json
{
  "tools": [
    {
      "name": "echo",
      "description": "A simple echo tool that returns the input message...",
      "enabled": true,
      "parameters": { ... }
    },
    {
      "name": "web_search",
      "description": "Search the web for information...",
      "enabled": true,
      "parameters": { ... }
    }
  ]
}
```

**Via Database:**
```bash
psql $DATABASE_URL -c "SELECT name, enabled, description FROM \"Tool\";"
```

**Via Prisma Studio (local only):**
```bash
npm run db:studio
```

### Built-in Tools

The following tools are included and seeded by default:

| Tool | Description | Parameters |
|------|-------------|------------|
| `echo` | Simple echo tool for testing | `message` (string, required) |
| `web_search` | Web search placeholder | `query` (string, required), `max_results` (number, optional, default: 5) |

### Tool Execution Flow

```
User sends message
  ↓
createMessage → creates Run → vaults the token → enqueues to BullMQ (run id only)
  ↓
Worker processes run:
  1. Planner analyzes context and creates execution plan
  2. Executor calls getToolDefinitions()
     ↓
     Queries database for enabled tools (Tool table)
     ↓
     Filters to tools with registered in-memory handlers
     ↓
     Returns tool definitions to LLM in JSON schema format
  3. LLM decides which tools to call based on available tools
  4. Executor executes tools via in-memory registry
  5. Tool results are added to context
  6. Loop continues until task complete
  7. Final response returned to user
```

### Adding New Tools

To add a custom tool:

1. **Create handler** in `src/services/tools/handlers/yourTool.ts`:
   ```typescript
   import { ToolHandler, ToolContext, ToolResult } from '../../../types/tool';

   export const yourTool: ToolHandler = {
       name: 'your_tool',
       async execute(args, context): Promise<ToolResult> {
           const param = args.param as string;

           // Your implementation here

           return {
               success: true,
               output: { result: 'Success' }
           };
       }
   };
   ```

2. **Register handler** in `src/services/tools/handlers/index.ts`:
   ```typescript
   import { yourTool } from './yourTool';

   export const builtinHandlers = [
       echoTool,
       webSearchTool,
       yourTool  // Add here
   ];
   ```

3. **Add to seed script** in `src/scripts/seed.ts`:
   ```typescript
   const yourTool = await prisma.tool.upsert({
       where: { name: 'your_tool' },
       update: {},
       create: {
           name: 'your_tool',
           description: 'Description that LLM will see',
           enabled: true,
           schema: {
               type: 'object',
               properties: {
                   param: {
                       type: 'string',
                       description: 'Parameter description for LLM'
                   }
               },
               required: ['param']
           },
           policy: {
               max_calls_per_run: 10,
               requires_approval: false
           }
       }
   });
   ```

4. **Re-run seed** to update database (rebuild first, since `db:seed` runs the compiled script):
   ```bash
   npm run build && npm run db:seed
   ```

### Troubleshooting Tools

**"No tools available" / LLM doesn't use tools:**
- Verify tools are in database: `npm run db:studio` or query `/v1/tools` endpoint
- Run seed script if Tool table is empty: `npm run db:seed`
- Check server logs for tool registration messages on startup

**"Tool X not found in registry":**
- Tool exists in database but handler not registered in memory
- Check `src/services/tools/handlers/index.ts`
- Ensure handler is imported and added to `builtinHandlers` array
- Restart server after adding handler

**"Can't reach database server" during seed:**
- Verify `DATABASE_URL` environment variable is correct
- Ensure PostgreSQL is running and accessible
- For Kubernetes, check service/pod networking and secrets

## Error Handling

The server uses structured error types with automatic retry logic:

| Error | Retryable | Description |
|-------|-----------|-------------|
| `LLMError` | ✅ | LLM request failures |
| `ToolError` | ❌ | Tool execution failures |
| `TimeoutError` | ✅ | Operation timeouts |
| `MemoryServiceError` | ✅ | Memory service failures |
| `CancellationError` | ❌ | User-initiated cancellation |

BullMQ jobs retry up to 3 times with exponential backoff (5s, 10s, 20s). A run whose
token is gone or refused fails at once as `session_expired`, without retry.

## Run token vault

A queued run executes after the request that started it has ended, sometimes much
later: a retry, a stalled job re-run after a restart, a 30-minute approval wait, a
sub-agent. It still acts for the user, so it needs the user's access token. The token
is NOT in the BullMQ job (job records outlive their runs); it lives in Redis:

- key `run:token:<runId>`, AES-256-GCM with `RUN_TOKEN_VAULT_KEY`;
- TTL equal to the token's own remaining lifetime (from `exp`), so the lifetimes are
  set where they belong, Keycloak's Access Token Lifespan and oauth2-proxy's
  `cookie_refresh`, and changing them needs nothing here;
- deleted when the run completes, is cancelled, or fails for good;
- refreshed with the owner's newer token on `POST .../approve` and
  `POST .../tool-results`, only when the newer one outlives the stored one;
- copied to a sub-agent's own key, with the parent's `sub`, `session_id`,
  `client_id` and `parent_run_id` on the child run.

Starting a run with a token that has less than `RUN_TOKEN_MIN_VALIDITY_S` left answers
`401 token_near_expiry`, before anything is written. A run with no usable token, or one
admin-api answers with 401, fails as `session_expired` rather than continuing on the
env-var model with no instructions and no memory.

Each run records who started it, from the verified token: `sub`, `session_id` (`sid`)
and `client_id` (`azp`), next to `user_id` and `org_id`.

## Outbound requests and tokens

Two rules keep a request from reaching where it should not, or a token from leaving
the cluster:

- **Tools that fetch a URL** (`http_request`, `fetch_page`, `web_search`'s top-result
  preview) go through `lib/urlGuard.ts`. Besides the scheme and literal-IP checks on
  the URL text, the HTTP agents resolve every name at connect time and refuse the
  connection if ANY resolved address is private, loopback, link-local or reserved
  (the pod and service CIDRs included), and every redirect hop is checked the same
  way. A request from these tools carries agent-api's mesh identity, which other
  services trust, so a short in-cluster name like `admin-api-chart.default` must never
  get through.
- **The cluster service token** (`tokenManager`) is sent to an LLM endpoint only when
  its host ends with `.svc.cluster.local` (`lib/inClusterAuth.ts`). A provider row
  naming any other host gets no `Authorization` header, and `llm_auth_withheld` is
  logged with the host. A provider's own `api_key` is still sent wherever the row says.

## Audit trail

`lib/audit.ts` writes one JSON line per security-relevant action through the logger,
with `component: "audit"` and `audit: true`: `action`, `outcome` (`success`,
`denied`, `failed`), `actor` (`sub` and `preferred_username` from the verified token),
`subject`, `org_id`, `session_id`, `run_id`, `trace_id`. Never a token or a body.
Here: `tool.approval` (human decisions, refusals on runs the caller does not own, and
eval auto-approvals with a null actor) and `tool.client_result`.

## Deployment

Deployment is standard Docker-based. Ensure your PostgreSQL instance has the `vector` extension enabled, and Redis is available for BullMQ job processing.

### Kubernetes

The server includes health endpoints compatible with Kubernetes probes:
- **Readiness**: `GET /health/ready` - Checks database connectivity
- **Liveness**: `GET /health/live` - Always returns 200

## Prompts

All LLM-facing prompt text lives in `prompts/*.md`, one file per unit, never inline in code.
A build step compiles them into the committed `src/prompts/generated.ts`, which doubles as
the promptset lock: it carries every per-unit hash plus the set hash.

Editing a prompt:

1. Edit the `.md` file under `prompts/`.
2. Bump `version` in its frontmatter, and `prompts/promptset.json` if the change is
   meaningful.
3. `npm run prompts:build` to regenerate `src/prompts/generated.ts`.
4. `npx vitest run -u src/prompts` to refresh the committed golden renders.
5. Commit the markdown, the regenerated module and the golden diff together. The golden
   diff is the reviewable part: it shows the before and after of the text the model
   receives, including the ripple when a shared fragment changes.

`npm run prompts:check` fails when `generated.ts` no longer matches the markdown. The same
assertion runs as a unit test, so CI catches a forgotten regenerate.

Read-only inspection of a running deployment, gated to bouc.io staff roles:

```bash
GET /v1/assignments/prompts                 # inventory: id, version, hash
GET /v1/assignments/prompts/{{id}}            # template as authored
GET /v1/assignments/prompts/{{id}}/rendered   # composed text the model receives
GET /v1/assignments/promptset               # version + hash for this deployment
```

Full design, including the inventory and the known divergences preserved on purpose:
[PROMPT_MANAGEMENT.md](./PROMPT_MANAGEMENT.md)

## Design Documentation

See [agent_api_design_v2.md](./agent_api_design_v2.md) for detailed architecture documentation including:
- System architecture diagrams
- Sequence diagrams for run lifecycle
- Database schema details
- Complete API specification
- Implementation status

## Observability

Telemetry flows through the cluster's single OpenTelemetry pipeline — the app does
**not** talk to Datadog directly (that would double-count).

- **Traces** — `lib/tracing.ts` emits OTLP traces (auto-instrumented HTTP/Express)
  to the OTel collector, which routes them to **Jaeger** (the Datadog APM export path
  is present but commented `# DATADOG-PAID`). The collector is a `hostNetwork` daemonset,
  so the endpoint is the **node IP** — `OTEL_EXPORTER_OTLP_ENDPOINT=http://$(HOST_IP):4318`,
  with `HOST_IP` injected by the chart via the downward API (`status.hostIP`), **not** a
  ClusterIP service. Enabled only when `OTEL_EXPORTER_OTLP_ENDPOINT` (or `OTEL_ENABLED=true`)
  is set — a no-op locally. Service name via `OTEL_SERVICE_NAME` (default `agent-api-server`).
- **One trace per run** — BullMQ has no auto-instrumentation, so the enqueueing
  request's W3C context (`traceparent`, `tracestate`) is written into the job and the
  worker runs the whole run as a `run.execute` span, a child of that request
  (`lib/jobTrace.ts`). Its calls to admin-api, memory-api and the distiller, and any
  sub-agent it enqueues, land in the same trace. A job without the fields starts a
  root span.
- **Log correlation** — the pino instrumentation adds `trace_id` / `span_id`, and a
  mixin (`lib/logContext.ts`) adds `user_id` / `org_id` for the request (set by
  `authenticate`) or the run (set by the worker).
- **Metrics** — two intended paths (see `OBSERVABILITY_DESIGN.md`):
  - **Direct scrape** — `lib/promMetrics.ts` exposes Prometheus metrics at `GET /metrics`
    (`agent_runs_total`, `agent_run_duration_seconds`, `agent_llm_tokens_total`,
    `agent_tool_calls_total`), scraped via the chart's `prometheus.io/scrape` pod annotation.
    These carry an `environment` label sourced from `ENVIRONMENT_ID`.
  - **OTLP** — `lib/tracing.ts` also exports runtime/HTTP metrics over OTLP to the collector,
    which re-exposes them to Prometheus `otel_`-prefixed and `environment`-tagged.

See `infrastructure/opentelemetry/` and `infrastructure/datadog/` for the pipeline config.

## License

[Elastic License 2.0](./LICENSE) — source-available; not OSI open source.
