// The API types are the backend's own (shared/src/contract.ts). Only UI types are declared here.
export type { FlightOption, TravelContext, TravelSnapshot } from "@app/shared/contract";

export type FlightBadge = "cheapest" | "fastest" | "fewest_stops";
