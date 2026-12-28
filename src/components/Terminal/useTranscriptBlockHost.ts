import { messagesQuotePreview, type ClipMessage } from "@codeterm/chat-core";
import type { ChatBlockHost } from "@codeterm/chat-ui";
import { useMemo } from "react";
import { useLatestCallback } from "../../hooks/useLatestCallback";

export function useTranscriptBlockHost(base: ChatBlockHost, choice: ChatBlockHost["choice"], appEmbed: ChatBlockHost["appEmbed"], readOnly: boolean, clipFor: (id: string) => ClipMessage | null, questions: readonly { itemId: string; resolved?: unknown }[]): ChatBlockHost {
  const quotePreview = useLatestCallback((reference: string) => {
    const clip = clipFor(reference);
    return clip ? messagesQuotePreview([clip]) : undefined;
  }, []);
  const activeQuestionIds = useMemo(() => new Set(readOnly ? [] : questions.filter(item => !item.resolved).map(item => item.itemId)), [readOnly, questions]);
  return useMemo(() => ({ ...base, activeQuestionIds, choice: readOnly ? undefined : choice, appEmbed, quotePreview }), [base, activeQuestionIds, choice, readOnly, appEmbed, quotePreview]);
}
