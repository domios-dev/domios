import { messagesQuotePreview, type ClipMessage } from "@codeterm/chat-core";
import type { ChatBlockHost } from "@codeterm/chat-ui";
import { useMemo } from "react";
import { useLatestCallback } from "../../hooks/useLatestCallback";

export function useTranscriptBlockHost(base: ChatBlockHost, choice: ChatBlockHost["choice"], appEmbed: ChatBlockHost["appEmbed"], readOnly: boolean, clipFor: (id: string) => ClipMessage | null): ChatBlockHost {
  const quotePreview = useLatestCallback((reference: string) => {
    const clip = clipFor(reference);
    return clip ? messagesQuotePreview([clip]) : undefined;
  }, []);
  return useMemo(() => ({ ...base, choice: readOnly ? undefined : choice, appEmbed, quotePreview }), [base, choice, readOnly, appEmbed, quotePreview]);
}
