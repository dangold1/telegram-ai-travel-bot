# Channel-Native Interactions and Progress & Control Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Finish the two optional assignment requirements: native Telegram inline keyboards for flight results (details, compare), and a full run lifecycle (progress phases, explicit cancellation by run ID) on Web and Telegram.

**Architecture:** The shared `ConversationService` gains a run registry, derived `progress` events and `cancelRun`; the agent runner accepts an abort signal and can discard a cancelled turn from the LangGraph thread. Each channel adapter renders progress and cancel in its own way: the Web adapter through SSE plus one new route, the Telegram adapter through one editable status message, an adapter-rendered flight list with an inline keyboard, and a callback-query handler. No new dependency, table or infrastructure.

**Tech Stack:** Hono 4 + SSE, LangGraph 1.7 / `langchain` 1.6 `createAgent`, grammY 1.48, PostgreSQL (`pg`, PGlite in tests), React 19 + Vite, Vitest.

**Spec:** the request in this conversation (sections 1 to 5), `docs/The_Channels_Challenge__…pdf` page 2 "Nice-to-haves", and `docs/03-architecture-stack-delivery.md` §11.2.

## Context

Doc 03 §11.2 marks both nice-to-haves "Partial": Web has flight cards and tool progress, Telegram has plain text and a typing indicator, and nothing can be cancelled. The assignment grades integration quality and conversation handling, so the remaining work is to make Telegram interactive in its native way and to give both channels a real, safe Cancel.

Decisions already taken with the user: (1) Flight Details is rendered by the Telegram adapter from agent state, Compare runs as a normal agent turn; (2) the Telegram flight list is rendered by the adapter and Telegram declares `flightCards: true`; (3) the Telegram status message is deleted on completion and edited to "Cancelled." on cancel; (4) a new `cancelled` message status with migration 003.

## 1. Current implementation versus remaining work

| Area | Exists today | Missing (this plan) |
|---|---|---|
| Events | `agent_started {runId}`, `tool_started/completed`, `flight_results`, `token`, `completed`, `error` (`shared/src/contract.ts:82`) | `progress {phase}`, `cancelled {runId}` |
| Run ID | Generated in `handle()` (`conversation.service.ts:120`), used only in logs and `agent_started` | Registry keyed by conversation, used to cancel |
| Cancellation | None. `agent.stream` gets only `timeout` (`agent.ts:209`) | Signal to LangGraph and tools, `cancelRun`, thread rollback, `cancelled` status |
| Disconnect | Web adapter ignores a closed stream; run continues (`web.routes.ts:41`) | Unchanged, plus a regression test |
| Web UI | "Thinking…" / "Searching flights…" in `TypingIndicator`; no Cancel | Phase labels, Cancel button, cancelled state |
| Telegram reply | LLM free text, `sendMessage` with empty options, `message_id` discarded (`telegram.webhook.ts:149`) | Adapter-rendered flight list + inline keyboard |
| Telegram progress | Typing indicator and draft preview | One status message, edited per phase, with Cancel |
| Telegram input | `message` only; `/start` by string match; catch-all marks other updates completed | `callback_query` handler, `/cancel`, `allowed_updates` |
| Flight lookup | Latest snapshot in agent state via `service.getTravel`; `FlightOption.id`; `searchedAt` | Callback data that references them, stale detection |

Verified against the installed packages before writing this plan: `agent.stream(input, { signal })` rejects within milliseconds with the abort reason itself, even when a tool ignores the signal, and writes nothing afterwards; tools get the signal as `runtime.signal`; a run aborted during a tool leaves `[human, ai(tool_calls)]` in the thread, which breaks the next model call; `agent.graph.updateState(cfg, { messages: [RemoveMessage…], travel }, "model_request")` removes them and sets `travel` (`null` clears it), for a first turn too; a `RemoveMessage` placed before the new human message in the stream input is applied as well. `updateState(…, "__input__")` does not work for this.

An independent design review then found, and this plan now covers: a failure path that could still be cancelled, a rollback rule that could delete an older completed turn, unbounded Telegram status calls, a flight list lost on deferred delivery, and the existing tests the change breaks.

## Global Constraints

- No new dependency, table, queue, Redis, BullMQ or Telegram Mini App. No booking flow.
- Gemini configuration (`backend/src/agent/model.ts`) is not touched.
- `frontend/src/components/FlightCard.tsx`, `FlightResults.tsx` and `frontend/src/lib/flights.ts` are not edited.
- Adapters hold no prompt, tool or business rule. Events, responses and logs never carry reasoning, raw tool arguments, stack traces or message content.
- Closing a Web tab never cancels a run. Only `cancelRun` aborts a run's controller.
- Telegram text stays plain (no `parse_mode`), so nothing needs escaping.
- Backend relative imports use `.js`; frontend imports are extensionless. Tests use plain-English names.
- **No commits, staging, worktrees or pushes.** The skill's per-task commit step is replaced by "run the task's tests"; changes stay uncommitted for review. Files are edited with Edit/Write only, each file as few times as possible.
- New files: exactly `backend/src/channels/telegram.render.ts` and `backend/tests/telegramRender.test.ts` (a pure module the 390-line adapter should not absorb).

## Review Focus

Inputs the spec implies but does not name; each has a test in the task that owns the code.

1. A button pressed on a flight list after the server restarted: must still work, because nothing about it lives in memory (Task 9).
2. A search that returns `no_results` or `unsupported_route`: plain text reply, no list message, no keyboard (Task 8).
3. A message queued behind a run that gets cancelled: it runs normally and is not cancelled itself (Task 3).
4. A cancelled message sent again with the same `clientRequestId`: runs fresh, one user row, no stale answer from the thread (Task 3).
5. Cancel clicked before the run ID is known (request still connecting or queued): no button, no request (Task 5).

---

## 2. API and event contracts

`shared/src/contract.ts`:

```ts
export type MessageStatus = "pending" | "completed" | "failed" | "cancelled";
export type RunPhase = "thinking" | "searching_flights" | "preparing_results";
// added to AgentEvent:
  | { type: "progress"; phase: RunPhase }
  | { type: "cancelled"; runId: string }
```

Exactly one terminal event ends a message: `completed`, `error` or `cancelled`. Order for a run with a search:
`agent_started` → `progress thinking` → `tool_started` → `progress searching_flights` → `flight_results` → `tool_completed` → `progress preparing_results` → `token…` → `completed`.
`progress` is derived in the service (one mapping for both channels) and sent only when the phase changes. Existing events keep their shape.

Service (`conversation.service.ts`):

```ts
export type ProcessResult = /* existing two */ | { status: "cancelled"; runId: string };
export type CancelResult = { status: "cancelled"; runId: string } | { status: "not_active" };
cancelRun(ownerId: string, conversationId: string, runId?: string): Promise<CancelResult>
```

Runner (`agent.ts`): `AgentRunInput.signal?: AbortSignal`. When that signal aborts, `run` rolls the thread back to what it held before the run and rejects with the abort reason; the `AgentRunner` type gains no method.

HTTP: `POST /api/conversations/:id/runs/:runId/cancel`, no body, session cookie.
- `200 { "status": "cancelled", "runId": "…" }`: the run was active and is now aborted. Repeating it while the run winds down returns the same body.
- `200 { "status": "not_active" }`: finished, already cancelled, outcome already fixed (see section 4), or unknown run ID. Not an error: cancelling a finished run is a normal race.
- `404 { error: { code: "not_found" } }`: conversation not owned by the session (existing `ConversationNotFoundError` path).

The response only acknowledges the request. The message's own SSE stream then ends with `cancelled`.

## 3. Telegram callback design

Callback data, at most 64 bytes, built and parsed only in `telegram.render.ts`:

| Data | Action | Handling |
|---|---|---|
| `d:<key>:<flightId>` | Flight details | Edit the list message in place to the details view |
| `l:<key>` | Back to results | Edit the message back to the list |
| `c:<key>` | Compare options | Run an agent turn through `handleMessage` with `COMPARE_REQUEST` |
| `x:<runId>` | Cancel | `service.cancelRun(ownerId, conversationId, runId)` |

`key = Date.parse(travel.searchedAt).toString(36)`; `flightId` is `FlightOption.id` (for example `LY315-2026-12-07`).

Handler order, for `callback_query:data`, registered after the existing update-id dedup middleware and before the catch-all:

1. Identity is `telegram:${ctx.from.id}`, never anything in the data. Private chats with a `message` only.
2. `parseCallback(data)` is null → answer "This button no longer works."
3. For `d`, `l`, `c`: `service.getTravel(ownerId, conversationId)`. No snapshot, or `searchKey(travel) !== key` → answer "These results are out of date. Ask me to search again." Flight ID not in the snapshot → answer "That flight is no longer available." No agent run in either case, and the keyboard is left alone: a search of a run that is then cancelled is rolled back, which makes the older list valid again.
4. `d` / `l`: `editMessageText` with the rendered view; a "message is not modified" error is ignored, so a double tap is harmless.
5. `c`: a process-local `Set` keyed `${chatId}:${key}` drops a second press while the first comparison runs (answer "Already comparing…"); otherwise answer "Comparing…" and run in the background like a message.
6. `x`: `cancelled` → answer "Cancelling…"; `not_active` → answer "Nothing to cancel." and remove the keyboard.
7. Every path answers the callback query and marks the update `completed` with `updates.finish` (otherwise the row stays `processing` and is failed at the next start). A thrown error is logged as `telegram_callback_failed`, answered with "Something went wrong. Please try again." and marked `failed`.

The handler returns at once and does its work through the existing `runInBackground`, like a message, so the webhook is acknowledged within grammY's 10 s limit. `answerCallbackQuery`, `editMessageText`, `editMessageReplyMarkup` and `deleteMessage` join `sendChatAction` and `sendMessageDraft` in the transformer's not-retried list: they are interface courtesies, and a rate limit must end them at once.

A redelivered callback update is dropped by the existing `updates.claim`. Text fallback: the list and details are complete without buttons, the list is resent without a keyboard if Telegram rejects the markup, and "details on option 2" or "compare them" typed as text is answered by the agent as today.

## 4. Cancellation lifecycle

```
queued ──lock──> running ──reply returned, not cancelled──> settled ──stored──> completed
                    │                                         (cancel here: not_active)
                    ├─ cancelRun ─> cancelling ─ run unwinds ─> cancelled
                    └─ error, not cancelled ─> settled ───────> failed
```

- `activeRuns: Map<conversationId, { runId, controller, cancelRequested, settled }>`, set in `handle()` just before `agent_started`, deleted in `finally`. One entry per conversation is enough because the lock allows one run at a time.
- `cancelRun`: ownership check; no entry, a different `runId`, or `settled` → `not_active`. Otherwise set `cancelRequested`, `controller.abort(new RunCancelledError())` once, return `cancelled` without waiting.
- **Decision point:** the outcome is fixed synchronously, with no `await` before the flag is set, in both branches. After `await runner.run(…)` returns: `if (run.cancelRequested)` take the cancelled path, else `run.settled = true` and store the reply. In the `catch`: `if (run.cancelRequested)` take the cancelled path, else `run.settled = true` and continue as a failure. A cancel therefore either wins before the outcome is fixed or is refused after; a `cancelled` acknowledgement is never followed by `completed` or `error`.
- Run events are dropped once `cancelRequested` is set, so no token or flight result follows the cancel.
- **Cancelled path** (inside the lock): `messages.setStatus(id, "cancelled")` (logged, not thrown, on failure), log `agent_run_cancelled`, emit `cancelled` once, return `{ status: "cancelled", runId }`, which is presented through the existing `present()`.
- **Thread rollback** happens inside `runner.run`, so a cancelled run removes exactly what it added. `run` reads the thread before `agent.stream` (the retry branch already does; now every run does, one checkpoint read) and keeps the message IDs and `travel`. When the caller's signal is aborted, on a thrown error or after the stream ends, it reads the thread again, removes every message whose ID was not there before, sets `travel` back (`null` when there was none) with `updateState(config, { messages, travel }, "model_request")`, and rejects with the signal's reason. A rollback failure is logged as `cancelled_turn_rollback_failed` and the cancel still completes. An unanswered message that was already in the thread and is being retried stays; only the new messages go.
- **Self-repair:** if the thread read before a run ends with an AI message that has tool calls (a run that died during a tool, by a failed rollback, a timeout or a crash), `run` puts a `RemoveMessage` for it in front of the new human message in the stream input.
- A cancelled message sent again with the same ID goes through the existing `claimForRetry` branch and runs fresh.
- Disconnect is a different path: the Web presenter never touches the controller.

---

## 5. Files

| File | Change |
|---|---|
| `shared/src/contract.ts` | `MessageStatus`, `RunPhase`, two `AgentEvent` variants |
| `backend/src/db/migrations/index.ts` | `003_message_cancelled`: drop and re-add `messages_status_check` with `cancelled` |
| `backend/src/agent/errors.ts` | `RunCancelledError`; `safeToolError` returns `undefined` for it |
| `backend/src/agent/agent.ts` | `signal` to `agent.stream`; rollback on abort; self-repair of a dangling tool call |
| `backend/src/agent/tools/searchFlights.ts` | `runtime.signal?.throwIfAborted()` before `runtime.writer` |
| `backend/src/conversations/conversation.service.ts` | registry, progress, decision point, cancelled path, `cancelRun` |
| `backend/src/channels/web.routes.ts` | cancel route |
| `backend/src/channels/telegram.render.ts` (new) | flight texts, keyboards, callback codec |
| `backend/src/channels/telegram.webhook.ts` | presenter (status, list, cancelled), list after a late reply in `retryDeliveries`, callbacks, `/cancel`, `flightCards: true`, not-retried method list |
| `backend/src/server.ts` | `allowed_updates: ["message", "callback_query"]` |
| `backend/tests/{db,agent,travelAgent,service,web,telegram}.test.ts`, `telegramRender.test.ts` (new) | tests below; `helpers.ts` needs no change (`stubRunner` scripts already receive the whole input, signal included) |
| `frontend/src/types/chat.ts` | `ChatStatus` gains `"cancelled"` |
| `frontend/src/api/client.ts` | `cancelRun`; `cancelled` is terminal in `sendMessage` |
| `frontend/src/hooks/useChatStream.ts` | run ID, phase labels, `cancel`, `canCancel`, `onCancelled` |
| `frontend/src/components/MessageComposer.tsx`, `MessageBubble.tsx`, `TypingIndicator.tsx`, `frontend/src/pages/ChatPage.tsx` | Cancel button with its states, muted "Cancelled" message, `aria-live`, wiring |
| Frontend tests next to each file | tests below |
| `docs/03-architecture-stack-delivery.md` | §11.2 rows and the "with more time" list, which become false |

Reused as is: `handleMessage` and `ReplyPresenter` (`adapter.ts`), `withConversationLock`, `present`, `claimForRetry`, `service.getTravel`, `deliver` / `recordDelivery` / `replyWithoutAgent`, the update-id dedup middleware, `formatDate` / `formatTime` / `formatDuration` / `arrivalDayOffset` from `@app/shared/time`, `TypingIndicator`, and the test helpers `stubRunner`, `hangingModel`, `deferred`, `createTestDb`, the fake Bot API in `telegram.test.ts`.

---

## 6. Phases and tasks

Each task: write its tests first, run them to see them fail, implement, run them again. Commands: `cd backend && npx vitest run tests/<file>`, `cd frontend && npx vitest run src/<file>`.

### Task 0: Baseline

- [ ] Snapshot the working tree to `refs/claude/baseline` with the scratch-index command from the user's global instructions.
- [ ] Copy this plan to `docs/superpowers/plans/2026-12-03-channel-interactions-progress-control.md` (repo convention).

### Phase A: backend lifecycle

### Task 1: Contract and migration

**Files:** `shared/src/contract.ts`, `backend/src/db/migrations/index.ts`, `backend/tests/db.test.ts`
**Produces:** the types in section 2; `messages.status` accepts `cancelled`.

- [ ] Update `db.test.ts:22` "applies the schema once" to expect three migration IDs.
- [ ] Tests (`db.test.ts`): "stores a cancelled user message" (`setStatus(id, "cancelled")`, row status is `cancelled`); "never turns a completed message into a cancelled one"; "takes a cancelled message back for a retry" (`claimForRetry` returns true).
- [ ] Add migration `003_message_cancelled` with two idempotent statements (`drop constraint if exists messages_status_check`, then add it with the four values) and the contract types.
- [ ] `npm run typecheck` passes for `shared`. Backend and frontend type errors from the widened unions are fixed in the tasks that own those files.

### Task 2: Runner: signal, rollback, tool abort

**Files:** `backend/src/agent/errors.ts`, `agent.ts`, `tools/searchFlights.ts`, `backend/tests/agent.test.ts`, `travelAgent.test.ts`
**Produces:** `class RunCancelledError extends Error` (name `"RunCancelledError"`, message `"The run was cancelled."`); `AgentRunInput.signal`.

- [ ] Tests (`agent.test.ts`, with `hangingModel()` and `MemorySaver`):
  - "stops a model call when the run is cancelled": abort with `new RunCancelledError()` after `callCount === 1`; `run` rejects with that same error within 1 s.
  - "does not report a cancelled tool as a tool failure": a test tool that waits on `runtime.signal`; the capturing logger has no `tool_failed` line and `run` rejects with the `RunCancelledError`.
  - "rejects a run cancelled before it started" (signal already aborted; the model is never called).
- [ ] Tests (`travelAgent.test.ts`, `fakeModel`; the cancelled turn uses a test `search_flights` tool that waits on `runtime.signal`, or aborts from the `tool_completed` event):
  - "forgets a turn cancelled during a search": turn 1 answers; turn 2 is aborted inside the tool; turn 3's model input texts equal `[turn 1 text, turn 1 answer, turn 3 text]` and no message has `tool_calls`.
  - "forgets a cancelled first turn": the next model input is only the new message.
  - "restores the previous search when a turn is cancelled after its search ran": searches with budgets 500 then 600, the second turn aborted on `tool_completed`; `getTravel` has `context.maxBudget === 500`. Same for a first search: `getTravel` is `null`.
  - "keeps an earlier unanswered message when its retry is cancelled": M1's run fails (model error), M2 completes, M1 is retried with the same ID and cancelled; the next model input still holds M2's text and its answer.
  - "repairs a thread left with an unanswered tool call": a run that times out inside a hanging tool (`timeoutMs: 50`, no cancel); the next run completes and its model input has no message with `tool_calls`.
  - "writes no flight results once the run is cancelled": the real search tool invoked with an already aborted signal emits no `flight_results`.
- [ ] Implement as in section 4: the pre-run read, `signal` in the `agent.stream` options, `signal?.throwIfAborted()` after the stream loop and before the retry branch returns a stored answer, the rollback in a `catch` guarded by `signal?.aborted`, the self-repair `RemoveMessage`; `safeToolError` returns `undefined` when `err instanceof RunCancelledError`; `runtime.signal?.throwIfAborted()` in the tool.

### Task 3: Service: registry, progress, cancel

**Files:** `backend/src/conversations/conversation.service.ts`, `backend/tests/service.test.ts`
**Consumes:** Task 2. **Produces:** `cancelRun`, `CancelResult`, `ProcessResult` cancelled variant, `progress` and `cancelled` events.

Test helper in the file: a scripted run `untilCancelled = (input) => new Promise((_, reject) => input.signal.addEventListener("abort", () => reject(input.signal.reason)))`, and the run ID read from the `agent_started` event.

- [ ] Update the exact event lists in `service.test.ts:50` and `:329` for the new `progress` events.
- [ ] Tests:
  - "reports thinking, searching and preparing in order, each once": script emits `tool_started`, `tool_started`, `tool_completed`; phases seen are `["thinking", "searching_flights", "preparing_results"]`.
  - "cancels a running run": result `{ status: "cancelled", runId }`; `cancelRun` returned `{ status: "cancelled", runId }`; transcript is one user row with status `cancelled` and no assistant row; `runner.calls[0].signal.reason` is a `RunCancelledError`; events end with exactly one `cancelled`; `onResult` called once with the cancelled result.
  - "sends no event after a cancel except cancelled": the script emits a token after the abort; it is not forwarded.
  - "stores nothing when the run answers after it was cancelled": the script ignores the signal and returns text after `cancelRun`; no assistant row, result cancelled.
  - "answers the same for a repeated cancel": two `cancelRun` calls both return `cancelled`; one `cancelled` event.
  - "refuses a cancel once the reply is being stored": `insertReply` wrapped to wait on a `deferred`; `cancelRun` during the wait returns `not_active`; result completed; assistant row stored.
  - "refuses a cancel once the run has failed": the run rejects with a model error and `setStatus` is wrapped to wait on a `deferred`; `cancelRun` during the wait returns `not_active`; the only terminal event is `error`.
  - "answers not_active after completion, for an unknown run and with no run".
  - "cannot cancel another conversation's run": run ID of conversation A sent with conversation B returns `not_active`, A completes; another owner's conversation throws `ConversationNotFoundError`.
  - "keeps other conversations running when one is cancelled" (two conversations, cancel one, the other completes with its reply).
  - "runs the next queued message after a cancelled one": second message of the same conversation completes and is not cancelled (Review Focus 3).
  - "runs a cancelled message again when it is sent again": same `messageId`; one user row, status `completed`, `runner.calls[1].retry === true` (Review Focus 4).
  - "cancels the conversation's active run when no run ID is given".
- [ ] Implement as in section 4. Progress: emit `thinking` after `agent_started`; in the run callback, after forwarding `tool_started` emit `searching_flights`, after `tool_completed` emit `preparing_results`, skipping an unchanged phase.

### Task 4: Web route and disconnect regression

**Files:** `backend/src/channels/web.routes.ts`, `backend/tests/web.test.ts`
**Consumes:** `service.cancelRun`.

- [ ] Update the exact event lists in `web.test.ts:115` and `:138` for the new `progress` events.
- [ ] Tests:
  - "streams progress phases between the run's events" (event names in the section 2 order).
  - "cancels a run by its ID and ends the stream with cancelled": read `agent_started` from the open stream, `POST …/runs/:runId/cancel` answers 200 `{ status: "cancelled", runId }`, last SSE event is `cancelled`, `GET …/messages` shows the user message `cancelled` and no assistant message.
  - "answers not_active for a finished or unknown run" (200).
  - "hides another session's run": other cookie gets 404 and the run completes.
  - "keeps the run going when the browser disconnects": `response.body.cancel()` mid-run, then the held run is released; the assistant message is stored and no cancel was requested.
- [ ] Implement `routes.post("/conversations/:id/runs/:runId/cancel", …)` with the existing `owned()` helper, returning `c.json(await service.cancelRun(ownerId, conversation.id, c.req.param("runId")))`. No rate limiter.

### Phase B: Web UI

### Task 5: Client and hook

**Files:** `frontend/src/types/chat.ts`, `api/client.ts`, `hooks/useChatStream.ts`, and their tests
**Produces:** `api.cancelRun(conversationId: string, runId: string): Promise<{ status: "cancelled" | "not_active" }>`; hook result gains `cancel: () => Promise<void>`, `canCancel: boolean` (run ID known, run active, no cancel pending) and `cancelling: boolean` (true from the click until the terminal event, or until the cancel request fails or answers `not_active`); options gain `onCancelled: () => void`.

- [ ] Tests (`client.test.ts`): "posts a cancel for one run" (URL `/api/conversations/c1/runs/r1/cancel`, method POST); "treats cancelled as the end of the stream" (`sendMessage` resolves).
- [ ] Tests (`useChatStream.test.ts`):
  - "labels each phase": `progress` events give "Thinking…", "Searching flights…", "Preparing your results…".
  - "drops the progress line once the answer streams" (`token` after `preparing_results` sets `progress` to null).
  - "offers Cancel only once the run ID is known": `canCancel` false while connecting, true after `agent_started`; `cancel()` before it calls nothing (Review Focus 5).
  - "cancels the run by its ID and ends cancelled": `api.cancelRun("c1", "r1")` called once; after the `cancelled` event, status is `cancelled`, the user message was reported with status `cancelled`, `onCancelled` was called, no error, and a new message can be sent.
  - "asks once for a double click"; "shows Cancelling… and ignores later tokens until the stream ends" (`cancelling` true, `canCancel` false, progress label "Cancelling…").
  - "lets Cancel be tried again when the request fails": `cancelRun` rejects; `cancelling` is false, `canCancel` true, the run keeps streaming, no error is set.
  - "completes normally when the cancel came too late" (`not_active`, then `completed`).
  - "does not cancel the run when the conversation changes or the page unmounts" (`cancelRun` not called; the existing abort assertion still holds).
- [ ] Implement. Labels live in the hook (`PHASE_LABEL: Record<RunPhase, string>`). Existing `tool_started` / `tool_completed` cases stay, so the current tests pass unchanged. `cancel()` never aborts the fetch: the stream must stay open to receive `cancelled`, and the hook's early return on an aborted controller would leave it locked.

### Task 6: Cancel button and cancelled state

**Files:** `frontend/src/components/MessageComposer.tsx`, `MessageBubble.tsx`, `TypingIndicator.tsx`, `frontend/src/pages/ChatPage.tsx`, `ChatPage.test.tsx`
**Consumes:** Task 5.

UX design (existing Tailwind palette and components only; no new dependency, no restyling of anything else):

- **Progress:** the existing `TypingIndicator` stays the one progress element: its three `motion-safe:animate-bounce` dots and a phase label ("Thinking…", "Searching flights…", "Preparing your results…", "Cancelling…"). It keeps `role="status"` and gains an explicit `aria-live="polite"`; the label changes inside the mounted element, so each phase is announced once. No second `role="status"` element is added.
- **Cancel button** (`MessageComposerProps.onCancel?: () => void`, `cancelling?: boolean`): a `type="button"` placed before Send, shown only when `onCancel` is given. Secondary look, clearly not Send: white background, `border-stone-300`, `text-stone-800`, same `h-11`, radius and `focus-visible` teal outline as Send; hover `bg-stone-100`; disabled `cursor-not-allowed text-stone-500`. Loading state: while `cancelling` it reads "Cancelling…", is `disabled` and has `aria-busy="true"`. A fixed minimum width keeps the row from jumping between "Cancel" and "Cancelling…". Send stays where it is, teal and disabled during a run, as today.
- **Cancelled message** (`MessageBubble`, `status === "cancelled"`): a muted outlined bubble (`border border-stone-300 bg-stone-100 text-stone-600`) with a small neutral "Cancelled" label (`text-xs text-stone-600`) under it. No red, no "Not sent", no alert, no Retry.
- **Cancellation announcement:** one persistent visually hidden paragraph in `ChatPage` (`aria-live="polite"`, class `sr-only`, no `role`) that reads "Response cancelled." while `chat.status === "cancelled"` and is empty otherwise.
- **Composer after cancel:** released at once (not read-only, focus kept, Send enabled as soon as text is typed). The draft is not restored.
- `ChatPage` passes `onCancel={chat.canCancel || chat.cancelling ? chat.cancel : undefined}`, `cancelling={chat.cancelling}` and `onCancelled: () => void travel.reload()`. `ChatHeader`, `TravelContextSummary`, `ErrorBanner`, `FlightResults`, `FlightCard` and the page layout classes are not edited.

- [ ] Tests (`ChatPage.test.tsx`; the mocked client also mocks `cancelRun`):
  - "shows Cancel only while a run is active" (absent idle, absent while connecting, present after `agent_started`, absent after `completed`); Send is still present and disabled next to it.
  - "announces each phase in one polite status element": the single `status` element has `aria-live="polite"` and reads "Thinking", "Searching flights…", "Preparing your results…" in turn.
  - "shows Cancelling… and blocks a second click": after one click the button's name is "Cancelling…", it is disabled with `aria-busy="true"`, the status element reads "Cancelling…", and two more clicks leave `cancelRun` called once.
  - "cancels the run and marks the message cancelled": emit `cancelled`; "Cancelled" appears under the user message; there is no `alert`, no "Not sent", no Retry button and no `status` element; `getTravel` was called again.
  - "announces the cancellation": the hidden live region reads "Response cancelled." and is empty again after the next message is sent.
  - "lets the user write and send right after cancelling": the composer is not read-only, typed text plus Enter sends a second request, and the cancelled message stays in the transcript.
  - "offers Cancel again when the cancel request fails": `cancelRun` rejects; the button is back to "Cancel", enabled; no alert.
  - "keeps the flight cards after a cancel": with a snapshot loaded, `getAllByRole("article")` has the same length before and after the cancelled run.
- [ ] Implement as designed above.
- [ ] `npm test -w frontend` and `npm run typecheck -w frontend` pass, including the untouched `FlightResults.test.tsx`.
- [ ] Visual check in a browser against `npm run dev`, at 1280×800 and at 375×812 (needs the dev stack and its `.env`; reported as not verified if it cannot run). At both widths, for idle, each phase, cancelling, cancelled and the next message: no horizontal scroll; the composer row fits with Cancel and Send both fully visible and at least 44 px high; labels are not cut off; keyboard order is textarea, Cancel, Send, each with a visible focus ring; the flight cards and the rest of the page look as before the change (compared with a screenshot taken at the baseline).

### Phase C: Telegram

### Task 7: Rendering and callback codec

**Files:** `backend/src/channels/telegram.render.ts` (new), `backend/tests/telegramRender.test.ts` (new)
**Produces:**

```ts
export type TelegramCallback =
  | { action: "details"; key: string; flightId: string }
  | { action: "list" | "compare"; key: string }
  | { action: "cancel"; runId: string };
export const searchKey: (travel: TravelSnapshot) => string;
export function encodeCallback(callback: TelegramCallback): string;
export function parseCallback(data: string): TelegramCallback | null;
export function renderFlightList(travel: TravelSnapshot): { text: string; keyboard: InlineKeyboard };
export function renderFlightDetails(travel: TravelSnapshot, flightId: string): { text: string; keyboard: InlineKeyboard } | null;
export function cancelKeyboard(runId: string): InlineKeyboard;
export const COMPARE_REQUEST = "Compare the flight options from the latest search: the cheapest, the fastest and the main trade-offs.";
```

Text format (options numbered continuously across both directions):

```
Tel Aviv → London
Outbound · Mon 7 Dec
1. El Al LY315 · 08:10–11:55 · 5h 45m · Direct · $420
2. Wizz Air W64471 · 06:00–09:40 · 5h 40m · 1 stop (BUD) · $180 · no checked bag
Return · Mon 14 Dec
3. …

Tap a number for details.
```

Details: `1. El Al LY315 · Economy` / `Tel Aviv (TLV) → London (LHR)` / `Departs Mon 7 Dec 08:10` / `Arrives Mon 7 Dec 11:55` / `Duration 5h 45m · Direct` / one `Layover Budapest (BUD) 1h 20m` line per layover / `Aircraft …` / `Checked bag included` or `No checked bag` / `Price $420`. An arrival on a later day shows ` +1` after the time in the list.
Keyboards: list has one row of number buttons per direction and a last row "Compare options" when the snapshot holds two or more options; details has "Back to results" and "Compare options".

- [ ] Tests: exact list text and exact details text for a fixed two-direction snapshot; button labels and data per row; "omits Compare for a single option"; "keeps every button within 64 bytes" (five outbound and five inbound); encode then parse returns the same value for all four actions; `parseCallback` returns null for `""`, `"d:"`, `"z:1"`, `"d:key"`, a 65-byte string; `renderFlightDetails` returns null for an unknown flight ID; `searchKey` differs for two `searchedAt` values.
- [ ] Implement with `InlineKeyboard` from `grammy` and the shared time helpers. Price and stops formatting are two local one-liners (the frontend ones are not moved).

### Task 8: Presenter: status message, cancelled result, flight list

**Files:** `backend/src/channels/telegram.webhook.ts`, `backend/tests/telegram.test.ts`
**Consumes:** Tasks 3 and 7. **Produces:** new deps `statusDelayMs?: number` (default 1200) and `statusTimeoutMs?: number` (default 5000).

Behaviour:
- `toIncoming` sets `flightCards: true`.
- `agent_started` stores the run ID and starts a `statusDelayMs` timer. When it fires the presenter sends one status message with the current phase label and `cancelKeyboard(runId)`; later `progress` events edit it. A run that ends sooner sends no status message. Labels: "Thinking…", "Searching flights…", "Preparing your results…".
- Status calls run through one promise chain (never two in flight), send only when the label changed, and never throw. Each has its own `statusTimeoutMs` deadline and none uses the presenter's `stop` signal, so a rate-limit wait cannot hold the reply and `finish` can still edit or delete after `stop.abort()`.
- `flight_results` keeps the latest snapshot of this run.
- `finish`: clear the status timer and wait for the status chain (bounded by its deadlines). Then:
  - `completed`: `deleteMessage` the status message (on failure remove its keyboard; both best effort), deliver the reply exactly as today, then, only if the reply was delivered and the snapshot has status `ok`, call `sendFlightList`.
  - `cancelled`: edit the status message to "Cancelled." with no keyboard, or send "Cancelled." when none exists; mark the update `completed`; send no reply.
  - `failed`: delete the status message, then today's error text path.
- `sendFlightList(chatId, travel, updateId)`: one `sendMessage` with the rendered text and keyboard inside a `deliveryTimeoutMs` deadline; a `GrammyError` 400 sends the same text again without `reply_markup`; any other failure is logged as `telegram_flight_list_failed`. It never changes the update's status.
- `retryDeliveries`: after a stored reply is delivered later, the list follows it when the chat's current snapshot has status `ok` and `searchedAt` is not older than the update's `createdAt` (owner `telegram:${chatId}`: in a private chat the chat ID is the user ID). With `flightCards: true` the reply text no longer lists the flights, so a late reply must not arrive without them.

- [ ] Change `setup()` in `telegram.test.ts` to pass `statusDelayMs: options.statusDelayMs ?? 3_600_000` (and `statusTimeoutMs` through), so the existing tests, which compare exact `sendMessage` lists and call order, see no status message. Change the assertion at line 170 to `toBe(true)`.
- [ ] Tests:
  - "shows one status message and edits it as the run moves on": `statusDelayMs: 0`; one status `sendMessage` with a Cancel button whose data is `x:<runId>`; `editMessageText` calls for the next phases with the same `message_id`; `deleteMessage` before the reply.
  - "sends no status message for a run that ends before the delay".
  - "sends the flight list with buttons after the reply": last `sendMessage` text equals `renderFlightList(travel).text` and carries `reply_markup`; the reply precedes it.
  - "sends the list after the last part of a long reply".
  - "sends the list as plain text when Telegram rejects the keyboard".
  - "sends only the reply when the search found nothing" for `no_results` and `unsupported_route` (Review Focus 2); "sends only the reply when no search ran".
  - "sends no flight list while the reply is still undelivered", then "sends the flight list with a reply that is delivered later" (the stored-reply retry sends the text, then the list).
  - "shows Cancelled and sends no reply for a cancelled run": status message edited to "Cancelled." without keyboard, no other `sendMessage`, update status `completed`.
  - "says Cancelled in a message when no status message was shown".
  - "lets a failed status call go without losing the reply" (`failCall` for the status send).
  - "does not wait for a rate-limited status message": the status send answers 429 with `retry_after: 30`, `statusTimeoutMs: 50`; the reply is delivered within 1 s.
  - "removes the status message even after its run's drafts were aborted" (`deleteMessage` is answered, not aborted).
- [ ] Implement.

### Task 9: Callbacks, `/cancel`, webhook updates

**Files:** `backend/src/channels/telegram.webhook.ts`, `backend/src/server.ts`, `backend/tests/telegram.test.ts`
**Consumes:** Tasks 3, 7, 8.

Test builder in the file: `callback(userId, data, messageId = 5)` producing an update with `callback_query: { id, from, data, chat_instance, message: { message_id, chat: private, … } }`. `setup()` accepts the travel snapshot for `stubRunner`.

- [ ] Tests:
  - "shows a flight's details in place": `editMessageText` with `renderFlightDetails` text for that message ID; `answerCallbackQuery` called; no run; update `completed`.
  - "goes back to the list".
  - "ignores a second tap on the same button" (fake API answers 400 "message is not modified"; no error logged, callback answered).
  - "compares through the agent": one run whose text is `COMPARE_REQUEST`, on the user's conversation; the reply is delivered.
  - "starts one comparison for two quick taps": second press answered "Already comparing…", `runner.calls` has one entry.
  - "refuses a button of an older search": key differs; answer text "These results are out of date. Ask me to search again."; no run; no edit of the message or its keyboard.
  - "acknowledges a button press before its work is done": `handleUpdate` resolves while `editMessageText` is still delayed.
  - "records a failed button press": `getTravel` throws; callback answered "Something went wrong. Please try again."; update `failed`; `telegram_callback_failed` logged once.
  - "refuses a flight that is not in the results"; "refuses data it does not understand" (`"zzz"`, `"d:key"`); "refuses a button when nothing was searched".
  - "handles a redelivered button press once" (same `update_id`).
  - "still answers a button after a restart": a second channel instance over the same database handles the details press (Review Focus 1).
  - "cancels the run from its status button": run held with `untilCancelled`; press `x:<runId>`; callback answered "Cancelling…"; status edited to "Cancelled."; no reply; no assistant row.
  - "cancels the active run on /cancel" (no agent run for the command itself, update `completed`); "says there is nothing to cancel" when idle, for `/cancel` and for a stale `x:` press.
  - "cancels once for repeated presses": two presses and a `/cancel`; one "Cancelled." edit, no error log.
  - "leaves another user's run alone": user B presses `x:<A's runId>`; answered "Nothing to cancel."; A's run completes.
  - "answers a queued message after the cancelled one" (second message of the chat gets its reply).
- [ ] Implement the handler as in section 3, registered before the catch-all `bot.use` (which never calls `next`); `/cancel` in the message handler next to `/start` (before `handleMessage`, so it never waits on the lock): `cancelled` marks the update `completed` with no reply of its own (the run's presenter shows "Cancelled."), `not_active` replies "Nothing to cancel." through `replyWithoutAgent`; and `allowed_updates: ["message", "callback_query"]` in `server.ts`.

### Phase D: verification

### Task 10: Full check, real Telegram, docs

- [ ] `npm run typecheck && npm test && npm run build` from the root; all pass.
- [ ] Web, manually (`npm run dev`), at desktop width and at 375 px: send a search and watch the three labels; Cancel during thinking and during the answer; the message shows "Cancelled", the composer is free, a reload keeps "Cancelled"; start a run, close the tab, reopen: the reply is in the transcript.
- [ ] Real Telegram (needs a valid `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET` and a public https `TELEGRAM_WEBHOOK_URL`, for example a tunnel to port 3000; skipped and reported if not available): `getWebhookInfo` lists `callback_query`; search shows the status message changing, then the reply, then the numbered list with buttons; a number opens details in place, Back returns; Compare answers through the agent; Cancel on the status message and `/cancel` both end with "Cancelled." and no reply; a button of an older list answers "out of date"; a double tap produces one result.
- [ ] Update `docs/03-architecture-stack-delivery.md` §11.2 (both rows) and its "with more time" list.
- [ ] Final review report per the user's global instructions (diff against `refs/claude/baseline`, per-file summary, tests run, open risks). Nothing committed.

---

## 7. Acceptance criteria

- Telegram flight results arrive as one structured message with number buttons and Compare; details open and close in place; stale, duplicate, malformed and foreign presses answer with a short notice and never run the agent or throw.
- Both channels show thinking, searching and preparing, then the result; Telegram does it in one edited message; no event or message carries reasoning.
- A cancel acknowledged as `cancelled` is never followed by a stored or delivered reply, a token or a second terminal event; repeated cancels are harmless; a cancel after the decision point reports `not_active` and the reply (or the error) arrives.
- A cancelled turn is absent from the next model call and the flight snapshot is the previous one.
- Closing the Web tab changes nothing about the run.
- Other conversations and the next queued message are unaffected by a cancel.
- All existing tests pass; Web flight card files are byte-identical.

Web UX (Task 6):

1. Progress is one subtle animated indicator in the existing chat style, with a meaningful label per phase.
2. Cancel is visibly secondary to Send and has hover, focus, disabled and loading states.
3. After a click it shows "Cancelling…" and cannot be clicked again until the terminal event arrives (or the request fails).
4. A cancelled message is muted and labelled "Cancelled", with nothing that reads as an error.
5. The composer is usable at once after a cancel and a new message can be sent immediately.
6. Flight cards and the chat layout are unchanged; no unrelated component is restyled.
7. The whole flow is checked at desktop width and at 375 px.
8. Progress and cancellation are announced through polite `aria-live` regions.

## 8. Risks and edge cases

- **Thread rollback fails** (database error after the abort): logged as `cancelled_turn_rollback_failed`. A dangling tool call is removed by the next run's self-repair; an unanswered human message or an unshown answer may stay in the model's context for that conversation.
- **One more checkpoint read per run**: `run` now reads the thread before every stream (milliseconds against a model call of seconds). It is what makes the rollback exact.
- **Process-local registry**: like the existing lock and `inFlight`, `activeRuns` assumes one instance. A cancel that reaches another instance would answer `not_active`.
- **Deferred Telegram delivery**: the list sent with a late reply is the chat's current snapshot. If a newer search already ran, the late reply is followed by the newer list, and the newer reply by the same list again.
- **Flight list lost on a network error**: a list send that fails for a reason other than a rejected keyboard is logged and not retried (it might have arrived). "Show me the flights again" re-sends nothing structured; a new search does.
- **Telegram rate limits**: status send, edits and delete add up to four calls per long run. They are not retried, each is bounded by `statusTimeoutMs`, and the delay keeps short runs free of them. A status message whose send was cut off may stay in the chat; its Cancel press answers "Nothing to cancel." and removes the button.
- **`/cancel` with queued messages**: it cancels the active run only; queued messages still run. Sent in the instant between two runs it answers "Nothing to cancel."
- **Cancel before the run starts** (queued, or before `agent_started`): `not_active`; the Web button is not shown yet.
- **Same-millisecond searches** would share a key; details are looked up by flight ID in the current snapshot, so the worst case is details of the newer search.
- **Compare repeated after it finished** starts a new comparison; only presses during a running comparison are dropped.
- **Retry backoff and fallback during a cancel**: the stream rejects at once, so the lock is released promptly; `model_fallback_skipped` may be logged, as for a timeout today.
- **Shutdown**: Web runs are still not drained on SIGTERM (unchanged, out of scope).
