# Telegram Failed-Delivery Retry Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax for tracking. Status: implemented 2026-12-03 (all tasks done).

**Goal:** A Telegram reply whose delivery failed for a retryable reason is delivered later without rerunning the Agent, at most once per chunk, with bounded attempts and a clear terminal state.

**Architecture:** Delivery state lives in the existing `processed_telegram_updates` row (chat, reply message, chunks sent, attempts, next due time, error category). One function, `retryDeliveries`, re-sends due rows. It runs at process start and on the same chat's next message (inside the conversation lock, so the older reply arrives first). A future periodic job can call the same function; none exists yet.

**Tech Stack:** PostgreSQL (`pg`, PGlite in tests), grammY 1.48 + `@grammyjs/auto-retry`, vitest. No new dependencies.

**Spec:** `docs/01-backend-agent-spec.md` §9.3 and §9.6; `docs/03-architecture-stack-delivery.md` §5.

## Global Constraints

- No new dependencies, no background job, no new infrastructure.
- The Agent is never run again for a delivery; the reply text stays in `messages` only.
- At most once: a send whose outcome is unknown (no answer, cut off mid-request) is never repeated.
- `last_error` holds a category, never content. Logs carry no message content.

## Findings that motivated it

- On a failed delivery only `processed_telegram_updates.status = 'failed'` was stored; that table had `update_id, status, created_at` only, so nothing linked the update to its chat or its stored reply.
- Telegram never redelivers an update the webhook acknowledged, and `claim` ignores redeliveries.
- A multi-chunk reply that failed partway left no record of the chunks already sent.
- A process that died mid-run left its update `processing` forever.

## Failure classes

| Error | Telegram got it? | Outcome |
|---|---|---|
| `GrammyError` 429 (incl. `retry_after` > 30 s) or ≥ 500 | No | `retrying` |
| Deadline ended auto-retry's wait (`Request aborted while waiting between retries`) | No request in flight | `retrying` (`aborted_wait`) |
| `GrammyError` 400 / 403 | No, never will | `failed` |
| `HttpError` / cut off mid-request | Unknown | `failed` (`network`) |

## Review Focus

- A reply that failed on chunk 2: the retry sends chunks 2.. only.
- Start-up retry and a new message at the same moment: the old reply is sent once.
- The reply was deleted with its conversation: terminal `reply_missing`, no crash.
- A retry whose `retry_after` is still in the future when the user writes: skipped now, sent on a later trigger.
- Rows from before migration 002 (`chat_id` null, never `retrying`): never selected.

---

### Task 1: Migration and repository

**Files:** `backend/src/db/migrations/index.ts` (`002_telegram_delivery_retry`), `backend/src/channels/telegram.updates.ts`; tests in `backend/tests/db.test.ts`.

**Interfaces (Produces):**
- `finish(updateId, status: "completed" | "failed", lastError?: string): Promise<void>`
- `scheduleRetry(updateId, { chatId, replyMessageId, deliveredChunks, retryAfterSeconds?, lastError }): Promise<void>` — due at once the first time, then 30 s × 4^(attempts − 1); `retry_after` wins when longer
- `claimDueRetry(chatId?): Promise<DueDelivery | null>` — atomic (`for update skip locked`); `DueDelivery = { updateId, chatId, replyMessageId, content, deliveredChunks, attempts, createdAt }`
- `failStaleProcessing(): Promise<number>`

(The planned `recordProgress` was dropped: chunk progress is only needed when an attempt fails, and `scheduleRetry` stores it then.)

- [x] Failing tests: migration ids `["001_init", "002_telegram_delivery_retry"]` and statements re-runnable; `claims a due retry once, even when asked twice at the same time`; `claims only retries that are due, and only the asked chat's`; `never claims an update that failed before retries existed`; `returns no content when the reply was deleted with its conversation`; `is due at once the first time, then waits longer after each failed attempt`; `records why an update failed`; `fails updates a previous process left processing`.
- [x] Implement; `npm test -w backend -- db.test` passes.

### Task 2: Classified delivery in the Telegram channel

**Files:** `backend/src/channels/telegram.webhook.ts` (`classify`, `deliver`, `recordDelivery`); tests in `backend/tests/telegram.test.ts`.

**Interfaces:** `deliver(chatId, text, updateId, fromChunk = 0): Promise<Delivery>` with `Delivery = { delivered, sentChunks, retryable, retryAfterSeconds?, category? }`; `recordDelivery(updateId, chatId, outcome, replyMessageId | null, attempts)`.

- [x] Tests: `schedules a retry when Telegram asks for a longer wait than a reply may take`; `retries a failed delivery with the same stored reply and never reruns the agent` (500 → `retrying`); `stops at the delivery deadline, keeps the stored reply and schedules a retry` (`aborted_wait`); `gives up for good on a delivery that cannot succeed or might arrive twice` (403, network, cut off mid-request → `failed`).

### Task 3: `retryDeliveries` and its two triggers

**Files:** `telegram.webhook.ts` (`retryDeliveries`, called at the start of the presenter's `finish` for its chat, and exposed on the channel), `backend/src/server.ts` (`failStaleProcessing` before serving, `void telegram.retryDeliveries()` once).

- [x] Tests: `delivers a stored reply on the chat's next message, before the new reply`; `resumes a partly sent reply at the next chunk`; `gives up after three later attempts`; `gives up on a reply older than a day without sending it`; `gives up on a reply that was deleted`; `sends the old reply once when the start-up retry and a new message run together`; `leaves another chat's retry alone when a message arrives`.

### Task 4: Docs and verification

- [x] `docs/01-backend-agent-spec.md` §9.3 (later delivery) and §9.6 (log events); `docs/03-architecture-stack-delivery.md` §5 (columns).
- [x] `npm test -w backend`, `npm test -w frontend`, `npm run typecheck` green; telegram and DB suites 3× in a row.
- [ ] Dev server applies migration 002 once; live check with a seeded `retrying` row (needs the user's OK; dev database only).
