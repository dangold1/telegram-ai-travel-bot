import { useEffect, useRef, useState } from "react";
import { ChatHeader } from "../components/ChatHeader";
import { ErrorBanner } from "../components/ErrorBanner";
import { FlightResults } from "../components/FlightResults";
import { MessageComposer } from "../components/MessageComposer";
import { MessageList } from "../components/MessageList";
import { TravelContextSummary } from "../components/TravelContextSummary";
import { useChatStream } from "../hooks/useChatStream";
import { useConversation } from "../hooks/useConversation";
import { useTravel } from "../hooks/useTravel";

export type ChatPageProps = {
  initialConversationId?: string;
};

export function ChatPage({ initialConversationId }: ChatPageProps) {
  const conversation = useConversation(initialConversationId);
  const { conversationId, appendMessage } = conversation;
  const travel = useTravel(conversationId);
  const chat = useChatStream({
    conversationId,
    onUserMessage: appendMessage,
    onCompleted: (message) => {
      appendMessage(message);
      void travel.reload();
    },
    onTravel: travel.setTravel,
    // A search of the cancelled run was taken back, so the previous one is shown again.
    onCancelled: () => void travel.reload(),
  });
  const busy = chat.status === "connecting" || chat.status === "streaming";

  const [draft, setDraft] = useState("");
  const lastSent = useRef("");

  // A message that failed goes back into the composer, unless something else was typed meanwhile.
  useEffect(() => {
    if (chat.status === "error") setDraft((current) => current || lastSent.current);
  }, [chat.status]);

  const submit = () => {
    const text = draft.trim();
    if (text === "" || busy) return;
    lastSent.current = text;
    setDraft("");
    void chat.sendMessage(text);
  };

  const retry = () => {
    setDraft((current) => (current === lastSent.current ? "" : current));
    void chat.retry();
  };

  const startNewConversation = () => {
    lastSent.current = "";
    setDraft("");
    void conversation.createConversation();
  };

  return (
    <div className="mx-auto flex h-dvh max-w-3xl flex-col bg-stone-50 sm:border-x sm:border-stone-200">
      <ChatHeader available={chat.error?.code !== "llm_unavailable"} onNewConversation={startNewConversation} />
      <TravelContextSummary context={travel.travel?.context ?? null} />

      <main className="flex-1 space-y-4 overflow-y-auto px-4 py-4">
        {conversation.isLoading ? (
          <p className="py-8 text-center text-stone-600">Loading conversation…</p>
        ) : (
          <MessageList
            messages={conversation.messages}
            streamingText={chat.streamingText}
            progress={chat.progress}
            status={chat.status}
          />
        )}
        <FlightResults travel={travel.travel} />
      </main>

      <footer className="space-y-2 border-t border-stone-200 bg-white px-4 py-3">
        {/* First, so the composer stays the footer's last child and keeps its spacing (space-y adds a
            bottom margin to every child but the last); an sr-only element takes no room itself. */}
        <p aria-live="polite" className="sr-only">
          {chat.status === "cancelled" ? "Response cancelled." : ""}
        </p>
        {chat.error ? (
          <ErrorBanner message={chat.error.message} retryable={chat.error.retryable} onRetry={retry} />
        ) : (
          conversation.error && <ErrorBanner message={conversation.error} retryable={false} />
        )}
        <MessageComposer
          value={draft}
          disabled={busy || conversation.isLoading || !conversationId}
          onChange={setDraft}
          onSubmit={submit}
          onCancel={chat.canCancel || chat.cancelling ? chat.cancel : undefined}
          cancelling={chat.cancelling}
        />
      </footer>
    </div>
  );
}
