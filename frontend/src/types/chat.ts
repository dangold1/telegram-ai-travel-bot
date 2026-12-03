import type { MessageRole, MessageStatus } from "@app/shared/contract";

export type { AgentEvent, MessageRole, MessageStatus } from "@app/shared/contract";

export type ChatMessage = {
  id: string;
  conversationId: string;
  role: MessageRole;
  content: string;
  status: MessageStatus;
  createdAt: string;
};

export type ChatStatus = "idle" | "connecting" | "streaming" | "completed" | "error";

export type AgentProgress = {
  label: string;
  tool?: string;
};

export type ChatError = {
  code: string;
  message: string;
  retryable: boolean;
};
