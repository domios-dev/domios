import type { DeliveryState } from "./chatDeliveryModel";

export function deliveryReasonBelow(state: DeliveryState, reason?: string | null, queuedBehindTurn = false): boolean {
  return (state === "queued" && (Boolean(reason?.startsWith("provider_limit_until:")) || reason === "sending_after_stop" || queuedBehindTurn))
    || (state === "written" && reason === "queued_in_turn" && queuedBehindTurn);
}

export function showSendingForDelivery(state: DeliveryState, excluded: boolean, matchedRow: boolean): boolean {
  return !excluded && (state === "sending" || (state === "written" && !matchedRow));
}
