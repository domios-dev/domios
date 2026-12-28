import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronRight, Clock3 } from "lucide-react";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { deliveryPresentation, deliverySendForRow, waitsOnHost, type DeliverySend, type HostSendLedger } from "./chatDeliveryModel";
import { t, tp } from "../../i18n";

export interface ChatQueueHead {
  reason?: string;
  count: number;
  open: boolean;
  onToggle: () => void;
}

/** How long a message must wait before it shows as queued. A send the agent takes within this (held for a few
 *  milliseconds while the runtime gets ready) never flashes a queue line. */
export const QUEUE_SETTLE_MS = 400;

/** The queue as drawn: only messages that have waited at least `delayMs`. Messages already waiting when the
 *  transcript opened count at once. Re-renders when the next one settles. */
export function useSettledQueue(queue: readonly string[], delayMs = QUEUE_SETTLE_MS, now: () => number = Date.now): string[] {
  const since = useRef<Map<string, number> | null>(null);
  const [, settle] = useState(0);
  const at = now();
  if (since.current === null) since.current = new Map(queue.map((id) => [id, -Infinity] as const));
  const joined = since.current;
  for (const id of [...joined.keys()]) if (!queue.includes(id)) joined.delete(id);
  for (const id of queue) if (!joined.has(id)) joined.set(id, at);
  const settled = queue.filter((id) => at - joined.get(id)! >= delayMs);
  const nextIn = Math.min(...queue.filter((id) => at - joined.get(id)! < delayMs).map((id) => delayMs - (at - joined.get(id)!)));
  useEffect(() => {
    if (!Number.isFinite(nextIn)) return;
    const timer = setTimeout(() => settle((n) => n + 1), Math.max(0, nextIn) + 1);
    return () => clearTimeout(timer);
  }, [nextIn, queue]);
  const key = settled.join(" ");
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => settled, [key]);
}

/** Rows whose message has not reached the agent yet, oldest (next to be delivered) first. */
export function queuedRowIds(
  rows: readonly { msg: NormalizedChatMessage }[],
  sends: readonly DeliverySend[],
  claimedSendIds: readonly string[],
  ledger?: HostSendLedger,
): string[] {
  if (!sends.length) return [];
  const ids: string[] = [];
  for (const { msg } of rows) {
    const send = deliverySendForRow(sends, msg);
    if (send && waitsOnHost(send, ledger) && deliveryPresentation(send, Boolean(send.status && claimedSendIds.includes(send.status.send_id))) === "queued") ids.push(msg.id);
  }
  return ids;
}

/** A count that rolls in when it changes, so a message joining the queue is noticed without the line blinking. */
function RollingCount({ value }: { value: number }) {
  return <span key={value} className="ct-chat-queue-count">{value}</span>;
}

export function QueueLabel({ count }: { count: number }) {
  return <><Clock3 size={16} className="ct-chat-queue-clock" aria-hidden="true" /><span>{t("Queued")} · <RollingCount value={count} /></span></>;
}

export function ChatQueueDivider({ count, open = false, onToggle, tray, reason }: { count: number; open?: boolean; onToggle?: () => void; tray?: ReactNode; reason?: string }) {
  const label = t("Queued · {count}", { count });
  const foldLabel = open ? tp("Fold {count} queued", "Fold {count} queued", count - 1) : tp("{count} more queued", "{count} more queued", count - 1);
  return <div data-testid="chat-queue-divider" className="ct-chat-queue-divider flex-wrap" role="group" aria-label={label}>
    {tray ?? <span role="status" className="ct-chat-queue-toggle"><QueueLabel count={count} /></span>}
    {reason && <span className="min-w-0 text-xs text-[var(--ct-muted-fg)]">· {reason}</span>}
    {count > 1 && onToggle && <button type="button" data-testid="chat-queue-toggle" className="ct-chat-queue-fold"
      aria-label={foldLabel} aria-expanded={open} onClick={onToggle}>
      <ChevronRight size={14} aria-hidden="true" className={open ? "rotate-90" : undefined} />
    </button>}
  </div>;
}
