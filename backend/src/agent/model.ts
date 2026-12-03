import { ChatGoogle } from "@langchain/google/node";
import type { Env } from "../config/env.js";

/** Answers when the configured model fails. */
export const FALLBACK_GEMINI_MODEL = "gemini-3.5-flash-lite";

/** How long one call of the configured model may take before the fallback answers instead. */
const MAIN_MODEL_TIMEOUT_MS = 10_000;

/**
 * The Gemini models: the configured one and the fallback, which is left out when it is the
 * configured model itself. Retries are handled by the agent's retry middleware, so the clients
 * themselves do not retry.
 */
export function createModels(env: Pick<Env, "GEMINI_MODEL" | "GOOGLE_API_KEY">) {
  const gemini = (model: string) =>
    new ChatGoogle({ model, apiKey: env.GOOGLE_API_KEY, temperature: 0.2, maxRetries: 0 });
  return {
    model: gemini(env.GEMINI_MODEL),
    fallbackModel: env.GEMINI_MODEL === FALLBACK_GEMINI_MODEL ? undefined : gemini(FALLBACK_GEMINI_MODEL),
    mainModelTimeoutMs: MAIN_MODEL_TIMEOUT_MS,
  };
}
