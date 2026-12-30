import { captureChatAnchor, chatAnchorIdentities, resolveChatAnchorTop, resolveChatPrependAnchorTop, type ChatAnchorGeometry, type ChatContentAnchor } from "./chatAnchorModel";
export type { ChatContentAnchor } from "./chatAnchorModel";

function renderedRows(el: HTMLElement): ChatAnchorGeometry[] {
  const rows = Array.from(el.querySelectorAll<HTMLElement>("[data-message-id]"));
  const identities = chatAnchorIdentities(rows.map((row) => ({ id: row.dataset.messageId ?? "", sourceMessageId: row.dataset.sourceMessageId, presentationKey: row.dataset.presentationKey })));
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
  const scrollTop = el.scrollTop;
  const viewportHeight = el.clientHeight;
  const visible = viewportHeight > 0
    ? rows.find((row) => (row.height ?? 0) > 0 && row.top >= scrollTop && row.top < scrollTop + viewportHeight)
    : undefined;
  const anchor = visible
    ? { id: visible.id, key: visible.key, ordinal: visible.ordinal, offset: (visible.contentTop ?? visible.top) - scrollTop }
    : captureChatAnchor(rows, scrollTop);
  const below = anchor?.id === rows[0]?.id ? captureChatAnchor(rows.slice(1), scrollTop) : null;
  return anchor && below ? { ...anchor, below } : anchor;
}

export function chatScrollTopForAnchor(el: HTMLElement, anchor: ChatContentAnchor, prepend = false): number | null {
  const rows = renderedRows(el);
  return prepend ? resolveChatPrependAnchorTop(rows, anchor) : resolveChatAnchorTop(rows, anchor);
}
