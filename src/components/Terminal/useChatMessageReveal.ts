import type { ChatRevealObserver } from "../../lib/chatMessageReveal";
import { useLayoutEffect, useRef } from "react";
import { settleChatMessageReveal, useChatReveal } from "../../lib/chatMessageReveal";

export interface UseChatMessageRevealOptions {
  tabId: string;
  epoch?: string | null;
  /** The transcript is visible and no longer loading, so an absent row is really absent. */
  ready: boolean;
  contentVersion: unknown;
  /** The result says whether the row exists; the callback acknowledges its completed placement. */
  revealMessage: (messageId: string, alignment?: "start" | "center", observer?: ChatRevealObserver) => boolean;
  prepareMessage?: (messageId: string, epoch?: string | null) => boolean | Promise<boolean>;
}

/** Settles a pending jump for this tab by exact message id; there is no text fallback. */
export function useChatMessageReveal({ tabId, epoch, ready, contentVersion, revealMessage, prepareMessage }: UseChatMessageRevealOptions): void {
  const request = useChatReveal();
  const target = useRef<{ id: number; epoch: string | null | undefined } | null>(null);
  useLayoutEffect(() => {
    if (!request || request.outcome !== "pending" || request.tabId !== tabId || !ready) return;
    if (target.current?.id !== request.id) target.current = { id: request.id, epoch };
    if (target.current.epoch != null && target.current.epoch !== epoch) { settleChatMessageReveal(request.id, "missing"); return; }
    let current = true;
    let cancel = () => {};
    const found = revealMessage(request.messageId, request.alignment, {
      onSettled: available => { if (current) settleChatMessageReveal(request.id, available ? "revealed" : "missing"); },
      onCancelled: () => { if (current) settleChatMessageReveal(request.id, "cancelled"); },
      onPending: handle => { cancel = handle; },
    });
    if (!found) {
      try {
        const prepared = prepareMessage?.(request.messageId, target.current.epoch);
        if (typeof prepared === "boolean" || prepared == null) {
          if (!prepared) settleChatMessageReveal(request.id, "missing");
        } else void prepared.then(available => {
          if (current && !available) settleChatMessageReveal(request.id, "missing");
        }).catch(() => { if (current) settleChatMessageReveal(request.id, "cancelled"); });
      } catch { settleChatMessageReveal(request.id, "cancelled"); }
    }
    return () => { current = false; cancel(); };
  }, [request, tabId, epoch, ready, contentVersion, revealMessage, prepareMessage]);
}
