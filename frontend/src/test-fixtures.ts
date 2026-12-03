import type { FlightOption, TravelSnapshot } from "./types/travel";

const TLV = { city: "Tel Aviv", code: "TLV" };
const LHR = { city: "London", code: "LHR" };

export const LY315: FlightOption = {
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
};

export const BA164: FlightOption = {
  id: "BA164-2026-12-07",
  airline: "British Airways",
  flightNumber: "BA164",
  origin: TLV,
  destination: LHR,
  departureTime: "2026-12-07T16:25",
  arrivalTime: "2026-12-07T19:50",
  durationMinutes: 325,
  stops: 0,
  layovers: [],
  aircraft: "Airbus A321neo",
  cabin: "economy",
  checkedBag: true,
  price: 480,
  currency: "USD",
};

export const LY316: FlightOption = {
  id: "LY316-2026-12-14",
  airline: "El Al",
  flightNumber: "LY316",
  origin: LHR,
  destination: TLV,
  departureTime: "2026-12-14T13:30",
  arrivalTime: "2026-12-14T20:25",
  durationMinutes: 295,
  stops: 0,
  layovers: [],
  aircraft: "Boeing 787-8",
  cabin: "economy",
  checkedBag: true,
  price: 405,
  currency: "USD",
};

/** The reference scenario: Tel Aviv to London on Monday 7 December 2026, up to $500, direct. */
export const londonSearch: TravelSnapshot = {
  context: {
    origin: "Tel Aviv",
    destination: "London",
    departureDate: "2026-12-07",
    maxBudget: 500,
    currency: "USD",
    maxStops: 0,
    cabin: "economy",
  },
  status: "ok",
  outbound: [LY315, BA164],
  inbound: [],
  searchedAt: "2026-12-02T10:00:00.000Z",
};
