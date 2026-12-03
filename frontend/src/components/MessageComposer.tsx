import { useRef } from "react";

export type MessageComposerProps = {
  value: string;
  disabled: boolean;
  placeholder?: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  /** Shows a Cancel button for the running reply. */
  onCancel?: () => void;
  /** A cancel was asked for and the reply has not ended yet. */
  cancelling?: boolean;
};

export function MessageComposer({
  value,
  disabled,
  placeholder = "Ask about your trip...",
  onChange,
  onSubmit,
  onCancel,
  cancelling = false,
}: MessageComposerProps) {
  const field = useRef<HTMLTextAreaElement>(null);
  const submit = () => {
    if (!disabled && value.trim() !== "") onSubmit();
  };
  return (
    <form
      className="flex items-end gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      {/* Read-only instead of disabled while a message is processed: the field keeps the focus,
          so the follow-up can be typed as soon as the reply is in. */}
      <textarea
        ref={field}
        aria-label="Message"
        rows={2}
        value={value}
        readOnly={disabled}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          // Enter sends; Shift+Enter is a newline. Enter that confirms an IME composition is left alone.
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            submit();
          }
        }}
        className="max-h-40 min-h-11 flex-1 resize-none rounded-xl border border-stone-300 bg-white px-3 py-2 read-only:bg-stone-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-700"
      />
      {onCancel && (
        // A fixed minimum width: the row does not move when the label becomes "Cancelling…".
        <button
          type="button"
          onClick={() => {
            onCancel();
            // The button is disabled and then removed: the focus goes back to the field, so the
            // next message can be typed at once.
            field.current?.focus();
          }}
          disabled={cancelling}
          aria-busy={cancelling ? true : undefined}
          className="h-11 min-w-32 rounded-xl border border-stone-300 bg-white px-4 font-medium whitespace-nowrap text-stone-800 enabled:hover:bg-stone-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-700 disabled:cursor-not-allowed disabled:text-stone-500"
        >
          {cancelling ? "Cancelling…" : "Cancel"}
        </button>
      )}
      <button
        type="submit"
        disabled={disabled || value.trim() === ""}
        className="h-11 rounded-xl bg-teal-700 px-4 font-medium text-white hover:bg-teal-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-700 disabled:cursor-not-allowed disabled:bg-stone-300 disabled:text-stone-600"
      >
        Send
      </button>
    </form>
  );
}
