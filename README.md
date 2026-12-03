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
| Web chat | Not deployed yet. Locally: `npm run dev`, then http://localhost:5173 |
| Telegram | https://t.me/navan_travel_ai_assistant_bot (answers while a backend with the webhook registered is running) |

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

`npm run dev` starts the backend on port 3000 and the Web UI on http://localhost:5173. The backend applies its database migrations at startup, to whatever database `.env` points at.

| Command | What it does |
|---|---|
| `npm run dev` | Backend (watch mode) and Web UI (Vite) together |
| `npm run build` | Build the Web UI and the backend |
| `npm start` | Run the built backend, which also serves the built Web UI |
| `npm test` | Backend tests, then frontend tests (no network needed) |
| `npm run typecheck` | Typecheck all three workspaces |

Every environment variable is listed in [.env.example](.env.example) and explained in [docs/03](docs/03-architecture-stack-delivery.md) section 6.

### Telegram locally

Telegram needs a public HTTPS endpoint. Open a tunnel to port 3000, set `TELEGRAM_WEBHOOK_URL` to `https://<tunnel-host>/webhooks/telegram` and start the server: it registers the webhook itself. One bot token has one webhook, so a local run takes it away from any deployed service; use a separate bot for development.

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

- The flight data is a fixed sample dataset of 11 cities. There is no real provider and no booking.
- One backend instance: the per-conversation lock and the registry of running runs are in memory.
- Web and Telegram conversations are not linked.
- A message sent during a run waits for it; it does not interrupt it.
- After a page reload during a run, the reply appears only on the next reload, and the run can no longer be cancelled from that page.
- The Telegram flight list is sent once; if that send fails for a network reason it is not repeated.
- Tests: the backend runner, service and Web route are covered, including cancellation. The Telegram buttons, status message and the Web cancel UI have no automated tests yet, and one older Telegram test (`answers a private text message through the Bot API`) fails because it asserts the previous behavior. `npm test` therefore stops after the backend suite; `npm run test -w frontend` runs the frontend suite, which passes.

## What I would improve with more time

Handling a new message during a run, Web to Telegram handoff, following a run after a reload, a real flight provider with a confirmation step before any booking, rate limits per user, and an evaluation set on the real model. Each is described with its options in [docs/04-next-decisions.md](docs/04-next-decisions.md).
