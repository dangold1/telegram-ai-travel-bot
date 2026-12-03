import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "../types/chat";
import { ApiError, createConversation, getMessages, getTravel, sendMessage } from "./client";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const eventStream = (text: string) => new Response(text, { headers: { "content-type": "text/event-stream" } });
const mockFetch = (response: Response | Error) => {
  const fetchMock = vi.fn(async (..._args: Parameters<typeof fetch>) => {
    if (response instanceof Error) throw response;
    return response;
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
};

afterEach(() => vi.unstubAllGlobals());

describe("api client", () => {
  it("creates a conversation", async () => {
    const fetchMock = mockFetch(json({ id: "c1", createdAt: "2026-12-02T10:00:00.000Z" }, 201));
    expect(await createConversation()).toEqual({ id: "c1", createdAt: "2026-12-02T10:00:00.000Z" });
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/conversations");
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ method: "POST" });
  });

  it("loads the transcript as chat messages", async () => {
    mockFetch(
      json({
        conversationId: "c1",
        messages: [{ id: "m1", role: "user", content: "Hi", status: "completed", createdAt: "2026-12-02T10:00:00.000Z" }],
      }),
    );
    expect(await getMessages("c1")).toEqual([
      { id: "m1", conversationId: "c1", role: "user", content: "Hi", status: "completed", createdAt: "2026-12-02T10:00:00.000Z" },
    ]);
  });

  it("returns null travel before the first search", async () => {
    mockFetch(json({ travel: null }));
    expect(await getTravel("c1")).toBeNull();
  });

  it("turns an error response into an ApiError", async () => {
    mockFetch(json({ error: { code: "not_found", message: "Conversation not found." } }, 404));
    const error = await getMessages("c1").catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: "not_found", status: 404, message: "Conversation not found." });
  });

  it("reports a network failure as a retryable-looking ApiError", async () => {
    mockFetch(new TypeError("Failed to fetch"));
    const error = await createConversation().catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.code).toBe("network_error");
  });

  it("delivers stream events as typed objects", async () => {
    const fetchMock = mockFetch(
      eventStream('event: agent_started\ndata: {"runId":"r1"}\n\nevent: completed\ndata: {"messageId":"m2","content":"Hello"}\n\n'),
    );
    const events: AgentEvent[] = [];

    await sendMessage("c1", { content: "Hi", clientRequestId: "req-1" }, (e) => events.push(e));

    expect(events).toEqual([
      { type: "agent_started", runId: "r1" },
      { type: "completed", messageId: "m2", content: "Hello" },
    ]);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/conversations/c1/messages");
    expect(JSON.parse(init!.body as string)).toEqual({ content: "Hi", clientRequestId: "req-1" });
  });

  it("rejects before the stream when the server refuses the message", async () => {
    mockFetch(json({ error: { code: "not_found", message: "Conversation not found." } }, 404));
    const error = await sendMessage("c1", { content: "Hi", clientRequestId: "r" }, () => {}).catch((e) => e);
    expect(error).toMatchObject({ code: "not_found", status: 404 });
  });

  it("rejects when the stream ends without a final event", async () => {
    mockFetch(eventStream('event: agent_started\ndata: {"runId":"r1"}\n\n'));
    const error = await sendMessage("c1", { content: "Hi", clientRequestId: "r" }, () => {}).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.code).toBe("stream_closed");
  });
});
