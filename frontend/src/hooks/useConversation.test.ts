import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../api/client";
import type { ChatMessage } from "../types/chat";
import { CONVERSATION_STORAGE_KEY, useConversation } from "./useConversation";

vi.mock("../api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  createConversation: vi.fn(),
  getMessages: vi.fn(),
}));

const message = (id: string, content: string, status: ChatMessage["status"] = "completed"): ChatMessage => ({
  id,
  conversationId: "c1",
  role: "user",
  content,
  status,
  createdAt: "2026-12-02T10:00:00.000Z",
});

beforeEach(() => {
  vi.mocked(api.createConversation).mockReset().mockResolvedValue({ id: "new-1", createdAt: "2026-12-02T10:00:00.000Z" });
  vi.mocked(api.getMessages).mockReset().mockResolvedValue([]);
});

describe("useConversation", () => {
  it("creates and remembers a conversation on first visit", async () => {
    const { result } = renderHook(() => useConversation());
    await waitFor(() => expect(result.current.conversationId).toBe("new-1"));
    expect(result.current.messages).toEqual([]);
    expect(result.current.isLoading).toBe(false);
    expect(localStorage.getItem(CONVERSATION_STORAGE_KEY)).toBe("new-1");
    expect(api.createConversation).toHaveBeenCalledTimes(1);
  });

  it("reopens the remembered conversation with its messages in order", async () => {
    localStorage.setItem(CONVERSATION_STORAGE_KEY, "c1");
    vi.mocked(api.getMessages).mockResolvedValue([message("m1", "first"), message("m2", "second")]);

    const { result } = renderHook(() => useConversation());

    await waitFor(() => expect(result.current.conversationId).toBe("c1"));
    expect(result.current.messages.map((m) => m.content)).toEqual(["first", "second"]);
    expect(api.getMessages).toHaveBeenCalledWith("c1");
    expect(api.createConversation).not.toHaveBeenCalled();
  });

  it("starts a new conversation when the remembered one no longer exists", async () => {
    localStorage.setItem(CONVERSATION_STORAGE_KEY, "gone");
    vi.mocked(api.getMessages).mockRejectedValue(new api.ApiError("not_found", "Conversation not found.", 404));

    const { result } = renderHook(() => useConversation());

    await waitFor(() => expect(result.current.conversationId).toBe("new-1"));
    expect(localStorage.getItem(CONVERSATION_STORAGE_KEY)).toBe("new-1");
    expect(result.current.error).toBeNull();
  });

  it("reports a load failure that is not a missing conversation", async () => {
    localStorage.setItem(CONVERSATION_STORAGE_KEY, "c1");
    vi.mocked(api.getMessages).mockRejectedValue(new api.ApiError("service_unavailable", "The service is temporarily unavailable. Please try again.", 503));

    const { result } = renderHook(() => useConversation());

    await waitFor(() => expect(result.current.error).toBe("The service is temporarily unavailable. Please try again."));
    expect(result.current.isLoading).toBe(false);
    expect(api.createConversation).not.toHaveBeenCalled();
  });

  it("clears the transcript when a new conversation is created", async () => {
    localStorage.setItem(CONVERSATION_STORAGE_KEY, "c1");
    vi.mocked(api.getMessages).mockResolvedValue([message("m1", "first")]);
    const { result } = renderHook(() => useConversation());
    await waitFor(() => expect(result.current.messages).toHaveLength(1));

    await act(() => result.current.createConversation());

    expect(result.current.conversationId).toBe("new-1");
    expect(result.current.messages).toEqual([]);
  });

  it("appends a new message and replaces one with the same id in place", async () => {
    const { result } = renderHook(() => useConversation());
    await waitFor(() => expect(result.current.conversationId).toBe("new-1"));

    act(() => result.current.appendMessage(message("m1", "question", "pending")));
    act(() => result.current.appendMessage(message("m2", "answer")));
    act(() => result.current.appendMessage(message("m1", "question", "completed")));

    expect(result.current.messages.map((m) => `${m.id}:${m.status}`)).toEqual(["m1:completed", "m2:completed"]);
  });
});
