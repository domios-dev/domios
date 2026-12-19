import { captureChatAnchor, chatAnchorIdentities, resolveChatAnchorTop, resolveChatPrependAnchorTop, type ChatAnchorGeometry, type ChatContentAnchor } from "./chatAnchorModel";
export type { ChatContentAnchor } from "./chatAnchorModel";

function renderedRows(el: HTMLElement): ChatAnchorGeometry[] {
  const rows = Array.from(el.querySelectorAll<HTMLElement>("[data-message-id]"));
  const identities = chatAnchorIdentities(rows.map((row) => ({ id: row.dataset.messageId ?? "", sourceMessageId: row.dataset.sourceMessageId })));
  const origin = el.getBoundingClientRect().top - el.scrollTop;
  return rows.map((row, index) => {
    const rect = (row.closest<HTMLElement>("[data-chat-window-row]") ?? row).getBoundingClientRect();
    return { ...identities[index],
      ordinal: row.dataset.sourceMessageOrdinal == null ? identities[index].ordinal : Number(row.dataset.sourceMessageOrdinal),
      top: rect.top - origin, height: rect.height, contentTop: row.getBoundingClientRect().top - origin };
  });
}

export function captureChatContentAnchor(el: HTMLElement): ChatContentAnchor | null {
  const rows = renderedRows(el);
  const anchor = captureChatAnchor(rows, el.scrollTop);
  const below = anchor?.id === rows[0]?.id ? captureChatAnchor(rows.slice(1), el.scrollTop) : null;
  return anchor && below ? { ...anchor, below } : anchor;
}

export function chatScrollTopForAnchor(el: HTMLElement, anchor: ChatContentAnchor, prepend = false): number | null {
  const rows = renderedRows(el);
  return prepend ? resolveChatPrependAnchorTop(rows, anchor) : resolveChatAnchorTop(rows, anchor);
}
