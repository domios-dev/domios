import { useLayoutEffect, useMemo, useRef } from "react";
import type { ChoiceBlockHost, ChoiceBlockState } from "@codeterm/chat-ui";
import { choiceReplyText, ChoiceQuoteError, createChoiceBlockHost } from "../../lib/chatBlocks/choiceBlockHost";
import { createValueFeed } from "../../lib/chatBlocks/valueFeed";
import { sendTrackedChatMessage, type ChatSendStatus } from "./chatSendStatus";
import { replyNeedsInline, storeReplyQuote, type ComposerReply } from "./composerReply";
import { composeAttachmentDraft } from "./meshAttachmentHandoff";
import { composerAttachmentHandoff } from "./composerAttachmentHandoff";
import { EMPTY_CAPSULES } from "./composerCapsules";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { chatClipNames } from "./useChatMessageSelection";
import type { ProviderAttachmentCapabilities } from "../../lib/types";
import { bindChoiceReply, projectChoiceDelivery, rememberChoiceFailures, rememberChoicePreparationFailure } from "./choiceDeliveryState";
import type { DeliverySend } from "./chatDeliveryModel";
import { readChatSends } from "./chatSendStore";
import { t } from "../../i18n";
import { choiceInputsForMessages } from "./choiceTranscriptInputs";

interface ChoiceSendPath {
  messages: readonly NormalizedChatMessage[];
  sends?: readonly DeliverySend[];
  ready?: boolean;
  addOptimistic(content: string): string;
  followSentMessage(): void;
  observeChatSendStatus(status: ChatSendStatus): void;
  replyCapabilities?: ProviderAttachmentCapabilities;
}

/** This tab's choice service: a tap goes through the composer's own tracked send, as the user's reply. */
export function useTabChoiceHost(tabId: string, path: ChoiceSendPath): { choiceHost: ChoiceBlockHost; awaitingFirstRunChoice: boolean } {
  const replies = useMemo(() => createValueFeed<ReadonlyMap<string, ChoiceBlockState>>(new Map()), [tabId]);
  const pathRef = useRef(path);
  pathRef.current = path;
  const inputs = choiceInputsForMessages(path.messages);
  const computed = useMemo(() => projectChoiceDelivery(tabId, inputs, path.sends ?? [], path.ready), [tabId, inputs, path.sends, path.ready]);
  useLayoutEffect(() => { rememberChoiceFailures(computed.rememberedFailures); replies.set(computed.states); }, [replies, computed]);
  const choiceHost = useMemo(() => createChoiceBlockHost(replies, async (label, sourceId) => {
    const { addOptimistic, followSentMessage, observeChatSendStatus } = pathRef.current;
    const inlineReply = replyNeedsInline(pathRef.current.replyCapabilities);
    const question = pathRef.current.messages.find(message => message.id === sourceId);
    let messageId: string | undefined;
    const refresh = () => {
      const projection = projectChoiceDelivery(tabId, choiceInputsForMessages(pathRef.current.messages), readChatSends(tabId), pathRef.current.ready);
      rememberChoiceFailures(projection.rememberedFailures);
      replies.set(projection.states);
    };
    try {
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
      messageId = addOptimistic(text);
      if (question) bindChoiceReply(tabId, messageId, question, label);
      const status = await sendTrackedChatMessage(tabId, messageId, text);
      observeChatSendStatus(status);
      if (status.state === "failed") throw new Error(t("Not sent"));
    } catch (error) {
      if (!messageId && question) rememberChoicePreparationFailure(tabId, question, error instanceof ChoiceQuoteError);
      throw error;
    } finally { refresh(); }
  }), [replies, tabId]);
  return { choiceHost, awaitingFirstRunChoice: computed.awaitingFirstRunChoice };
}
