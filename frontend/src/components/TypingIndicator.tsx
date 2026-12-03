export type TypingIndicatorProps = {
  /** What the assistant is doing, in plain words, for example "Searching flights…". */
  label?: string;
};

/** The one progress element: the label changes inside it, so each phase is announced once. */
export function TypingIndicator({ label = "Thinking…" }: TypingIndicatorProps) {
  return (
    <div role="status" aria-live="polite" className="flex items-center gap-2 px-1 text-sm text-stone-600">
      <span aria-hidden="true" className="flex gap-1">
        {[0, 150, 300].map((delay) => (
          <span
            key={delay}
            className="size-1.5 rounded-full bg-stone-400 motion-safe:animate-bounce"
            style={{ animationDelay: `${delay}ms` }}
          />
        ))}
      </span>
      {label}
    </div>
  );
}
