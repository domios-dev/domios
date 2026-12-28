import { getLocale, timestampMs, t, tp, type NormalizedChatMessage as ChatMessage, type ToolEvent } from "@codeterm/chat-core";
import { useContext, useMemo, useState, type ReactNode } from "react";
import { Copy, File, Image, MessageSquarePlus } from "lucide-react";
import { ChatBlockMessageProvider, useChatBlockHost, type ChatCardMenuItem } from "../blocks/ChatBlockHost";
import { askExcerpt, copyPlainText } from "../ChatCardMenu";
import { ToolCardActionButton } from "../toolcard/ToolCardFrame";
import { decodeCliMessageText } from "./messageText";
import { CommunicationRow } from "./CommunicationRow";
import { ExpandableReader } from "../ExpandableReader";
import { communicationPreview } from "./communicationPreview";
import { communicationAttachmentCounts } from "./communicationAttachments";
import { DsRenderContext } from "../blocks/DsRenderContext";
import { useDsSegments } from "../blocks/useDsSegments";
import { useCommunicationNeedsAnswer } from "./useCommunicationNeedsAnswer";
import { ChoiceBindingContext } from "../blocks/choiceBinding";
import type { ToolKindVisual } from "../toolcard/toolKindVisual";
import { MessageMarkerErrorContext, type MessageMarkerState } from "../MessageMarker";

interface Props {
  message: ChatMessage;
  peerName?: string;
  kindLabel?: string;
  kind?: "received" | "sent" | "report";
  previewText?: string;
  outgoing?: boolean;
  attention?: boolean;
  technicalCommand?: string;
  showTechnicalDetails?: boolean;
  focusTabTestId?: string;
  headerTestId?: string;
  statusTestId?: string;
  statusLabel?: string;
  statusDetail?: string;
  statusSlot?: ReactNode;
  primaryContent?: ReactNode;
  testId: string;
  title: string;
  summary: string;
  askTitle?: string;
  askSummary?: string;
  askKind?: string;
  subtitle?: ReactNode;
  presentationSummary?: ReactNode;
  chips?: string[];
  status?: ToolEvent["status"];
  visual: ToolKindVisual;
  expanded: boolean;
  onToggle: () => void;
  onFocusTab?: () => void;
  focusTabName?: string;
  children: ReactNode;
  disclosureLabel?: string;
  disclosureToggleLabel?: { expanded: string; collapsed: string };
}

export function inboundActivityEvent(message: ChatMessage, summary: string, status: ToolEvent["status"]): ToolEvent {
  return {
    id: message.id,
    phase: "result",
    status,
    kind: "generic",
    summary,
    message,
  };
}

export function InboundActivityCard({ message, peerName, kind, previewText, outgoing, attention, testId, title, summary, askTitle, askSummary, askKind, subtitle, presentationSummary, chips = [], status = "success", statusSlot, primaryContent, visual, expanded, onToggle, onFocusTab, focusTabName, children, disclosureLabel, disclosureToggleLabel, technicalCommand, showTechnicalDetails = true, focusTabTestId = "inbound-show-tab", headerTestId, statusTestId, statusLabel, statusDetail }: Props) {
  const host = useChatBlockHost();
  const text = decodeCliMessageText(message.content).trim();
  const menu: ChatCardMenuItem[] = [];
  if (text) menu.push({ label: t("Copy text"), icon: <Copy size={14} aria-hidden />, onSelect: () => copyPlainText(text) });
  if (host.askAbout && text) {
    const askAbout = host.askAbout;
    const outboundTitle = askTitle ?? title;
    const outboundSummary = askSummary ?? summary;
    const outboundKind = askKind ?? visual.label;
    menu.push({ label: t("Ask about this"), icon: <MessageSquarePlus size={14} aria-hidden />, onSelect: () => askAbout({ title: `${outboundTitle}: ${outboundSummary}`, text: `About this ${outboundKind} (${outboundTitle}, ${outboundSummary}):\n\n${askExcerpt(text)}` }) });
  }

  const attachments = useMemo(() => communicationAttachmentCounts(message), [message.content, message.attachments, message.segments]);
  const scope = useContext(DsRenderContext);
  const segments = useDsSegments(text, { id: `communication:${message.id}`, trusted: scope.trusted }, scope.streaming, scope.cancelled);
  const { needsAnswer: contentNeedsAnswer, error: answerError, reason, marker: answerMarker, choiceBinding } = useCommunicationNeedsAnswer(message, segments);
  const [localError, setLocalError] = useState<string | null>(null);
  const choiceError = localError || answerError;
  const awaitingAnswer = attention || contentNeedsAnswer;
  const detail = statusDetail?.split(/\r?\n/)[0].slice(0, 160);
  const needsStatus = status !== "success" || awaitingAnswer || Boolean(primaryContent) || Boolean(statusSlot);
  const marker: MessageMarkerState | undefined = needsStatus || choiceError || statusSlot || reason ? {
    state: status === "error" || choiceError ? "failed" : answerMarker?.state ?? (status === "unresolved" || status === "interrupted" ? "uncertain" : needsStatus ? "waiting" : undefined),
    label: [statusLabel ?? (contentNeedsAnswer ? t("Needs your answer") : status === "error" ? t("Not sent") : reason ?? t("Waiting")), choiceError].filter(Boolean).join(" · "),
    content: <><span role="status" aria-label={statusLabel ?? (contentNeedsAnswer ? t("Needs your answer") : status)} data-testid={statusTestId}>{statusLabel ?? (contentNeedsAnswer ? t("Needs your answer") : status === "error" ? t("Not sent") : reason ?? t("Waiting"))}</span>{detail && <div role={status === "error" ? "alert" : undefined}>{detail}</div>}{statusSlot}<ChatBlockMessageProvider messageId={message.id}>{primaryContent}{choiceError && <p role="alert">{choiceError}</p>}</ChatBlockMessageProvider></>,
  } : undefined;
  const at = timestampMs(message.timestamp);
  const timestamp = at == null ? null : new Date(at);
  return <ChoiceBindingContext.Provider value={choiceBinding}><ExpandableReader label={title} openerPlacement="header" ownsMenu>{(fullscreen, opener, _openReader, readerItems) => <CommunicationRow
    name={peerName ?? focusTabName ?? title}
    kind={kind}
    label={title}
    preview={previewText ?? communicationPreview(text, t("Message"))}
    outgoing={outgoing}
    toolStatus={status}
    testId={testId}
    headerTestId={headerTestId}
    expanded={expanded || fullscreen}
    onToggle={onToggle}
    marker={marker}
    attachments={attachments.images || attachments.files ? <>{attachments.images > 0 && <span className="ct-communication__attachment" aria-label={tp("{count} image", "{count} images", attachments.images)}><Image size={12} aria-hidden />{attachments.images}</span>}{attachments.files > 0 && <span className="ct-communication__attachment" aria-label={tp("{count} file", "{count} files", attachments.files)}><File size={12} aria-hidden />{attachments.files}</span>}</> : undefined}
    menu={[...readerItems, ...menu]}
    footer={<>{timestamp && !Number.isNaN(timestamp.getTime()) && <time dateTime={timestamp.toISOString()}>{new Intl.DateTimeFormat(getLocale(), { hour: "numeric", minute: "2-digit" }).format(timestamp)}</time>}{onFocusTab && <ToolCardActionButton label={t("Open tab")} ariaLabel={focusTabName ? t("Show tab {name}", { name: focusTabName }) : undefined} onClick={onFocusTab} testId={focusTabTestId} />}{opener}</>}
    details={<><div>{title}</div>{subtitle}<div>{message.fromContext}</div><div>{presentationSummary ?? summary}</div><div>{chips.join(" · ")}</div><div>{visual.label} · {statusLabel ?? status}</div>{showTechnicalDetails && technicalCommand && <pre>{technicalCommand}</pre>}<span className="sr-only">{disclosureLabel}{disclosureToggleLabel?.expanded}{disclosureToggleLabel?.collapsed}</span></>}
  ><MessageMarkerErrorContext.Provider value={setLocalError}><ChatBlockMessageProvider messageId={message.id}>{children}</ChatBlockMessageProvider></MessageMarkerErrorContext.Provider></CommunicationRow>}</ExpandableReader></ChoiceBindingContext.Provider>;
}
