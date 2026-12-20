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
- **Observability**: Structured logging (Pino), OTLP traces and Prometheus metrics
- **Health Checks**: Kubernetes-ready liveness and readiness probes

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
        I[LLM provider]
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

A message starts a run: the request creates the run, vaults the caller's token and enqueues the
run id. A worker then plans, executes tools in a loop until the task is done, and publishes
progress over Redis pub/sub, which the SSE endpoint relays to the client. The LLM provider and
model come from the admin-api-server assignments at run time, not from this service's config.

Main source folders: `src/routes` and `src/controllers` (HTTP), `src/workers` (run
orchestration), `src/services` (planner, executor, LLM clients, tools, memory), `src/lib`
(Prisma, Redis, queue, logging, tracing). The data model is in `prisma/schema.prisma`.

## API

The REST endpoints and SSE event types are documented in the aggregated API docs at
`https://api.<CLUSTER_DOMAIN>/v1/api-docs`. Locally, this server serves its own Swagger UI at
`/api-docs` and the raw spec at `/openapi.json`.

## Quick Start

### Prerequisites

- Node.js 22.12+
- PostgreSQL 14+ with `pgvector` extension
- Redis 7+
- Ollama (or another LLM provider configured in admin-api-server)

### Manual Setup

1. Install dependencies:
   ```bash
   npm install
   ```

2. Copy the environment template and fill it in. Every variable is listed and commented in
   [`.env.example`](./.env.example); the server refuses to start without `RUN_TOKEN_VAULT_KEY`.
   ```bash
   cp .env.example .env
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

### Using Docker

```bash
docker build -t agent-api .
docker run -p 3000:3000 --env-file .env agent-api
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

## Tools

Tools use a **dual registry**: a database row in the `Tool` table (name, description, parameters,
policy) tells the LLM the tool exists, and a code handler in `src/services/tools/handlers/`
implements it. Both must exist and match: a tool present in only one place silently fails or 404s.
The `Tool` table is filled by `npm run db:seed`, so an empty table means the LLM sees no tools.

Seeding (local and Kubernetes), adding a new tool, re-seed behavior and troubleshooting are in
[NEW_TOOLS_GUIDE.md](./NEW_TOOLS_GUIDE.md). Tool design notes are in
[TOOL_DESIGN.md](./TOOL_DESIGN.md) and [HTTP_TOOL_README.md](./HTTP_TOOL_README.md).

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

- **Lint allows zero warnings.** Every ESLint rule is an error, and `max_warnings` in
  `.gitlab-ci.yml` is `"0"` as a second guard, so any finding fails the build. Fix the
  code; never silence a rule repo-wide or add `eslint-disable` to get green.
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

## Error Handling

LLM, timeout and memory-service failures are retried by BullMQ with exponential backoff; tool
failures and user cancellations are not. A run whose token is gone or refused fails at once as
`session_expired`, without retry.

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
- refreshed with the owner's newer token when the owner approves a tool or returns a
  client-side tool result, only when the newer one outlives the stored one;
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

- **Tools that fetch a URL** go through `lib/urlGuard.ts`. Besides the scheme and
  literal-IP checks on the URL text, the HTTP agents resolve every name at connect time
  and refuse the connection if ANY resolved address is private, loopback, link-local or
  reserved (the pod and service CIDRs included), and every redirect hop is checked the
  same way. A request from these tools carries agent-api's mesh identity, which other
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
assertion runs as a unit test, so CI catches a forgotten regenerate. A running deployment
exposes read-only prompt inspection endpoints to bouc.io staff roles (see the API docs).

Full design, including the inventory and the known divergences preserved on purpose:
[PROMPT_MANAGEMENT.md](./PROMPT_MANAGEMENT.md)

## Observability

Telemetry flows through the cluster's single OpenTelemetry pipeline: the app does
**not** talk to Datadog directly (that would double-count).

- **Traces**: `lib/tracing.ts` emits OTLP traces (auto-instrumented HTTP/Express) to the
  OTel collector, which routes them to **Jaeger**. The chart points
  `OTEL_EXPORTER_OTLP_ENDPOINT` at the collector's Service; tracing is a no-op when neither
  it nor `OTEL_ENABLED=true` is set (the usual local case).
- **One trace per run**: BullMQ has no auto-instrumentation, so the enqueueing
  request's W3C context (`traceparent`, `tracestate`) is written into the job and the
  worker runs the whole run as a `run.execute` span, a child of that request
  (`lib/jobTrace.ts`). Its calls to admin-api, memory-api and the distiller, and any
  sub-agent it enqueues, land in the same trace. A job without the fields starts a
  root span.
- **Log correlation**: the pino instrumentation adds `trace_id` / `span_id`, and a
  mixin (`lib/logContext.ts`) adds `user_id` / `org_id` for the request (set by
  `authenticate`) or the run (set by the worker).
- **Metrics**: `lib/promMetrics.ts` exposes `agent_*` Prometheus metrics at `/metrics`,
  scraped via the chart's pod annotation; `lib/tracing.ts` also exports runtime/HTTP
  metrics over OTLP, which the collector re-exposes to Prometheus `otel_`-prefixed.

See `infrastructure/opentelemetry/` and `infrastructure/datadog/` for the pipeline config.

## Design Documentation

- [AGENT_ARCH_V2.md](./AGENT_ARCH_V2.md): full orchestrator sequence diagram
- [agent_api_design_v2.md](./agent_api_design_v2.md): architecture, run lifecycle, data model
- [PROMPT_MANAGEMENT.md](./PROMPT_MANAGEMENT.md): prompt system
- [NEW_TOOLS_GUIDE.md](./NEW_TOOLS_GUIDE.md), [TOOL_DESIGN.md](./TOOL_DESIGN.md): tools

## License

[Elastic License 2.0](./LICENSE) — source-available; not OSI open source.
