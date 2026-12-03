import { timestamp } from "@app/shared/time";

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;

export type LogLevel = keyof typeof LEVELS;
type LogFn = (event: string, fields?: Record<string, unknown>) => void;
export type Logger = Record<LogLevel, LogFn>;

export function createLogger(
  level: LogLevel,
  write: (line: string) => void = (line) => process.stdout.write(line + "\n"),
): Logger {
  const at =
    (name: LogLevel): LogFn =>
    (event, fields) => {
      if (LEVELS[name] < LEVELS[level]) return;
      write(JSON.stringify({ level: name, time: timestamp(), event, ...fields }));
    };
  return { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") };
}

export function errorFields(err: unknown): { name: string; message: string; statusCode?: number } {
  if (typeof err !== "object" || err === null) return { name: "Error", message: String(err) };
  const e = err as { name?: unknown; message?: unknown; statusCode?: unknown; status?: unknown };
  const statusCode = typeof e.statusCode === "number" ? e.statusCode : typeof e.status === "number" ? e.status : undefined;
  return {
    name: typeof e.name === "string" ? e.name : "Error",
    message: typeof e.message === "string" ? e.message : "",
    ...(statusCode === undefined ? {} : { statusCode }),
  };
}
