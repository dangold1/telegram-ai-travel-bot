import { formatDate } from "@app/shared/time";
import { formatPrice, formatStops } from "../lib/flights";
import type { TravelContext } from "../types/travel";

export type TravelContextSummaryProps = {
  context: TravelContext | null; // renders nothing when null
};

/** One line with what the latest search was for: route, dates, budget, stop preference and a business cabin. */
export function TravelContextSummary({ context }: TravelContextSummaryProps) {
  if (!context) return null;

  const parts = [
    `${context.origin} → ${context.destination}`,
    context.returnDate
      ? `${formatDate(context.departureDate)} – ${formatDate(context.returnDate)}`
      : formatDate(context.departureDate),
  ];
  if (context.maxBudget !== undefined) parts.push(`up to ${formatPrice(context.maxBudget)}`);
  if (context.maxStops !== undefined) {
    parts.push(context.maxStops === 0 ? "Direct" : `up to ${formatStops(context.maxStops)}`);
  }
  if (context.cabin === "business") parts.push("Business");

  return (
    <p aria-label="Current search" className="border-b border-stone-200 bg-teal-50 px-4 py-2 text-sm font-medium text-teal-900">
      {parts.join(" · ")}
    </p>
  );
}
