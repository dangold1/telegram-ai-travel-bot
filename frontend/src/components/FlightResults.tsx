import { useId } from "react";
import { flightBadges, formatPrice } from "../lib/flights";
import type { FlightOption, TravelSnapshot } from "../types/travel";
import { FlightCard } from "./FlightCard";

/** The catalog covers every country, so a full list would be hundreds of names. */
const MAX_LISTED_CITIES = 12;
const cityList = (cities: string[]) =>
  cities.length > MAX_LISTED_CITIES
    ? `${cities.slice(0, MAX_LISTED_CITIES).join(", ")} and ${cities.length - MAX_LISTED_CITIES} more`
    : cities.join(", ");

export type FlightResultsProps = {
  travel: TravelSnapshot | null; // renders nothing when null
};

/** The latest search as cards. A search without options shows why instead. */
export function FlightResults({ travel }: FlightResultsProps) {
  if (!travel) return null;

  if (travel.status === "unsupported_route") {
    return (
      <EmptyState
        title="This route is not available."
        detail={
          travel.destinationsFromOrigin?.length
            ? `Flights from ${travel.context.origin} go to: ${cityList(travel.destinationsFromOrigin)}`
            : travel.supportedCities?.length
              ? `Supported cities: ${cityList(travel.supportedCities)}`
              : undefined
        }
      />
    );
  }
  if (travel.status === "no_results") {
    return (
      <EmptyState
        title="No flights match these filters."
        detail={
          travel.cheapestAvailablePrice === undefined
            ? undefined
            : `Cheapest available: ${formatPrice(travel.cheapestAvailablePrice)}`
        }
      />
    );
  }
  return (
    <div className="space-y-4">
      <FlightGroup title="Outbound" flights={travel.outbound} />
      {travel.context.returnDate !== undefined && <FlightGroup title="Return" flights={travel.inbound} />}
    </div>
  );
}

function FlightGroup({ title, flights }: { title: string; flights: FlightOption[] }) {
  const headingId = useId();
  const badges = flightBadges(flights);
  return (
    <section aria-labelledby={headingId}>
      <h2 id={headingId} className="mb-2 text-sm font-semibold tracking-wide text-stone-600 uppercase">
        {title}
      </h2>
      {flights.length === 0 ? (
        <p className="text-sm text-stone-600">No {title.toLowerCase()} flights match these filters.</p>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          {flights.map((flight) => (
            <FlightCard key={flight.id} flight={flight} badges={badges[flight.id] ?? []} />
          ))}
        </div>
      )}
    </section>
  );
}

function EmptyState({ title, detail }: { title: string; detail?: string }) {
  return (
    <section aria-label="Flight results" className="rounded-xl border border-dashed border-stone-300 px-4 py-5 text-center">
      <p className="font-medium">{title}</p>
      {detail && <p className="mt-1 text-sm text-stone-600">{detail}</p>}
    </section>
  );
}
