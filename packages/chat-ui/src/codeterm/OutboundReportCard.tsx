import { usePersistedRowUiState } from "../chatRowUiState";
import { Send } from "lucide-react";
import { InboundActivityCard } from "./InboundActivityCard";
import type { OpenPlan, ResolvedChatPlanRef } from "./LinkedText";
import { ReportTaskSummary } from "./ReportTaskSummary";
import { CompactMessageContent } from "./CompactMessageContent";
import { decodeCliMessageText } from "./messageText";
import { pickUiFontScaleValue } from "../uiFontScale";
import { formatCommunicationEndpoint } from "./templates";
import {
  isTaskReportEvent,
  reportContentBody,
  reportOutcomeLine,
  reportOutcomeTone,
  reportVerdict,
  shortSha,
  type ReportTaskOutcome,
} from "./reportOutcome";
import { t } from "@codeterm/chat-core";

/** One accepted report as its sender sees it. Every field is truth the daemon
 *  already decided for this `reportId`; nothing here is read off a screen. */
export interface OutboundReportDescriptor {
  reportId: string;
  recipient: string;
  task: string | null;
  status: string | null;
  sha: string | null;
  message: string;
  taskOutcome: ReportTaskOutcome | null;
  kind?: string | null;
  sourceCall?: { callId: string; command: string; output: string };
}

interface Props {
  report: OutboundReportDescriptor;
  timestamp?: string;
  onFocusTab?: () => void;
  onOpenPlan?: OpenPlan;
  resolvePlanRef?: (planId: string, focusId?: string, focusKind?: "plan" | "task" | "section") => ResolvedChatPlanRef | null;
  fontScale?: number;
}

export function OutboundReportCard({ report, timestamp, onFocusTab, onOpenPlan, resolvePlanRef, fontScale }: Props) {
  const [expanded, setExpanded] = usePersistedRowUiState<boolean>(
    `outboundReport:${report.reportId}`,
    false,
    report.reportId ? `outboundReport:${report.reportId}` : undefined,
  );
  const outcome = report.taskOutcome;
  const chips = [reportVerdict(report.status, outcome), shortSha(report.sha)]
    .filter((value): value is string => Boolean(value));
  const textSize = pickUiFontScaleValue(fontScale, ["text-xs", "text-sm", "text-base", "text-lg"]);
  const rawBody = decodeCliMessageText(report.message).trim();
  const body = outcome?.reportOutcome === "delivered_unattached" ? "" : reportContentBody(rawBody).trim();
  const diagnostics = outcome?.reportOutcome === "delivered_unattached"
    ? rawBody
    : outcome?.reportOutcome && body !== rawBody
      ? rawBody
      : null;
  const tone = reportOutcomeTone(outcome);
  const outcomeLine = reportOutcomeLine(outcome);
  const failed = tone === "error" || (tone === null && /^(?:blocked|error|failed)$/i.test(report.status ?? ""));
  const taskReport = isTaskReportEvent(report.status, outcome, report.kind);
  const recipient = formatCommunicationEndpoint(report.recipient);

  return (
    <InboundActivityCard
      kind="report"
      testId="chat-outbound-report"
      message={{ id: `report-${report.reportId}`, type: "user", content: rawBody, timestamp }}
      peerName={recipient}
      kindLabel={taskReport ? t("report") : t("update")}
      previewText={rawBody ? undefined : ""}
      outgoing
      technicalCommand={report.sourceCall?.command}
      subtitle={report.sourceCall?.output ? <pre>{report.sourceCall.output}</pre> : undefined}
      attention={outcome?.reportOutcome === "block_proposed"}
      status={failed ? "error" : "success"}
      statusLabel={failed ? t("Needs attention") : undefined}
      statusDetail={failed ? outcome?.cause ?? undefined : undefined}
      expanded={expanded}
      onToggle={() => setExpanded((previous) => !previous)}
      title={taskReport ? t("Report to {recipient}", { recipient }) : t("Update to {recipient}", { recipient })}
      askTitle={taskReport ? `Report to ${recipient}` : `Update to ${recipient}`}
      summary={report.task ?? t("status update")}
      askSummary={report.task ?? "status update"}
      askKind={taskReport ? "report" : "update"}
      presentationSummary={<ReportTaskSummary task={report.task} resolvePlanRef={resolvePlanRef} />}
      visual={{ glyph: Send, color: "var(--ct-magenta)", label: taskReport ? t("report") : t("update") }}
      chips={chips}
      onFocusTab={onFocusTab}
      disclosureLabel={taskReport ? "report Details" : "update Details"}
    >
      <div className={`ct-compact-scroll grid gap-2 ${textSize}`}>
        {outcomeLine && (
          <div
            data-testid={tone === "error" ? "chat-outbound-report-incident" : "chat-outbound-report-outcome"}
            className="min-w-0 break-words"
            style={{ color: tone === "error" ? "var(--ct-red)" : "var(--ct-muted-fg)" }}
          >
            {outcomeLine}
          </div>
        )}
        {body && (
          <div
            data-testid="chat-outbound-report-body"
            className="min-w-0 break-words"
            style={{ color: "var(--ct-fg)" }}
          >
            <CompactMessageContent markdown text={body} fontScale={fontScale} onOpenPlan={onOpenPlan} resolvePlanRef={resolvePlanRef} collapseAfter={Number.POSITIVE_INFINITY} />
          </div>
        )}
        {diagnostics && (
          <pre
            data-testid="chat-outbound-report-diagnostics"
            className="whitespace-pre-wrap break-words font-mono text-[11px]"
            style={{ color: "var(--ct-muted-fg)" }}
          >
            {diagnostics}
          </pre>
        )}
      </div>
    </InboundActivityCard>
  );
}
