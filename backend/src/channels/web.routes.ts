import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import type { RequestIdVariables } from "hono/request-id";
import { streamSSE, type SSEStreamingApi } from "hono/streaming";
import { rateLimiter } from "hono-rate-limiter";
import { z } from "zod";
import { ConversationNotFoundError, type ConversationService } from "../conversations/conversation.service.js";
import { webSession, type SessionEnv } from "../middleware/web-session.js";
import type { Logger } from "../observability/logger.js";
import { handleMessage, type ChannelAdapter } from "./adapter.js";

type WebEnv = { Variables: SessionEnv["Variables"] & RequestIdVariables };

const conversationId = z.uuid();
const messageBody = z.object({
  content: z.string().trim().min(1).max(4000),
  clientRequestId: z.uuid(),
});

type WebMessage = z.infer<typeof messageBody> & {
  ownerId: string;
  conversationId: string;
  requestId: string;
  stream: SSEStreamingApi;
};

/** The Web channel: a message is a validated request body, and the reply is an event stream. */
const webAdapter: ChannelAdapter<WebMessage> = {
  channel: "web",
  logFields: ({ requestId, conversationId }) => ({ requestId, conversationId }),
  toIncoming: async ({ ownerId, conversationId, content, clientRequestId }) => ({
    channel: "web",
    ownerId,
    conversationId,
    message: content,
    messageId: clientRequestId,
    // The chat shows each search's flights as cards under the reply.
    flightCards: true,
  }),
  present({ stream }) {
    // Events are written in the order they were emitted. A write to a closed connection is
    // ignored: a client that disconnects does not cancel the run, and the reply is still stored.
    let writes: Promise<unknown> = Promise.resolve();
    return {
      onEvent({ type, ...data }) {
        writes = writes.then(() => stream.writeSSE({ event: type, data: JSON.stringify(data) })).catch(() => {});
      },
      async finish() {
        await writes;
      },
    };
  },
};

/**
 * The Web channel's routes: session, validation, rate limit and the event stream. They hold no
 * prompt, tool or business rule; everything goes through the Conversation Service.
 */
export function createWebRoutes(deps: {
  service: ConversationService;
  sessionSecret: string;
  secureCookies: boolean;
  logger: Logger;
}) {
  const { service } = deps;
  const routes = new Hono<WebEnv>();
  routes.use(webSession(deps.sessionSecret, deps.secureCookies));

  /** An id that is not a UUID cannot be a conversation: report it as not found, not as a database error. */
  const owned = (ownerId: string, id: string) => {
    if (!conversationId.safeParse(id).success) throw new ConversationNotFoundError();
    return service.getOwned(ownerId, id);
  };

  routes.post("/conversations", async (c) => {
    const conversation = await service.createWebConversation(c.var.ownerId);
    return c.json({ id: conversation.id, createdAt: conversation.createdAt.toISOString() }, 201);
  });

  routes.get("/conversations/:id/messages", async (c) => {
    const conversation = await owned(c.var.ownerId, c.req.param("id"));
    const messages = await service.listMessages(c.var.ownerId, conversation.id);
    return c.json({
      conversationId: conversation.id,
      messages: messages.map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        status: m.status,
        createdAt: m.createdAt.toISOString(),
      })),
    });
  });

  routes.get("/conversations/:id/travel", async (c) => {
    const conversation = await owned(c.var.ownerId, c.req.param("id"));
    return c.json({ travel: await service.getTravel(c.var.ownerId, conversation.id) });
  });

  // Only acknowledges the cancel: the message's own event stream then ends with `cancelled`.
  routes.post("/conversations/:id/runs/:runId/cancel", async (c) => {
    const conversation = await owned(c.var.ownerId, c.req.param("id"));
    return c.json(await service.cancelRun(c.var.ownerId, conversation.id, c.req.param("runId")));
  });

  // Per session, in this process's memory: correct for the single instance this service runs as.
  const messageLimit = rateLimiter<WebEnv>({
    windowMs: 60_000,
    limit: 20,
    keyGenerator: (c) => c.var.ownerId,
    message: { error: { code: "rate_limited", message: "Too many messages. Please wait a minute and try again." } },
  });

  const validMessage = zValidator("json", messageBody, (result, c) => {
    if (result.success) return;
    return c.json(
      {
        error: {
          code: "invalid_request",
          message: "Send a message of 1 to 4000 characters with a clientRequestId (UUID).",
        },
      },
      400,
    );
  });

  routes.post("/conversations/:id/messages", messageLimit, validMessage, async (c) => {
    const ownerId = c.var.ownerId;
    const conversation = await owned(ownerId, c.req.param("id"));
    const message = c.req.valid("json");

    // From here on the response is an event stream: failures are reported as an `error` event.
    return streamSSE(c, (stream) =>
      handleMessage(webAdapter, deps, {
        ...message,
        ownerId,
        conversationId: conversation.id,
        requestId: c.var.requestId,
        stream,
      }),
    );
  });

  return routes;
}
