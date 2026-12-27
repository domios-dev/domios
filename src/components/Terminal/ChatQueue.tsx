import { useEffect, useMemo, useRef, useState } from "react";
import { ChatDaySeparator } from "@codeterm/chat-ui";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { deliveryPresentation, deliverySendForRow, waitsOnHost, type DeliverySend, type HostSendLedger } from "./chatDeliveryModel";
import { t, tp } from "../../i18n";

/** The tail of messages still waiting for the agent: the next one to go shows, the rest fold under "N more". */
export interface ChatQueueHead {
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

/** The line over the queue; the same separator the transcript uses between days. */
export function ChatQueueDivider({ count }: { count: number }) {
  const label = count > 1 ? t("Queued · {count}", { count }) : t("Queued");
  return (
    <div data-testid="chat-queue-divider" className="ct-chat-queue-divider">
      <ChatDaySeparator label={label}>
        {t("Queued")}{count > 1 && <> · <RollingCount value={count} /></>}
      </ChatDaySeparator>
    </div>
  );
}

/** The quiet link at the bottom of the queue that opens or folds the rest. */
export function ChatQueueMore({ hidden, open, onToggle }: { hidden: number; open: boolean; onToggle: () => void }) {
  if (hidden < 1) return null;
  return (
    <button
      type="button"
      data-testid="chat-queue-more"
      aria-expanded={open}
      onClick={onToggle}
      className="ct-chat-queue-more"
    >
      {open
        ? tp("Fold {count} queued", "Fold {count} queued", hidden)
        : tp("{count} more queued", "{count} more queued", hidden)}
    </button>
  );
}
