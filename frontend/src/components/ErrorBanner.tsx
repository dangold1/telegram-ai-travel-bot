export type ErrorBannerProps = {
  message: string;
  retryable: boolean;
  onRetry?: () => void;
  onDismiss?: () => void;
};

const ACTION =
  "rounded-md px-2 py-1 font-medium underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-800";

export function ErrorBanner({ message, retryable, onRetry, onDismiss }: ErrorBannerProps) {
  return (
    <div role="alert" className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-900">
      <p className="flex-1 py-1">{message}</p>
      {retryable && onRetry && (
        <button type="button" onClick={onRetry} className={ACTION}>
          Retry
        </button>
      )}
      {onDismiss && (
        <button type="button" onClick={onDismiss} className={ACTION}>
          Dismiss
        </button>
      )}
    </div>
  );
}
