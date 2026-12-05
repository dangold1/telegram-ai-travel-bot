import { describe, expect, it } from "vitest";
import { CITIES, handCatalog, LAYOVER_AIRPORTS, LOW_COST, normalizeName, sampleFlights } from "../src/agent/tools/sampleFlights.js";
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

  it("reports an unknown city with the best-served destinations from the origin, not the whole city list", () => {
    const result = found({ destination: "Atlantis" });
    expect(result.status).toBe("unsupported_route");
    expect(result.outbound).toEqual([]);
    // With a city in every country the full list would cost thousands of tokens on every later turn.
    expect(result.supportedCities).toBeUndefined();
    expect(result.destinationsFromOrigin!.length).toBeGreaterThan(0);
    expect(result.destinationsFromOrigin!.length).toBeLessThanOrEqual(12);
    for (const city of result.destinationsFromOrigin!) {
      expect(found({ destination: city, departureDate: "2027-03-01" }).status, city).not.toBe("unsupported_route");
    }
    expect(result.context.destination).toBe("Atlantis");

    const unknownOrigin = found({ origin: "Atlantis" });
    expect(unknownOrigin.status).toBe("unsupported_route");
    expect(unknownOrigin.destinationsFromOrigin).toBeUndefined();
  });

  it("reports a pair of supported cities without flights between them", () => {
    const result = found({ origin: "Rome", destination: "San Francisco" });
    expect(result.status).toBe("unsupported_route");
    expect(result.context).toMatchObject({ origin: "Rome", destination: "San Francisco" });
    expect(result.supportedCities).toBeUndefined();
    expect(result.destinationsFromOrigin!.length).toBeLessThanOrEqual(12);
    for (const city of result.destinationsFromOrigin!) {
      expect(found({ origin: "Rome", destination: city, departureDate: "2027-03-01" }).status, city).not.toBe("unsupported_route");
    }
  });

  it("offers real nonstop and one-stop routes beyond the hand-written cities", () => {
    const monday = { departureDate: "2026-12-14" };
    expect(found({ ...monday, origin: "Singapore", destination: "Sydney" }).outbound).toContainEqual(
      expect.objectContaining({ flightNumber: "BA1441", airline: "British Airways", stops: 0 }),
    );
    expect(found({ ...monday, origin: "Nairobi", destination: "Lima" }).outbound).toContainEqual(
      expect.objectContaining({ flightNumber: "KL6203", airline: "KLM", stops: 1, layovers: [expect.objectContaining({ code: "AMS", city: "Amsterdam" })] }),
    );
    expect(found({ ...monday, origin: "Tel Aviv", destination: "Bangkok", cabin: "business" }).outbound).toContainEqual(
      expect.objectContaining({ airline: "El Al", stops: 0, cabin: "business" }),
    );
  });

  it("leaves out routes that no longer fly: Ukraine's closed airspace and the Russia–EU bans", () => {
    const monday = { departureDate: "2026-12-14" };
    expect(found({ ...monday, origin: "Kyiv", destination: "Warsaw" }).status).toBe("unsupported_route");
    const moscowParis = found({ ...monday, origin: "Moscow", destination: "Paris" });
    expect(moscowParis.status).toBe("ok");
    for (const flight of moscowParis.outbound) {
      expect(flight.stops, flight.flightNumber).toBe(1);
      expect(["SVO", "CDG"]).not.toContain(flight.layovers[0]!.code);
    }
  });

  it("covers one main airport per country, found by city, country or airport code", () => {
    const tokyo = found({ destination: "Tokyo", departureDate: "2027-03-01" });
    expect(tokyo.context.destination).toBe("Tokyo");
    expect(found({ destination: "Japan", departureDate: "2027-03-01" }).context.destination).toBe("Tokyo");
    expect(found({ destination: "NRT", departureDate: "2027-03-01" }).context.destination).toBe("Tokyo");
    expect(found({ origin: "Kenya", destination: "Brazil", departureDate: "2027-03-01" }).context).toMatchObject({
      origin: "Nairobi",
      destination: "Sao Paulo",
    });
  });

  it("finds the hand-written cities by their country too", () => {
    const destinationOf = (destination: string) => found({ origin: "Tokyo", destination, departureDate: "2027-03-01" }).context.destination;
    expect(destinationOf("Israel")).toBe("Tel Aviv");
    expect(destinationOf("France")).toBe("Paris");
    expect(destinationOf("USA")).toBe("New York");
    expect(destinationOf("United States")).toBe("New York");
    expect(destinationOf("UK")).toBe("London");
    expect(destinationOf("UAE")).toBe("Dubai");
    expect(found({ origin: "Tel Aviv", destination: "France" }).status).toBe("ok");
  });

  it("tells a city name from an airport code that reads the same", () => {
    // Sal (Cape Verde) and San Salvador's code SAL normalize to the same text.
    const salIsland = CITIES.find((c) => c.code === "SID")!;
    expect(found({ destination: "Sal", departureDate: "2027-03-01" }).context.destination).toBe(salIsland.city);
    expect(found({ destination: "SAL", departureDate: "2027-03-01" }).context.destination).toBe("San Salvador");
    expect(found({ destination: "tlv", origin: "London" }).context.destination).toBe("Tel Aviv");
  });

  it("flies nowhere into closed airports: Tripoli uses Mitiga, Sudan Port Sudan, Yemen Aden", () => {
    expect(CITIES.find((c) => c.code === "MJI")?.city).toBe("Tripoli");
    expect(found({ origin: "Istanbul", destination: "Sudan", departureDate: "2027-03-01" }).context.destination).toBe("Port Sudan");
    expect(found({ origin: "Istanbul", destination: "Yemen", departureDate: "2027-03-01" }).context.destination).toBe("Aden");
    for (const f of sampleFlights) {
      for (const code of [f.originCode, f.destinationCode, ...f.via.map(([c]) => c)]) {
        expect(["TIP", "KRT", "SAH"], f.flightNumber).not.toContain(code);
      }
    }
  });

  it("offers no trips between Israel and the countries Israelis cannot travel to", () => {
    const blocked = ["Iran", "Iraq", "Lebanon", "Yemen", "Libya", "Kuwait", "Saudi Arabia", "Afghanistan", "Pakistan", "Algeria", "Bangladesh", "Brunei", "Malaysia"];
    const blockedCodes = new Set<string>();
    for (const country of blocked) {
      const city = CITIES.find((c) => c.aliases.includes(country));
      if (!city) continue;
      blockedCodes.add(city.code);
      expect(found({ origin: "Tel Aviv", destination: country, departureDate: "2027-03-01" }).status, country).toBe("unsupported_route");
      expect(found({ origin: country, destination: "Tel Aviv", departureDate: "2027-03-01" }).status, country).toBe("unsupported_route");
    }
    expect(blockedCodes.size).toBeGreaterThanOrEqual(10);
    for (const f of sampleFlights.filter((f) => f.originCode === "TLV" || f.destinationCode === "TLV")) {
      for (const [hub] of f.via) expect(blockedCodes.has(hub), `${f.flightNumber} via ${hub}`).toBe(false);
    }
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
  const routeOf = (f: { originCode: string; destinationCode: string }) => `${f.originCode}-${f.destinationCode}`;
  const handRoutes = [...new Set(handCatalog.flights.map(routeOf))];
  const generated = sampleFlights.slice(handCatalog.flights.length);
  const generatedRoutes = [...new Set(generated.map(routeOf))];
  const known = new Set([...CITIES.map((c) => c.code), ...Object.keys(LAYOVER_AIRPORTS)]);

  it("covers the world: one main airport per country and real routes between them", () => {
    expect(CITIES.length).toBeGreaterThanOrEqual(200);
    expect(sampleFlights.length).toBeGreaterThanOrEqual(25_000);
    expect(new Set(CITIES.map((c) => c.city)).size).toBe(CITIES.length);
    expect(new Set(CITIES.map((c) => c.code)).size).toBe(CITIES.length);
    expect(generated.some((f) => f.via.length === 1)).toBe(true);
    expect(generated.every((f) => f.via.length <= 1)).toBe(true);
  });

  it("gives every name, code and alias to one city only, apart from a city name that reads like another's code", () => {
    const names = new Map<string, string>();
    const codes = new Map<string, string>();
    const aliases = new Map<string, string>();
    for (const c of CITIES) {
      expect(names.has(normalizeName(c.city)), c.city).toBe(false);
      names.set(normalizeName(c.city), c.city);
      expect(codes.has(c.code), c.code).toBe(false);
      codes.set(c.code, c.city);
    }
    for (const c of CITIES) {
      for (const alias of c.aliases) {
        const key = normalizeName(alias);
        expect(names.has(key) && names.get(key) !== c.city, `${alias} of ${c.city}`).toBe(false);
        expect(aliases.has(key) && aliases.get(key) !== c.city, `${alias} of ${c.city}`).toBe(false);
        aliases.set(key, c.city);
      }
    }
  });

  it("uses no airline that stopped flying or that the source data names wrongly", () => {
    const gone = [
      "Atlant-Soyuz Airlines", "Varig Log", "Cyprus Turkish Airlines", "Estonian Air", "Air Lituanica", "Air Namibia",
      "TAME", "Onur Air", "Thomas Cook Airlines", "Thomsonfly", "Air Malta", "Air Berlin", "Germanwings", "Transaero Airlines",
    ];
    const airlines = new Set(sampleFlights.map((f) => f.airline));
    for (const name of gone) expect(airlines.has(name), name).toBe(false);
  });

  it("never generates flights between two of the hand-written cities", () => {
    const handCodes = new Set(handCatalog.cities.map((c) => c.code));
    for (const f of generated) {
      expect(handCodes.has(f.originCode) && handCodes.has(f.destinationCode), routeOf(f)).toBe(false);
    }
  });

  it("has durations that match the local times and winter time zones (hand-written rows)", () => {
    const offset: Record<string, number> = { TLV: 2, LHR: 0, CDG: 1, FRA: 1, AMS: 1, BER: 1, FCO: 1, BCN: 1, DXB: 4, JFK: -5, SFO: -8 };
    const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));
    for (const f of handCatalog.flights) {
      const elapsed =
        minutes(f.arrival) + 1440 * f.arrivalDayOffset - minutes(f.departure) + 60 * (offset[f.originCode]! - offset[f.destinationCode]!);
      expect(elapsed, f.flightNumber).toBe(f.durationMinutes);
      expect(f.via.reduce((sum, [, m]) => sum + m, 0), f.flightNumber).toBeLessThan(f.durationMinutes);
    }
  });

  it("flies every generated route daily, with a daily full-service flight where one serves it", () => {
    const byRoute = new Map<string, typeof generated>();
    for (const f of generated) byRoute.set(routeOf(f), [...(byRoute.get(routeOf(f)) ?? []), f]);
    for (const [route, flights] of byRoute) {
      expect(flights.some((f) => !f.days), route).toBe(true);
      if (flights.some((f) => !LOW_COST.has(f.airline))) {
        expect(flights.some((f) => !f.days && !LOW_COST.has(f.airline)), route).toBe(true);
      }
    }
  });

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

  it("flies from Tel Aviv to every other hand-written city and back", () => {
    for (const city of handCatalog.cities.filter((c) => c.code !== "TLV")) {
      expect(handRoutes).toContain(`TLV-${city.code}`);
      expect(handRoutes).toContain(`${city.code}-TLV`);
    }
  });

  it("has on every hand-written route and weekday two flights or more, one of them a daily full-service flight", () => {
    for (const route of handRoutes) {
      const flights = handCatalog.flights.filter((f) => routeOf(f) === route);
      expect(flights.some((f) => !f.days && !LOW_COST.has(f.airline)), route).toBe(true);
      for (const weekday of [1, 2, 3, 4, 5, 6, 7] as const) {
        const operating = flights.filter((f) => !f.days || f.days.includes(weekday));
        expect(operating.length, `${route} on weekday ${weekday}`).toBeGreaterThanOrEqual(2);
      }
    }
  });

  it("finds flights on every hand-written route, and on a sample of generated routes, on any date", () => {
    const dates = ["2026-12-03", "2026-12-12", "2026-12-13", "2027-03-01"];
    for (const route of handRoutes) {
      const [origin, destination] = route.split("-") as [string, string];
      for (const departureDate of dates) {
        for (const cabin of ["economy", "business"] as const) {
          const result = found({ origin, destination, departureDate, cabin });
          expect(result.outbound.length, `${route} on ${departureDate} in ${cabin}`).toBeGreaterThanOrEqual(1);
        }
      }
    }
    const step = Math.max(1, Math.floor(generatedRoutes.length / 300));
    for (let i = 0; i < generatedRoutes.length; i += step) {
      const route = generatedRoutes[i]!;
      const [origin, destination] = route.split("-") as [string, string];
      for (const departureDate of dates) {
        expect(found({ origin, destination, departureDate }).outbound.length, `${route} on ${departureDate}`).toBeGreaterThanOrEqual(1);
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
