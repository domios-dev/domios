import { useMemo, useState } from "react";
import { CommunicationRow } from "@codeterm/chat-ui";
import { clipMessage, type NormalizedChatMessage } from "@codeterm/chat-core";
import { t, tp } from "../../i18n";
import { ChatColumn } from "./ChatColumn";
import { ChatTranscriptRow, type ChatTranscriptRowContext } from "./ChatTranscriptRow";
import { deliveryPresentation, deliveryState, type DeliverySend } from "./chatDeliveryModel";
import { enrichSingleUserItem } from "./chatEnrichment";

export function UndeliveredHistory({ sends, context }: { sends: readonly DeliverySend[]; context: ChatTranscriptRowContext }) {
  const [expanded, setExpanded] = useState(false);
  const entries = useMemo(() => expanded ? sends.flatMap(send => {
    const message: NormalizedChatMessage = { id: send.status?.send_id ?? send.id, type: "user", content: send.content,
      sourceMessageId: send.status?.send_id ?? send.id, segments: send.segments, timestamp: String(send.sentAtMs) };
    return enrichSingleUserItem(message, { kind: "message", message }).map(entry => ({ entry, send }));
  }) : [], [sends, expanded]);
  const rowContext = useMemo(() => {
    const clips = new Map(entries.map(({ entry }) => [entry.msg.id, clipMessage(entry.msg, undefined,
      { agent: context.agentName ?? "", formatTime: () => undefined })]));
    return { ...context, handlers: { ...context.handlers, clipFor: (id: string) => clips.get(id) ?? context.handlers.clipFor(id) } };
  }, [entries, context]);
  const count = tp("{count} message", "{count} messages", sends.length);
  const title = sends.every(send => deliveryState(send) === "failed")
    ? t("Not delivered") : t("Delivery unconfirmed; may have reached the agent");
  return <ChatColumn data-testid="chat-unresolved-sends">
    <CommunicationRow name={title} label={`${title} · ${count}`} preview={count} expanded={expanded}
      onToggle={() => setExpanded(value => !value)}>
      {entries.map(({ entry, send }) => <ChatTranscriptRow key={JSON.stringify([send.id, entry.msg.id])}
        entry={entry} reports={[]} asks={[]} deliverySend={send} deliveryView={deliveryPresentation(send)}
        selected={false} joinNext={false} selecting={false} cursor={false} streaming={false}
        latestFailedToolCall={false} forkable={false} revertible={false} context={rowContext} />)}
    </CommunicationRow>
  </ChatColumn>;
}
