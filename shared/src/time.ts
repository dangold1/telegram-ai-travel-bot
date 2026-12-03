import moment from "moment";

// All calendar and clock handling of the project. Dates are calendar days, read in UTC.

const DAY = "YYYY-MM-DD";
const day = (isoDate: string) => moment.utc(isoDate, DAY, true);

/** `2026-12-02` for the given instant. */
export const isoDay = (now: Date): string => moment.utc(now).format(DAY);

/** False for a date that does not exist, for example 2026-02-30. */
export const isRealDate = (isoDate: string): boolean => day(isoDate).isValid();

export const addDays = (isoDate: string, days: number): string => day(isoDate).add(days, "days").format(DAY);

/** 1 for Monday to 7 for Sunday. */
export const isoWeekday = (isoDate: string): number => day(isoDate).isoWeekday();

/** Calendar days from one date to another, negative when `to` is earlier. */
export const daysBetween = (from: string, to: string): number => day(to).diff(day(from), "days");

/** Calendar days between departure and arrival: 1 for a flight that lands the next day. */
export const arrivalDayOffset = (departureTime: string, arrivalTime: string): number =>
  daysBetween(departureTime.slice(0, 10), arrivalTime.slice(0, 10));

/** `2026-12-07` gives `Mon 7 Dec`. */
export const formatDate = (isoDate: string): string => day(isoDate).format("ddd D MMM");

/** `Wednesday, 2026-12-02` for the given instant. */
export const formatLongDate = (now: Date): string => moment.utc(now).format(`dddd, ${DAY}`);

/** Times are local to the airport, as `YYYY-MM-DDTHH:MM`. */
export const formatTime = (isoLocal: string): string => moment.utc(isoLocal).format("HH:mm");

export function formatDuration(minutes: number): string {
  const duration = moment.duration(minutes, "minutes");
  const hours = Math.floor(duration.asHours());
  const rest = duration.minutes();
  if (hours === 0) return `${rest}m`;
  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
}

/** ISO 8601 in UTC, for now when no instant is given. */
export const timestamp = (now?: Date): string => moment.utc(now).toISOString();
