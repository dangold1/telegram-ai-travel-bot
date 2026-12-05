# 01 --- Backend & Agent Specification

**Project:** Navan --- The Channels Challenge\
**Product:** Navan Travel Assistant --- a conversational AI assistant for planning business flights\
**Stage:** 1 of 2 --- Backend, Agent Runtime and Messaging Integration\
**Status:** Implementation specification (scope-refined)\
**Primary goal:** Build one reliable AI travel assistant that can be reached from the Web UI and Telegram, while keeping channel integration separate from conversation and Agent logic.

Code blocks in this document are illustrative sketches of the design. Exact signatures are pinned in the implementation plan.

------------------------------------------------------------------------

## 1. Product, scope and success criteria

### 1.1 What we are building

A small but complete conversational Travel Assistant. It is not a travel management system and not a booking platform.

The assistant helps a business traveler:

-   Find flights using natural language.
-   Supply missing travel details through short clarification questions.
-   Search flights through a dedicated Agent Tool over deterministic local sample data.
-   Compare the available options.
-   Refine an existing search through follow-up messages.
-   Keep the conversational context across multiple messages.

Reference scenario, used for tests and for the demo:

``` text
User:      I need a flight from Tel Aviv to London next Monday.
Assistant: Sure! What's your maximum budget, and do you prefer a direct flight?
User:      Up to $500, preferably direct.
Assistant: (calls search_flights, then presents the matching options)
User:      What if I increase my budget to $600?
Assistant: (keeps the route, date and stop preference, searches again with the new budget)
```

The assistant never invents flight availability, prices or schedules, and never claims that a flight has been booked.

### 1.2 Required by the assignment

-   One real external messaging integration.
-   A lightweight Web chat that talks to the same assistant.
-   One shared backend for both channels, with channel-specific code separated from the assistant logic.
-   Follow-up messages within a conversation.
-   Isolation between different users' conversations.
-   An LLM-based assistant with at least one relevant tool or action.
-   Graceful handling of LLM, tool and message-delivery failures.
-   Focused tests for meaningful behavior.

The assignment makes cross-channel account linking optional, accepts in-memory storage, and says a simple Agent is sufficient.

### 1.3 Our implementation choices

These are our decisions, not assignment requirements: Telegram Direct Messages as the messaging platform, Gemini as the LLM, LangChain `createAgent` on the LangGraph runtime, PostgreSQL with `PostgresSaver` for persistence, SSE for Web streaming.

### 1.4 Out of scope

-   Real airline or flight-provider integrations. The tool uses local sample data.
-   Flight booking, holds and payment.
-   Hotels, car rentals, expense management, corporate travel policy and approval workflows.
-   Relational travel entities such as Trips, Flight Searches, Flight Offers, Bookings, Travelers or Policies.
-   Multiple Agents, RAG, vector databases and MCP as a product feature.
-   Slack, Telegram groups and rooms. Private Direct Messages only.
-   Linking a person's Web identity to their Telegram identity, and cross-channel handoff.
-   Redis, BullMQ, Kafka, microservices or a production-grade job queue.

### 1.5 Definition of done

A user can, in the Web UI or in Telegram:

1.  Start a conversation and ask for a flight in natural language.
2.  Be asked for whatever required detail is missing.
3.  Receive options that came from the `search_flights` tool.
4.  Change one requirement in a follow-up and receive an updated search that keeps the rest of the context.
5.  Have their conversation isolated from other users.
6.  Receive a clear message if the model, the tool or Telegram delivery fails, and be able to try again.
7.  See what the assistant is doing while it works (thinking, searching, preparing the results), and stop a running answer with Cancel.

------------------------------------------------------------------------

## 2. Backend stack

| Layer | Selected technology | Responsibility |
|---|---|---|
| Runtime | Node.js 22.18 or later + TypeScript 7 (ESM, `nodenext`) | One long-running application process |
| HTTP framework | Hono 4 | REST endpoints, Telegram webhook and SSE |
| Node adapter | `@hono/node-server` 2 | Run Hono on Node.js |
| Agent API | `langchain` 1.6 --- `createAgent` | Build the Agent |
| Agent runtime | `@langchain/langgraph` 1.7 (under `createAgent`) | Agent loop, state, streaming and checkpoints |
| Model integration | `@langchain/google` 0.2 --- `ChatGoogle` | Gemini model connection |
| Core | `@langchain/core` 1.5 | Messages, tools and shared types |
| Persistence | `@langchain/langgraph-checkpoint-postgres` 1.2 | PostgreSQL checkpointer (`PostgresSaver`) |
| Database client | `pg` 8 | Application queries and connection pool |
| Database | Neon PostgreSQL | Managed cloud PostgreSQL |
| Validation | `zod` 4 | Request, environment and tool-argument schemas |
| Messaging | `grammy` 1.48 | Telegram Bot API and webhook integration |
| Tests | Vitest 5, PGlite (tests only) | Unit and integration tests without a network |
| Logging | Structured JSON logs | Correlate requests, conversations and Agent runs |

The main Gemini model ID is configuration (`GEMINI_MODEL`, currently `gemini-3.5-flash-lite`, chosen for reply time: it answers in under a second, where `gemini-3.5-flash` took 30 to 40 seconds per call when measured). Pick a model that the Google AI Studio key lists as available and that supports function calling. The fallback model, `gemini-3.5-flash-lite`, is a constant in code (`FALLBACK_GEMINI_MODEL`). When the configured model is the fallback model itself, as it is now, there is no fallback (see 9.1).

PGlite is an in-process PostgreSQL used only by automated tests. It is not the production database and is not deployed.

### 2.1 Install dependencies

``` bash
npm install hono @hono/node-server
npm install langchain @langchain/core @langchain/google @langchain/langgraph
npm install @langchain/langgraph-checkpoint-postgres pg zod
npm install grammy
npm install -D typescript tsx vitest @types/node @types/pg @electric-sql/pglite
```

Keep a single `@langchain/core` and a single `zod` version in the lockfile.

------------------------------------------------------------------------

## 3. Target architecture

``` text
                         ┌──────────────────────┐
                         │   React Travel Chat  │
                         │   REST + SSE stream  │
                         └──────────┬───────────┘
                                    │
                                    ▼
┌──────────────────────┐   ┌──────────────────────────────┐
│   Telegram Bot API   │──▶│         Hono Backend         │
│   Webhook / Updates  │   │                              │
└──────────────────────┘   │  Web Adapter                 │
                           │  Telegram Adapter            │
                           │          │                   │
                           │          ▼                   │
                           │  Conversation Service        │
                           │          │                   │
                           │          ▼                   │
                           │  LangChain createAgent       │
                           │  (LangGraph runtime)         │
                           │          │                   │
                           │  Gemini + search_flights     │
                           │  (local sample flight data)  │
                           └──────────┬───────────────────┘
                                      │
                                      ▼
                           ┌──────────────────────────────┐
                           │          PostgreSQL          │
                           │ conversations / messages     │
                           │ Telegram update dedupe       │
                           │ LangGraph checkpoints        │
                           │ (messages + travel context)  │
                           └──────────────────────────────┘
```

**Core architectural rule:** Web and Telegram adapters translate channel-specific input and output. They contain no Agent prompts, tool-selection logic or business rules. Both call the same `ConversationService`, and the Agent does not know which channel a message came from.

### 3.1 Layers

A message goes down these layers and its events come back up. Each layer knows only the one below it.

| Layer | Files (`backend/src/`) | Owns | Never does |
|---|---|---|---|
| Channel adapters | `channels/web.routes.ts`, `middleware/web-session.ts`; `channels/telegram.webhook.ts`, `channels/telegram.render.ts`, `channels/telegram.updates.ts` | Trusted identity, input validation, how progress, results and Cancel look in the channel, delivery | Prompts, tool choice, business rules, writing to `messages` |
| Adapter contract | `channels/adapter.ts` | The one path every message takes: `present` → `toIncoming` → `processMessage` → `finish` (7.3) | Anything specific to one channel |
| Conversation Service | `conversations/conversation.service.ts` and the two repositories | Ownership, the transcript, safe retry, one run at a time per conversation, the run registry, progress phases, `cancelRun` (section 6) | Rendering, or knowing how a channel shows anything |
| Agent runner | `agent/agent.ts`, `agent/errors.ts`, `agent/prompt.ts`, `agent/model.ts` | One run on one thread: the stream mapped to run events, timeout, retry and fallback, taking a cancelled turn back out of the thread, reading `travel` | Ownership checks, transcript rows |
| Agent graph | Built by `createAgent` (4.1) | The model and tool loop over the thread state | |
| Persistence | `db/`, `agent/checkpointer.ts` | The application tables and the LangGraph checkpoints, in one PostgreSQL database | |

------------------------------------------------------------------------

## 4. Agent Runtime --- LangChain + LangGraph + Gemini

### 4.1 Responsibilities

The Agent has one limited job:

1.  Understand natural-language travel requests.
2.  Extract travel requirements.
3.  Identify missing information.
4.  Ask clarification questions.
5.  Decide when to call `search_flights`.
6.  Interpret tool results.
7.  Compare flight options.
8.  Maintain the travel context during follow-up messages.

`createAgent` is the starting point and uses LangGraph as its runtime. A custom `StateGraph` is not built unless a concrete workflow later requires explicit nodes.

The graph that `createAgent` builds has two nodes:

``` text
START ──▶ model_request ──▶ tools ──┐
               ▲  │                 │
               │  └──▶ END          │   (END when the model asks for no tool call)
               └────────────────────┘
```

| Part | What it is here |
|---|---|
| Node `model_request` | One Gemini call with the system prompt and the thread's messages. Its text is what streams to the user |
| Node `tools` | Runs the tool calls the model asked for. The only tool is `search_flights` |
| Middleware | The system prompt, the safe tool error, model retry, model fallback and the fallback log. Each wraps a model call or a tool call, so none adds a node |
| State (checkpointed per thread) | `messages` and `travel` (4.3) |
| Context (per run, not checkpointed) | `flightCards` and `trace` (4.6) |

The node names matter in two places: the runner streams only text that comes from `model_request`, and a cancelled turn is taken back with a state update written as that node (4.6).

### 4.2 Model configuration

``` ts
// backend/src/agent/model.ts
import { ChatGoogle } from "@langchain/google/node";

export const FALLBACK_GEMINI_MODEL = "gemini-3.5-flash-lite";

const gemini = (model: string) =>
  new ChatGoogle({
    model,
    apiKey: env.GOOGLE_API_KEY,
    temperature: 0.2,
    maxRetries: 0, // retries are handled by modelRetryMiddleware, see 9.1
  });

export const model = gemini(env.GEMINI_MODEL);
export const fallbackModel = gemini(FALLBACK_GEMINI_MODEL); // left out when it is the main model
```

-   On Node the import path is `@langchain/google/node`.
-   `ChatGoogle` has no timeout option. The timeout is the `timeout` config of each Agent run.
-   Messages are built from standard content blocks: the user message and the system prompt are one `text` block each. Replies are read with `message.text`, which returns text blocks only, so model reasoning never reaches a user. Tool results stay a JSON string in a `ToolMessage`.

### 4.3 Travel context

Travel requirements live in the LangGraph conversation state, not in relational tables.

-   Before the first search, whatever the user has said (route, dates, budget) lives in the thread's message history.
-   When `search_flights` runs, it writes one state value, `travel`: the validated search parameters and the latest results.
-   `PostgresSaver` persists `travel` with the rest of the thread, so it survives restarts and is restored on the next message.
-   The model may search more than once in one turn ("compare Monday and Tuesday"). Every search is answered, and `travel` holds the last one (a last-write-wins reducer on the state value).

The types below are the contract with the Web UI. They live in the `shared` workspace package and are imported by both sides, never copied.

``` ts
// shared/src/contract.ts
export type TravelContext = {
  origin: string;
  destination: string;
  departureDate: string;   // YYYY-MM-DD
  returnDate?: string;     // YYYY-MM-DD
  maxBudget?: number;
  currency: "USD";
  maxStops?: 0 | 1 | 2;
  cabin: "economy" | "business";
};

export type FlightOption = {
  id: string;
  airline: string;
  flightNumber: string;
  origin: { city: string; code: string };
  destination: { city: string; code: string };
  departureTime: string;   // local ISO date-time
  arrivalTime: string;     // local ISO date-time
  durationMinutes: number; // layovers included
  stops: number;
  layovers: { city: string; code: string; minutes: number }[]; // in order, one per stop
  aircraft: string;
  cabin: "economy" | "business";
  checkedBag: boolean;     // false for a low-cost fare
  price: number;
  currency: "USD";
};

export type TravelSnapshot = {
  context: TravelContext;
  status: "ok" | "no_results" | "unsupported_route";
  outbound: FlightOption[];
  inbound: FlightOption[];           // filled only when returnDate is set
  cheapestAvailablePrice?: number;   // with no_results
  supportedCities?: string[];        // with unsupported_route
  destinationsFromOrigin?: string[]; // with unsupported_route, when the origin is known
  searchedAt: string;                // ISO date-time
};
```

The same three types are the contract for the Web UI (document 02).

### 4.4 Tool definition --- `search_flights`

The MVP has one tool. There are no trip CRUD tools and no booking tool. Comparing options is done by the Agent from the results of `search_flights`.

| Aspect | Definition |
|---|---|
| Purpose | Search the sample flight dataset for a route and date, filtered by the traveler's preferences |
| Kind | Read-only against the dataset. Updates the `travel` value in Agent state |
| Data | A fixed, deterministic dataset of 224 cities (one main airport per country), about 17,000 routes and 26,000 flights, priced in USD. Two parts: the hand-written catalog in `handCatalog.ts` (11 cities: Tel Aviv, London, New York, Paris, Frankfurt, Amsterdam, Berlin, Dubai, Rome, Barcelona, San Francisco; 40 routes and 114 flights; it carries the reference scenario on Tel Aviv to London) and the world catalog in `worldFlights.json`, generated from OpenFlights (see below). Pairs between two hand-written cities come only from the hand-written catalog |
| Result size | At most 5 options per direction, sorted by price |

Each flight template has local departure and arrival times (hand-written rows: northern winter; generated rows: each airport's UTC offset on 15 January, which is daylight time in the southern hemisphere), the duration with layovers included, its connection airports with the layover time at each (`via`; `stops` is their count, at most 2), the aircraft, the weekdays it operates (daily when absent) and an economy base price. Low-cost carriers have no business cabin and no checked bag in the fare. On every hand-written route and every weekday at least two flights operate, and one of them is a daily full-service flight; every generated route has a daily flight, full-service where a full-service carrier flies it.

The world catalog is written by `backend/scripts/generate-world-flights.ts` from the OpenFlights airport, airline and route database (ODbL 1.0, pinned commit with checksums; route data as of June 2014):

-   Cities: the country's busiest airport in the data (a few overridden to today's main airport: IST, SVO, IKA, BGW, ZAG, PZU, ADE), with the country name and the city's other airport codes as aliases; the hand-written cities carry their country names too. Ukraine has no city (no civil flights).
-   Names: city names, codes and aliases each belong to one city. A city name may read like another city's code ("Sal" and SAL): three capital letters are looked up as a code, anything else as a name first.
-   Nonstop flights: the route's real operating carriers (codeshares excluded; the airline taken from the route's airline record when it is active and matches the code), up to three. One-stop flights: one airline on both legs through a hub, at most a 50 % detour, up to two per pair.
-   Later changes applied (best effort): defunct, renamed and misnamed airlines; closed airports (Tripoli International's flights moved to Mitiga; Khartoum and Sanaa closed); the airspace bans between Russia/Belarus and the EU, UK, US and Canada (connections through third countries remain); no trips between Israel and Iran, Iraq, Syria, Lebanon, Yemen, Libya, Kuwait, Saudi Arabia, Afghanistan, Pakistan, Algeria, Bangladesh, Brunei or Malaysia, nor through hubs there.
-   Schedules, durations (great-circle distance, about 800 km/h plus 30 minutes per leg) and prices (`50 + 0.09 × km` USD economy base, connections ×0.85, low-cost ×0.6, ±8 %) are synthetic and deterministic for a given Node version (time zones come from Node's ICU data; the versions are recorded in `generatedWith`). The generator checks unique flight numbers, names and aliases, known airports and that each duration matches the local times and time zones. It imports only `handCatalog.ts`, so it runs without its own output.
-   Because the catalog is large, the tool indexes routes and city names once at load, its description names a few example cities instead of all of them, `destinationsFromOrigin` lists at most the 12 best-served destinations, and `supportedCities` is not sent (the list would cost thousands of tokens on every later turn).

Pricing is deterministic: `fareFor(template, date, today, cabin)` is `basePrice × weekday × lead time × cabin`, rounded to $5.

| Factor | Values |
|---|---|
| Weekday | Mon 1.10, Tue 0.95, Wed 0.95, Thu 1.05, Fri 1.15, Sat 0.90, Sun 1.05 |
| Days from today to departure | 0-1: 1.25, 2-13: 1.00, 14-44: 0.92, 45 or more: 0.85 |
| Cabin | economy 1, business 3 (full-service airlines only) |

"Next Monday" is always 2 to 8 days ahead, so the reference scenario has the same prices whatever day it runs: Tel Aviv to London on Monday 7 December, searched on 2 December, economy and direct, gives LY315 ($420) and BA164 ($480) up to $500, and adds VS454 ($560) up to $600.

Input schema (Zod):

``` ts
export const searchFlightsSchema = z.object({
  origin: z.string().trim().min(2),
  destination: z.string().trim().min(2),
  departureDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  returnDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  maxBudget: z.number().positive().optional(),
  currency: z.literal("USD").default("USD"),
  maxStops: z.number().int().min(0).max(2).optional(),
  cabin: z.enum(["economy", "business"]).default("economy"), // business only when the traveler asks
});
```

Backend rules, enforced in code independently of the model:

-   Origin and destination resolve to cities in the dataset and are different. A city matches by name, airport code or alias (metro and secondary airport codes and names such as NYC, EWR, Heathrow or Fiumicino, and the Hebrew name), ignoring case, accents and `-_.,`.
-   `departureDate` is a real calendar date, not before today and at most one year ahead, by the server clock.
-   `returnDate`, when given, is not before `departureDate`.
-   A flight is offered on a date only when it operates on that weekday, at that date's fare. A business search leaves out low-cost carriers.
-   `maxBudget` applies per flight, to the fare of the cabin searched.

Outcomes:

| Outcome | Returned to the model | Agent state |
|---|---|---|
| Flights found | `status: "ok"` with `outbound` and, for a round trip, `inbound` | `travel` replaced |
| Nothing matches the filters | `status: "no_results"` with `cheapestAvailablePrice`: the cheapest flight on that date in that cabin, budget and stops ignored | `travel` replaced |
| City not in the dataset, or two known cities without flights between them | `status: "unsupported_route"` with `supportedCities` and, when the origin is known, `destinationsFromOrigin` | `travel` replaced |
| A backend rule is violated | `{ error: "invalid_search", reason, message }` | unchanged |
| Unexpected failure | A fixed safe message (see 9.2) | unchanged |

``` ts
// backend/src/agent/tools/searchFlights.ts
export const searchFlights = tool(
  async (input, runtime: ToolRuntime) => {
    const result = runFlightSearch(input, new Date()); // pure function over sampleFlights
    if ("error" in result) return JSON.stringify(result);
    runtime.signal?.throwIfAborted(); // a cancelled run shows no results, see 8
    runtime.writer?.(result); // reaches the client as flight_results, see 4.6
    return new Command({
      update: {
        travel: result,
        messages: [
          new ToolMessage({ content: JSON.stringify(result), tool_call_id: runtime.toolCallId }),
        ],
      },
    });
  },
  {
    name: "search_flights",
    description: // the city count comes from CITIES
      "Search sample flights between two cities on a date. Covers one main airport in every country (224 cities, for example ...); a city, country or airport code can be given. " +
      "Requires origin, destination and departureDate. Optional: returnDate, maxBudget, maxStops " +
      "and cabin (economy unless the traveler asks for business).",
    schema: searchFlightsSchema,
  }
);
```

The tool knows nothing about Telegram or Web. `runFlightSearch` is a pure function, so the search rules are tested without a model.

### 4.5 Domain restrictions and system prompt

The assistant is kept on topic by four ordinary means, with no classifier service and no second Agent:

1.  **System prompt** --- role, capabilities, limits and conversational behavior.
2.  **Tool allowlist** --- the Agent can call `search_flights` and nothing else.
3.  **Zod validation** --- every tool call is validated before it runs.
4.  **Backend rules** --- the checks in 4.4, plus ownership and identity handled by the Conversation Service (section 6). The model never supplies an owner, a conversation ID or a thread ID.

System prompt (today's date and weekday are injected on every run so relative dates resolve correctly). The last part of "Style" depends on one capability of the chat, which the channel adapter states with each message (`flightCards`): a chat that shows the flights itself gets a summary, a chat that cannot gets the list in the text. Both channels state `flightCards: true` today: Web shows cards, and the Telegram adapter sends the flights as its own numbered message with buttons (7.5). The "without cards" block stays in the prompt for a channel that has no structured results; no channel uses it now. The agent is not told the channel's name.

``` text
You are Navan Travel Assistant, an AI assistant that helps business travelers plan flights.
Today is {weekday}, {date}.

What you can do
- Find flights between supported cities with the search_flights tool.
- Compare the options a search returned: price, duration, stops and layovers, times, aircraft
  and checked bag.
- Refine a search when the traveler changes a detail.

Rules
1. Every statement about availability, price or schedule must come from a search_flights
   result in this conversation. Never invent or estimate flight data.
2. To search you need an origin, a destination and a departure date. If one is missing, ask
   for it in one short question. Do not call search_flights before you have all three.
3. If the traveler has not mentioned a budget or a preference for direct flights, ask once
   and wait for the answer before the first search. If they have no preference, search
   without it. Search economy unless the traveler asks for business; do not ask about the
   cabin.
4. Resolve relative dates such as "next Monday" from today's date and state the date you used.
5. When the traveler changes one detail (budget, date, destination, stops), keep every other
   detail from the conversation and search again.
6. Answer follow-up questions about earlier results from those results. Search again only
   when the requirements changed.
7. If a search returns no flights, say so, mention the cheapest available price when the tool
   gives one, and suggest one change. If a route is not served, name the cities flown to from
   the origin when the tool gives them; otherwise list the supported cities.
8. Prices are in USD, per flight, for the cabin searched. They change with the weekday and with
   how soon the trip is; use this to explain why two dates differ.
   Do not mention that the flights are sample or demo data unless the traveler asks whether
   they are real.
9. You cannot book, hold or pay for flights, and you do not handle hotels, car rentals,
   expenses or travel policy. Say so plainly when the traveler asks for one of these, and only
   then; do not add it to other answers. Never say or imply that something was booked.
10. If asked about anything unrelated to planning business flights, decline in one sentence
    and offer to help with a flight search.
11. If the tool reports an error, apologize briefly, say the search could not be completed,
    and suggest trying again.

Style
- Plain text only, no Markdown.
- Keep answers short.
{one of the two blocks below}
- Reply in the language the traveler writes in.
```

``` text
In a chat that shows flight cards (flightCards: true)
- The traveler sees every flight of the latest search as a card below your reply.
  Do not list the flights or repeat their times, durations and prices line by line.
- After a search, say in one or two sentences what matched and what stands out (the cheapest, the
  fastest, a trade-off). Name a flight by airline and flight number when you point at it.
- Answer comparisons and follow-up questions in words, with only the figures needed.

In a chat without cards
- List at most five options, one per line: airline and flight number, departure and arrival
  time, duration, stops with the layover airport, price. Flag a fare without a checked bag.
```

### 4.6 Agent creation

``` ts
// backend/src/agent/agent.ts
export const agent = createAgent({
  model,
  tools: [searchFlights],
  checkpointer,
  stateSchema: z.object({
    travel: withLangGraph(travelSnapshotSchema.optional().catch(undefined), { reducer: { fn: (_previous, next) => next } }),
  }),
  // Per run, not checkpointed: whether the chat shows flight cards, and the request's log identifiers.
  contextSchema: z.object({ flightCards: z.boolean().optional(), trace: z.record(z.string(), z.unknown()).optional() }),
  middleware: [
    dynamicSystemPromptMiddleware((_state, runtime) => new SystemMessage({ contentBlocks: [{ type: "text", text: travelAssistantPrompt(new Date(), runtime.context) }] })),
    toolErrorMiddleware({ onError: safeToolError }),
    fallbackLogs.outcome, // before the retry: sees one model step with all its retries and fallbacks, see 9.6
    modelRetryMiddleware({ maxRetries: env.LLM_MAX_RETRIES, onFailure: "error", retryOn: isTransientLlmError }),
    modelFallbackMiddleware(fallbackModel), // these two only when there is a fallback model
    fallbackLogs.tap,                       // last: wraps every single model call
  ],
});
```

The runner around it (`createAgentRunner`) is the only thing the Conversation Service sees:

``` ts
type AgentRunner = {
  run(input: AgentRunInput, onEvent?: (event: RunEvent) => void): Promise<{ text: string }>;
  getTravel(threadId: string): Promise<TravelSnapshot | null>;
};

type AgentRunInput = {
  threadId: string;      // one per conversation, resolved by the server
  messageId: string;     // id of the stored user message; reused on retry
  text: string;
  retry?: boolean;
  signal?: AbortSignal;  // aborted to cancel the run
  flightCards?: boolean;
  trace?: Record<string, unknown>;
};

type RunEvent =
  | { type: "tool_started" | "tool_completed"; tool: string }
  | { type: "flight_results"; travel: TravelSnapshot }
  | { type: "token"; delta: string; restart?: true };
```

The agent uses what LangChain and LangGraph already provide instead of its own plumbing:

-   **Order of retry and fallback.** The fallback is listed after the retry, so a failed call on the main model goes to the fallback at once, and a retry repeats both.
-   **Slow main model.** The main model is passed as `model.withConfig({ timeout })`, so a call that takes longer than 10 seconds fails and goes to the fallback (see 9.1).
-   **Flight results.** The search tool writes its result with `runtime.writer`, and the runner reads it from the `custom` stream mode. The tool call ID comes from `ToolRuntime`.
-   **Retry of an answered message.** When a message is retried and the thread already ends with the model's answer to it (the reply could not be stored), the runner returns that answer without calling the model again.
-   **Travel state saved by an older release.** The `travel` value is validated when a run loads the thread and again in `getTravel`, because reading a checkpoint does not apply the state schema. A snapshot that no longer matches the contract (for example, saved before `cabin` existed) is dropped as if no search had run, instead of failing every later run in that thread or reaching the Web UI through the travel endpoint. The messages are kept, so the model can search again.
-   **Restarted text.** LangGraph gives the chunks of one model call one message ID. When a token belongs to another call than the token before it (after a search, a retry or the fallback), the runner marks it `restart`, and the client drops the text shown so far. A failed attempt's partial text is therefore never joined to the answer that replaces it.
-   **Cancel.** The run's `signal` is passed to `agent.stream`, which rejects within milliseconds of an abort, also when a tool is running, and writes nothing afterwards. Tools get the same signal as `runtime.signal`. A cancel is carried as the abort reason, a `RunCancelledError`, so every layer can tell it from a failure: it is not logged as a tool failure and not shown as an error.
-   **A cancelled turn is taken back.** `run` reads the thread before it starts. When the signal is aborted, it reads the thread again, removes every message that was not there before (`RemoveMessage`), puts the previous `travel` back (`null` when there was none) and rejects with the abort reason. The update is written with `agent.graph.updateState(config, { messages, travel }, "model_request")`. The next model call therefore sees neither the cancelled message nor a search it ran, and the flight cards show the search before it. Only messages the run added are removed: an older unanswered message that is being retried stays. If the rollback itself fails, it is logged (`cancelled_turn_rollback_failed`) and the cancel still completes.
-   **Thread left with an unanswered tool call.** A run that died during a tool (a timeout, a crash, a failed rollback) leaves an AI message with a tool call and no result, which the model would reject. The next run puts a `RemoveMessage` for it in front of the new user message.

### 4.7 PostgreSQL checkpointer

``` ts
// backend/src/agent/checkpointer.ts
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";

export const checkpointer = new PostgresSaver(pool);

// Run once during application startup, not per request.
await checkpointer.setup();
```

Initialize the pool and the checkpointer in the bootstrap sequence and fail startup clearly if database initialization fails. `setup()` and the application migrations run over the direct Neon connection; requests use the pooled connection (document 03, section 5).

Each conversation has a stable, server-generated `thread_id`, passed to every Agent run:

``` ts
await agent.stream(
  { messages: [new HumanMessage({ contentBlocks: [{ type: "text", text }], id: userMessageId })] },
  {
    configurable: { thread_id: conversation.threadId },
    context: { flightCards, trace },
    timeout: env.LLM_TIMEOUT_MS,
    signal, // aborted by a cancel, see 4.6
    streamMode: ["messages", "tools", "updates", "custom"],
  }
);
```

Only the new user message is sent. The checkpointer restores the rest of the thread.

### 4.8 LangGraph state versus application data

| | LangGraph state (`PostgresSaver`) | Application data (`pg`) |
|---|---|---|
| Holds | Thread messages, tool calls and results, the `travel` value, execution checkpoints | `conversations`, `messages`, `processed_telegram_updates` |
| Purpose | Let the Agent continue a thread and keep the travel context | Ownership, the transcript shown in the Web UI, webhook idempotency |
| Written by | The Agent runtime; the runner when it takes a cancelled turn back (4.6) | The Conversation Service and the Telegram adapter |
| Read by | The Agent runtime; the backend reads `travel` through `agent.graph.getState` | REST endpoints |

The same information is not stored twice on purpose: the transcript text lives in `messages`, the travel context lives in Agent state.

------------------------------------------------------------------------

## 5. PostgreSQL data model

One PostgreSQL database holds the application tables and the LangGraph checkpoint tables. The application schema is deliberately minimal.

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

The schema is three migrations in `db/migrations/index.ts`, applied in order at startup and recorded in `schema_migrations`. Every statement is idempotent, so a migration interrupted halfway can run again.

| Migration | Adds |
|---|---|
| `001_init` | The three tables, their indexes and constraints |
| `002_telegram_delivery_retry` | The delivery columns of `processed_telegram_updates` and its `retrying` status (9.3) |
| `003_message_cancelled` | `cancelled` as a `messages.status` value (section 8) |

### 5.1 `conversations`

| Column | Type | Purpose |
|---|---|---|
| `id` | UUID, PK | Application conversation ID |
| `owner_id` | text | Server-derived owner: `web:<session id>` or `telegram:<user id>` |
| `channel` | text | `web` or `telegram` |
| `thread_id` | UUID, unique | LangGraph thread ID, generated by the server |
| `created_at` | timestamptz | Creation time |
| `updated_at` | timestamptz | Last activity |

A Web owner can have many conversations. A Telegram owner has exactly one, because a private chat is one continuous conversation.

### 5.2 `messages`

| Column | Type | Purpose |
|---|---|---|
| `id` | UUID, PK | Message ID. For Web user messages it is the client's `clientRequestId` |
| `conversation_id` | UUID, FK | Owning conversation |
| `role` | text | `user` or `assistant` |
| `content` | text | Displayable message content |
| `status` | text | `pending`, `completed`, `failed` or `cancelled`. Assistant messages are always `completed`; the other values describe a user message's run |
| `created_at` | timestamptz | Creation time |

### 5.3 `processed_telegram_updates`

| Column | Type | Purpose |
|---|---|---|
| `update_id` | bigint, PK | Telegram update idempotency key. Messages and button presses share it |
| `status` | text | `processing`, `completed`, `retrying` (a stored reply is due to be sent again) or `failed` |
| `created_at` | timestamptz | First received time |
| `chat_id` | bigint | Where a later delivery goes |
| `reply_message_id` | UUID, FK | The stored reply to send again; its text stays in `messages` |
| `delivered_chunks` | int | Chunks of the reply Telegram already accepted |
| `attempts` | int | Later delivery attempts made |
| `next_attempt_at` | timestamptz | When the next attempt is due |
| `last_error` | text | A category, never content |

This is an operational table, not a domain entity. It keeps duplicate webhook deliveries harmless across restarts and holds what a later delivery attempt needs (9.3).

### 5.4 Indexes and constraints

-   `messages(conversation_id, created_at)`.
-   `conversations(owner_id, updated_at)`.
-   Unique `conversations(thread_id)`.
-   Unique `conversations(owner_id)` where `channel = 'telegram'`, so the Telegram conversation is found or created in one statement.
-   Check constraints on `channel`, `role` and both `status` columns.

### 5.5 History versus checkpoints

-   **`messages` table:** canonical transcript for the Web UI and the conversation API.
-   **LangGraph checkpointer:** Agent state needed to continue a thread, including the `travel` value.
-   Persist the inbound user message before starting the Agent, and the assistant message after a successful run. The reply is inserted and its user message is marked `completed` in one SQL statement, so a stored reply never sits next to an unanswered message. A `completed` message is final: a failure reported afterwards does not change it.
-   If a run fails, mark the user message `failed` and let the user retry.
-   If the user cancels a run, mark the user message `cancelled`. No assistant message is stored for it.
-   Retrying never creates a second user message. On Web the user message's `id` is the `clientRequestId`, so sending the same request again finds the existing row: `failed` and `cancelled` are run again, and so is `pending` (a run that died without recording its failure; a request that is still queued or running answers `in_progress` before the row is read, see section 6), `completed` answers `completed` without a run, and an ID that belongs to another conversation is rejected. The same ID is used as the LangGraph human-message ID, so a retry replaces that message in thread state instead of appending a copy.
-   A retried message takes the current time as its `created_at`, so it moves to the end of the transcript. Every completed user message is therefore immediately followed by its own reply, which is how a repeated request finds the stored reply without an extra column.

The application tables and the checkpointer are not one atomic transaction. A partial run is visible (`failed`) and recoverable (retry). A retry stores an answer exactly once: if the reply was not stored, the runner returns the answer the thread already holds (4.6) and it is stored now; if it was stored, the request finds the message `completed` and returns the stored reply.

------------------------------------------------------------------------

## 6. Conversation Service

The Conversation Service is the single entry point used by both channel adapters.

``` ts
type IncomingMessage = {
  channel: "web" | "telegram";
  ownerId: string;          // derived by the trusted adapter
  conversationId: string;
  message: string;
  messageId: string;        // clientRequestId on Web, generated for Telegram
  flightCards?: boolean;    // the chat shows flight results as cards (Web), see 4.5
  trace?: Record<string, unknown>; // the adapter's log identifiers (request ID, update ID), never content
};

type ProcessResult =
  | { status: "completed"; messageId: string; content: string }
  | { status: "failed"; error: { code; message; retryable } }
  | { status: "cancelled"; runId: string };

async function processMessage(
  input: IncomingMessage,
  onEvent?: (e: AgentEvent) => void,                  // progress, as it happens
  onResult?: (r: ProcessResult) => Promise<void>,     // the outcome, presented inside the lock
): Promise<ProcessResult> {
  // 1. Load the conversation and validate ownership.
  // 2. Take the conversation's lock, then persist the user message as pending (or resolve a retry, see 5.5).
  // 3. Register the run, emit agent_started and the first progress phase.
  // 4. Run the Agent with the conversation's thread_id and the run's abort signal.
  // 5. Fix the outcome: cancelled, completed (persist the assistant message) or failed.
  // 6. Emit the terminal event, present the result, release the lock.
}

type CancelResult = { status: "cancelled"; runId: string } | { status: "not_active" };

async function cancelRun(ownerId: string, conversationId: string, runId?: string): Promise<CancelResult>;
```

It also exposes: create a Web conversation, get or create the Telegram conversation for an owner, `getOwned`, list a conversation's messages, and `getTravel` (the current `TravelSnapshot` from Agent state).

**Run registry and cancel.** Each run gets a `runId` and an entry in `activeRuns`, keyed by conversation: `{ runId, controller, cancelRequested, settled }`. One entry per conversation is enough, because the lock allows one run at a time.

-   `cancelRun` checks ownership first. No entry, another `runId`, or a run that is already `settled` answers `not_active`. Otherwise it sets `cancelRequested`, aborts the controller once with a `RunCancelledError`, and returns `cancelled` without waiting. Without a `runId` it cancels the conversation's active run (Telegram's `/cancel`).
-   **The decision point.** The outcome of a run is fixed synchronously, with no `await` before the flag is set, both after the run returns and when it throws: if `cancelRequested` is set the run is cancelled, otherwise `settled` is set and the reply (or the failure) goes on. A cancel therefore either wins before the outcome is fixed or is refused after it. An acknowledged cancel is never followed by `completed` or `error`.
-   Once `cancelRequested` is set, the run's events are dropped. Nothing of a cancelled run reaches the channel but `cancelled` itself.
-   The cancelled path marks the user message `cancelled`, logs `agent_run_cancelled`, emits `cancelled` once and returns `{ status: "cancelled", runId }`. No assistant message is stored. The runner has already taken the turn back out of the thread (4.6).
-   Only `cancelRun` aborts a run. A channel that goes away (a closed browser tab) does not.

**Progress phases.** The service derives one `progress` event stream for every channel, so both show the same phases: `thinking` after `agent_started`, `searching_flights` after a `tool_started`, `preparing_results` after a `tool_completed`. A phase is sent only when it changes.

Rules:

-   Never accept `ownerId` or `threadId` from the browser or from the model.
-   Resolve ownership from the signed Web session or the Telegram sender.
-   Verify that the conversation belongs to that owner before loading history, reading travel state or invoking the Agent. A conversation that is not owned is reported as not found.
-   Serialize messages per conversation with a process-local lock. The lock is taken before the user message is persisted and covers the insert, the Agent run, the assistant message and the status update, so two concurrent messages are stored as User 1, Assistant 1, User 2, Assistant 2. Different conversations run concurrently.
-   A request whose `messageId` is already queued or running in this process answers `in_progress` immediately, without a write or a run. The error is retryable: once the run has finished, the same request returns the stored reply.
-   Agent failures are returned as a failed result with a safe message; they are not thrown at the adapters.
-   A cancel touches one run only. The next queued message of the same conversation runs normally, and other conversations are not affected.
-   The lock, the set of in-flight message IDs and `activeRuns` are process-local, which is correct for the single instance this service runs as (9.5).

------------------------------------------------------------------------

## 7. Channel adapters and API contracts

### 7.1 Web adapter --- REST + SSE

| Method | Endpoint | Purpose |
|---|---|---|
| `POST` | `/api/conversations` | Create a new Web conversation |
| `GET` | `/api/conversations/:id/messages` | Load the transcript |
| `POST` | `/api/conversations/:id/messages` | Send a message and receive Agent events |
| `GET` | `/api/conversations/:id/travel` | Current travel context and latest flight results |
| `POST` | `/api/conversations/:id/runs/:runId/cancel` | Cancel one running run |
| `GET` | `/healthz` | Health check, including a database ping |

The Web owner is an anonymous session in a signed, HttpOnly cookie. No login is required.

`POST .../messages` takes `{ content, clientRequestId }` and returns `text/event-stream` (Hono `streamSSE`). LangGraph events are normalized into an application-owned contract:

``` ts
type RunPhase = "thinking" | "searching_flights" | "preparing_results";

type AgentEvent =
  | { type: "agent_started"; runId: string }
  | { type: "progress"; phase: RunPhase }
  | { type: "tool_started"; tool: string }
  | { type: "tool_completed"; tool: string }
  | { type: "flight_results"; travel: TravelSnapshot }
  | { type: "token"; delta: string; restart?: true }
  | { type: "completed"; messageId: string; content: string }
  | { type: "error"; code: "llm_unavailable" | "agent_error" | "in_progress"; message: string; retryable: boolean }
  | { type: "cancelled"; runId: string };
```

The contract lives in `shared/src/contract.ts` and is the same for both channels. Exactly one terminal event ends a message: `completed`, `error` or `cancelled`. A run with a search emits, in order: `agent_started`, `progress thinking`, `tool_started`, `progress searching_flights`, `flight_results`, `tool_completed`, `progress preparing_results`, `token` (one or more), `completed`.

`token.restart` means the answer was started again (a retry or the fallback model): the client drops the text it has shown so far and continues from this token.

`GET .../travel` returns `{ travel: TravelSnapshot | null }`. It is `null` until the first search.

`POST .../runs/:runId/cancel` takes no body and only acknowledges the request. The message's own event stream then ends with `cancelled`.

| Answer | Meaning |
|---|---|
| `200 { "status": "cancelled", "runId": "…" }` | The run was active and is now aborted. Repeating the request while the run winds down returns the same body |
| `200 { "status": "not_active" }` | The run finished, its outcome was already fixed (section 6), or the run ID is unknown. Not an error: cancelling a finished run is a normal race |
| `404 { "error": { "code": "not_found", … } }` | The conversation does not belong to this session |

Errors before the stream opens are JSON `{ error: { code, message } }`: `invalid_request` (400), `not_found` (404, also for an ID that is not a UUID), `rate_limited` (429), `service_unavailable` (503).

Do not expose model reasoning, secrets, stack traces or raw tool arguments in events.

The browser's native `EventSource` cannot send a POST body, so the client consumes the stream with `fetch()` and a `ReadableStream` reader.

### 7.2 Telegram adapter --- Webhook

Use `grammy` and Telegram's actual Bot API.

-   Public HTTPS webhook at `POST /webhooks/telegram`.
-   Validate Telegram's secret token header on every request, before anything else: a request without the right token is answered 401 without reading the body and without any call to Telegram.
-   Private Direct Messages only. A group message gets one clear reply and no Agent run.
-   Non-text messages get a short reply that only text is supported.
-   Owner is `telegram:<sender id>`; the conversation is found or created by owner.
-   Use Telegram's `update_id` as the idempotency key, for messages and for button presses.
-   Acknowledge the webhook quickly and run the Agent in the background, so Telegram does not time out and redeliver.
-   Call the same `ConversationService` used by Web.
-   Show the typing action while the Agent runs and stream the reply so far into a `sendMessageDraft` preview, then deliver the final text with `sendMessage`, split at Telegram's 4096-character limit.
-   Show a run that takes longer than about a second as one status message with a Cancel button, edited as the phase changes and removed when the reply is due (section 8).
-   After a reply whose run searched and found flights, send the flights as one more message: a numbered list with inline buttons (7.5).
-   Two commands are answered without the Agent: `/start` (a greeting) and `/cancel` (cancels the user's running run, or answers "Nothing to cancel.").
-   The webhook is registered with `allowed_updates: ["message", "callback_query"]`, so button presses arrive. Any other update type is recorded as `completed` and gets no reply.
-   Do not start grammY long polling in webhook mode.

The webhook handler stays thin: validate, deduplicate, normalize, delegate. How flights and buttons look is a pure module, `channels/telegram.render.ts`, which needs no bot and no network.

### 7.3 The adapter contract

Both channels implement one contract and go through one function, so a message takes the same path whichever channel it came from.

``` ts
// backend/src/channels/adapter.ts
type ChannelAdapter<Request> = {
  channel: Channel;
  logFields(request: Request): Record<string, unknown>;      // identifiers only, never content
  toIncoming(request: Request): Promise<IncomingMessage>;    // trusted identity and text
  present(request: Request): ReplyPresenter;                 // starts showing progress
};

type ReplyPresenter = {
  onEvent?: (event: AgentEvent) => void;                     // progress, for a channel that shows it
  finish(result: ProcessResult): Promise<void>;              // the outcome, once
};

handleMessage(adapter, { service, logger }, request);
```

| | Web | Telegram |
|---|---|---|
| `toIncoming` | Session owner, validated body, `clientRequestId` as the message ID, `flightCards: true` | `telegram:<sender id>`, the user's one conversation, a new message ID, `flightCards: true` |
| `present` | Writes each event to the SSE stream in order. A write to a closed connection is ignored | Starts the typing indicator; streams `token` events into one draft preview; shows and edits the status message from `agent_started` and `progress`; keeps the run's latest `flight_results` |
| `finish` | Waits for the last write | Stops typing, drafts and the status timer and waits for the calls in flight. `cancelled`: edits the status message to "Cancelled." (or sends it), records the update, sends no reply. Otherwise: removes the status message, sends the reply or the error text within the delivery deadline, records the update, then sends the flight list when the reply was delivered and the search found flights |

`handleMessage` calls `present`, `toIncoming` and `ConversationService.processMessage`, which calls `finish` inside the conversation lock: the next message of the same conversation starts only after the previous reply was presented, so one conversation's replies (and a later reply's drafts) arrive in order. The service never waits longer than `resultTimeoutMs` (default 90 seconds) for `finish`, and a `finish` that throws is logged (`reply_presentation_failed`); either way the lock is released. It attaches the adapter's `logFields` to the message as `trace`, so the run's log lines carry the request ID (Web) or the update ID (Telegram). If any step throws, it logs `channel_message_failed`, reports the fixed `agent_error` message and finishes with a failed result.

Each adapter uses a library for the parts that are not specific to this product:

| Adapter | Library | For |
|---|---|---|
| Web | `hono-rate-limiter` | 20 messages a minute per session, in memory |
| Web | `@hono/zod-validator` | The message body |
| Web | `hono/request-id` | One ID per request on the log lines and the `X-Request-Id` header |
| Telegram | `@grammyjs/auto-retry` | Delivery retries (see 9.3) |

### 7.4 Channel-neutral conversation model

| Channel | Owner | Conversation | Agent thread |
|---|---|---|---|
| Web | `web:<session a>` | `conv-web-1` | `thread-web-1` |
| Telegram | `telegram:42` | `conv-tg-1` | `thread-tg-1` |

The same Agent serves both, and the threads stay isolated. The same person on Web and on Telegram has two separate conversations; linking them is optional in the assignment and out of scope.

### 7.5 Telegram interactions --- flight list and buttons

The flights of a search are sent as one plain-text message after the reply, rendered by the adapter from the `TravelSnapshot` (no `parse_mode`, so nothing needs escaping):

``` text
Tel Aviv → London
Outbound · Mon 7 Dec
1. El Al LY315 · 08:10–11:40 · 5h 30m · Direct · $420
2. British Airways BA164 · 16:25–19:50 · 5h 25m · Direct · $480

Tap a number for details.
```

A flight with a connection reads `1 stop (IST)`, an arrival on a later day gets ` +1` after the time, and a fare without a checked bag ends with `· no checked bag`. Options are numbered on from outbound to return. The keyboard has one row of number buttons per direction and, when the search holds two or more options, a "Compare options" row. A number opens that flight's details in the same message (route, departure, arrival, duration, layovers, aircraft, checked bag, price), with "Back to results" and "Compare options". No list is sent for `no_results` or `unsupported_route`, or when the run did not search.

A button carries references, never state, so it still works after a restart. The data is built and parsed only in `telegram.render.ts` and stays within Telegram's 64 bytes:

| Data | Action | Handling |
|---|---|---|
| `d:<key>:<flightId>` | Flight details | Edit the message in place to the details view |
| `l:<key>` | Back to results | Edit the message back to the list |
| `c:<key>` | Compare options | Run an Agent turn through `handleMessage` with a fixed comparison request, as if the user had typed it |
| `x:<runId>` | Cancel | `cancelRun(ownerId, conversationId, runId)` |

`key` names one search: `Date.parse(travel.searchedAt).toString(36)`. `flightId` is `FlightOption.id`.

Rules of the `callback_query` handler:

-   The user is whoever pressed the button (`telegram:<sender id>`), never anything in the data. Private chats only.
-   The press is handled in the background, like a message, so the webhook is acknowledged at once. A redelivered press is dropped by the `update_id` claim.
-   Every press is answered with `answerCallbackQuery` and its update is recorded. Only Compare runs the Agent.
-   Data this release did not encode: "This button no longer works."
-   A button of an older search (the key differs from the chat's current search, or nothing was searched): "These results are out of date. Ask me to search again." The keyboard is left alone: if the newer search's run is cancelled, that search is taken back and the older list is valid again.
-   A flight ID that is not in the current search: "That flight is no longer available."
-   A second tap on the same button makes Telegram answer "message is not modified"; that is ignored.
-   Compare while a comparison of the same search is running: "Already comparing…", and no second run.
-   Cancel: `cancelled` answers "Cancelling…" and the run's status message then reads "Cancelled."; `not_active` answers "Nothing to cancel." and removes the button. Pressing another user's Cancel button reaches only the presser's own conversation, so it answers "Nothing to cancel.".
-   A failure is logged as `telegram_callback_failed`, answered with "Something went wrong. Please try again." and its update is marked `failed`.

Text stays a full fallback: the list and the details are complete without buttons, the list is sent again without a keyboard if Telegram rejects the markup, and "compare them" or "details on option 2" typed as text is answered by the Agent.

------------------------------------------------------------------------

## 8. Streaming behavior

Streaming is an enhancement on top of a working basic flow, not a prerequisite for it.

### Basic flow

The message endpoint is an event stream from its first version. It emits `agent_started`, then one terminal event: `completed` (with the full reply), `error`, or `cancelled` when the user stopped the run. This is enough for a complete Web experience.

### Progressive events

Added afterwards without changing the contract:

1.  LangGraph streams model and tool events (stream modes `messages`, `tools`, `updates`, `custom`).
2.  The runner maps them to `token`, `tool_started`, `tool_completed` and `flight_results`.
3.  The Conversation Service adds `progress` events with the run's phase: `thinking`, `searching_flights`, `preparing_results` (section 6). A phase names what the assistant is doing, never what it is reasoning.
4.  React renders the reply incrementally, shows the phase as one status line and shows the flight cards as soon as the search returns.
5.  The backend persists the final assistant message, emits `completed` and closes the stream.

If a stream fails after headers were sent, emit a safe `error` event; an HTTP status can no longer replace the response. A client that disconnects does not cancel the run: the reply is still persisted and appears in the transcript.

### Cancellation

Cancelling is an explicit request for one run, identified by the `runId` that `agent_started` carried. It is a different path from a disconnect, which changes nothing about the run.

``` text
queued ──lock──▶ running ──reply returned, not cancelled──▶ settled ──stored──▶ completed
                    │                                        (cancel here: not_active)
                    ├── cancelRun ──▶ cancelling ── run unwinds ──▶ cancelled
                    └── error, not cancelled ──▶ settled ──────────▶ failed
```

| Step | What happens |
|---|---|
| Request | Web: `POST …/runs/:runId/cancel`. Telegram: the Cancel button of the status message (`x:<runId>`) or `/cancel` |
| Service | `cancelRun` aborts the run's controller with a `RunCancelledError` and returns at once (section 6) |
| Runner | `agent.stream` rejects, during a model call or a tool call alike. The turn is taken back out of the thread and the previous search is restored (4.6) |
| Tool | `search_flights` checks the signal before it writes results, so a cancelled run shows none |
| Outcome | The user message is `cancelled`, no assistant message is stored, and the one terminal event is `cancelled` |
| Channel | Web: the message is marked "Cancelled" and the composer is free. Telegram: the status message reads "Cancelled." and no reply is sent |

Guarantees: an acknowledged cancel is never followed by a stored or delivered reply, a token or a second terminal event; repeating a cancel is harmless; a cancel that comes after the outcome is fixed answers `not_active` and the reply (or the error) arrives as usual; a request that is still queued, or whose run has not started, cannot be cancelled yet.

### Telegram

Telegram is not an SSE client. Send the typing indicator while the Agent runs, stream the reply so far into a draft preview, and send the final response with `sendMessage` when it completes.

-   The draft uses one `draft_id` per response, so Telegram animates the text as it grows. The first draft is sent at once; after that at most one per `draftIntervalMs` (default 1500 ms, below Telegram's guidance of about one message per second per chat, so the final reply keeps its budget), each carrying the latest text, and never two at a time. A `restart` token replaces the draft text.
-   A draft is a 30-second preview, not a saved message. Unchanged text is sent again after `draftRefreshMs` (default 25 seconds), so the preview does not disappear during a long tool call or retry; a pending refresh never delays new text. The final `sendMessage` is always sent and is the only persisted reply.
-   Typing stops once the first draft is shown. Only the first typing failure is logged (`telegram_typing_failed`); when Telegram refuses the call (a blocked bot, a rate limit) typing stops, a network error lets it go on.
-   Typing and drafts are best effort and never retried: a 429 ends drafts for that reply at once. Only the final `sendMessage` is retried (see 9.3).
-   Blank text sends no draft. Drafts and final messages are cut at Telegram's 4096-character limit without splitting an emoji (a surrogate pair); the draft is not updated past the limit, and only the final reply is split into several messages.
-   `finish` stops the timers, aborts the request in flight and waits for it to settle before the final message, so no draft arrives during or after the reply.
-   The first failed draft is logged (`telegram_draft_failed`) and ends drafts for that reply. The agent run, the final reply and the update status are unaffected.

The status message shows the run's phase and carries the Cancel button:

-   It is sent once the run has taken `statusDelayMs` (default 1200 ms), with the current phase label ("Thinking…", "Searching flights…", "Preparing your results…") and a Cancel button for that run. A run that ends sooner gets no status message.
-   A later phase edits the same message. Status calls go one at a time and only when the label changed.
-   Each status call has its own deadline (`statusTimeoutMs`, default 5000 ms) and is never retried, so a rate limit cannot hold the reply. The calls do not use the signal that stops drafts, so the message can still be removed after the drafts were aborted.
-   When the run completes or fails, the message is deleted before the reply is sent; if Telegram refuses the delete, its Cancel button is removed instead. When the run is cancelled, the message is edited to "Cancelled." without a button; if no status message was shown, or the edit fails, "Cancelled." is sent as a message.
-   A status send that fails is not repeated for that run: it may have arrived, and a second one could show two status messages. A failure is logged (`telegram_status_failed`) and never affects the reply.

------------------------------------------------------------------------

## 9. Reliability, retries, fallback and scaling

Three different things can be retried, and they are kept separate:

| Retry | Trigger | Bound | Never |
|---|---|---|---|
| LLM request | 408, 429, 5xx, network errors | `LLM_MAX_RETRIES` (default 2), exponential backoff with jitter, honors `Retry-After` | Invalid requests, authentication failures, other permanent 4xx |
| Tool | Nothing for the in-memory dataset | This is where a real provider's transient retry would go | Errors caused by the model's arguments |
| Telegram delivery | A `sendMessage` that Telegram answered with 429 or 5xx | Two more attempts; waits Telegram's `retry_after` up to 30 seconds; the whole delivery within `deliveryTimeoutMs` (60 seconds) | Running the Agent again; a request that got no answer; typing actions, drafts, the status message and button answers |

### 9.1 LLM failures

-   Each Agent run has a timeout (`LLM_TIMEOUT_MS`, default 30000).
-   Retries go through `modelRetryMiddleware`, because streamed Gemini calls have no built-in retry. Gemini errors expose the HTTP status as `statusCode`.
-   A model call that fails on the main model is answered by the fallback model (`gemini-3.5-flash-lite`) through `modelFallbackMiddleware`. The user sees an answer, not an error.
-   With the current configuration (`GEMINI_MODEL=gemini-3.5-flash-lite`) the main model is the fallback model, so there is no fallback and no 10-second limit: a transient failure is covered by the retries only. Setting `GEMINI_MODEL` to another model brings both back. The points below describe that case.
-   The fallback only answers a call that failed, and a slow model does not fail. So one call of the main model may take 10 seconds (`MAIN_MODEL_TIMEOUT_MS` in `model.ts`); after that it counts as failed and the fallback answers. The cost: a main-model answer that needs more than 10 seconds is dropped. The limit applies only when there is a fallback.
-   If both models are unavailable or the quota is exhausted after the bounded retries, the user gets a clear temporary-unavailability message and can retry.
-   Limits: the fallback is another Gemini model on the same key, so it does not cover an outage of the provider or an exhausted key. When the main model fails partway through a streamed answer, the Web UI shows the text it had written until the fallback's first token arrives; that token carries `restart`, so the partial text is replaced, not continued. The same holds for a retry. The stored reply and the Telegram reply hold only the final answer.
-   Time budget: with a main model that hangs, every model call costs 10 seconds plus the fallback's answer. A turn of two model calls (a search) fits in the 30-second run limit; a turn of three (a search the model has to correct) may not, and then ends as `llm_unavailable`. A retry continues from the stored tool results.
-   Every model step that hands over to the fallback logs one `model_fallback_started` and one outcome, also across retries; a main call that failed because the run was already cancelled logs `model_fallback_skipped` instead (see 9.6).

### 9.2 Tool and flight-search failures

-   Arguments are validated with Zod before the tool runs; an invalid call goes back to the model as a correction.
-   A backend rule violation returns a structured `invalid_search` result the assistant can explain.
-   No results and unsupported routes are normal outcomes, not errors (see 4.4).
-   An unexpected exception is converted into a fixed, safe tool error. The raw error text is logged, not shown to the model or the user.
-   Any future tool that changes something outside the conversation would need an idempotency key and explicit user confirmation. None exists in the MVP.

### 9.3 Telegram delivery failures

-   The assistant reply is persisted before delivery.
-   Delivery is retried with the same stored reply, by `@grammyjs/auto-retry`: after a rate limit (429) for as long as Telegram asks, up to 30 seconds, and after a Telegram server error (5xx).
-   A request that got no answer from Telegram (a network error) is not sent again: Telegram may already have delivered it, and the released plugin would retry it without a limit.
-   The whole delivery, rate-limit waits included, has a deadline (`deliveryTimeoutMs`, 60 seconds), so one chat's failure cannot hold its conversation for long.
-   An update is marked `completed` only after every chunk of the reply was sent. A failed delivery is logged with the update ID (`telegram_delivery_failed`, with a `reason` category, and `deliveryTimeoutMs` when the deadline passed). The stored reply is kept and the Agent is not rerun.
-   Incoming `update_id` values are deduplicated so a redelivered update never triggers a second run.
-   Interface courtesies are never retried: `sendChatAction`, `sendMessageDraft`, `answerCallbackQuery`, `editMessageText`, `editMessageReplyMarkup` and `deleteMessage`. A rate limit ends them at once instead of spending the chat's budget, which the reply needs.
-   The flight list is sent once, after its reply was delivered. If Telegram rejects the keyboard (400), the same text is sent without it. Any other failure is logged (`telegram_flight_list_failed`) and not retried, because the list may have arrived; it never changes the update's status. A reply that is delivered later is followed by the chat's current flight list, when that search is not older than the message.

**Later delivery.** Telegram does not redeliver an update the webhook already acknowledged, so the application sends a stored reply again itself, without the Agent:

| Failure | Telegram got it? | Outcome |
|---|---|---|
| 429 (including a `retry_after` above 30 s), 5xx after the in-request retries | No | `retrying` |
| The deadline ended a wait between attempts (`aborted_wait`) | No, no request was in flight | `retrying` |
| 400 / 403 (chat not found, bot blocked) | No, and never will | `failed` |
| No answer (`network`, or cut off mid-request) | Unknown | `failed`: at most once, never a duplicate |

-   The update row keeps what a later attempt needs: `chat_id`, `reply_message_id` (the reply stays in `messages`), `delivered_chunks`, `attempts`, `next_attempt_at` and `last_error` (a category, never content). Only a stored reply is sent again; a fixed text (an error, the greeting) is not.
-   Triggers, with no periodic job yet: once at start-up, and on the same chat's next message, before its reply and inside the conversation lock, so the older reply arrives first.
-   One attempt claims its row atomically (`for update skip locked`), so two triggers never send the same reply. It resumes after the chunks Telegram already accepted.
-   The first later attempt is due at once, then 30 seconds and 2 minutes later; Telegram's `retry_after` wins when longer. After 3 later attempts, or when the reply is older than 24 hours or was deleted, the update is `failed` and `telegram_delivery_abandoned` is logged.
-   At start-up, updates a previous process left `processing` are marked `failed` (`interrupted`).
-   Trade-offs: a reply is retried only at the next start-up or when the user writes again; a user who never writes again waits for the next deploy. A periodic job would call the same `retryDeliveries`. A reply with an unknown outcome is lost rather than duplicated. An old reply delivered on the next message arrives just before that message's reply and adds at most one delivery deadline to it.

### 9.4 Database failures

-   Startup fails clearly if migrations or `PostgresSaver.setup()` fail.
-   The pool has an `error` listener, so a dropped idle connection (Neon scale-to-zero) does not crash the process.
-   If the database is unreachable for a Web request, the response is 503 `service_unavailable` and `/healthz` reports unavailable.
-   If the Telegram dedupe insert itself fails, the webhook answers with an error status so Telegram redelivers later.
-   A database failure during a run fails that run; the user message is `failed` and can be retried.

### 9.5 Concurrency and scaling

**MVP:** one long-running Node service, one PostgreSQL database, one small connection pool, sequential runs within a conversation, concurrent runs across conversations, no Redis and no distributed queue.

**Beyond one instance:** the conversation lock, the set of in-flight message IDs, the run registry used by Cancel and the "already comparing" set are process-local. With a second instance a cancel could reach a process that does not hold the run and would answer `not_active`. Replace them with PostgreSQL-backed coordination or a durable queue, keep Telegram deduplication in PostgreSQL, add per-user and provider rate limits, and consider a worker only when runs become long-running. Do not scale horizontally before concurrency and idempotency are tested. The options are compared in `docs/04-next-decisions.md`.

### 9.6 Logging

Log structured metadata: `requestId`, `runId`, `conversationId`, `channel`; run duration and outcome; tool name, duration and outcome; Telegram update ID and delivery status. The run's lines (`agent_run_completed`, `agent_run_failed`, `agent_run_cancelled`, `tool_completed`) carry the adapter's identifiers too: the request ID on Web, the update ID on Telegram.

A cancel is logged as `agent_run_cancelled` (info), not as a failure. If the cancelled turn could not be taken back out of the thread, `cancelled_turn_rollback_failed` (error) is written and the cancel still completes.

When a call of the main model fails and the fallback model takes over, this line is written:

``` json
{ "level": "warn", "event": "model_fallback_started", "requestId": "…", "runId": "…", "conversationId": "…", "channel": "web",
  "primaryModel": "gemini-3.5-flash", "fallbackModel": "gemini-3.5-flash-lite", "reason": "timeout" }
```

It is followed by one outcome with the same fields: `model_fallback_succeeded` (info) when the fallback answered, or `model_fallback_failed` (error, with the fallback's `reason`). Each is written at most once per model step, however many retries the step takes. When the main call failed because the run had already timed out or was cancelled, `model_fallback_skipped` (warn) is written instead, since no fallback can answer then.

`reason` is a category: `timeout`, `http_<status>`, `network` or the error's name. The error's message is not logged on these lines.

Telegram delivery lines carry the update ID and a `reason` category: `telegram_delivery_failed` (error), `telegram_delivery_retry_scheduled` (warn), `telegram_delivery_retried` (info), `telegram_delivery_abandoned` (error, with `attempts`).

Telegram interaction lines carry the update ID: `telegram_status_failed` (warn, a status message call), `telegram_flight_list_failed` (error), `telegram_callback_failed` (error, a button press) and `telegram_callback_answer_failed` (warn).

Never log API keys, session cookies or message content.

------------------------------------------------------------------------

## 10. Backend folder structure

``` text
backend/src/
├── app.ts
├── server.ts
├── config/
│   └── env.ts
├── channels/
│   ├── adapter.ts            # the contract both channels implement, and handleMessage
│   ├── web.routes.ts         # REST, SSE and the cancel route
│   ├── telegram.webhook.ts   # messages, button presses, status message, delivery
│   ├── telegram.render.ts    # flight list and details text, keyboards, callback data
│   └── telegram.updates.ts   # update deduplication and delivery state
├── conversations/
│   ├── conversation.service.ts
│   ├── conversation.repository.ts
│   └── message.repository.ts
├── agent/
│   ├── agent.ts
│   ├── model.ts
│   ├── checkpointer.ts
│   ├── prompt.ts
│   ├── errors.ts
│   └── tools/
│       ├── searchFlights.ts
│       └── sampleFlights.ts
├── db/
│   ├── pool.ts
│   ├── migrate.ts
│   └── migrations/
│       └── index.ts
├── middleware/
│   └── web-session.ts
└── observability/
    └── logger.ts
```

------------------------------------------------------------------------

## 11. Backend tests and acceptance criteria

Focused tests, all runnable without a network (PGlite for the database, a scripted fake model, a fake Telegram API):

1.  **Isolation:** two Web users cannot read or write each other's conversations, and two Telegram users get separate Agent threads.
2.  **Follow-up context:** the reference scenario. After a search, "increase my budget to $600" produces a second `search_flights` call with the same route and date and the new budget.
3.  **Flight tool:** correct filtering and sorting, argument validation, the backend rules in 4.4, and the `no_results` and `unsupported_route` outcomes.
4.  **LLM failure:** a timeout or quota error produces a `failed` user message and a retryable error; retrying does not create a second user message.
5.  **Tool failure:** an exception in the tool produces a safe, understandable reply and leaks no internal error text.
6.  **Duplicate Telegram update:** the same `update_id` triggers exactly one Agent run.
7.  **Web streaming:** the stream emits progress and ends with `completed` or `error`.
8.  **Telegram delivery failure:** a failed send is retried and never reruns the Agent.
9.  **Progress:** the service reports thinking, searching and preparing in order, each once, and the Web stream carries them between the run's events.
10. **Cancellation:** a run is cancelled during a model call and during a search; no event follows the cancel but `cancelled`; nothing is stored when the run answers late; a repeated cancel answers the same; a cancel after the outcome is fixed is refused; another conversation's run cannot be cancelled; the next queued message still runs; the cancelled turn and its search are gone from the thread.
11. **Disconnect:** a browser that disconnects mid-run does not cancel it, and the reply is stored.

Not covered by a test yet: the Telegram flight list, status message, button presses and `/cancel`, and the rendering module. One existing Telegram test still asserts the earlier behavior (`flightCards` undefined) and fails. See `docs/04-next-decisions.md`, decision 1.

**Backend is complete when:** both adapters call the same Conversation Service; Agent state, including the travel context, persists in PostgreSQL; isolation and failure behavior are tested; the Web endpoint streams events; Telegram receives real replies through its API.

------------------------------------------------------------------------

## 12. Official technical references

-   [LangChain `createAgent` API](https://reference.langchain.com/javascript/langchain/index/createAgent)
-   [LangChain Google integration (`ChatGoogle`)](https://reference.langchain.com/javascript/langchain-google)
-   [LangGraph PostgreSQL checkpointer](https://reference.langchain.com/javascript/langchain-langgraph-checkpoint-postgres)
-   [LangGraph PostgresSaver API](https://langchain-ai.github.io/langgraphjs/reference/classes/langgraph-checkpoint-postgres.PostgresSaver.html)
-   [Hono Streaming / SSE helper](https://hono.dev/docs/helpers/streaming)
-   [grammY webhook callback](https://grammy.dev/ref/core/webhookcallback)
