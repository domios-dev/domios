import type { NormalizedChatMessage, TimelineItem } from "@codeterm/chat-core";
import { isRenderableChatRow } from "@codeterm/chat-ui/renderability";
import { collapseRuntimeFailureRows } from "@codeterm/chat-ui/runtimeFailureCollapse";

export interface ChatWindowRowSource {
  msg: NormalizedChatMessage;
  item?: TimelineItem;
}

export { collapseRuntimeFailureRows };

export function hasChatWindowRow(message: NormalizedChatMessage): boolean {
  return isRenderableChatRow(message);
}

export function chatWindowRows<T extends ChatWindowRowSource>(rows: readonly T[]): T[] {
  const renderable = rows.every(({ msg }) => hasChatWindowRow(msg))
    ? rows
    : rows.filter(({ msg }) => hasChatWindowRow(msg));
  return collapseRuntimeFailureRows(renderable);
}
