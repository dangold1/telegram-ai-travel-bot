import { useEffect, useRef } from "react";
import type { AgentProgress, ChatMessage, ChatStatus } from "../types/chat";
import { MessageBubble } from "./MessageBubble";
import { StreamingMessage } from "./StreamingMessage";
import { TypingIndicator } from "./TypingIndicator";

export type MessageListProps = {
  messages: ChatMessage[];
  streamingText?: string;
  progress?: AgentProgress | null;
  status: ChatStatus;
};

export function MessageList({ messages, streamingText = "", progress = null, status }: MessageListProps) {
  const busy = status === "connecting" || status === "streaming";
  const list = useRef<HTMLOListElement>(null);
  const end = useRef<HTMLDivElement>(null);

  // While the assistant works, keep the growing reply in view. Once a message is final, bring its
  // first line to the top, so a long reply is read from its start and the flight cards follow it.
  useEffect(() => {
    if (busy) end.current?.scrollIntoView?.({ block: "nearest" });
    else list.current?.lastElementChild?.scrollIntoView?.({ block: "start" });
  }, [messages.length, busy, streamingText]);

  return (
    <div className="space-y-3">
      {messages.length === 0 && !busy && (
        <p className="py-8 text-center text-stone-600">
          Tell me where and when you need to fly, for example: “Tel Aviv to London next Monday”.
        </p>
      )}
      {messages.length > 0 && (
        <ol ref={list} aria-label="Conversation" className="space-y-3">
          {messages.map((message) => (
            <MessageBubble key={message.id} message={message} />
          ))}
        </ol>
      )}
      {busy && streamingText !== "" && <StreamingMessage text={streamingText} />}
      {busy && (streamingText === "" || progress) && <TypingIndicator label={progress?.label} />}
      <div ref={end} />
    </div>
  );
}
