import { useLayoutEffect, useMemo, useRef } from "react";
import type { ChoiceBlockHost } from "@codeterm/chat-ui";
import { choiceRepliesByMessage, choiceReplyText, ChoiceQuoteError, createChoiceBlockHost, hasUnansweredFirstRunChoice } from "../../lib/chatBlocks/choiceBlockHost";
import { createValueFeed } from "../../lib/chatBlocks/valueFeed";
import { sendTrackedChatMessage, type ChatSendStatus } from "./chatSendStatus";
import { replyNeedsInline, storeReplyQuote, type ComposerReply } from "./composerReply";
import { composeAttachmentDraft } from "./meshAttachmentHandoff";
import { composerAttachmentHandoff } from "./composerAttachmentHandoff";
import { EMPTY_CAPSULES } from "./composerCapsules";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { chatClipNames } from "./useChatMessageSelection";
import type { ProviderAttachmentCapabilities } from "../../lib/types";

interface ChoiceSendPath {
  messages: readonly { id: string; type: string; content: string; inboundKind?: string; sourceMessageId?: string; fromLabel?: string; segments?: NormalizedChatMessage["segments"]; timestamp?: NormalizedChatMessage["timestamp"] }[];
  addOptimistic(content: string): string;
  followSentMessage(): void;
  observeChatSendStatus(status: ChatSendStatus): void;
  replyCapabilities?: ProviderAttachmentCapabilities;
}

/** This tab's choice service: a tap goes through the composer's own tracked send, as the user's reply. */
export function useTabChoiceHost(tabId: string, path: ChoiceSendPath): { choiceHost: ChoiceBlockHost; awaitingFirstRunChoice: boolean } {
  const replies = useMemo(() => createValueFeed<ReadonlyMap<string, string>>(new Map()), [tabId]);
  const pathRef = useRef(path);
  pathRef.current = path;
  const computed = useMemo(() => choiceRepliesByMessage(path.messages), [path.messages]);
  const awaitingFirstRunChoice = useMemo(() => hasUnansweredFirstRunChoice(path.messages, computed), [path.messages, computed]);
  useLayoutEffect(() => replies.set(computed), [replies, computed]);
  const choiceHost = useMemo(() => createChoiceBlockHost(replies, async (label, sourceId) => {
    const { addOptimistic, followSentMessage, observeChatSendStatus } = pathRef.current;
    const inlineReply = replyNeedsInline(pathRef.current.replyCapabilities);
    const text = await choiceReplyText(pathRef.current.messages, sourceId, label, async (request, answer) => {
      let reply: ComposerReply = { ...request, path: "" };
      if (!inlineReply) {
        try { reply = await storeReplyQuote(request); }
        catch { throw new ChoiceQuoteError(); }
      }
      const prepared = await composeAttachmentDraft(tabId, answer, [], [], composerAttachmentHandoff, EMPTY_CAPSULES, reply, inlineReply);
      return prepared.composed;
    }, chatClipNames(""));
    followSentMessage();
    const messageId = addOptimistic(text);
    observeChatSendStatus(await sendTrackedChatMessage(tabId, messageId, text));
  }), [replies, tabId]);
  return { choiceHost, awaitingFirstRunChoice };
}
