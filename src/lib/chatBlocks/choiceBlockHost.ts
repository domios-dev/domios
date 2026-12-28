import type { ChoiceBlockHost, ChoiceBlockState } from "@codeterm/chat-ui";
import { formatAttachmentMarker, parseDsBlocks, splitReplyAttachment } from "@codeterm/chat-core";
import type { ValueFeed } from "./valueFeed";

interface TranscriptMessage {
  id: string;
  type: string;
  content: string;
  inboundKind?: string;
  sourceMessageId?: string;
}

function incomingRequest(message: TranscriptMessage): boolean {
  return message.type === "user" && (message.inboundKind === "tab" || message.inboundKind === "report" || message.inboundKind === "mesh");
}

export function choiceReplyText(messages: readonly TranscriptMessage[], messageId: string, label: string): string {
  const source = messages.find(message => message.id === messageId);
  if (source?.type === "assistant") return label;
  const stable = source?.sourceMessageId;
  const reference = stable && !messages.some(message => message.id !== messageId && (message.id === stable || message.sourceMessageId === stable)) ? stable : messageId;
  const quote = formatAttachmentMarker("", "quote", undefined, { ref: reference, excerpt: source?.content.split(/\r?\n/)[0].slice(0, 160) ?? "" });
  return `${quote}\n${label}`;
}

export function hasUnansweredFirstRunChoice(
  messages: readonly TranscriptMessage[],
  replies: ReadonlyMap<string, string>,
): boolean {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.type === "user" && !message.inboundKind) break;
    if (message.type !== "assistant" || replies.has(message.id)) continue;
    if (parseDsBlocks(message.content).some((segment) => segment.type === "block"
      && segment.block.kind === "choice" && segment.block.variant === "first-run")) return true;
  }
  return false;
}

/** Incoming requests need an exact quoted source; only the chat agent uses next-own-reply matching. */
export function choiceRepliesByMessage(messages: readonly TranscriptMessage[]): ReadonlyMap<string, string> {
  const replies = new Map<string, string>();
  let waiting: string[] = [];
  const incoming = new Map<string, string | null>();
  const remember = (reference: string, id: string) => {
    const previous = incoming.get(reference);
    incoming.set(reference, previous === undefined || previous === id ? id : null);
  };
  for (const message of messages) {
    if (incomingRequest(message)) {
      remember(message.id, message.id);
      if (message.sourceMessageId) remember(message.sourceMessageId, message.id);
    } else if (message.type === "assistant") {
      waiting.push(message.id);
    } else if (message.type === "user" && !message.inboundKind) {
      const { reply: quote, text } = splitReplyAttachment(message.content);
      const reply = text.trim();
      const source = quote?.kind === "quote" && quote.reply && incoming.get(quote.reply);
      if (source && reply) replies.set(source, reply);
      for (const id of waiting) replies.set(id, reply);
      waiting = [];
    }
  }
  return replies;
}

/** A choice answers once per message: the transcript or an in-flight claim closes it, so a second tap never sends. */
export function createChoiceBlockHost(replies: ValueFeed<ReadonlyMap<string, string>>, send: (label: string, messageId: string) => Promise<void>): ChoiceBlockHost {
  const claimed = new Set<string>();
  let cachedFor = replies.get();
  const states = new Map<string, ChoiceBlockState>();
  return {
    binding: {
      subscribe: replies.subscribe,
      read(messageId) {
        const current = replies.get();
        if (current !== cachedFor) {
          cachedFor = current;
          states.clear();
        }
        let state = states.get(messageId);
        if (!state) {
          state = { reply: current.get(messageId) ?? null };
          states.set(messageId, state);
        }
        return state;
      },
      refresh: () => {},
    },
    async choose(messageId, label) {
      if (claimed.has(messageId) || replies.get().has(messageId)) return false;
      claimed.add(messageId);
      try {
        await send(label, messageId);
        return true;
      } catch (error) {
        claimed.delete(messageId);
        throw error;
      }
    },
  };
}
