import type { ReactNode } from "react";
import type { NormalizedChatMessage as ChatMessage } from "@codeterm/chat-core";
import { MessageSquareReply, Network } from "lucide-react";
import type { OpenPlan, ResolvedChatPlanRef } from "./LinkedText";
import { CompactMessageContent } from "./CompactMessageContent";
import { InboundActivityCard } from "./InboundActivityCard";
import { decodeCliMessageText } from "./messageText";
import { formatCommunicationEndpoint } from "./templates";
import { t } from "@codeterm/chat-core";

interface Props {
  message: ChatMessage;
  sender: string;
  model?: string;
  channel?: "tab" | "mesh";
  expanded: boolean;
  onToggle: () => void;
  onFocusTab?: () => void;
  onOpenPlan?: OpenPlan;
  resolvePlanRef?: (planId: string, focusId?: string, focusKind?: "plan" | "task" | "section") => ResolvedChatPlanRef | null;
  fontScale?: number;
  statusSlot?: ReactNode;
  waitingNotice?: ReactNode;
}

export function InboundMessageCard({ message, sender, model, channel = "tab", expanded, onToggle, onFocusTab, onOpenPlan, resolvePlanRef, fontScale, statusSlot, waitingNotice }: Props) {
  const isMesh = channel === "mesh";
  return (
    <InboundActivityCard
      message={message}
      peerName={sender}
      testId="chat-inbound-message"
      title={t("Received from {communicationEndpo}", { communicationEndpo: formatCommunicationEndpoint(sender) })}
      askTitle={`Received from ${formatCommunicationEndpoint(sender)}`}
      askKind="inbound"
      summary=""
      subtitle={model}
      statusSlot={statusSlot}
      primaryContent={waitingNotice}
      visual={{ glyph: isMesh ? Network : MessageSquareReply, color: isMesh ? "var(--ct-cyan)" : "var(--ct-green)", label: t("inbound") }}
      expanded={expanded}
      onToggle={onToggle}
      onFocusTab={onFocusTab}
      focusTabName={sender}
      disclosureToggleLabel={{ expanded: "Collapse message", collapsed: "Expand message" }}
    >
      <CompactMessageContent segments={message.segments} text={decodeCliMessageText(message.content)} fontScale={fontScale} onOpenPlan={onOpenPlan} resolvePlanRef={resolvePlanRef} collapseAfter={Number.POSITIVE_INFINITY} />
    </InboundActivityCard>
  );
}
