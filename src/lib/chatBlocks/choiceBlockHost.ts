import type { ChoiceBlockHost, ChoiceBlockState } from "@codeterm/chat-ui";
import { clipMessage, envelopeText, messagesExcerpt, messagesQuote, messagesQuotePreview, messagesReplyLabel, parseDsBlocks, splitReplyAttachment, type ClipNames, type NormalizedChatMessage } from "@codeterm/chat-core";
import type { ReplyRequest } from "../../components/Terminal/composerReply";
import { t } from "../../i18n";
import type { ValueFeed } from "./valueFeed";

export interface TranscriptMessage {
  id: string;
  type: string;
  content: string;
  inboundKind?: string;
  sourceMessageId?: string;
  fromLabel?: string;
  segments?: NormalizedChatMessage["segments"];
  timestamp?: NormalizedChatMessage["timestamp"];
  firstRunChoice?: boolean;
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
    if (message.firstRunChoice ?? parseDsBlocks(message.content).some((segment) => segment.type === "block"
      && segment.block.kind === "choice" && segment.block.variant === "first-run")) return true;
  }
  return false;
}

/** Incoming requests need an exact quoted source; only the chat agent uses next-own-reply matching. */
export function choiceRepliesByMessage(messages: readonly TranscriptMessage[]): ReadonlyMap<string, string> {
  return new Map([...choiceReplyStatesByMessage(messages)].flatMap(([id, state]) => state.reply !== null ? [[id, state.reply] as const] : []));
}

export function choiceReplyStatesByMessage(messages: readonly TranscriptMessage[], resolve?: (message: TranscriptMessage, reply: string, precedingQuestion: string | null) => { state: ChoiceBlockState; target?: string | null }): Map<string, ChoiceBlockState> {
  const replies = new Map<string, ChoiceBlockState>();
  let waiting: string[] = [];
  const incoming = new Map<string, string | null>();
  const remember = (reference: string, id: string) => {
    const previous = incoming.get(reference);
    incoming.set(reference, previous === undefined || previous === id ? id : null);
  };
  for (const message of messages) {
    if (incomingRequest(message)) {
      replies.set(message.id, { reply: null, delivery: "open" });
      remember(message.id, message.id);
      if (message.sourceMessageId) remember(message.sourceMessageId, message.id);
    } else if (message.type === "assistant") {
      replies.set(message.id, { reply: null, delivery: "open" });
      waiting.push(message.id);
    } else if (message.type === "user" && !message.inboundKind) {
      const { reply: quote, text } = splitReplyAttachment(message.content);
      const reply = text.trim();
      const nativeSegments = message.segments;
      const nativeQuote = nativeSegments?.find(segment => segment.type === "attachment" && segment.kind === "quote" && segment.reference);
      const reference = nativeQuote?.type === "attachment" ? nativeQuote.reference : quote?.kind === "quote" ? quote.reply : undefined;
      const source = reference && incoming.get(reference);
      const answer = nativeQuote && nativeSegments ? envelopeText(nativeSegments.filter(segment => segment !== nativeQuote)).trim() : reply;
      const resolved = resolve?.(message, answer, source && answer ? source : waiting[waiting.length - 1] ?? null);
      const state = resolved?.state ?? { reply: answer, delivery: "delivered" as const };
      const targets = resolved && "target" in resolved ? (resolved.target ? [resolved.target] : []) : [...(source && answer ? [source] : []), ...waiting];
      for (const id of targets) {
        if (state.delivery !== "failed" || !replies.get(id)?.reply) replies.set(id, state);
      }
      if (state.delivery !== "failed") waiting = resolved && "target" in resolved ? waiting.filter(id => id !== resolved.target) : [];
    }
  }
  return replies;
}

/** A choice answers once per message: the transcript or an in-flight claim closes it, so a second tap never sends. */
export function createChoiceBlockHost(replies: Pick<ValueFeed<ReadonlyMap<string, string | ChoiceBlockState>>, "get" | "subscribe">, send: (label: string, messageId: string) => Promise<void>): ChoiceBlockHost {
  const claimed = new Map<string, string | null>();
  const inFlight = new Map<string, string>();
  const failures = new Map<string, string>();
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
          const entry = current.get(messageId);
          state = typeof entry === "object" && entry !== null ? entry : { reply: entry ?? claimed.get(messageId) ?? null };
          if (!state.reply && !state.error && state.delivery !== "pending" && state.delivery !== "uncertain" && failures.has(messageId)) state = { ...state, error: failures.get(messageId) };
          if (inFlight.has(messageId)) state = { reply: inFlight.get(messageId)!, delivery: "pending", notice: t("Sending") };
          states.set(messageId, state);
        }
        return state;
      },
      refresh: () => {},
    },
    async choose(messageId, label) {
      const entry = replies.get().get(messageId);
      const managed = typeof entry === "object" && entry !== null;
      if (inFlight.has(messageId) || (managed ? entry.reply !== null || entry.delivery === "pending" || entry.delivery === "uncertain" : claimed.has(messageId) || entry !== undefined)) return false;
      inFlight.set(messageId, label);
      failures.delete(messageId);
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
        failures.set(messageId, error instanceof ChoiceQuoteError ? error.message : t("Could not send this answer. Please try again."));
        while (failures.size > 64) failures.delete(failures.keys().next().value!);
        states.delete(messageId);
        for (const listener of listeners) listener();
        throw error;
      } finally {
        if (managed) claimed.delete(messageId);
        inFlight.delete(messageId);
        states.delete(messageId);
        for (const listener of listeners) listener();
      }
    },
  };
}
