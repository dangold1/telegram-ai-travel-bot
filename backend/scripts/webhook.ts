// The bot's one webhook, by hand. Never prints the token or the secret.
//   npm run webhook:status       which URL Telegram delivers to now, and its last error
//   npm run webhook:production   hands the bot back to production (after local dev stopped without doing it)
import { Bot } from "grammy";
import { registerWebhook } from "../src/channels/telegram.webhook.js";
import { loadEnv } from "../src/config/env.js";

const env = loadEnv();
const bot = new Bot(env.TELEGRAM_BOT_TOKEN);
const command = process.argv[2];

if (command === "production") {
  const url = env.TELEGRAM_PRODUCTION_WEBHOOK_URL;
  if (!url) throw new Error("Set TELEGRAM_PRODUCTION_WEBHOOK_URL in .env");
  await registerWebhook(bot, url, env.TELEGRAM_WEBHOOK_SECRET);
  console.log(`Webhook registered: ${url}`);
} else if (command === "status") {
  const info = await bot.api.getWebhookInfo();
  console.log(`URL: ${info.url || "(none)"}`);
  console.log(`Pending updates: ${info.pending_update_count}`);
  if (info.last_error_date) {
    console.log(`Last error: ${new Date(info.last_error_date * 1000).toISOString()} ${info.last_error_message ?? ""}`);
  }
} else {
  throw new Error("Usage: webhook.ts production | status");
}
