# Navan Travel Assistant Implementation Plan

> **For agentic workers:** Execute natively in the main session (superpowers:executing-plans), task by task, then one fresh read-only reviewer over the whole change. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the conversational Travel Assistant from the three refined specs: one Hono backend with a Gemini agent and a `search_flights` tool, reachable from a React chat and a Telegram bot, persisted on Neon, deployed on Render.

**Architecture:** Two thin channel adapters call one `ConversationService`, which owns ownership checks, the `messages` transcript, safe retry and one-run-per-conversation, and delegates to one `AgentRunner` (LangChain `createAgent` on LangGraph). Travel context and the latest flight results live in the agent's checkpointed state as one `travel` value; the application database holds only conversations, messages and Telegram update ids.

**Tech Stack:** Node 22, TypeScript 7 (ESM, `nodenext`), npm workspaces, Hono 4, `@hono/node-server` 2, `langchain` 1.6, `@langchain/core` 1.5, `@langchain/google` 0.2, `@langchain/langgraph` 1.7, `@langchain/langgraph-checkpoint-postgres` 1.2, `pg` 8, `zod` 4, `grammy` 1.48, Vitest 5, PGlite (tests only), Neon CLI 9. Frontend: React 19, Vite 8, Tailwind 4, React Testing Library 16, jsdom.

**Spec:** `docs/01-backend-agent-spec.md` (backend, agent, API contract), `docs/02-frontend-spec.md` (UI, types, hooks), `docs/03-architecture-stack-delivery.md` (stack, env, deployment, roadmap in section 12). Phases below are the roadmap's ten phases.

## Global Constraints

- Application tables are `conversations`, `messages`, `processed_telegram_updates` only. No travel tables.
- One tool, `search_flights`. `createAgent` only; no custom `StateGraph`, no second agent.
- Adapters hold no prompts, tool logic or business rules. `ownerId` and `thread_id` are always server-derived.
- `GEMINI_MODEL` is configuration. `ChatGoogle` is imported from `@langchain/google/node`.
- Only the new user message is sent to the agent, with the conversation's `thread_id`. The human message id equals the `messages` row id.
- The assistant never invents flight data and never claims a booking; replies are plain text.
- Events, responses and logs never carry stack traces, raw tool arguments, secrets or message content.
- Migrations and `PostgresSaver.setup()` run once at startup over `DATABASE_URL_UNPOOLED`; requests use `DATABASE_URL`.
- Relative imports use `.js` extensions in the backend. One `@langchain/core` and one `zod` version in the lockfile.
- No Redis, queues, RAG, vector database, or MCP in the product.
- The per-conversation lock, the in-flight guard, the rate limit and Telegram background processing are process-local by design. They are documented single-instance limitations (doc 01 section 9.5, README); no infrastructure is added to solve them.

## Execution rules (CLAUDE.md overrides the skills)

- **No commits, no staging, no worktree.** The skills' commit steps and commit-based ledger are dropped. Work stays uncommitted in the current working tree; progress is tracked by this file's checkboxes and todos.
- Git baseline snapshot (`refs/claude/baseline`) before the first edit. All writes with native Edit/Write.
- Per task: write the test file (red), run it and see it fail, write the implementation (green), run it and see it pass. Each task ends with `npm test -w <workspace>` green.
- Core first. The core path is Phases 1 to 7 plus the failure handling and tests of Phase 9. A problem in an enhancement (progressive streaming, repeated Telegram typing, the rate limit) is ruled, reported and left behind; it never holds up the working Web and Telegram path.
- Phases 1 to 9 run without check-ins. Planned pauses: Task 3 (Neon browser sign-in), Task 10 (you send the bot a Telegram message), and **Phase 10 starts only after you review, commit and push**.

## Rulings made while planning

- `shadcn/ui` is not installed. Doc 02 lists it as selective, and plain Tailwind covers every component here.
- `middleware/rate-limit.ts` is created in Phase 9, where the roadmap scopes rate limiting, although the Phase 6 file list names it.
- A `clientRequestId` that already exists in another conversation returns a failed result (`agent_error`, not retryable, `This request ID was already used. Please send your message again.`) with no run and no write.
- The reply to a user message is the message immediately after it in the same conversation, when that is an assistant message. This holds because the conversation lock covers the user-message insert through the assistant insert, and because a retried message moves to the end of the transcript.
- The sample dataset has three fully connected cities (Tel Aviv, London, New York), 16 rows. Every pair of supported cities has flights, so `unsupported_route` still means an unknown city.
- A search date is rejected as past only when it is before yesterday in UTC, so a traveler west of UTC can search for their local today.
- Unhandled errors on `/api` routes return 503 `service_unavailable`: validation and not-found are handled explicitly, so what remains is infrastructure failure.
- The Neon org and project ids are not written in this public repository. They are in `.neon` after Task 3 and in the Neon console.
- `.env` is the one file not edited with Edit/Write. It is git-ignored and holds secrets, so the two generated secrets are written by one shell command that prints nothing, and its values never pass through the conversation.
- `created_at` columns default to `clock_timestamp()`, so two rows written in quick succession still order correctly.
- Frontend test 12 (narrow viewport) is a browser check, because jsdom does not lay out pages.

## Review Focus

Inputs the specs imply but do not list as tests, most likely first. Each has a test in the owning task.

1. A non-UUID conversation id in the URL returns 404, not a database cast error. (Task 8)
2. A Telegram photo, sticker or voice message, or any group message, gets one clear text reply and no agent run. (Task 9)
3. An assistant reply longer than 4096 characters reaches Telegram as several messages. (Task 9)
4. The model returns empty text: the user gets a retryable error, never an empty bubble. (Tasks 4, 7)
5. A city typed in another case or as an airport code (`lhr`, `TEL AVIV`), and a departure of "today" near midnight UTC, still search correctly. (Task 5)

## File Structure

```text
package.json  .gitignore  .env.example  neon.ts  README.md
backend/
  package.json  tsconfig.json  tsconfig.build.json
  src/
    server.ts  app.ts
    config/env.ts                     observability/logger.ts
    db/pool.ts  db/migrate.ts  db/migrations/index.ts
    conversations/conversation.repository.ts  message.repository.ts  conversation.service.ts
    agent/model.ts  prompt.ts  checkpointer.ts  errors.ts  travel.ts  agent.ts
    agent/tools/sampleFlights.ts  searchFlights.ts
    channels/web.routes.ts  telegram.webhook.ts  telegram.updates.ts
    middleware/web-session.ts  rate-limit.ts
  tests/  helpers.ts  env  db  agent  flightSearch  travelAgent  service  web  telegram  (.test.ts)
frontend/
  package.json  tsconfig.json  vite.config.ts  index.html
  src/
    main.tsx  index.css  test-setup.ts
    types/chat.ts  types/travel.ts
    api/sse.ts  api/client.ts
    lib/flights.ts
    hooks/useConversation.ts  useChatStream.ts  useTravel.ts
    pages/ChatPage.tsx
    components/ChatHeader  TravelContextSummary  MessageList  MessageBubble  StreamingMessage
               TypingIndicator  FlightResults  FlightCard  MessageComposer  ErrorBanner  (.tsx)
    (tests next to the files they cover, *.test.ts / *.test.tsx)
```

---

## Phase 1: Project Foundation

### Task 1: Workspaces, configuration, env and logger

**Files:** Create root `package.json`, `.env.example`; modify `.gitignore` (tracked, already ignores `.env`); `backend/package.json`, `tsconfig.json`, `tsconfig.build.json`, `src/config/env.ts`, `src/observability/logger.ts`, `tests/env.test.ts`; `frontend/package.json`, `tsconfig.json`, `vite.config.ts`, `index.html`, `src/main.tsx`, `src/index.css`, `src/test-setup.ts`, `src/pages/ChatPage.tsx`, `src/pages/ChatPage.test.tsx`. Modify `.env`. Delete `.env-example`.

**Interfaces (produces):**
- `loadEnv(source?: NodeJS.ProcessEnv): Env`. Throws one `Error` naming every invalid variable, never a value.
- `Env`: `NODE_ENV` (`development|test|production`, default `development`), `PORT` (int, default 3000), `LOG_LEVEL` (`debug|info|warn|error`, default `info`), `DATABASE_URL`, `GOOGLE_API_KEY`, `GEMINI_MODEL`, `TELEGRAM_BOT_TOKEN` (required, non-empty), `DATABASE_URL_UNPOOLED` (optional), `TELEGRAM_WEBHOOK_SECRET` (`/^[A-Za-z0-9_-]{1,256}$/`), `TELEGRAM_WEBHOOK_URL` (optional `https://` URL; empty string means unset), `SESSION_SECRET` (min 32 chars), `LLM_TIMEOUT_MS` (default 30000), `LLM_MAX_RETRIES` (0 to 5, default 2).
- `createLogger(level: Env["LOG_LEVEL"], write?: (line: string) => void): Logger` with `debug|info|warn|error(event: string, fields?: Record<string, unknown>)`, one JSON line `{level,time,event,...fields}`. `errorFields(err: unknown): { name: string; message: string; statusCode?: number }`.

- [ ] **Step 1: Baseline.** Run the baseline snapshot command from CLAUDE.md.
- [ ] **Step 2: Root.** `.gitignore`: `node_modules/`, `dist/`, `.env`, `.env.local`, `.env.*.local`, `.neon`, `.DS_Store`, `.superpowers/`. Root `package.json`: `private`, `"type": "module"`, `"engines": {"node": ">=22.12"}`, `"workspaces": ["backend", "frontend"]`, scripts exactly as doc 03 section 7.2; dev dependency `concurrently`.
- [ ] **Step 3: Backend scaffold.** Scripts: `dev` = `tsx watch --env-file-if-exists=../.env src/server.ts`, `build` = `tsc -p tsconfig.build.json`, `start` = `node --env-file-if-exists=../.env dist/server.js`, `test` = `vitest run`, `typecheck` = `tsc --noEmit`. `tsconfig.json`: `module`/`moduleResolution` `nodenext`, `target` `es2023`, `strict`, includes `src` and `tests`; `tsconfig.build.json` extends it with `rootDir: src`, `outDir: dist`, `include: ["src"]`. Install the dependency lists from doc 01 section 2.1 with `-w backend`.
- [ ] **Step 4: Frontend scaffold.** Dependencies `react`, `react-dom`; dev `vite`, `@vitejs/plugin-react`, `tailwindcss`, `@tailwindcss/vite`, `typescript`, `vitest`, `jsdom`, `@testing-library/react`, `@testing-library/user-event`, `@testing-library/jest-dom`, `@types/react`, `@types/react-dom`. Scripts: `dev` = `vite`, `build` = `vite build`, `test` = `vitest run`, `typecheck` = `tsc --noEmit`. `vite.config.ts`: react and tailwind plugins, `server.proxy` `/api` to `http://localhost:3000`, `test: { environment: "jsdom", setupFiles: "./src/test-setup.ts" }`. `tsconfig.json`: `moduleResolution: "bundler"`, `jsx: "react-jsx"`, `strict`. `index.css`: `@import "tailwindcss";`. `ChatPage` renders a heading `Travel Assistant`.
- [ ] **Step 5: Lockfile check.** `npm ls @langchain/core zod` shows one version of each; the installed majors match the Tech Stack line. A mismatch is reported, not silently accepted.
- [ ] **Step 6: Env files.** In `.env`, with one `node -e` command that prints only the key names it changed: fill the empty `SESSION_SECRET` and `TELEGRAM_WEBHOOK_SECRET` (each 32 random bytes as hex), add `LLM_TIMEOUT_MS=30000`, `LLM_MAX_RETRIES=2`; leave every other key as is. Write `.env.example` as doc 03 section 6, then a `# Tooling, not read by the app` block with `TELEGRAM_BOT_URL` and `RENDER_API_KEY`. Delete `.env-example`.
- [ ] **Step 7: Tests (red).**
  - `env.test.ts`: defaults (`PORT === 3000`, `LLM_MAX_RETRIES === 2`, `LLM_TIMEOUT_MS === 30000`); missing `DATABASE_URL` and `GOOGLE_API_KEY` throws with both names in the message; `TELEGRAM_WEBHOOK_SECRET: "abc/def+="` throws and the message does not contain `abc/def+=`; `SESSION_SECRET` of 31 chars throws; `TELEGRAM_WEBHOOK_URL: ""` gives `undefined` and `"http://x"` throws; `createLogger("warn", write)` writes nothing for `info` and one parseable line `{level:"error", event:"e", a:1}` for `error("e", {a: 1})`.
  - `ChatPage.test.tsx`: `screen.getByRole("heading", { name: "Travel Assistant" })` exists.
- [ ] **Step 8: Implement; verify.** `npm run typecheck && npm test && npm run build` all pass.

## Phase 2: PostgreSQL & Conversation Persistence

### Task 2: Pool, migrations, repositories

**Files:** Create `backend/src/db/pool.ts`, `db/migrate.ts`, `db/migrations/index.ts`, `conversations/conversation.repository.ts`, `conversations/message.repository.ts`, `channels/telegram.updates.ts`, `backend/tests/helpers.ts`, `backend/tests/db.test.ts`.

**Interfaces (produces):**
- `type Db = { query<R = any>(text: string, params?: unknown[]): Promise<{ rows: R[] }> }`. Satisfied by `pg.Pool` and by the PGlite adapter. Every repository method is one statement.
- `createPool(connectionString: string, logger: Logger, max?: number): pg.Pool`: `max` default 5, `idleTimeoutMillis: 10_000`, `connectionTimeoutMillis: 10_000`, replaces `sslmode=require` with `sslmode=verify-full`, attaches `pool.on("error")` logging `db_pool_error`.
- `migrations: { id: string; statements: string[] }[]`; `migrate(db: Db): Promise<string[]>` returns the ids applied in this call, tracked in `schema_migrations`.
- `Channel = "web" | "telegram"`. `Conversation = { id; ownerId; channel; threadId; createdAt: Date; updatedAt: Date }`. `Message = { id; conversationId; role: "user" | "assistant"; content; status: "pending" | "completed" | "failed"; createdAt: Date }`.
- `createConversationRepository(db)`: `createWeb(ownerId): Promise<Conversation>`, `getOrCreateTelegram(ownerId): Promise<Conversation>`, `findOwned(id, ownerId): Promise<Conversation | null>`, `touch(id): Promise<void>`. Ids and `threadId` from `crypto.randomUUID()`.
- `createMessageRepository(db)`: `insertUser({ id, conversationId, content }): Promise<{ message: Message; created: boolean }>` (`ON CONFLICT (id) DO NOTHING`; when not created, `message` is the existing row, whatever conversation it belongs to), `insertAssistant({ conversationId, content }): Promise<Message>` (status `completed`), `setStatus(id, status)`, `claimForRetry(id): Promise<boolean>` (atomic `failed` to `pending`, and sets `created_at = clock_timestamp()` so the retried message moves to the end of the transcript), `findReplyTo(userMessageId): Promise<Message | null>` (the message immediately after it in the same conversation, only when that is an assistant message; otherwise `null`), `listByConversation(conversationId): Promise<Message[]>` (ordered `created_at, id`), `failStalePending(): Promise<number>`.
- `createTelegramUpdateRepository(db)`: `claim(updateId: number): Promise<boolean>` (insert `processing`; false on conflict), `finish(updateId, status: "completed" | "failed")`.
- `tests/helpers.ts`: `createTestDb(): Promise<Db>` (in-memory PGlite, migrated).

**Migration `001_init`:** exactly doc 01 section 5: three tables, cascade on `messages.conversation_id`, check constraints on `channel`, `role` and both `status` columns, and the four indexes of section 5.4. Every column is `not null`; `created_at` and `updated_at` default to `clock_timestamp()`.

- [ ] **Step 1: Tests (red), `db.test.ts`.**
  - `migrate` returns `["001_init"]` on a fresh database and `[]` on the second call.
  - `findOwned(conv.id, "web:other")` is `null`; with the real owner it returns the conversation.
  - `createWeb("web:a")` twice gives two conversations with different `threadId`s.
  - `getOrCreateTelegram("telegram:1")` twice returns the same `id` and `threadId`; `"telegram:2"` gets a different `threadId`.
  - `insertUser` twice with the same `id`: the second returns `created === false` and the same row; `listByConversation` has length 1.
  - `insertUser` with an id that exists in another conversation returns `created === false` and `message.conversationId` of the other conversation.
  - `claimForRetry` is `false` for `pending`, `true` once after `setStatus(id, "failed")`, then `false`.
  - `claimForRetry` moves the message after a later one: user A (failed), user B, then `claimForRetry(A.id)` gives `listByConversation` order B, A.
  - `findReplyTo(user.id)` returns the assistant message inserted after it, `null` when none exists, and `null` when the next message is another user message.
  - `failStalePending()` returns 1 with one pending user message, which is then `failed`.
  - `claim(7)` is `true`, then `false`.
- [ ] **Step 2: Implement; run `npm test -w backend`.** Expected: pass.

### Task 3: Neon link, checkpointer, health endpoint, bootstrap

**Files:** Create `backend/src/agent/checkpointer.ts`, `backend/src/app.ts`, `backend/src/server.ts`, `backend/tests/web.test.ts`. Created by the CLI: `neon.ts`, `.neon`.

**Interfaces (produces):**
- `createCheckpointer(pool: pg.Pool): PostgresSaver`; `setupCheckpointer(pool: pg.Pool): Promise<void>`.
- `createApp(deps: { db: Db; logger: Logger }): Hono` with `GET /healthz`: `select 1` gives 200 `{ status: "ok" }`, a failing query gives 503 `{ status: "unavailable" }`. Later tasks extend `deps`.
- `server.ts` bootstrap order: `loadEnv`, logger; a one-connection pool on `DATABASE_URL_UNPOOLED ?? DATABASE_URL` runs `migrate` then `setupCheckpointer`, then ends; runtime pool on `DATABASE_URL`; `failStalePending()`; `serve` on `PORT`; log `server_started`. Any startup error logs `startup_failed` and exits 1. `SIGTERM`/`SIGINT` close the server and end the pool.

- [ ] **Step 1: Neon CLI.** `npm i -g neon@latest` (fallback `npx neon@latest`), `neon login` (I tell you to finish the browser sign-in; if the shell cannot start it, I ask you to run it). Then `neon init -y --org-id <ORG_ID> --project-id <PROJECT_ID> --branch production --services postgres` and `neon deploy`. Expected: `.neon`, `neon.ts`, `@neon/config` and `@neon/env` in the root `package.json`, and `cut -d= -f1 .env` lists `DATABASE_URL` and a non-empty `DATABASE_URL_UNPOOLED`. The Neon plugin that `init` installs into Claude Code at user scope is expected and left alone.
- [ ] **Step 2: Tests (red), `web.test.ts`.** `/healthz` returns 200 `{status:"ok"}` on `createTestDb()`; with a `Db` whose `query` rejects it returns 503 `{status:"unavailable"}`.
- [ ] **Step 3: Implement the three files; run the tests.** Expected: pass.
- [ ] **Step 4: Neon smoke.** `npm run build -w backend && npm start -w backend`. Expected log: migration `001_init` applied, `server_started`; `curl localhost:3000/healthz` returns `{"status":"ok"}`; a second start applies no migration; a one-off read-only query lists `conversations`, `messages`, `processed_telegram_updates`, `schema_migrations`, `checkpoints`, `checkpoint_blobs`, `checkpoint_writes`.

## Phase 3: Agent Runtime

### Task 4: Model, prompt, errors, agent runner

**Files:** Create `backend/src/agent/model.ts`, `prompt.ts`, `errors.ts`, `agent.ts`, `backend/tests/agent.test.ts`.

**Interfaces (produces):**
- `createModel(env: Pick<Env, "GEMINI_MODEL" | "GOOGLE_API_KEY">)`: `new ChatGoogle({ model, apiKey, temperature: 0.2, maxRetries: 0 })`.
- `travelAssistantPrompt(now: Date): string`: the exact text of doc 01 section 4.5, with `{weekday}` and `{date}` (`YYYY-MM-DD`) filled from `now` in UTC.
- `isTransientLlmError(err: unknown): boolean`: true for `statusCode ?? status` in `408, 429, 500, 502, 503, 504` and for network errors (`fetch failed`, `ECONNRESET`, `ETIMEDOUT`). When `err.headers["retry-after"]` is a number of seconds, it also sets `err.retryAfterMs` (capped at 60000).
- `type AgentFailure = { code: "llm_unavailable" | "agent_error"; message: string; retryable: boolean }`; `classifyAgentError(err: unknown): AgentFailure`. `llm_unavailable` (retryable, `The assistant is temporarily unavailable. Please try again in a moment.`) for transient errors, quota messages and `TimeoutError`/`AbortError`; otherwise `agent_error` (retryable, `Something went wrong while answering. Please try again.`).
- `type RunEvent = { type: "tool_started" | "tool_completed"; tool: string } | { type: "token"; delta: string }` (Task 6 adds `flight_results`).
- `type AgentRunner = { run(input: { threadId: string; messageId: string; text: string }, onEvent?: (e: RunEvent) => void): Promise<{ text: string }> }` (Task 6 adds `getTravel`).
- `createAgentRunner(deps: { model; checkpointer: BaseCheckpointSaver; tools?: StructuredToolInterface[]; timeoutMs: number; maxRetries: number; retryInitialDelayMs?: number; now?: () => Date }): AgentRunner`.

**Decisions:** `createAgent({ model, tools: deps.tools ?? [], checkpointer, middleware: [dynamicSystemPromptMiddleware(() => travelAssistantPrompt(now()))] })`, built once. `run` calls `agent.invoke({ messages: [new HumanMessage({ content: text, id: messageId })] }, { configurable: { thread_id: threadId }, signal: AbortSignal.timeout(timeoutMs) })` and returns `.text` of the last message. Empty text throws. No events are emitted yet; `maxRetries` is stored for Task 15.

- [ ] **Step 1: Tests (red).** `fakeModel()` from `langchain`, `MemorySaver` from `@langchain/langgraph`.
  - One turn resolves `{ text: "Hello" }` for `.respond(new AIMessage("Hello"))`.
  - Follow-up context: two `run` calls on one `threadId`; the second model call's input includes the first user text and the first reply.
  - Thread isolation: a `run` on another `threadId` has model input without the first thread's text.
  - The system message of the model input contains `Navan Travel Assistant` and the injected date for `now: () => new Date("2026-12-02T10:00:00Z")` (`Wednesday, 2026-12-02`).
  - Retry in thread state: a failing run (`statusCode: 400`) then a second `run` with the same `messageId` succeeds, and the successful call's input holds exactly one human message.
  - Empty response (Review Focus 4): `.respond(new AIMessage(""))` rejects and classifies `agent_error`.
  - `isTransientLlmError({ statusCode: 429, headers: { "retry-after": "3" } })` is `true` and sets `retryAfterMs === 3000`; `{ statusCode: 401 }` is `false`.
  - `classifyAgentError(new DOMException("t", "TimeoutError")).code === "llm_unavailable"`; `classifyAgentError({ statusCode: 400 }).code === "agent_error"`.
- [ ] **Step 2: Implement; run the test file.** Expected: pass.
- [ ] **Step 3: Real Gemini turn.** A one-off `tsx --env-file=.env -e` snippet builds the runner with `createModel` and `createCheckpointer(createPool(...))` and runs two turns on one thread ("My name is Dan." then "What is my name?"). Expected: the second reply contains `Dan`, and `checkpoints` has rows for that thread. If `GEMINI_MODEL` is rejected, list the key's models (`GET https://generativelanguage.googleapis.com/v1beta/models`, header `x-goog-api-key`) and report which ids support `generateContent`.

## Phase 4: Travel Assistant & Flight Tool

### Task 5: Travel types, sample data, search rules

**Files:** Create `backend/src/agent/travel.ts`, `agent/tools/sampleFlights.ts`, `backend/tests/flightSearch.test.ts`.

**Interfaces (produces):**
- `travel.ts`: Zod schemas `travelContextSchema`, `flightOptionSchema`, `travelSnapshotSchema`, `searchFlightsSchema` and inferred types `TravelContext`, `FlightOption`, `TravelSnapshot`, `SearchFlightsInput`, exactly as doc 01 sections 4.3 and 4.4.
- `type InvalidSearch = { error: "invalid_search"; reason: "same_city" | "invalid_date" | "date_in_past" | "date_too_far" | "return_before_departure"; message: string }`.
- `sampleFlights.ts`: `CITIES: { city: string; code: string }[]` (Tel Aviv TLV, London LHR, New York JFK); `sampleFlights: FlightTemplate[]` with `FlightTemplate = { airline; flightNumber; originCode; destinationCode; departure: string; arrival: string; arrivalDayOffset: 0 | 1; durationMinutes: number; stops: number; price: number }`; 16 rows: the 5 fixed Tel Aviv to London rows below, 3 London to Tel Aviv, and 2 for each of Tel Aviv to New York, New York to Tel Aviv, London to New York, New York to London. `LY001` Tel Aviv to New York departs 23:30 and arrives 04:45 the next day (`arrivalDayOffset: 1`).
- `runFlightSearch(input: SearchFlightsInput, now: Date): TravelSnapshot | InvalidSearch`.

**Fixed rows (Tel Aviv to London), used by tests and the demo:** `W64452` Wizz Air 06:00 to 12:10, 490 min, 1 stop, $310; `LY315` El Al 08:10 to 11:40, 330 min, direct, $420; `BA164` British Airways 16:25 to 19:50, 325 min, direct, $480; `VS454` Virgin Atlantic 13:00 to 16:35, 335 min, direct, $560; `LH687` Lufthansa 05:30 to 10:45, 435 min, 1 stop, $620.

**Rules:** cities match by name or code, case-insensitive, trimmed; unknown city gives `status: "unsupported_route"` with `supportedCities`; same city gives `same_city`. A date must be a real calendar date (`invalid_date`), not before yesterday UTC (`date_in_past`), at most 365 days after today UTC (`date_too_far`); `returnDate` before `departureDate` gives `return_before_departure`. Filters: `price <= maxBudget`, `stops <= maxStops`. Sort by price ascending, keep 5 per direction. `inbound` is the reverse route on `returnDate`, else `[]`. Nothing after filtering gives `status: "no_results"` with `cheapestAvailablePrice` = the lowest unfiltered outbound price. `FlightOption.id` is `<flightNumber>-<date>`; times are `<date>T<HH:MM>` with the arrival date advanced by `arrivalDayOffset`. `context` echoes the normalized city names. `searchedAt` is `now.toISOString()`.

- [ ] **Step 1: Tests (red).** `now = new Date("2026-12-02T10:00:00Z")`, `base = { origin: "Tel Aviv", destination: "London", departureDate: "2026-12-07", currency: "USD" }`.
  - `{...base, maxBudget: 500, maxStops: 0}`: `status === "ok"`, outbound flight numbers `["LY315", "BA164"]`, `inbound` is `[]`.
  - `{...base, maxBudget: 600, maxStops: 0}`: outbound `["LY315", "BA164", "VS454"]`.
  - `base` alone: 5 options, first `W64452`, prices ascending; `outbound[1]` has `id: "LY315-2026-12-07"`, `departureTime: "2026-12-07T08:10"`, `arrivalTime: "2026-12-07T11:40"`, `durationMinutes: 330`, `origin: { city: "Tel Aviv", code: "TLV" }`.
  - Review Focus 5: `origin: "tlv", destination: " LONDON "` gives the same outbound as `base` and `context.origin === "Tel Aviv"`.
  - `{...base, returnDate: "2026-12-10"}`: `inbound.length >= 2`, every inbound has `origin.city === "London"` and an id ending `-2026-12-10`.
  - `{...base, maxBudget: 100}`: `status === "no_results"`, `outbound` is `[]`, `cheapestAvailablePrice === 310`.
  - `destination: "Tokyo"` and `destination: "Paris"`: `status === "unsupported_route"`, `supportedCities` equals `["Tel Aviv", "London", "New York"]`.
  - `destination: "New York"`: the `LY001` option has `departureTime: "2026-12-07T23:30"` and `arrivalTime: "2026-12-08T04:45"`.
  - `destination: "Tel Aviv"`: `reason === "same_city"`. `departureDate: "2026-02-30"`: `invalid_date`. `"2026-11-30"`: `date_in_past`. `"2028-01-01"`: `date_too_far`. `returnDate: "2026-12-06"`: `return_before_departure`.
  - Review Focus 5: `departureDate: "2026-12-01"` (yesterday UTC) returns `status === "ok"`.
  - Each of the 6 directed pairs returns at least 2 options with no filters.
  - `searchFlightsSchema.safeParse({...base, maxBudget: -1}).success === false`; a missing `departureDate` fails.
- [ ] **Step 2: Implement; run the test file.** Expected: pass.

### Task 6: `search_flights` tool, travel state, reference scenario

**Files:** Create `backend/src/agent/tools/searchFlights.ts`, `backend/tests/travelAgent.test.ts`. Modify `backend/src/agent/agent.ts`.

**Interfaces (consumes):** Task 4 runner, Task 5 `runFlightSearch`, schemas and types.

**Interfaces (produces):**
- `createSearchFlightsTool(now?: () => Date)`: tool `search_flights` with `searchFlightsSchema`. An `InvalidSearch` is returned as `JSON.stringify(result)`. A `TravelSnapshot` is returned as a LangGraph `Command` updating `travel` and appending a `ToolMessage` whose content is `JSON.stringify(snapshot)`.
- `RunEvent` gains `{ type: "flight_results"; travel: TravelSnapshot }`.
- `AgentRunner` gains `getTravel(threadId: string): Promise<TravelSnapshot | null>`, read from `agent.graph.getState({ configurable: { thread_id } })`.
- `errors.ts` gains `safeToolError(logger?: Logger)`: returns the `onError` handler `(err, req) => string`. It logs `tool_failed` with the tool name and `errorFields(err)`, and returns `JSON.stringify({ error: "tool_failed", tool: req.toolCall.name, message: "The search could not be completed." })`.
- `createAgentRunner`: deps gain `logger?: Logger`; default `tools` becomes `[createSearchFlightsTool(now)]`; `createAgent` gets `stateSchema: z.object({ travel: travelSnapshotSchema.optional() })` and, after the prompt middleware, `toolErrorMiddleware({ onError: safeToolError(logger) })`.

- [ ] **Step 1: Confirm the tool-call id accessor.** Read the runtime construction in `node_modules/langchain/dist/agents/nodes/ToolNode.js` and use the property the installed version passes to the tool function for the current tool call id.
- [ ] **Step 2: Tests (red).** `fakeModel`, `MemorySaver`, `now` fixed at `2026-12-02T10:00:00Z`; tool-call turns scripted with `new AIMessage({ content: "", tool_calls: [...] })`.
  - Reference scenario on one thread:
    - Turn 1 scripts a text reply `What's your maximum budget?`. No tool message exists and `getTravel` is `null`.
    - Turn 2 scripts a `search_flights` call with `{ origin: "Tel Aviv", destination: "London", departureDate: "2026-12-07", maxBudget: 500, maxStops: 0 }`, then a text reply. The model input of the final call contains a tool message naming `LY315` and `BA164`; `getTravel` has `context.maxBudget === 500` and outbound `["LY315", "BA164"]`.
    - Turn 3 scripts the same call with `maxBudget: 600`, then a text reply. The first model call of turn 3 received the turn-1 user text and the turn-2 tool result; `getTravel` has `context.maxBudget === 600`, `context.destination === "London"` and outbound `["LY315", "BA164", "VS454"]`.
  - Another thread's `getTravel` is `null`.
  - Invalid search: a call with `departureDate: "2026-11-30"` puts a tool message containing `date_in_past` in the next model input, and `travel` is unchanged from before.
  - Invalid arguments: a call without `destination` does not throw the run; the next model input has an error tool message.
  - Tool failure: with `tools: [throwingTool]` (throws `new Error("boom-secret")`), the run resolves; the next model input has the `tool_failed` JSON and no model input contains `boom-secret`.
- [ ] **Step 3: Implement; run `npm test -w backend`.** Expected: pass.
- [ ] **Step 4: Real Gemini scenario.** A one-off snippet runs the three user lines of doc 01 section 1.1 on one thread against Neon. Expected: turn 1 asks a clarifying question without inventing flights; after turn 2 `getTravel` is `ok` with only direct options at or under $500; after turn 3 `context.maxBudget === 600` with the same route and date. If the model skips the clarification or drops context, adjust the prompt text in `prompt.ts` and doc 01 section 4.5 together.

## Phase 5: Shared Conversation Service

### Task 7: `ConversationService`

**Files:** Create `backend/src/conversations/conversation.service.ts`, `backend/tests/service.test.ts`. Modify `backend/tests/helpers.ts` (add `stubRunner`).

**Interfaces (consumes):** repositories (Task 2), `AgentRunner`, `RunEvent`, `classifyAgentError`, `TravelSnapshot`, `Logger`.

**Interfaces (produces):**
- `type AgentEvent` exactly as doc 01 section 7.1.
- `class ConversationNotFoundError extends Error`.
- `type IncomingMessage = { channel: Channel; ownerId: string; conversationId: string; message: string; messageId: string }`.
- `type ProcessResult = { status: "completed"; messageId: string; content: string } | { status: "failed"; error: { code: "llm_unavailable" | "agent_error" | "in_progress"; message: string; retryable: boolean } }`.
- `createConversationService(deps: { conversations; messages; runner: AgentRunner; logger: Logger }): ConversationService` with `createWebConversation(ownerId)`, `getOrCreateTelegramConversation(ownerId)`, `getOwned(ownerId, conversationId)`, `listMessages(ownerId, conversationId)`, `getTravel(ownerId, conversationId): Promise<TravelSnapshot | null>`, `processMessage(input, onEvent?: (e: AgentEvent) => void): Promise<ProcessResult>`. The first three read methods and `getTravel` throw `ConversationNotFoundError` when the conversation is not owned.
- `tests/helpers.ts`: `stubRunner(script: Array<string | Error | ((input, onEvent?: (e: RunEvent) => void) => Promise<string>)>, travel?: TravelSnapshot | null): AgentRunner & { calls: Array<{ threadId; messageId; text }> }`. One script entry is consumed per `run`; a non-`Error` object entry (for example `{ statusCode: 429 }`) is thrown as is.

**`processMessage` decisions:**
1. Ownership, outside the lock and read only: `findOwned`, else throw `ConversationNotFoundError`; nothing is written and the runner is not called.
2. In-flight guard: a process-local `Set<messageId>`, checked and added synchronously. If the id is already queued or running, return `in_progress` (`Your previous message is still being processed.`, not retryable) at once, with no write and no run. The id is removed in a `finally`.
3. Acquire the conversation lock: a process-local promise chain (`Map<conversationId, Promise>`), entry removed when the chain drains. Different conversations do not wait on each other. Everything below happens inside the lock.
4. `insertUser({ id: messageId, ... })`. If the row existed: another conversation or an assistant row gives the "request ID was already used" failure; `completed` returns the stored reply (`findReplyTo`) and emits one `completed` event, with no run; `pending` returns `in_progress` (only reachable after a crash, before startup cleanup); `failed` continues only if `claimForRetry` wins, else `in_progress`.
5. Emit `agent_started` with a new `runId`; `runner.run({ threadId, messageId, text }, forward)`; `insertAssistant`; `setStatus(messageId, "completed")`; `touch`; emit `completed` with the assistant `messageId` and `content`.
6. On any throw in steps 4 and 5: `setStatus(messageId, "failed")` (when the row is this run's), `classifyAgentError`, emit `error`, log `agent_run_failed` (`runId`, `conversationId`, `channel`, duration, `errorFields`), return `failed`. Agent failures never reject `processMessage`.
7. Success logs `agent_run_completed`. No message content in any log.

Invariant: every completed user message is immediately followed by its own reply.

- [ ] **Step 1: Tests (red).** Real repositories on `createTestDb()`, `stubRunner`.
  - Happy path: result `completed` with `content` equal to the runner text; events are `agent_started` then `completed`; `listMessages` is a `completed` user message then a `completed` assistant message; the user message id equals `messageId`.
  - Isolation: `processMessage`, `listMessages` and `getTravel` with another `ownerId` reject with `ConversationNotFoundError`; `runner.calls.length === 0`; no message row exists.
  - Follow-up: two messages give `calls[0].threadId === calls[1].threadId === conversation.threadId`, and each call's `text` is only the new message.
  - Telegram threads: `getOrCreateTelegramConversation("telegram:1")` and `("telegram:2")` have different `threadId`s.
  - LLM failure: runner throws `{ statusCode: 429 }`; result `failed`, `code: "llm_unavailable"`, `retryable: true`; last event `error`; user message `failed`; no assistant message.
  - Retry: the same `messageId` then succeeds; exactly one user message (`completed`) and one assistant message; `calls[1].messageId === calls[0].messageId`.
  - Completed duplicate: the same `messageId` again returns `completed` with the same assistant `messageId` and `content`; `calls.length` unchanged.
  - In-flight duplicate: with the first run still awaiting, the same `messageId` returns `failed` with `code: "in_progress"`; one runner call and one user row.
  - Foreign id: a `messageId` used in another conversation returns `failed`, `retryable: false`, with no run and no new row.
  - Ordering: two messages with different ids sent without awaiting, the first run held. While it is held the transcript has only user1. After both finish it is user1, assistant1, user2, assistant2.
  - Association: after that, a duplicate of each id returns its own reply (`content` and assistant `messageId`), with no new run.
  - Retry after a later message: user1 fails, user2 completes, user1 is retried. The transcript is user2, assistant2, user1, assistant1, and duplicates of both ids return the right replies.
  - Concurrency across conversations: with conversation A's run held, a message in conversation B completes.
  - Empty model text (Review Focus 4): the runner rejects with the empty-response error; result `failed`, `code: "agent_error"`, no assistant row.
  - `getTravel` returns the stub's snapshot for the owner.
- [ ] **Step 2: Implement; run `npm test -w backend`.** Expected: pass.

## Phase 6: Web & Telegram Integration

### Task 8: Web adapter

**Files:** Create `backend/src/middleware/web-session.ts`, `channels/web.routes.ts`. Modify `backend/src/app.ts`, `backend/src/server.ts`, `backend/tests/web.test.ts`.

**Interfaces (produces):**
- `webSession(secret: string, secure: boolean)`: signed cookie `sid` (`hono/cookie`), `httpOnly`, `sameSite: "Lax"`, `path: "/"`, `maxAge: 2_592_000`. A missing or tampered cookie gets a new `crypto.randomUUID()`. Sets `c.var.ownerId = "web:" + sid`.
- `createWebRoutes(deps: { service; sessionSecret: string; secureCookies: boolean; logger }): Hono`.
- `createApp(deps: { db; logger; service; sessionSecret; secureCookies; telegramWebhook?: Handler; staticRoot?: string })`.

**Contract (doc 01 section 7.1):**
- `POST /api/conversations` returns 201 `{ id, createdAt }`.
- `GET /api/conversations/:id/messages` returns `{ conversationId, messages: [{ id, role, content, status, createdAt }] }`.
- `GET /api/conversations/:id/travel` returns `{ travel }`.
- `POST /api/conversations/:id/messages`, body `{ content: z.string().trim().min(1).max(4000), clientRequestId: z.string().uuid() }`, responds `text/event-stream`; each `AgentEvent` is written as `event: <type>`, `data: <JSON of the other fields>`. `messageId` is `clientRequestId`.
- Before the stream: 400 `invalid_request`; 404 `not_found` (`Conversation not found.`) for a conversation that is not owned, unknown, or whose `:id` is not a UUID. The route calls `service.getOwned` first.
- The stream callback catches everything and writes an `error` event with the `agent_error` copy; `streamSSE`'s `onError` argument is not used.
- `app.onError` returns 503 `{ error: { code: "service_unavailable", message: "The service is temporarily unavailable. Please try again." } }` and logs `request_failed`. A middleware logs `request` with `requestId`, method, path, status, duration.
- `server.ts` now builds model, checkpointer, runner, repositories and service, and passes `secureCookies: NODE_ENV === "production"`.

- [ ] **Step 1: Tests (red), added to `web.test.ts`.** `createApp` on `createTestDb()` with `stubRunner`, through `app.request`, replaying the `Set-Cookie` value.
  - Create returns 201 with a UUID `id` and an `HttpOnly` `sid` cookie.
  - Message stream: `content-type: text/event-stream`; `event:` lines are `agent_started`, `completed`; the `completed` data has `content` equal to the runner text and a `messageId` that `GET .../messages` returns as the assistant message.
  - Travel: `GET .../travel` returns `{ travel: null }` with a stub of `null`, and the snapshot when the stub has one.
  - Isolation: a second session gets 404 on `GET messages`, `GET travel` and `POST messages` for the first session's conversation; `runner.calls.length` unchanged.
  - Review Focus 1: all three routes with `:id` = `abc` return 404 `not_found`.
  - Validation: `content: "   "`, 4001 chars, and a missing or non-UUID `clientRequestId` each return 400 `invalid_request` with no run.
  - Failure stream: a runner throwing `{ statusCode: 503 }` ends with `event: error` and data `{"code":"llm_unavailable","message":"The assistant is temporarily unavailable. Please try again in a moment.","retryable":true}`; the body contains neither `stack` nor `503`.
  - Retry over HTTP: the same `clientRequestId` after that failure streams `completed`; history has one user message.
  - Tampered cookie: a modified `sid` gets a new session and 404 on the old conversation.
  - A `Db` that rejects makes `POST /api/conversations` return 503 `service_unavailable`.
- [ ] **Step 2: Implement; run `npm test -w backend`.** Expected: pass.

### Task 9: Telegram adapter

**Files:** Create `backend/src/channels/telegram.webhook.ts`, `backend/tests/telegram.test.ts`. Modify `backend/src/server.ts`.

**Interfaces (produces):**
- `createTelegramChannel(deps: { token: string; service; updates; logger; botInfo?: BotFullInfo; sendRetryDelaysMs?: number[]; typingIntervalMs?: number }): { bot: Bot; idle(): Promise<void> }`. `sendRetryDelaysMs` defaults to `[]` here (Task 16 changes it); `typingIntervalMs` is used from Task 14.
- `telegramWebhookHandler(bot: Bot, secretToken: string)`: `webhookCallback(bot, "hono", { secretToken })`.
- `splitForTelegram(text: string, limit?: number): string[]`: default 4096; splits at the last newline, else the last space, before the limit; no empty chunk.

**Decisions:**
- First middleware: `updates.claim(update_id)`. A duplicate stops there. A failing claim propagates, so the webhook answers 500 and Telegram redelivers.
- Group or supergroup message: reply `I only work in private chats. Message me directly to plan a trip.` Private `/start`: reply `Hi! I'm your Travel Assistant. Tell me where and when you need to fly, for example: "Tel Aviv to London next Monday".` Private non-text: reply `I can only read text messages for now. Please type your request.` None of these runs the agent; each finishes the update `completed` once its reply is sent. Any other update is finished `completed` with no reply.
- Private text: start a background task and return, so the webhook answers immediately. The task gets the conversation with `getOrCreateTelegramConversation("telegram:" + from.id)`, sends one `typing` action, then calls `processMessage` with `messageId: crypto.randomUUID()`.
- Delivery: `content` on success or `error.message` on failure, split with `splitForTelegram`, each chunk sent with plain `sendMessage` (no `parse_mode`). The update is finished `completed` when every chunk was sent, else `failed` with log `telegram_delivery_failed`. Inline replies and the background task catch their own errors.
- `server.ts`: mounts `POST /webhooks/telegram`; when `TELEGRAM_WEBHOOK_URL` is set, calls `bot.api.setWebhook(url, { secret_token, allowed_updates: ["message"] })` after `serve`, logging `telegram_webhook_failed` on error without exiting; shutdown awaits `idle()`.

- [ ] **Step 1: Tests (red).** Full `botInfo` fixture, `bot.api.config.use(transformer)` recording calls, `bot.handleUpdate(update)` then `await idle()`.
  - Round trip: a private text update gives one runner call and one `sendMessage` with the `chat_id` and the runner text, preceded by a `sendChatAction` `typing`.
  - Separate threads: users 1 and 2 give different `threadId`s; a second message from user 1 reuses user 1's.
  - Duplicate: the same `update_id` twice gives one runner call and one `sendMessage`.
  - Fast acknowledgement: with a runner that resolves only when released, `handleUpdate` resolves before the release.
  - Agent failure: a runner throwing `{ statusCode: 429 }` sends the `llm_unavailable` message text.
  - Send failure: a transformer rejecting `sendMessage` leaves the assistant message `completed` in the transcript, the update `failed`, and exactly one runner call.
  - Review Focus 2: a private photo update sends the text-only reply; a group text update sends the private-chats reply; no runner call for either.
  - Review Focus 3: a 9000-character reply gives 3 `sendMessage` calls, each at most 4096 chars, concatenating to the reply; `splitForTelegram("a".repeat(5000))` has lengths `[4096, 904]`.
  - Secret: through `createApp`, `POST /webhooks/telegram` without the `X-Telegram-Bot-Api-Secret-Token` header returns 401 and runs nothing; with it, 200.
- [ ] **Step 2: Implement; run `npm test -w backend`.** Expected: pass.

### Task 10: Milestones M1 and M2 on real services

- [ ] **Step 1: M1.** `npm run build -w backend && npm start -w backend`. With a `curl` cookie jar: create a conversation, then send the three user lines of the reference scenario with `-N`. Expected: each stream ends with `completed`; the second reply lists only direct options at or under $500 that exist in the dataset; `GET .../travel` after the third shows `maxBudget: 600` with the same route and date; `GET .../messages` shows six `completed` messages; a fresh cookie jar gets 404.
- [ ] **Step 2: M2.** `npx cloudflared tunnel --url http://localhost:3000` (fallback `brew install cloudflared`); restart with `TELEGRAM_WEBHOOK_URL=https://<tunnel>/webhooks/telegram` as an inline variable. `getWebhookInfo` shows that URL and no error. **I ask you to send the bot the reference scenario.** Expected: three replies arrive; `processed_telegram_updates` has three `completed` rows; one `telegram` conversation exists. Then `deleteWebhook`, stop the tunnel and the server.

## Phase 7: React Chat UI

### Task 11: Types, SSE parser, API client, flight helpers

**Files:** Create `frontend/src/types/chat.ts`, `types/travel.ts`, `api/sse.ts`, `api/client.ts`, `lib/flights.ts`, with `api/sse.test.ts`, `api/client.test.ts`, `lib/flights.test.ts`.

**Interfaces (produces):**
- `types/chat.ts` and `types/travel.ts`: exactly doc 02 sections 5.1 and 5.2, plus `AgentEvent` as doc 01 section 7.1.
- `parseSSE(stream: ReadableStream<Uint8Array>): AsyncGenerator<{ event: string; data: string }>`.
- `class ApiError extends Error { code: string; status: number }`.
- `createConversation(): Promise<{ id: string; createdAt: string }>`, `getMessages(id: string): Promise<ChatMessage[]>`, `getTravel(id: string): Promise<TravelSnapshot | null>`, `sendMessage(id: string, body: { content: string; clientRequestId: string }, onEvent: (e: AgentEvent) => void, signal?: AbortSignal): Promise<void>`. `sendMessage` rejects with `ApiError` when `!response.ok`, and with `ApiError("stream_closed")` when the stream ends without `completed` or `error`.
- `flightBadges(flights: FlightOption[]): Record<string, FlightBadge[]>` (empty lists when fewer than two options; ties go to the first in list order), `formatDuration(minutes: number): string` (`330` gives `5h 30m`), `formatTime(isoLocal: string): string` (`2026-12-07T08:10` gives `08:10`), `formatStops(stops: number): string` (`Direct`, `1 stop`, `2 stops`).

- [ ] **Step 1: Tests (red).**
  - `parseSSE`: two frames in one chunk yield two events; one frame split across three chunks (inside `event:`, inside `data:`, before the blank line) yields one event with intact data; a trailing partial frame yields nothing.
  - `sendMessage`: a mocked stream of `agent_started`, `completed` calls `onEvent` twice with typed objects (`{ type: "completed", messageId, content }`); a 404 JSON response rejects with `ApiError` `code === "not_found"`, `status === 404`; a stream that closes after `agent_started` rejects with `code === "stream_closed"`.
  - `getTravel` returns `null` for `{ "travel": null }`.
  - `flightBadges` for prices 420/480/560, durations 330/325/335, stops 0/0/0: `LY315` has `cheapest` and `fewest_stops`, `BA164` has `fastest`, `VS454` has none; a single option gets `[]`.
  - `formatDuration(330) === "5h 30m"`, `formatDuration(45) === "45m"`, `formatStops(0) === "Direct"`.
- [ ] **Step 2: Implement; run `npm test -w frontend`.** Expected: pass.

### Task 12: Hooks

**Files:** Create `frontend/src/hooks/useConversation.ts`, `useChatStream.ts`, `useTravel.ts`, each with a `.test.ts`.

**Interfaces (consumes):** Task 11 client and types. **Produces:** the three hook result types of doc 02 section 6, with `useChatStream(opts: { conversationId: string | null; onUserMessage: (m: ChatMessage) => void; onCompleted: (m: ChatMessage) => void; onTravel: (t: TravelSnapshot) => void })` and `useTravel(conversationId: string | null)`.

**Decisions:** `useConversation` stores the active id in `localStorage` key `travel-assistant.conversationId`; on mount it loads that conversation, and creates a new one if there is none or the load returns 404. `appendMessage` replaces a message that has the same id, which is how a user message moves from `pending` to `completed` or `failed`. `useChatStream.sendMessage` generates `clientRequestId` with `crypto.randomUUID()`, calls `onUserMessage` with a `pending` message whose id is that value, sets status `connecting`, then `streaming` on `agent_started`; on `completed` it calls `onCompleted` with the assistant message and sets `completed`; on `error` or a rejected request it sets `error` with `{ code, message, retryable }` (`stream_closed` and network failures are retryable). `retry` resends the last content with the same `clientRequestId`. The reader is aborted on unmount. In this phase `token`, tool and `flight_results` events are ignored; `ChatPage` reloads travel after `completed`.

- [ ] **Step 1: Tests (red).** `renderHook` with a mocked client module.
  - `useConversation`: with no stored id it creates one and stores it; with a stored id it loads messages in order; a 404 on load creates a new conversation; `createConversation` clears `messages`; `appendMessage` with an existing id replaces that message and keeps its position.
  - `useChatStream`: status goes `connecting`, `streaming`, `completed`; `onCompleted` receives `{ role: "assistant", content, id: messageId }`; an `error` event sets `error.retryable` from the event; `retry` calls `sendMessage` with the same `clientRequestId` and content; a second `sendMessage` while one is in flight is ignored.
  - `useTravel`: loads on mount; `setTravel` replaces the value; a change of `conversationId` resets to `null` then reloads.
- [ ] **Step 2: Implement; run `npm test -w frontend`.** Expected: pass.

### Task 13: Components, page, static serving

**Files:** Create the ten components in `frontend/src/components/` and rewrite `pages/ChatPage.tsx`, with `ChatPage.test.tsx` and `components/FlightResults.test.tsx`. Modify `backend/src/app.ts`, `backend/src/server.ts`, `backend/tests/web.test.ts`.

**Interfaces:** component props exactly as doc 02 sections 5.3 to 5.10.

**Decisions:**
- `ChatPage` wires the three hooks: `onUserMessage` and `onCompleted` append to the transcript (the user message becomes `completed` on success and `failed` on error), `onCompleted` also calls `travel.reload()`, `onTravel` calls `travel.setTravel`.
- Composer: Enter sends, Shift+Enter inserts a newline, disabled while status is `connecting` or `streaming`, send disabled for whitespace-only text; the draft is cleared on `completed` and restored on `error`.
- `TravelContextSummary` renders `Tel Aviv → London · 2026-12-07 · up to $600 · Direct`, omitting absent parts, and nothing for `null`.
- `FlightResults`: headings `Outbound` and `Return` (the second only when `inbound` is non-empty); `no_results` shows `No flights match these filters.` plus `Cheapest available: $310` when provided; `unsupported_route` shows `This route is not available.` plus the supported cities. Badge labels: `Cheapest`, `Fastest`, `Fewest stops`.
- `ErrorBanner` shows the message and a `Retry` button only when `retryable`. `ChatHeader` shows `Temporarily unavailable` after an `llm_unavailable` error, else `Online`.
- Layout is one column, max width for desktop, cards in a grid that stacks to one column under 640px. Assistant and flight text is rendered as text nodes.
- Backend: `createApp` serves `staticRoot` with `serveStatic` and falls back to `index.html` for GETs outside `/api` and `/webhooks`; `server.ts` passes `../../frontend/dist` relative to the file when it exists.

- [ ] **Step 1: Tests (red).** The client module is mocked; events are fed through its `sendMessage` mock.
  - Doc 02 section 10 tests 1, 2, 4, 5, 6, 8, 9, 10 as written there. For 5, also: the draft is back in the composer and clicking `Retry` calls `sendMessage` with the first `clientRequestId`.
  - Test 7 in this phase: after `completed`, the mocked `getTravel` snapshot renders `Tel Aviv → London` and one card per option showing `El Al`, `LY315`, `08:10`, `11:40`, `5h 30m`, `Direct`, `$420`.
  - Enter sends and Shift+Enter does not.
  - `web.test.ts`: with `staticRoot` pointing at a temp dir holding `index.html`, `GET /` and `GET /some/route` return its content and `GET /api/nope` returns 404 JSON.
- [ ] **Step 2: Implement; run `npm test`.** Expected: pass in both workspaces.
- [ ] **Step 3: Browser check.** `npm run dev`; in the browser run the reference scenario, reload the page, start a new conversation, and narrow the viewport to 375px. Expected: transcript, summary and cards survive the reload; the new conversation is empty; the layout is usable at 375px.

## Phase 8: Streaming & Agent Lifecycle

### Task 14: Progressive events end to end

**Files:** Modify `backend/src/agent/agent.ts`, `backend/tests/travelAgent.test.ts`, `backend/tests/web.test.ts`, `backend/src/channels/telegram.webhook.ts`, `backend/tests/telegram.test.ts`, `frontend/src/hooks/useChatStream.ts` and its test, `frontend/src/pages/ChatPage.test.tsx`.

**Decisions:**
- `run` switches from `invoke` to `agent.stream(input, { ..., streamMode: ["messages", "tools", "updates"] })`. Mapping: a `messages` chunk that is an `AIMessageChunk` from node `model_request` with non-empty `.text` becomes `token`; `tools` `on_tool_start` becomes `tool_started`, `on_tool_end` and `on_tool_error` become `tool_completed`; an `updates` chunk from node `tools` carrying `travel` becomes `flight_results`; the final text is `.text` of the last `model_request` update whose AI message has no tool calls. If no `token` was emitted, the final text is emitted as one `token` before returning. The service forwards all `RunEvent`s unchanged.
- Logging (doc 01 section 9.6): the service logs `tool_completed` with the tool name and its duration, and `server.ts` logs the model id in `server_started`.
- `useChatStream` appends `token` deltas to `streamingText`, sets `progress` to `{ label: "Searching flights…", tool }` on `tool_started` and clears it on `tool_completed`, calls `onTravel` on `flight_results`, and clears `streamingText` on `completed`.
- Telegram: the `typing` action repeats every `typingIntervalMs` (default 4000) until the run ends; a failed typing call is ignored.

- [ ] **Step 1: Tests (red).**
  - Runner, tool flow: events contain `tool_started`, `flight_results` (with outbound `["LY315", "BA164"]`), `tool_completed`, then `token`s whose concatenation equals the returned text. All Task 4 and Task 6 tests still pass.
  - Web: with a `stubRunner` function that emits `tool_started`, `flight_results`, `tool_completed`, `token`, the stream's `event:` lines are `agent_started`, `tool_started`, `flight_results`, `tool_completed`, `token`, `completed`; the `tool_started` data is exactly `{"tool":"search_flights"}`.
  - `useChatStream`: `streamingText` grows with two `token` events and is empty after `completed`; `progress.label === "Searching flights…"` between the tool events; `onTravel` is called with the snapshot.
  - `ChatPage` (doc 02 tests 3 and 7): token events show the partial reply before `completed`; a `flight_results` event renders the cards before `completed`; a stream with only `agent_started` and `completed` still renders the reply.
  - Telegram: with `typingIntervalMs: 5` and a runner released after 30 ms, `sendChatAction` was called more than once and none after `sendMessage`.
- [ ] **Step 2: Implement; run `npm test`.** Expected: pass.
- [ ] **Step 3: Live check.** `curl -N` on a real message shows `tool_started` and `token` events before `completed`; in the browser the reply grows while streaming and the cards appear before the text finishes.

## Phase 9: Reliability & Testing

### Task 15: LLM retries, rate limit, database failure

**Files:** Create `backend/src/middleware/rate-limit.ts`. Modify `backend/src/agent/agent.ts`, `backend/src/channels/web.routes.ts`, `backend/tests/agent.test.ts`, `backend/tests/web.test.ts`.

**Interfaces (produces):** `rateLimit(opts: { max: number; windowMs: number; now?: () => number })`: fixed window per `ownerId`, in memory; over the limit returns 429 with a `Retry-After` header and `{ error: { code: "rate_limited", message: "Too many messages. Please wait a minute and try again." } }`. Applied to `POST .../messages` at 20 per 60 s.

**Decisions:** `createAgent` middleware gains, last, `modelRetryMiddleware({ maxRetries, onFailure: "error", retryOn: isTransientLlmError, initialDelayMs: retryInitialDelayMs ?? 1000, backoffFactor: 2, jitter: true })`.

- [ ] **Step 1: Tests (red).** `retryInitialDelayMs: 1`.
  - Transient retry: `.respond(Object.assign(new Error("x"), { statusCode: 503 }))` then an answer resolves with `callCount === 2`.
  - Retry bound: three 503 errors with `maxRetries: 2` reject with `callCount === 3` and classify `llm_unavailable`.
  - Permanent error: `statusCode: 400` rejects with `callCount === 1`; `statusCode: 401` likewise.
  - Timeout: a model call that waits until its abort signal fires, with `timeoutMs: 20`, rejects and classifies `llm_unavailable` with `callCount === 1`. The waiting model is `hangingModel()` in `tests/helpers.ts`, a minimal `BaseChatModel` subclass whose `_generate` rejects when `options.signal` aborts.
  - Rate limit: the 21st POST within the window returns 429 `rate_limited`; after `now` advances past the window the next is accepted.
- [ ] **Step 2: Implement; run `npm test -w backend`.** Expected: pass.

### Task 16: Telegram delivery retries

**Files:** Modify `backend/src/channels/telegram.webhook.ts`, `backend/tests/telegram.test.ts`.

**Decisions:** `sendRetryDelaysMs` defaults to `[1000, 3000]`. Per chunk: a `GrammyError` 429 waits `parameters.retry_after` seconds (capped at 30) instead of the listed delay; other 4xx `GrammyError`s are not retried; `HttpError` and 5xx are retried. The agent is never called again for delivery.

- [ ] **Step 1: Tests (red).** `sendRetryDelaysMs: [1, 1]`.
  - Every `sendMessage` rejects with a 500 `GrammyError`: one runner call; three attempts with identical text; assistant message `completed`; update `failed`.
  - First attempt fails, second succeeds: one runner call, update `completed`.
  - A 403 `GrammyError` (bot blocked) is attempted once.
  - A 429 with `retry_after: 0` is retried and succeeds.
- [ ] **Step 2: Implement; run `npm test -w backend`.** Expected: pass.

### Task 17: Requirement audit, failure demo, final review

- [ ] **Step 1: Test matrix.** Map each of the eight backend tests of doc 01 section 11 and the twelve frontend tests of doc 02 section 10 to a named test in the suites. Any gap gets its test now.
- [ ] **Step 2: Full checks.** `npm run typecheck && npm test && npm run build`. Expected: no type errors, all tests pass, `backend/dist/server.js` and `frontend/dist/index.html` exist.
- [ ] **Step 3: Failure scenario on real services.** `npm start` serving the built UI; start once with `GEMINI_MODEL=not-a-real-model` as an inline variable. Expected in the browser: the error banner with the safe message, the draft preserved, and after restarting with the real model, `Retry` completes with one user message in the transcript. Grep the server log of the whole session: no message content, API key or cookie value appears.
- [ ] **Step 4: Fresh review.** One read-only reviewer checks the whole change against the three specs and this plan's Review Focus; its findings are applied in one pass per file, each with a failing test first, then Step 2 is rerun.
- [ ] **Step 5: Report and stop.** Files changed against `refs/claude/baseline`, command output for the checks and live scenarios, anything skipped or failing, rulings made, open risks.

## Phase 10: Deployment & Delivery (starts only after you review, commit, push and tell me to deploy)

### Task 18: README, connectors, Render, verification

**Files:** Rewrite `README.md`.

- [ ] **Step 1: README**, written for the assignment reviewers: what the assistant does and the reference scenario; how to reach the Web demo and the bot; the conversation model (Telegram private DMs, one continuous conversation per user) and why; architecture diagram and the adapter, service, agent boundaries; where state lives (transcript in `messages`, travel context in agent state); setup, scripts and environment variables; Render build, start and health-check values from doc 03 section 8.1; design decisions and trade-offs; known limitations (sample data, USD only, latest search only in the UI, process-local lock and rate limit, background Telegram work lost on a crash, no cancellation, separate Web and Telegram conversations); `What I would improve with more time`.
- [ ] **Step 2: MCP connectors (tooling).** You put a Render API key in `RENDER_API_KEY`. Neon: `neon mcp --agent claude-code --project-id <PROJECT_ID> -y` (a key pinned to this project). Render: `claude mcp add --transport http --scope local render https://mcp.render.com/mcp --header "Authorization: Bearer $(grep '^RENDER_API_KEY=' .env | cut -d= -f2-)"`. Verify: `claude mcp list` shows both `Connected`; one read-only call each (Neon: the `production` branch and its tables; Render: workspaces and services). If the tools do not load into the running session, you run `/mcp` or reload the window. The Neon connector is used read-only; any delete or reset through either connector needs your confirmation.
- [ ] **Step 3: Render service** through the Render connector: repository `main` branch, Node runtime, the build, start and health-check values from doc 03 section 8.1, free instance type, and the variables of doc 03 section 6 with `NODE_ENV=production` and `TELEGRAM_WEBHOOK_URL=https://<service>.onrender.com/webhooks/telegram`. Anything the connector cannot set is given to you as an exact dashboard field and value; if only a paid instance can be created, I stop and ask.
- [ ] **Step 4: Verify the public service.** `/healthz` returns 200; the reference scenario works in the public Web chat; `getWebhookInfo` shows the Render URL with no error; you send the bot the scenario and both replies arrive; one more message after 20 idle minutes still gets a reply.
- [ ] **Step 5:** Put the public URL and bot link in the README (uncommitted, for your review). The demo video is an assignment deliverable that you record after deployment; it blocks no task. The reference scenario and the failure demo of Task 17 Step 3 are its script.

## Open risks

- A tool returning a state update to `createAgent` was confirmed in the published package source, not run. Task 6 Step 1 and its tests settle it before anything depends on it. If it does not work, the fallback is reading the latest `search_flights` tool message from thread state, with the same `getTravel` and `flight_results` contract.
- Whether Gemini reliably asks the clarifying question and keeps context is a prompt-quality matter that scripted tests cannot prove; Task 6 Step 4 and Task 10 check it on the real model.
- Local runs and Render share the Neon `production` branch. One bot token has one webhook, so a local run with `TELEGRAM_WEBHOOK_URL` set takes it from Render.
- Free-tier Gemini quota and model ids change; `GEMINI_MODEL` is checked in Task 4 Step 3.
- This file lives in a public repository under `docs/superpowers/plans/`. Move or delete it before submission if you do not want reviewers to see it.
