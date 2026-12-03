import { AsyncLocalStorage } from "node:async_hooks";
import { travelSnapshotSchema, type TravelSnapshot } from "@app/shared/contract";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { HumanMessage, RemoveMessage, SystemMessage, type AIMessage, type BaseMessage } from "@langchain/core/messages";
import type { StructuredToolInterface } from "@langchain/core/tools";
import type { BaseCheckpointSaver } from "@langchain/langgraph";
import { withLangGraph } from "@langchain/langgraph/zod";
import {
  createAgent,
  createMiddleware,
  dynamicSystemPromptMiddleware,
  modelFallbackMiddleware,
  modelRetryMiddleware,
  toolErrorMiddleware,
} from "langchain";
import { z } from "zod";
import { errorFields, type Logger } from "../observability/logger.js";
import { EmptyResponseError, failureReason, isTransientLlmError, safeToolError } from "./errors.js";
import { travelAssistantPrompt } from "./prompt.js";
import { createSearchFlightsTool } from "./tools/searchFlights.js";

/** Progress reported while a run is in flight. */
export type RunEvent =
  | { type: "tool_started" | "tool_completed"; tool: string }
  | { type: "flight_results"; travel: TravelSnapshot }
  /** `restart`: this text belongs to another model call than the text before it, which is dropped. */
  | { type: "token"; delta: string; restart?: true };

/** What one run knows besides the thread: given per run, never checkpointed. */
const runContext = z.object({
  flightCards: z.boolean().optional(),
  trace: z.record(z.string(), z.unknown()).optional(),
});
type RunContext = z.infer<typeof runContext>;

export type AgentRunInput = RunContext & {
  /** LangGraph thread: one per conversation, resolved by the server. */
  threadId: string;
  /** Id of the stored user message. Reused on retry, so the message is replaced, not appended. */
  messageId: string;
  text: string;
  /** The message was sent before and its run failed. An answer the thread already holds is returned as is. */
  retry?: boolean;
  /** Aborted to cancel the run: the turn is taken back out of the thread and `run` rejects with the abort reason. */
  signal?: AbortSignal;
};

export type AgentRunner = {
  run(input: AgentRunInput, onEvent?: (event: RunEvent) => void): Promise<{ text: string }>;
  /** The travel context and latest flight results of a thread, or null before the first search. */
  getTravel(threadId: string): Promise<TravelSnapshot | null>;
};

export type AgentRunnerDeps = {
  model: BaseChatModel;
  /** Answers a model call that failed on `model`. */
  fallbackModel?: BaseChatModel;
  /** Time allowed for one call of `model` before the fallback takes over. Used only with a fallback. */
  mainModelTimeoutMs?: number;
  checkpointer: BaseCheckpointSaver;
  /** Defaults to the flight search tool. Overridden only by tests. */
  tools?: StructuredToolInterface[];
  /** Time allowed for one whole run, retries included. */
  timeoutMs: number;
  /** Retries of a model call after a transient failure. Defaults to none. */
  maxRetries?: number;
  /** Delay before the first retry; it doubles from there. Defaults to one second. */
  retryInitialDelayMs?: number;
  logger?: Logger;
  now?: () => Date;
};

const hasToolCalls = (message: BaseMessage) => Boolean((message as AIMessage).tool_calls?.length);
/** The model id as the provider knows it (`ChatGoogle.model`). */
const nameOf = (model: BaseChatModel) => String((model as { model?: unknown }).model ?? model.getName());

/** The one agent behind both channels. It does not know which channel a message came from. */
export function createAgentRunner(deps: AgentRunnerDeps): AgentRunner {
  const now = deps.now ?? (() => new Date());

  // The fallback only answers a call that failed. A slow model does not fail, so its calls get
  // their own time limit, well inside the run's.
  const model =
    deps.fallbackModel && deps.mainModelTimeoutMs
      ? deps.model.withConfig({ timeout: deps.mainModelTimeoutMs })
      : deps.model;

  const fallbackLogs = deps.fallbackModel ? fallbackLog(deps.fallbackModel) : undefined;

  const agent = createAgent({
    model,
    tools: deps.tools ?? [createSearchFlightsTool(now)],
    checkpointer: deps.checkpointer,
    // Travel context lives in agent state, checkpointed with the thread. There are no travel tables.
    // The model may search twice in one turn; the last search wins. A snapshot saved under an
    // older contract is dropped, as if no search had run, so the thread keeps working.
    stateSchema: z.object({
      travel: withLangGraph(travelSnapshotSchema.optional().catch(undefined), { reducer: { fn: (_previous, next) => next } }),
    }),
    contextSchema: runContext,
    middleware: [
      dynamicSystemPromptMiddleware<RunContext>(
        (_state, runtime) =>
          new SystemMessage({ contentBlocks: [{ type: "text", text: travelAssistantPrompt(now(), runtime.context) }] }),
      ),
      toolErrorMiddleware({ onError: safeToolError(deps.logger) }),
      // Listed before the retry, so it sees one model step with all its retries and fallbacks.
      ...(fallbackLogs ? [fallbackLogs.outcome] : []),
      // Streamed Gemini calls have no retry of their own. Only transient failures are retried,
      // with exponential backoff, and a Retry-After from the provider is honored.
      modelRetryMiddleware({
        maxRetries: deps.maxRetries ?? 0,
        onFailure: "error",
        retryOn: isTransientLlmError,
        initialDelayMs: deps.retryInitialDelayMs ?? 1000,
        backoffFactor: 2,
        jitter: true,
      }),
      // Listed after the retry, so a failed call goes to the fallback at once and a retry repeats both.
      // The tap is last, so it wraps every single model call.
      ...(deps.fallbackModel && fallbackLogs ? [modelFallbackMiddleware(deps.fallbackModel), fallbackLogs.tap] : []),
    ],
  });

  /**
   * Logs the fallback with identifiers and reasons only, once per model step (one model call with
   * all its retries and fallbacks): `model_fallback_started` when a failed call of the main model
   * hands over, then `model_fallback_succeeded` or `model_fallback_failed`. A main call that failed
   * because the run was already cancelled gets `model_fallback_skipped`: no fallback can answer then.
   */
  function fallbackLog(fallbackModel: BaseChatModel) {
    type Step = { started: boolean; skipped: boolean; answeredByFallback: boolean; fallbackError?: unknown };
    const steps = new AsyncLocalStorage<Step>();
    const fields = (trace: RunContext["trace"]) => ({
      ...trace,
      primaryModel: nameOf(deps.model),
      fallbackModel: nameOf(fallbackModel),
    });

    const outcome = createMiddleware({
      name: "ModelFallbackOutcome",
      contextSchema: runContext,
      wrapModelCall: async (request, handler) => {
        const step: Step = { started: false, skipped: false, answeredByFallback: false };
        const { trace } = request.runtime.context;
        try {
          const response = await steps.run(step, () => handler(request));
          if (step.answeredByFallback) deps.logger?.info("model_fallback_succeeded", fields(trace));
          // The main model answered on a retry, after the fallback had failed.
          else if (step.started) deps.logger?.error("model_fallback_failed", { ...fields(trace), reason: failureReason(step.fallbackError) });
          return response;
        } catch (err) {
          if (step.started) {
            deps.logger?.error("model_fallback_failed", { ...fields(trace), reason: failureReason(step.fallbackError ?? err) });
          }
          throw err;
        }
      },
    });

    const tap = createMiddleware({
      name: "ModelFallbackTap",
      contextSchema: runContext,
      wrapModelCall: async (request, handler) => {
        const step = steps.getStore()!;
        const { trace } = request.runtime.context;
        try {
          const response = await handler(request);
          if (request.model === fallbackModel && step.started) step.answeredByFallback = true;
          return response;
        } catch (err) {
          if (request.model === fallbackModel) {
            step.fallbackError = err;
          } else if (request.runtime.signal?.aborted) {
            if (!step.skipped) deps.logger?.warn("model_fallback_skipped", { ...fields(trace), reason: failureReason(err) });
            step.skipped = true;
          } else if (!step.started) {
            deps.logger?.warn("model_fallback_started", { ...fields(trace), reason: failureReason(err) });
            step.started = true;
          }
          throw err;
        }
      },
    });

    return { outcome, tap };
  }

  const readThread = async (threadId: string) =>
    (await agent.graph.getState({ configurable: { thread_id: threadId } })).values as {
      messages?: BaseMessage[];
      travel?: TravelSnapshot;
    };

  /**
   * Takes a cancelled turn back out of the thread: every message the run added goes, and the
   * search it may have run gives way to the one before. A failure is logged and the cancel goes on.
   */
  async function rollback(threadId: string, before: Awaited<ReturnType<typeof readThread>>, trace: RunContext["trace"]) {
    try {
      const kept = new Set(before.messages?.map((m) => m.id));
      const { messages = [] } = await readThread(threadId);
      await agent.graph.updateState(
        { configurable: { thread_id: threadId } },
        {
          messages: messages.filter((m) => !kept.has(m.id)).map((m) => new RemoveMessage({ id: m.id! })),
          // `null` clears the search: the state schema reads it as none.
          travel: before.travel ?? null,
        },
        "model_request",
      );
    } catch (err) {
      deps.logger?.error("cancelled_turn_rollback_failed", { ...trace, ...errorFields(err) });
    }
  }

  return {
    async run({ threadId, messageId, text, retry, flightCards, trace, signal }, onEvent) {
      // The thread as it was before this run, which a cancelled run is rolled back to.
      const before = await readThread(threadId);
      const { messages = [] } = before;
      if (retry) {
        // The earlier run may have answered before it failed (the reply could not be stored).
        // Asking again would add a second answer to the thread.
        const answer = messages.at(-1);
        const asked = messages.findLast((m) => m.getType() === "human");
        const stored = answer?.getType() === "ai" && !hasToolCalls(answer) ? answer.text.trim() : "";
        if (asked?.id === messageId && stored) {
          signal?.throwIfAborted();
          onEvent?.({ type: "token", delta: stored });
          return { text: stored };
        }
      }

      // A run that died during a tool call (a timeout, a crash, a failed rollback) left a tool
      // call without its result, which the model would reject. That call is dropped.
      const dangling = messages.at(-1);
      const repair = dangling && hasToolCalls(dangling) ? [new RemoveMessage({ id: dangling.id! })] : [];

      let reply = "";
      // What a client shows: the text streamed so far by the model call that is answering.
      let shown = "";
      let streamingId: string | undefined;
      try {
        // Only the new message is sent: the checkpointer restores the rest of the thread.
        const stream = await agent.stream(
          { messages: [...repair, new HumanMessage({ contentBlocks: [{ type: "text", text }], id: messageId })] },
          {
            configurable: { thread_id: threadId },
            context: { flightCards, trace },
            timeout: deps.timeoutMs,
            signal,
            streamMode: ["messages", "tools", "updates", "custom"],
          },
        );

        for await (const part of stream) {
          if (part[0] === "messages") {
            // Text of the model as it is written: `text` holds text blocks only, never reasoning.
            // Tool messages and tool-call chunks carry none.
            const [message, metadata] = part[1];
            if (metadata.langgraph_node === "model_request" && message.getType() === "ai" && message.text) {
              // The chunks of one model call share an id. Another id is another call (after a
              // search, a retry or the fallback), and its text starts over.
              const restart = shown !== "" && message.id !== streamingId;
              streamingId = message.id;
              shown = (restart ? "" : shown) + message.text;
              onEvent?.({ type: "token", delta: message.text, ...(restart && { restart }) });
            }
          } else if (part[0] === "tools") {
            // Only the tool's name is reported: no arguments and no raw output.
            const { event, name } = part[1];
            if (event === "on_tool_start") onEvent?.({ type: "tool_started", tool: name });
            else if (event === "on_tool_end" || event === "on_tool_error") onEvent?.({ type: "tool_completed", tool: name });
          } else if (part[0] === "custom") {
            // Written by the search tool while it runs.
            const travel = travelSnapshotSchema.safeParse(part[1]);
            if (travel.success) onEvent?.({ type: "flight_results", travel: travel.data });
          } else {
            // The answer is the model's last message that asks for no further tool call.
            const message = (part[1].model_request?.messages as BaseMessage[] | undefined)?.at(-1);
            if (message && !hasToolCalls(message)) reply = message.text;
          }
        }
        // A cancel that came with the last event finds the stream already finished.
        signal?.throwIfAborted();
      } catch (err) {
        if (!signal?.aborted) throw err;
        await rollback(threadId, before, trace);
        throw signal.reason;
      }

      reply = reply.trim();
      if (!reply) throw new EmptyResponseError();
      // A model that does not stream, or streamed text that is not the reply: the client still
      // gets the reply before the run is closed.
      if (shown.trim() !== reply) onEvent?.({ type: "token", delta: reply, ...(shown !== "" && { restart: true }) });
      return { text: reply };
    },

    async getTravel(threadId) {
      // Reading a checkpoint does not apply the state schema, so a snapshot of an older contract is checked here.
      const travel = travelSnapshotSchema.safeParse((await readThread(threadId)).travel);
      return travel.success ? travel.data : null;
    },
  };
}
