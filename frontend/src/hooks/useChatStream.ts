import { timestamp } from "@app/shared/time";
import { useCallback, useEffect, useRef, useState } from "react";
import * as api from "../api/client";
import type { AgentProgress, ChatError, ChatMessage, ChatStatus, RunPhase } from "../types/chat";
import type { TravelSnapshot } from "../types/travel";

export type UseChatStreamOptions = {
  conversationId: string | null;
  /** Called with the user message when it is sent (pending) and again when it completes, fails or is cancelled. */
  onUserMessage: (message: ChatMessage) => void;
  onCompleted: (message: ChatMessage) => void;
  onTravel: (travel: TravelSnapshot) => void;
  /** Called once a run has been cancelled: a search it ran was taken back. */
  onCancelled?: () => void;
};

export type UseChatStreamResult = {
  status: ChatStatus;
  streamingText: string;
  progress: AgentProgress | null;
  error: ChatError | null;
  sendMessage: (content: string) => Promise<void>;
  retry: () => Promise<void>;
  /** Asks the backend to cancel the running run. The stream stays open until it ends with `cancelled`. */
  cancel: () => Promise<void>;
  /** The run's ID is known, it is still running and no cancel is pending. */
  canCancel: boolean;
  /** From a click on Cancel until the run ends, or until the cancel fails or comes too late. */
  cancelling: boolean;
};

const PHASE_LABEL: Record<RunPhase, string> = {
  thinking: "Thinking…",
  searching_flights: "Searching flights…",
  preparing_results: "Preparing your results…",
};
const CANCELLING: AgentProgress = { label: "Cancelling…" };

function toChatError(err: unknown): ChatError {
  if (!(err instanceof api.ApiError)) {
    return { code: "unknown", message: "Something went wrong. Please try again.", retryable: true };
  }
  // No response (network, broken stream), rate limit and server errors can be retried as they are.
  const retryable = err.status === 0 || err.status === 429 || err.status >= 500;
  return { code: err.code, message: err.message, retryable };
}

/** Sends a message and follows its event stream. One message at a time. */
export function useChatStream(options: UseChatStreamOptions): UseChatStreamResult {
  const [status, setStatus] = useState<ChatStatus>("idle");
  const [streamingText, setStreamingText] = useState("");
  const [progress, setProgress] = useState<AgentProgress | null>(null);
  const [error, setError] = useState<ChatError | null>(null);
  const [runId, setRunId] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);

  const latest = useRef(options);
  latest.current = options;
  const inFlight = useRef(false);
  const lastRequest = useRef<{ content: string; clientRequestId: string } | null>(null);
  const abort = useRef<AbortController | null>(null);
  // Refs as well as state: events and the cancel request read them without waiting for a render.
  const runIdRef = useRef<string | null>(null);
  const cancellingRef = useRef(false);
  /** The run reports its phases: the tool events then no longer set the progress line. */
  const phased = useRef(false);

  const stopCancelling = useCallback(() => {
    cancellingRef.current = false;
    setCancelling(false);
  }, []);

  const endRun = useCallback(() => {
    runIdRef.current = null;
    setRunId(null);
    stopCancelling();
  }, [stopCancelling]);

  // Each conversation starts clean. Leaving one (or closing the page) stops reading its stream.
  // That does not cancel the run: the reply is still stored by the backend and appears when the
  // conversation is reopened.
  useEffect(() => {
    setStatus("idle");
    setStreamingText("");
    setProgress(null);
    setError(null);
    endRun();
    lastRequest.current = null;
    return () => {
      abort.current?.abort();
      inFlight.current = false;
    };
  }, [options.conversationId, endRun]);

  const run = useCallback(
    async (content: string, clientRequestId: string) => {
      const { conversationId } = latest.current;
      if (!conversationId || inFlight.current) return;
      inFlight.current = true;
      lastRequest.current = { content, clientRequestId };

      const userMessage: ChatMessage = {
        id: clientRequestId,
        conversationId,
        role: "user",
        content,
        status: "pending",
        createdAt: timestamp(),
      };
      setError(null);
      setStreamingText("");
      setProgress(null);
      endRun();
      phased.current = false;
      setStatus("connecting");
      latest.current.onUserMessage(userMessage);

      const controller = new AbortController();
      abort.current = controller;
      let failure: ChatError | null = null;
      try {
        await api.sendMessage(
          conversationId,
          { content, clientRequestId },
          (event) => {
            if (controller.signal.aborted) return;
            switch (event.type) {
              case "agent_started":
                runIdRef.current = event.runId;
                setRunId(event.runId);
                setStatus("streaming");
                break;
              case "progress":
                phased.current = true;
                setProgress({ label: PHASE_LABEL[event.phase] });
                break;
              case "token":
                // A restarted answer (a retry, the fallback model) replaces the text shown so far.
                setStreamingText((current) => (event.restart ? "" : current) + event.delta);
                setProgress(null);
                break;
              case "tool_started":
                // Anything the model said before the search is replaced by the progress line.
                setStreamingText("");
                if (!phased.current) setProgress({ label: "Searching flights…", tool: event.tool });
                break;
              case "tool_completed":
                // The phase that follows comes as its own event; clearing here would flash "Thinking…".
                if (!phased.current) setProgress(null);
                break;
              case "flight_results":
                latest.current.onTravel(event.travel);
                break;
              case "completed":
                setStreamingText("");
                setProgress(null);
                endRun();
                latest.current.onUserMessage({ ...userMessage, status: "completed" });
                latest.current.onCompleted({
                  id: event.messageId,
                  conversationId,
                  role: "assistant",
                  content: event.content,
                  status: "completed",
                  createdAt: timestamp(),
                });
                setStatus("completed");
                break;
              case "cancelled":
                setStreamingText("");
                setProgress(null);
                endRun();
                latest.current.onUserMessage({ ...userMessage, status: "cancelled" });
                latest.current.onCancelled?.();
                setStatus("cancelled");
                break;
              case "error":
                failure = { code: event.code, message: event.message, retryable: event.retryable };
                break;
            }
          },
          controller.signal,
        );
      } catch (err) {
        failure = toChatError(err);
      }
      // An abandoned stream reports nothing: its conversation is no longer on screen.
      if (controller.signal.aborted) return;
      inFlight.current = false;
      endRun();

      if (failure) {
        setStreamingText("");
        setProgress(null);
        latest.current.onUserMessage({ ...userMessage, status: "failed" });
        setError(failure);
        setStatus("error");
      }
    },
    [endRun],
  );

  const sendMessage = useCallback((content: string) => run(content, crypto.randomUUID()), [run]);

  /** Sends the last message again with the same request id, so the backend never stores it twice. */
  const retry = useCallback(async () => {
    const last = lastRequest.current;
    if (last) await run(last.content, last.clientRequestId);
  }, [run]);

  // Never aborts the request: the stream has to stay open to receive `cancelled`. Events keep
  // being handled meanwhile; once the backend accepts the cancel it sends none but `cancelled`.
  const cancel = useCallback(async () => {
    const { conversationId } = latest.current;
    const id = runIdRef.current;
    if (!conversationId || !id || cancellingRef.current) return;
    cancellingRef.current = true;
    setCancelling(true);
    // A failed or late cancel lets the run go on as before, if it is still the same run.
    const resume = () => {
      if (runIdRef.current === id) stopCancelling();
    };
    try {
      if ((await api.cancelRun(conversationId, id)).status === "not_active") resume();
    } catch {
      resume();
    }
  }, [stopCancelling]);

  const canCancel = runId !== null && status === "streaming" && !cancelling;

  return {
    status,
    streamingText,
    progress: cancelling ? CANCELLING : progress,
    error,
    sendMessage,
    retry,
    cancel,
    canCancel,
    cancelling,
  };
}
