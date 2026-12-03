import { z } from "zod";

// The contract between the backend and the Web UI. The UI imports the types only, so zod stays
// out of its bundle.

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const cabinSchema = z.enum(["economy", "business"]);

/** What the model may pass to search_flights. Validated before the tool runs. */
export const searchFlightsSchema = z.object({
  origin: z.string().trim().min(2).describe("Departure city or airport code, for example Tel Aviv or TLV"),
  destination: z.string().trim().min(2).describe("Arrival city or airport code, for example London or LHR"),
  departureDate: isoDate.describe("Departure date as YYYY-MM-DD"),
  returnDate: isoDate.optional().describe("Return date as YYYY-MM-DD, only for a round trip"),
  maxBudget: z.number().positive().optional().describe("Maximum price per flight in USD"),
  currency: z.literal("USD").default("USD"),
  maxStops: z.number().int().min(0).max(2).optional().describe("Maximum number of stops; 0 means direct only"),
  cabin: cabinSchema.default("economy").describe("Cabin class; business only when the traveler asks for it"),
});

export const travelContextSchema = z.object({
  origin: z.string(),
  destination: z.string(),
  departureDate: z.string(),
  returnDate: z.string().optional(),
  maxBudget: z.number().optional(),
  currency: z.literal("USD"),
  maxStops: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
  cabin: cabinSchema,
});

const airportSchema = z.object({ city: z.string(), code: z.string() });

export const flightOptionSchema = z.object({
  id: z.string(),
  airline: z.string(),
  flightNumber: z.string(),
  origin: airportSchema,
  destination: airportSchema,
  departureTime: z.string(),
  arrivalTime: z.string(),
  durationMinutes: z.number(),
  stops: z.number(),
  /** The connection airports in order, with the time on the ground at each. */
  layovers: z.array(airportSchema.extend({ minutes: z.number() })),
  aircraft: z.string(),
  cabin: cabinSchema,
  checkedBag: z.boolean(),
  price: z.number(),
  currency: z.literal("USD"),
});

/** The travel context and the latest search results. Lives in agent state, not in a table. */
export const travelSnapshotSchema = z.object({
  context: travelContextSchema,
  status: z.enum(["ok", "no_results", "unsupported_route"]),
  outbound: z.array(flightOptionSchema),
  inbound: z.array(flightOptionSchema),
  cheapestAvailablePrice: z.number().optional(),
  supportedCities: z.array(z.string()).optional(),
  /** For an unsupported route whose origin is known: the cities flown to from it. */
  destinationsFromOrigin: z.array(z.string()).optional(),
  searchedAt: z.string(),
});

export type SearchFlightsInput = z.infer<typeof searchFlightsSchema>;
export type TravelContext = z.infer<typeof travelContextSchema>;
export type FlightOption = z.infer<typeof flightOptionSchema>;
export type TravelSnapshot = z.infer<typeof travelSnapshotSchema>;

/** A search the backend refuses, whatever the model asked for. Agent state is left unchanged. */
export type InvalidSearch = {
  error: "invalid_search";
  reason: "same_city" | "invalid_date" | "date_in_past" | "date_too_far" | "return_before_departure";
  message: string;
};

export type MessageRole = "user" | "assistant";
export type MessageStatus = "pending" | "completed" | "failed" | "cancelled";
export type RunPhase = "thinking" | "searching_flights" | "preparing_results";

/**
 * Events of one message. Exactly one terminal event ends it: completed, error or cancelled; a run
 * that starts sends agent_started first. progress is sent only when the phase changes.
 */
export type AgentEvent =
  | { type: "agent_started"; runId: string }
  | { type: "progress"; phase: RunPhase }
  | { type: "tool_started"; tool: string }
  | { type: "tool_completed"; tool: string }
  | { type: "flight_results"; travel: TravelSnapshot }
  /** `restart`: the answer was started again (a retry, the fallback model), so the text shown so far is dropped. */
  | { type: "token"; delta: string; restart?: true }
  | { type: "completed"; messageId: string; content: string }
  | { type: "error"; code: "llm_unavailable" | "agent_error" | "in_progress"; message: string; retryable: boolean }
  | { type: "cancelled"; runId: string };
