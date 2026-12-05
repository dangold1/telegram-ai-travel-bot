# Navan Travel Assistant

A conversational AI assistant for planning business flights, reachable from a React Web chat and from a real Telegram bot. Both channels talk to the same backend Agent. Built for Navan's "Channels Challenge".

The assistant finds flights from natural language, asks for what is missing, searches a deterministic sample dataset through one tool, compares the options and refines a search on follow-up. It never books anything and never invents flight data.

```text
User:      I need a flight from Tel Aviv to London next Monday.
Assistant: Sure! What's your maximum budget, and do you prefer a direct flight?
User:      Up to $500, preferably direct.
Assistant: (searches, then presents the matching options)
User:      What if I increase my budget to $600?
Assistant: (keeps the route, date and stop preference, searches again with the new budget)
```

## Try it

| Channel | Where |
|---|---|
| Web chat | https://telegram-ai-travel-bot.onrender.com (Render Free: the first request after a pause takes about a minute). Locally: `npm run dev`, then http://localhost:5173 |
| Telegram | https://t.me/navan_travel_ai_assistant_bot (answered by production on Render, or by a local dev server while it holds the webhook) |

## Conversation model

- **Web:** an anonymous session in a signed cookie. A session can have many conversations; the active one is reopened after a reload.
- **Telegram:** private direct messages only. One continuous conversation per Telegram user.
- The two channels are separate: the same person has one conversation on Web and another on Telegram. Linking them is not implemented.
- Every conversation has its own Agent thread, so users and conversations are isolated from each other. Identity is always derived by the backend, never taken from the client or the model.

## What each channel does

| | Web | Telegram |
|---|---|---|
| Reply | Streamed as it is written | Draft preview while it is written, then the message |
| Flight results | Cards under the reply, with Cheapest / Fastest / Fewest stops badges | A numbered list with inline buttons |
| Native actions | | A number opens a flight's details in place; Back; Compare options |
| Progress | Status line: Thinking…, Searching flights…, Preparing your results… | One status message, edited as the phase changes |
| Cancel | Cancel button next to Send | Cancel button on the status message, or `/cancel` |
| Failure | Error banner with Retry; the text is kept | A short error message; a stored reply is delivered again later |

Closing the Web tab does not cancel a run: the reply is stored and appears when the conversation is reopened. Only an explicit Cancel stops a run, and a cancelled turn is removed from the Agent's memory.

## Architecture

```text
React Web chat (REST + SSE)          Telegram user (private DM)
          │                                   │  Telegram Bot API webhook
          ▼                                   ▼
     Web adapter                       Telegram adapter
          └──────────────┬────────────────────┘
                         ▼
               Conversation Service      ownership, transcript, one run per
                         │               conversation, progress, cancel
                         ▼
                   Agent runner          timeout, retry, fallback
                         │
                         ▼
     LangChain createAgent on LangGraph  Gemini + search_flights (sample data)
                         │
                         ▼
                Neon PostgreSQL          conversations, messages, Telegram update
                                         state, LangGraph checkpoints
```

One Node.js service (Hono) serves the Web API, the event stream, the Telegram webhook and the built Web UI. Channel adapters hold no prompt, tool or business rule; the Agent does not know which channel a message came from.

Stack: TypeScript, React 19, Vite, Tailwind CSS, Hono, LangChain `createAgent` on LangGraph, Gemini (`gemini-3.5-flash-lite`), grammY, PostgreSQL (Neon) with `PostgresSaver`, Vitest.

Documentation:

- [docs/01-backend-agent-spec.md](docs/01-backend-agent-spec.md): the Agent, the tool, the data model, the Conversation Service, both adapters, streaming, cancellation and reliability.
- [docs/02-frontend-spec.md](docs/02-frontend-spec.md): the Web chat, its components, hooks and API usage.
- [docs/03-architecture-stack-delivery.md](docs/03-architecture-stack-delivery.md): layers, data flows, persistence, environment, deployment and requirement traceability.
- [docs/04-next-decisions.md](docs/04-next-decisions.md): open fixes and optional architectural decisions, each with options and a recommendation.

## Setup

Prerequisites: Node.js 22.18 or later, a Google AI Studio API key, a Telegram bot token from BotFather, a Neon PostgreSQL project and the Neon CLI.

```bash
npm install
cp .env.example .env

# Link the Neon project and pull DATABASE_URL / DATABASE_URL_UNPOOLED into .env
neon init
neon deploy

# Fill in GOOGLE_API_KEY, GEMINI_MODEL, TELEGRAM_BOT_TOKEN,
# TELEGRAM_WEBHOOK_SECRET and SESSION_SECRET in .env

npm run dev
```

`npm run dev` starts the backend on port 3000 and the Web UI on http://localhost:5173. In development the backend does not migrate the database; it stops if a migration is pending (see below).

| Command | What it does |
|---|---|
| `npm run dev` | Backend (watch mode) and Web UI (Vite) together |
| `npm run build` | Build the Web UI and the backend |
| `npm start` | Run the built backend, which also serves the built Web UI |
| `npm test` | Backend tests, then frontend tests (no network needed) |
| `npm run typecheck` | Typecheck all three workspaces |
| `npm run db:migrate` | Apply pending migrations to the database in `.env` (the shared production database) |
| `npm run webhook:status` | Show which URL Telegram delivers the bot's messages to now, and its last error |
| `npm run webhook:production` | Hand the bot back to production (after local dev stopped without doing it) |

Every environment variable is listed in [.env.example](.env.example) and explained in [docs/03](docs/03-architecture-stack-delivery.md) section 6.

## Local development and production

The same code runs locally and on Render, with the same Telegram bot and the same Neon database. Only the webhook differs, and `NODE_ENV` selects it:

| | Local (`.env`) | Production (Render) |
|---|---|---|
| `NODE_ENV` | `development` | `production` |
| Webhook registered at start | `TELEGRAM_WEBHOOK_URL`, the ngrok tunnel (only if set) | `${RENDER_EXTERNAL_URL}/webhooks/telegram`, always (Render sets `RENDER_EXTERNAL_URL`) |
| On Ctrl+C / SIGTERM | Registers `TELEGRAM_PRODUCTION_WEBHOOK_URL` again | Nothing |
| Migrations at start | None; stops if one is pending | Applied |
| Fails runs a crash left pending, re-sends stored Telegram replies | No | Yes |
| Bot token and webhook secret | Same values as production | Source of truth |

**One webhook per bot.** Telegram delivers a bot's messages to one webhook URL only: whichever side registered last. While local dev runs with a tunnel, production receives no Telegram messages (the Web chat on Render keeps working). There is no second bot and no queue in between.

### Run Telegram locally

1. In `.env`: `NODE_ENV=development`, `TELEGRAM_WEBHOOK_URL=https://<your-domain>.ngrok-free.dev/webhooks/telegram`, `TELEGRAM_PRODUCTION_WEBHOOK_URL=https://<service>.onrender.com/webhooks/telegram`, and `TELEGRAM_BOT_TOKEN` / `TELEGRAM_WEBHOOK_SECRET` with the same values as on Render. With a different secret, production would reject every message after the hand-back.
2. Start the tunnel on your fixed ngrok domain: `ngrok http --url=<your-domain>.ngrok-free.dev 3000`.
3. `npm run dev`. The log shows `telegram_webhook_registered` with the ngrok URL; messages to the bot now reach your machine.
4. Stop with Ctrl+C. The server registers production's webhook again before it exits (`telegram_webhook_restored`). The same happens when watch mode restarts the server after an edit; the new process then takes the webhook again. The hand-back runs once even if you press Ctrl+C twice, and gives up after 5 seconds so the exit never hangs.

Without `TELEGRAM_WEBHOOK_URL`, local dev leaves the webhook alone and production keeps the bot.

**If local dev did not hand the bot back** (crash, `kill -9`, closed terminal, no network at exit, or `telegram_webhook_restore_failed` in the log):

```bash
npm run webhook:status       # which URL Telegram uses now
npm run webhook:production   # register production's webhook again
```

A Render deploy or restart also registers production again.

### One database for both

Local development writes real conversations to the production database. To keep it safe:

- Local startup applies no migration. If one is pending it stops with `Pending database migrations ... Run npm run db:migrate`; run that only on purpose, since it changes the production schema. Render applies migrations at every deploy.
- Migrations only add tables, columns and indexes or widen a check, never drop, rename or delete (a test enforces it), so old and new code both work on the shared schema.
- Local startup does not fail runs left pending or processing (they may be production's runs in flight) and does not re-send stored Telegram replies; production does both.

### Render settings

`NODE_ENV=production`, the same `TELEGRAM_BOT_TOKEN` and `TELEGRAM_WEBHOOK_SECRET` as locally, and no `TELEGRAM_WEBHOOK_URL` / `TELEGRAM_PRODUCTION_WEBHOOK_URL` (ignored there anyway). Pull request previews stay off, because a preview would take the webhook. Details: [docs/03](docs/03-architecture-stack-delivery.md) sections 7.3 and 8.

## Repository layout

```text
frontend/   React Web chat
backend/    Hono server: channels/, conversations/, agent/, db/
shared/     the event and travel contract and the time helpers, used by both sides
docs/       specifications 01 to 04
```

## Design decisions

- **One Conversation Service for both channels.** Adapters only translate: identity, input and how results look. Adding a channel means writing one adapter.
- **LangGraph state for travel context.** The requirements and the latest results live in the Agent's checkpointed thread, not in travel tables. The application stores only conversations and messages.
- **PostgreSQL for the transcript and the checkpoints**, so context survives restarts and redeploys.
- **Safe retry.** The client's request ID is the user message ID, so a retry never stores a second message; Telegram updates are deduplicated by `update_id`.
- **One run at a time per conversation**, different conversations in parallel.
- **Cancel by run ID.** A cancel either wins before the run's outcome is fixed or is refused after it, so an acknowledged cancel is never followed by a reply.
- **Telegram buttons carry references, not data**, so they work after a restart and are checked against the chat's current search.

## Known limitations

- The flight data is a fixed sample dataset: one main airport per country (224 cities). Routes and carriers come from OpenFlights as of June 2014, with known later changes applied; schedules and prices are synthetic. There is no real provider and no booking.
- One backend instance: the per-conversation lock and the registry of running runs are in memory.
- Web and Telegram conversations are not linked.
- A message sent during a run waits for it; it does not interrupt it.
- After a page reload during a run, the reply appears only on the next reload, and the run can no longer be cancelled from that page.
- The Telegram flight list is sent once; if that send fails for a network reason it is not repeated.
- Tests: the backend runner, service, Web route, Telegram delivery and the webhook hand-back are covered, including cancellation. The Telegram buttons, status message and the Web cancel UI have no automated tests yet.
- One bot webhook: while local dev holds it, production gets no Telegram messages; after a local crash it stays on the tunnel until `npm run webhook:production` or the next Render deploy.

## Data sources

The world flight catalog (`backend/src/agent/tools/worldFlights.json`) is generated by `backend/scripts/generate-world-flights.ts` from the [OpenFlights](https://openflights.org/data) airport, airline and route database (pinned commit, checksums verified). It contains information from OpenFlights, which is made available under the [Open Database License (ODbL) 1.0](https://opendatacommons.org/licenses/odbl/1-0/); the generated file is a derived database under the same license.

- Routes and operating carriers are real as of June 2014 (codeshares excluded). Later changes applied by the generator (best effort): defunct, renamed and misnamed airlines (reviewed from its `--carriers` list), Ukraine's closed airspace, closed airports (Tripoli International → Mitiga, Khartoum, Sanaa), the airspace bans between Russia/Belarus and the EU, UK, US and Canada, no trips between Israel and countries Israelis cannot travel to, and a few current main airports and city names.
- One-stop flights exist only where one airline flies both legs through a hub, with at most a 50 % detour.
- Departure times, durations and prices are synthetic and deterministic. Times use each airport's UTC offset on 15 January (northern winter; daylight time in the southern hemisphere), taken from Node's time-zone data: regenerating with the same Node version gives the same file (the versions used are recorded in the file's `generatedWith`).
- The eleven hand-written cities of `handCatalog.ts` (including the Tel Aviv–London reference scenario) are not generated.

Regenerate with `npx tsx backend/scripts/generate-world-flights.ts` (`--carriers` also prints every airline with its flight count). The generator reads only the hand-written catalog, so it also works when the JSON file is missing.

## What I would improve with more time

Handling a new message during a run, Web to Telegram handoff, following a run after a reload, a real flight provider with a confirmation step before any booking, rate limits per user, and an evaluation set on the real model. Each is described with its options in [docs/04-next-decisions.md](docs/04-next-decisions.md).
