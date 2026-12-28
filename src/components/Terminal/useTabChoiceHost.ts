import { useLayoutEffect, useMemo, useRef } from "react";
import type { ChoiceBlockHost } from "@codeterm/chat-ui";
import { choiceRepliesByMessage, choiceReplyText, createChoiceBlockHost, hasUnansweredFirstRunChoice } from "../../lib/chatBlocks/choiceBlockHost";
import { createValueFeed } from "../../lib/chatBlocks/valueFeed";
import { sendTrackedChatMessage, type ChatSendStatus } from "./chatSendStatus";
import { replyMarker, storeReplyQuote } from "./composerReply";
import type { MessageSegment, NormalizedChatMessage } from "@codeterm/chat-core";
import { chatClipNames } from "./useChatMessageSelection";

interface ChoiceSendPath {
  messages: readonly { id: string; type: string; content: string; inboundKind?: string; sourceMessageId?: string; fromLabel?: string; segments?: MessageSegment[]; timestamp?: NormalizedChatMessage["timestamp"] }[];
  addOptimistic(content: string): string;
  followSentMessage(): void;
  observeChatSendStatus(status: ChatSendStatus): void;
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
    const text = await choiceReplyText(pathRef.current.messages, sourceId, label, async request => replyMarker(await storeReplyQuote(request)), chatClipNames(""));
    followSentMessage();
    const messageId = addOptimistic(text);
    observeChatSendStatus(await sendTrackedChatMessage(tabId, messageId, text));
  }), [replies, tabId]);
  return { choiceHost, awaitingFirstRunChoice };
}
