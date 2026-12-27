import { t } from "@codeterm/chat-core";
import type { CodetermInvocation } from "./recognize";
import { parseSend, type CardStatus, type PeerNameResolver, type TabNameResolver } from "./templates";
import { useLiveTabNameResolver } from "./TabNames";
import type { OpenPlan, ResolvedChatPlanRef } from "./LinkedText";
import { useId, useState } from "react";
import { InboundActivityCard } from "./InboundActivityCard";
import { CompactMessageContent } from "./CompactMessageContent";
import { RadioTower, Send } from "lucide-react";
import { ToolCardActionButton } from "../toolcard/ToolCardFrame";

interface Props {
  inv: CodetermInvocation;
  eventId?: string;
  onFocusTab?: () => void;
  result?: string;
  resolveTabName?: TabNameResolver;
  resolvePeerName?: PeerNameResolver;
  onOpenPlan?: OpenPlan;
  resolvePlanRef?: (planId: string, focusId?: string, focusKind?: "plan" | "task" | "section") => ResolvedChatPlanRef | null;
  fontScale?: number;
  technicalCommand?: string;
  activityStatus?: "pending" | "success" | "error" | "unresolved" | "interrupted" | "running" | "submit_unconfirmed";
  /** Inside a command card that already shows the title, status and disclosure: only who it went to and the message. */
  embedded?: boolean;
}

function resultError(result?: string): string | undefined {
  const lines = result?.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) ?? [];
  return (lines.find((line) => /^(?:error|failed?|exit code:\s*[1-9]\d*)\b/i.test(line)) ?? lines[0])?.slice(0, 500);
}

function activityStatusValue(status: Props["activityStatus"], result?: string): CardStatus | undefined {
  if (status === "pending" || status === "running") return { ok: false, kind: "pending", label: t("pending"), pending: true };
  if (status === "submit_unconfirmed") return { ok: false, kind: "submit_unconfirmed", label: "submit_unconfirmed", pending: true };
  if (status === "error") return { ok: false, kind: "failed", label: t("failed"), detail: resultError(result) };
  if (status === "unresolved") return { ok: false, kind: "unresolved", label: t("unresolved") };
  if (status === "interrupted") return { ok: false, kind: "interrupted", label: t("interrupted") };
  return undefined;
}

export function SentMessageBubble({ inv, result, resolveTabName, resolvePeerName, onOpenPlan, resolvePlanRef, fontScale, technicalCommand, activityStatus, onFocusTab, eventId, embedded = false }: Props) {
  const liveResolveTabName = useLiveTabNameResolver(resolveTabName);
  const parsed = parseSend(inv, result, liveResolveTabName, resolvePeerName);
  const activity = activityStatusValue(activityStatus, result);
  const deliveryStatus = parsed.status?.kind === "failed"
    ? { ...parsed.status, detail: parsed.status.detail ?? (activity?.kind === "failed" ? activity.detail : undefined) }
    : activity?.kind === "failed"
      ? { ...activity, detail: parsed.status?.detail ?? activity.detail }
      : activity ?? parsed.status;
  const msg = { ...parsed, status: deliveryStatus };
  const generatedId = useId();
  const [expanded, setExpanded] = useState(true);
  const cardStatus = msg.status?.pending ? "pending"
    : msg.status?.ok ? "success"
      : msg.status?.kind === "interrupted" ? "interrupted"
        : msg.status?.kind === "unresolved" ? "unresolved"
          : msg.status ? "error"
            : activityStatus === "error" ? "error"
              : activityStatus === "pending" || activityStatus === "running" ? "pending"
                : activityStatus === "interrupted" ? "interrupted"
                  : "unresolved";
  const body = <div data-testid="chat-sent-message">
    <CompactMessageContent
      text={msg.body}
      onOpenPlan={onOpenPlan}
      resolvePlanRef={resolvePlanRef}
      fontScale={fontScale}
      expandTestId="chat-sent-expand"
    />
    {msg.status?.kind === "failed" && msg.status.detail && <p role="alert" className="mt-1 text-xs" style={{ color: "var(--ct-err, #ff6b6b)" }}>{msg.status.detail.slice(0, 500)}</p>}
    {msg.truncated && <p role="note" className="mt-1 text-[11px]" style={{ color: "var(--ct-muted-fg)" }}>Message preview capped at 16 KB.</p>}
  </div>;
  if (embedded) {
    const failed = cardStatus === "error";
    return <div data-testid="chat-sent-to-card" data-embedded="" className="grid min-w-0 gap-1">
      <div data-testid="chat-sent-header" className="flex min-w-0 items-center gap-2 text-xs" style={{ color: "var(--ct-muted-fg)" }}>
        <span className="min-w-0 truncate"><span>{failed ? t("Not sent to") : t("To")}</span>{" "}<span style={{ color: "var(--ct-fg)" }}>{msg.recipient}</span>{msg.mesh ? ` @ ${msg.mesh}` : ""}</span>
        {onFocusTab && <ToolCardActionButton label={t("Show Tab")} onClick={onFocusTab} testId="codeterm-focus-tab" />}
      </div>
      {body}
    </div>;
  }
  const sentTitle = cardStatus === "error"
    ? (msg.mesh ? t("Not sent to {recipient} @ {mesh}", { recipient: msg.recipient, mesh: msg.mesh }) : t("Not sent to {recipient}", { recipient: msg.recipient }))
    : (msg.mesh ? t("Sent to {recipient} @ {mesh}", { recipient: msg.recipient, mesh: msg.mesh }) : t("Sent to {recipient}", { recipient: msg.recipient }));
  const askRecipient = msg.recipientTitleResolved
    ? msg.recipient
    // i18n-ignore: askAbout recipient sent to an agent and must stay English
    : msg.recipientId ? `tab ${msg.recipientId}` : "current tab";
  const askSentTitle = cardStatus === "error"
    // i18n-ignore: askAbout title sent to an agent and must stay English
    ? (msg.mesh ? `Not sent to ${askRecipient} @ ${msg.mesh}` : `Not sent to ${askRecipient}`)
    // i18n-ignore: askAbout title sent to an agent and must stay English
    : (msg.mesh ? `Sent to ${askRecipient} @ ${msg.mesh}` : `Sent to ${askRecipient}`);
  return <InboundActivityCard
    testId="chat-sent-to-card"
    headerTestId="chat-sent-header"
    statusTestId="chat-sent-status"
    statusLabel={msg.status?.label ?? (cardStatus === "unresolved" ? t("unresolved") : undefined)}
    message={{ id: eventId ?? generatedId, type: "user", content: msg.body }}
    title={sentTitle}
    askTitle={askSentTitle}
    askKind="sent"
    subtitle={msg.recipientTitleResolved && msg.recipientId ? t("Tab ID {id}", { id: msg.recipientId }) : undefined}
    summary=""
    status={cardStatus}
    visual={{ glyph: msg.mesh ? RadioTower : Send, color: "var(--ct-accent)", label: t("sent") }}
    expanded={expanded}
    onToggle={() => setExpanded(value => !value)}
    onFocusTab={onFocusTab}
    technicalCommand={technicalCommand}
    showTechnicalDetails={Boolean(technicalCommand)}
    focusTabTestId="codeterm-focus-tab"
    disclosureLabel={t("sent message")}>
    {body}
  </InboundActivityCard>;
}
