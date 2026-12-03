import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../api/client";
import type { AgentEvent, ChatMessage } from "../types/chat";
import type { TravelSnapshot } from "../types/travel";
import { useChatStream } from "./useChatStream";

vi.mock("../api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  sendMessage: vi.fn(),
}));

/** One in-flight request to the mocked API: the test feeds it events and ends it. */
type Request = {
  body: { content: string; clientRequestId: string };
  emit: (event: AgentEvent) => void;
  finish: () => void;
  fail: (error: unknown) => void;
  signal: AbortSignal | undefined;
};
let requests: Request[];

beforeEach(() => {
  requests = [];
  vi.mocked(api.sendMessage)
    .mockReset()
    .mockImplementation(
      (_conversationId, body, onEvent, signal) =>
        new Promise<void>((resolve, reject) => {
          requests.push({ body, emit: onEvent, finish: resolve, fail: reject, signal });
        }),
    );
});

function setup(conversationId: string | null = "c1") {
  const userMessages: ChatMessage[] = [];
  const completed: ChatMessage[] = [];
  const travels: TravelSnapshot[] = [];
  const hook = renderHook(() =>
    useChatStream({
      conversationId,
      onUserMessage: (m) => userMessages.push(m),
      onCompleted: (m) => completed.push(m),
      onTravel: (t) => travels.push(t),
    }),
  );
  return { ...hook, userMessages, completed, travels };
}

describe("useChatStream", () => {
  it("goes from connecting to streaming to completed and reports both messages", async () => {
    const { result, userMessages, completed } = setup();

    act(() => void result.current.sendMessage("Find me a flight"));
    expect(result.current.status).toBe("connecting");
    const request = requests[0]!;
    expect(request.body.content).toBe("Find me a flight");
    expect(userMessages[0]).toMatchObject({
      id: request.body.clientRequestId,
      conversationId: "c1",
      role: "user",
      content: "Find me a flight",
      status: "pending",
    });

    act(() => request.emit({ type: "agent_started", runId: "r1" }));
    expect(result.current.status).toBe("streaming");

    await act(async () => {
      request.emit({ type: "completed", messageId: "a1", content: "Here are your flights." });
      request.finish();
    });
    expect(result.current.status).toBe("completed");
    expect(completed).toEqual([
      expect.objectContaining({ id: "a1", role: "assistant", content: "Here are your flights.", status: "completed" }),
    ]);
    expect(userMessages.at(-1)).toMatchObject({ id: request.body.clientRequestId, status: "completed" });
    expect(result.current.error).toBeNull();
  });

  it("starts the reply over when a token says the answer restarted", () => {
    const { result } = setup();
    act(() => void result.current.sendMessage("Find me a flight"));

    act(() => {
      requests[0]!.emit({ type: "agent_started", runId: "r1" });
      requests[0]!.emit({ type: "token", delta: "Par" });
      requests[0]!.emit({ type: "token", delta: "Clean", restart: true });
      requests[0]!.emit({ type: "token", delta: " answer." });
    });

    expect(result.current.streamingText).toBe("Clean answer.");
  });

  it("grows the reply token by token and clears it once the message is final", async () => {
    const { result } = setup();
    act(() => void result.current.sendMessage("Find me a flight"));

    act(() => {
      requests[0]!.emit({ type: "agent_started", runId: "r1" });
      requests[0]!.emit({ type: "token", delta: "I found " });
    });
    expect(result.current.streamingText).toBe("I found ");
    act(() => requests[0]!.emit({ type: "token", delta: "two flights." }));
    expect(result.current.streamingText).toBe("I found two flights.");

    await act(async () => {
      requests[0]!.emit({ type: "completed", messageId: "a1", content: "I found two flights." });
      requests[0]!.finish();
    });
    expect(result.current.streamingText).toBe("");
  });

  it("shows tool progress in plain words while the search runs, and passes on its results", async () => {
    const { result, travels } = setup();
    const travel = { status: "ok", outbound: [], inbound: [] } as unknown as TravelSnapshot;
    act(() => void result.current.sendMessage("Up to $500, direct"));

    act(() => {
      requests[0]!.emit({ type: "agent_started", runId: "r1" });
      requests[0]!.emit({ type: "token", delta: "Let me check." });
      requests[0]!.emit({ type: "tool_started", tool: "search_flights" });
    });
    expect(result.current.progress).toEqual({ label: "Searching flights…", tool: "search_flights" });
    // What was said before the search is not part of the answer that follows it.
    expect(result.current.streamingText).toBe("");

    act(() => requests[0]!.emit({ type: "flight_results", travel }));
    expect(travels).toEqual([travel]);

    act(() => requests[0]!.emit({ type: "tool_completed", tool: "search_flights" }));
    expect(result.current.progress).toBeNull();
  });

  it("starts the next message without the previous reply or progress", async () => {
    const { result } = setup();
    act(() => void result.current.sendMessage("first"));
    await act(async () => {
      requests[0]!.emit({ type: "tool_started", tool: "search_flights" });
      requests[0]!.emit({ type: "token", delta: "partial" });
      requests[0]!.emit({ type: "error", code: "llm_unavailable", message: "Temporarily unavailable.", retryable: true });
      requests[0]!.finish();
    });
    expect(result.current.progress).toBeNull();
    expect(result.current.streamingText).toBe("");

    act(() => void result.current.retry());
    expect(result.current.streamingText).toBe("");
    expect(result.current.progress).toBeNull();
  });

  it("reports an error event and marks the user message failed", async () => {
    const { result, userMessages, completed } = setup();
    act(() => void result.current.sendMessage("Find me a flight"));

    await act(async () => {
      requests[0]!.emit({ type: "agent_started", runId: "r1" });
      requests[0]!.emit({ type: "error", code: "llm_unavailable", message: "Temporarily unavailable.", retryable: true });
      requests[0]!.finish();
    });

    expect(result.current.status).toBe("error");
    expect(result.current.error).toEqual({ code: "llm_unavailable", message: "Temporarily unavailable.", retryable: true });
    expect(userMessages.at(-1)).toMatchObject({ status: "failed" });
    expect(completed).toEqual([]);
  });

  it("retries with the same request id and content", async () => {
    const { result } = setup();
    act(() => void result.current.sendMessage("Find me a flight"));
    await act(async () => {
      requests[0]!.emit({ type: "error", code: "llm_unavailable", message: "Temporarily unavailable.", retryable: true });
      requests[0]!.finish();
    });

    act(() => void result.current.retry());

    expect(requests).toHaveLength(2);
    expect(requests[1]!.body).toEqual(requests[0]!.body);
    expect(result.current.status).toBe("connecting");
    expect(result.current.error).toBeNull();
  });

  it("ignores a second message while one is being processed", async () => {
    const { result } = setup();
    act(() => void result.current.sendMessage("first"));
    act(() => void result.current.sendMessage("second"));
    expect(requests).toHaveLength(1);
  });

  it("treats a lost connection as retryable", async () => {
    const { result } = setup();
    act(() => void result.current.sendMessage("Find me a flight"));

    await act(async () => requests[0]!.fail(new api.ApiError("stream_closed", "The connection was lost before the reply arrived.", 0)));

    await waitFor(() => expect(result.current.status).toBe("error"));
    expect(result.current.error).toEqual({
      code: "stream_closed",
      message: "The connection was lost before the reply arrived.",
      retryable: true,
    });
  });

  it("does not offer retry for a request the server rejected as invalid", async () => {
    const { result } = setup();
    act(() => void result.current.sendMessage("Find me a flight"));
    await act(async () => requests[0]!.fail(new api.ApiError("invalid_request", "Invalid message.", 400)));
    await waitFor(() => expect(result.current.error?.retryable).toBe(false));
  });

  it("starts clean when the conversation changes and stops following the old stream", async () => {
    const userMessages: ChatMessage[] = [];
    const completed: ChatMessage[] = [];
    const { result, rerender } = renderHook(
      ({ id }) =>
        useChatStream({
          conversationId: id,
          onUserMessage: (m) => userMessages.push(m),
          onCompleted: (m) => completed.push(m),
          onTravel: () => {},
        }),
      { initialProps: { id: "c1" } },
    );
    act(() => void result.current.sendMessage("first"));
    await act(async () => {
      requests[0]!.emit({ type: "error", code: "llm_unavailable", message: "Temporarily unavailable.", retryable: true });
      requests[0]!.finish();
    });
    act(() => void result.current.sendMessage("second"));
    expect(requests[1]!.signal?.aborted).toBe(false);

    rerender({ id: "c2" });

    expect(result.current.status).toBe("idle");
    expect(result.current.error).toBeNull();
    expect(requests[1]!.signal?.aborted).toBe(true);

    // Nothing of the old conversation is retried in the new one.
    await act(async () => result.current.retry());
    expect(requests).toHaveLength(2);
  });

  it("does nothing before a conversation exists", () => {
    const { result } = setup(null);
    act(() => void result.current.sendMessage("hello"));
    expect(requests).toHaveLength(0);
    expect(result.current.status).toBe("idle");
  });
});
