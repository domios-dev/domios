import { t, type DsSegment, type NormalizedChatMessage } from "@codeterm/chat-core";
import { useMemo } from "react";
import { useChatBlockHost } from "../blocks/ChatBlockHost";
import { useChoiceBinding, type ChoiceBindingSnapshot } from "../blocks/choiceBinding";
import { choiceOutcome } from "../blocks/choiceBlockModel";
import type { MessageMarkerState } from "../MessageMarker";

export function useCommunicationNeedsAnswer(message: NormalizedChatMessage, segments: readonly DsSegment[]): { needsAnswer: boolean; error?: string; reason?: string; marker?: MessageMarkerState; choiceBinding: ChoiceBindingSnapshot } {
  const host = useChatBlockHost();
  const choiceBlock = useMemo(() => segments.find(segment => segment.type === "block" && segment.block.kind === "choice"), [segments]);
  const options = choiceBlock?.type === "block" && choiceBlock.block.kind === "choice" ? choiceBlock.block.options : undefined;
  const source = options ? host.choice?.binding : undefined;
  const choice = useChoiceBinding(source, message.id);
  const choiceBinding = useMemo(() => ({ source, messageId: message.id, state: choice }), [source, message.id, choice]);
  const outcome = options ? choiceOutcome(options, choice, null) : null;
  const interactive = message.interactive?.some(question => host.activeQuestionIds === undefined
    || host.activeQuestionIds.has(question.toolUseId) || host.activeQuestionIds.has(message.toolId ?? message.id));
  const needsAnswer = Boolean(interactive || outcome?.kind === "open");
  const error = choice?.error;
  const reason = choice?.notice ?? (outcome?.kind === "unavailable" ? t("These answers can be sent only from the chat they were asked in.")
    : outcome?.kind === "answered" ? t("You replied in the chat instead.")
      : outcome?.kind === "chosen" ? t("You replied “{label}”.", { label: outcome.label }) : undefined);
  const label = [needsAnswer ? t("Needs your answer") : undefined, error, reason].filter(Boolean).join(" · ");
  const marker = useMemo<MessageMarkerState | undefined>(() => needsAnswer || error || reason ? {
    state: error ? "failed" : outcome?.kind === "uncertain" ? "uncertain" : outcome?.kind === "sending" ? "waiting" : needsAnswer ? "question" : undefined,
    label,
  } : undefined, [needsAnswer, error, reason, label, outcome?.kind]);
  return { needsAnswer, error, reason, marker, choiceBinding };
}
