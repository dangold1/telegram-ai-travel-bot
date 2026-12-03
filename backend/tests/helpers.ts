import { PGlite } from "@electric-sql/pglite";
import type { CallbackManagerForLLMRun } from "@langchain/core/callbacks/manager";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, AIMessageChunk, type BaseMessage } from "@langchain/core/messages";
import { ChatGenerationChunk, type ChatResult } from "@langchain/core/outputs";
import type { AgentRunInput, AgentRunner, RunEvent } from "../src/agent/agent.js";
import type { TravelSnapshot } from "@app/shared/contract";
import { migrate } from "../src/db/migrate.js";
import type { Db } from "../src/db/pool.js";
import { createLogger } from "../src/observability/logger.js";

export const silentLogger = createLogger("error", () => {});

/** An in-memory PostgreSQL (PGlite) with the application schema applied. */
export async function createTestDb(): Promise<Db> {
  const pglite = new PGlite();
  const db: Db = { query: (text, params) => pglite.query(text, params as any[]) };
  await migrate(db);
  return db;
}

/** A promise resolved or rejected by the test, to hold a run open. */
export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class HangingModel extends BaseChatModel {
  callCount = 0;

  _llmType() {
    return "hanging";
  }

  // The agent binds its tools to any model before calling it.
  override bindTools() {
    return this;
  }

  _generate(_messages: BaseMessage[], options: this["ParsedCallOptions"]): Promise<ChatResult> {
    this.callCount += 1;
    const { signal } = options;
    return new Promise((_resolve, reject) => {
      const abort = () => reject(signal?.reason ?? new Error("aborted"));
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    });
  }
}

/** A model that never answers: each call waits until the run's abort signal fires. */
export const hangingModel = () => new HangingModel({});

type StreamedCall = { text: string; error?: unknown };

class StreamingModel extends BaseChatModel {
  callCount = 0;
  script: StreamedCall[] = [];

  _llmType() {
    return "streaming";
  }

  override bindTools() {
    return this;
  }

  async _generate(
    messages: BaseMessage[],
    options: this["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun,
  ): Promise<ChatResult> {
    let text = "";
    for await (const chunk of this._streamResponseChunks(messages, options, runManager)) text += chunk.text;
    return { generations: [{ text, message: new AIMessage(text) }] };
  }

  override async *_streamResponseChunks(
    _messages: BaseMessage[],
    _options: this["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun,
  ) {
    const call = this.script[this.callCount++];
    if (!call) throw new Error("streamingModel: no scripted call left");
    for (const word of call.text.match(/\S+\s*/g) ?? []) {
      const chunk = new ChatGenerationChunk({ text: word, message: new AIMessageChunk(word) });
      yield chunk;
      await runManager?.handleLLMNewToken(word, undefined, undefined, undefined, undefined, { chunk });
    }
    if (call.error) throw call.error;
  }
}

/** A model that streams each scripted call word by word and then, when the call has an error, fails with it. */
export const streamingModel = (...script: StreamedCall[]) => Object.assign(new StreamingModel({}), { script });

type ScriptedRun = string | object | ((input: AgentRunInput, onEvent?: (e: RunEvent) => void) => Promise<string>);

/**
 * Stands in for the agent. Each `run` consumes one script entry: a string is the reply, a function
 * computes it (and may emit events or wait), anything else is thrown as the run's failure.
 */
export function stubRunner(script: ScriptedRun[], travel: TravelSnapshot | null = null) {
  const queue = [...script];
  const calls: AgentRunInput[] = [];
  const runner: AgentRunner = {
    async run(input, onEvent) {
      calls.push(input);
      if (queue.length === 0) throw new Error("stubRunner: no scripted run left");
      const next = queue.shift()!;
      if (typeof next === "string") return { text: next };
      if (typeof next === "function") return { text: await next(input, onEvent) };
      throw next;
    },
    async getTravel() {
      return travel;
    },
  };
  return Object.assign(runner, { calls });
}
