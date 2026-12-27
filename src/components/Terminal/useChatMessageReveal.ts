import { useLayoutEffect } from "react";
import { settleChatMessageReveal, useChatReveal } from "../../lib/chatMessageReveal";

export interface UseChatMessageRevealOptions {
  tabId: string;
  /** The transcript is visible and no longer loading, so an absent row is really absent. */
  ready: boolean;
  contentVersion: unknown;
  /** The result says whether the row exists; the callback acknowledges its completed placement. */
  revealMessage: (messageId: string, alignment?: "start" | "center", onSettled?: (available: boolean) => void) => boolean;
  prepareMessage?: (messageId: string) => boolean;
}

/** Settles a pending jump for this tab by exact message id; there is no text fallback. */
export function useChatMessageReveal({ tabId, ready, contentVersion, revealMessage, prepareMessage }: UseChatMessageRevealOptions): void {
  const request = useChatReveal();
  useLayoutEffect(() => {
    if (!request || request.outcome !== "pending" || request.tabId !== tabId || !ready) return;
    let current = true;
    const found = revealMessage(request.messageId, request.alignment, (available) => {
      if (current) settleChatMessageReveal(request.id, available ? "revealed" : "missing");
    });
    if (!found && !prepareMessage?.(request.messageId)) settleChatMessageReveal(request.id, "missing");
    return () => { current = false; };
  }, [request, tabId, ready, contentVersion, revealMessage, prepareMessage]);
}
