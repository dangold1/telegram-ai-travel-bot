import type { FlightOption, TravelSnapshot } from "@app/shared/contract";
import { arrivalDayOffset, formatDate, formatDuration, formatTime } from "@app/shared/time";
import { InlineKeyboard } from "grammy";

// How flight results look in Telegram, and what its buttons carry. Plain text only: no parse_mode,
// so nothing needs escaping. A button carries references, never state: it still works after a
// restart, and it is checked against the chat's current search when pressed.

export type TelegramCallback =
  | { action: "details"; key: string; flightId: string }
  | { action: "list" | "compare"; key: string }
  | { action: "cancel"; runId: string };

/** The message a Compare button sends to the agent, as if the user had typed it. */
export const COMPARE_REQUEST =
  "Compare the flight options from the latest search: the cheapest, the fastest and the main trade-offs.";

/** Telegram's limit for a button's data. */
const MAX_CALLBACK_BYTES = 64;

/** Names one search: the button of an older search no longer matches the chat's current one. */
export const searchKey = (travel: TravelSnapshot): string => Date.parse(travel.searchedAt).toString(36);

export function encodeCallback(callback: TelegramCallback): string {
  switch (callback.action) {
    case "details":
      return `d:${callback.key}:${callback.flightId}`;
    case "list":
      return `l:${callback.key}`;
    case "compare":
      return `c:${callback.key}`;
    case "cancel":
      return `x:${callback.runId}`;
  }
}

/** The button's data back as a callback, or null for anything this release did not encode. */
export function parseCallback(data: string): TelegramCallback | null {
  if (Buffer.byteLength(data) > MAX_CALLBACK_BYTES) return null;
  const [code, key, flightId, ...extra] = data.split(":");
  if (!key || extra.length > 0) return null;
  if (code === "d") return flightId ? { action: "details", key, flightId } : null;
  if (flightId !== undefined) return null;
  if (code === "l") return { action: "list", key };
  if (code === "c") return { action: "compare", key };
  if (code === "x") return { action: "cancel", runId: key };
  return null;
}

const price = (flight: FlightOption) => `$${flight.price}`;
const stops = (flight: FlightOption) =>
  flight.stops === 0
    ? "Direct"
    : `${flight.stops} stop${flight.stops === 1 ? "" : "s"} (${flight.layovers.map((l) => l.code).join(", ")})`;

/** The options of both directions, numbered on from outbound to return. */
const numbered = (travel: TravelSnapshot) => [...travel.outbound, ...travel.inbound].map((flight, i) => ({ flight, n: i + 1 }));

function listLine(n: number, flight: FlightOption): string {
  const nextDay = arrivalDayOffset(flight.departureTime, flight.arrivalTime);
  const times = `${formatTime(flight.departureTime)}–${formatTime(flight.arrivalTime)}${nextDay > 0 ? ` +${nextDay}` : ""}`;
  const bag = flight.checkedBag ? "" : " · no checked bag";
  return `${n}. ${flight.airline} ${flight.flightNumber} · ${times} · ${formatDuration(flight.durationMinutes)} · ${stops(flight)} · ${price(flight)}${bag}`;
}

/** A Compare button, when the search has something to compare. */
const compareButtons = (travel: TravelSnapshot) =>
  numbered(travel).length >= 2
    ? [InlineKeyboard.text("Compare options", encodeCallback({ action: "compare", key: searchKey(travel) }))]
    : [];

/** The flights of a search, one line each, with a row of number buttons per direction. */
export function renderFlightList(travel: TravelSnapshot): { text: string; keyboard: InlineKeyboard } {
  const key = searchKey(travel);
  const all = numbered(travel);
  const directions = [
    { name: "Outbound", date: travel.context.departureDate, options: all.slice(0, travel.outbound.length) },
    { name: "Return", date: travel.context.returnDate, options: all.slice(travel.outbound.length) },
  ].filter((direction) => direction.options.length > 0);

  const lines = [`${travel.context.origin} → ${travel.context.destination}`];
  for (const { name, date, options } of directions) {
    lines.push(`${name} · ${formatDate(date!)}`, ...options.map(({ n, flight }) => listLine(n, flight)));
  }
  lines.push("", "Tap a number for details.");

  const rows = directions.map(({ options }) =>
    options.map(({ n, flight }) => InlineKeyboard.text(String(n), encodeCallback({ action: "details", key, flightId: flight.id }))),
  );
  const compare = compareButtons(travel);
  return { text: lines.join("\n"), keyboard: InlineKeyboard.from(compare.length > 0 ? [...rows, compare] : rows) };
}

/** One option in full, or null when the search holds no flight with that ID. */
export function renderFlightDetails(travel: TravelSnapshot, flightId: string): { text: string; keyboard: InlineKeyboard } | null {
  const option = numbered(travel).find(({ flight }) => flight.id === flightId);
  if (!option) return null;
  const { n, flight } = option;
  const at = (time: string) => `${formatDate(time.slice(0, 10))} ${formatTime(time)}`;
  const text = [
    `${n}. ${flight.airline} ${flight.flightNumber} · ${flight.cabin === "business" ? "Business" : "Economy"}`,
    `${flight.origin.city} (${flight.origin.code}) → ${flight.destination.city} (${flight.destination.code})`,
    `Departs ${at(flight.departureTime)}`,
    `Arrives ${at(flight.arrivalTime)}`,
    `Duration ${formatDuration(flight.durationMinutes)} · ${stops(flight)}`,
    ...flight.layovers.map((l) => `Layover ${l.city} (${l.code}) ${formatDuration(l.minutes)}`),
    `Aircraft ${flight.aircraft}`,
    flight.checkedBag ? "Checked bag included" : "No checked bag",
    `Price ${price(flight)}`,
  ].join("\n");
  const back = InlineKeyboard.text("Back to results", encodeCallback({ action: "list", key: searchKey(travel) }));
  return { text, keyboard: InlineKeyboard.from([[back, ...compareButtons(travel)]]) };
}

/** The Cancel button of a run's status message. */
export function cancelKeyboard(runId: string): InlineKeyboard {
  return new InlineKeyboard().text("Cancel", encodeCallback({ action: "cancel", runId }));
}
