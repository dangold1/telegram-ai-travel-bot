import { EventSourceParserStream } from "eventsource-parser/stream";

export type ServerSentEvent = { event: string; data: string };

/**
 * Reads a `text/event-stream` body. The browser's EventSource cannot send a POST body, so the
 * stream is read from fetch. An event is yielded only once its closing blank line has arrived.
 */
export async function* parseSSE(stream: ReadableStream<Uint8Array>): AsyncGenerator<ServerSentEvent> {
  // A reader loop, not `for await`: Safari does not iterate a ReadableStream.
  // The cast is for the DOM types only, which declare the decoder's input wider than Uint8Array.
  const reader = stream
    .pipeThrough(new TextDecoderStream() as ReadableWritablePair<string, Uint8Array>)
    .pipeThrough(new EventSourceParserStream())
    .getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      yield { event: value.event ?? "message", data: value.data };
    }
  } finally {
    reader.releaseLock();
  }
}
