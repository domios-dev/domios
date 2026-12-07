import { useEffect, useRef } from "react";
import type { TabActivity } from "../../lib/tabActivity";
import type { DeliverySend } from "./chatDeliveryModel";
import { readChatSends, useChatSendSnapshot } from "./chatSendStore";

/** A system send (a report, a routed message) is still held in the composer queue. */
export function hasHeldSystemSend(sends: readonly DeliverySend[]): boolean {
  return sends.some((send) => Boolean(send.status?.system_send) && send.status?.state === "held" && !send.dismissed);
}

/** The turn just ended and a system send is still held: read the authoritative status once, so a send the
    daemon already delivered or dropped leaves the queue now rather than on the next tab switch. */
export function shouldReconcileOnTurnEnd(
  previous: TabActivity["kind"] | undefined,
  next: TabActivity["kind"],
  sends: readonly DeliverySend[],
): boolean {
  return previous === "working" && next !== "working" && next !== "starting" && hasHeldSystemSend(sends);
}

export function useIdleHeldSendReconcile(tabId: string | null, kind: TabActivity["kind"] | undefined, reconcile: () => void): void {
  const previous = useRef<TabActivity["kind"] | undefined>(undefined);
  const reconciledAfterHydration = useRef<string | null>(null);
  const snapshot = useChatSendSnapshot(tabId ?? "");
  const hydratedHeld = Boolean(tabId) && snapshot.hydration === "ready" && hasHeldSystemSend(snapshot.sends);
  useEffect(() => {
    if (!tabId) {
      reconciledAfterHydration.current = null;
      return;
    }
    if (hydratedHeld && reconciledAfterHydration.current !== tabId) {
      reconciledAfterHydration.current = tabId;
      reconcile();
    }
  }, [hydratedHeld, reconcile, tabId]);
  useEffect(() => {
    const was = previous.current;
    previous.current = kind;
    if (tabId && kind && shouldReconcileOnTurnEnd(was, kind, readChatSends(tabId))) reconcile();
  }, [kind, reconcile, tabId]);
}
