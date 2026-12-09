import { useEffect, useReducer } from "react";
import { nextUnconfirmedGraceEnd, type DeliverySend } from "./chatDeliveryModel";

/** The clock a delivery view renders with; it redraws once when a live unconfirmed send's grace ends. */
export function useUnconfirmedGraceNow(sends: readonly DeliverySend[]): number {
  const [, redraw] = useReducer((tick: number) => tick + 1, 0);
  const nowMs = Date.now();
  const graceEnd = nextUnconfirmedGraceEnd(sends, nowMs);
  useEffect(() => {
    if (graceEnd === null) return;
    const timer = setTimeout(redraw, Math.max(0, graceEnd - Date.now()));
    return () => clearTimeout(timer);
  }, [graceEnd]);
  return nowMs;
}
