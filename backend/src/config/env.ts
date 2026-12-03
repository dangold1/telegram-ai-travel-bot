import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  DATABASE_URL: z.string(),
  DATABASE_URL_UNPOOLED: z.string().optional(),
  GOOGLE_API_KEY: z.string(),
  GEMINI_MODEL: z.string(),
  TELEGRAM_BOT_TOKEN: z.string(),
  TELEGRAM_WEBHOOK_SECRET: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/),
  /** Set for a local tunnel. On Render it is derived from RENDER_EXTERNAL_URL instead. */
  TELEGRAM_WEBHOOK_URL: z.url({ protocol: /^https$/ }).optional(),
  /** Set by Render on a web service: its public https://<name>.onrender.com URL. */
  RENDER_EXTERNAL_URL: z.url({ protocol: /^https$/ }).optional(),
  SESSION_SECRET: z.string().min(32),
  LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(30000),
  LLM_MAX_RETRIES: z.coerce.number().int().min(0).max(5).default(2),
});

export type Env = z.infer<typeof envSchema>;

/**
 * Where Telegram sends updates: the configured URL, else this Render service's own public URL.
 * Undefined means no webhook is registered (local development without a tunnel).
 */
export function telegramWebhookUrl(env: Env): string | undefined {
  if (env.TELEGRAM_WEBHOOK_URL) return env.TELEGRAM_WEBHOOK_URL;
  return env.RENDER_EXTERNAL_URL && new URL("/webhooks/telegram", env.RENDER_EXTERNAL_URL).href;
}

export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  // An empty value in .env means "not set".
  const present = Object.fromEntries(Object.entries(source).filter(([, value]) => value !== ""));
  const result = envSchema.safeParse(present);
  if (!result.success) {
    const names = [...new Set(result.error.issues.map((issue) => String(issue.path[0])))];
    throw new Error(`Invalid or missing environment variables: ${names.join(", ")}`);
  }
  return result.data;
}
