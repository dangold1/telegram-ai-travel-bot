import { arrivalDayOffset, formatDuration, formatTime } from "@app/shared/time";
import { formatPrice, formatStops } from "../lib/flights";
import type { FlightBadge, FlightOption } from "../types/travel";

export type FlightCardProps = {
  flight: FlightOption;
  badges: FlightBadge[];
};

const BADGES: Record<FlightBadge, { label: string; className: string }> = {
  cheapest: { label: "Cheapest", className: "bg-emerald-100 text-emerald-900" },
  fastest: { label: "Fastest", className: "bg-sky-100 text-sky-900" },
  fewest_stops: { label: "Fewest stops", className: "bg-amber-100 text-amber-900" },
};

export function FlightCard({ flight, badges }: FlightCardProps) {
  const dayOffset = arrivalDayOffset(flight.departureTime, flight.arrivalTime);
  return (
    <article
      aria-label={`${flight.airline} ${flight.flightNumber}`}
      className="rounded-xl border border-stone-200 bg-white p-4 shadow-sm"
    >
      <div className="flex items-start justify-between gap-2">
        <p className="font-medium">
          <span>{flight.airline}</span> <span className="font-normal text-stone-500">{flight.flightNumber}</span>
          {flight.cabin === "business" && (
            <span className="ml-2 rounded-full bg-stone-800 px-2 py-0.5 text-xs font-medium text-white">Business</span>
          )}
        </p>
        {badges.length > 0 && (
          <ul className="flex flex-wrap justify-end gap-1">
            {badges.map((badge) => (
              <li key={badge} className={`rounded-full px-2 py-0.5 text-xs font-medium ${BADGES[badge].className}`}>
                {BADGES[badge].label}
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="mt-3 flex items-center gap-3">
        <div>
          <time dateTime={flight.departureTime} className="text-lg font-semibold tabular-nums">
            {formatTime(flight.departureTime)}
          </time>
          <p className="text-xs text-stone-500">{flight.origin.code}</p>
        </div>
        <div className="flex-1 text-center text-xs text-stone-600">
          <p>{formatDuration(flight.durationMinutes)}</p>
          <div aria-hidden="true" className="my-1 h-px bg-stone-300" />
          <p title={flight.layovers.map((l) => `${l.city}: ${formatDuration(l.minutes)} layover`).join(", ") || undefined}>
            {flight.layovers.length === 0
              ? formatStops(flight.stops)
              : `${formatStops(flight.stops)} via ${flight.layovers.map((l) => l.code).join(", ")}`}
          </p>
        </div>
        <div className="text-right">
          <p>
            <time dateTime={flight.arrivalTime} className="text-lg font-semibold tabular-nums">
              {formatTime(flight.arrivalTime)}
            </time>
            {dayOffset > 0 && (
              <sup className="ml-0.5 text-xs text-stone-600" title={`Arrives ${dayOffset} day${dayOffset > 1 ? "s" : ""} later`}>
                +{dayOffset}
              </sup>
            )}
          </p>
          <p className="text-xs text-stone-500">{flight.destination.code}</p>
        </div>
      </div>

      <div className="mt-3 flex items-end justify-between gap-2">
        <div className="text-xs text-stone-500">
          <p>{flight.aircraft}</p>
          <p>{flight.checkedBag ? "Checked bag included" : "No checked bag"}</p>
        </div>
        <p className="text-right">
          <span className="text-lg font-semibold">{formatPrice(flight.price)}</span>{" "}
          <span className="text-xs text-stone-500">{flight.currency}</span>
        </p>
      </div>
    </article>
  );
}
