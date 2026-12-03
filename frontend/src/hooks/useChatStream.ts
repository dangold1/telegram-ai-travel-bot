import { timestamp } from "@app/shared/time";
import { useCallback, useEffect, useRef, useState } from "react";
import * as api from "../api/client";
import type { AgentProgress, ChatError, ChatMessage, ChatStatus } from "../types/chat";
import type { TravelSnapshot } from "../types/travel";

export type UseChatStreamOptions = {
  conversationId: string | null;
  /** Called with the user message when it is sent (pending) and again when it completes or fails. */
  onUserMessage: (message: ChatMessage) => void;
  onCompleted: (message: ChatMessage) => void;
  onTravel: (travel: TravelSnapshot) => void;
};

export type UseChatStreamResult = {
  status: ChatStatus;
  streamingText: string;
  progress: AgentProgress | null;
  error: ChatError | null;
  sendMessage: (content: string) => Promise<void>;
  retry: () => Promise<void>;
};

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

  const latest = useRef(options);
  latest.current = options;
  const inFlight = useRef(false);
  const lastRequest = useRef<{ content: string; clientRequestId: string } | null>(null);
  const abort = useRef<AbortController | null>(null);

  // Each conversation starts clean. Leaving one (or closing the page) stops reading its stream.
  // That does not cancel the run: the reply is still stored by the backend and appears when the
  // conversation is reopened.
  useEffect(() => {
    setStatus("idle");
    setStreamingText("");
    setProgress(null);
    setError(null);
    lastRequest.current = null;
    return () => {
      abort.current?.abort();
      inFlight.current = false;
    };
  }, [options.conversationId]);

  const run = useCallback(async (content: string, clientRequestId: string) => {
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
              setStatus("streaming");
              break;
            case "token":
              // A restarted answer (a retry, the fallback model) replaces the text shown so far.
              setStreamingText((current) => (event.restart ? "" : current) + event.delta);
              break;
            case "tool_started":
              // Anything the model said before the search is replaced by the progress line.
              setStreamingText("");
              setProgress({ label: "Searching flights…", tool: event.tool });
              break;
            case "tool_completed":
              setProgress(null);
              break;
            case "flight_results":
              latest.current.onTravel(event.travel);
              break;
            case "completed":
              setStreamingText("");
              setProgress(null);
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

    if (failure) {
      setStreamingText("");
      setProgress(null);
      latest.current.onUserMessage({ ...userMessage, status: "failed" });
      setError(failure);
      setStatus("error");
    }
  }, []);

  const sendMessage = useCallback((content: string) => run(content, crypto.randomUUID()), [run]);

  /** Sends the last message again with the same request id, so the backend never stores it twice. */
  const retry = useCallback(async () => {
    const last = lastRequest.current;
    if (last) await run(last.content, last.clientRequestId);
  }, [run]);

  return { status, streamingText, progress, error, sendMessage, retry };
}
