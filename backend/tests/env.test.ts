import { describe, expect, it } from "vitest";
import { loadEnv, startupPolicy, webhookPlan } from "../src/config/env.js";
import { createLogger, errorFields } from "../src/observability/logger.js";

const base = {
  DATABASE_URL: "postgres://user:pass@host/db",
  GOOGLE_API_KEY: "key",
  GEMINI_MODEL: "model",
  TELEGRAM_BOT_TOKEN: "token",
  TELEGRAM_WEBHOOK_SECRET: "secret_1-A",
  SESSION_SECRET: "x".repeat(32),
};

describe("loadEnv", () => {
  it("applies defaults", () => {
    const env = loadEnv(base);
    expect(env.NODE_ENV).toBe("development");
    expect(env.PORT).toBe(3000);
    expect(env.LOG_LEVEL).toBe("info");
    expect(env.LLM_MAX_RETRIES).toBe(2);
    expect(env.LLM_TIMEOUT_MS).toBe(30000);
    expect(env.DATABASE_URL_UNPOOLED).toBeUndefined();
  });

  it("names every missing variable", () => {
    const { DATABASE_URL, GOOGLE_API_KEY, ...rest } = base;
    expect(() => loadEnv(rest)).toThrow(/DATABASE_URL.*GOOGLE_API_KEY/);
  });

  it("treats an empty required variable as missing", () => {
    expect(() => loadEnv({ ...base, GEMINI_MODEL: "" })).toThrow(/GEMINI_MODEL/);
  });

  it("rejects a webhook secret with characters Telegram does not allow, without echoing it", () => {
    let message = "";
    try {
      loadEnv({ ...base, TELEGRAM_WEBHOOK_SECRET: "abc/def+=" });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("TELEGRAM_WEBHOOK_SECRET");
    expect(message).not.toContain("abc/def+=");
  });

  it("rejects a session secret shorter than 32 characters", () => {
    expect(() => loadEnv({ ...base, SESSION_SECRET: "x".repeat(31) })).toThrow(/SESSION_SECRET/);
  });

  it("treats an empty webhook URL as unset and rejects a non-https one", () => {
    expect(loadEnv({ ...base, TELEGRAM_WEBHOOK_URL: "" }).TELEGRAM_WEBHOOK_URL).toBeUndefined();
    expect(() => loadEnv({ ...base, TELEGRAM_WEBHOOK_URL: "http://x" })).toThrow(/TELEGRAM_WEBHOOK_URL/);
    const withTunnel = { ...base, TELEGRAM_PRODUCTION_WEBHOOK_URL: "https://bot.onrender.com/webhooks/telegram" };
    expect(loadEnv({ ...withTunnel, TELEGRAM_WEBHOOK_URL: "https://x.example/webhooks/telegram" }).TELEGRAM_WEBHOOK_URL).toBe(
      "https://x.example/webhooks/telegram",
    );
  });
});

describe("webhookPlan", () => {
  const tunnel = "https://tunnel.example/webhooks/telegram";
  const production = "https://bot.onrender.com/webhooks/telegram";

  it("uses Render's URL in production and ignores a tunnel URL", () => {
    const env = loadEnv({ ...base, NODE_ENV: "production", RENDER_EXTERNAL_URL: "https://bot.onrender.com", TELEGRAM_WEBHOOK_URL: tunnel });
    expect(webhookPlan(env)).toEqual({ register: production });
  });

  it("requires Render's URL in production", () => {
    expect(() => loadEnv({ ...base, NODE_ENV: "production" })).toThrow(/RENDER_EXTERNAL_URL/);
  });

  it("registers the tunnel in development and restores production on exit", () => {
    const env = loadEnv({ ...base, NODE_ENV: "development", TELEGRAM_WEBHOOK_URL: tunnel, TELEGRAM_PRODUCTION_WEBHOOK_URL: production });
    expect(webhookPlan(env)).toEqual({ register: tunnel, restoreOnExit: production });
  });

  it("requires the production URL when a tunnel is set, without echoing values", () => {
    let message = "";
    try {
      loadEnv({ ...base, NODE_ENV: "development", TELEGRAM_WEBHOOK_URL: tunnel });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/TELEGRAM_PRODUCTION_WEBHOOK_URL/);
    expect(message).not.toContain("secret_1-A");
  });

  it("registers nothing in development without a tunnel, or in tests", () => {
    expect(webhookPlan(loadEnv({ ...base, NODE_ENV: "development" }))).toEqual({});
    expect(webhookPlan(loadEnv({ ...base, NODE_ENV: "test", TELEGRAM_WEBHOOK_URL: tunnel, TELEGRAM_PRODUCTION_WEBHOOK_URL: production }))).toEqual({});
  });
});

describe("startupPolicy", () => {
  it("lets only production migrate, clean up and re-send at startup", () => {
    const production = loadEnv({ ...base, NODE_ENV: "production", RENDER_EXTERNAL_URL: "https://bot.onrender.com" });
    expect(startupPolicy(production)).toEqual({ applyMigrations: true, cleanUpStale: true, retryDeliveries: true });
    for (const NODE_ENV of ["development", "test"]) {
      expect(startupPolicy(loadEnv({ ...base, NODE_ENV })), NODE_ENV).toEqual({ applyMigrations: false, cleanUpStale: false, retryDeliveries: false });
    }
  });
});

describe("createLogger", () => {
  it("drops lines below the level and writes one JSON line otherwise", () => {
    const lines: string[] = [];
    const logger = createLogger("warn", (line) => lines.push(line));
    logger.info("ignored");
    logger.error("e", { a: 1 });
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ level: "error", event: "e", a: 1 });
    expect(typeof JSON.parse(lines[0]!).time).toBe("string");
  });

  it("reduces an error to safe fields", () => {
    const err = Object.assign(new Error("boom"), { statusCode: 429 });
    expect(errorFields(err)).toEqual({ name: "Error", message: "boom", statusCode: 429 });
    expect(errorFields("text")).toEqual({ name: "Error", message: "text" });
  });
});
