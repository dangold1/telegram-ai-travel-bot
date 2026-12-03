import { describe, expect, it } from "vitest";
import { CITIES, LAYOVER_AIRPORTS, LOW_COST, sampleFlights } from "../src/agent/tools/sampleFlights.js";
import { runFlightSearch } from "../src/agent/tools/searchFlights.js";
import { searchFlightsSchema, type InvalidSearch, type TravelSnapshot } from "@app/shared/contract";

const NOW = new Date("2026-12-02T10:00:00Z");
const base = {
  origin: "Tel Aviv",
  destination: "London",
  departureDate: "2026-12-07",
  currency: "USD" as const,
  cabin: "economy" as const,
};

const search = (input: Partial<Parameters<typeof runFlightSearch>[0]>) =>
  runFlightSearch({ ...base, ...input }, NOW);
const found = (input: Partial<Parameters<typeof runFlightSearch>[0]>) => search(input) as TravelSnapshot;
const rejected = (input: Partial<Parameters<typeof runFlightSearch>[0]>) => search(input) as InvalidSearch;
const numbers = (snapshot: TravelSnapshot) => snapshot.outbound.map((f) => f.flightNumber);
const prices = (snapshot: TravelSnapshot) => snapshot.outbound.map((f) => f.price);
const priceOf = (snapshot: TravelSnapshot, flightNumber: string) =>
  snapshot.outbound.find((f) => f.flightNumber === flightNumber)?.price;

const TLV = { city: "Tel Aviv", code: "TLV" };
const LHR = { city: "London", code: "LHR" };
const ALL_CITIES = [
  "Tel Aviv",
  "London",
  "New York",
  "Paris",
  "Frankfurt",
  "Amsterdam",
  "Berlin",
  "Dubai",
  "Rome",
  "Barcelona",
  "San Francisco",
];

describe("runFlightSearch", () => {
  // The reference scenario: Tel Aviv to London on Monday 7 December, searched on Wednesday 2 December.
  it("returns the direct flights within budget, cheapest first", () => {
    const result = found({ maxBudget: 500, maxStops: 0 });
    expect(result.status).toBe("ok");
    expect(numbers(result)).toEqual(["LY315", "BA164"]);
    expect(prices(result)).toEqual([420, 480]);
    expect(result.inbound).toEqual([]);
    expect(result.context).toEqual({
      origin: "Tel Aviv",
      destination: "London",
      departureDate: "2026-12-07",
      maxBudget: 500,
      currency: "USD",
      maxStops: 0,
      cabin: "economy",
    });
    expect(result.searchedAt).toBe("2026-12-02T10:00:00.000Z");
  });

  it("returns one more option when the budget rises to 600", () => {
    const result = found({ maxBudget: 600, maxStops: 0 });
    expect(numbers(result)).toEqual(["LY315", "BA164", "VS454"]);
    expect(prices(result)).toEqual([420, 480, 560]);
  });

  it("returns at most five options sorted by price, with full flight details", () => {
    const result = found({});
    expect(numbers(result)).toEqual(["TK787", "LY315", "BA164", "VS454", "LH691"]);
    expect(prices(result)).toEqual([365, 420, 480, 560, 615]);
    expect(result.outbound[0]).toEqual({
      id: "TK787-2026-12-07",
      airline: "Turkish Airlines",
      flightNumber: "TK787",
      origin: TLV,
      destination: LHR,
      departureTime: "2026-12-07T06:00",
      arrivalTime: "2026-12-07T11:45",
      durationMinutes: 465,
      stops: 1,
      layovers: [{ city: "Istanbul", code: "IST", minutes: 90 }],
      aircraft: "Airbus A321neo",
      cabin: "economy",
      checkedBag: true,
      price: 365,
      currency: "USD",
    });
    expect(result.outbound[1]).toEqual({
      id: "LY315-2026-12-07",
      airline: "El Al",
      flightNumber: "LY315",
      origin: TLV,
      destination: LHR,
      departureTime: "2026-12-07T08:10",
      arrivalTime: "2026-12-07T11:40",
      durationMinutes: 330,
      stops: 0,
      layovers: [],
      aircraft: "Boeing 787-8",
      cabin: "economy",
      checkedBag: true,
      price: 420,
      currency: "USD",
    });
  });

  it("matches cities by name, airport code or alias, in any case and spelling", () => {
    const reference = numbers(found({}));
    for (const [origin, destination] of [
      ["tlv", " LONDON "],
      ["Tel-Aviv", "heathrow"],
      ["תל אביב", "LGW"],
      ["Ben Gurion", "lon"],
    ] as const) {
      const result = found({ origin, destination });
      expect(numbers(result), `${origin} to ${destination}`).toEqual(reference);
      expect(result.context.origin).toBe("Tel Aviv");
      expect(result.context.destination).toBe("London");
    }
    expect(found({ destination: "NYC" }).context.destination).toBe("New York");
    expect(found({ destination: "EWR" }).context.destination).toBe("New York");
    const rome = found({ origin: "Roma", destination: "Charles de Gaulle" });
    expect(rome.status).toBe("ok");
    expect(rome.context).toMatchObject({ origin: "Rome", destination: "Paris" });
  });

  it("adds return flights for a round trip", () => {
    const result = found({ returnDate: "2026-12-10" });
    expect(result.inbound.length).toBeGreaterThanOrEqual(2);
    for (const flight of result.inbound) {
      expect(flight.origin.city).toBe("London");
      expect(flight.destination.city).toBe("Tel Aviv");
      expect(flight.id.endsWith("-2026-12-10")).toBe(true);
    }
  });

  it("puts the arrival on the next day for an overnight flight", () => {
    const flight = found({ destination: "New York" }).outbound.find((f) => f.flightNumber === "LY001");
    expect(flight?.departureTime).toBe("2026-12-07T23:30");
    expect(flight?.arrivalTime).toBe("2026-12-08T04:45");
  });

  it("lists a flight only on the weekdays it operates", () => {
    // LY317 flies on Tuesday, Thursday and Sunday.
    expect(numbers(found({ maxStops: 0 }))).toEqual(["LY315", "BA164", "VS454"]);
    expect(numbers(found({ departureDate: "2026-12-08", maxStops: 0 }))).toContain("LY317");
  });

  it("prices a flight by the weekday and by how soon it departs", () => {
    const ly315 = (departureDate: string) => priceOf(found({ departureDate, maxStops: 0 }), "LY315");
    expect(ly315("2026-12-07")).toBe(420); // Monday
    expect(ly315("2026-12-08")).toBe(360); // Tuesday
    expect(ly315("2026-12-11")).toBe(435); // Friday
    expect(ly315("2026-12-03")).toBe(500); // Thursday, 1 day ahead
    expect(ly315("2026-12-31")).toBe(365); // Thursday, 29 days ahead
  });

  it("searches business on full-service airlines only, at three times the economy fare", () => {
    const economy = found({ destination: "Rome", departureDate: "2026-12-08" });
    const wizz = economy.outbound.find((f) => f.flightNumber === "W64428");
    expect(wizz).toMatchObject({ airline: "Wizz Air", cabin: "economy", checkedBag: false, price: 160 });

    const business = found({ destination: "Rome", departureDate: "2026-12-08", cabin: "business" });
    expect(business.context.cabin).toBe("business");
    expect(numbers(business)).not.toContain("W64428");
    expect(business.outbound.length).toBeGreaterThanOrEqual(2);
    for (const flight of business.outbound) {
      expect(flight).toMatchObject({ cabin: "business", checkedBag: true });
      expect(Math.abs(flight.price - 3 * priceOf(economy, flight.flightNumber)!)).toBeLessThanOrEqual(10);
    }
    expect(priceOf(found({ maxStops: 0, cabin: "business" }), "LY315")).toBe(1255);
  });

  it("describes each connection of a two-stop flight and filters it by stops", () => {
    const tuesday = { destination: "San Francisco", departureDate: "2026-12-08" };
    const flight = found(tuesday).outbound.find((f) => f.flightNumber === "LO152");
    expect(flight).toMatchObject({
      stops: 2,
      layovers: [
        { city: "Warsaw", code: "WAW", minutes: 125 },
        { city: "Chicago", code: "ORD", minutes: 115 },
      ],
      departureTime: "2026-12-08T05:20",
      arrivalTime: "2026-12-08T18:05",
      durationMinutes: 1365,
    });
    expect(numbers(found({ ...tuesday, maxStops: 1 }))).not.toContain("LO152");
  });

  it("reports no results with the cheapest price on that date and in that cabin", () => {
    const result = found({ maxBudget: 100 });
    expect(result.status).toBe("no_results");
    expect(result.outbound).toEqual([]);
    expect(result.cheapestAvailablePrice).toBe(365);
    expect(found({ maxBudget: 100, departureDate: "2026-12-11" }).cheapestAvailablePrice).toBe(380);
    expect(found({ maxBudget: 100, cabin: "business" }).cheapestAvailablePrice).toBe(1090);
  });

  it("reports an unknown city with the supported cities and the destinations from the origin", () => {
    const result = found({ destination: "Tokyo" });
    expect(result.status).toBe("unsupported_route");
    expect(result.outbound).toEqual([]);
    expect(result.supportedCities).toEqual(ALL_CITIES);
    expect(result.destinationsFromOrigin).toEqual(ALL_CITIES.filter((c) => c !== "Tel Aviv"));
    expect(result.context.destination).toBe("Tokyo");

    const unknownOrigin = found({ origin: "Tokyo" });
    expect(unknownOrigin.status).toBe("unsupported_route");
    expect(unknownOrigin.destinationsFromOrigin).toBeUndefined();
  });

  it("reports a pair of supported cities without flights between them", () => {
    const result = found({ origin: "Rome", destination: "San Francisco" });
    expect(result.status).toBe("unsupported_route");
    expect(result.context).toMatchObject({ origin: "Rome", destination: "San Francisco" });
    expect(result.supportedCities).toEqual(ALL_CITIES);
    expect(result.destinationsFromOrigin).toEqual(["Tel Aviv", "Paris"]);
  });

  it("rejects searches that break a rule", () => {
    expect(rejected({ destination: "TLV" })).toMatchObject({ error: "invalid_search", reason: "same_city" });
    expect(rejected({ departureDate: "2026-02-30" }).reason).toBe("invalid_date");
    expect(rejected({ departureDate: "2026-11-30" }).reason).toBe("date_in_past");
    expect(rejected({ departureDate: "2028-01-01" }).reason).toBe("date_too_far");
    expect(rejected({ returnDate: "2026-12-06" }).reason).toBe("return_before_departure");
    expect(rejected({ returnDate: "2026-13-01" }).reason).toBe("invalid_date");
    expect(typeof rejected({ destination: "Tel Aviv" }).message).toBe("string");
  });

  it("accepts yesterday in UTC, which is still today west of UTC", () => {
    expect(found({ departureDate: "2026-12-01" }).status).toBe("ok");
  });
});

describe("sample catalog", () => {
  const routes = [...new Set(sampleFlights.map((f) => `${f.originCode}-${f.destinationCode}`))];
  const known = new Set([...CITIES.map((c) => c.code), ...Object.keys(LAYOVER_AIRPORTS)]);

  it("has unique flight numbers and only known airports", () => {
    const flightNumbers = sampleFlights.map((f) => f.flightNumber);
    expect(new Set(flightNumbers).size).toBe(flightNumbers.length);
    for (const f of sampleFlights) {
      expect(CITIES.map((c) => c.code)).toContain(f.originCode);
      expect(CITIES.map((c) => c.code)).toContain(f.destinationCode);
      expect(f.via.length, f.flightNumber).toBeLessThanOrEqual(2);
      for (const [code] of f.via) {
        expect(known.has(code), `${f.flightNumber} via ${code}`).toBe(true);
        expect([f.originCode, f.destinationCode]).not.toContain(code);
      }
    }
  });

  it("flies from Tel Aviv to every other city and back", () => {
    for (const city of CITIES.filter((c) => c.code !== "TLV")) {
      expect(routes).toContain(`TLV-${city.code}`);
      expect(routes).toContain(`${city.code}-TLV`);
    }
  });

  it("has on every route and weekday two flights or more, one of them a daily full-service flight", () => {
    for (const route of routes) {
      const flights = sampleFlights.filter((f) => `${f.originCode}-${f.destinationCode}` === route);
      expect(flights.some((f) => !f.days && !LOW_COST.has(f.airline)), route).toBe(true);
      for (const weekday of [1, 2, 3, 4, 5, 6, 7] as const) {
        const operating = flights.filter((f) => !f.days || f.days.includes(weekday));
        expect(operating.length, `${route} on weekday ${weekday}`).toBeGreaterThanOrEqual(2);
      }
    }
  });

  it("finds flights between every two served cities on any date", () => {
    for (const route of routes) {
      const [origin, destination] = route.split("-") as [string, string];
      for (const departureDate of ["2026-12-03", "2026-12-12", "2026-12-13", "2027-03-01"]) {
        for (const cabin of ["economy", "business"] as const) {
          const result = found({ origin, destination, departureDate, cabin });
          expect(result.outbound.length, `${route} on ${departureDate} in ${cabin}`).toBeGreaterThanOrEqual(1);
        }
      }
    }
  });
});

describe("searchFlightsSchema", () => {
  it("defaults the currency and the cabin and rejects malformed input", () => {
    const { currency, cabin, ...withoutDefaults } = base;
    const parsed = searchFlightsSchema.parse(withoutDefaults);
    expect(parsed.currency).toBe("USD");
    expect(parsed.cabin).toBe("economy");
    expect(searchFlightsSchema.safeParse({ ...base, cabin: "first" }).success).toBe(false);
    expect(searchFlightsSchema.safeParse({ ...base, maxBudget: -1 }).success).toBe(false);
    expect(searchFlightsSchema.safeParse({ ...base, maxStops: 3 }).success).toBe(false);
    expect(searchFlightsSchema.safeParse({ ...base, departureDate: "next Monday" }).success).toBe(false);
    const { departureDate, ...withoutDate } = base;
    expect(searchFlightsSchema.safeParse(withoutDate).success).toBe(false);
  });
});
