import type { AgentEvent, ChatMessage } from "../types/chat";
import type { TravelSnapshot } from "../types/travel";
import { parseSSE } from "./sse";

/** A failed request. `status` is 0 when no response arrived at all. */
export class ApiError extends Error {
  constructor(
    public code: string,
    message: string,
    public status: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

// Same-origin requests: the session cookie is HttpOnly and the browser sends it by itself.
async function call(path: string, init?: RequestInit): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(path, init);
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    throw new ApiError("network_error", "Could not reach the server. Check your connection and try again.", 0);
  }
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
    throw new ApiError(
      body?.error?.code ?? "request_failed",
      body?.error?.message ?? "The request failed. Please try again.",
      response.status,
    );
  }
  return response;
}

export async function createConversation(): Promise<{ id: string; createdAt: string }> {
  return (await call("/api/conversations", { method: "POST" })).json();
}

export async function getMessages(conversationId: string): Promise<ChatMessage[]> {
  const body = (await (await call(`/api/conversations/${conversationId}/messages`)).json()) as {
    conversationId: string;
    messages: Omit<ChatMessage, "conversationId">[];
  };
  return body.messages.map((message) => ({ ...message, conversationId: body.conversationId }));
}

export async function getTravel(conversationId: string): Promise<TravelSnapshot | null> {
  const body = (await (await call(`/api/conversations/${conversationId}/travel`)).json()) as {
    travel: TravelSnapshot | null;
  };
  return body.travel;
}

/**
 * Asks the backend to cancel one run. The answer only acknowledges it: the message's own stream
 * then ends with `cancelled`. `not_active`: the run had already finished.
 */
export async function cancelRun(conversationId: string, runId: string): Promise<{ status: "cancelled" | "not_active" }> {
  return (await call(`/api/conversations/${conversationId}/runs/${runId}/cancel`, { method: "POST" })).json();
}

/**
 * Sends a message and reports the run's events as they arrive. Resolves after the final
 * `completed`, `error` or `cancelled` event; rejects when the request is refused or the stream breaks off.
 */
export async function sendMessage(
  conversationId: string,
  body: { content: string; clientRequestId: string },
  onEvent: (event: AgentEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const response = await call(`/api/conversations/${conversationId}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.body) throw new ApiError("stream_closed", "The connection was lost before the reply arrived.", 0);

  let finished = false;
  try {
    for await (const { event, data } of parseSSE(response.body)) {
      onEvent({ type: event, ...JSON.parse(data) } as AgentEvent);
      if (event === "completed" || event === "error" || event === "cancelled") finished = true;
    }
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    throw new ApiError("stream_closed", "The connection was lost before the reply arrived.", 0);
  }
  if (!finished) throw new ApiError("stream_closed", "The connection was lost before the reply arrived.", 0);
}
