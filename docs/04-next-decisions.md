# 04 --- Next Decisions: Fixes and Enhancements

**Project:** Navan --- The Channels Challenge\
**Product:** Navan Travel Assistant --- a conversational AI assistant for planning business flights\
**Purpose:** The open architectural decisions after the channel-interactions and run-control work: what is known to be missing or weak today, and which ways the system could grow. Each decision lists its options, the trade-off and a recommendation.\
**State described:** commit `6ab44bc`, 3 December 2026.

Documents 01 to 03 describe what exists. This document describes what could come next. Every decision here is optional: all core assignment requirements are implemented, and so are the two nice-to-haves "Channel-native interactions" and "Progress and control".

------------------------------------------------------------------------

## 1. Summary

**A. Fixes and gaps in what exists**

| # | Decision | Recommendation | Do it when |
|---|---|---|---|
| 1 | Regression tests for the new features | A critical subset first, then the full set | Before the next change to the Telegram adapter or the chat hook |
| 2 | Telegram "Cancelled." under a rate limit | Give the fallback message its own deadline | With decision 1 |
| 3 | Flight list that did not arrive | A `/flights` command that sends the current list again | When a user reports a reply without its list |
| 4 | Status message after a failed send | Try again when Telegram refused the call; stop only when the outcome is unknown | With decision 2 |
| 5 | Prompt branch for a chat without flight cards | Remove it, unless a text-only channel is planned | Next prompt change |
| 6 | Local runs against production data and the production bot | A Neon development branch and a second bot | Before the public demo goes live |
| 7 | Web runs at shutdown | Wait for active runs, bounded | Before deploying during use |

**B. Architecture options for enhancements**

| # | Decision | Recommendation | Do it when |
|---|---|---|---|
| 8 | More than one backend instance | Stay on one; PostgreSQL coordination when a second is needed | Measured load, or zero-downtime deploys |
| 9 | Following a run after a page reload | Poll the transcript while a message is `pending` | Soon: it is visible to every Web user who reloads |
| 10 | A new message during a run (interruptions) | Cancel-and-replace on Telegram, queue on Web | As the next nice-to-have |
| 11 | Web ↔ Telegram handoff | A one-time deep link that maps the Telegram user to the Web conversation | As a nice-to-have, after 10 |
| 12 | Background work | An in-process interval for delivery retries; nothing proactive yet | When a reply is seen to wait for the next deploy |
| 13 | How a cancelled turn is rolled back | Keep the state update; fork from a checkpoint when state grows | When a second state value or a second tool is added |
| 14 | Search history | Keep "latest search only" | When saved searches or cards per message are wanted |
| 15 | Real flight provider and actions | Read-only provider behind the same tool first; booking only with a confirmation step | A provider contract exists |
| 16 | Rate limits | One limiter per owner in the Conversation Service, and a cap on concurrent model calls | Before the bot link is public |
| 17 | Observability and evaluations | A small scripted evaluation on the real model; phase timings in the run log | Before changing the prompt or the model |

Assignment nice-to-haves still open, and the decision that covers each: conversation handoff (11), handling interruptions (10), proactive updates (12). "Clear action confirmation" becomes relevant only with decision 15.

------------------------------------------------------------------------

## 2. Fixes and gaps in what exists

### Decision 1 --- Regression tests for the new features

**Today.** Measured on 3 December 2026 with `npm run test -w backend` and `npm run test -w frontend`:

| Suite | Result |
|---|---|
| Backend | 231 tests, 230 pass, 1 fails |
| Frontend | 69 tests, all pass |

-   The failing test is `backend/tests/telegram.test.ts`, "answers a private text message through the Bot API". It still asserts that Telegram sends no `flightCards` flag; the adapter now sends `true`. The test is out of date, not the code.
-   Covered: the runner (cancel during a model call and during a tool, rollback, repair of a dangling tool call), the Conversation Service (registry, phases, every cancel race), the Web route (cancel, `not_active`, another session, disconnect) and the `cancelled` status in the database.
-   Not covered: `telegram.render.ts` (list and details text, keyboards, callback data), the Telegram status message, the flight list message, the button handler, `/cancel`; in the frontend, the phase labels, the Cancel button, the cancelled message, the announcements and `cancelRun`.
-   The Telegram test harness does not set `statusDelayMs`, so its tests rely on runs ending within the default 1.2 seconds. The suite also prints a `TimeoutOverflowWarning`; its cause has not been investigated.
-   The check in a browser at 1280 px and 375 px and in a real Telegram chat is not a recorded step. Anything tried so far was by hand.

**Options.**

| Option | Cost | What it buys |
|---|---|---|
| A. The full planned set (about 60 tests, listed in `docs/superpowers/plans/2026-12-03-channel-interactions-progress-control.md`, Tasks 5 to 9) | Largest | Every rule in document 01 section 7.5 and document 02 section 8 is pinned |
| B. A critical subset: fix the failing test and pin `statusDelayMs` in the harness; the callback codec round trip and its 64-byte limit; a stale, an unknown and a duplicate button press; Cancel from the button and from `/cancel`; no reply after a cancel; in the frontend, Cancel shown only with a run ID, one request for a double click, the cancelled message | About a third of A | The paths where a mistake reaches a user or runs the Agent twice |
| C. Leave it | None | Nothing. Any later change to the adapter is unguarded |

**Recommendation.** B now, A when the adapter is next changed. The Telegram adapter is the largest file in the backend and the only one whose new behavior no test exercises.

### Decision 2 --- Telegram "Cancelled." under a rate limit

**Today.** When a run is cancelled, the adapter edits the status message to "Cancelled.", and sends "Cancelled." as a message if the edit fails. Both calls share one 5-second deadline. If the edit used the deadline up, the fallback is aborted too: the user sees no confirmation, and the status message keeps a Cancel button. Pressing it answers "Nothing to cancel." and removes it. The run itself is cancelled correctly in every case.

**Options.** A: accept. B: give the fallback message its own deadline. C: skip the edit when Telegram has just rate-limited this chat and send the message directly.

**Recommendation.** B. It is a few lines in `finish` and removes the one case where a cancel gives no feedback.

### Decision 3 --- A flight list that did not arrive

**Today.** The list is sent once, after its reply. A rejected keyboard falls back to plain text. Any other failure is logged and not retried, because the list may have arrived. The reply no longer lists the flights (both channels state `flightCards: true`), so a lost list leaves a summary without its options. "Show me the flights again" goes to the Agent, which answers in words.

**Options.**

| Option | Trade-off |
|---|---|
| A. Accept | A network error at the wrong moment loses the list; a new search brings one back |
| B. A `/flights` command answered by the adapter from Agent state, without a run | User-driven, no duplicate risk, a few lines. The user has to know the command, so the greeting would name it |
| C. Store the list's delivery state in the update row and retry it like the reply | Automatic, but a list with an unknown outcome is then either lost or duplicated, the same dilemma as for replies |

**Recommendation.** B.

### Decision 4 --- Status message after a failed send

**Today.** If sending the status message fails, no further status call is made for that run, because the message may have arrived and a second one would show two. The run then has no Cancel button; `/cancel` still works.

**Options.** A: accept. B: tell a refusal from an unknown outcome, as reply delivery already does (`classify` in `telegram.webhook.ts`): after an HTTP error from Telegram the message surely did not arrive and can be sent again at the next phase; after a network error or an expired deadline, stop.

**Recommendation.** B, together with decision 2.

### Decision 5 --- Prompt branch for a chat without flight cards

**Today.** `prompt.ts` holds two style blocks, chosen by `flightCards`. Both channels now pass `true`, so the block that tells the model to list the flights in the text is used by no channel. It is still tested.

**Options.** A: keep it as the path for a future text-only channel (SMS, a voice channel). B: remove the block, the option's `false` case and their tests. C: keep it and use it on purpose as the Telegram fallback when the list cannot be rendered.

**Recommendation.** B, unless a text-only channel is actually planned. Code for a case that does not occur costs a test and a paragraph in the prompt documentation. If a third channel is likely, A, and say so in document 01 section 4.5.

### Decision 6 --- Local runs against production data and the production bot

**Today.** The local `.env` points at the production Neon branch and holds the production bot token. A local `npm run dev` therefore applies pending migrations to production (migration 003 was applied this way), writes test conversations there, and, with `TELEGRAM_WEBHOOK_URL` set, takes the bot's webhook away from the deployed service.

**Options.**

| Option | Trade-off |
|---|---|
| A. Keep sharing | No setup. Every local experiment is a production change, and the demo bot stops answering whenever someone develops |
| B. A Neon development branch for the local `.env` and a second bot from BotFather | Ten minutes of setup. Migrations are tried on the branch first; `neon.ts` already has a place for per-branch settings |
| C. B, plus a guard that refuses to start with `NODE_ENV=development` on a branch named production | Protects against a wrong `.env`; one more rule to explain |

**Recommendation.** B before the public demo goes live. C only if more than one person develops.

### Decision 7 --- Web runs at shutdown

**Today.** On `SIGTERM` the server stops accepting requests and waits for the Telegram work it tracks (`telegram.idle()`). Web runs are not tracked. A run whose browser is still connected holds its connection open; a run whose tab was closed is not waited for. A run killed by a deploy leaves its user message `pending`; the next start marks it `failed` and the user can retry.

**Options.** A: accept (a retry recovers it). B: let the Conversation Service expose `idle()`, like the Telegram channel, and wait for it, bounded by the run timeout. C: cancel active runs at shutdown so they end as `cancelled` instead of `failed`.

**Recommendation.** B. It reuses the pattern the Telegram channel already has, and a deploy then no longer fails a run that had seconds left.

------------------------------------------------------------------------

## 3. Architecture options for enhancements

### Decision 8 --- More than one backend instance

**Today.** Four things live in the memory of one process: the per-conversation lock, the set of in-flight message IDs, the run registry behind Cancel, and the "already comparing" set of the Telegram adapter. The Web rate limiter is in memory too. With a second instance, two messages of one conversation could run at once, and a cancel could reach an instance that does not hold the run and answer `not_active`.

**Options.**

| Option | How | Trade-off |
|---|---|---|
| A. One instance | As today | Simplest and correct. No zero-downtime deploy, one machine's capacity |
| B. PostgreSQL coordination | An advisory lock per conversation held for the run; a `runs` table (`run_id`, `conversation_id`, `status`, `cancel_requested`); `LISTEN/NOTIFY` so the instance that holds the run hears the cancel | No new infrastructure. Needs a direct connection for `LISTEN` (Neon's pooled endpoint does not carry it) and a lock connection per active run |
| C. A durable queue and workers (pg-boss on the same database, or BullMQ with Redis) | Messages become jobs; a worker runs the Agent; the Web stream subscribes to the run's events | Runs outlive the Web process and can be long. The largest change: SSE needs a pub/sub path, and Redis would be new infrastructure |

**Recommendation.** A now. B when a second instance is needed; the `runs` table also serves decision 9. C only if runs become long (minutes) or must survive a deploy.

### Decision 9 --- Following a run after a page reload

**Today.** Closing or reloading the tab does not cancel the run, and the reply is stored. But the reloaded page shows the user message as pending with no indicator, cannot cancel (the run ID was only in memory), and shows the reply only after another reload.

**Options.**

| Option | Trade-off |
|---|---|
| A. Leave it | Correct data, confusing moment |
| B. Poll `GET …/messages` every few seconds while the last user message is `pending` | Frontend only. No streamed text and no Cancel after a reload, but the reply appears by itself |
| C. `GET …/runs/active` plus a resumable event stream fed from a per-run buffer | The reloaded page gets the phase label, the text so far and Cancel. The buffer is in memory today and would move to the `runs` table with decision 8 |

**Recommendation.** B now: it closes the visible gap with one hook change. C together with decision 8.

### Decision 10 --- A new message during a run (handling interruptions)

**Today.** Messages of one conversation are processed in order. On Web the composer is read-only during a run. On Telegram a second message waits for the first reply, then gets its own.

**Options.**

| Option | Behavior | Trade-off |
|---|---|---|
| A. Queue (today) | Both messages are answered, in order | Predictable. A correction ("sorry, Paris not London") still gets the wrong answer first |
| B. Cancel and replace | A new message cancels the active run, which is taken back, and runs in its place | Uses `cancelRun` and the rollback that exist. The first question is never answered, which is right for a correction and wrong for a second, separate question |
| C. Steer | The new text is added to the running turn | Needs a decision point inside the graph (between `model_request` and `tools`) and a custom node or middleware; the largest change |

**Recommendation.** B on Telegram, where people send a correction as a second message, limited to the time before the first reply token so a nearly finished answer is not thrown away. A stays on Web, where Cancel is one click and the composer makes the order explicit.

### Decision 11 --- Web ↔ Telegram handoff

**Today.** The same person has two unrelated conversations. A Telegram user has exactly one conversation, enforced by a unique index.

**Options.**

| Option | How | Trade-off |
|---|---|---|
| A. A one-time deep link | Web shows `https://t.me/<bot>?start=<code>`. `/start <code>` maps the Telegram user to that Web conversation, so both adapters resolve the same conversation and thread | Real continuity, including the travel context. Needs a link table with expiring codes and a rule for the Telegram user's earlier conversation; the Web session becomes a second owner of the conversation |
| B. Carry a summary | The same link starts the Telegram conversation with the last search and a short summary as its first message | No shared ownership, no schema change beyond the code. Context is copied once, not shared |
| C. Accounts | A login on Web and Telegram's login widget | Correct identity for everything that follows; far beyond the assignment |

**Recommendation.** A. It is the only option where a follow-up in one channel is visible in the other, which is what handoff means. The ownership rule in the Conversation Service stays the single check; it gains "or linked owner".

### Decision 12 --- Background work

**Today.** There is no scheduler. Stored replies whose delivery failed are sent again at start-up and on the chat's next message. Nothing is ever sent proactively.

**Options.** A: an in-process interval that calls `retryDeliveries`; with several instances it is already safe, because a delivery is claimed with `for update skip locked`. B: an external cron (a Render cron job) calling an authenticated endpoint. C: a job queue (decision 8, option C).

Proactive updates (a price change on a watched route) would also need stored subscriptions and a data source that changes, which the sample dataset does not. Telegram can receive them once the user has started the bot; the Web chat can only show them while the page is open.

**Recommendation.** A for delivery retries. Proactive updates only after decision 15.

### Decision 13 --- How a cancelled turn is rolled back

**Today.** The runner compares the thread before and after the run, removes the messages the run added and puts the previous `travel` back, with one state update written as the `model_request` node. This was verified against the installed versions (`langchain` 1.6, `@langchain/langgraph` 1.7); an update written as the input node does not remove messages. It depends on the node name and on how the messages reducer treats removals.

**Options.**

| Option | Trade-off |
|---|---|
| A. Keep | Works, tested, one extra checkpoint read per run. Each new state value has to be restored by hand |
| B. Fork from the checkpoint taken before the run | Restores the whole state whatever it holds. The thread's history then branches, and how `PostgresSaver` picks the head after a fork has to be verified first |
| C. Run the turn on a scratch thread and copy it over on success | Nothing to undo. Every successful run pays a second write |

**Recommendation.** A. Revisit B when a second state value or a second tool is added. Neither undoes an action outside the conversation; that needs decision 15's confirmation step.

### Decision 14 --- Search history

**Today.** Agent state holds the latest search only. Web shows its cards; earlier results stay as transcript text. A Telegram button on an older list answers "These results are out of date."

**Options.** A: keep. B: keep the last few snapshots in Agent state, keyed by search key (every checkpoint grows). C: a `flight_searches` table written when a search returns, so older buttons work and Web can show cards under each reply. C reverses the "no travel tables" decision in document 03, section 1, on purpose.

**Recommendation.** A. C when saved searches or cards per message are wanted.

### Decision 15 --- Real flight provider and actions

**Today.** One read-only tool over deterministic local data. The cancel signal reaches the tool, which checks it before writing results.

**What a real provider changes.**

-   The signal has to be passed into the HTTP call, so a cancel ends the request and not only the wait.
-   Transient provider errors get a bounded retry inside the tool (the place document 01, section 9.2 reserves), and a per-call timeout well inside the run's.
-   Results are no longer deterministic: caching, currency and "price changed since the search" appear.

**What an action (hold, book) changes.**

-   An explicit confirmation step before the tool runs. In the graph this is an interrupt before the `tools` node; in the channels it is a native control: inline Confirm and Cancel buttons on Telegram, buttons under the message on Web.
-   An idempotency key per action, so a retry never books twice.
-   Cancel changes meaning: once an action is committed, the turn cannot be taken back, so Cancel must be unavailable or must start a compensation.

**Recommendation.** A read-only provider behind the same `search_flights` contract first; the channels and the Conversation Service do not change. Actions as a separate step with the confirmation flow.

### Decision 16 --- Rate limits

**Today.** Web: 20 messages a minute per session, in memory. Telegram: none per user. The cancel route and button presses are not limited. Nothing bounds the total load on the model key.

**Options.** A: keep. B: one limiter per owner inside the Conversation Service, so it covers Web, Telegram messages and Compare presses alike. C: a shared store (PostgreSQL or Redis) for several instances. D: a cap on concurrent model calls, with a clear "busy" reply above it.

**Recommendation.** B and D before the bot link is public: the bot is reachable by anyone, and each message costs model calls. C only with decision 8.

### Decision 17 --- Observability and evaluations

**Today.** Structured JSON logs with request, run and conversation IDs. No metrics. Tests use a scripted model, so nothing checks what the real model does with the prompt.

**Options.**

| Option | Trade-off |
|---|---|
| A. Phase timings and the outcome on the run's log line; metrics derived from logs | No new dependency. Answers "where does the time go" and "how often do users cancel" |
| B. Tracing with LangSmith behind an environment flag | Full view of model and tool steps. Sends conversation content to a third party, which has to be decided, not defaulted |
| C. A scripted evaluation against the real model: the reference scenario, the clarification question, an off-topic refusal, a reply in the user's language, a cancelled turn followed by a new request | Catches prompt and model regressions. Costs model calls and is run by hand before a release |

**Recommendation.** C and A. B only with an explicit decision about content leaving the system.

------------------------------------------------------------------------

## 4. Suggested order

1.  Decisions 1, 2 and 4: tests for what was just built, and the two small Telegram fixes they would pin.
2.  Decisions 6 and 16: a development branch and bot, and limits, before the bot link is shared.
3.  Decisions 9 and 7: the reload gap and the shutdown wait.
4.  Decisions 10 and 11: the next two nice-to-haves, in that order, because handoff builds on a stable run lifecycle.
5.  Everything else when its trigger in section 1 occurs.

Delivery items that are not architecture: deploying to Render, recording the demo video, and the checklist in document 03, section 10.
