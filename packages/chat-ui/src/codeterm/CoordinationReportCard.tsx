import { BoundedMessageContent } from "../BoundedMessageContent";
import type { NormalizedChatMessage as ChatMessage } from "@codeterm/chat-core";
import { Clipboard, RadioTower } from "lucide-react";
import { useState, type ReactNode } from "react";
import { InboundActivityCard } from "./InboundActivityCard";
import type { OpenPlan, ResolvedChatPlanRef } from "./LinkedText";
import { LinkedText } from "./LinkedText";
import type { CoordinationReportDescriptor } from "./coordinationReport";
import { formatCommunicationEndpoint } from "./templates";
import { t } from "@codeterm/chat-core";

interface Props {
  descriptor: CoordinationReportDescriptor;
  message: ChatMessage;
  sender: string;
  expanded: boolean;
  onToggle: () => void;
  onFocusTab?: () => void;
  onOpenPlan?: OpenPlan;
  resolvePlanRef?: (planId: string, focusId?: string, focusKind?: "plan" | "task" | "section") => ResolvedChatPlanRef | null;
  statusSlot?: ReactNode;
  waitingNotice?: ReactNode;
}

export function CoordinationReportCard({ descriptor, message, sender, expanded, onToggle, onFocusTab, onOpenPlan, resolvePlanRef, statusSlot, waitingNotice }: Props) {
  const [copied, setCopied] = useState(false);
  const failed = descriptor.kind !== "dispatch_ready" && descriptor.kind !== "worker_ack";
  const task = descriptor.task ?? "Unassigned task";
  const worker = sender.length <= 80 ? sender : `${sender.slice(0, 79)}…`;

  const copyDiagnostics = async () => {
    await navigator.clipboard.writeText(descriptor.diagnostics);
    setCopied(true);
  };

  return (
    <InboundActivityCard
      kind="report"
      kindLabel={t("report")}
      testId="chat-coordination-report"
      message={message}
      peerName={sender}
      previewText={t(descriptor.event)}
      status={failed ? "error" : "success"}
      statusLabel={t(descriptor.state)}
      statusDetail={descriptor.reason}
      statusSlot={statusSlot}
      primaryContent={waitingNotice}
      expanded={expanded}
      onToggle={onToggle}
      title={t("Report from {communicationEndpo}", { communicationEndpo: formatCommunicationEndpoint(worker) })}
      askTitle={`Report from ${formatCommunicationEndpoint(worker)}`}
      askKind="coordination"
      summary={`${descriptor.event} · ${task}`}
      presentationSummary={<><span>{descriptor.event} · </span><LinkedText text={task} onOpenPlan={onOpenPlan} resolvePlanRef={resolvePlanRef} /></>}
      visual={{ glyph: RadioTower, color: failed ? "var(--ct-red)" : "var(--ct-accent)", label: t("coordination") }}
      chips={[descriptor.state]}
      onFocusTab={onFocusTab}
      disclosureLabel="coordination Details"
    >
      <div data-testid="chat-coordination-details" className="grid gap-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold" style={{ color: "var(--ct-fg)" }}>Details</span>
          <button
            type="button"
            onClick={() => void copyDiagnostics()}
            aria-label="Copy coordination diagnostics"
            className="inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px]"
            style={{ borderColor: "var(--ct-border)", color: "var(--ct-muted-fg)" }}
          >
            <Clipboard aria-hidden="true" size={12} />
            {copied ? t("Copied") : t("Copy")}
          </button>
        </div>
        <BoundedMessageContent collapsedHeight={"16rem"} as="pre" className="ct-compact-scroll m-0 whitespace-pre-wrap break-words font-mono text-xs" style={{ color: "var(--ct-fg)" }}>
          {descriptor.diagnostics}
        </BoundedMessageContent>
      </div>
    </InboundActivityCard>
  );
}
