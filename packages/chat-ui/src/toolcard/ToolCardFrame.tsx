import { ExpandableReader } from "../ExpandableReader";
import { BoundedMessageContent } from "../BoundedMessageContent";
import { toolCommandLabel, type ToolEvent, t } from "@codeterm/chat-core";
import { ArrowUpRight, CircleStop, Copy, MessageSquarePlus, SquareTerminal } from "lucide-react";
import { useCompactToolRow } from "../useCompactToolRow";
import { ToolFailureReason, ToolHeadingCount, ToolHeadingTime, toolMessageMarker } from "./ToolHeading";
import { mergeMessageMarkers, type MessageMarkerState } from "../MessageMarker";
import { RowMenuIsolate } from "../messageMenu";
import { useId, type CSSProperties, type ReactNode } from "react";
import { usePersistedRowUiState } from "../chatRowUiState";
import { useChatBlockHost, type ChatBlockHost, type ChatCardMenuItem } from "../blocks/ChatBlockHost";
import { askExcerpt, ChatCardMenu, copyPlainText } from "../ChatCardMenu";
import { hasLinkifiableUrl, LinkifiedText } from "../MarkdownLink";
import type { ToolKindVisual } from "./toolKindVisual";
import { toolEventVisual, toolOutcomeVisual, toolVisualForOutcome } from "./toolVisualModel";
import { effectiveToolStatus, intentionalStopKind, ToolOutcomeFacts } from "./ToolOutcomeFacts";
import { rawToolPayload } from "./toolParsing";
import { AttachmentStrip } from "../AttachmentStrip";
import { isLiveToolEvent, LiveLine } from "./LivePreview";

interface ToolCardFrameProps {
  marker?: MessageMarkerState;
  expandable?: boolean;
  waiting?: boolean;
  communication?: boolean;
  showTechnicalDetails?: boolean;
  headerTestId?: string;
  statusTestId?: string;
  statusLabel?: string;
  showHeaderFacts?: boolean;
  /** Custom status node rendered in place of the default outcome icon (e.g. pending delivery state on an inbound card). */
  statusSlot?: ReactNode;
  minHeight?: number;
  testId?: string;
  event: ToolEvent;
  expanded: boolean;
  onToggle: () => void;
  children: ReactNode;
  primaryContent?: ReactNode;
  showPrimaryContentCollapsed?: boolean;
  title?: ReactNode;
  subtitle?: ReactNode;
  summary?: ReactNode;
  metric?: ReactNode;
  chips?: ReactNode;
  tail?: ReactNode;
  action?: ChatCardMenuItem;
  variant?: "smart" | "codeterm";
  visualOverride?: ToolKindVisual;
  askLabel?: string;
  disclosureLabel?: string;
  disclosureToggleLabel?: { expanded: string; collapsed: string };
  /** Overflow items in place of the tool defaults (copy command, copy output, ask). */
  menu?: readonly ChatCardMenuItem[];
}

const MENU_ICON = 14;

function plainSummary(event: ToolEvent): string {
  return (event.description ?? event.summary ?? "").trim();
}

function toolMenuItems(event: ToolEvent, label: string, host: ChatBlockHost): ChatCardMenuItem[] {
  const command = event.kind === "command" || event.kind === "codeterm" ? toolCommandLabel(event).trim() : "";
  const output = event.result?.trim() ?? "";
  const items: ChatCardMenuItem[] = [];
  if (command) items.push({ label: t("Copy command"), icon: <SquareTerminal size={MENU_ICON} aria-hidden />, onSelect: () => copyPlainText(command) });
  if (output) items.push({ label: t("Copy output"), kind: "copy", icon: <Copy size={MENU_ICON} aria-hidden />, onSelect: () => copyPlainText(output) });
  if (host.askAbout) {
    const askAbout = host.askAbout;
    const summary = plainSummary(event);
    // i18n-ignore: askAbout title sent to agent
    const title = [label, summary].filter(Boolean).join(" ") || "Tool call";
    const text = [
      `About this ${label || "tool"} call: ${summary}`,
      command && command !== summary ? `Command:\n${askExcerpt(command)}` : "",
      output ? `Output:\n${askExcerpt(output)}` : "",
    ].filter(Boolean).join("\n\n");
    items.push({ label: t("Ask about this"), kind: "ask", icon: <MessageSquarePlus size={MENU_ICON} aria-hidden />, onSelect: () => askAbout({ title, text }) });
  }
  return items;
}

export function ToolCardChips({ chips, wrap = false }: { chips: readonly string[]; wrap?: boolean }) {
  if (chips.length === 0) return null;
  return (
    <span className={`flex min-w-0 max-w-full items-center gap-1 ${wrap ? "flex-wrap" : "shrink-0"}`}>
      {chips.map((chip) => <span key={chip} className="ct-card__chip">{chip}</span>)}
    </span>
  );
}

function shortLocationLabel(path: string, line?: number): string {
  const normalized = path.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  const base = segments.length > 1 ? segments.slice(-2).join("/") : normalized;
  return line !== undefined ? `${base}:${line}` : base;
}

export function ToolCardFrame({ marker, testId = "chat-tool-call", event, expanded, onToggle, children, primaryContent, showPrimaryContentCollapsed = false, title, subtitle, summary, metric, chips, tail, action, variant = "smart", visualOverride, askLabel, disclosureLabel, disclosureToggleLabel, menu, minHeight, communication = false, showTechnicalDetails = true, showHeaderFacts = true, headerTestId, statusTestId = "toolcard-status", statusLabel, statusSlot, expandable = true, waiting = false }: ToolCardFrameProps) {
  const host = useChatBlockHost();
  const compact = useCompactToolRow();
  const [technicalOpen, setTechnicalOpen] = usePersistedRowUiState<boolean>("tool:technical", false);
  const images = event.message.attachments?.filter(attachment => attachment.mimeType.startsWith("image/"));
  const status = effectiveToolStatus(event);
  const stopKind = intentionalStopKind(event);
  const visual = visualOverride
    ? toolVisualForOutcome(visualOverride, status)
    : toolEventVisual(status === event.status ? event : { ...event, status });
  const Glyph = visual.glyph;
  const outcome = stopKind
    ? { glyph: CircleStop, color: "var(--ct-muted-fg)", label: stopKind }
    : toolOutcomeVisual[status];
  const error = status === "error";
  const inlineCommand = event.kind === "command" && variant !== "codeterm";
  const codeSubject = !communication && ((inlineCommand && !event.description) || event.kind === "read");
  const quietOperation = !communication && variant !== "codeterm"
    && (event.kind === "read" || event.kind === "search" || event.kind === "generic" || event.kind === "fetch");
  const inlineRow = !communication;
  const iconColor = quietOperation || stopKind ? "var(--ct-muted-fg)" : visual.color;
  const live = !waiting && !stopKind && isLiveToolEvent(event);
  const defaultStatusLabel = stopKind
    ? stopKind
    : status === "unresolved"
      ? t("no result")
      : live
        ? t("running")
        : t(outcome.label);
  const visualLabel = t(visual.label);
  const label = title === undefined ? visualLabel : title;
  const detailsId = `chat-details-${useId().replace(/[^a-zA-Z0-9_-]/g, "-")}`;
  const labelText = typeof label === "string" && label ? label : visualLabel;
  const rawSummary = summary === "" ? "" : (summary ?? event.description ?? event.summary ?? "");
  const locations = event.locations?.length ? event.locations : undefined;
  const locationText = locations
    ? locations.map((loc) => (loc.line !== undefined ? `${loc.path}:${loc.line}` : loc.path)).join(", ")
    : "";
  const duplicateSummary = typeof rawSummary === "string" && (
    (!inlineCommand && Boolean(label) && rawSummary.trim() !== "" && rawSummary.trim() === labelText.trim())
    || (Boolean(locations) && rawSummary.trim() === locationText)
  );
  const resolvedSummary = summary === "" || duplicateSummary
    ? null
    : rawSummary || (label ? null : t("Tool activity"));
  const linkedSummary = typeof resolvedSummary === "string" && hasLinkifiableUrl(resolvedSummary);
  const baseMenu = menu ?? toolMenuItems(event, askLabel ?? visual.label, host);
  const detailItems: readonly ChatCardMenuItem[] = showTechnicalDetails ? [...baseMenu, {
    label: t("Details"),
    kind: "details",
    icon: <SquareTerminal size={14} aria-hidden />,
    checked: technicalOpen,
    onSelect: () => { setTechnicalOpen(value => !value); if (!expanded) onToggle(); },
  }] : baseMenu;
  const menuItems = [...detailItems, ...(action ? [action] : []), ...(host.openFileChange ? (locations ?? []).map(loc => ({
    label: shortLocationLabel(loc.path, loc.line), title: loc.path, testId: "toolcard-location",
    onSelect: () => host.openFileChange?.(loc.path, "file", loc.line),
  })) : [])];
  const canExpand = expandable || technicalOpen || Boolean(images?.length) || menuItems.length > 0;
  const open = expanded && canExpand;
  const quiet = !error && !open && variant !== "codeterm";
  const stateMarker = mergeMessageMarkers(toolMessageMarker(event), marker);
  const toggleLabel = disclosureToggleLabel ? expanded ? disclosureToggleLabel.expanded : disclosureToggleLabel.collapsed : disclosureLabel ? (expanded ? t("Hide {label}", { label: disclosureLabel }) : t("Show {label}", { label: disclosureLabel })) : expanded ? t("Collapse tool details") : t("Expand tool details");

  return (
    <ExpandableReader label={labelText} enabled={canExpand} openerPlacement="header" ownsMenu>{(fullscreen, _opener, _openReader, readerItems) => (
    <div
      data-testid={testId}
      data-tool-status={status}
      data-tool-kind={event.kind}
      data-waiting-command={event.kind === "command" && status === "pending" || undefined}
      data-tool-id={event.id}
      data-expanded={open}
      data-compact={compact}
      data-live={live || undefined}
      data-marker-state={stateMarker?.state}
      className={`ct-card ct-tool-heading-card group/toolcard mx-auto mb-1.5 w-full max-w-4xl min-w-0 overflow-hidden${communication ? " ct-communication-card" : ""}${inlineRow ? " ct-command-inline ct-tool-frame" : ""}${quiet ? " ct-card--quiet" : ""}`}
      style={{ minHeight, "--ct-card-tone": error || quietOperation || stopKind ? "var(--ct-muted-fg)" : visual.color } as CSSProperties}
    >
      <div data-testid={headerTestId} className="ct-card__header ct-command-inline__head ct-tool-heading">
        {linkedSummary && typeof resolvedSummary === "string" ? <div className="ct-tool-heading__subject">
          <button type="button" aria-expanded={canExpand ? open : undefined} aria-controls={canExpand ? detailsId : undefined}
            aria-label={toggleLabel} disabled={!canExpand} onClick={onToggle}><Glyph aria-hidden size={16} /></button>
          <span className={`ct-tool-heading__name${codeSubject ? " font-mono" : ""}`} data-testid="toolcard-summary"><LinkifiedText text={resolvedSummary} /></span>
        </div> : <button type="button" className="ct-tool-heading__subject"
          aria-label={toggleLabel}
          aria-expanded={canExpand ? open : undefined} aria-controls={canExpand ? detailsId : undefined}
          disabled={!canExpand} onClick={onToggle}>
          <span className="ct-card__icon" style={{ color: iconColor }}><Glyph aria-hidden size={16} /></span>
          <span className="ct-tool-heading__name">
            {label && (!inlineCommand || Boolean(event.title)) && <span className="font-medium">{label}{resolvedSummary ? " · " : ""}</span>}
            <span data-testid="toolcard-summary" className={codeSubject ? "font-mono" : undefined} title={typeof resolvedSummary === "string" ? resolvedSummary : undefined}>{resolvedSummary}</span>
          </span>
        </button>}
        {metric ? <span className="ct-tool-heading__fact">{metric}</span> : <ToolHeadingTime event={waiting ? { ...event, status: "unresolved" } : event} />}
        <ToolHeadingCount>{chips}</ToolHeadingCount>
        <span className="ct-tool-heading__menu"><ChatCardMenu joinRow fallback
          label={t("Actions for {name}", { name: labelText || t("tool call") })}
          marker={stateMarker ? { ...stateMarker, content: <><span data-testid={statusTestId} role="status" aria-label={statusLabel ?? defaultStatusLabel}>{stateMarker.label}</span>{marker?.content ?? marker?.label}{statusSlot}<ToolFailureReason event={event} />{!waiting && <><ToolOutcomeFacts event={event} />{!open && !fullscreen && <ToolOutcomeFacts event={event} details />}</>}{!expanded && live && <LiveLine event={event} testId={event.kind === "command" ? "chat-live-command-output" : undefined} />}{tail}{subtitle}{locations?.map(loc => <div key={loc.path}>{shortLocationLabel(loc.path, loc.line)}</div>)}</> } : undefined}
          items={[...readerItems, ...menuItems]} /></span>
      </div>
      {primaryContent && (showPrimaryContentCollapsed || open || fullscreen) && <div className="px-3 pb-2">{primaryContent}</div>}
      <BoundedMessageContent collapsedHeight={communication ? "160px" : "600px"}
        id={detailsId}
        role="region"
        aria-label={disclosureLabel ?? t("Tool details")}
        hidden={!open && !fullscreen}
        className={communication || inlineRow ? "px-3 pb-3 pt-0.5" : "pb-2 pl-12 pr-3 pt-0.5"}
        style={{ boxSizing: "border-box" }}
      >
        {open || fullscreen ? (
          <RowMenuIsolate>
            {!waiting && <>
              <ToolOutcomeFacts event={event} details />
              {!showHeaderFacts && <ToolOutcomeFacts event={event} />}
            </>}
            {children}
            {images?.length ? <AttachmentStrip images={images} files={[]} captioned={false} /> : null}
            {technicalOpen && showTechnicalDetails && <><div className="mt-2 text-[10.5px]" style={{ color: "var(--ct-muted-fg)" }}>Command</div><BoundedMessageContent collapsedHeight="12rem" as="pre"
              data-testid="message-raw-content" className="mt-2 whitespace-pre-wrap break-words font-mono text-xs"
              style={{ color: "var(--ct-muted-fg)" }}><LinkifiedText text={event.detail || rawToolPayload(event)} /></BoundedMessageContent></>}
          </RowMenuIsolate>
        ) : null}
      </BoundedMessageContent>
    </div>
    )}</ExpandableReader>
  );
}

export function ToolCardActionButton({ label, onClick, testId, primary = false, ariaLabel, compactIcon = false }: { label: string; onClick: () => void; testId?: string; primary?: boolean; ariaLabel?: string; compactIcon?: boolean }) {
  return (
    <button
      type="button"
      data-testid={testId}
      title={label}
      aria-label={ariaLabel}
      onClick={onClick}
      className={primary ? "ct-bar-pill ct-bar-pill--primary w-fit" : "ct-tool-action"}
      style={primary ? { height: 22 } : undefined}
    >
      <span className={compactIcon ? "@max-[560px]:hidden" : undefined}>{label}</span>
      {!primary && <ArrowUpRight aria-hidden="true" size={12} />}
    </button>
  );
}
