import type { ChoiceBlockHost, ChoiceBlockState } from "@codeterm/chat-ui";
import { clipMessage, envelopeText, messagesExcerpt, messagesQuote, messagesQuotePreview, messagesReplyLabel, parseDsBlocks, splitReplyAttachment, type ClipNames, type NormalizedChatMessage } from "@codeterm/chat-core";
import type { ReplyRequest } from "../../components/Terminal/composerReply";
import { t } from "../../i18n";
import type { ValueFeed } from "./valueFeed";

interface TranscriptMessage {
  id: string;
  type: string;
  content: string;
  inboundKind?: string;
  sourceMessageId?: string;
  fromLabel?: string;
  segments?: NormalizedChatMessage["segments"];
  timestamp?: NormalizedChatMessage["timestamp"];
}

function incomingRequest(message: TranscriptMessage): message is TranscriptMessage & { type: "user"; inboundKind: "tab" | "report" | "mesh" } {
  return message.type === "user" && (message.inboundKind === "tab" || message.inboundKind === "report" || message.inboundKind === "mesh");
}

export class ChoiceQuoteError extends Error {
  constructor() { super(t("Could not save the quote. Please try again.")); }
}

export async function choiceReplyText(messages: readonly TranscriptMessage[], messageId: string, label: string, prepareReply: (request: ReplyRequest, label: string) => Promise<string>, names: ClipNames = { agent: "", formatTime: () => undefined }): Promise<string> {
  const source = messages.find(message => message.id === messageId);
  if (source?.type === "assistant") return label;
  if (!source || !incomingRequest(source)) throw new Error(t("Could not find the message to reply to. Please try again."));
  const stable = source?.sourceMessageId;
  const reference = stable && !messages.some(message => message.id !== messageId && (message.id === stable || message.sourceMessageId === stable)) ? stable : messageId;
  const clips = [clipMessage({ ...source, type: "user" }, undefined, names)];
  return prepareReply({ label: messagesReplyLabel(clips), excerpt: messagesExcerpt(clips), ref: reference, content: messagesQuote(clips), preview: messagesQuotePreview(clips) }, label);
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
      const nativeSegments = message.segments;
      const nativeQuote = nativeSegments?.find(segment => segment.type === "attachment" && segment.kind === "quote" && segment.reference);
      const reference = nativeQuote?.type === "attachment" ? nativeQuote.reference : quote?.kind === "quote" ? quote.reply : undefined;
      const source = reference && incoming.get(reference);
      const answer = nativeQuote && nativeSegments ? envelopeText(nativeSegments.filter(segment => segment !== nativeQuote)).trim() : reply;
      if (source && answer) replies.set(source, answer);
      for (const id of waiting) replies.set(id, reply);
      waiting = [];
    }
  }
  return replies;
}

/** A choice answers once per message: the transcript or an in-flight claim closes it, so a second tap never sends. */
export function createChoiceBlockHost(replies: ValueFeed<ReadonlyMap<string, string>>, send: (label: string, messageId: string) => Promise<void>): ChoiceBlockHost {
  const claimed = new Map<string, string | null>();
  let cachedFor = replies.get();
  const states = new Map<string, ChoiceBlockState>();
  const listeners = new Set<() => void>();
  return {
    binding: {
      subscribe(listener) {
        listeners.add(listener);
        const stop = replies.subscribe(listener);
        return () => { listeners.delete(listener); stop(); };
      },
      read(messageId) {
        const current = replies.get();
        if (current !== cachedFor) {
          cachedFor = current;
          states.clear();
        }
        let state = states.get(messageId);
        if (!state) {
          state = { reply: current.get(messageId) ?? claimed.get(messageId) ?? null };
          states.set(messageId, state);
        }
        return state;
      },
      refresh: () => {},
    },
    async choose(messageId, label) {
      if (claimed.has(messageId) || replies.get().has(messageId)) return false;
      claimed.set(messageId, null);
      states.delete(messageId);
      for (const listener of listeners) listener();
      try {
        await send(label, messageId);
        claimed.set(messageId, label);
        states.delete(messageId);
        for (const listener of listeners) listener();
        return true;
      } catch (error) {
        claimed.delete(messageId);
        states.set(messageId, { reply: null, error: error instanceof ChoiceQuoteError ? error.message : t("Could not send this answer. Please try again.") });
        for (const listener of listeners) listener();
        throw error;
      }
    },
  };
}
