import { useEffect, useReducer } from "react";
import { nextUnconfirmedGraceEnd, type DeliverySend } from "./chatDeliveryModel";

/** The clock a delivery view renders with; it redraws when a live unconfirmed send's grace ends. A timer that
    fires early (clock skew) redraws, finds the grace still open and arms again, so no end is ever skipped. */
export function useUnconfirmedGraceNow(sends: readonly DeliverySend[]): number {
  const [tick, redraw] = useReducer((count: number) => count + 1, 0);
  const nowMs = Date.now();
  const graceEnd = nextUnconfirmedGraceEnd(sends, nowMs);
  useEffect(() => {
    if (graceEnd === null) return;
    const timer = setTimeout(redraw, Math.max(0, graceEnd - Date.now()));
    return () => clearTimeout(timer);
  }, [graceEnd, tick]);
  return nowMs;
}
