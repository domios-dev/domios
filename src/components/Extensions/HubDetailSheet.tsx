import { createContext, useContext, useEffect, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { StatusInline } from "./HubCard";
import type { CardStatusKind } from "./storeModel";
import { monogramFor } from "./storeModel";

export const StoreSheetHostContext = createContext<HTMLElement | null>(null);

export interface SheetAction {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  danger?: boolean;
  title?: string;
  testId?: string;
  pluginId?: string;
}

export interface SheetUsedByRow {
  key: string;
  label: string;
  icon?: ReactNode;
}

export function HubDetailSheet({
  open,
  title,
  titleTestId,
  subtitle,
  status,
  statusLabel,
  icon,
  onClose,
  primaryAction,
  secondaryActions = [],
  extraActions,
  note,
  description,
  descriptionTestId,
  capabilities = [],
  permissions = [],
  usedBy = [],
  versionSummary,
  children,
  testId,
  dataAttributes,
}: {
  open: boolean;
  title: string;
  titleTestId?: string;
  subtitle: ReactNode;
  status?: CardStatusKind | null;
  statusLabel?: string;
  icon?: ReactNode;
  onClose: () => void;
  primaryAction?: SheetAction | null;
  secondaryActions?: readonly SheetAction[];
  extraActions?: ReactNode;
  note?: ReactNode;
  description?: string | null;
  descriptionTestId?: string;
  capabilities?: readonly string[];
  permissions?: readonly string[];
  usedBy?: readonly SheetUsedByRow[];
  versionSummary?: ReactNode;
  children?: ReactNode;
  testId?: string;
  dataAttributes?: Record<string, string | undefined>;
}) {
  const sheetHost = useContext(StoreSheetHostContext);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" || event.code === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const sheetNode = (
    <aside
      className="store-sheet"
      role="dialog"
      aria-label={`${title} details`}
      data-testid={testId ?? "store-detail-sheet"}
      {...dataAttributes}
    >
      <div className="store-sheet-head">
        <div className="store-icon-56" aria-hidden="true">
          {icon ?? monogramFor(title)}
        </div>
        <div className="store-sheet-title-col">
          <h3 className="store-sheet-title" data-testid={titleTestId}>{title}</h3>
          <div className="store-sheet-sub">
            {subtitle}
            <StatusInline status={status} label={statusLabel} />
          </div>
        </div>
        <button
          type="button"
          className="store-sheet-close"
          aria-label="Close details"
          data-testid="store-sheet-close"
          onClick={onClose}
        >
          <X size={15} aria-hidden="true" />
        </button>
      </div>

      {(primaryAction || secondaryActions.length > 0 || extraActions) && (
        <div className="store-sheet-actions">
          {primaryAction && (
            <button
              type="button"
              className="store-btn-pri"
              data-testid={primaryAction.testId}
              data-plugin-id={primaryAction.pluginId}
              disabled={primaryAction.disabled}
              title={primaryAction.title}
              onClick={primaryAction.onClick}
            >
              {primaryAction.label}
            </button>
          )}
          {secondaryActions.map((action) => (
            <button
              key={action.label}
              type="button"
              className={`store-btn-sec is-sheet${action.danger ? " is-danger" : ""}`}
              data-testid={action.testId}
              data-plugin-id={action.pluginId}
              disabled={action.disabled}
              title={action.title}
              onClick={action.onClick}
            >
              {action.label}
            </button>
          ))}
          {extraActions}
        </div>
      )}

      {note && <p className="store-sheet-note" data-testid="store-sheet-note">{note}</p>}

      {(description || capabilities.length > 0) && (
        <section className="store-sheet-sec" aria-label="What it does">
          <h4 className="store-sheet-sec-title">What it does</h4>
          {description && (
            <p className="store-sheet-desc" data-testid={descriptionTestId}>
              {description}
            </p>
          )}
          {capabilities.length > 0 && (
            <ul className="store-sheet-list">
              {capabilities.map((cap) => (
                <li key={cap}>· {cap}</li>
              ))}
            </ul>
          )}
        </section>
      )}

      {permissions.length > 0 && (
        <section className="store-sheet-sec" aria-label="What it can access">
          <h4 className="store-sheet-sec-title">What it can access</h4>
          <ul className="store-sheet-list">
            {permissions.map((perm) => (
              <li key={perm}>· {perm}</li>
            ))}
          </ul>
        </section>
      )}

      {usedBy.length > 0 && (
        <section className="store-sheet-sec" aria-label="Used by" data-testid="store-sheet-used-by">
          <h4 className="store-sheet-sec-title">Used by</h4>
          <ul className="store-sheet-list">
            {usedBy.map((row) => (
              <li key={row.key} className="store-sheet-row">
                {row.icon}
                <span>{row.label}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {children}

      {versionSummary && (
        <section className="store-sheet-sec">
          <details className="store-sheet-details" data-testid="store-sheet-version">
            <summary>Version and changes</summary>
            <div className="store-sheet-details-body">{versionSummary}</div>
          </details>
        </section>
      )}
    </aside>
  );

  return sheetHost ? createPortal(sheetNode, sheetHost) : sheetNode;
}
