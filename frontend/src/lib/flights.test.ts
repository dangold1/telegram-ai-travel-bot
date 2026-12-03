import { describe, expect, it } from "vitest";
import type { FlightOption } from "../types/travel";
import { arrivalDayOffset, formatDate, formatDuration, formatTime } from "@app/shared/time";
import { flightBadges, formatStops } from "./flights";

const flight = (id: string, price: number, durationMinutes: number, stops: number): FlightOption => ({
  id,
  airline: "Airline",
  flightNumber: id,
  origin: { city: "Tel Aviv", code: "TLV" },
  destination: { city: "London", code: "LHR" },
  departureTime: "2026-12-07T08:10",
  arrivalTime: "2026-12-07T11:40",
  durationMinutes,
  stops,
  layovers: [],
  aircraft: "Airbus A320",
  cabin: "economy",
  checkedBag: true,
  price,
  currency: "USD",
});

describe("flightBadges", () => {
  it("marks the cheapest and the fastest option", () => {
    const badges = flightBadges([flight("LY315", 420, 330, 0), flight("BA164", 480, 325, 0), flight("VS454", 560, 335, 0)]);
    expect(badges).toEqual({ LY315: ["cheapest"], BA164: ["fastest"], VS454: [] });
  });

  it("marks the option with the fewest stops when the options differ", () => {
    const badges = flightBadges([flight("W64452", 310, 490, 1), flight("LY315", 420, 330, 0), flight("BA164", 480, 325, 0)]);
    expect(badges).toEqual({ W64452: ["cheapest"], LY315: ["fewest_stops"], BA164: ["fastest"] });
  });

  it("gives no badge to a single option", () => {
    expect(flightBadges([flight("LY315", 420, 330, 0)])).toEqual({ LY315: [] });
  });

  it("gives the badge to the first option on a tie", () => {
    const badges = flightBadges([flight("A", 400, 300, 0), flight("B", 400, 320, 0), flight("C", 450, 300, 0)]);
    expect(badges).toEqual({ A: ["cheapest", "fastest"], B: [], C: [] });
  });
});

describe("formatting", () => {
  it("formats durations, times and stops", () => {
    expect(formatDuration(330)).toBe("5h 30m");
    expect(formatDuration(45)).toBe("45m");
    expect(formatDuration(120)).toBe("2h");
    expect(formatTime("2026-12-07T08:10")).toBe("08:10");
    expect(formatStops(0)).toBe("Direct");
    expect(formatStops(1)).toBe("1 stop");
    expect(formatStops(2)).toBe("2 stops");
  });

  it("formats a date with its weekday", () => {
    expect(formatDate("2026-12-07")).toBe("Mon 7 Dec");
    expect(formatDate("2027-01-31")).toBe("Sun 31 Jan");
  });

  it("counts the days between departure and arrival", () => {
    expect(arrivalDayOffset("2026-12-07T08:10", "2026-12-07T11:40")).toBe(0);
    expect(arrivalDayOffset("2026-12-31T23:30", "2027-01-01T04:45")).toBe(1);
  });
});
