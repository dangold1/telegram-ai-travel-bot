import { randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import type { AgentEvent, RunPhase, TravelSnapshot } from "@app/shared/contract";
import { autoRetry } from "@grammyjs/auto-retry";
import { Bot, GrammyError, webhookCallback, type BotConfig, type Context } from "grammy";
import type { Handler } from "hono";
import type { WebhookPlan } from "../config/env.js";
import type { ConversationService } from "../conversations/conversation.service.js";
import { errorFields, type Logger } from "../observability/logger.js";
import { handleMessage, type ChannelAdapter } from "./adapter.js";
import {
  cancelKeyboard,
  COMPARE_REQUEST,
  parseCallback,
  renderFlightDetails,
  renderFlightList,
  searchKey,
} from "./telegram.render.js";
import type { TelegramUpdateRepository } from "./telegram.updates.js";

const TELEGRAM_MESSAGE_LIMIT = 4096;
/** Later attempts at a stored reply before it is given up, and the age after which it is no use. */
const MAX_DELIVERY_ATTEMPTS = 3;
const MAX_DELIVERY_AGE_MS = 24 * 60 * 60 * 1000;
/** Most stored replies one call of `retryDeliveries` sends, so a backlog cannot hold it for long. */
const RETRY_BATCH = 50;
/** Thrown by `@grammyjs/auto-retry` when the signal ends its wait between attempts. */
const WAIT_ABORTED = "Request aborted while waiting between retries";

/** The outcome of sending one reply. `sentChunks` counts the chunks Telegram accepted. */
type Delivery = { delivered: boolean; sentChunks: number; retryable: boolean; retryAfterSeconds?: number; category?: string };

/**
 * Why a send failed, and whether Telegram surely did not get it, so that sending it later cannot
 * make a duplicate.
 */
function classify(err: unknown): Pick<Delivery, "retryable" | "retryAfterSeconds" | "category"> {
  if (err instanceof GrammyError) {
    return {
      retryable: err.error_code === 429 || err.error_code >= 500,
      retryAfterSeconds: err.parameters?.retry_after,
      category: `http_${err.error_code}`,
    };
  }
  // The deadline ended a wait between attempts: no request was in flight.
  if (err instanceof Error && err.message === WAIT_ABORTED) return { retryable: true, category: "aborted_wait" };
  // No answer (a network error, or cut off mid-request): Telegram may have delivered it.
  return { retryable: false, category: "network" };
}

const WELCOME =
  'Hi! I\'m your Travel Assistant. Tell me where and when you need to fly, for example: "Tel Aviv to London next Monday".';
const PRIVATE_CHATS_ONLY = "I only work in private chats. Message me directly to plan a trip.";
const TEXT_ONLY = "I can only read text messages for now. Please type your request.";
const STATUS_LABEL: Record<RunPhase, string> = {
  thinking: "Thinking…",
  searching_flights: "Searching flights…",
  preparing_results: "Preparing your results…",
};
const CANCELLED = "Cancelled.";
const NOTHING_TO_CANCEL = "Nothing to cancel.";
const BUTTON_EXPIRED = "This button no longer works.";
const RESULTS_OUT_OF_DATE = "These results are out of date. Ask me to search again.";
const FLIGHT_GONE = "That flight is no longer available.";
const BUTTON_FAILED = "Something went wrong. Please try again.";

/**
 * Interface courtesies: typing, drafts, the status message and button answers. A rate limit ends
 * them at once instead of spending the chat's budget, which the reply needs.
 */
const NOT_RETRIED = new Set([
  "sendChatAction",
  "sendMessageDraft",
  "answerCallbackQuery",
  "editMessageText",
  "editMessageReplyMarkup",
  "deleteMessage",
]);

/** Telegram refuses an edit that changes nothing, for example a second tap on the same button. */
const notModified = (err: unknown) =>
  err instanceof GrammyError && err.error_code === 400 && /not modified/i.test(err.description);

/**
 * At most `limit` UTF-16 units of `text`, never ending inside a surrogate pair: half an emoji is
 * invalid text, and Telegram rejects it.
 */
function truncate(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const last = text.charCodeAt(limit - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit);
}

/**
 * Splits a reply into messages Telegram accepts. Cuts at the last line break before the limit,
 * else the last space, else at the limit itself (without splitting an emoji).
 */
export function splitForTelegram(text: string, limit = TELEGRAM_MESSAGE_LIMIT): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    let cut = window.lastIndexOf("\n");
    if (cut <= 0) cut = window.lastIndexOf(" ");
    if (cut <= 0) {
      const head = truncate(rest, limit);
      chunks.push(head);
      rest = rest.slice(head.length);
    } else {
      chunks.push(rest.slice(0, cut));
      rest = rest.slice(cut + 1);
    }
  }
  chunks.push(rest);
  return chunks.filter((chunk) => chunk.trim() !== "");
}

type TelegramMessage = { chatId: number; userId: number; text: string; updateId: number };

/** A press of an inline button: who pressed it, its data and the message it is on. */
type ButtonPress = {
  updateId: number;
  queryId: string;
  data: string;
  userId: number;
  message?: { message_id: number; chat: { id: number; type: string } };
};

/**
 * The Telegram channel. Conversation model: private direct messages, one continuous conversation
 * per Telegram user. It validates, deduplicates, normalizes and delegates to the same
 * Conversation Service as the Web channel.
 */
export function createTelegramChannel(deps: {
  token: string;
  service: ConversationService;
  updates: TelegramUpdateRepository;
  logger: Logger;
  /** Known bot identity. Without it grammY asks Telegram (getMe) on the first update. */
  botInfo?: BotConfig<Context>["botInfo"];
  /** How the Bot API is reached. Overridden only by tests. */
  client?: BotConfig<Context>["client"];
  /** How often the typing indicator is renewed during a run. */
  typingIntervalMs?: number;
  /** Minimum time between two draft updates of the same reply. */
  draftIntervalMs?: number;
  /** How long an unchanged draft is left before it is sent again; Telegram drops it after about 30 s. */
  draftRefreshMs?: number;
  /** Time allowed to deliver a reply, rate-limit waits included. */
  deliveryTimeoutMs?: number;
  /** How long a run goes before its status message is shown; a quicker run gets none. */
  statusDelayMs?: number;
  /** Time allowed for one status or button call. */
  statusTimeoutMs?: number;
}) {
  const { service, updates, logger } = deps;
  const statusDelayMs = deps.statusDelayMs ?? 1200;
  const statusTimeoutMs = deps.statusTimeoutMs ?? 5000;
  const typingIntervalMs = deps.typingIntervalMs ?? 4000;
  // Telegram asks bots to send about one message per second to a chat; drafts stay below that,
  // leaving room for the final reply.
  const draftIntervalMs = deps.draftIntervalMs ?? 1500;
  const draftRefreshMs = deps.draftRefreshMs ?? 25_000;
  const deliveryTimeoutMs = deps.deliveryTimeoutMs ?? 60_000;
  const bot = new Bot(deps.token, {
    ...(deps.botInfo && { botInfo: deps.botInfo }),
    ...(deps.client && { client: deps.client }),
  });

  // A rate limit is retried after the wait Telegram asks for (up to 30 seconds) and a Telegram
  // server error after a growing pause. A request that got no answer is not sent again: the
  // released plugin would retry it without a limit, and Telegram may already have delivered it.
  // The calls in NOT_RETRIED are best effort and never retried.
  const retry = autoRetry({ maxRetryAttempts: 2, maxDelaySeconds: 30, rethrowHttpErrors: true });
  bot.api.config.use((prev, method, payload, signal) =>
    NOT_RETRIED.has(method) ? prev(method, payload, signal) : retry(prev, method, payload, signal),
  );
  // grammY declares its own AbortSignal type; Node's is the same at run time.
  type ApiSignal = Parameters<typeof bot.api.sendMessage>[3];

  /** Runs one Bot API call within its own deadline. */
  async function withDeadline<T>(ms: number, call: (signal: ApiSignal) => Promise<T>): Promise<T> {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), ms);
    try {
      return await call(deadline.signal as ApiSignal);
    } finally {
      clearTimeout(timer);
    }
  }

  // Agent runs outlive the webhook request that started them. Tracked so shutdown and tests can wait.
  const background = new Set<Promise<void>>();
  const runInBackground = (task: Promise<void>) => {
    background.add(task);
    void task.finally(() => background.delete(task));
  };

  /**
   * Sends the chunks of a reply from `fromChunk` on, within `deliveryTimeoutMs`, rate-limit waits
   * included. Never throws: a failure is logged and classified.
   */
  async function deliver(chatId: number, text: string, updateId: number, fromChunk = 0): Promise<Delivery> {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), deliveryTimeoutMs);
    // grammY declares its own AbortSignal type; Node's is the same at run time.
    const signal = deadline.signal as Parameters<typeof bot.api.sendMessage>[3];
    const chunks = splitForTelegram(text);
    let sent = fromChunk;
    try {
      // Plain text: the assistant writes no Markdown, and unescaped Markdown would be rejected.
      for (; sent < chunks.length; sent++) await bot.api.sendMessage(chatId, chunks[sent]!, {}, signal);
      return { delivered: true, sentChunks: sent, retryable: false };
    } catch (err) {
      const failure = classify(err);
      logger.error("telegram_delivery_failed", {
        updateId,
        ...errorFields(err),
        reason: failure.category,
        ...(deadline.signal.aborted && { deliveryTimeoutMs }),
      });
      return { delivered: false, sentChunks: sent, ...failure };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Records how a delivery ended. `completed` only once every chunk was accepted. A stored reply
   * that surely did not arrive is kept for a later attempt, up to `MAX_DELIVERY_ATTEMPTS`;
   * anything else is `failed`. `attempts` counts the later attempts made so far.
   */
  async function recordDelivery(
    updateId: number,
    chatId: number,
    outcome: Delivery,
    replyMessageId: string | null,
    attempts: number,
  ): Promise<void> {
    if (outcome.delivered) return updates.finish(updateId, "completed");
    if (outcome.retryable && replyMessageId && attempts < MAX_DELIVERY_ATTEMPTS) {
      await updates.scheduleRetry(updateId, {
        chatId,
        replyMessageId,
        deliveredChunks: outcome.sentChunks,
        retryAfterSeconds: outcome.retryAfterSeconds,
        lastError: outcome.category!,
      });
      logger.warn("telegram_delivery_retry_scheduled", { updateId, attempts, reason: outcome.category });
      return;
    }
    await updates.finish(updateId, "failed", outcome.category);
    if (attempts > 0) logger.error("telegram_delivery_abandoned", { updateId, attempts, reason: outcome.category });
  }

  /**
   * Sends stored replies whose delivery is due again (of one chat, when given), without running
   * the Agent. Each is claimed by one caller only and resumes after the chunks already accepted.
   * Never throws; returns how many were delivered.
   */
  async function retryDeliveries(chatId?: number): Promise<number> {
    let delivered = 0;
    try {
      for (let n = 0; n < RETRY_BATCH; n++) {
        const due = await updates.claimDueRetry(chatId);
        if (!due) break;
        if (due.content === null || Date.now() - due.createdAt.getTime() > MAX_DELIVERY_AGE_MS) {
          const reason = due.content === null ? "reply_missing" : "expired";
          await updates.finish(due.updateId, "failed", reason);
          logger.error("telegram_delivery_abandoned", { updateId: due.updateId, attempts: due.attempts, reason });
          continue;
        }
        const outcome = await deliver(due.chatId, due.content, due.updateId, due.deliveredChunks);
        await recordDelivery(due.updateId, due.chatId, outcome, due.replyMessageId, due.attempts);
        if (outcome.delivered) {
          delivered++;
          logger.info("telegram_delivery_retried", { updateId: due.updateId, attempts: due.attempts });
          // The reply no longer lists the flights (the chat shows them as a list), so they follow it.
          await sendLatestFlightList(due.chatId, due.createdAt, due.updateId);
        }
      }
    } catch (err) {
      logger.error("telegram_delivery_retry_failed", errorFields(err));
    }
    return delivered;
  }

  /**
   * Sends the flights of a search as one message with number buttons, after the reply. A keyboard
   * Telegram rejects is dropped, the text still goes. Any other failure is logged and not retried:
   * the list may have arrived. Never throws and never changes the update's status.
   */
  async function sendFlightList(chatId: number, travel: TravelSnapshot, updateId: number): Promise<void> {
    const { text, keyboard } = renderFlightList(travel);
    try {
      await withDeadline(deliveryTimeoutMs, async (signal) => {
        try {
          await bot.api.sendMessage(chatId, text, { reply_markup: keyboard }, signal);
        } catch (err) {
          if (!(err instanceof GrammyError && err.error_code === 400)) throw err;
          await bot.api.sendMessage(chatId, text, {}, signal);
        }
      });
    } catch (err) {
      logger.error("telegram_flight_list_failed", { updateId, ...errorFields(err) });
    }
  }

  /** After a reply delivered late: the chat's current flights, unless the search is older than the message. */
  async function sendLatestFlightList(chatId: number, since: Date, updateId: number): Promise<void> {
    try {
      // In a private chat the chat ID is the user's ID.
      const ownerId = `telegram:${chatId}`;
      const conversation = await service.getOrCreateTelegramConversation(ownerId);
      const travel = await service.getTravel(ownerId, conversation.id);
      if (travel?.status === "ok" && Date.parse(travel.searchedAt) >= since.getTime()) {
        await sendFlightList(chatId, travel, updateId);
      }
    } catch (err) {
      logger.error("telegram_flight_list_failed", { updateId, ...errorFields(err) });
    }
  }

  /** A fixed reply that needs no agent run. It is not stored, so it is never sent again. */
  async function replyWithoutAgent(ctx: Context, text: string): Promise<void> {
    const updateId = ctx.update.update_id;
    if (!ctx.chat) return updates.finish(updateId, "completed");
    await recordDelivery(updateId, ctx.chat.id, await deliver(ctx.chat.id, text, updateId), null, 0);
  }

  /** The Telegram channel: a message is a private text, and the reply is one or more messages. */
  const adapter: ChannelAdapter<TelegramMessage> = {
    channel: "telegram",
    logFields: ({ updateId }) => ({ updateId }),
    async toIncoming({ userId, text }) {
      const ownerId = `telegram:${userId}`;
      const conversation = await service.getOrCreateTelegramConversation(ownerId);
      return {
        channel: "telegram",
        ownerId,
        conversationId: conversation.id,
        message: text,
        messageId: randomUUID(),
        // The flights follow the reply as a numbered list with buttons, so the reply does not list them.
        flightCards: true,
      };
    },
    present({ chatId, updateId }) {
      // Cancels everything this presenter sends once the final reply is due.
      const stop = new AbortController();
      // grammY declares its own AbortSignal type; Node's is the same at run time.
      const signal = stop.signal as Parameters<typeof bot.api.sendChatAction>[3];

      // Telegram shows "typing" for about five seconds per call, so it is repeated until the first
      // draft shows progress instead. It is a courtesy: only the first failure is logged, and the
      // first call is not awaited, so two quick messages reach the service in the order they arrived.
      let typingFailed = false;
      const showTyping = () =>
        void bot.api.sendChatAction(chatId, "typing", {}, signal).catch((err) => {
          if (stop.signal.aborted) return;
          if (!typingFailed) logger.warn("telegram_typing_failed", { updateId, ...errorFields(err) });
          typingFailed = true;
          // Telegram refused it (a blocked bot, a rate limit): asking again would fail again. A
          // network error may pass, so typing goes on.
          if (err instanceof GrammyError) clearInterval(typing);
        });
      showTyping();
      const typing = setInterval(showTyping, typingIntervalMs);

      // The reply so far is shown as a draft under one id, so Telegram animates it as it grows.
      // The first draft goes out at once, then at most one per interval and never two at a time;
      // unchanged text is sent again only before Telegram drops the preview. The first failure
      // ends drafts for this reply; the final message never depends on them.
      const draftId = randomInt(1, 2 ** 31);
      let text = "";
      let shown = "";
      let lastDraftAt = 0;
      let failed = false;
      let timer: NodeJS.Timeout | undefined;
      let timerDue = 0;
      let sending: Promise<void> | undefined;

      function scheduleDraft() {
        if (sending || failed || stop.signal.aborted) return;
        const draft = truncate(text, TELEGRAM_MESSAGE_LIMIT);
        if (draft.trim() === "") return;
        const due = lastDraftAt + (draft === shown ? draftRefreshMs : draftIntervalMs);
        // A pending refresh is due later than new text may go: it is replaced, never waited for.
        if (timer && timerDue <= due) return;
        clearTimeout(timer);
        timerDue = due;
        timer = setTimeout(
          () => {
            timer = undefined;
            sending = sendDraft().finally(() => {
              sending = undefined;
              scheduleDraft();
            });
          },
          Math.max(0, due - Date.now()),
        );
      }

      async function sendDraft() {
        // The latest text is sent: tokens that arrived while waiting are included.
        const draft = truncate(text, TELEGRAM_MESSAGE_LIMIT);
        if (draft.trim() === "") return;
        shown = draft;
        lastDraftAt = Date.now();
        try {
          await bot.api.sendMessageDraft(chatId, draftId, draft, {}, signal);
          clearInterval(typing);
        } catch (err) {
          failed = true;
          if (!stop.signal.aborted) logger.warn("telegram_draft_failed", { updateId, ...errorFields(err) });
        }
      }

      // The run's status: one message with a Cancel button, sent once the run has taken
      // `statusDelayMs`, edited when its phase changes and removed when the run ends. Its calls
      // go one at a time, each within its own deadline and never with `stop`: a rate limit cannot
      // hold the reply, and the message can still be removed once `stop` has aborted the drafts.
      let runId: string | undefined;
      let label = STATUS_LABEL.thinking;
      let statusId: number | undefined;
      let statusShown: string | undefined;
      let statusDue = false;
      // A failed send may still have arrived: sending again could show two status messages.
      let statusSendFailed = false;
      let statusTimer: NodeJS.Timeout | undefined;
      let statusCalls: Promise<void> = Promise.resolve();
      // The latest search of this run, listed after the reply.
      let travel: TravelSnapshot | undefined;

      /** Queues one status call behind the others. Never throws. */
      function statusCall(call: (signal: ApiSignal) => Promise<unknown>): Promise<void> {
        statusCalls = statusCalls.then(() =>
          withDeadline(statusTimeoutMs, call).then(
            () => {},
            (err) => {
              if (!notModified(err)) logger.warn("telegram_status_failed", { updateId, ...errorFields(err) });
            },
          ),
        );
        return statusCalls;
      }

      function showStatus() {
        if (!statusDue || stop.signal.aborted) return;
        void statusCall(async (deadline) => {
          // The label is read when the call runs, so a phase that passed while waiting is skipped.
          if (label === statusShown || statusSendFailed || stop.signal.aborted) return;
          const shownLabel = label;
          const markup = { reply_markup: cancelKeyboard(runId!) };
          if (statusId === undefined) {
            try {
              statusId = (await bot.api.sendMessage(chatId, shownLabel, markup, deadline)).message_id;
            } catch (err) {
              statusSendFailed = true;
              throw err;
            }
          } else {
            await bot.api.editMessageText(chatId, statusId, shownLabel, markup, deadline);
          }
          statusShown = shownLabel;
        });
      }

      /** Deletes the status message, or at least its Cancel button when Telegram refuses. */
      function removeStatus(): Promise<void> {
        const id = statusId;
        if (id === undefined) return Promise.resolve();
        return statusCall(async (deadline) => {
          try {
            await bot.api.deleteMessage(chatId, id, deadline);
          } catch {
            await bot.api.editMessageReplyMarkup(chatId, id, {}, deadline);
          }
        });
      }

      return {
        onEvent(event: AgentEvent) {
          if (event.type === "agent_started") {
            runId = event.runId;
            statusTimer = setTimeout(() => {
              statusDue = true;
              showStatus();
            }, statusDelayMs);
          } else if (event.type === "progress") {
            label = STATUS_LABEL[event.phase];
            showStatus();
          } else if (event.type === "flight_results") {
            travel = event.travel;
          } else if (event.type === "token") {
            text = event.restart ? event.delta : text + event.delta;
            scheduleDraft();
          }
        },
        async finish(result) {
          // Nothing started here may reach the chat after the final message: the timers stop,
          // the request in flight is aborted, and it has settled before the reply is sent.
          clearInterval(typing);
          clearTimeout(timer);
          clearTimeout(statusTimer);
          stop.abort();
          await sending;
          // Bounded by each call's own deadline.
          await statusCalls;

          if (result.status === "cancelled") {
            // The status message says so, or a message does when none was shown or the edit
            // failed (edits are not retried). Without `reply_markup` the edit also removes the
            // Cancel button. No reply is sent.
            const id = statusId;
            await statusCall(async (deadline) => {
              if (id !== undefined) {
                try {
                  return await bot.api.editMessageText(chatId, id, CANCELLED, {}, deadline);
                } catch (err) {
                  logger.warn("telegram_status_failed", { updateId, ...errorFields(err) });
                }
              }
              return bot.api.sendMessage(chatId, CANCELLED, {}, deadline);
            });
            await updates
              .finish(updateId, "completed")
              .catch((err) => logger.error("telegram_update_status_failed", { updateId, ...errorFields(err) }));
            return;
          }

          await removeStatus();
          // A reply of this chat that could not be delivered earlier goes first, so replies stay in order.
          await retryDeliveries(chatId);
          // The reply is already stored, so a failed delivery never runs the agent again. Only a
          // stored reply can be sent later; an error text cannot.
          const reply = result.status === "completed" ? result.content : result.error.message;
          const outcome = await deliver(chatId, reply, updateId);
          await recordDelivery(updateId, chatId, outcome, result.status === "completed" ? result.messageId : null, 0).catch(
            (err) => logger.error("telegram_update_status_failed", { updateId, ...errorFields(err) }),
          );
          // An undelivered reply is followed by the list when it is delivered later.
          if (result.status === "completed" && outcome.delivered && travel?.status === "ok") {
            await sendFlightList(chatId, travel, updateId);
          }
        },
      };
    },
  };

  // Telegram redelivers an update it thinks was not handled. The update id is claimed first, so a
  // redelivery stops here. If the claim itself fails, the error propagates, the webhook answers
  // with an error status and Telegram redelivers later.
  bot.use(async (ctx, next) => {
    if (await updates.claim(ctx.update.update_id)) return next();
    logger.info("telegram_duplicate_update", { updateId: ctx.update.update_id });
  });

  /**
   * `/cancel`: cancels the user's running run, without waiting for the conversation. The run's
   * own status message then says "Cancelled.", so the command gets no reply of its own.
   */
  async function cancelActiveRun(ctx: Context, userId: number): Promise<void> {
    const ownerId = `telegram:${userId}`;
    const conversation = await service.getOrCreateTelegramConversation(ownerId);
    if ((await service.cancelRun(ownerId, conversation.id)).status === "cancelled") {
      return updates.finish(ctx.update.update_id, "completed");
    }
    return replyWithoutAgent(ctx, NOTHING_TO_CANCEL);
  }

  // Compare presses whose comparison is still running, by chat and search: a second press is dropped.
  const comparing = new Set<string>();

  /**
   * Handles a button press. The user is who pressed it, never anything in the button's data.
   * Every press is answered and its update recorded; only Compare runs the agent.
   */
  async function handleButton({ updateId, queryId, data, userId, message }: ButtonPress): Promise<void> {
    const answer = (text?: string) =>
      withDeadline(statusTimeoutMs, (signal) => bot.api.answerCallbackQuery(queryId, text === undefined ? {} : { text }, signal)).catch(
        (err) => logger.warn("telegram_callback_answer_failed", { updateId, ...errorFields(err) }),
      );
    const done = async (text?: string) => {
      await answer(text);
      await updates.finish(updateId, "completed");
    };

    try {
      const callback = message?.chat.type === "private" ? parseCallback(data) : null;
      if (!message || !callback) return await done(BUTTON_EXPIRED);
      const chatId = message.chat.id;
      const messageId = message.message_id;
      const ownerId = `telegram:${userId}`;
      const conversation = await service.getOrCreateTelegramConversation(ownerId);

      if (callback.action === "cancel") {
        const result = await service.cancelRun(ownerId, conversation.id, callback.runId);
        if (result.status === "cancelled") return await done("Cancelling…");
        // The run has ended (or its status message was left behind): the button goes.
        await withDeadline(statusTimeoutMs, (signal) => bot.api.editMessageReplyMarkup(chatId, messageId, {}, signal)).catch(
          (err) => logger.warn("telegram_status_failed", { updateId, ...errorFields(err) }),
        );
        return await done(NOTHING_TO_CANCEL);
      }

      // A button of an older search is refused and its keyboard left alone: if the newer
      // search's run is cancelled, that search is taken back and the older list is valid again.
      const travel = await service.getTravel(ownerId, conversation.id);
      if (!travel || searchKey(travel) !== callback.key) return await done(RESULTS_OUT_OF_DATE);

      if (callback.action === "compare") {
        const running = `${chatId}:${callback.key}`;
        if (comparing.has(running)) return await done("Already comparing…");
        comparing.add(running);
        try {
          await answer("Comparing…");
          // Runs like a typed message; its presenter records the update.
          await handleMessage(adapter, { service, logger }, { chatId, userId, text: COMPARE_REQUEST, updateId });
        } finally {
          comparing.delete(running);
        }
        return;
      }

      const view = callback.action === "details" ? renderFlightDetails(travel, callback.flightId) : renderFlightList(travel);
      if (!view) return await done(FLIGHT_GONE);
      await withDeadline(statusTimeoutMs, (signal) =>
        bot.api.editMessageText(chatId, messageId, view.text, { reply_markup: view.keyboard }, signal),
      ).catch((err) => {
        // A second tap on the same button changes nothing.
        if (!notModified(err)) throw err;
      });
      await done();
    } catch (err) {
      logger.error("telegram_callback_failed", { updateId, ...errorFields(err) });
      await answer(BUTTON_FAILED);
      await updates
        .finish(updateId, "failed")
        .catch((e) => logger.error("telegram_update_status_failed", { updateId, ...errorFields(e) }));
    }
  }

  bot.on("message", async (ctx) => {
    if (ctx.chat.type !== "private") return replyWithoutAgent(ctx, PRIVATE_CHATS_ONLY);
    const text = ctx.message.text;
    if (text === undefined) return replyWithoutAgent(ctx, TEXT_ONLY);
    if (text.trim() === "/start") return replyWithoutAgent(ctx, WELCOME);
    if (text.trim() === "/cancel") return cancelActiveRun(ctx, ctx.from.id);

    // Return now so the webhook is acknowledged quickly; Telegram would otherwise time out and redeliver.
    runInBackground(
      handleMessage(adapter, { service, logger }, { chatId: ctx.chat.id, userId: ctx.from.id, text, updateId: ctx.update.update_id }),
    );
  });

  bot.on("callback_query:data", (ctx) => {
    const { id, data, message } = ctx.callbackQuery;
    // Like a message, the press is handled after the webhook is acknowledged.
    runInBackground(handleButton({ updateId: ctx.update.update_id, queryId: id, data, userId: ctx.from.id, message }));
  });

  // Anything else needs no reply.
  bot.use((ctx) => updates.finish(ctx.update.update_id, "completed"));

  return {
    bot,
    /** Resolves when no agent run or delivery retry started here is still in flight. */
    async idle(): Promise<void> {
      while (background.size > 0) await Promise.allSettled([...background]);
    },
    /** Sends every stored reply whose delivery is due again. Run once at start-up. */
    retryDeliveries(): Promise<number> {
      const task = retryDeliveries();
      runInBackground(task.then(() => {}));
      return task;
    },
  };
}

/**
 * The webhook endpoint. Telegram's secret token is checked first, before the body is read and
 * before grammY sees the request: on its first request grammY asks Telegram who the bot is
 * (getMe), and a request that is not from Telegram must not cause that call.
 */
export function telegramWebhookHandler(bot: Bot, secretToken: string): Handler {
  const expected = Buffer.from(secretToken);
  const handleUpdate = webhookCallback(bot, "hono", { secretToken }) as unknown as Handler;
  return (c, next) => {
    const given = Buffer.from(c.req.header("x-telegram-bot-api-secret-token") ?? "");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return c.body(null, 401);
    return handleUpdate(c, next);
  };
}

/** Update types the bot receives; button presses arrive as callback queries. */
export const WEBHOOK_UPDATES = ["message", "callback_query"] as const;

export async function registerWebhook(bot: Bot, url: string, secret: string, signal?: AbortSignal): Promise<void> {
  // grammY declares its own AbortSignal type; Node's is the same at run time.
  const apiSignal = signal as Parameters<typeof bot.api.setWebhook>[2];
  await bot.api.setWebhook(url, { secret_token: secret, allowed_updates: [...WEBHOOK_UPDATES] }, apiSignal);
}

/**
 * One bot token has one webhook: `start` takes it for this process and `stop` hands it back to
 * production when the plan says so. `stop` is bounded, runs once and never throws, so shutdown
 * always completes; a failed hand-back is logged with the command that repairs it.
 */
export function webhookLifecycle(deps: { bot: Bot; plan: WebhookPlan; secret: string; logger: Logger; timeoutMs?: number }) {
  const { bot, plan, secret, logger } = deps;
  const timeoutMs = deps.timeoutMs ?? 5000;
  let stopping: Promise<void> | undefined;

  async function restore(url: string) {
    const deadline = AbortSignal.timeout(timeoutMs);
    try {
      await registerWebhook(bot, url, secret, deadline);
      logger.info("telegram_webhook_restored", { url });
    } catch (err) {
      logger.error("telegram_webhook_restore_failed", {
        url,
        ...errorFields(err),
        ...(deadline.aborted && { timeoutMs }),
        recovery: "npm run webhook:production",
      });
    }
  }

  return {
    async start(): Promise<void> {
      if (!plan.register) return;
      try {
        await registerWebhook(bot, plan.register, secret);
        logger.info("telegram_webhook_registered", { url: plan.register });
      } catch (err) {
        logger.error("telegram_webhook_failed", { url: plan.register, ...errorFields(err) });
      }
    },
    stop(): Promise<void> {
      stopping ??= plan.restoreOnExit ? restore(plan.restoreOnExit) : Promise.resolve();
      return stopping;
    },
  };
}
