import { z } from "zod";

const envSchema = z
  .object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  DATABASE_URL: z.string(),
  DATABASE_URL_UNPOOLED: z.string().optional(),
  GOOGLE_API_KEY: z.string(),
  GEMINI_MODEL: z.string(),
  TELEGRAM_BOT_TOKEN: z.string(),
  TELEGRAM_WEBHOOK_SECRET: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/),
  /** Development: the local tunnel's webhook URL (ngrok). Ignored in production. */
  TELEGRAM_WEBHOOK_URL: z.url({ protocol: /^https$/ }).optional(),
  /** Development: production's webhook URL, registered again when local dev stops. */
  TELEGRAM_PRODUCTION_WEBHOOK_URL: z.url({ protocol: /^https$/ }).optional(),
  /** Set by Render on a web service: its public https://<name>.onrender.com URL. */
  RENDER_EXTERNAL_URL: z.url({ protocol: /^https$/ }).optional(),
  SESSION_SECRET: z.string().min(32),
  LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(30000),
  LLM_MAX_RETRIES: z.coerce.number().int().min(0).max(5).default(2),
  })
  .superRefine((env, ctx) => {
    // Production always registers its own URL, so it must know it.
    if (env.NODE_ENV === "production" && !env.RENDER_EXTERNAL_URL) {
      ctx.addIssue({ code: "custom", path: ["RENDER_EXTERNAL_URL"], message: "Required in production" });
    }
    // A local tunnel takes the bot's only webhook; without production's URL it could not be handed back.
    if (env.NODE_ENV === "development" && env.TELEGRAM_WEBHOOK_URL && !env.TELEGRAM_PRODUCTION_WEBHOOK_URL) {
      ctx.addIssue({ code: "custom", path: ["TELEGRAM_PRODUCTION_WEBHOOK_URL"], message: "Required with a tunnel" });
    }
  });

export type Env = z.infer<typeof envSchema>;

/** Which webhook this process registers at start, and which one it puts back when it stops. */
export type WebhookPlan = { register?: string; restoreOnExit?: string };

/**
 * One bot token has one webhook. Production registers its own Render URL; local development
 * registers its tunnel and hands the bot back to production on exit; tests register nothing.
 */
export function webhookPlan(env: Env): WebhookPlan {
  if (env.NODE_ENV === "production") return { register: new URL("/webhooks/telegram", env.RENDER_EXTERNAL_URL).href };
  if (env.NODE_ENV === "development" && env.TELEGRAM_WEBHOOK_URL) {
    return { register: env.TELEGRAM_WEBHOOK_URL, restoreOnExit: env.TELEGRAM_PRODUCTION_WEBHOOK_URL };
  }
  return {};
}

/**
 * What startup may change in the database. Local development shares production's database, so
 * only production migrates, fails runs left over by a crash and re-sends stored replies.
 */
export function startupPolicy(env: Env): { applyMigrations: boolean; cleanUpStale: boolean; retryDeliveries: boolean } {
  const production = env.NODE_ENV === "production";
  return { applyMigrations: production, cleanUpStale: production, retryDeliveries: production };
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
