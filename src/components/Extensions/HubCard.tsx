import { useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { Square } from "lucide-react";
import { KebabGlyph } from "../shared/RowMenuButton";
import { AgentIcon } from "../AgentIcon";
import type { AppCardDragBinding } from "../Apps/AppDragCard";
import { AnchoredPopover } from "../shared/AnchoredPopover";
import { BusyState } from "../shared/BusyState";
import { DropdownMenu, type DropdownMenuEntry } from "../shared/DropdownMenu";
import type { CardStatusKind, LiveTeamMember } from "./storeModel";
import { monogramFor } from "./storeModel";
import { msg, t, tp } from "../../i18n";

export interface CardAction {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  title?: string;
  testId?: string;
  pluginId?: string;
}

export interface CardStopAction {
  onClick: () => void;
  busy?: boolean;
  disabled?: boolean;
  ariaLabel: string;
  title?: string;
  testId?: string;
}

const DEFAULT_STATUS_LABELS: Record<CardStatusKind, string> = {
  running: msg("running"),
  stopped: msg("stopped"),
  needs_setup: msg("needs setup"),
  idle: msg("idle"),
  error: msg("error"),
};

export function iconTileStyle(accent?: string | null): CSSProperties | undefined {
  if (!accent) return undefined;
  return { "--tile-accent": accent } as CSSProperties;
}

export interface StatusTooltipItem {
  label: string;
  icon?: ReactNode;
}

export function StopAppButton({
  onClick,
  busy = false,
  disabled = false,
  ariaLabel,
  title = t("Stop app"),
  testId = "store-app-stop-btn",
}: CardStopAction) {
  return (
    <button
      type="button"
      className="store-stop-btn"
      data-testid={testId}
      aria-label={ariaLabel}
      title={title}
      disabled={disabled || busy}
      onClick={(event) => {
        event.stopPropagation();
        onClick();
      }}
    >
      {busy ? (
        <BusyState inline hideLabel phase="work" aria-hidden="true" />
      ) : (
        <Square size={10} fill="currentColor" strokeWidth={0} aria-hidden="true" />
      )}
    </button>
  );
}

export function StatusInline({
  status,
  label,
  testId,
  title,
  tooltipLines,
  tooltipItems,
}: {
  status: CardStatusKind | null | undefined;
  label?: string;
  testId?: string;
  title?: string;
  tooltipLines?: readonly string[];
  tooltipItems?: readonly StatusTooltipItem[];
}) {
  const statusRef = useRef<HTMLSpanElement | null>(null);
  const [tipOpen, setTipOpen] = useState(false);
  if (!status) return null;
  const text = label ?? t(DEFAULT_STATUS_LABELS[status]);
  const dotClass =
    status === "idle" || status === "stopped"
      ? "store-status-dot is-idle"
      : status === "error"
        ? "store-status-dot is-error"
        : status === "needs_setup"
          ? "store-status-dot is-warn"
          : "store-status-dot";
  const resolvedTipItems: readonly StatusTooltipItem[] =
    tooltipItems && tooltipItems.length > 0
      ? tooltipItems
      : tooltipLines && tooltipLines.length > 0
        ? tooltipLines.map((line) => ({ label: line }))
        : [];
  const hasInstantTip = resolvedTipItems.length > 0;
  const inlineClass = [
    "store-status-inline",
    status === "needs_setup" ? "is-warn" : "",
    hasInstantTip ? "has-tooltip" : "",
  ]
    .filter(Boolean)
    .join(" ");
  const accessibleLabel =
    title ?? (hasInstantTip ? `${text}: ${resolvedTipItems.map((i) => i.label).join(", ")}` : text);
  const showTip = hasInstantTip ? () => setTipOpen(true) : undefined;
  const hideTip = hasInstantTip ? () => setTipOpen(false) : undefined;
  return (
    <span
      ref={statusRef}
      className={inlineClass}
      data-testid={testId}
      title={hasInstantTip ? undefined : title}
      role="status"
      aria-label={accessibleLabel}
      onMouseEnter={showTip}
      onMouseLeave={hideTip}
      onFocus={showTip}
      onBlur={hideTip}
    >
      <span className={dotClass} aria-hidden="true" />
      <span>{text}</span>
      <AnchoredPopover
        open={hasInstantTip && tipOpen}
        anchor={statusRef}
        placement="bottom-end"
        gap={6}
        style={{ pointerEvents: "none" }}
      >
        <span className="store-status-tooltip" role="tooltip" data-testid="store-status-tooltip">
          {resolvedTipItems.map((item, idx) => (
            <span key={`${item.label}-${idx}`} className="store-status-tooltip-line">
              {item.icon && (
                <span className="store-status-tooltip-glyph" aria-hidden="true">
                  {item.icon}
                </span>
              )}
              <span className="store-status-tooltip-text">{item.label}</span>
            </span>
          ))}
        </span>
      </AnchoredPopover>
    </span>
  );
}

export function TeamMemberStack({
  members,
  surface = "card",
}: {
  members: readonly LiveTeamMember[];
  surface?: "card" | "sheet";
}) {
  const harnessMembers = members.filter(
    (member): member is LiveTeamMember & { agentType: string } => Boolean(member.agentType?.trim()),
  );
  if (harnessMembers.length === 0) return null;
  const shown = harnessMembers.slice(0, 4);
  const overflow = harnessMembers.length - shown.length;
  return (
    <span
      className={`store-member-stack${surface === "sheet" ? " is-sheet" : ""}`}
      data-testid="store-team-member-stack"
      aria-label={tp("{count} team agent", "{count} team agents", harnessMembers.length, {
        count: harnessMembers.length,
      })}
    >
      {shown.map((member) => (
        <span key={member.tabId} className="store-member-avatar" title={`${member.title} (${member.role})`}>
          <AgentIcon providerId={member.agentType} title={member.title} style={{ fontSize: 12 }} />
        </span>
      ))}
      {overflow > 0 && <span className="store-member-overflow">+{overflow}</span>}
    </span>
  );
}

export function HubCard({
  title,
  description,
  icon,
  iconAccent,
  status,
  statusLabel,
  statusTitle,
  statusTooltipLines,
  statusTooltipItems,
  statusTestId,
  meta,
  action,
  stopAction,
  menuItems,
  menuLabel,
  menuButtonTestId,
  menuTestId,
  selected = false,
  onSelect,
  drag,
  dataAttributes,
}: {
  title: string;
  description: string;
  icon?: ReactNode;
  iconAccent?: string | null;
  status?: CardStatusKind | null;
  statusLabel?: string;
  statusTitle?: string;
  statusTooltipLines?: readonly string[];
  statusTooltipItems?: readonly StatusTooltipItem[];
  statusTestId?: string;
  meta?: ReactNode;
  action?: CardAction | null;
  stopAction?: CardStopAction | null;
  menuItems?: DropdownMenuEntry[];
  menuLabel?: string;
  menuButtonTestId?: string;
  menuTestId?: string;
  selected?: boolean;
  onSelect: () => void;
  drag?: AppCardDragBinding | null;
  dataAttributes?: Record<string, string | undefined>;
}) {
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return;
    if (drag) {
      if (drag.isDragging || event.code === "Space") {
        drag.onKeyDown(event);
        return;
      }
      if (event.code === "Enter") {
        event.preventDefault();
        onSelect();
      }
      return;
    }
    if (event.code === "Enter" || event.code === "Space") {
      event.preventDefault();
      onSelect();
    }
  };

  const handleClick = () => {
    if (drag?.consumeSuppressedClick()) return;
    onSelect();
  };

  const handleActionClick = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    action?.onClick();
  };

  const trimmedDescription = description.trim();

  return (
    <div
      ref={drag?.ref}
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      aria-roledescription={drag?.attributes["aria-roledescription"]}
      aria-describedby={drag?.attributes["aria-describedby"]}
      data-dnd-id={drag?.id}
      data-card-dragging={drag?.isDragging || undefined}
      className={`store-card${selected ? " is-selected" : ""}${drag ? ` ${drag.className}` : ""}`}
      onClick={handleClick}
      onMouseDown={drag?.onMouseDown}
      onTouchStart={drag?.onTouchStart}
      onKeyDown={handleKeyDown}
      {...dataAttributes}
    >
      <div className="store-card-r1">
        <div
          className={`store-icon-40${iconAccent ? " has-accent" : ""}`}
          style={iconTileStyle(iconAccent)}
          aria-hidden="true"
        >
          {icon ?? monogramFor(title)}
        </div>
        <div className="store-card-title-wrap">
          <span className="store-card-title" title={title}>
            {title}
          </span>
          <StatusInline
            status={status}
            label={statusLabel}
            title={statusTitle}
            tooltipLines={statusTooltipLines}
            tooltipItems={statusTooltipItems}
            testId={statusTestId}
          />
        </div>
      </div>

      {trimmedDescription && (
        <p className="store-card-desc" title={trimmedDescription}>
          {trimmedDescription}
        </p>
      )}

      <div className="store-card-r3">
        <span className="store-meta-line">{meta}</span>
        {(stopAction || action || (menuItems && menuItems.length > 0)) && (
          <div className="store-card-actions">
            {stopAction && <StopAppButton {...stopAction} />}
            {menuItems && menuItems.length > 0 && (
              <DropdownMenu
                items={menuItems}
                menuLabel={menuLabel ?? t("Actions for {title}", { title })}
                menuTestId={menuTestId}
                placement="bottom-end"
                trigger={
                  <button
                    type="button"
                    className="store-card-menu-btn"
                    data-testid={menuButtonTestId ?? "store-card-menu-btn"}
                    aria-label={menuLabel ?? t("More actions for {title}", { title })}
                    title="More actions"
                  >
                    <KebabGlyph />
                  </button>
                }
              />
            )}
            {action && (
              <button
                type="button"
                className="store-btn-sec"
                data-testid={action.testId}
                data-plugin-id={action.pluginId}
                disabled={action.disabled}
                title={action.title}
                onClick={handleActionClick}
              >
                {action.label}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export function HubFeaturedCard({
  title,
  description,
  adds,
  icon,
  iconAccent,
  meta,
  action,
  selected = false,
  onSelect,
  dataAttributes,
}: {
  title: string;
  description: string;
  adds?: string | null;
  icon?: ReactNode;
  iconAccent?: string | null;
  meta: ReactNode;
  action?: CardAction | null;
  selected?: boolean;
  onSelect: () => void;
  dataAttributes?: Record<string, string | undefined>;
}) {
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.code === "Enter" || event.code === "Space") {
      event.preventDefault();
      onSelect();
    }
  };

  const handleActionClick = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    action?.onClick();
  };

  return (
    <div
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      className={`store-card is-featured${selected ? " is-selected" : ""}`}
      onClick={onSelect}
      onKeyDown={handleKeyDown}
      {...dataAttributes}
    >
      <div className="store-featured-top">
        <div
          className={`store-icon-56${iconAccent ? " has-accent" : ""}`}
          style={iconTileStyle(iconAccent)}
          aria-hidden="true"
        >
          {icon ?? monogramFor(title)}
        </div>
        <div className="store-featured-body">
          <div className="store-card-title" title={title}>
            {title}
          </div>
          <p className="store-featured-val">{description}</p>
          {adds && <p className="store-featured-adds">{adds}</p>}
        </div>
      </div>

      <div className="store-card-r3">
        <span className="store-meta-line">{meta}</span>
        {action && (
          <button
            type="button"
            className="store-btn-sec"
            data-testid={action.testId}
            data-plugin-id={action.pluginId}
            disabled={action.disabled}
            title={action.title}
            onClick={handleActionClick}
          >
            {action.label}
          </button>
        )}
      </div>
    </div>
  );
}

export function HubAgentTile({
  title,
  icon,
  iconAccent,
  needsSetup = false,
  selected = false,
  onSelect,
  dataAttributes,
}: {
  title: string;
  icon?: ReactNode;
  iconAccent?: string | null;
  needsSetup?: boolean;
  selected?: boolean;
  onSelect: () => void;
  dataAttributes?: Record<string, string | undefined>;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      className={`store-agent-tile${selected ? " is-selected" : ""}`}
      onClick={onSelect}
      {...dataAttributes}
    >
      <span
        className={`store-agent-tile-icon${iconAccent ? " has-accent" : ""}`}
        style={iconTileStyle(iconAccent)}
        aria-hidden="true"
      >
        {icon ?? monogramFor(title)}
      </span>
      <span className="store-agent-tile-name" title={title}>
        {title}
      </span>
      {needsSetup && (
        <span className="store-agent-tile-status" role="status">
          <span className="store-status-dot is-warn" aria-hidden="true" />
          <span>needs setup</span>
        </span>
      )}
    </button>
  );
}

export function HubSystemRow({
  title,
  summary,
  version,
  icon,
  iconAccent,
  selected = false,
  onSelect,
  dataAttributes,
}: {
  title: string;
  summary: string;
  version: string;
  icon?: ReactNode;
  iconAccent?: string | null;
  selected?: boolean;
  onSelect: () => void;
  dataAttributes?: Record<string, string | undefined>;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      className={`store-system-row${selected ? " is-selected" : ""}`}
      onClick={onSelect}
      {...dataAttributes}
    >
      <span
        className={`store-icon-24${iconAccent ? " has-accent" : ""}`}
        style={iconTileStyle(iconAccent)}
        aria-hidden="true"
      >
        {icon ?? monogramFor(title)}
      </span>
      <span className="store-system-row-name">{title}</span>
      <span className="store-system-row-summary" title={summary}>
        {summary}
      </span>
      {version && <span className="store-system-row-ver">{version}</span>}
    </button>
  );
}
