import type { FlightBadge, FlightOption } from "../types/travel";

/**
 * Comparison cues for one direction of a search, keyed by flight id. A badge appears only when it
 * says something: the list has more than one option and the options differ on that measure.
 * On a tie the first option in the list gets it.
 */
export function flightBadges(flights: FlightOption[]): Record<string, FlightBadge[]> {
  const badges: Record<string, FlightBadge[]> = Object.fromEntries(flights.map((f) => [f.id, []]));
  if (flights.length < 2) return badges;

  const mark = (badge: FlightBadge, measure: (f: FlightOption) => number) => {
    const values = flights.map(measure);
    const best = Math.min(...values);
    if (values.every((v) => v === best)) return;
    badges[flights[values.indexOf(best)]!.id]!.push(badge);
  };
  mark("cheapest", (f) => f.price);
  mark("fastest", (f) => f.durationMinutes);
  mark("fewest_stops", (f) => f.stops);
  return badges;
}

export function formatPrice(price: number): string {
  return `$${price.toLocaleString("en-US")}`;
}

export function formatStops(stops: number): string {
  if (stops === 0) return "Direct";
  return stops === 1 ? "1 stop" : `${stops} stops`;
}
