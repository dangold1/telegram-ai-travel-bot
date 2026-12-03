# 02 --- Frontend Specification

**Project:** Navan --- The Channels Challenge\
**Product:** Navan Travel Assistant --- a conversational AI assistant for planning business flights\
**Stage:** 2 of 2 --- Web Travel Chat UI\
**Status:** Implementation specification (scope-refined)\
**Primary goal:** Build a lightweight React chat that talks to the same backend Agent used by Telegram, shows the conversation history, and presents flight results in a structured way.

------------------------------------------------------------------------

## 1. Scope and assignment requirements

### 1.1 Required by the assignment

A lightweight React + TypeScript Web experience where users can:

-   Message the same assistant that is available through the messaging platform.
-   See their conversation history.
-   Understand when a message is loading, completed or failed.
-   Continue a conversation with contextual follow-up messages.

### 1.2 Travel-specific presentation (our choice)

The Web UI is a chat first. Three small travel elements are added where they make the conversation easier to follow:

-   A compact travel context summary once a search has run.
-   Structured flight result cards for the latest search.
-   Simple comparison cues on those cards.

The Web UI is one channel. It contains no Agent logic, never calls Gemini, and implements no tools. It is independent of LangChain, LangGraph and the database.

### 1.3 Not part of the first version

-   A trip-management or booking dashboard, saved trips, or a search form that replaces the conversation.
-   Booking, payment or seat selection.
-   Telegram UI embedded in the website.
-   Web-to-Telegram account linking or conversation handoff.
-   A history of earlier searches as cards. The cards show the latest search only; earlier results remain as text in the transcript.
-   Complex animations, analytics or a full design system.
-   Cancellation and interruption controls. These are optional enhancements.

------------------------------------------------------------------------

## 2. Frontend stack

| Layer | Technology | Responsibility |
|---|---|---|
| Framework | React | UI components and state |
| Language | TypeScript 7 | Typed props, API and events |
| Build tool | Vite | Local development and production build |
| Styling | Tailwind CSS | Responsive styling |
| Components | shadcn/ui (selectively) | Input, Button, ScrollArea and basic primitives |
| API | Native `fetch` | REST requests |
| Streaming | `fetch` + `ReadableStream` | Consume the POST SSE response |
| State | React hooks | Conversation, stream and travel state |
| Tests | Vitest 5 + React Testing Library | UI behavior |

Keep the frontend deliberately small. No Redux, state library or server-state framework unless the implementation shows a concrete need.

------------------------------------------------------------------------

## 3. UX requirements

### 3.1 Main chat screen

1.  **Header**
    -   Assistant name: `Travel Assistant`.
    -   Small status indicator such as `Online` or `Temporarily unavailable`.
    -   New conversation action.
2.  **Travel context summary**
    -   Hidden until the first search.
    -   One compact line: route, departure date, return date if any, budget, stop preference and `Business` for a business-class search.
3.  **Conversation history**
    -   User and assistant messages in chronological order, with a clear visual difference between roles.
    -   Readable line wrapping; assistant text is rendered as plain text.
    -   Scroll to the latest message when appropriate.
    -   Prior messages are loaded when an existing conversation is reopened.
4.  **Flight results**
    -   Cards for the latest search, shown below the conversation history.
    -   Grouped as `Outbound` and `Return` when the search has a return date.
    -   Each card shows airline and flight number, departure and arrival times, duration, number of stops with the layover airports ("1 stop via IST"), the aircraft, "Checked bag included" or "No checked bag", and price with currency. A business fare carries a `Business` label.
    -   Comparison cues: `Cheapest`, `Fastest` and `Fewest stops` badges, computed in the browser from the listed options. Deeper comparison is asked in the chat.
    -   Empty states: "No flights match these filters" with the cheapest available price when provided, and "This route is not available" with "Flights from {origin} go to: …" when the origin is known (`destinationsFromOrigin`), or the supported cities otherwise.
5.  **Composer**
    -   Multiline text input and Send button.
    -   Enter sends; Shift+Enter inserts a newline.
    -   Submission is disabled for empty or whitespace-only messages.
    -   Accidental duplicate submissions are prevented.
6.  **Loading and progress**
    -   An immediate pending state after sending.
    -   A typing indicator while the Agent is running.
    -   Tool progress in user-friendly language, for example `Searching flights…`.
    -   No model reasoning or raw tool arguments.
7.  **Success**
    -   The completed assistant response is appended.
    -   The composer is cleared and stays usable for a follow-up.
8.  **Error**
    -   A concise, actionable error message.
    -   The submitted text is preserved so it can be retried.
    -   A Retry action when the error is retryable.
    -   Temporary service failure is distinguished from invalid input where possible.

### 3.2 Suggested layout

``` text
┌──────────────────────────────────────────────────────────┐
│ Travel Assistant                    ● Online   [New chat] │
├──────────────────────────────────────────────────────────┤
│ Tel Aviv → London · Mon 7 Dec · up to $600 · direct       │
├──────────────────────────────────────────────────────────┤
│                                                          │
│  Assistant: Sure! What's your maximum budget?            │
│                                                          │
│                       User: Up to $500, preferably       │
│                             direct.                      │
│                                                          │
│  Assistant: I found two direct options...                │
│                                                          │
│  ┌──────────────────────────┐ ┌────────────────────────┐ │
│  │ El Al LY315   [Cheapest] │ │ British Airways BA164  │ │
│  │ 08:10 → 11:40 · 5h 30m   │ │ 16:25 → 19:50 · 5h 25m │ │
│  │ Direct                   │ │ Direct       [Fastest] │ │
│  │ Boeing 787-8             │ │ Airbus A321neo         │ │
│  │ Checked bag     $420 USD │ │ Checked bag   $480 USD │ │
│  └──────────────────────────┘ └────────────────────────┘ │
│                                                          │
│  [Searching flights…]                                    │
├──────────────────────────────────────────────────────────┤
│  Ask about your trip...                         [Send]   │
└──────────────────────────────────────────────────────────┘
```

The interface is responsive for desktop and mobile; cards stack in one column on a narrow viewport. A complete, understandable interaction matters more than visual complexity.

------------------------------------------------------------------------

## 4. Component architecture

``` text
ChatPage
├── ChatHeader
├── TravelContextSummary
├── MessageList
│   ├── MessageBubble
│   ├── StreamingMessage
│   └── TypingIndicator
├── FlightResults
│   └── FlightCard
├── MessageComposer
└── ErrorBanner
```

### 4.1 Component responsibilities

| Component | Responsibility |
|---|---|
| `ChatPage` | Own the active conversation and coordinate the hooks |
| `ChatHeader` | Assistant identity, service status and the new-conversation action |
| `TravelContextSummary` | Show the current route, dates, budget and stop preference |
| `MessageList` | Render ordered messages, the streaming reply and the typing indicator; handle scrolling and the empty state |
| `MessageBubble` | Render one user or assistant message |
| `StreamingMessage` | Render the incremental assistant response |
| `TypingIndicator` | Show that the Agent is processing, with the tool progress label |
| `FlightResults` | Render the latest search as cards, with grouping, badges and empty states |
| `FlightCard` | Render one flight option |
| `MessageComposer` | Capture and submit user text |
| `ErrorBanner` | Explain a failure and expose retry |

------------------------------------------------------------------------

## 5. TypeScript contracts and component props

### 5.1 UI models

``` ts
export type MessageRole = "user" | "assistant";

export type MessageStatus = "pending" | "completed" | "failed";

export type ChatMessage = {
  id: string;
  conversationId: string;
  role: MessageRole;
  content: string;
  status: MessageStatus;
  createdAt: string;
};

export type ChatStatus = "idle" | "connecting" | "streaming" | "completed" | "error";

export type AgentProgress = {
  label: string;
  tool?: string;
};

export type ChatError = {
  code: string;
  message: string;
  retryable: boolean;
};
```

### 5.2 Travel models

These are the backend contract (document 01, section 4.3). The frontend imports the types from the `shared` workspace package (`@app/shared/contract`), type-only, so nothing is copied and no validation code reaches the bundle. Date and time formatting comes from the same package (`@app/shared/time`).

``` ts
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
  durationMinutes: number;
  stops: number;
  layovers: { city: string; code: string; minutes: number }[];
  aircraft: string;
  cabin: "economy" | "business";
  checkedBag: boolean;
  price: number;
  currency: "USD";
};

export type TravelSnapshot = {
  context: TravelContext;
  status: "ok" | "no_results" | "unsupported_route";
  outbound: FlightOption[];
  inbound: FlightOption[];
  cheapestAvailablePrice?: number;
  supportedCities?: string[];
  destinationsFromOrigin?: string[];
  searchedAt: string;
};

export type FlightBadge = "cheapest" | "fastest" | "fewest_stops";
```

### 5.3 `ChatPage` props

``` ts
export type ChatPageProps = {
  initialConversationId?: string;
};
```

### 5.4 `ChatHeader` props

``` ts
export type ChatHeaderProps = {
  available: boolean;
  onNewConversation: () => void;
};
```

### 5.5 `TravelContextSummary` props

``` ts
export type TravelContextSummaryProps = {
  context: TravelContext | null;   // renders nothing when null
};
```

### 5.6 `MessageList` props

``` ts
export type MessageListProps = {
  messages: ChatMessage[];
  streamingText?: string;
  progress?: AgentProgress | null;
  status: ChatStatus;
};
```

### 5.7 `MessageBubble` props

``` ts
export type MessageBubbleProps = {
  message: ChatMessage;
};
```

### 5.8 `FlightResults` and `FlightCard` props

``` ts
export type FlightResultsProps = {
  travel: TravelSnapshot | null;   // renders nothing when null
};

export type FlightCardProps = {
  flight: FlightOption;
  badges: FlightBadge[];
};
```

Badges are computed by a pure helper, `flightBadges(flights: FlightOption[]): Record<string, FlightBadge[]>`, per direction. A badge is shown only when the list has more than one option.

### 5.9 `MessageComposer` props

``` ts
export type MessageComposerProps = {
  value: string;
  disabled: boolean;
  placeholder?: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
};
```

### 5.10 `ErrorBanner` props

``` ts
export type ErrorBannerProps = {
  message: string;
  retryable: boolean;
  onRetry?: () => void;
  onDismiss?: () => void;
};
```

Do not pass an LLM client, Telegram bot, database connection or LangGraph object into any frontend component.

------------------------------------------------------------------------

## 6. Frontend hooks

### `useConversation`

Creates a conversation when the user starts a new chat, loads the history, tracks the active `conversationId` (kept in `localStorage` so a reload reopens it), and handles loading and fetch errors.

``` ts
type UseConversationResult = {
  conversationId: string | null;
  messages: ChatMessage[];
  isLoading: boolean;
  error: string | null;
  createConversation: () => Promise<void>;
  loadConversation: (id: string) => Promise<void>;
  appendMessage: (message: ChatMessage) => void;
};
```

### `useChatStream`

Submits a user message, consumes the SSE response, appends token deltas, exposes tool progress, handles completion and errors, and aborts the stream reader on unmount.

``` ts
type UseChatStreamResult = {
  status: ChatStatus;
  streamingText: string;
  progress: AgentProgress | null;
  error: ChatError | null;
  sendMessage: (content: string) => Promise<void>;
  retry: () => Promise<void>;
};
```

-   Each send generates a `clientRequestId`. `retry` sends the same content with the same `clientRequestId`, so the backend never stores a second user message.
-   Aborting the HTTP stream is not presented as cancelling the Agent run. Real cancellation needs backend support and is outside the first version.

### `useTravel`

Holds the latest `TravelSnapshot` for the active conversation.

``` ts
type UseTravelResult = {
  travel: TravelSnapshot | null;
  setTravel: (travel: TravelSnapshot) => void;   // called on a flight_results event
  reload: () => Promise<void>;                   // GET /api/conversations/:id/travel
};
```

It loads once when a conversation is opened and is updated by every `flight_results` event. Starting a new conversation resets it to `null`.

------------------------------------------------------------------------

## 7. Backend API integration

The frontend uses the shared Backend API with same-origin requests.

| Method | Endpoint | Frontend usage |
|---|---|---|
| `POST` | `/api/conversations` | Create a conversation |
| `GET` | `/api/conversations/:id/messages` | Load the transcript |
| `POST` | `/api/conversations/:id/messages` | Submit a message and receive SSE |
| `GET` | `/api/conversations/:id/travel` | Load the travel context and latest flight results |

Errors outside the stream are JSON `{ "error": { "code": "...", "message": "..." } }` with status 400, 404, 429 or 503.

### 7.1 Create conversation

``` http
POST /api/conversations
```

``` json
{
  "id": "conversation-uuid",
  "createdAt": "2026-12-02T10:00:00.000Z"
}
```

The server derives the owner from the Web session cookie. The browser never sends an `ownerId` or a LangGraph `thread_id`.

### 7.2 Load history

``` json
{
  "conversationId": "conversation-uuid",
  "messages": [
    {
      "id": "message-1",
      "role": "user",
      "content": "I need a flight from Tel Aviv to London next Monday.",
      "status": "completed",
      "createdAt": "2026-12-02T10:01:00.000Z"
    }
  ]
}
```

### 7.3 Load travel context

``` json
{
  "travel": {
    "context": {
      "origin": "Tel Aviv",
      "destination": "London",
      "departureDate": "2026-12-07",
      "maxBudget": 600,
      "currency": "USD",
      "maxStops": 0,
      "cabin": "economy"
    },
    "status": "ok",
    "outbound": [
      {
        "id": "LY315-2026-12-07",
        "airline": "El Al",
        "flightNumber": "LY315",
        "origin": { "city": "Tel Aviv", "code": "TLV" },
        "destination": { "city": "London", "code": "LHR" },
        "departureTime": "2026-12-07T08:10",
        "arrivalTime": "2026-12-07T11:40",
        "durationMinutes": 330,
        "stops": 0,
        "layovers": [],
        "aircraft": "Boeing 787-8",
        "cabin": "economy",
        "checkedBag": true,
        "price": 420,
        "currency": "USD"
      }
    ],
    "inbound": [],
    "searchedAt": "2026-12-02T10:02:00.000Z"
  }
}
```

`travel` is `null` until the first search in the conversation.

### 7.4 Send message and consume SSE

``` http
POST /api/conversations/:id/messages
Content-Type: application/json
Accept: text/event-stream
```

``` json
{
  "content": "What if I increase my budget to $600?",
  "clientRequestId": "client-generated-uuid"
}
```

Events:

| Event | Data | UI effect |
|---|---|---|
| `agent_started` | `{ runId }` | Show the typing indicator |
| `tool_started` | `{ tool }` | Show `Searching flights…` |
| `tool_completed` | `{ tool }` | Clear the tool progress label |
| `flight_results` | `{ travel }` | Update the summary and the flight cards |
| `token` | `{ delta, restart? }` | Append to the streaming reply. With `restart: true` the answer was started again (a retry or the fallback model): drop the text shown so far, then append |
| `completed` | `{ messageId, content }` | Finalize the assistant message |
| `error` | `{ code, message, retryable }` | Show the error banner, keep the draft |

Example stream:

``` text
event: agent_started
data: {"runId":"run-123"}

event: tool_started
data: {"tool":"search_flights"}

event: flight_results
data: {"travel":{"context":{...},"status":"ok","outbound":[...],"inbound":[],"searchedAt":"..."}}

event: tool_completed
data: {"tool":"search_flights"}

event: token
data: {"delta":"With a $600 budget there are three direct options..."}

event: completed
data: {"messageId":"message-4","content":"With a $600 budget there are three direct options..."}
```

The only guaranteed event is the last one, `completed` or `error`. A run that starts sends `agent_started` first; a request answered without a run (a repeated request, `in_progress`) does not. The client must work when no `token`, tool or `flight_results` event arrives: `completed` carries the full reply.

The reply text does not list the flights: the Web adapter tells the agent that this chat shows flight cards, so the assistant summarizes what matched and what stands out, and the cards carry the details (document 01, section 4.5).

The client must:

-   Check `response.ok` before reading the stream.
-   Parse SSE frames safely across chunk boundaries.
-   Treat a stream that closes without a terminal event as a retryable error.
-   Use `completed.content` as the final text and avoid appending a duplicate assistant message.
-   Use `fetch` with a `ReadableStream` reader. Native `EventSource` cannot send a POST body. The stream is parsed with `eventsource-parser`.
-   An `in_progress` error is retryable: once the earlier run has finished, Retry returns its stored reply.

------------------------------------------------------------------------

## 8. State and interaction rules

| State | UI behavior |
|---|---|
| `idle` | Composer enabled |
| `connecting` | Pending assistant row |
| `streaming` | Tokens appended, tool progress shown, cards updated when results arrive |
| `completed` | Message finalized, composer enabled |
| `error` | Error shown, submitted text preserved, Retry offered when `retryable` |

-   The composer is disabled while a message is being processed. This gives predictable sequential behavior; handling a new message during a run is an optional enhancement.
-   The summary and cards always reflect the latest search. A search with no results replaces the cards with the empty state.
-   On reload, the transcript comes from `GET .../messages` and the summary and cards from `GET .../travel`.
-   New conversation clears the transcript, the summary and the cards.
-   A stable message ID from the backend is used once a message is persisted. The user message's ID is its `clientRequestId`.

------------------------------------------------------------------------

## 9. Frontend security and quality

-   No `GOOGLE_API_KEY`, Telegram token or database credentials in Vite environment variables.
-   Conversation IDs are untrusted input; authorization is done by the backend.
-   Same-origin API requests with the HttpOnly session cookie.
-   Assistant content and flight data are rendered as text. No `dangerouslySetInnerHTML`.
-   Keyboard accessibility and visible focus states.
-   Network disconnects never silently lose the user's draft.

------------------------------------------------------------------------

## 10. Frontend tests and acceptance criteria

Test:

1.  Empty and whitespace-only messages cannot be sent.
2.  Submitting a message shows the loading state.
3.  Token events update the assistant message incrementally.
4.  `completed` finalizes the assistant message, also when no token event arrived.
5.  An SSE error shows the error state, preserves the user's draft, and Retry reuses the same `clientRequestId`.
6.  A previous conversation loads its messages in chronological order.
7.  A `flight_results` event renders the travel summary and one card per option with airline, times, duration, stops with layover airports, aircraft, checked bag and price.
8.  `no_results` and `unsupported_route` render their empty states.
9.  Reopening a conversation restores the summary and cards from the travel endpoint.
10. A new conversation resets the transcript, the summary and the cards.
11. `flightBadges` marks the cheapest, fastest and fewest-stops options and returns no badges for a single option.
12. The UI remains usable on a narrow mobile viewport.

**Frontend is complete when:** a reviewer can open the Web URL, ask for a flight, answer a clarification, see the options as cards, change a requirement in a follow-up, observe loading and streaming, and understand an error without developer tools.

------------------------------------------------------------------------

## 11. Official technical references

-   [React documentation](https://react.dev/learn)
-   [Vite documentation](https://vite.dev/guide/)
-   [Hono Streaming / SSE helper](https://hono.dev/docs/helpers/streaming)
-   [LangChain `createAgent` and streaming](https://reference.langchain.com/javascript/langchain/index/createAgent)
