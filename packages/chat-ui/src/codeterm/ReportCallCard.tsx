import { useReportPresentation } from "./ReportPresentationScope";
import { t, type ToolEvent } from "@codeterm/chat-core";
import { ArrowUpRight } from "lucide-react";
import { usePersistedRowUiState } from "../chatRowUiState";
import { InboundActivityCard } from "./InboundActivityCard";
import { CompactMessageContent } from "./CompactMessageContent";
import { communicationPreview } from "./communicationPreview";
import { outboundReportCalls } from "./outboundReportCall";
import { reportOutcomeLine, reportOutcomeTone } from "./reportOutcome";
import { isHelp, resolvedReportText } from "./templates";
import type { CodetermInvocation } from "./invocation";
import { useLiveTabNameResolver } from "./TabNames";
import type { CodetermNavigationProps } from "../toolcard/CodetermActionCard";

export function isAgentReport(invocation: CodetermInvocation): boolean {
  return invocation.path.join(" ") === "agent report" && !isHelp(invocation);
}

export function ReportCallCard({ event, invocation, ...navigation }: CodetermNavigationProps & { event: ToolEvent; invocation: CodetermInvocation }) {
  const [expanded, setExpanded] = usePersistedRowUiState<boolean>(`report-call:${event.toolId ?? event.id}:expanded`, false);
  const resolveName = useLiveTabNameResolver(navigation.resolveTabName);
  const { owned } = useReportPresentation(event.id);
  if (owned) return null;
  const accepted = outboundReportCalls(event)[0];
  const target = accepted?.targetTabId ?? (typeof invocation.flags.tab === "string" ? invocation.flags.tab : undefined);
  const resolvedName = target && !invocation.flags.mesh ? resolveName?.(target.slice(0, 8)) : undefined;
  const recipient = resolvedName ?? (target ? t("tab {id}", { id: target.slice(0, 8) }) : t("parent"));
  const rawRecipient = resolvedName ?? (target ? `tab ${target.slice(0, 8)}` : "parent");
  const fromExternalBody = invocation.flags["from-pad"] || invocation.flags["from-file"] || invocation.flags.stdin;
  const inline = typeof invocation.flags.text === "string" ? invocation.flags.text : invocation.positionals[0];
  const body = accepted?.message ?? resolvedReportText(event.result) ?? (fromExternalBody ? "" : inline ?? "");
  const outcome = accepted?.taskOutcome ?? null;
  const outcomeLine = reportOutcomeLine(outcome);
  const failed = event.status === "error" || reportOutcomeTone(outcome) === "error";
  const status = failed ? "error" : event.status;
  const proposal = outcome?.reportOutcome === "block_proposed" || invocation.flags.status === "blocked";
  const chips = [accepted?.task, accepted?.status, accepted?.sha].filter((value): value is string => Boolean(value));
  return <InboundActivityCard message={{ id: event.message.id, type: "user", content: body, timestamp: event.message.timestamp }}
    testId="chat-report-call" title={t("Report to {recipient}", { recipient })} peerName={recipient} kind="report" kindLabel={t("report")} outgoing
    askTitle={`Report to ${rawRecipient}`} askKind="report" askSummary="" summary="" chips={chips}
    previewText={body ? communicationPreview(body, t("report")) : ""}
    status={status} attention={proposal} statusLabel={failed ? t("Needs attention") : undefined}
    statusDetail={failed ? outcome?.cause ?? event.result : undefined} expanded={expanded} onToggle={() => setExpanded(value => !value)}
    visual={{ glyph: ArrowUpRight, color: "var(--ct-muted-fg)", label: t("report") }}
    technicalCommand={invocation.raw} subtitle={event.result ? <pre>{event.result}</pre> : undefined}
    onFocusTab={target && resolvedName && navigation.onFocusTab ? () => navigation.onFocusTab!(target) : undefined}
    focusTabName={recipient}
  >
    {outcomeLine && <p role={failed ? "alert" : "status"}>{outcomeLine}</p>}
    {failed && event.result && <pre role="alert" className="whitespace-pre-wrap break-words">{event.result}</pre>}
    {body && <div data-testid="chat-report-call-body"><CompactMessageContent markdown text={body} fontScale={navigation.fontScale}
      onOpenPlan={navigation.onOpenPlan} resolvePlanRef={navigation.resolvePlanRef} collapseAfter={Number.POSITIVE_INFINITY} /></div>}
  </InboundActivityCard>;
}
