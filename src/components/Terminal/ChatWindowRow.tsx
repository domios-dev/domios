import type { NormalizedChatMessage } from "@codeterm/chat-core";
import type { ReactNode } from "react";
import { hasChatWindowRow } from "./chatWindowRowsModel";

export function ChatWindowRow({ message, children, liveActivityLabel, waitingRunStart, waitingRunEnd, waitingRow }: {
  message: NormalizedChatMessage;
  children: ReactNode;
  liveActivityLabel?: string;
  waitingRunStart?: boolean;
  waitingRunEnd?: boolean;
  waitingRow?: boolean;
}) {
  if (!hasChatWindowRow(message)) return null;
  return <div
    data-chat-window-row={message.id}
    data-waiting-row={waitingRow || undefined}
    data-waiting-run-start={waitingRunStart || undefined}
    data-waiting-run-end={waitingRunEnd || undefined}
    data-testid={liveActivityLabel ? "chat-live-operation" : undefined}
    role={liveActivityLabel ? "status" : undefined}
    aria-live={liveActivityLabel ? "polite" : undefined}
    aria-atomic={liveActivityLabel ? false : undefined}
    aria-label={liveActivityLabel}
    style={{ display: "flow-root" }}
  >{children}</div>;
}
