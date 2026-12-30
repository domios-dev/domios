import type { ChatRevealObserver } from "../../lib/chatMessageReveal";
import { useLayoutEffect, useReducer, useRef } from "react";
import { settleChatMessageReveal, useChatReveal } from "../../lib/chatMessageReveal";

export interface UseChatMessageRevealOptions {
  tabId: string;
  epoch?: string | null;
  active?: boolean;
  gestureOwned?: boolean;
  /** The transcript is visible and no longer loading, so an absent row is really absent. */
  ready: boolean;
  contentVersion: unknown;
  /** The result says whether the row exists; the callback acknowledges its completed placement. */
  revealMessage: (messageId: string, alignment?: "start" | "center", observer?: ChatRevealObserver) => boolean;
  prepareMessage?: (messageId: string, epoch?: string | null, signal?: AbortSignal) => boolean | Promise<boolean>;
}

/** Settles a pending jump for this tab by exact message id; there is no text fallback. */
export function useChatMessageReveal({ tabId, epoch, active = true, gestureOwned = false, ready, contentVersion, revealMessage, prepareMessage }: UseChatMessageRevealOptions): void {
  const request = useChatReveal();
  const target = useRef<{ id: number; epoch: string | null | undefined; gestureOwned: boolean } | null>(null);
  const preparation = useRef<{ id: number; epoch: string | null | undefined; controller: AbortController } | null>(null);
  const [preparedRevision, prepared] = useReducer(value => value + 1, 0);
  useLayoutEffect(() => () => {
    preparation.current?.controller.abort(); preparation.current = null;
  }, [request?.id, request?.outcome, request?.tabId, tabId, epoch, active]);
  useLayoutEffect(() => {
    if (!request || request.outcome !== "pending" || request.tabId !== tabId) return;
    if (!active) {
      if (target.current?.id === request.id) settleChatMessageReveal(request.id, "cancelled");
      return;
    }
    if (target.current?.id !== request.id) target.current = { id: request.id, epoch, gestureOwned };
    else {
      const cancelled = gestureOwned && !target.current.gestureOwned;
      target.current.gestureOwned = gestureOwned;
      if (cancelled) {
        preparation.current?.controller.abort(); preparation.current = null;
        settleChatMessageReveal(request.id, "cancelled"); return;
      }
    }
    if (!ready) return;
    if (target.current.epoch != null && target.current.epoch !== epoch) { settleChatMessageReveal(request.id, "missing"); return; }
    let current = true;
    let cancel = () => {};
    const found = revealMessage(request.messageId, request.alignment, {
      onSettled: available => { if (current) settleChatMessageReveal(request.id, available ? "revealed" : "missing"); },
      onCancelled: () => { if (current) settleChatMessageReveal(request.id, "cancelled"); },
      onPending: handle => { cancel = handle; },
    });
    if (!found && preparation.current == null) {
      const owned = { id: request.id, epoch: target.current.epoch, controller: new AbortController() };
      preparation.current = owned;
      const owns = () => preparation.current === owned && !owned.controller.signal.aborted;
      try {
        const result = prepareMessage?.(request.messageId, owned.epoch, owned.controller.signal);
        if (typeof result === "boolean" || result == null) {
          if (!result) settleChatMessageReveal(request.id, "missing");
        } else void result.then(available => {
          if (!owns()) return;
          if (!available) settleChatMessageReveal(request.id, "missing");
          else prepared();
        }).catch(() => { if (owns()) settleChatMessageReveal(request.id, "cancelled"); });
      } catch { settleChatMessageReveal(request.id, "cancelled"); }
    }
    return () => { current = false; cancel(); };
  }, [request, tabId, epoch, active, gestureOwned, ready, contentVersion, revealMessage, prepareMessage, preparedRevision]);
}
