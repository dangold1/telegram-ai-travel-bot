import { randomUUID } from "node:crypto";
import type { AgentRunner } from "../agent/agent.js";
import { classifyAgentError, RunCancelledError } from "../agent/errors.js";
import type { AgentEvent, RunPhase, TravelSnapshot } from "@app/shared/contract";
import { errorFields, type Logger } from "../observability/logger.js";
import type { Channel, Conversation, ConversationRepository } from "./conversation.repository.js";
import type { Message, MessageRepository } from "./message.repository.js";

type MessageError = Omit<Extract<AgentEvent, { type: "error" }>, "type">;

export type IncomingMessage = {
  channel: Channel;
  /** Derived by the trusted adapter, never taken from the client or the model. */
  ownerId: string;
  conversationId: string;
  message: string;
  /** Idempotency key and id of the stored user message: clientRequestId on Web, generated for Telegram. */
  messageId: string;
  /** The channel shows flight results as cards, so the reply does not have to list them. */
  flightCards?: boolean;
  /** Identifiers of the channel's request for the log (request id, update id). Never content. */
  trace?: Record<string, unknown>;
};

export type ProcessResult =
  | { status: "completed"; messageId: string; content: string }
  | { status: "failed"; error: MessageError }
  | { status: "cancelled"; runId: string };

/** `not_active`: no such run, or it is past the point where it could still be cancelled. */
export type CancelResult = { status: "cancelled"; runId: string } | { status: "not_active" };

/**
 * The running run of a conversation. `cancelRequested` and `settled` fix its outcome: whichever
 * is set first wins, and each is set without an `await` before it.
 */
type ActiveRun = { runId: string; controller: AbortController; cancelRequested: boolean; settled: boolean };

/** Also used for a conversation that exists but belongs to someone else. */
export class ConversationNotFoundError extends Error {
  override name = "ConversationNotFoundError";
  constructor() {
    super("Conversation not found.");
  }
}

const IN_PROGRESS: MessageError = {
  code: "in_progress",
  message: "Your previous message is still being processed.",
  // Once the run has finished, the same request returns the stored reply.
  retryable: true,
};
const REQUEST_ID_REUSED: MessageError = {
  code: "agent_error",
  message: "This request ID was already used. Please send your message again.",
  retryable: false,
};

export type ConversationService = ReturnType<typeof createConversationService>;

/** The single entry point for both channels: ownership, transcript, safe retry, one run per conversation. */
export function createConversationService(deps: {
  conversations: ConversationRepository;
  messages: MessageRepository;
  runner: AgentRunner;
  logger: Logger;
  /** Longest a channel may take to present a result before the conversation is released anyway. */
  resultTimeoutMs?: number;
}) {
  const { conversations, messages, runner, logger } = deps;
  const resultTimeoutMs = deps.resultTimeoutMs ?? 90_000;

  // All three are process-local, which is correct for the single instance this service runs as.
  const inFlight = new Set<string>();
  const locks = new Map<string, Promise<void>>();
  // One entry per conversation is enough: the lock lets one run at a time.
  const activeRuns = new Map<string, ActiveRun>();

  /** Runs tasks of one conversation strictly one after another. Other conversations are not delayed. */
  function withConversationLock<T>(conversationId: string, task: () => Promise<T>): Promise<T> {
    const result = (locks.get(conversationId) ?? Promise.resolve()).then(task);
    const tail = result.then(
      () => {},
      () => {},
    );
    locks.set(conversationId, tail);
    void tail.then(() => {
      if (locks.get(conversationId) === tail) locks.delete(conversationId);
    });
    return result;
  }

  /** Shows a result in its channel. Bounded and never throws, so the conversation is always released. */
  async function present(
    input: IncomingMessage,
    result: ProcessResult,
    onResult?: (result: ProcessResult) => Promise<void>,
  ): Promise<void> {
    if (!onResult) return;
    const fields = { ...input.trace, channel: input.channel };
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), resultTimeoutMs);
    });
    try {
      if ((await Promise.race([onResult(result), timedOut])) === "timeout") {
        logger.error("reply_presentation_timeout", { ...fields, resultTimeoutMs });
      }
    } catch (err) {
      logger.error("reply_presentation_failed", { ...fields, ...errorFields(err) });
    } finally {
      clearTimeout(timer);
    }
  }

  async function getOwned(ownerId: string, conversationId: string): Promise<Conversation> {
    const conversation = await conversations.findOwned(conversationId, ownerId);
    if (!conversation) throw new ConversationNotFoundError();
    return conversation;
  }

  /** Runs inside the conversation lock: everything from storing the user message to storing the reply. */
  async function handle(
    conversation: Conversation,
    input: IncomingMessage,
    emit: (event: AgentEvent) => void,
  ): Promise<ProcessResult> {
    const fail = (error: MessageError): ProcessResult => {
      emit({ type: "error", ...error });
      return { status: "failed", error };
    };
    const runId = randomUUID();
    const startedAt = Date.now();
    const trace = { ...input.trace, runId, conversationId: conversation.id, channel: input.channel };
    const logFields = () => ({ ...trace, durationMs: Date.now() - startedAt });
    let ownsMessage = false;
    let run: ActiveRun | undefined;
    const cancelled = async (): Promise<ProcessResult> => {
      await messages
        .setStatus(input.messageId, "cancelled")
        .catch((e) => logger.error("message_status_update_failed", errorFields(e)));
      logger.info("agent_run_cancelled", logFields());
      emit({ type: "cancelled", runId });
      return { status: "cancelled", runId };
    };

    try {
      const { message, created } = await messages.insertUser({
        id: input.messageId,
        conversationId: conversation.id,
        content: input.message,
      });

      if (!created) {
        if (message.conversationId !== conversation.id || message.role !== "user") return fail(REQUEST_ID_REUSED);
        if (message.status === "completed") {
          const reply = await messages.findReplyTo(message.id);
          if (!reply) throw new Error("Completed message has no stored reply.");
          emit({ type: "completed", messageId: reply.id, content: reply.content });
          return { status: "completed", messageId: reply.id, content: reply.content };
        }
        // A request that is still queued or running here was answered before the lock, so a
        // pending row is a run that died without recording its failure. It is retried like a failed one.
        if (!(await messages.claimForRetry(message.id))) return fail(IN_PROGRESS);
      }
      ownsMessage = true;

      const active: ActiveRun = { runId, controller: new AbortController(), cancelRequested: false, settled: false };
      run = active;
      activeRuns.set(conversation.id, active);
      emit({ type: "agent_started", runId });
      // One mapping from run events to phases for every channel; a phase is sent when it changes.
      let phase: RunPhase | undefined;
      const progress = (next: RunPhase) => {
        if (next === phase) return;
        phase = next;
        emit({ type: "progress", phase });
      };
      progress("thinking");
      let toolStartedAt = Date.now();
      const { text } = await runner.run(
        {
          threadId: conversation.threadId,
          messageId: message.id,
          text: message.content,
          retry: !created,
          flightCards: input.flightCards,
          trace,
          signal: active.controller.signal,
        },
        (event) => {
          // Nothing of a cancelled run reaches the channel but `cancelled` itself.
          if (active.cancelRequested) return;
          if (event.type === "tool_started") toolStartedAt = Date.now();
          if (event.type === "tool_completed") {
            logger.info("tool_completed", { ...logFields(), tool: event.tool, durationMs: Date.now() - toolStartedAt });
          }
          emit(event);
          if (event.type === "tool_started") progress("searching_flights");
          if (event.type === "tool_completed") progress("preparing_results");
        },
      );

      // The decision point: a cancel requested before here wins, one requested after is refused.
      if (active.cancelRequested) return await cancelled();
      active.settled = true;

      const reply = await messages.insertReply({
        conversationId: conversation.id,
        userMessageId: message.id,
        content: text,
      });
      // The reply is stored: a failure to move the conversation up the list must not fail it.
      await conversations.touch(conversation.id).catch((e) => logger.warn("conversation_touch_failed", errorFields(e)));
      logger.info("agent_run_completed", logFields());
      emit({ type: "completed", messageId: reply.id, content: reply.content });
      return { status: "completed", messageId: reply.id, content: reply.content };
    } catch (err) {
      // The same decision point for a run that failed.
      if (run?.cancelRequested) return await cancelled();
      if (run) run.settled = true;
      logger.error("agent_run_failed", { ...logFields(), ...errorFields(err) });
      if (ownsMessage) {
        await messages
          .setStatus(input.messageId, "failed")
          .catch((e) => logger.error("message_status_update_failed", errorFields(e)));
      }
      return fail(classifyAgentError(err));
    } finally {
      if (run) activeRuns.delete(conversation.id);
    }
  }

  return {
    createWebConversation: (ownerId: string): Promise<Conversation> => conversations.createWeb(ownerId),

    getOrCreateTelegramConversation: (ownerId: string): Promise<Conversation> =>
      conversations.getOrCreateTelegram(ownerId),

    getOwned,

    async listMessages(ownerId: string, conversationId: string): Promise<Message[]> {
      const conversation = await getOwned(ownerId, conversationId);
      return messages.listByConversation(conversation.id);
    },

    async getTravel(ownerId: string, conversationId: string): Promise<TravelSnapshot | null> {
      const conversation = await getOwned(ownerId, conversationId);
      return runner.getTravel(conversation.threadId);
    },

    /**
     * Cancels the conversation's running run, the one with `runId` when given. Returns at once: the
     * run's own events end with `cancelled`. Only this aborts a run; a closed channel never does.
     */
    async cancelRun(ownerId: string, conversationId: string, runId?: string): Promise<CancelResult> {
      const conversation = await getOwned(ownerId, conversationId);
      const run = activeRuns.get(conversation.id);
      if (!run || run.settled || (runId !== undefined && run.runId !== runId)) return { status: "not_active" };
      if (!run.cancelRequested) {
        run.cancelRequested = true;
        run.controller.abort(new RunCancelledError());
      }
      return { status: "cancelled", runId: run.runId };
    },

    /**
     * Handles one inbound message from either channel. Agent failures are returned, never thrown;
     * the only rejections are an unknown conversation and a database failure before the run.
     * `onResult` presents the result before the conversation's next message starts, so the
     * replies of one conversation reach the channel in order.
     */
    async processMessage(
      input: IncomingMessage,
      onEvent?: (event: AgentEvent) => void,
      onResult?: (result: ProcessResult) => Promise<void>,
    ): Promise<ProcessResult> {
      const emit = (event: AgentEvent) => {
        try {
          onEvent?.(event);
        } catch (err) {
          // A listener that went away (a closed browser tab) must not fail the run.
          logger.warn("event_listener_failed", errorFields(err));
        }
      };

      const conversation = await getOwned(input.ownerId, input.conversationId);

      // The same request sent again while it is queued or running: answer at once, write nothing.
      if (inFlight.has(input.messageId)) {
        emit({ type: "error", ...IN_PROGRESS });
        const result: ProcessResult = { status: "failed", error: IN_PROGRESS };
        await present(input, result, onResult);
        return result;
      }
      inFlight.add(input.messageId);
      try {
        // The lock is taken before the user message is stored, so two messages sent together are
        // stored as user, assistant, user, assistant and every reply directly follows its message.
        return await withConversationLock(conversation.id, async () => {
          const result = await handle(conversation, input, emit);
          await present(input, result, onResult);
          return result;
        });
      } finally {
        inFlight.delete(input.messageId);
      }
    },
  };
}
