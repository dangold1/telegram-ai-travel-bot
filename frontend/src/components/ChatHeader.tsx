export type ChatHeaderProps = {
  available: boolean;
  onNewConversation: () => void;
};

export function ChatHeader({ available, onNewConversation }: ChatHeaderProps) {
  return (
    <header className="flex items-center justify-between gap-3 border-b border-stone-200 bg-white px-4 py-3">
      <div>
        <h1 className="text-lg leading-tight font-semibold">Travel Assistant</h1>
        <p className="flex items-center gap-1.5 text-sm text-stone-600">
          <span aria-hidden="true" className={`size-2 rounded-full ${available ? "bg-emerald-500" : "bg-amber-500"}`} />
          {available ? "Online" : "Temporarily unavailable"}
        </p>
      </div>
      <button
        type="button"
        onClick={onNewConversation}
        className="rounded-lg border border-stone-300 px-3 py-1.5 text-sm font-medium hover:bg-stone-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-700"
      >
        New chat
      </button>
    </header>
  );
}
