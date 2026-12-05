import { ToolMessage } from "@langchain/core/messages";
import { Command } from "@langchain/langgraph";
import { tool, type ToolRuntime } from "langchain";
import {
  searchFlightsSchema,
  type FlightOption,
  type InvalidSearch,
  type SearchFlightsInput,
  type TravelContext,
  type TravelSnapshot,
} from "@app/shared/contract";
import { addDays, isRealDate, isoDay, isoWeekday, timestamp } from "@app/shared/time";
import {
  CITIES,
  fareFor,
  LAYOVER_AIRPORTS,
  LOW_COST,
  normalizeName as normalize,
  sampleFlights,
  type City,
  type FlightTemplate,
  type Weekday,
} from "./sampleFlights.js";

const MAX_OPTIONS = 5;
const MAX_DAYS_AHEAD = 365;
/** Destinations named when a route is not served: the best-served ones, so the list stays readable. */
const MAX_DESTINATIONS = 12;

// The catalog holds tens of thousands of flights, so names and routes are indexed once at load.
// City names claim a text before airport codes, and codes before aliases: "Sal" is the island in
// Cape Verde, not San Salvador's airport (SAL). Within each kind the first city in catalog order wins.
const cityByName = new Map<string, City>();
for (const nameOf of [(c: City) => [c.city], (c: City) => [c.code], (c: City) => c.aliases]) {
  for (const city of CITIES) {
    for (const name of nameOf(city)) {
      if (!cityByName.has(normalize(name))) cityByName.set(normalize(name), city);
    }
  }
}
const cityByCode = new Map(CITIES.map((c) => [c.code, c]));
const flightsByRoute = new Map<string, FlightTemplate[]>();
for (const f of sampleFlights) {
  const key = `${f.originCode}-${f.destinationCode}`;
  flightsByRoute.set(key, [...(flightsByRoute.get(key) ?? []), f]);
}

/** Three capital letters are read as an airport code first ("SAL" is San Salvador), anything else as a name. */
const findCity = (text: string): City | undefined =>
  (/^[A-Z]{3}$/.test(text.trim()) ? cityByCode.get(text.trim()) : undefined) ?? cityByName.get(normalize(text));

const airportCity = (code: string) => cityByCode.get(code)?.city ?? LAYOVER_AIRPORTS[code];

const invalid = (reason: InvalidSearch["reason"], message: string): InvalidSearch => ({
  error: "invalid_search",
  reason,
  message,
});

type Priced = { template: FlightTemplate; price: number };

function toOption({ template, price }: Priced, date: string, origin: City, destination: City, cabin: FlightOption["cabin"]): FlightOption {
  return {
    id: `${template.flightNumber}-${date}`,
    airline: template.airline,
    flightNumber: template.flightNumber,
    origin: { city: origin.city, code: origin.code },
    destination: { city: destination.city, code: destination.code },
    departureTime: `${date}T${template.departure}`,
    arrivalTime: `${addDays(date, template.arrivalDayOffset)}T${template.arrival}`,
    durationMinutes: template.durationMinutes,
    stops: template.via.length,
    layovers: template.via.map(([code, minutes]) => ({ city: airportCity(code), code, minutes })),
    aircraft: template.aircraft,
    cabin,
    checkedBag: !LOW_COST.has(template.airline),
    price,
    currency: "USD",
  };
}

/**
 * The search rules, as a pure function over the sample data. These hold whatever the model asks for:
 * the model cannot search the past, invent a city or get more than five options per direction.
 */
export function runFlightSearch(input: SearchFlightsInput, now: Date): TravelSnapshot | InvalidSearch {
  // ISO dates sort as text, so they are compared as strings.
  const today = isoDay(now);
  const departure = input.departureDate;
  if (!isRealDate(departure)) return invalid("invalid_date", `${departure} is not a real calendar date.`);
  // Yesterday in UTC is still "today" for a traveler west of UTC.
  if (departure < addDays(today, -1)) return invalid("date_in_past", "The departure date is in the past.");
  if (departure > addDays(today, MAX_DAYS_AHEAD)) {
    return invalid("date_too_far", "Flights can be searched up to one year ahead.");
  }
  if (input.returnDate !== undefined) {
    if (!isRealDate(input.returnDate)) return invalid("invalid_date", `${input.returnDate} is not a real calendar date.`);
    if (input.returnDate < departure) return invalid("return_before_departure", "The return date is before the departure date.");
  }

  const origin = findCity(input.origin);
  const destination = findCity(input.destination);
  if (origin && destination && origin === destination) {
    return invalid("same_city", "The origin and the destination are the same city.");
  }

  const context: TravelContext = {
    origin: origin?.city ?? input.origin.trim(),
    destination: destination?.city ?? input.destination.trim(),
    departureDate: input.departureDate,
    ...(input.returnDate === undefined ? {} : { returnDate: input.returnDate }),
    ...(input.maxBudget === undefined ? {} : { maxBudget: input.maxBudget }),
    currency: "USD",
    ...(input.maxStops === undefined ? {} : { maxStops: input.maxStops as TravelContext["maxStops"] }),
    cabin: input.cabin,
  };
  const searchedAt = timestamp(now);

  const onRoute = (from: City, to: City) => flightsByRoute.get(`${from.code}-${to.code}`) ?? [];

  if (!origin || !destination || onRoute(origin, destination).length === 0) {
    // The most flights first; ties keep catalog order (the sort is stable).
    const served = origin
      ? CITIES.filter((c) => onRoute(origin, c).length > 0)
          .sort((a, b) => onRoute(origin, b).length - onRoute(origin, a).length)
          .slice(0, MAX_DESTINATIONS)
          .map((c) => c.city)
      : undefined;
    // No `supportedCities`: with a city in every country the full list would cost thousands of
    // tokens on every later turn of the conversation, for a list nobody reads out.
    return {
      context,
      status: "unsupported_route",
      outbound: [],
      inbound: [],
      ...(served ? { destinationsFromOrigin: served } : {}),
      searchedAt,
    };
  }

  // The flights that operate on the date in the cabin searched, at that date's fare.
  const available = (from: City, to: City, date: string): Priced[] =>
    onRoute(from, to)
      .filter((f) => !f.days || f.days.includes(isoWeekday(date) as Weekday))
      .filter((f) => input.cabin === "economy" || !LOW_COST.has(f.airline))
      .map((template) => ({ template, price: fareFor(template, date, today, input.cabin) }));
  const matches = ({ template, price }: Priced) =>
    (input.maxBudget === undefined || price <= input.maxBudget) &&
    (input.maxStops === undefined || template.via.length <= input.maxStops);
  const options = (from: City, to: City, date: string) =>
    available(from, to, date)
      .filter(matches)
      .sort((a, b) => a.price - b.price)
      .slice(0, MAX_OPTIONS)
      .map((f) => toOption(f, date, from, to, input.cabin));

  const outbound = options(origin, destination, input.departureDate);
  const inbound = input.returnDate === undefined ? [] : options(destination, origin, input.returnDate);

  if (outbound.length === 0) {
    const prices = available(origin, destination, input.departureDate).map((f) => f.price);
    return {
      context,
      status: "no_results",
      outbound,
      inbound,
      ...(prices.length > 0 ? { cheapestAvailablePrice: Math.min(...prices) } : {}),
      searchedAt,
    };
  }
  return { context, status: "ok", outbound, inbound, searchedAt };
}

/**
 * The assistant's only tool. A search that ran replaces the `travel` value in agent state, which is
 * where the Web UI reads the context summary and the flight cards from. A rejected search is only
 * explained to the model and leaves the state as it was.
 */
export function createSearchFlightsTool(now: () => Date = () => new Date()) {
  return tool(
    async (input, runtime: ToolRuntime) => {
      const result = runFlightSearch(input, now());
      if ("error" in result) return JSON.stringify(result);
      // A cancelled run shows no results.
      runtime.signal?.throwIfAborted();
      // Reaches the client while the model is still writing its answer.
      runtime.writer?.(result);
      return new Command({
        update: {
          travel: result,
          messages: [
            new ToolMessage({
              content: JSON.stringify(result),
              tool_call_id: runtime.toolCallId,
              name: "search_flights",
            }),
          ],
        },
      });
    },
    {
      name: "search_flights",
      description:
        `Search sample flights between two cities on a date. Covers one main airport in every country (${CITIES.length} cities, ` +
        "for example Tel Aviv, London, New York, Tokyo, Sao Paulo, Nairobi); a city, country or airport code can be given. " +
        "Requires origin, destination and departureDate. " +
        "Optional: returnDate, maxBudget (USD, per flight), maxStops (0 for direct only) " +
        "and cabin (economy unless the traveler asks for business).",
      schema: searchFlightsSchema,
    },
  );
}
