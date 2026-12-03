import { describe, expect, it } from "vitest";
import { parseSSE } from "./sse";

function streamOf(...chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

async function collect(stream: ReadableStream<Uint8Array>) {
  const events = [];
  for await (const event of parseSSE(stream)) events.push(event);
  return events;
}

describe("parseSSE", () => {
  it("reads two events that arrive in one chunk", async () => {
    const events = await collect(streamOf('event: agent_started\ndata: {"runId":"r1"}\n\nevent: token\ndata: {"delta":"Hi"}\n\n'));
    expect(events).toEqual([
      { event: "agent_started", data: '{"runId":"r1"}' },
      { event: "token", data: '{"delta":"Hi"}' },
    ]);
  });

  it("reassembles one event split across chunks", async () => {
    const events = await collect(streamOf("eve", 'nt: completed\nda', 'ta: {"content":"Hello there"}', "\n\n"));
    expect(events).toEqual([{ event: "completed", data: '{"content":"Hello there"}' }]);
  });

  it("keeps multi-byte characters intact across a chunk boundary", async () => {
    const bytes = new TextEncoder().encode('event: token\ndata: {"delta":"שלום"}\n\n');
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, 30));
        controller.enqueue(bytes.slice(30));
        controller.close();
      },
    });
    expect(await collect(stream)).toEqual([{ event: "token", data: '{"delta":"שלום"}' }]);
  });

  it("reads an event whose line break is split across two chunks", async () => {
    const events = await collect(streamOf("data: a\r", "\n\r\n"));
    expect(events).toEqual([{ event: "message", data: "a" }]);
  });

  it("ignores a trailing event that never completed", async () => {
    const events = await collect(streamOf('event: token\ndata: {"delta":"a"}\n\nevent: completed\ndata: {"cont'));
    expect(events).toEqual([{ event: "token", data: '{"delta":"a"}' }]);
  });
});
