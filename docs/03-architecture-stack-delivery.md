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
-   One run lifecycle for both channels: progress phases while the Agent works, and Cancel by run ID. Web shows a status line and a Cancel button; Telegram shows one edited status message, a flight list with inline buttons, and `/cancel`.

It is a **single deployable backend service**, not a microservice system.

**Scope decision.** The application stores conversations and messages only. Travel requirements and the latest flight results live in the Agent's LangGraph state. There are no Trips, Flight Searches, Flight Offers, Bookings, Travelers or Policies tables, no trip lifecycle, and no trip CRUD tools. A relational travel model becomes worthwhile only if saved searches or booking are added later.

------------------------------------------------------------------------

## 2. Global technology stack

| Area | Technology | Decision |
|---|---|---|
| Language | TypeScript 7 (ESM, `nodenext`) | One language across frontend and backend |
| Runtime | Node.js 22.18 or later | One long-running process; runs the `shared` package's TypeScript sources directly |
| Package manager | npm Workspaces | Simple monorepo |
| Frontend | React 19 + Vite 8 | Lightweight Web chat |
| Styling | Tailwind CSS 4 | Utility classes in the components; no component library |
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

These are the agreed versions. `package-lock.json` pins them, and any later version change is made explicitly.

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
│   │   ├── pages/          # ChatPage
│   │   ├── components/     # header, summary, messages, flight cards, composer, error banner
│   │   ├── hooks/          # useConversation, useChatStream, useTravel
│   │   ├── api/            # client.ts (REST, SSE, cancel), sse.ts
│   │   ├── lib/            # flight badges and formatting
│   │   └── types/
│   ├── index.html
│   └── vite.config.ts
├── backend/
│   ├── src/
│   │   ├── app.ts          # Hono app: /healthz, /api, /webhooks/telegram, static files
│   │   ├── server.ts       # bootstrap: migrations, checkpointer, wiring, webhook registration
│   │   ├── config/         # environment schema
│   │   ├── channels/       # adapter contract, Web adapter, Telegram adapter, rendering and update state
│   │   ├── conversations/  # Conversation Service and the two repositories
│   │   ├── agent/          # agent runner, model, prompt, errors, checkpointer, tools/
│   │   ├── db/             # pool, migration runner, migrations
│   │   ├── middleware/     # Web session
│   │   └── observability/  # JSON logger
│   └── tests/
├── shared/
│   └── src/
│       ├── contract.ts     # travel types, search schema, AgentEvent, RunPhase, MessageStatus
│       └── time.ts         # all date and time handling
├── docs/                   # 01 backend and agent, 02 frontend, 03 this document, 04 next decisions
├── neon.ts                 # Neon CLI project configuration (tooling)
├── .env.example
├── .gitignore
├── package.json
├── package-lock.json
└── README.md
```

### 3.1 Application boundaries

-   `frontend/` contains only Web presentation and API client code.
-   `backend/channels/` contains the adapter contract (`adapter.ts`), the Web adapter (`web.routes.ts`) and the Telegram adapter (`telegram.webhook.ts`, with its pure rendering module `telegram.render.ts` and its update repository `telegram.updates.ts`).
-   `backend/conversations/` contains identity checks, conversation lifecycle, message persistence, the per-conversation lock and the run registry behind Cancel.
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
   │  Web Adapter  │              │ Telegram Adapter │  messages, button presses,
   │  Hono REST+SSE│              │ grammY           │  status message, flight list
   └───────┬───────┘              └────────┬─────────┘
           └───────────────┬───────────────┘
                           ▼
                ┌──────────────────────┐
                │   Adapter contract   │  one path for every message:
                │   handleMessage      │  present → toIncoming → process → finish
                └──────────┬───────────┘
                           ▼
                ┌──────────────────────┐  ownership, transcript,
                │ Conversation Service │  one run per conversation,
                │                      │  progress phases, cancelRun
                └──────────┬───────────┘
                           ▼
                ┌──────────────────────┐
                │     Agent runner     │  timeout, retry, fallback,
                │                      │  rollback of a cancelled turn
                └──────────┬───────────┘
                           ▼
                ┌──────────────────────┐
                │  Agent graph         │  nodes: model_request (Gemini)
                │  (createAgent on     │         tools (search_flights
                │   LangGraph)         │         over local sample data)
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
  │ verify ownership + persist user message + register the run
  │ ── agent_started {runId}, progress thinking ──▶ SSE
  ▼
Agent (LangGraph runtime, conversation thread_id, abort signal)
  │
  ▼
Gemini (node model_request)
  │ asks for a missing detail, or calls the tool
  ▼
search_flights (node tools, sample data)
  │ results + travel context written to Agent state
  │ ── progress searching_flights, flight_results, progress preparing_results ──▶ SSE
  ▼
Gemini final response
  │ ── token … ──▶ SSE
  ▼
PostgresSaver checkpoint + assistant message row
  │ ── completed ──▶ SSE
  ▼
React Chat (status line, reply, travel summary, flight cards)
```

While the run is active the chat shows a Cancel button. Cancelling is a second request, `POST /api/conversations/:id/runs/:runId/cancel` (4.6).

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
  │ typing indicator, draft preview of the reply,
  │ and after about a second one status message with a Cancel button,
  │ edited per phase: Thinking… → Searching flights… → Preparing your results…
  ▼
Persist result in PostgreSQL
  │
  ▼
Status message deleted
  │
  ▼
Telegram sendMessage (the reply, plain text)
  │
  ▼
Telegram sendMessage (the flights: numbered list + inline keyboard), when the search found flights
```

`/start` and `/cancel` are answered by the adapter without the Agent. A press of an inline button arrives as a `callback_query` update on the same webhook (4.7).

### 4.4 Conversation isolation

-   Each Web session and each Telegram user gets an application owner identity derived by the backend.
-   Each conversation has an application ID and a server-generated LangGraph `thread_id`.
-   The backend resolves the thread from the authorized conversation record. A client-supplied `thread_id` is never trusted.
-   Ownership is verified before reading the transcript, reading travel state or invoking the Agent.
-   Web and Telegram conversations stay separate. Cross-channel linking and handoff are out of scope.
-   A cancel is checked the same way: the run must belong to a conversation the caller owns. On Telegram the caller is whoever pressed the button, never anything in the button's data.

### 4.5 Layers and components

| Layer | Component | Files | Owns | Never does |
|---|---|---|---|---|
| Web client | React chat | `frontend/src/` | Rendering, the draft, reading the event stream, the Cancel request | Agent logic, model calls, identity |
| Channel | Web adapter | `backend/src/channels/web.routes.ts`, `middleware/web-session.ts` | Session owner, body validation, rate limit, SSE writes, the cancel route | Prompts, tools, business rules |
| Channel | Telegram adapter | `channels/telegram.webhook.ts`, `telegram.render.ts`, `telegram.updates.ts` | Secret check, update deduplication, typing, drafts, status message, flight list and buttons, delivery and its retries | Prompts, tools, business rules |
| Contract | `handleMessage`, `ChannelAdapter`, `ReplyPresenter` | `channels/adapter.ts` | The single path of a message through any channel | Channel specifics |
| Conversation | Conversation Service | `conversations/` | Ownership, transcript, safe retry, per-conversation lock, run registry, progress phases, `cancelRun` | Rendering |
| Agent | Agent runner | `agent/agent.ts`, `errors.ts`, `prompt.ts`, `model.ts` | One run: stream mapping, timeout, retry, fallback, rollback of a cancelled turn | Ownership, transcript |
| Agent | Graph and tool | `createAgent`; `agent/tools/` | Nodes `model_request` and `tools`; state `messages` and `travel`; `search_flights` over the sample data | Knowing the channel |
| Shared | Contract and time | `shared/src/` | Event, travel and status types for both sides; all date handling | |
| Data | PostgreSQL | `db/`, `agent/checkpointer.ts` | Application tables and LangGraph checkpoints | |

Channel integrations at a glance:

| | Web | Telegram |
|---|---|---|
| Transport in | `POST /api/conversations/:id/messages` | `POST /webhooks/telegram` (`message` and `callback_query` updates) |
| Transport out | SSE on the same response | Bot API calls |
| Identity | Anonymous signed session cookie: `web:<session id>` | Sender of the update: `telegram:<user id>` |
| Conversations | Many per owner | One per owner (the private chat) |
| Idempotency | `clientRequestId` is the user message ID | `update_id` claimed in PostgreSQL |
| Progress | Status line with the phase label | One status message, edited per phase |
| Reply text | Streamed tokens, then the stored reply | Draft preview, then `sendMessage` |
| Flight results | Cards under the reply (`flight_results` event, travel endpoint) | A numbered list message with inline buttons |
| Native actions | Cancel button | Details, Back, Compare and Cancel buttons; `/start`, `/cancel` |
| Cancel | `POST …/runs/:runId/cancel` | Cancel button (`x:<runId>`) or `/cancel` |
| Leaving | Closing the tab does not cancel the run | Not applicable |

### 4.6 Run lifecycle and cancel

``` text
Web: Cancel button                    Telegram: Cancel button or /cancel
  │ POST …/runs/:runId/cancel           │ callback_query x:<runId>  |  message "/cancel"
  ▼                                     ▼
Web Adapter (session owner)           Telegram Adapter (sender is the owner)
  └──────────────────┬──────────────────┘
                     ▼
Conversation Service.cancelRun(ownerId, conversationId, runId?)
  │ ownership check; run still active and not settled?
  │   no  → not_active (the reply or the error arrives as usual)
  │   yes → abort the run's signal, answer cancelled at once
  ▼
Agent runner
  │ agent.stream rejects, in a model call or in a tool call
  │ the turn is removed from the thread, the previous search restored
  ▼
Conversation Service
  │ user message → cancelled; no assistant message; one cancelled event
  ▼
Web: message marked "Cancelled",      Telegram: status message edited to
     composer free                              "Cancelled.", no reply sent
```

The outcome of a run is fixed at one synchronous point, so a cancel either wins before it or is refused after it. Details: document 01, sections 6 and 8.

### 4.7 Telegram button press

``` text
Telegram user taps an inline button
  │
  ▼
Telegram Bot API ── callback_query update ──▶ POST /webhooks/telegram
  │ validate secret + deduplicate update_id + acknowledge
  ▼
Telegram Adapter: parse the button's data (d: details, l: list, c: compare, x: cancel)
  │
  ├─ unknown data ───────────────▶ answer "This button no longer works."
  ├─ x:<runId> ──────────────────▶ cancelRun (4.6)
  ├─ search key ≠ current search ▶ answer "These results are out of date. Ask me to search again."
  ├─ d: / l: ────────────────────▶ read travel from Agent state, edit the message in place
  └─ c: ─────────────────────────▶ a normal Agent turn through handleMessage (4.3)
```

A button carries a reference to a search and a flight, never the data itself, so it works after a restart and is checked against the chat's current search when pressed. Details: document 01, section 7.5.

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
created_at  timestamptz                status           text  pending|completed|failed|cancelled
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
-   `PostgresSaver.setup()` and the application migrations run once at production startup, not per request; in development they run only through `npm run db:migrate` (7.3). The migrations are `001_init`, `002_telegram_delivery_retry` and `003_message_cancelled`, recorded in `schema_migrations`.
-   Migrations are additive or widening only (new tables, columns and indexes; a check constraint dropped and re-added wider), never dropping, renaming or deleting, so the code still running on the other environment keeps working on the shared database. A test enforces it.
-   A cancelled run leaves a `cancelled` user message and no assistant message; its turn, and a search it ran, are removed from the checkpointed thread.
-   No run state is stored: the registry of active runs lives in the process (section 9).
-   No separate memory service or custom memory infrastructure.

Trade-offs:

-   Travel context is not queryable with SQL, because it lives in checkpoint state. That is acceptable: nothing in the MVP reports on or shares travel data.
-   The UI can show the latest search only. Earlier results remain as transcript text.
-   The transcript and the checkpoints are written separately, not in one transaction. A failed run is visible as a `failed` message and is retried safely.
-   The assignment accepts in-memory storage. PostgreSQL is our choice so that context survives restarts and free-tier redeploys.

### 5.1 Connections

-   Requests use the pooled Neon connection string (`DATABASE_URL`) through a small `pg` pool with an `error` listener, because Neon drops idle connections when it scales to zero.
-   Migrations and `PostgresSaver.setup()` use the direct connection string (`DATABASE_URL_UNPOOLED`).
-   Local development and the deployed demo share one Neon branch on purpose (7.3).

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
TELEGRAM_PRODUCTION_WEBHOOK_URL=

# Web session security
SESSION_SECRET=

# Reliability
LLM_TIMEOUT_MS=30000
LLM_MAX_RETRIES=2

# Tooling, not read by the app
TELEGRAM_BOT_URL=
RENDER_API_KEY=
```

Rules:

-   Commit `.env.example`, never `.env`. Add `.env`, `.env.*.local` and `.neon` to `.gitignore`.
-   No secret is prefixed with `VITE_`; Vite exposes those to the browser.
-   Required variables are validated at backend startup with Zod. Startup fails with the names of the missing variables.
-   `TELEGRAM_WEBHOOK_SECRET` uses only letters, digits, `_` and `-`, as Telegram requires.
-   `NODE_ENV` selects the webhook: `production` always registers `${RENDER_EXTERNAL_URL}/webhooks/telegram` (and requires `RENDER_EXTERNAL_URL`); `development` registers `TELEGRAM_WEBHOOK_URL` (the local tunnel) when it is set, and then requires `TELEGRAM_PRODUCTION_WEBHOOK_URL`, which it registers again on shutdown. Both are ignored in production. Webhooks are registered for `message` and `callback_query` updates.
-   `TELEGRAM_BOT_TOKEN` and `TELEGRAM_WEBHOOK_SECRET` have the same values locally and on Render, so either side can register production's webhook.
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
    "typecheck": "npm run typecheck -w shared && npm run typecheck -w backend && npm run typecheck -w frontend",
    "db:migrate": "npm run db:migrate -w backend",
    "webhook:status": "npm run webhook:status -w backend",
    "webhook:production": "npm run webhook:production -w backend"
  }
}
```

In development, Vite proxies `/api` to the backend so the UI never hardcodes a backend URL.

### 7.3 Local Telegram testing

Local development and production use the same bot and the same database; only the webhook differs. Telegram keeps one webhook per bot token, and whichever side registered it last receives every message:

1.  `ngrok http --url=<your-domain>.ngrok-free.dev 3000` (a fixed ngrok domain, so `TELEGRAM_WEBHOOK_URL` never changes).
2.  `npm run dev` with `NODE_ENV=development`: the server registers `TELEGRAM_WEBHOOK_URL` (`telegram_webhook_registered`). Production stops receiving Telegram messages meanwhile.
3.  Ctrl+C (SIGINT) or SIGTERM: before closing, the server registers `TELEGRAM_PRODUCTION_WEBHOOK_URL` again (`telegram_webhook_restored`). A watch-mode restart after an edit does the same, and the new process takes the webhook again. The backend runs under Node's `--watch` (with tsx as loader) rather than `tsx watch`, because `tsx watch` kills the server outright on a second signal, and Ctrl+C delivers one from the terminal and one forwarded by npm. The hand-back runs once, even on a second signal, gives up after 5 seconds and never blocks the exit; a failure is logged as `telegram_webhook_restore_failed` with the recovery command.
4.  After a crash or `kill -9` nothing is handed back: `npm run webhook:status` shows the URL Telegram uses now, and `npm run webhook:production` restores production. A Render deploy or restart also registers production again.

Because the database is shared, a development start changes nothing in it:

-   It applies no migration. It checks that none is pending (`database_checked`) and otherwise stops; `npm run db:migrate` applies them deliberately, to the shared database.
-   It does not fail runs left pending or processing (those may be production's runs in flight) and does not re-send stored Telegram replies. Production does both at its startup.
-   Messages sent while local holds the webhook are real conversations, stored in the production database.

Long polling is not used.

------------------------------------------------------------------------

## 8. Cloud deployment and publishing

### 8.1 Selected deployment

**Render Web Service + Neon PostgreSQL + Google AI Studio + Telegram Bot API.** These are our choices; the assignment only requires that the assistant is reachable during the review period.

One Node Web Service serves the built React files, the REST and SSE endpoints, and the Telegram webhook. This avoids separate frontend and backend deployments and CORS configuration. The Node service includes a static-file handler with an SPA fallback for the Vite build output.

| Setting | Value |
|---|---|
| Repository / branch | `github.com/dangold1/telegram-ai-travel-bot`, `main`; auto-deploy on every commit |
| Region / plan | Virginia (Neon is in `us-east-1`) / Free |
| Node.js | From `engines` in `package.json` (`>=22.18 <25`): the backend imports the shared package as TypeScript source, which needs Node's built-in type stripping |
| Build command | `npm ci --include=dev && npm run build` |
| Start command | `npm start` |
| Health check path | `/healthz` |
| Pull request previews | Off (a preview would register the bot's webhook) |
| Environment | Every variable in section 6 except `PORT`, `TELEGRAM_WEBHOOK_URL` and `TELEGRAM_PRODUCTION_WEBHOOK_URL`, with `NODE_ENV=production` |

The two webhook URL variables are for local development only. On Render the server always registers `${RENDER_EXTERNAL_URL}/webhooks/telegram`, the public URL Render gives every web service, so every deploy and restart takes the webhook back for production.

### 8.2 Deployment steps

Deployment is scripted, with no Dashboard steps:

1.  Push the reviewed code to GitHub.
2.  Check the Render workspace and existing services through the Render MCP server.
3.  Create the Web Service with the settings above and its complete environment in one Render API call (`POST /v1/services`), from a local script that reads the values from the local `.env` with `RENDER_API_KEY` and generates new `TELEGRAM_WEBHOOK_SECRET` and `SESSION_SECRET` values. Secret values are never printed or passed through the coding assistant.
4.  Follow the first deploy and its logs through the Render MCP server; verify `/healthz`.
5.  Confirm that the server registered the Telegram webhook (Telegram `getWebhookInfo` shows the Render URL and no error).
6.  Run the reference scenario in the Web chat and in Telegram.
7.  Later pushes to `main` deploy automatically. A single variable is changed with `PUT /v1/services/{id}/env-vars/{key}`, which leaves the others untouched.
8.  Keep the demo URL and the bot available during the review period. A local run with a tunnel takes the bot until it stops (7.3); check with `npm run webhook:status` afterwards.

### 8.3 Deployment availability

A free hosting plan may sleep and Neon scales to zero when idle, so the first request after a pause is slower. Test the real deployment after a period of inactivity. If availability during review matters, use a plan that does not sleep.

### 8.4 Telegram webhook

-   URL: `https://<public-host>/webhooks/telegram`.
-   Registered with `allowed_updates: ["message", "callback_query"]`: text messages and presses of inline buttons. Telegram `getWebhookInfo` lists both.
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
| Progress | Three phases derived in the Conversation Service, the same for both channels; a phase names an activity, never reasoning |
| Cancellation | By run ID through `cancelRun` only. The outcome is fixed at one synchronous point, so an acknowledged cancel is never followed by a reply; repeated cancels are harmless; a late cancel answers `not_active` |
| Cancelled turn | Removed from the Agent's thread and the previous search restored; the user message is stored as `cancelled` |
| Disconnect | Closing the Web tab never cancels a run; the reply is stored and shown on reopening |
| Telegram status and buttons | Best effort, each call within its own 5 s deadline, never retried, so a rate limit cannot hold the reply |
| Stale or duplicate button | Answered with a short notice; never runs the Agent twice and never throws |
| Database failure | Startup fails clearly; requests get 503; a failed run is retryable |

### Scaling path

Start with one backend instance. The per-conversation lock, the in-flight request set and the run registry behind Cancel are process-local, so a second instance needs them moved to PostgreSQL-backed coordination or a durable queue first. No Redis or distributed queue before a measured need. The options, with a recommendation for each, are in `docs/04-next-decisions.md` (decisions 8 and 16).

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

A short section titled `What I would improve with more time`, for example: cross-channel account linking and handoff, handling a new message during a run, confirmation flow for a real booking action, a real flight-data provider, durable background jobs, Agent evaluations. `docs/04-next-decisions.md` lists these and the open fixes as decisions, each with its options and a recommendation.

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

### Phase 11 --- Channel Interactions & Run Control

-   **Goal:** The two nice-to-haves "Channel-native interactions" and "Progress and control" (11.2).
-   **Scope:** `progress` and `cancelled` events, the run registry and `cancelRun`, the abort signal through the Agent and the tool, rollback of a cancelled turn, the `cancelled` message status (migration 003), the Web cancel route, Cancel button and phase labels, the Telegram status message, flight list with inline buttons, callback-query handler and `/cancel`.
-   **Files and components:** `shared/src/contract.ts`, `agent/agent.ts`, `agent/errors.ts`, `agent/tools/searchFlights.ts`, `conversations/conversation.service.ts`, `channels/web.routes.ts`, `channels/telegram.webhook.ts`, `channels/telegram.render.ts`, `db/migrations/index.ts`, `server.ts`; `useChatStream`, `MessageComposer`, `MessageBubble`, `TypingIndicator`, `ChatPage`, `api/client.ts`.
-   **Dependencies:** Phases 5 to 9.
-   **Status:** implemented. Backend tests cover the runner, the service and the Web route. The Telegram interactions and the Web UI changes have no tests yet, and the check in a browser and in a real Telegram chat is manual (`docs/04-next-decisions.md`, decision 1).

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
