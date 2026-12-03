import { ToolInvocationError, type ToolCallRequest } from "langchain";
import { errorFields, type Logger } from "../observability/logger.js";

/**
 * What the model is told when a tool crashes: a fixed message. The real error is logged, never
 * shown to the model or the user. Invalid arguments are not a crash: they are left to the agent's
 * default handling, which sends the validation message back so the model can correct the call.
 * A cancelled run is not a crash either: the cancel goes on, with no tool result.
 */
export function safeToolError(logger?: Logger) {
  return (err: unknown, request: ToolCallRequest): string | undefined => {
    if (ToolInvocationError.isInstance(err) || err instanceof RunCancelledError) return undefined;
    const tool = request.toolCall.name;
    logger?.error("tool_failed", { tool, ...errorFields(err) });
    return JSON.stringify({ error: "tool_failed", tool, message: "The search could not be completed." });
  };
}

/** The model finished without any text. Never shown to the user as an empty reply. */
export class EmptyResponseError extends Error {
  override name = "EmptyResponseError";
  constructor() {
    super("The model returned an empty response.");
  }
}

/** The user cancelled the run. The reason its abort signal carries, so every layer can tell it from a failure. */
export class RunCancelledError extends Error {
  override name = "RunCancelledError";
  constructor() {
    super("The run was cancelled.");
  }
}

const TRANSIENT_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const NETWORK_ERROR = /fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up/i;
const QUOTA_ERROR = /quota|rate limit|resource[_ ]exhausted/i;
const MAX_RETRY_AFTER_MS = 60_000;

type ErrorLike = {
  name?: string;
  message?: string;
  statusCode?: number;
  status?: number;
  headers?: Headers | Record<string, string | undefined>;
  retryAfterMs?: number;
};

const asErrorLike = (err: unknown): ErrorLike => (typeof err === "object" && err !== null ? (err as ErrorLike) : {});

function retryAfterMs(headers: ErrorLike["headers"]): number | undefined {
  if (!headers) return undefined;
  const raw = headers instanceof Headers ? headers.get("retry-after") : headers["retry-after"];
  const seconds = Number(raw);
  if (!raw || !Number.isFinite(seconds) || seconds < 0) return undefined;
  return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
}

/**
 * True for failures worth retrying: timeouts, rate limits, server errors and network errors.
 * Gemini errors carry the HTTP status as `statusCode`. When the provider sent Retry-After,
 * it is copied to `retryAfterMs`, which the retry middleware honors.
 */
export function isTransientLlmError(err: unknown): boolean {
  const e = asErrorLike(err);
  const status = e.statusCode ?? e.status;
  if (status !== undefined) {
    if (!TRANSIENT_STATUS.has(status)) return false;
    const delay = retryAfterMs(e.headers);
    if (delay !== undefined) e.retryAfterMs = delay;
    return true;
  }
  return NETWORK_ERROR.test(e.message ?? "");
}

/** Why a model call failed, as a short category for the log. Never the error's message. */
export function failureReason(err: unknown): string {
  const e = asErrorLike(err);
  const status = e.statusCode ?? e.status;
  if (e.name === "TimeoutError" || e.name === "AbortError") return "timeout";
  if (status !== undefined) return `http_${status}`;
  if (NETWORK_ERROR.test(e.message ?? "")) return "network";
  return e.name ?? "Error";
}

export type AgentFailure = {
  code: "llm_unavailable" | "agent_error";
  message: string;
  retryable: boolean;
};

/** The failure shown when nothing more specific is known. */
export const AGENT_FAILURE: AgentFailure = {
  code: "agent_error",
  message: "Something went wrong while answering. Please try again.",
  retryable: true,
};

/** Turns any failure of an agent run into a fixed message that is safe to show a user. */
export function classifyAgentError(err: unknown): AgentFailure {
  const e = asErrorLike(err);
  const timedOut = e.name === "TimeoutError" || e.name === "AbortError";
  if (timedOut || isTransientLlmError(err) || QUOTA_ERROR.test(e.message ?? "")) {
    return {
      code: "llm_unavailable",
      message: "The assistant is temporarily unavailable. Please try again in a moment.",
      retryable: true,
    };
  }
  return AGENT_FAILURE;
}
