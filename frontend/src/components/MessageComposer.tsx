export type MessageComposerProps = {
  value: string;
  disabled: boolean;
  placeholder?: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
};

export function MessageComposer({
  value,
  disabled,
  placeholder = "Ask about your trip...",
  onChange,
  onSubmit,
}: MessageComposerProps) {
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
