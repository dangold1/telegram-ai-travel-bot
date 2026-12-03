import { randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import type { AgentEvent } from "@app/shared/contract";
import { autoRetry } from "@grammyjs/auto-retry";
import { Bot, GrammyError, webhookCallback, type BotConfig, type Context } from "grammy";
import type { Handler } from "hono";
import type { ConversationService } from "../conversations/conversation.service.js";
import { errorFields, type Logger } from "../observability/logger.js";
import { handleMessage, type ChannelAdapter } from "./adapter.js";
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
}) {
  const { service, updates, logger } = deps;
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
  // Typing and drafts are best effort and never retried: a rate limit ends them at once instead
  // of spending the chat's budget, which the final reply needs.
  const retry = autoRetry({ maxRetryAttempts: 2, maxDelaySeconds: 30, rethrowHttpErrors: true });
  bot.api.config.use((prev, method, payload, signal) =>
    method === "sendChatAction" || method === "sendMessageDraft"
      ? prev(method, payload, signal)
      : retry(prev, method, payload, signal),
  );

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
        }
      }
    } catch (err) {
      logger.error("telegram_delivery_retry_failed", errorFields(err));
    }
    return delivered;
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
      return { channel: "telegram", ownerId, conversationId: conversation.id, message: text, messageId: randomUUID() };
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

      return {
        onEvent(event: AgentEvent) {
          if (event.type !== "token") return;
          text = event.restart ? event.delta : text + event.delta;
          scheduleDraft();
        },
        async finish(result) {
          // Nothing started here may reach the chat after the final message: the timers stop,
          // the request in flight is aborted, and it has settled before the reply is sent.
          clearInterval(typing);
          clearTimeout(timer);
          stop.abort();
          await sending;
          // A reply of this chat that could not be delivered earlier goes first, so replies stay in order.
          await retryDeliveries(chatId);
          // The reply is already stored, so a failed delivery never runs the agent again. Only a
          // stored reply can be sent later; an error text cannot.
          const reply = result.status === "completed" ? result.content : result.error.message;
          const outcome = await deliver(chatId, reply, updateId);
          await recordDelivery(updateId, chatId, outcome, result.status === "completed" ? result.messageId : null, 0).catch(
            (err) => logger.error("telegram_update_status_failed", { updateId, ...errorFields(err) }),
          );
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

  bot.on("message", async (ctx) => {
    if (ctx.chat.type !== "private") return replyWithoutAgent(ctx, PRIVATE_CHATS_ONLY);
    const text = ctx.message.text;
    if (text === undefined) return replyWithoutAgent(ctx, TEXT_ONLY);
    if (text.trim() === "/start") return replyWithoutAgent(ctx, WELCOME);

    // Return now so the webhook is acknowledged quickly; Telegram would otherwise time out and redeliver.
    runInBackground(
      handleMessage(adapter, { service, logger }, { chatId: ctx.chat.id, userId: ctx.from.id, text, updateId: ctx.update.update_id }),
    );
  });

  // Anything that is not a message needs no reply.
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
