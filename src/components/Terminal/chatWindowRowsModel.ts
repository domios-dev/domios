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

/** A retry is over once the agent shows anything after it, also when its provider never said so. */
function endedRetries(rows: readonly ChatWindowRowSource[]): Set<ChatWindowRowSource> {
  const ended = new Set<ChatWindowRowSource>();
  let continued = false;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]!;
    if (!hasChatWindowRow(row.msg)) continue;
    if (row.msg.systemSubtype === "provider_retry") {
      if (continued) ended.add(row);
    } else if (row.msg.type !== "user") {
      continued = true;
    }
  }
  return ended;
}

export function chatWindowRows<T extends ChatWindowRowSource>(rows: readonly T[]): T[] {
  const ended = endedRetries(rows);
  const shown = (row: T) => hasChatWindowRow(row.msg) && !ended.has(row);
  const renderable = rows.every(shown) ? rows : rows.filter(shown);
  return collapseRuntimeFailureRows(renderable);
}
