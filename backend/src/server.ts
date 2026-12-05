import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { createAgentRunner } from "./agent/agent.js";
import { createCheckpointer, setupCheckpointer } from "./agent/checkpointer.js";
import { createModels } from "./agent/model.js";
import { createApp } from "./app.js";
import { createTelegramUpdateRepository } from "./channels/telegram.updates.js";
import { createTelegramChannel, telegramWebhookHandler, webhookLifecycle } from "./channels/telegram.webhook.js";
import { loadEnv, startupPolicy, webhookPlan } from "./config/env.js";
import { createConversationRepository } from "./conversations/conversation.repository.js";
import { createConversationService } from "./conversations/conversation.service.js";
import { createMessageRepository } from "./conversations/message.repository.js";
import { migrate, pendingMigrations } from "./db/migrate.js";
import { createPool } from "./db/pool.js";
import { createLogger, errorFields } from "./observability/logger.js";

// The same place from backend/src (development) and backend/dist (production).
const webUiDir = fileURLToPath(new URL("../../frontend/dist", import.meta.url));

async function main() {
  const env = loadEnv();
  const logger = createLogger(env.LOG_LEVEL);
  // Local development uses production's database, so only production changes it at startup.
  const policy = startupPolicy(env);

  if (policy.applyMigrations) {
    // Schema changes run once, over a direct connection: a pooled (PgBouncer) connection is not meant for DDL.
    const setupPool = createPool(env.DATABASE_URL_UNPOOLED ?? env.DATABASE_URL, logger, 1);
    try {
      const applied = await migrate(setupPool);
      await setupCheckpointer(setupPool);
      logger.info("database_ready", { migrationsApplied: applied });
    } finally {
      await setupPool.end();
    }
  }

  const pool = createPool(env.DATABASE_URL, logger);
  if (!policy.applyMigrations) {
    const pending = await pendingMigrations(pool);
    if (pending.length > 0) {
      await pool.end();
      throw new Error(`Pending database migrations: ${pending.join(", ")}. Run npm run db:migrate (it changes the shared database).`);
    }
    logger.info("database_checked", { pendingMigrations: 0 });
  }
  const messages = createMessageRepository(pool);
  const updates = createTelegramUpdateRepository(pool);

  if (policy.cleanUpStale) {
    // A user message still pending, or a Telegram update still processing, belongs to a run that
    // died with the previous process.
    const stale = await messages.failStalePending();
    if (stale > 0) logger.warn("stale_pending_messages_failed", { count: stale });
    const staleUpdates = await updates.failStaleProcessing();
    if (staleUpdates > 0) logger.warn("stale_telegram_updates_failed", { count: staleUpdates });
  }

  const runner = createAgentRunner({
    ...createModels(env),
    checkpointer: createCheckpointer(pool),
    timeoutMs: env.LLM_TIMEOUT_MS,
    maxRetries: env.LLM_MAX_RETRIES,
    logger,
  });
  const service = createConversationService({
    conversations: createConversationRepository(pool),
    messages,
    runner,
    logger,
  });

  const telegram = createTelegramChannel({
    token: env.TELEGRAM_BOT_TOKEN,
    service,
    updates,
    logger,
  });
  // Replies whose delivery failed for a reason that may pass are sent again here (production
  // only) and on the chat's next message. There is no periodic job yet.
  if (policy.retryDeliveries) void telegram.retryDeliveries();
  // Webhook mode only; long polling is never started.
  const webhooks = webhookLifecycle({ bot: telegram.bot, plan: webhookPlan(env), secret: env.TELEGRAM_WEBHOOK_SECRET, logger });

  const app = createApp({
    db: pool,
    logger,
    service,
    sessionSecret: env.SESSION_SECRET,
    secureCookies: env.NODE_ENV === "production",
    telegramWebhook: telegramWebhookHandler(telegram.bot, env.TELEGRAM_WEBHOOK_SECRET),
    // Present after `npm run build`. In development the UI is served by Vite instead.
    staticRoot: existsSync(webUiDir) ? webUiDir : undefined,
  });
  const server = serve({ fetch: app.fetch, port: env.PORT }, () => {
    logger.info("server_started", { port: env.PORT, env: env.NODE_ENV, model: env.GEMINI_MODEL });
    void webhooks.start();
  });

  // Runs once: a second Ctrl+C, or SIGTERM from a watch-mode restart, does not cut the hand-back short.
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    logger.info("server_stopping");
    // Local development hands the bot back to production first; this never throws.
    void webhooks.stop().then(() =>
      server.close(() => {
        void telegram
          .idle()
          .then(() => pool.end())
          .finally(() => process.exit(0));
      }),
    );
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((err) => {
  createLogger("error").error("startup_failed", errorFields(err));
  process.exit(1);
});
