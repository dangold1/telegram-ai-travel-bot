# 03 --- Architecture, Stack & Delivery Specification

**Project:** Navan --- The Channels Challenge\
**Product:** Navan Travel Assistant --- a conversational AI assistant for planning business flights\
**Purpose:** Shared architecture, technology decisions, environment configuration, local workflow, cloud deployment, implementation roadmap and submission checklist.

------------------------------------------------------------------------

## 1. Executive architecture decision

We are building a **conversational AI Travel Assistant**, not a travel management or flight booking system.

Users talk to one assistant through two channels: a React Web chat and a real Telegram bot. The assistant finds flights from natural language, asks for missing details, searches deterministic sample data through one tool, compares options, and refines a search on follow-up while keeping the conversation's context.

The system is a small TypeScript monorepo with:

-   One React Web chat.
-   One Telegram bot using private Direct Messages.
-   One Node.js + Hono backend.
-   One shared Conversation Service.
-   One Gemini-powered Agent created with LangChain `createAgent`, running on LangGraph, with one tool: `search_flights`.
-   One PostgreSQL database for the conversation transcript and the LangGraph checkpoints.
-   SSE for Web responses and a Telegram webhook for messaging input.

It is a **single deployable backend service**, not a microservice system.

**Scope decision.** The application stores conversations and messages only. Travel requirements and the latest flight results live in the Agent's LangGraph state. There are no Trips, Flight Searches, Flight Offers, Bookings, Travelers or Policies tables, no trip lifecycle, and no trip CRUD tools. A relational travel model becomes worthwhile only if saved searches or booking are added later.

------------------------------------------------------------------------

## 2. Global technology stack

| Area | Technology | Decision |
|---|---|---|
| Language | TypeScript 7 (ESM, `nodenext`) | One language across frontend and backend |
| Runtime | Node.js 22.18 or later | One long-running process; runs the `shared` package's TypeScript sources directly |
| Package manager | npm Workspaces | Simple monorepo |
| Frontend | React + Vite | Lightweight Web chat |
| Styling | Tailwind CSS + selective shadcn/ui | Fast UI implementation |
| Backend | Hono 4 + `@hono/node-server` 2 | REST, SSE and webhook in one server |
| Agent API | `langchain` 1.6 --- `createAgent` | Simple Agent interface |
| Agent runtime | `@langchain/langgraph` 1.7 | State, execution loop, streaming |
| LLM | Gemini through Google AI Studio | `gemini-3.5-flash-lite` (configurable, chosen for reply time); any other configured model gets `gemini-3.5-flash-lite` as its fallback (in code) |
| Gemini adapter | `@langchain/google` 0.2 (`ChatGoogle`), `@langchain/core` 1.5 | LangChain model integration |
| Tool schemas | `zod` 4 | Validate model-generated arguments and API input |
| Database | Neon PostgreSQL | Managed cloud PostgreSQL |
| Agent persistence | `@langchain/langgraph-checkpoint-postgres` 1.2 | `PostgresSaver` |
| Database driver | `pg` 8 | Application queries and connection pool |
| Telegram | `grammy` 1.48 + `@grammyjs/auto-retry` 2 + Telegram Bot API | Real messaging integration, delivery retries |
| Web transport | REST + SSE, `eventsource-parser` 4 in the browser | Message submission and streamed response |
| Web adapter | `hono-rate-limiter` 0.5, `@hono/zod-validator` 0.9, `hono/request-id` | Rate limit, body validation, request ID |
| Shared code | `shared` workspace package (`@app/shared`), source-only | API contract and time helpers for both sides |
| Dates and times | `moment` 2.31 | All calendar and formatting code, in `shared/src/time.ts` |
| Tests | Vitest 5 + React Testing Library, PGlite (tests only) | Focused tests without a network |
| Provisioning | Neon CLI 9 | Link the project and pull connection strings |
| Hosting | Render Web Service | Deploy the Node application |
| Source control | GitHub | Repository and review |

These are the agreed versions. No manifest or lockfile exists yet; the lockfile created in roadmap Phase 1 pins them, and any later version change is made explicitly.

### 2.1 Why this stack

-   One language and one package manager reduce setup and integration overhead.
-   Hono hosts the Web API, the SSE endpoint and the Telegram webhook in one process.
-   `createAgent` gives a working tool-calling Agent on LangGraph without a custom graph.
-   PostgreSQL stores the transcript and the checkpoints, so context survives restarts and redeploys.
-   Gemini is replaceable through configuration.
-   Telegram and Web stay separate adapters that call the same Conversation Service.

### 2.2 What is intentionally not included

-   Real airline integrations, booking and payment.
-   Hotels, car rentals, expense management, travel policy and approvals.
-   Relational travel entities and a trip lifecycle.
-   Multiple Agents, a custom `StateGraph`, a classifier service or a separate memory service.
-   RAG, vector databases and MCP as a product feature.
-   Redis, BullMQ, Kafka, Kubernetes, microservices or distributed workers.
-   Cross-channel account linking, Telegram groups and rooms.

------------------------------------------------------------------------

## 3. Repository structure

``` text
navan-travel-assistant/
├── frontend/
│   ├── src/
│   │   ├── components/
│   │   ├── hooks/
│   │   ├── api/
│   │   ├── types/
│   │   └── pages/
│   ├── index.html
│   └── vite.config.ts
├── backend/
│   ├── src/
│   │   ├── app.ts
│   │   ├── server.ts
│   │   ├── config/
│   │   ├── channels/
│   │   ├── conversations/
│   │   ├── agent/
│   │   ├── db/
│   │   ├── middleware/
│   │   └── observability/
│   └── tests/
├── shared/
│   └── src/
│       ├── contract.ts
│       └── time.ts
├── docs/
├── .env.example
├── .gitignore
├── package.json
├── package-lock.json
└── README.md
```

### 3.1 Application boundaries

-   `frontend/` contains only Web presentation and API client code.
-   `backend/channels/` contains the Web and Telegram adapters.
-   `backend/conversations/` contains identity checks, conversation lifecycle and message persistence.
-   `backend/agent/` contains the Gemini configuration, the system prompt, the travel types, the `search_flights` tool with its sample data, and the checkpointer setup.
-   `backend/db/` contains the PostgreSQL pool and the application migrations.
-   Tests sit next to the workspace they test (`backend/tests/`, and component tests in `frontend/`).

------------------------------------------------------------------------

## 4. End-to-end data flow

### 4.1 Architecture

``` text
   React Travel Chat                 Telegram user
   (REST + SSE)                      (private DM)
         │                                 │
         │                          Telegram Bot API
         │                                 │ HTTPS webhook
         ▼                                 ▼
   ┌───────────────┐              ┌──────────────────┐
   │  Web Adapter  │              │ Telegram Adapter │
   │  Hono REST+SSE│              │ grammY           │
   └───────┬───────┘              └────────┬─────────┘
           └───────────────┬───────────────┘
                           ▼
                ┌──────────────────────┐
                │ Conversation Service │  ownership, transcript,
                │                      │  one run per conversation
                └──────────┬───────────┘
                           ▼
                ┌──────────────────────┐
                │  Agent (createAgent  │  Gemini + search_flights
                │  on LangGraph)       │  over local sample data
                └──────────┬───────────┘
                           ▼
        ┌─────────────────────────────────────────┐
        │            Neon PostgreSQL              │
        │  conversations, messages                │
        │  processed_telegram_updates             │
        │  LangGraph checkpoints (thread state,   │
        │  including the travel context)          │
        └─────────────────────────────────────────┘
```

### 4.2 Web message

``` text
React Chat
  │ POST /api/conversations/:id/messages
  ▼
Hono Web Adapter
  │ resolve session owner + validate request
  ▼
Conversation Service
  │ verify ownership + persist user message
  ▼
Agent (LangGraph runtime, conversation thread_id)
  │
  ▼
Gemini
  │ asks for a missing detail, or calls the tool
  ▼
search_flights (sample data)
  │ results + travel context written to Agent state
  ▼
Gemini final response
  │
  ▼
PostgresSaver checkpoint + assistant message row
  │
  ▼
Hono SSE → React Chat (reply, travel summary, flight cards)
```

### 4.3 Telegram message

``` text
Telegram user
  │
  ▼
Telegram Bot API
  │ HTTPS webhook
  ▼
Hono + grammY Adapter
  │ validate secret + deduplicate update_id + acknowledge
  ▼
Conversation Service
  │ resolve Telegram owner + conversation
  ▼
Same Agent, same tool
  │ typing indicator while it runs
  ▼
Persist result in PostgreSQL
  │
  ▼
Telegram sendMessage (plain text)
```

### 4.4 Conversation isolation

-   Each Web session and each Telegram user gets an application owner identity derived by the backend.
-   Each conversation has an application ID and a server-generated LangGraph `thread_id`.
-   The backend resolves the thread from the authorized conversation record. A client-supplied `thread_id` is never trusted.
-   Ownership is verified before reading the transcript, reading travel state or invoking the Agent.
-   Web and Telegram conversations stay separate. Cross-channel linking and handoff are out of scope.

------------------------------------------------------------------------

## 5. Persistence design

One Neon PostgreSQL database with separate responsibilities:

| Component | Data | Owner |
|---|---|---|
| `conversations` | Owner, channel and thread mapping | Application |
| `messages` | Canonical transcript for the Web UI | Application |
| `processed_telegram_updates` | Telegram webhook deduplication and reply delivery state (operational) | Application |
| LangGraph checkpoint tables | Agent state: thread messages, tool results, travel context, checkpoints | `PostgresSaver` |

``` text
conversations                          messages
-------------                          --------
id          uuid PK                    id               uuid PK
owner_id    text        1 ───── N      conversation_id  uuid FK -> conversations.id (cascade)
channel     text  web|telegram         role             text  user|assistant
thread_id   uuid UNIQUE                content          text
created_at  timestamptz                status           text  pending|completed|failed
updated_at  timestamptz                created_at       timestamptz

processed_telegram_updates             LangGraph checkpoint tables (owned by PostgresSaver)
--------------------------             ----------------------------------------------------
update_id         bigint PK            checkpoints, checkpoint_blobs, checkpoint_writes,
status            text  processing|    checkpoint_migrations
                  completed|retrying|  keyed by thread_id; no foreign key to application tables
                  failed
created_at        timestamptz
chat_id           bigint
reply_message_id  uuid FK -> messages.id (set null)
delivered_chunks  int
attempts          int
next_attempt_at   timestamptz
last_error        text  category only
```

A reply whose delivery failed for a reason that may pass is sent again from `messages` through `reply_message_id`, without running the Agent (see `docs/01-backend-agent-spec.md` §9.3).

Rules:

-   The Web UI reads the transcript from `messages`.
-   LangGraph restores the Agent state through `PostgresSaver`, using the conversation's `thread_id`.
-   Only the new user message is sent to the Agent; the transcript is never replayed into it.
-   `PostgresSaver.setup()` and the application migrations run once at startup, not per request.
-   No separate memory service or custom memory infrastructure.

Trade-offs:

-   Travel context is not queryable with SQL, because it lives in checkpoint state. That is acceptable: nothing in the MVP reports on or shares travel data.
-   The UI can show the latest search only. Earlier results remain as transcript text.
-   The transcript and the checkpoints are written separately, not in one transaction. A failed run is visible as a `failed` message and is retried safely.
-   The assignment accepts in-memory storage. PostgreSQL is our choice so that context survives restarts and free-tier redeploys.

### 5.1 Connections

-   Requests use the pooled Neon connection string (`DATABASE_URL`) through a small `pg` pool with an `error` listener, because Neon drops idle connections when it scales to zero.
-   Migrations and `PostgresSaver.setup()` use the direct connection string (`DATABASE_URL_UNPOOLED`).
-   Local development and the deployed demo can share one Neon branch or use separate branches; they differ only in the connection strings.

------------------------------------------------------------------------

## 6. Environment configuration

Create `.env.example` at the repository root:

``` env
# Runtime
NODE_ENV=development
PORT=3000
LOG_LEVEL=info

# PostgreSQL / Neon (written by `neon deploy`)
DATABASE_URL=
DATABASE_URL_UNPOOLED=

# Gemini / Google AI Studio
GOOGLE_API_KEY=
GEMINI_MODEL=gemini-3.5-flash-lite

# Telegram
TELEGRAM_BOT_TOKEN=
TELEGRAM_WEBHOOK_SECRET=
TELEGRAM_WEBHOOK_URL=

# Web session security
SESSION_SECRET=

# Reliability
LLM_TIMEOUT_MS=30000
LLM_MAX_RETRIES=2
```

Rules:

-   Commit `.env.example`, never `.env`. Add `.env`, `.env.*.local` and `.neon` to `.gitignore`.
-   No secret is prefixed with `VITE_`; Vite exposes those to the browser.
-   Required variables are validated at backend startup with Zod. Startup fails with the names of the missing variables.
-   `TELEGRAM_WEBHOOK_SECRET` uses only letters, digits, `_` and `-`, as Telegram requires.
-   `TELEGRAM_WEBHOOK_URL` is optional. When set, the server registers the webhook at startup.
-   `GEMINI_MODEL` holds the exact ID of a model that the API key lists as available and that supports function calling.
-   In production, secrets are configured in the Render environment.
-   Deployment tooling may keep its own keys in the local `.env` (for example a Render API key). The application never reads them and they are never set on the service.

------------------------------------------------------------------------

## 7. Local development workflow

### 7.1 Prerequisites

-   Node.js 22.18 or later and npm.
-   A Google AI Studio API key.
-   A Telegram bot token from BotFather.
-   A Neon PostgreSQL project, and the Neon CLI.

### 7.2 Run locally

``` bash
git clone <repository-url>
cd navan-travel-assistant

npm install
cp .env.example .env

# Link the Neon project and pull DATABASE_URL / DATABASE_URL_UNPOOLED into .env
neon init
neon deploy

# Fill in GOOGLE_API_KEY, GEMINI_MODEL, TELEGRAM_BOT_TOKEN,
# TELEGRAM_WEBHOOK_SECRET and SESSION_SECRET.

npm run dev
```

Root scripts:

``` json
{
  "scripts": {
    "dev": "concurrently \"npm run dev -w backend\" \"npm run dev -w frontend\"",
    "build": "npm run build -w frontend && npm run build -w backend",
    "start": "npm run start -w backend",
    "test": "npm run test -w backend && npm run test -w frontend",
    "typecheck": "npm run typecheck -w shared && npm run typecheck -w backend && npm run typecheck -w frontend"
  }
}
```

In development, Vite proxies `/api` to the backend so the UI never hardcodes a backend URL.

### 7.3 Local Telegram testing

Telegram webhooks need a public HTTPS endpoint. Locally, open a temporary HTTPS tunnel to the backend and start the server with `TELEGRAM_WEBHOOK_URL` set to the tunnel URL. One bot token has one webhook, so a local run with that variable set takes the webhook away from the deployed service; use a separate development bot or leave it unset once the demo is live.

Long polling is not used.

------------------------------------------------------------------------

## 8. Cloud deployment and publishing

### 8.1 Selected deployment

**Render Web Service + Neon PostgreSQL + Google AI Studio + Telegram Bot API.** These are our choices; the assignment only requires that the assistant is reachable during the review period.

One Node Web Service serves the built React files, the REST and SSE endpoints, and the Telegram webhook. This avoids separate frontend and backend deployments and CORS configuration. The Node service includes a static-file handler with an SPA fallback for the Vite build output.

| Setting | Value |
|---|---|
| Build command | `npm ci --include=dev && npm run build` |
| Start command | `npm start` |
| Health check path | `/healthz` |
| Environment | Every variable in section 6, with `NODE_ENV=production` and `TELEGRAM_WEBHOOK_URL=https://<service>/webhooks/telegram` |

### 8.2 Deployment steps

1.  Push the reviewed code to GitHub.
2.  Create the Render Web Service from the repository with the settings above.
3.  Add the production environment variables.
4.  Deploy and verify `/healthz`.
5.  Confirm that the server registered the Telegram webhook (Telegram `getWebhookInfo` shows the URL and no error).
6.  Run the reference scenario in the Web chat and in Telegram.
7.  Keep the demo URL and the bot available during the review period.

### 8.3 Deployment availability

A free hosting plan may sleep and Neon scales to zero when idle, so the first request after a pause is slower. Test the real deployment after a period of inactivity. If availability during review matters, use a plan that does not sleep.

### 8.4 Telegram webhook

-   URL: `https://<public-host>/webhooks/telegram`.
-   The secret token is validated on every webhook request.
-   The Telegram token never appears in the frontend or the repository.

### 8.5 Deployment tooling

The Neon CLI links the project and pulls the connection strings. The official Neon and Render MCP servers can be connected to the coding assistant in the last roadmap phase to inspect the database and to create and operate the Render service. They are developer tooling, authenticated with API keys kept outside the repository, and are not part of the product: the application itself uses no MCP. Schema changes always go through the application's migrations, never through a tool session.

------------------------------------------------------------------------

## 9. Reliability and scale decisions

Details are in document 01, section 9. Summary:

| Concern | Decision |
|---|---|
| LLM timeout | 30 s per Agent run (`LLM_TIMEOUT_MS`); 10 s per call of the main model before the fallback answers |
| LLM retry | Up to 2 retries for transient failures, backoff with jitter, honors `Retry-After`; never for invalid requests or authentication failures |
| Quota exhausted | Clear temporary-unavailability message; the user retries |
| Model fallback | A failed model call is answered by `gemini-3.5-flash-lite` (same provider and key). Not active while `GEMINI_MODEL` is `gemini-3.5-flash-lite` itself: then only the retries apply |
| Tool failure | Safe structured error to the Agent; no results and unsupported routes are normal outcomes |
| Tool retry | Not needed for in-memory data; reserved for a real provider's transient errors |
| Telegram delivery | Bounded retries of the stored reply after a rate limit or a Telegram server error; never reruns the Agent |
| Duplicate updates | Telegram `update_id` stored in PostgreSQL |
| Safe retry on Web | The client's request ID is the user message ID, so a retry never creates a second message |
| Concurrency | One run at a time per conversation; conversations independent |
| Database failure | Startup fails clearly; requests get 503; a failed run is retryable |

### Scaling path

Start with one backend instance. When real concurrency requires it: move per-conversation locking to PostgreSQL-backed coordination or a durable queue, tune the pool, add user and provider rate limits, consider a worker for long runs, and monitor quota, latency, errors, delivery and connections. No Redis or distributed queue before a measured need.

------------------------------------------------------------------------

## 10. Publish / Deliver checklist

### Repository

-   [ ] GitHub repository is accessible to reviewers.
-   [ ] README explains the product, the conversation model, setup, architecture and design decisions.
-   [ ] `.env.example` is complete and contains no credentials.
-   [ ] Known limitations are documented.
-   [ ] Install, build, typecheck and test commands work.

### Interactive demo

-   [ ] Public Web URL works.
-   [ ] Telegram bot link works.
-   [ ] Both channels use the same backend Agent.
-   [ ] The reference scenario works: request, clarification, results, budget follow-up.
-   [ ] Conversation isolation works.
-   [ ] A model, tool or delivery failure is handled clearly.
-   [ ] The demo stays accessible during the review period, with access instructions in the README.

### Demo video

-   [ ] The Web chat running the reference scenario, with flight cards.
-   [ ] The same scenario in a Telegram Direct Message.
-   [ ] A follow-up that uses conversation context.
-   [ ] A failure scenario and the user-facing error.
-   [ ] Short and focused.

### Submission explanation

A short section titled `What I would improve with more time`, for example: cross-channel account linking and handoff, confirmation flow for a real booking action, a real flight-data provider, durable background jobs, Agent evaluations.

------------------------------------------------------------------------

## 11. Assignment requirement traceability

The assignment is the source of truth for what is required. Technology choices are ours.

### 11.1 Core requirements

| Assignment requirement | Implementation | Roadmap phase |
|---|---|---|
| Real messaging integration | Telegram Bot API through a grammY webhook | 6 |
| Defined conversation model, explained | Telegram private Direct Messages: one continuous conversation per user | 6, 10 |
| Lightweight React + TypeScript interface with history | React travel chat reading the transcript from the API | 7 |
| Loading, success and error states | Chat states, typing indicator, error banner with retry | 7, 8 |
| Shared backend, channel code separated | Web and Telegram adapters over one Conversation Service | 5, 6 |
| Follow-up messages | LangGraph thread state with a stable `thread_id` | 3, 4 |
| User isolation | Server-derived owner and ownership checks | 5 |
| Useful LLM assistant | Gemini Agent for flight planning | 3, 4 |
| At least one relevant tool | `search_flights` over sample data | 4 |
| Graceful failure handling | Bounded retries, safe errors, retryable messages | 9 |
| Focused tests | Isolation, follow-up context, tool, failures, duplicates, streaming | 2--9 |
| Repository, `.env.example`, demo link, video, improvements | Delivery checklist | 10 |

### 11.2 Nice-to-haves

Optional in the assignment. Core requirements are completed first.

| Nice-to-have | Status | Notes |
|---|---|---|
| Channel-native interactions | Done | Flight cards on Web. On Telegram, a numbered flight list with inline buttons: details in place, back to the list, and Compare as an agent turn |
| Progress and control | Done | Thinking, searching and preparing phases on both channels (Web status line, one edited Telegram status message). Cancel by run ID from the Web button, the Telegram status button or `/cancel`; a cancelled turn is removed from the agent's thread |
| Conversation handoff | Not done | Web and Telegram conversations are separate |
| Handling interruptions | Not done | Messages in one conversation are processed in order |
| Clear action confirmation | Not applicable | The assistant performs no action that changes anything; it never books |
| Proactive updates | Not done | |

### 11.3 Our implementation decisions

Not required by the assignment: Gemini as the LLM provider, LangChain + LangGraph, PostgreSQL + `PostgresSaver` (in-memory storage would be accepted), Telegram as the messaging platform, SSE for Web streaming, Neon + Render for deployment.

------------------------------------------------------------------------

## 12. Implementation roadmap

Strategy: reach a working vertical slice as early as possible, then widen it.

``` text
Web message → Hono → Conversation Service → LangGraph Agent → Gemini
            → search_flights → PostgreSQL → Web response
```

-   **Milestone M1** (first half of Phase 6): a Web message sent with `curl` returns a real flight answer end to end.
-   **Milestone M2** (second half of Phase 6): the same Conversation Service answers a real Telegram message.
-   Phases 2 to 5 are built thin, with only what M1 needs. Tests are written with each phase. Phase 9 completes the failure and idempotency cases.
-   All core requirements are complete by the end of Phase 9. Nice-to-haves come after.

### Phase 1 --- Project Foundation

-   **Goal:** A monorepo where both workspaces build, typecheck and test.
-   **Scope:** npm Workspaces, backend and frontend scaffolds, TypeScript configuration (ESM, `nodenext`), environment schema, development scripts, `.gitignore`, `.env.example`. Align the local `.env` with the variable names in section 6.
-   **Files and components:** root `package.json`; `backend/package.json`, `tsconfig.json`, `src/config/env.ts`, `src/observability/logger.ts`; `frontend/` Vite + Tailwind scaffold.
-   **Dependencies:** none.
-   **Deliverables:** lockfile pinning the agreed versions; validated environment loading; JSON logger.
-   **Acceptance criteria:** `npm run build`, `npm run typecheck` and `npm test` pass; starting with a missing variable fails and names it.
-   **Definition of Done:** a fresh clone installs and runs the scripts with no manual steps beyond filling `.env`.

### Phase 2 --- PostgreSQL & Conversation Persistence

-   **Goal:** Durable conversations, messages and Agent checkpoints on Neon.
-   **Scope:** Neon link through the CLI, pool, migrations for the three application tables, repositories, `PostgresSaver` setup, stable `thread_id` per conversation.
-   **Files and components:** `backend/src/db/`, `conversations/conversation.repository.ts`, `conversations/message.repository.ts`, `channels/telegram.updates.ts`, `agent/checkpointer.ts`.
-   **Dependencies:** Phase 1.
-   **Deliverables:** schema from section 5; repositories; startup migration and checkpointer setup.
-   **Acceptance criteria:** repository tests pass on PGlite (ownership lookup, one Telegram conversation per owner, message retry rule, update deduplication); migrations run twice without changes; the tables exist on Neon.
-   **Definition of Done:** the server starts against Neon and `/healthz` reports the database as reachable.

### Phase 3 --- Agent Runtime

-   **Goal:** A Gemini Agent that answers and remembers within a thread.
-   **Scope:** model configuration, `createAgent`, checkpointer wiring, system prompt, a runner that invokes the Agent with a `thread_id` and a timeout.
-   **Files and components:** `agent/model.ts`, `agent/prompt.ts`, `agent/agent.ts`, `agent/errors.ts`.
-   **Dependencies:** Phases 1 and 2.
-   **Deliverables:** an Agent runner the Conversation Service can call; error classification into safe user-facing failures.
-   **Acceptance criteria:** with a scripted model, two turns on one thread share context and two threads do not; one real Gemini turn succeeds with the configured model.
-   **Definition of Done:** the Agent holds a two-turn conversation whose state is in PostgreSQL after a restart.

### Phase 4 --- Travel Assistant & Flight Tool

-   **Goal:** The assistant actually plans flights.
-   **Scope:** travel context types and state, sample flight dataset, `search_flights` with Zod validation and backend rules, clarification and follow-up behavior in the prompt.
-   **Files and components:** `shared/src/contract.ts`, `agent/tools/sampleFlights.ts`, `agent/tools/searchFlights.ts`, `agent/prompt.ts`.
-   **Dependencies:** Phase 3.
-   **Deliverables:** the tool, the dataset, the `travel` state value, the final system prompt.
-   **Acceptance criteria:** search rules tested as a pure function (filtering, sorting, dates, unsupported route, no results); with a scripted model the reference scenario produces a second search that keeps the route and date and changes the budget; a tool exception yields a safe reply.
-   **Definition of Done:** on real Gemini, the reference scenario works from a test harness, including the clarification question.

### Phase 5 --- Shared Conversation Service

-   **Goal:** One entry point that both channels use.
-   **Scope:** conversation lifecycle, owner identity and ownership checks, message persistence, Agent invocation, context restoration through the thread, one run at a time per conversation, travel state read.
-   **Files and components:** `conversations/conversation.service.ts`.
-   **Dependencies:** Phases 2 to 4.
-   **Deliverables:** `processMessage`, conversation creation and lookup, transcript listing, `getTravel`.
-   **Acceptance criteria:** tests for isolation, same thread on follow-up, failed run marks the message `failed`, retry without a second user message, ordered processing of two quick messages.
-   **Definition of Done:** the service passes its tests using the real repositories and the Agent runner with a scripted model.

### Phase 6 --- Web & Telegram Integration

-   **Goal:** Both channels reach the same service. Milestones M1 and M2.
-   **Scope:** Hono REST endpoints, anonymous signed session, the message endpoint as an event stream with terminal events, the travel endpoint, grammY webhook adapter with secret validation, deduplication, private-chat rule, typing and final delivery.
-   **Files and components:** `app.ts`, `server.ts`, `channels/web.routes.ts`, `channels/telegram.webhook.ts`, `channels/adapter.ts`, `middleware/web-session.ts`.
-   **Dependencies:** Phase 5.
-   **Deliverables:** the API in document 01 section 7; a running server; a registered webhook through a local tunnel.
-   **Acceptance criteria:** M1 with `curl`: create a conversation, send the reference scenario, receive real results, read them back from the transcript and the travel endpoint. M2: the same scenario in a Telegram Direct Message. A second Web session cannot access the first one's conversation.
-   **Definition of Done:** both channels complete the reference scenario against Neon and real Gemini.

### Phase 7 --- React Chat UI

-   **Goal:** A usable travel chat in the browser.
-   **Scope:** chat components, conversation history, new conversation, travel context summary, flight result cards with comparison badges and empty states, loading, success and error states.
-   **Files and components:** the component tree, types and hooks in document 02.
-   **Dependencies:** Phase 6 (the API contract). Works with the terminal events alone.
-   **Deliverables:** the Web chat served by Vite in development and by the backend in production.
-   **Acceptance criteria:** the frontend tests in document 02 section 10 pass; the reference scenario works in the browser and survives a reload.
-   **Definition of Done:** a reviewer can run the whole scenario in the browser without developer tools.

### Phase 8 --- Streaming & Agent Lifecycle

-   **Goal:** Show progress while the Agent works.
-   **Scope:** LangGraph streaming mapped to `token`, `tool_started`, `tool_completed` and `flight_results`; incremental rendering; repeated Telegram typing indicator during long runs.
-   **Files and components:** `agent/agent.ts` (runner), `channels/web.routes.ts`, `useChatStream`, `StreamingMessage`, `TypingIndicator`, `channels/telegram.webhook.ts`.
-   **Dependencies:** Phases 6 and 7.
-   **Deliverables:** progressive events with no change to the contract.
-   **Acceptance criteria:** the stream shows tool progress and tokens before `completed`; flight cards appear when the search returns; a client that ignores progressive events still works.
-   **Definition of Done:** streaming is visible in the Web chat and the basic flow is unchanged when it is absent.

### Phase 9 --- Reliability & Testing

-   **Goal:** Failures are handled and the meaningful behavior is tested.
-   **Scope:** LLM retry and timeout behavior, quota handling, safe tool errors, Telegram delivery retries, update idempotency, Web retry, database failure handling, rate limit, log hygiene.
-   **Files and components:** `agent/errors.ts`, `agent/agent.ts`, `channels/telegram.webhook.ts`, `conversations/conversation.service.ts`, test suites.
-   **Dependencies:** Phases 5 to 8.
-   **Deliverables:** the eight backend tests in document 01 section 11 and the frontend tests in document 02 section 10.
-   **Acceptance criteria:** all tests pass without a network; a forced model failure shows a clear, retryable error in both channels; a duplicate update triggers one run; a failed delivery never reruns the Agent.
-   **Definition of Done:** every core requirement in 11.1 is implemented and covered by a test or a documented manual check.

### Phase 10 --- Deployment & Delivery

-   **Goal:** A public demo and a complete submission.
-   **Scope:** GitHub push, Neon production data, Render service, environment variables, Telegram webhook registration, deployment tooling (8.5), README with known limitations, demo video.
-   **Files and components:** `README.md`, Render service configuration, `.env.example`.
-   **Dependencies:** Phase 9.
-   **Deliverables:** public Web URL, bot link, README, video, improvement notes.
-   **Acceptance criteria:** `/healthz` is healthy on the public URL; the reference scenario works on the public Web chat and in Telegram, including after an idle period; the checklist in section 10 is complete.
-   **Definition of Done:** a reviewer can open the link, talk to the assistant in both channels, and find setup, architecture, decisions and limitations in the README.

------------------------------------------------------------------------

## 13. Official technical references

-   [LangChain `createAgent`](https://reference.langchain.com/javascript/langchain/index/createAgent)
-   [LangChain Google integration](https://reference.langchain.com/javascript/langchain-google)
-   [LangGraph PostgreSQL checkpointer](https://reference.langchain.com/javascript/langchain-langgraph-checkpoint-postgres)
-   [Hono Streaming / SSE](https://hono.dev/docs/helpers/streaming)
-   [grammY webhook callback](https://grammy.dev/ref/core/webhookcallback)
-   [Neon connection pooling](https://neon.com/docs/connect/connection-pooling)
-   [Render environment variables](https://render.com/docs/configure-environment-variables)
-   [Render first deployment](https://render.com/docs/your-first-deploy)
-   [Google AI Studio API keys](https://aistudio.google.com/apikey)
