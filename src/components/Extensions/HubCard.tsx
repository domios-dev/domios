import type { KeyboardEvent, MouseEvent, ReactNode } from "react";
import type { CardStatusKind } from "./storeModel";
import { monogramFor } from "./storeModel";

export interface CardAction {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  title?: string;
  testId?: string;
  pluginId?: string;
}

export function StatusInline({
  status,
  label,
  testId,
  title,
}: {
  status: CardStatusKind | null | undefined;
  label?: string;
  testId?: string;
  title?: string;
}) {
  if (!status) return null;
  const text = label ?? status;
  const dotClass = status === "idle"
    ? "store-status-dot is-idle"
    : status === "error"
      ? "store-status-dot is-error"
      : "store-status-dot";
  return (
    <span className="store-status-inline" data-testid={testId} title={title} role="status" aria-label={title ?? text}>
      <span className={dotClass} aria-hidden="true" />
      <span>{text}</span>
    </span>
  );
}

export function HubCard({
  title,
  description,
  icon,
  status,
  statusLabel,
  statusTitle,
  statusTestId,
  meta,
  action,
  selected = false,
  onSelect,
  dataAttributes,
}: {
  title: string;
  description: string;
  icon?: ReactNode;
  status?: CardStatusKind | null;
  statusLabel?: string;
  statusTitle?: string;
  statusTestId?: string;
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
      className={`store-card${selected ? " is-selected" : ""}`}
      onClick={onSelect}
      onKeyDown={handleKeyDown}
      {...dataAttributes}
    >
      <div className="store-card-r1">
        <div className="store-icon-40" aria-hidden="true">
          {icon ?? monogramFor(title)}
        </div>
        <div className="store-card-title-wrap">
          <span className="store-card-title" title={title}>{title}</span>
          <StatusInline status={status} label={statusLabel} title={statusTitle} testId={statusTestId} />
        </div>
      </div>

      <p className="store-card-desc" title={description}>{description}</p>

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

export function HubFeaturedCard({
  title,
  description,
  adds,
  icon,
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
        <div className="store-icon-56" aria-hidden="true">
          {icon ?? monogramFor(title)}
        </div>
        <div className="store-featured-body">
          <div className="store-card-title" title={title}>{title}</div>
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
