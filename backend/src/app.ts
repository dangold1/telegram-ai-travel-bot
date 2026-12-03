import { serveStatic } from "@hono/node-server/serve-static";
import { Hono, type Handler, type MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { requestId, type RequestIdVariables } from "hono/request-id";
import { createWebRoutes } from "./channels/web.routes.js";
import { ConversationNotFoundError, type ConversationService } from "./conversations/conversation.service.js";
import type { Db } from "./db/pool.js";
import { errorFields, type Logger } from "./observability/logger.js";

export type AppDeps = {
  db: Db;
  logger: Logger;
  service: ConversationService;
  sessionSecret: string;
  secureCookies: boolean;
  /** Mounted at POST /webhooks/telegram when the Telegram channel is configured. */
  telegramWebhook?: Handler;
  /** Directory of the built Web UI. When set, the backend serves it on the same origin as the API. */
  staticRoot?: string;
};

export function createApp(deps: AppDeps) {
  const { logger } = deps;
  const app = new Hono<{ Variables: RequestIdVariables }>();

  // One id per request, on every log line about it and on the response (X-Request-Id).
  app.use(requestId());
  app.use(async (c, next) => {
    const startedAt = Date.now();
    await next();
    logger.info("request", {
      requestId: c.var.requestId,
      method: c.req.method,
      path: c.req.path,
      status: c.res.status,
      durationMs: Date.now() - startedAt,
    });
  });

  app.get("/healthz", async (c) => {
    try {
      await deps.db.query("select 1");
      return c.json({ status: "ok" });
    } catch (err) {
      logger.error("health_check_failed", errorFields(err));
      return c.json({ status: "unavailable" }, 503);
    }
  });

  app.route("/api", createWebRoutes(deps));
  if (deps.telegramWebhook) app.post("/webhooks/telegram", deps.telegramWebhook);

  if (deps.staticRoot) {
    // Vite gives assets a content hash in their name, so they can be cached for good. The page
    // names them, so it is revalidated on every visit and a deploy is picked up at once.
    const cached =
      (files: MiddlewareHandler, policy: string): MiddlewareHandler =>
      async (c, next) => {
        // A file that exists comes back as a response; a miss comes back as whatever next() gave.
        const found = await files(c, next);
        if (found instanceof Response) found.headers.set("Cache-Control", policy);
        return found;
      };
    const root = deps.staticRoot;
    const page = cached(serveStatic({ root, path: "index.html" }), "no-cache");

    app.use("/assets/*", cached(serveStatic({ root }), "public, max-age=31536000, immutable"));
    app.use(cached(serveStatic({ root }), "no-cache"));
    // Any other page address belongs to the client-side app. API paths, webhook paths and
    // missing files (a last segment with an extension) keep their JSON 404.
    const notAPage = /^\/(api|webhooks)(\/|$)|\.[^/]+$/;
    app.get("*", (c, next) => (notAPage.test(c.req.path) ? next() : page(c, next)));
  }

  app.notFound((c) => c.json({ error: { code: "not_found", message: "Not found." } }, 404));

  // Validation and unknown conversations are handled explicitly. What is left is infrastructure
  // failure, typically the database, and the client is never shown its details.
  app.onError((err, c) => {
    if (err instanceof ConversationNotFoundError) {
      return c.json({ error: { code: "not_found", message: "Conversation not found." } }, 404);
    }
    // Thrown by the body validator for a body that is not JSON at all.
    if (err instanceof HTTPException && err.status === 400) {
      return c.json({ error: { code: "invalid_request", message: "The request body must be valid JSON." } }, 400);
    }
    logger.error("request_failed", {
      requestId: c.var.requestId,
      method: c.req.method,
      path: c.req.path,
      ...errorFields(err),
    });
    return c.json(
      {
        error: {
          code: "service_unavailable",
          message: "The service is temporarily unavailable. Please try again.",
        },
      },
      503,
    );
  });

  return app;
}
