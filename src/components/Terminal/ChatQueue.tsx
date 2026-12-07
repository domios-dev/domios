import { ChatDaySeparator } from "@codeterm/chat-ui";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { deliveryPresentation, deliverySendForRow, type DeliverySend } from "./chatDeliveryModel";

/** The tail of messages still waiting for the agent: the next one to go shows, the rest fold under "N more". */
export interface ChatQueueHead {
  count: number;
  open: boolean;
  onToggle: () => void;
}

/** Rows whose message has not reached the agent yet, oldest (next to be delivered) first. */
export function queuedRowIds(
  rows: readonly { msg: NormalizedChatMessage }[],
  sends: readonly DeliverySend[],
  claimedSendIds: readonly string[],
): string[] {
  if (!sends.length) return [];
  const ids: string[] = [];
  for (const { msg } of rows) {
    const send = deliverySendForRow(sends, msg);
    if (send && deliveryPresentation(send, Boolean(send.status && claimedSendIds.includes(send.status.send_id))) === "queued") ids.push(msg.id);
  }
  return ids;
}

/** A count that rolls in when it changes, so a message joining the queue is noticed without the line blinking. */
function RollingCount({ value }: { value: number }) {
  return <span key={value} className="ct-chat-queue-count">{value}</span>;
}

/** The line over the queue; the same separator the transcript uses between days. */
export function ChatQueueDivider({ count }: { count: number }) {
  return (
    <div data-testid="chat-queue-divider" className="ct-chat-queue-divider">
      <ChatDaySeparator label={count > 1 ? `Queued · ${count}` : "Queued"}>
        Queued{count > 1 && <> · <RollingCount value={count} /></>}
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
      {open ? <>Fold {hidden} queued</> : <><RollingCount value={hidden} /> more queued</>}
    </button>
  );
}
