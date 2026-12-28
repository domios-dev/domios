import type { DeliveryState } from "./chatDeliveryModel";
import { providerLimitLabel } from "./providerLimitLabel";

export function queueLimitReason(reasons: readonly (string | null | undefined)[]): string | undefined {
  const reason = reasons.find(value => value?.startsWith("provider_limit_until:"));
  if (!reason) return undefined;
  const until = Number(reason.slice("provider_limit_until:".length));
  return Number.isFinite(until) ? providerLimitLabel(until) : undefined;
}

export function showSendingForDelivery(state: DeliveryState, excluded: boolean, matchedRow: boolean, pendingReason?: string | null): boolean {
  return !excluded && (state === "sending" || (state === "written" && !matchedRow)
    || (state === "queued" && pendingReason !== "active_turn_hold" && pendingReason !== "stopped_by_person"
      && pendingReason !== "stopped_by_agent" && !pendingReason?.startsWith("provider_limit_until:")));
}
