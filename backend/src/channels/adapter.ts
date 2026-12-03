import type { AgentEvent } from "@app/shared/contract";
import { AGENT_FAILURE } from "../agent/errors.js";
import type { Channel } from "../conversations/conversation.repository.js";
import type { ConversationService, IncomingMessage, ProcessResult } from "../conversations/conversation.service.js";
import { errorFields, type Logger } from "../observability/logger.js";

/** How one message's progress and outcome are shown in a channel. */
export type ReplyPresenter = {
  /** Progress events, for a channel that shows them. */
  onEvent?: (event: AgentEvent) => void;
  /**
   * Called once with the outcome, after the last event and before the conversation's next message
   * starts. Must not throw; the service stops waiting for it after its `resultTimeoutMs`.
   */
  finish(result: ProcessResult): Promise<void>;
};

/**
 * What a channel has to provide. Everything else (ownership, transcript, the agent run, retries)
 * is the Conversation Service, the same for every channel.
 */
export type ChannelAdapter<Request> = {
  channel: Channel;
  /** Identifiers of the request for the log. Never message content. */
  logFields(request: Request): Record<string, unknown>;
  /** Identity and text from the channel's own trusted request, never from the client body or the model. */
  toIncoming(request: Request): Promise<IncomingMessage>;
  /** Starts showing progress in the channel's own way. */
  present(request: Request): ReplyPresenter;
};

/** The one path a message takes in every channel. Any failure ends as a safe, fixed message. */
export async function handleMessage<Request>(
  adapter: ChannelAdapter<Request>,
  deps: { service: ConversationService; logger: Logger },
  request: Request,
): Promise<void> {
  const presenter = adapter.present(request);
  try {
    const incoming = { ...(await adapter.toIncoming(request)), trace: adapter.logFields(request) };
    await deps.service.processMessage(incoming, presenter.onEvent, (result) => presenter.finish(result));
  } catch (err) {
    // Rejected before the run, so the result was not presented yet.
    deps.logger.error("channel_message_failed", {
      channel: adapter.channel,
      ...adapter.logFields(request),
      ...errorFields(err),
    });
    presenter.onEvent?.({ type: "error", ...AGENT_FAILURE });
    await presenter.finish({ status: "failed", error: AGENT_FAILURE });
  }
}
