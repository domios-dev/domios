import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { isOwnerTurnStop } from "@codeterm/chat-ui";
import type { DeliverySend } from "./chatDeliveryModel";
import { hostReceiptsForRow } from "./hostReceiptIdentity";

function stopReason(msg: NormalizedChatMessage): string | undefined {
  const input = msg.toolInput as { stopReason?: unknown } | undefined;
  return typeof input?.stopReason === "string" ? input.stopReason : undefined;
}

/** How many queued messages each owner Stop let through: Stop ends the turn, and messages waiting behind it go to
 *  the agent at once. Counted from the user rows right after the stop that were sent before it; a message typed
 *  after the stop ends the run. Keyed by the stop row's id. */
export function queuedReleasedByStop(rows: readonly { msg: NormalizedChatMessage }[], sends: readonly DeliverySend[]): Map<string, number> {
  const released = new Map<string, number>();
  if (!sends.length) return released;
  rows.forEach(({ msg }, index) => {
    if (msg.type !== "system" || msg.systemSubtype !== "turn_stop_reason" || !isOwnerTurnStop(msg.content, stopReason(msg))) return;
    const stoppedAt = msg.timestamp ? Date.parse(msg.timestamp) : NaN;
    if (!Number.isFinite(stoppedAt)) return;
    let count = 0;
    const seen = new Set<string>();
    for (const { msg: next } of rows.slice(index + 1)) {
      if (next.type === "system") continue;
      if (next.type !== "user") break;
      const claims = hostReceiptsForRow(sends, next);
      if (!claims.length) break;
      for (const send of claims) if (send.sentAtMs < stoppedAt && !seen.has(send.id)) { seen.add(send.id); count += 1; }
      if (claims.some(send => send.sentAtMs >= stoppedAt)) break;
    }
    if (count) released.set(msg.id, count);
  });
  return released;
}
