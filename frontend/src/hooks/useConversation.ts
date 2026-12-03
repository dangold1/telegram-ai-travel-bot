import { useCallback, useEffect, useRef, useState } from "react";
import * as api from "../api/client";
import type { ChatMessage } from "../types/chat";

export const CONVERSATION_STORAGE_KEY = "travel-assistant.conversationId";

export type UseConversationResult = {
  conversationId: string | null;
  messages: ChatMessage[];
  isLoading: boolean;
  error: string | null;
  createConversation: () => Promise<void>;
  loadConversation: (id: string) => Promise<void>;
  appendMessage: (message: ChatMessage) => void;
};

const messageOf = (err: unknown) =>
  err instanceof api.ApiError ? err.message : "Something went wrong. Please try again.";

/**
 * Owns the active conversation and its transcript. The conversation id is remembered in
 * localStorage so a reload reopens it; the id is untrusted input and the backend authorizes it.
 */
export function useConversation(initialConversationId?: string): UseConversationResult {
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const createConversation = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      const { id } = await api.createConversation();
      localStorage.setItem(CONVERSATION_STORAGE_KEY, id);
      setConversationId(id);
      setMessages([]);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setIsLoading(false);
    }
  }, []);

  const loadConversation = useCallback(
    async (id: string) => {
      setIsLoading(true);
      setError(null);
      try {
        const loaded = await api.getMessages(id);
        localStorage.setItem(CONVERSATION_STORAGE_KEY, id);
        setConversationId(id);
        setMessages(loaded);
        setIsLoading(false);
      } catch (err) {
        // The remembered conversation is gone (or belongs to an expired session): start a new one.
        if (err instanceof api.ApiError && err.status === 404) return createConversation();
        setError(messageOf(err));
        setIsLoading(false);
      }
    },
    [createConversation],
  );

  // Runs once, also under React StrictMode, so a first visit creates exactly one conversation.
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const remembered = initialConversationId ?? localStorage.getItem(CONVERSATION_STORAGE_KEY);
    void (remembered ? loadConversation(remembered) : createConversation());
  }, [initialConversationId, loadConversation, createConversation]);

  /** Adds a message, or replaces the one with the same id in place (pending to completed or failed). */
  const appendMessage = useCallback((message: ChatMessage) => {
    setMessages((current) =>
      current.some((m) => m.id === message.id)
        ? current.map((m) => (m.id === message.id ? message : m))
        : [...current, message],
    );
  }, []);

  return { conversationId, messages, isLoading, error, createConversation, loadConversation, appendMessage };
}
