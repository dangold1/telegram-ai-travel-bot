import type { AgentEvent } from "@app/shared/contract";
import { describe, expect, it } from "vitest";
import { AGENT_FAILURE } from "../src/agent/errors.js";
import { handleMessage, type ChannelAdapter } from "../src/channels/adapter.js";
import type { ConversationService, IncomingMessage, ProcessResult } from "../src/conversations/conversation.service.js";
import { createLogger } from "../src/observability/logger.js";

const INCOMING: IncomingMessage = {
  channel: "telegram",
  ownerId: "telegram:7",
  conversationId: "c-1",
  message: "hello",
  messageId: "m-1",
};

function setup(processMessage: ConversationService["processMessage"], toIncoming = async () => INCOMING) {
  const steps: string[] = [];
  const events: AgentEvent[] = [];
  const finished: ProcessResult[] = [];
  const lines: Record<string, unknown>[] = [];
  const adapter: ChannelAdapter<{ updateId: number }> = {
    channel: "telegram",
    logFields: ({ updateId }) => ({ updateId }),
    toIncoming: (request) => {
      steps.push("toIncoming");
      return toIncoming();
    },
    present: () => {
      steps.push("present");
      return {
        onEvent: (event) => events.push(event),
        finish: async (result) => {
          steps.push("finish");
          finished.push(result);
        },
      };
    },
  };
  const deps = {
    service: { processMessage } as ConversationService,
    logger: createLogger("info", (line) => lines.push(JSON.parse(line))),
  };
  const run = () => handleMessage(adapter, deps, { updateId: 55 });
  return { run, steps, events, finished, lines };
}

describe("handleMessage", () => {
  it("runs a channel's message through the service, which finishes with the result", async () => {
    const completed: ProcessResult = { status: "completed", messageId: "a-1", content: "Here you go." };
    const seen: IncomingMessage[] = [];
    const { run, steps, events, finished } = setup(async (incoming, onEvent, onResult) => {
      seen.push(incoming);
      onEvent?.({ type: "token", delta: "Here you go." });
      // The service presents the result itself, before the conversation's next message starts.
      await onResult?.(completed);
      steps.push("service done");
      return completed;
    });

    await run();

    expect(steps).toEqual(["present", "toIncoming", "finish", "service done"]);
    // The channel's log identifiers travel with the message, so the run can log them.
    expect(seen).toEqual([{ ...INCOMING, trace: { updateId: 55 } }]);
    expect(events).toEqual([{ type: "token", delta: "Here you go." }]);
    expect(finished).toEqual([completed]);
  });

  it("finishes with a safe failure when the service or the channel's own lookup throws", async () => {
    const failures = [
      setup(() => Promise.reject(new Error("db down: secret-host"))),
      setup(
        async () => ({ status: "completed", messageId: "a-1", content: "never" }),
        () => Promise.reject(new Error("db down: secret-host")),
      ),
    ];
    for (const { run, events, finished, lines } of failures) {
      await run();

      expect(events).toEqual([{ type: "error", ...AGENT_FAILURE }]);
      expect(finished).toEqual([{ status: "failed", error: AGENT_FAILURE }]);
      expect(lines).toMatchObject([{ event: "channel_message_failed", channel: "telegram", updateId: 55 }]);
      expect(JSON.stringify([events, finished])).not.toContain("secret-host");
    }
  });
});
