import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../api/client";
import { CONVERSATION_STORAGE_KEY } from "../hooks/useConversation";
import { londonSearch } from "../test-fixtures";
import type { AgentEvent, ChatMessage } from "../types/chat";
import { ChatPage } from "./ChatPage";

vi.mock("../api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  createConversation: vi.fn(),
  getMessages: vi.fn(),
  getTravel: vi.fn(),
  sendMessage: vi.fn(),
}));

/** One in-flight request to the mocked API: the test feeds it events and ends it. */
type Request = {
  body: { content: string; clientRequestId: string };
  emit: (event: AgentEvent) => void;
  finish: () => void;
};
let requests: Request[];

beforeEach(() => {
  requests = [];
  let created = 0;
  vi.mocked(api.createConversation)
    .mockReset()
    .mockImplementation(async () => ({ id: `new-${++created}`, createdAt: "2026-12-02T10:00:00.000Z" }));
  vi.mocked(api.getMessages).mockReset().mockResolvedValue([]);
  vi.mocked(api.getTravel).mockReset().mockResolvedValue(null);
  vi.mocked(api.sendMessage)
    .mockReset()
    .mockImplementation(
      (_conversationId, body, onEvent) =>
        new Promise<void>((resolve) => {
          requests.push({ body, emit: onEvent, finish: resolve });
        }),
    );
});

const message = (id: string, role: ChatMessage["role"], content: string): ChatMessage => ({
  id,
  conversationId: "c1",
  role,
  content,
  status: "completed",
  createdAt: "2026-12-02T10:00:00.000Z",
});

const composer = () => screen.getByRole("textbox", { name: "Message" });
const sendButton = () => screen.getByRole("button", { name: "Send" });
const transcript = () => within(screen.getByRole("list", { name: "Conversation" }));

/** Renders the page and waits until the conversation is ready for input. */
async function openPage() {
  const user = userEvent.setup();
  render(<ChatPage />);
  await waitFor(() => expect(composer()).not.toHaveAttribute("readonly"));
  return user;
}

async function send(user: ReturnType<typeof userEvent.setup>, text: string) {
  await user.type(composer(), text);
  await user.click(sendButton());
  return requests.at(-1)!;
}

/** The run answers: the events arrive and the stream ends. */
async function answer(request: Request, ...events: AgentEvent[]) {
  await act(async () => {
    request.emit({ type: "agent_started", runId: "r1" });
    for (const event of events) request.emit(event);
    request.finish();
  });
}

describe("ChatPage", () => {
  it("shows the assistant, its status and an invitation to start", async () => {
    await openPage();
    expect(screen.getByRole("heading", { name: "Travel Assistant" })).toBeInTheDocument();
    expect(screen.getByText("Online")).toBeInTheDocument();
    expect(screen.getByText(/Tell me where and when you need to fly/)).toBeInTheDocument();
  });

  it("does not send an empty or whitespace-only message", async () => {
    const user = await openPage();
    expect(sendButton()).toBeDisabled();

    await user.type(composer(), "   ");
    expect(sendButton()).toBeDisabled();
    await user.keyboard("{Enter}");

    expect(api.sendMessage).not.toHaveBeenCalled();
  });

  it("sends on Enter and inserts a newline on Shift+Enter", async () => {
    const user = await openPage();

    await user.type(composer(), "Tel Aviv to London{Shift>}{Enter}{/Shift}next Monday");
    expect(api.sendMessage).not.toHaveBeenCalled();
    expect(composer()).toHaveValue("Tel Aviv to London\nnext Monday");

    await user.keyboard("{Enter}");
    expect(requests).toHaveLength(1);
    expect(requests[0]!.body.content).toBe("Tel Aviv to London\nnext Monday");
  });

  it("shows the sent message and a loading state while the assistant works", async () => {
    const user = await openPage();

    await send(user, "I need a flight from Tel Aviv to London");

    expect(transcript().getByText("I need a flight from Tel Aviv to London")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Thinking");
    expect(composer()).toHaveValue("");
    expect(composer()).toHaveAttribute("readonly");
    expect(sendButton()).toBeDisabled();
  });

  it("finalizes the reply on completed, also when no token arrived", async () => {
    const user = await openPage();
    const request = await send(user, "I need a flight from Tel Aviv to London");

    await answer(request, { type: "completed", messageId: "a1", content: "Sure! What's your maximum budget?" });

    expect(transcript().getByText("Sure! What's your maximum budget?")).toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(composer()).toHaveValue("");
    expect(composer()).not.toHaveAttribute("readonly");
  });

  it("shows the reply as it is written, then the final message once", async () => {
    const user = await openPage();
    const request = await send(user, "I need a flight from Tel Aviv to London");

    act(() => {
      request.emit({ type: "agent_started", runId: "r1" });
      request.emit({ type: "token", delta: "Sure! What's " });
    });
    expect(screen.getByText("Sure! What's")).toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    act(() => request.emit({ type: "token", delta: "your maximum budget?" }));
    expect(screen.getByText("Sure! What's your maximum budget?")).toBeInTheDocument();

    await act(async () => {
      request.emit({ type: "completed", messageId: "a1", content: "Sure! What's your maximum budget?" });
      request.finish();
    });
    expect(screen.getAllByText("Sure! What's your maximum budget?")).toHaveLength(1);
    expect(transcript().getAllByRole("listitem")).toHaveLength(2);
  });

  it("shows the search in progress and its flight cards before the reply is complete", async () => {
    const user = await openPage();
    const request = await send(user, "Up to $500, preferably direct.");

    act(() => {
      request.emit({ type: "agent_started", runId: "r1" });
      request.emit({ type: "tool_started", tool: "search_flights" });
    });
    expect(screen.getByRole("status")).toHaveTextContent("Searching flights…");

    act(() => {
      request.emit({ type: "flight_results", travel: londonSearch });
      request.emit({ type: "tool_completed", tool: "search_flights" });
    });
    expect(screen.getByText("Tel Aviv → London · Mon 7 Dec · up to $500 · Direct")).toBeInTheDocument();
    expect(screen.getAllByRole("article")).toHaveLength(2);
    expect(within(screen.getByRole("article", { name: "El Al LY315" })).getByText("$420")).toBeInTheDocument();
    expect(composer()).toHaveAttribute("readonly");
    expect(screen.getByRole("status")).toHaveTextContent("Thinking");
  });

  it("shows an error, keeps the draft and retries with the same request id", async () => {
    const user = await openPage();
    const request = await send(user, "I need a flight from Tel Aviv to London");

    await answer(request, {
      type: "error",
      code: "llm_unavailable",
      message: "The assistant is temporarily unavailable. Please try again in a moment.",
      retryable: true,
    });

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("The assistant is temporarily unavailable. Please try again in a moment.");
    expect(composer()).toHaveValue("I need a flight from Tel Aviv to London");
    expect(screen.getByText("Temporarily unavailable")).toBeInTheDocument();
    expect(transcript().getByText("Not sent")).toBeInTheDocument();

    await user.click(within(alert).getByRole("button", { name: "Retry" }));

    expect(requests).toHaveLength(2);
    expect(requests[1]!.body).toEqual(request.body);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(composer()).toHaveValue("");

    await answer(requests[1]!, { type: "completed", messageId: "a1", content: "Sure! What's your maximum budget?" });

    expect(transcript().getAllByText("I need a flight from Tel Aviv to London")).toHaveLength(1);
    expect(transcript().queryByText("Not sent")).not.toBeInTheDocument();
    expect(transcript().getByText("Sure! What's your maximum budget?")).toBeInTheDocument();
    expect(screen.getByText("Online")).toBeInTheDocument();
  });

  it("offers no retry for an error that cannot be retried", async () => {
    const user = await openPage();
    const request = await send(user, "hello");

    await answer(request, { type: "error", code: "agent_error", message: "This request ID was already used. Please send your message again.", retryable: false });

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("This request ID was already used.");
    expect(within(alert).queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  });

  it("keeps Retry when the server says the message is still being processed", async () => {
    const user = await openPage();
    const request = await send(user, "hello");

    await answer(request, { type: "error", code: "in_progress", message: "Your previous message is still being processed.", retryable: true });

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Your previous message is still being processed.");
    expect(within(alert).getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("loads a previous conversation in chronological order", async () => {
    localStorage.setItem(CONVERSATION_STORAGE_KEY, "c1");
    vi.mocked(api.getMessages).mockResolvedValue([
      message("m1", "user", "I need a flight from Tel Aviv to London next Monday."),
      message("m2", "assistant", "Sure! What's your maximum budget?"),
      message("m3", "user", "Up to $500, preferably direct."),
    ]);

    await openPage();

    expect(api.getMessages).toHaveBeenCalledWith("c1");
    expect(api.createConversation).not.toHaveBeenCalled();
    const items = transcript().getAllByRole("listitem");
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveTextContent("I need a flight from Tel Aviv to London next Monday.");
    expect(items[1]).toHaveTextContent("Sure! What's your maximum budget?");
    expect(items[2]).toHaveTextContent("Up to $500, preferably direct.");
  });

  it("renders the travel summary and the flight cards of a search", async () => {
    const user = await openPage();
    const request = await send(user, "Up to $500, preferably direct.");
    vi.mocked(api.getTravel).mockResolvedValue(londonSearch);

    await answer(request, { type: "completed", messageId: "a1", content: "I found two direct options." });

    expect(await screen.findByText("Tel Aviv → London · Mon 7 Dec · up to $500 · Direct")).toBeInTheDocument();
    expect(screen.getAllByRole("article")).toHaveLength(2);
    const card = within(screen.getByRole("article", { name: "El Al LY315" }));
    for (const text of ["El Al", "LY315", "08:10", "11:40", "5h 30m", "Direct", "$420"]) {
      expect(card.getByText(text)).toBeInTheDocument();
    }
  });

  it("restores the summary and the cards when a conversation is reopened", async () => {
    localStorage.setItem(CONVERSATION_STORAGE_KEY, "c1");
    vi.mocked(api.getMessages).mockResolvedValue([message("m1", "assistant", "I found two direct options.")]);
    vi.mocked(api.getTravel).mockResolvedValue(londonSearch);

    await openPage();

    expect(await screen.findByText("Tel Aviv → London · Mon 7 Dec · up to $500 · Direct")).toBeInTheDocument();
    expect(api.getTravel).toHaveBeenCalledWith("c1");
    expect(screen.getAllByRole("article")).toHaveLength(2);
  });

  it("resets the transcript, the summary and the cards for a new conversation", async () => {
    localStorage.setItem(CONVERSATION_STORAGE_KEY, "c1");
    vi.mocked(api.getMessages).mockResolvedValue([message("m1", "assistant", "I found two direct options.")]);
    vi.mocked(api.getTravel).mockImplementation(async (id) => (id === "c1" ? londonSearch : null));
    const user = await openPage();
    await screen.findAllByRole("article");

    await user.click(screen.getByRole("button", { name: "New chat" }));

    await waitFor(() => expect(screen.queryByText("I found two direct options.")).not.toBeInTheDocument());
    expect(screen.queryByRole("article")).not.toBeInTheDocument();
    expect(screen.queryByText(/Tel Aviv → London/)).not.toBeInTheDocument();
    expect(screen.getByText(/Tell me where and when you need to fly/)).toBeInTheDocument();
    expect(localStorage.getItem(CONVERSATION_STORAGE_KEY)).toBe("new-1");
  });

  it("clears an error when a new conversation is started", async () => {
    const user = await openPage();
    const request = await send(user, "hello");
    await answer(request, { type: "error", code: "llm_unavailable", message: "Temporarily unavailable.", retryable: true });
    expect(screen.getByRole("alert")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "New chat" }));

    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(composer()).toHaveValue("");
    expect(screen.getByText("Online")).toBeInTheDocument();
  });

  it("explains a conversation that could not be loaded", async () => {
    localStorage.setItem(CONVERSATION_STORAGE_KEY, "c1");
    vi.mocked(api.getMessages).mockRejectedValue(
      new api.ApiError("service_unavailable", "The service is temporarily unavailable. Please try again.", 503),
    );

    render(<ChatPage />);

    expect(await screen.findByRole("alert")).toHaveTextContent("The service is temporarily unavailable. Please try again.");
    expect(composer()).toHaveAttribute("readonly");
  });
});
