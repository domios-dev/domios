import { useEffect, useMemo, useState } from "react";
import { CommunicationRow } from "@codeterm/chat-ui";
import { clipMessage, type NormalizedChatMessage } from "@codeterm/chat-core";
import { t, tp } from "../../i18n";
import { ChatColumn } from "./ChatColumn";
import { ChatTranscriptRow, type ChatTranscriptRowContext } from "./ChatTranscriptRow";
import { deliveryPresentation, deliveryState, hostReceiptSegments, type DeliverySend } from "./chatDeliveryModel";
import { enrichSingleUserItem, type EnrichedChatEntry } from "./chatEnrichment";
import { canDismissSettledChatSend } from "./chatDeliveryModel";

export interface UndeliveredHistoryEntry { entry: EnrichedChatEntry; send: DeliverySend }
const cache = new WeakMap<DeliverySend, readonly UndeliveredHistoryEntry[]>();
export function undeliveredHistoryEntries(sends: readonly DeliverySend[]): readonly UndeliveredHistoryEntry[] {
  return sends.flatMap(send => {
    const previous = cache.get(send);
    if (previous) return [...previous];
    const message: NormalizedChatMessage = { id: send.status?.send_id ?? send.id, type: "user", content: send.status?.system_send?.content ?? send.content,
      sourceMessageId: send.status?.send_id ?? send.id, segments: hostReceiptSegments(send), timestamp: String(send.sentAtMs) };
    const entries = enrichSingleUserItem(message, { kind: "message", message }).map(entry => ({ entry, send }));
    cache.set(send, entries);
    return entries;
  });
}

export function useUndeliveredHistory(key: string, sends: readonly DeliverySend[] | undefined, rows: readonly EnrichedChatEntry[]) {
  const [disclosure, setDisclosure] = useState({ key, expanded: false });
  const expanded = disclosure.key === key && disclosure.expanded;
  const entries = useMemo(() => expanded && sends?.length ? undeliveredHistoryEntries(sends) : [], [expanded, sends]);
  const selectionRows = useMemo(() => entries.length ? [...rows, ...entries.map(value => value.entry)] : rows, [rows, entries]);
  useEffect(() => {
    if (!sends?.length) setDisclosure(previous => previous.expanded ? { ...previous, expanded: false } : previous);
  }, [sends?.length]);
  return { expanded, entries, selectionRows,
    toggle: () => setDisclosure(previous => ({ key, expanded: previous.key !== key || !previous.expanded })) };
}

export function UndeliveredHistory({ sends, context, expanded: controlled, onToggle, entries: indexed, selecting = false }: {
  sends: readonly DeliverySend[]; context: ChatTranscriptRowContext; expanded?: boolean; onToggle?: () => void;
  entries?: readonly UndeliveredHistoryEntry[]; selecting?: boolean;
}) {
  const [localExpanded, setExpanded] = useState(false);
  const expanded = controlled ?? localExpanded;
  const entries = useMemo(() => indexed ?? (expanded ? undeliveredHistoryEntries(sends) : []), [sends, expanded, indexed]);
  const rowContext = useMemo(() => {
    const clips = new Map(entries.map(({ entry }) => [entry.msg.id, clipMessage(entry.msg, undefined,
      { agent: context.agentName ?? "", formatTime: () => undefined })]));
    return { ...context, handlers: { ...context.handlers, clipFor: (id: string) => context.handlers.clipFor(id) ?? clips.get(id) ?? null } };
  }, [entries, context]);
  const count = tp("{count} message", "{count} messages", sends.length);
  const title = sends.every(send => deliveryState(send) === "failed") ? t("Not delivered")
    : sends.some(send => deliveryState(send) === "uncertain") ? t("Delivery unconfirmed; may have reached the agent")
      : sends.every(send => deliveryState(send) === "delivered") ? t("Delivered") : t("Messages");
  return <ChatColumn data-testid="chat-unresolved-sends">
    <CommunicationRow name={title} label={`${title} · ${count}`} preview={count} expanded={expanded}
      menu={[{ label: t("Remove all"), onSelect: () => {
        for (const send of sends) {
          if (canDismissSettledChatSend(send) || (!send.dismissed && deliveryState(send) === "delivered")) context.deleteSend(send.id);
        }
      } }]}
      onToggle={onToggle ?? (() => setExpanded(value => !value))}>
      {entries.map(({ entry, send }) => <ChatTranscriptRow key={JSON.stringify([send.id, entry.msg.id])}
        entry={entry} reports={[]} asks={[]} deliverySend={send} deliveryView={deliveryPresentation(send)} historyOutcome
        selected={context.handlers.selectedFor(entry.msg.id)} joinNext={context.handlers.joinNextFor(entry.msg.id)}
        selecting={selecting} cursor={context.handlers.cursorFor(entry.msg.id)} streaming={false}
        latestFailedToolCall={false} forkable={false} revertible={false} context={rowContext} />)}
    </CommunicationRow>
  </ChatColumn>;
}
