import { ExpandableReader } from "../ExpandableReader";
import { BoundedMessageContent } from "../BoundedMessageContent";
import { toolCommandLabel, type ToolEvent, t } from "@codeterm/chat-core";
import { ArrowUpRight, CircleStop, Copy, MessageSquarePlus, SquareTerminal } from "lucide-react";
import { useCompactToolRow } from "../useCompactToolRow";
import { CardChevron } from "../CompactCard";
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
import { MotionSpinner } from "../motion/MotionSpinner";
import { isLiveToolEvent, LiveLine } from "./LivePreview";

interface ToolCardFrameProps {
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
  title?: ReactNode;
  subtitle?: ReactNode;
  summary?: ReactNode;
  metric?: ReactNode;
  chips?: ReactNode;
  tail?: ReactNode;
  action?: ReactNode;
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

export function ToolCardFrame({ testId = "chat-tool-call", event, expanded, onToggle, children, primaryContent, title, subtitle, summary, metric, chips, tail, action, variant = "smart", visualOverride, askLabel, disclosureLabel, disclosureToggleLabel, menu, minHeight, communication = false, showTechnicalDetails = true, showHeaderFacts = true, headerTestId, statusTestId = "toolcard-status", statusLabel, statusSlot, expandable = true, waiting = false }: ToolCardFrameProps) {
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
  const StatusGlyph = outcome.glyph;
  const error = status === "error";
  const inlineCommand = event.kind === "command";
  const codeSubject = !communication && ((inlineCommand && !event.description) || event.kind === "read");
  const quietOperation = !communication && variant !== "codeterm"
    && (event.kind === "read" || event.kind === "search" || event.kind === "generic" || event.kind === "fetch");
  const inlineRow = !communication;
  const iconColor = quietOperation || stopKind ? "var(--ct-muted-fg)" : visual.color;
  const statusColor = status === "success" || status === "pending" || stopKind ? "var(--ct-muted-fg)" : outcome.color;
  const live = !waiting && !stopKind && isLiveToolEvent(event);
  const defaultStatusLabel = stopKind
    ? stopKind
    : status === "unresolved"
      ? t("no result")
      : live
        ? t("running")
        : t(outcome.label);
  const statusIcon = <span data-testid={statusTestId} role="status" className={status === "success" ? "sr-only" : "ct-tool-status-icon flex w-4 shrink-0 items-center justify-center"} aria-label={statusLabel ?? defaultStatusLabel} style={{ color: statusColor }}>
    {status !== "success" && (status === "pending"
      ? <MotionSpinner size={12} />
      : <StatusGlyph aria-hidden="true" size={14} />)}
  </span>;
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
    (!inlineCommand && rawSummary.trim() !== "" && rawSummary.trim() === labelText.trim())
    || (Boolean(locations) && rawSummary.trim() === locationText)
  );
  const resolvedSummary = summary === "" || duplicateSummary
    ? null
    : rawSummary || (label ? null : t("Tool activity"));
  const linkedSummary = typeof resolvedSummary === "string" && hasLinkifiableUrl(resolvedSummary);
  const baseMenu = menu ?? toolMenuItems(event, askLabel ?? visual.label, host);
  const menuItems: readonly ChatCardMenuItem[] = showTechnicalDetails ? [...baseMenu, {
    label: t("Details"),
    kind: "details",
    icon: <SquareTerminal size={14} aria-hidden />,
    checked: technicalOpen,
    onSelect: () => { setTechnicalOpen(value => !value); if (!expanded) onToggle(); },
  }] : baseMenu;
  const canExpand = expandable || technicalOpen || Boolean(images?.length) || menuItems.length > 0;
  const open = expanded && canExpand;
  const quiet = !error && !open && variant !== "codeterm";
  const cardDisclosureLabel = communication && disclosureToggleLabel
    ? open ? disclosureToggleLabel.expanded : disclosureToggleLabel.collapsed
    : open ? t("Collapse card") : t("Expand card");

  return (
    <ExpandableReader label={labelText} enabled={canExpand} openerPlacement="header" ownsMenu>{(fullscreen, opener, _openReader, readerItems) => (
    <div
      data-testid={testId}
      data-tool-status={status}
      data-tool-kind={event.kind}
      data-expanded={open}
      data-compact={compact}
      data-live={live || undefined}
      className={`ct-card group/toolcard mx-auto mb-1.5 w-full max-w-4xl min-w-0 overflow-hidden${communication ? " ct-communication-card" : ""}${inlineRow ? " ct-command-inline ct-tool-frame" : ""}${quiet ? " ct-card--quiet" : ""}${error ? " ct-card--error" : ""}`}
      style={{ minHeight, "--ct-card-tone": error || quietOperation || stopKind ? "var(--ct-muted-fg)" : visual.color } as CSSProperties}
    >
      <div data-testid={headerTestId} className={`ct-card__header flex min-w-0 items-center gap-2.5 px-3 py-2 text-left text-xs${inlineRow ? " ct-command-inline__head" : ""}`}
        onClick={canExpand ? (event) => {
          if (event.target instanceof Element && !event.target.closest('button, a, input, select, textarea, [role="button"]')) onToggle();
        } : undefined}>
        <button
          type="button"
          tabIndex={communication ? -1 : undefined}
          aria-label={disclosureToggleLabel
            ? expanded ? disclosureToggleLabel.expanded : disclosureToggleLabel.collapsed
            : disclosureLabel
              ? (expanded ? t("Hide {label}", { label: disclosureLabel }) : t("Show {label}", { label: disclosureLabel }))
              : expanded ? t("Collapse tool details") : t("Expand tool details")}
          aria-expanded={canExpand ? open : undefined}
          aria-controls={canExpand ? detailsId : undefined}
          disabled={!canExpand}
          onClick={onToggle}
          className={`flex min-w-0 ${linkedSummary ? "shrink-0" : "flex-1"} overflow-hidden gap-2 text-left ${subtitle ? "items-start" : "items-center"}`}
        >
          <span className="ct-card__icon" style={{ color: iconColor, ...(subtitle ? { height: 20, alignSelf: "flex-start" as const } : {}) }}>
            {status !== "success" && statusSlot == null ? statusIcon : <Glyph aria-hidden="true" size={16} strokeWidth={2} style={{ color: iconColor }} />}
            {status === "success" && statusSlot == null && statusIcon}
          </span>
          <span className={subtitle
            ? "ct-tool-labels flex min-w-0 flex-1 flex-col items-start gap-0 overflow-hidden text-[12.5px] leading-[18px]"
            : communication
              ? "ct-tool-labels flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5 overflow-hidden text-[12.5px]"
              : "ct-tool-labels flex min-w-0 flex-1 items-baseline gap-2 overflow-hidden text-[12.5px]"} style={{ fontFamily: "var(--ct-font-ui)" }}>
            {label && <span className={inlineCommand ? "sr-only" : `${communication ? "min-w-0 max-w-full shrink" : "max-w-[60%] shrink-0"} truncate font-medium`} style={{ color: "var(--ct-fg)" }}>{label}</span>}
            {subtitle && <span className="max-w-full truncate text-[10.5px] font-normal leading-[14px]" style={{ color: "color-mix(in srgb, var(--ct-muted-fg) 72%, transparent)" }}>{subtitle}</span>}
            {!linkedSummary && (
              <>
                <span title={typeof resolvedSummary === "string" ? resolvedSummary : undefined} className={resolvedSummary === null ? "hidden" : `ct-tool-subject min-w-0 max-w-full truncate${codeSubject ? " font-mono" : ""}`} data-testid="toolcard-summary" style={{ color: "var(--ct-fg)" }}>{resolvedSummary}</span>
                {showHeaderFacts && <ToolOutcomeFacts event={event} />}
                {showHeaderFacts && !expanded && live && <LiveLine event={event} testId={event.kind === "command" ? "chat-live-command-output" : undefined} />}
                {metric ?? chips}
              </>
            )}
          </span>
        </button>
        {linkedSummary && (
          <span className="ct-tool-labels flex min-w-0 flex-1 items-baseline gap-2 overflow-hidden text-[12.5px]" style={{ fontFamily: "var(--ct-font-ui)" }}>
            <span title={resolvedSummary} className={`ct-tool-subject min-w-0 max-w-full truncate${codeSubject ? " font-mono" : ""}`} data-testid="toolcard-summary" style={{ color: "var(--ct-fg)" }}>
              <LinkifiedText text={resolvedSummary} />
            </span>
            {showHeaderFacts && <ToolOutcomeFacts event={event} />}
            {showHeaderFacts && !expanded && live && <LiveLine event={event} testId={event.kind === "command" ? "chat-live-command-output" : undefined} />}
            {metric ?? chips}
          </span>
        )}
        {!expanded && !live && tail}
        {locations && (
          <span className="flex min-w-0 max-w-[40%] shrink items-center gap-2 overflow-hidden font-mono text-[11px]" style={{ color: "var(--ct-muted-fg)" }}>
            {locations.slice(0, 3).map((loc) => {
              const locLabel = shortLocationLabel(loc.path, loc.line);
              const full = loc.line !== undefined ? `${loc.path}:${loc.line}` : loc.path;
              return host.openFileChange ? (
                <button
                  key={full}
                  type="button"
                  data-testid="toolcard-location"
                  title={full}
                  onClick={(e) => { e.stopPropagation(); host.openFileChange?.(loc.path, "file", loc.line); }}
                  className="truncate text-left hover:underline focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--ct-accent)]"
                  style={{ color: "var(--ct-muted-fg)" }}
                >
                  {locLabel}
                </button>
              ) : (
                <span key={full} data-testid="toolcard-location" title={full} className="truncate">
                  {locLabel}
                </span>
              );
            })}
            {locations.length > 3 && <span className="shrink-0 text-[10.5px]">+{locations.length - 3}</span>}
          </span>
        )}
        {status === "unresolved" && (
          <span data-testid="toolcard-no-result" className="shrink-0 text-[10.5px]" style={{ color: "var(--ct-muted-fg)" }}>no result</span>
        )}
        {statusSlot != null && <span className="ct-tool-status-content">{statusSlot}</span>}
        {canExpand && <CardChevron expanded={open} label={cardDisclosureLabel} onToggle={onToggle} />}
      </div>
      {primaryContent && <div className="px-3 pb-2">{primaryContent}</div>}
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
            <div className="ct-chat-detail-actions">{action}{opener}<ChatCardMenu label={t("Actions for {name}", { name: labelText || t("tool call") })} items={[...readerItems, ...menuItems]} /></div>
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
