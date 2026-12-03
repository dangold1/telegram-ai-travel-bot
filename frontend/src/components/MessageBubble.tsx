import type { ChatMessage } from "../types/chat";

export type MessageBubbleProps = {
  message: ChatMessage;
};

export const ASSISTANT_BUBBLE =
  "max-w-[85%] rounded-2xl rounded-bl-sm border border-stone-200 bg-white px-4 py-2.5 break-words whitespace-pre-wrap";

/** One message of the transcript. Content is rendered as text, never as HTML. */
export function MessageBubble({ message }: MessageBubbleProps) {
  if (message.role === "assistant") {
    return (
      <li className="flex scroll-mt-4 justify-start">
        <p className={ASSISTANT_BUBBLE}>{message.content}</p>
      </li>
    );
  }
  const failed = message.status === "failed";
  return (
    <li className="flex scroll-mt-4 flex-col items-end gap-1">
      <p
        className={`max-w-[85%] rounded-2xl rounded-br-sm px-4 py-2.5 break-words whitespace-pre-wrap text-white ${
          failed ? "bg-stone-500" : "bg-teal-700"
        } ${message.status === "pending" ? "opacity-70" : ""}`}
      >
        {message.content}
      </p>
      {failed && <p className="text-xs font-medium text-red-700">Not sent</p>}
    </li>
  );
}
