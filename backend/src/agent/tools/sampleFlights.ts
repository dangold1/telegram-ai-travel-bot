import type { FlightOption } from "@app/shared/contract";
import { daysBetween, isoWeekday } from "@app/shared/time";
import { handCatalog, type City, type FlightTemplate } from "./handCatalog.js";
import worldJson from "./worldFlights.json" with { type: "json" };

/**
 * Deterministic sample data for the demo. A template plus a date gives a concrete flight on the
 * weekdays it operates. Times are local to each airport. Prices are per flight, in USD.
 *
 * Two parts: the hand-written catalog in `handCatalog.ts` (eleven cities; it carries the reference
 * scenario) and the world catalog in `worldFlights.json`, generated from OpenFlights by
 * `backend/scripts/generate-world-flights.ts` (one main airport per country, real routes).
 */

export { handCatalog, normalizeName, type City, type FlightTemplate, type Weekday } from "./handCatalog.js";

type WorldCatalog = { cities: City[]; layoverAirports: Record<string, string>; lowCost: string[]; flights: FlightTemplate[] };
// The JSON is written by the generator in exactly these shapes; its self-checks guard the values.
const world = worldJson as unknown as WorldCatalog;

export const CITIES: City[] = [...handCatalog.cities, ...world.cities];
export const LAYOVER_AIRPORTS: Record<string, string> = { ...world.layoverAirports, ...handCatalog.layoverAirports };
export const LOW_COST = new Set([...handCatalog.lowCost, ...world.lowCost]);
export const sampleFlights: FlightTemplate[] = [...handCatalog.flights, ...world.flights];

// Monday and Friday are the busiest business days; Saturday is the quietest.
const WEEKDAY_FACTOR: Record<number, number> = { 1: 1.1, 2: 0.95, 3: 0.95, 4: 1.05, 5: 1.15, 6: 0.9, 7: 1.05 };

const leadFactor = (daysAhead: number) => (daysAhead <= 1 ? 1.25 : daysAhead < 14 ? 1 : daysAhead < 45 ? 0.92 : 0.85);

/** The fare of a flight on a date, searched today, rounded to $5. Business costs three times economy. */
export function fareFor(template: FlightTemplate, date: string, today: string, cabin: FlightOption["cabin"]): number {
  const fare =
    template.basePrice *
    WEEKDAY_FACTOR[isoWeekday(date)] *
    leadFactor(daysBetween(today, date)) *
    (cabin === "business" ? 3 : 1);
  return Math.round(fare / 5) * 5;
}
