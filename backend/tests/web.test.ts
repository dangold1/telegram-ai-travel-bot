import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TravelSnapshot } from "@app/shared/contract";
import { createApp } from "../src/app.js";
import { createLogger, type Logger } from "../src/observability/logger.js";
import { createConversationRepository } from "../src/conversations/conversation.repository.js";
import { createConversationService } from "../src/conversations/conversation.service.js";
import { createMessageRepository } from "../src/conversations/message.repository.js";
import type { Db } from "../src/db/pool.js";
import { createTestDb, deferred, silentLogger, stubRunner } from "./helpers.js";

const brokenDb: Db = { query: () => Promise.reject(new Error("connection refused")) };

type Script = Parameters<typeof stubRunner>[0];

async function setup(
  script: Script = [],
  options: { travel?: TravelSnapshot | null; db?: Db; staticRoot?: string; logger?: Logger } = {},
) {
  const db = options.db ?? (await createTestDb());
  const runner = stubRunner(script, options.travel ?? null);
  const service = createConversationService({
    conversations: createConversationRepository(db),
    messages: createMessageRepository(db),
    runner,
    logger: silentLogger,
  });
  const app = createApp({
    db,
    logger: options.logger ?? silentLogger,
    service,
    sessionSecret: "s".repeat(32),
    secureCookies: false,
    staticRoot: options.staticRoot,
  });
  return { app, runner, service };
}

/** A browser session: keeps the cookie the server sets and sends it back. */
function browser(app: Awaited<ReturnType<typeof setup>>["app"]) {
  let cookie = "";
  const request = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(path, {
      method,
      headers: { ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const setCookie = res.headers.get("set-cookie");
    if (setCookie) cookie = setCookie.split(";")[0]!;
    return res;
  };
  return {
    request,
    get cookie() {
      return cookie;
    },
    set cookie(value: string) {
      cookie = value;
    },
    async createConversation(): Promise<string> {
      const res = await request("POST", "/api/conversations");
      return ((await res.json()) as { id: string }).id;
    },
    send: (conversationId: string, content: unknown, clientRequestId: unknown = randomUUID()) =>
      request("POST", `/api/conversations/${conversationId}/messages`, { content, clientRequestId }),
  };
}

type StreamedEvent = { event: string; data: any };

function parseEvents(text: string): StreamedEvent[] {
  return text
    .split("\n\n")
    .filter((block) => block.trim() !== "")
    .map((block) => {
      const lines = block.split("\n");
      const event = lines.find((l) => l.startsWith("event: "))!.slice("event: ".length);
      const data = lines.find((l) => l.startsWith("data: "))!.slice("data: ".length);
      return { event, data: JSON.parse(data) };
    });
}

async function readEvents(res: Response): Promise<StreamedEvent[]> {
  return parseEvents(await res.text());
}

/** Reads an event stream while it is still open. */
function openStream(res: Response) {
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  const events: StreamedEvent[] = [];
  let buffer = "";
  /** Reads one more chunk; false once the stream has ended. */
  const readMore = async () => {
    const { value, done } = await reader.read();
    if (done) return false;
    buffer += value;
    const complete = buffer.lastIndexOf("\n\n");
    if (complete >= 0) {
      events.push(...parseEvents(buffer.slice(0, complete)));
      buffer = buffer.slice(complete + 2);
    }
    return true;
  };
  return {
    /** Waits for the first event named `name`. */
    async until(name: string): Promise<StreamedEvent> {
      for (;;) {
        const found = events.find((e) => e.event === name);
        if (found) return found;
        if (!(await readMore())) throw new Error(`The stream ended without ${name}.`);
      }
    },
    /** Every event, once the stream has ended. */
    async all(): Promise<StreamedEvent[]> {
      while (await readMore());
      return events;
    },
  };
}

describe("GET /healthz", () => {
  it("reports ok when the database answers", async () => {
    const { app } = await setup();
    const res = await app.request("/healthz");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });

  it("reports unavailable when the database does not answer", async () => {
    const { app } = await setup([], { db: brokenDb });
    const res = await app.request("/healthz");
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: "unavailable" });
  });
});

describe("web conversations", () => {
  it("creates a conversation and starts an anonymous session", async () => {
    const { app } = await setup();
    const res = await app.request("/api/conversations", { method: "POST" });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { id: string; createdAt: string };
    expect(body.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(Number.isNaN(Date.parse(body.createdAt))).toBe(false);
    const cookie = res.headers.get("set-cookie")!;
    expect(cookie).toMatch(/^sid=/);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
  });

  it("streams the run as events and stores the transcript", async () => {
    const { app } = await setup(["Here are your flights."]);
    const user = browser(app);
    const id = await user.createConversation();
    const clientRequestId = randomUUID();

    const res = await user.send(id, "Find me a flight", clientRequestId);

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const events = await readEvents(res);
    expect(events.map((e) => e.event)).toEqual(["agent_started", "progress", "completed"]);
    expect(events[2]!.data.content).toBe("Here are your flights.");

    const history = (await (await user.request("GET", `/api/conversations/${id}/messages`)).json()) as any;
    expect(history.conversationId).toBe(id);
    expect(history.messages.map((m: any) => [m.id, m.role, m.content, m.status])).toEqual([
      [clientRequestId, "user", "Find me a flight", "completed"],
      [events[2]!.data.messageId, "assistant", "Here are your flights.", "completed"],
    ]);
    expect(Number.isNaN(Date.parse(history.messages[0].createdAt))).toBe(false);
  });

  it("streams tool progress, flight results and tokens in the order they happen", async () => {
    const travel = { status: "ok", outbound: [], inbound: [] } as unknown as TravelSnapshot;
    const { app } = await setup([
      async (_input, onEvent) => {
        onEvent?.({ type: "tool_started", tool: "search_flights" });
        onEvent?.({ type: "flight_results", travel });
        onEvent?.({ type: "tool_completed", tool: "search_flights" });
        onEvent?.({ type: "token", delta: "I found " });
        onEvent?.({ type: "token", delta: "two flights." });
        return "I found two flights.";
      },
    ]);
    const user = browser(app);
    const id = await user.createConversation();

    const events = await readEvents(await user.send(id, "Up to $500, direct"));

    expect(events.map((e) => e.event)).toEqual([
      "agent_started",
      "progress",
      "tool_started",
      "progress",
      "flight_results",
      "tool_completed",
      "progress",
      "token",
      "token",
      "completed",
    ]);
    // Only the tool's name leaves the server: no arguments, no model reasoning.
    expect(events[2]!.data).toEqual({ tool: "search_flights" });
    expect(events[4]!.data).toEqual({ travel });
    expect(events[7]!.data).toEqual({ delta: "I found " });
    expect(events[9]!.data.content).toBe("I found two flights.");
  });

  it("streams progress phases between the run's events", async () => {
    const { app } = await setup([
      async (_input, onEvent) => {
        onEvent?.({ type: "tool_started", tool: "search_flights" });
        onEvent?.({ type: "tool_completed", tool: "search_flights" });
        onEvent?.({ type: "token", delta: "Done." });
        return "Done.";
      },
    ]);
    const user = browser(app);
    const id = await user.createConversation();

    const events = await readEvents(await user.send(id, "Up to $500, direct"));

    expect(events.map((e) => (e.event === "progress" ? `progress ${e.data.phase}` : e.event))).toEqual([
      "agent_started",
      "progress thinking",
      "tool_started",
      "progress searching_flights",
      "tool_completed",
      "progress preparing_results",
      "token",
      "completed",
    ]);
  });

  it("cancels a run by its ID and ends the stream with cancelled", async () => {
    const { app } = await setup([
      (input) => new Promise((_resolve, reject) => input.signal!.addEventListener("abort", () => reject(input.signal!.reason))),
    ]);
    const user = browser(app);
    const id = await user.createConversation();
    const clientRequestId = randomUUID();
    const stream = openStream(await user.send(id, "Find me a flight", clientRequestId));
    const { runId } = (await stream.until("agent_started")).data;

    const res = await user.request("POST", `/api/conversations/${id}/runs/${runId}/cancel`);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "cancelled", runId });
    expect((await stream.all()).at(-1)).toEqual({ event: "cancelled", data: { runId } });
    const history = (await (await user.request("GET", `/api/conversations/${id}/messages`)).json()) as any;
    expect(history.messages.map((m: any) => [m.id, m.role, m.status])).toEqual([[clientRequestId, "user", "cancelled"]]);
  });

  it("answers not_active for a finished or unknown run", async () => {
    const { app } = await setup(["Here you go."]);
    const user = browser(app);
    const id = await user.createConversation();
    const events = await readEvents(await user.send(id, "Find me a flight"));
    const runId = events.find((e) => e.event === "agent_started")!.data.runId;

    for (const run of [runId, randomUUID()]) {
      const res = await user.request("POST", `/api/conversations/${id}/runs/${run}/cancel`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: "not_active" });
    }
  });

  it("hides another session's run", async () => {
    const gate = deferred<string>();
    const { app } = await setup([() => gate.promise]);
    const alice = browser(app);
    const mallory = browser(app);
    const id = await alice.createConversation();
    await mallory.createConversation();
    const stream = openStream(await alice.send(id, "Find me a flight"));
    const { runId } = (await stream.until("agent_started")).data;

    const res = await mallory.request("POST", `/api/conversations/${id}/runs/${runId}/cancel`);

    expect(res.status).toBe(404);
    expect(((await res.json()) as any).error.code).toBe("not_found");
    gate.resolve("Here you go.");
    expect((await stream.all()).at(-1)).toMatchObject({ event: "completed", data: { content: "Here you go." } });
  });

  it("keeps the run going when the browser disconnects", async () => {
    const gate = deferred<string>();
    const { app, runner, service } = await setup([() => gate.promise]);
    const processing = vi.spyOn(service, "processMessage");
    const user = browser(app);
    const id = await user.createConversation();
    const res = await user.send(id, "Find me a flight");
    await vi.waitFor(() => expect(runner.calls).toHaveLength(1));

    await res.body!.cancel();
    gate.resolve("Here you go.");

    expect(await processing.mock.results[0]!.value).toMatchObject({ status: "completed", content: "Here you go." });
    const history = (await (await user.request("GET", `/api/conversations/${id}/messages`)).json()) as any;
    expect(history.messages.map((m: any) => `${m.role}:${m.status}`)).toEqual(["user:completed", "assistant:completed"]);
    expect(runner.calls[0]!.signal!.aborted).toBe(false);
  });

  it("returns the travel state, null before the first search", async () => {
    const empty = await setup();
    const first = browser(empty.app);
    const emptyId = await first.createConversation();
    expect(await (await first.request("GET", `/api/conversations/${emptyId}/travel`)).json()).toEqual({ travel: null });

    const travel = { status: "ok", outbound: [], inbound: [] } as unknown as TravelSnapshot;
    const filled = await setup([], { travel });
    const second = browser(filled.app);
    const id = await second.createConversation();
    expect(await (await second.request("GET", `/api/conversations/${id}/travel`)).json()).toEqual({ travel });
  });

  it("hides one session's conversation from another session", async () => {
    const { app, runner } = await setup(["never"]);
    const alice = browser(app);
    const mallory = browser(app);
    const id = await alice.createConversation();
    await mallory.createConversation();

    for (const res of [
      await mallory.request("GET", `/api/conversations/${id}/messages`),
      await mallory.request("GET", `/api/conversations/${id}/travel`),
      await mallory.send(id, "let me in"),
    ]) {
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: { code: "not_found", message: "Conversation not found." } });
    }
    expect(runner.calls).toHaveLength(0);
  });

  it("answers 404 for a conversation id that is not a UUID", async () => {
    const { app } = await setup();
    const user = browser(app);
    await user.createConversation();
    for (const res of [
      await user.request("GET", "/api/conversations/abc/messages"),
      await user.request("GET", "/api/conversations/abc/travel"),
      await user.send("abc", "hello"),
    ]) {
      expect(res.status).toBe(404);
      expect(((await res.json()) as any).error.code).toBe("not_found");
    }
  });

  it("rejects invalid message requests before running anything", async () => {
    const { app, runner } = await setup(["never"]);
    const user = browser(app);
    const id = await user.createConversation();
    for (const res of [
      await user.send(id, "   "),
      await user.send(id, "x".repeat(4001)),
      await user.send(id, "hello", "not-a-uuid"),
      await user.request("POST", `/api/conversations/${id}/messages`, { content: "hello" }),
      await user.request("POST", `/api/conversations/${id}/messages`),
      await app.request(`/api/conversations/${id}/messages`, {
        method: "POST",
        headers: { cookie: user.cookie, "content-type": "application/json" },
        body: "{ not json",
      }),
    ]) {
      expect(res.status).toBe(400);
      expect(((await res.json()) as any).error.code).toBe("invalid_request");
    }
    expect(runner.calls).toHaveLength(0);
  });

  it("ends the stream with a safe error when the model is unavailable, and lets the client retry", async () => {
    const { app } = await setup([Object.assign(new Error("upstream 503 stack"), { statusCode: 503 }), "Here you go."]);
    const user = browser(app);
    const id = await user.createConversation();
    const clientRequestId = randomUUID();

    const failed = await user.send(id, "Find me a flight", clientRequestId);
    const body = await failed.clone().text();
    const events = await readEvents(failed);
    expect(events.at(-1)).toEqual({
      event: "error",
      data: {
        code: "llm_unavailable",
        message: "The assistant is temporarily unavailable. Please try again in a moment.",
        retryable: true,
      },
    });
    expect(body).not.toContain("stack");
    expect(body).not.toContain("503");

    const retried = await readEvents(await user.send(id, "Find me a flight", clientRequestId));
    expect(retried.at(-1)).toMatchObject({ event: "completed", data: { content: "Here you go." } });
    const history = (await (await user.request("GET", `/api/conversations/${id}/messages`)).json()) as any;
    expect(history.messages.filter((m: any) => m.role === "user")).toHaveLength(1);
  });

  it("tells the run that this chat shows flight cards, and gives it the request id", async () => {
    const { app, runner } = await setup(["Here you go."]);
    const user = browser(app);
    const id = await user.createConversation();

    const res = await user.send(id, "Find me a flight");
    await res.text();

    expect(runner.calls[0]).toMatchObject({
      flightCards: true,
      trace: { requestId: res.headers.get("x-request-id"), channel: "web" },
    });
  });

  it("reports agent_error on the stream when the service throws", async () => {
    const lines: Record<string, unknown>[] = [];
    const { app, service } = await setup([], { logger: createLogger("info", (line) => lines.push(JSON.parse(line))) });
    const user = browser(app);
    const id = await user.createConversation();
    service.processMessage = () => Promise.reject(new Error("db down: secret-host"));

    const res = await user.send(id, "Find me a flight");
    const body = await res.clone().text();

    expect((await readEvents(res)).at(-1)).toEqual({
      event: "error",
      data: { code: "agent_error", message: "Something went wrong while answering. Please try again.", retryable: true },
    });
    expect(body).not.toContain("secret-host");
    expect(lines.find((l) => l.event === "channel_message_failed")).toMatchObject({
      channel: "web",
      conversationId: id,
      requestId: res.headers.get("x-request-id"),
    });
  });

  afterEach(() => vi.useRealTimers());

  it("limits how many messages one session can send per minute", async () => {
    // Only the clock is faked: the limit's window is read from it.
    vi.useFakeTimers({ toFake: ["Date"] });
    let now = 1_700_000_000_000;
    vi.setSystemTime(now);
    const { app, runner } = await setup(Array(22).fill("ok"));
    const user = browser(app);
    const id = await user.createConversation();

    for (let i = 0; i < 20; i++) {
      const res = await user.send(id, `message ${i}`);
      expect(res.status).toBe(200);
      await res.text();
    }
    vi.setSystemTime((now += 59_000));
    const limited = await user.send(id, "one too many");

    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("1");
    expect(await limited.json()).toEqual({
      error: { code: "rate_limited", message: "Too many messages. Please wait a minute and try again." },
    });
    expect(runner.calls).toHaveLength(20);

    // Another session has its own allowance.
    const other = browser(app);
    const otherId = await other.createConversation();
    const fromOther = await other.send(otherId, "hello");
    expect(fromOther.status).toBe(200);
    await fromOther.text();

    // The window has passed: the first session can send again.
    vi.setSystemTime((now += 1_000));
    const afterWindow = await user.send(id, "after the window");
    expect(afterWindow.status).toBe(200);
    await afterWindow.text();
    expect(runner.calls).toHaveLength(22);
  });

  it("starts a new session when the cookie was tampered with", async () => {
    const { app } = await setup();
    const user = browser(app);
    const id = await user.createConversation();
    const original = user.cookie;
    user.cookie = original.replace(/^sid=./, (m) => (m.endsWith("0") ? "sid=1" : "sid=0"));

    const res = await user.request("GET", `/api/conversations/${id}/messages`);

    expect(res.status).toBe(404);
    expect(user.cookie).not.toBe(original);
  });

  it("answers 503 when the database is unreachable", async () => {
    const { app } = await setup([], { db: brokenDb });
    const res = await app.request("/api/conversations", { method: "POST" });
    expect(res.status).toBe(503);
    expect(((await res.json()) as any).error.code).toBe("service_unavailable");
  });

  it("logs one request id on the access line and the failure line, and returns it", async () => {
    const lines: Record<string, unknown>[] = [];
    const { app } = await setup([], { db: brokenDb, logger: createLogger("info", (line) => lines.push(JSON.parse(line))) });

    const res = await app.request("/api/conversations", { method: "POST" });

    const requestId = res.headers.get("x-request-id");
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(lines.find((l) => l.event === "request_failed")?.requestId).toBe(requestId);
    expect(lines.find((l) => l.event === "request")?.requestId).toBe(requestId);
  });

  it("answers 404 JSON for an unknown API route", async () => {
    const { app } = await setup();
    const res = await app.request("/api/nope");
    expect(res.status).toBe(404);
    expect(((await res.json()) as any).error.code).toBe("not_found");
  });
});

describe("built web UI", () => {
  async function builtUi() {
    const dir = await mkdtemp(join(tmpdir(), "travel-ui-"));
    await writeFile(join(dir, "index.html"), "<!doctype html><title>Travel Assistant</title>");
    await mkdir(join(dir, "assets"));
    await writeFile(join(dir, "assets", "app.js"), "console.log('app')");
    return dir;
  }

  it("serves the page, its assets and the page again for a client-side route", async () => {
    const { app } = await setup([], { staticRoot: await builtUi() });

    const page = await app.request("/");
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(await page.text()).toContain("<title>Travel Assistant</title>");

    const asset = await app.request("/assets/app.js");
    expect(asset.status).toBe(200);
    expect(await asset.text()).toBe("console.log('app')");

    const route = await app.request("/some/route");
    expect(route.status).toBe(200);
    expect(await route.text()).toContain("<title>Travel Assistant</title>");
  });

  it("lets the browser keep hashed assets but always revalidates the page", async () => {
    const { app } = await setup([], { staticRoot: await builtUi() });

    // After a deploy the page must point at the new asset names, so it is never served stale.
    expect((await app.request("/")).headers.get("cache-control")).toBe("no-cache");
    expect((await app.request("/some/route")).headers.get("cache-control")).toBe("no-cache");
    expect((await app.request("/assets/app.js")).headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  });

  it("keeps API, webhook and non-GET requests out of the page fallback", async () => {
    const { app } = await setup([], { staticRoot: await builtUi() });

    for (const [method, path] of [
      ["GET", "/api/nope"],
      ["GET", "/webhooks/telegram"],
      ["POST", "/some/route"],
      // A missing file is missing: answering it with the page would hide the mistake.
      ["GET", "/favicon.ico"],
      ["GET", "/assets/missing.js"],
    ] as const) {
      const res = await app.request(path, { method });
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(((await res.json()) as any).error.code).toBe("not_found");
    }
    expect(await (await app.request("/healthz")).json()).toEqual({ status: "ok" });
  });

  it("answers 404 JSON for the page when no UI was built", async () => {
    const { app } = await setup();
    const res = await app.request("/");
    expect(res.status).toBe(404);
    expect(((await res.json()) as any).error.code).toBe("not_found");
  });
});
