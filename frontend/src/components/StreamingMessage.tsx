import { ASSISTANT_BUBBLE } from "./MessageBubble";

export type StreamingMessageProps = {
  text: string;
};

/** The assistant's reply while it is still being written. */
export function StreamingMessage({ text }: StreamingMessageProps) {
  return (
    <div className="flex justify-start">
      <p className={ASSISTANT_BUBBLE}>{text}</p>
    </div>
  );
}
