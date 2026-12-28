import { parseDsBlocks, type NormalizedChatMessage } from "@codeterm/chat-core";
import { useContext, useMemo } from "react";
import { useChatBlockHost } from "../blocks/ChatBlockHost";
import { DsRenderContext } from "../blocks/DsRenderContext";
import { useLiveBinding } from "../blocks/liveBinding";

export function useCommunicationNeedsAnswer(message: NormalizedChatMessage, text: string): { needsAnswer: boolean; error?: string } {
  const host = useChatBlockHost();
  const scope = useContext(DsRenderContext);
  const segments = useMemo(() => parseDsBlocks(text, { id: `communication:${message.id}`, trusted: scope.trusted && !scope.proseOnly }), [text, message.id, scope.trusted, scope.proseOnly]);
  const hasChoice = useMemo(() => segments.some(segment => segment.type === "block" && segment.block.kind === "choice"), [segments]);
  const choice = useLiveBinding(hasChoice ? host.choice?.binding : undefined, message.id, null);
  const interactive = message.interactive?.some(question => host.activeQuestionIds === undefined
    || host.activeQuestionIds.has(question.toolUseId) || host.activeQuestionIds.has(message.toolId ?? message.id));
  return { needsAnswer: Boolean(interactive || (hasChoice && choice && !choice.reply?.trim())), error: choice?.error };
}
