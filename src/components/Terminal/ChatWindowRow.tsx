import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { createContext, useContext, type ReactNode } from "react";
export const NestedChatRows = createContext(false);
import { hasChatWindowRow } from "./chatWindowRowsModel";

export function ChatWindowRow({ message, children, liveActivityLabel }: {
  message: NormalizedChatMessage;
  children: ReactNode;
  liveActivityLabel?: string;
}) {
  const nested = useContext(NestedChatRows);
  if (!hasChatWindowRow(message)) return null;
  return <div
    data-chat-window-row={nested ? undefined : message.id}
    data-testid={liveActivityLabel ? "chat-live-operation" : undefined}
    role={liveActivityLabel ? "status" : undefined}
    aria-live={liveActivityLabel ? "polite" : undefined}
    aria-atomic={liveActivityLabel ? false : undefined}
    aria-label={liveActivityLabel}
    style={{ display: "flow-root" }}
  >{children}</div>;
}
