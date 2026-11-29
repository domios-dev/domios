import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronRight, Shield, X } from "lucide-react";
import { Segmented, type SegmentedOption } from "../shared/Segmented";
import { iconTileStyle, StatusInline } from "./HubCard";
import type { CardStatusKind } from "./storeModel";
import { monogramFor } from "./storeModel";

export const StoreSheetHostContext = createContext<HTMLElement | null>(null);

export type DetailSheetTab = "overview" | "settings";

const SHEET_TAB_OPTIONS: readonly SegmentedOption<DetailSheetTab>[] = [
  { value: "overview", label: "Overview" },
  { value: "settings", label: "Settings" },
];

export interface SheetAction {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  danger?: boolean;
  title?: string;
  testId?: string;
  pluginId?: string;
}

export interface SheetRowItem {
  key: string;
  label: string;
  meta?: string;
  icon?: ReactNode;
}

export function HubDetailSheet({
  open,
  title,
  titleTestId,
  subtitle,
  headerExtra,
  status,
  statusLabel,
  icon,
  iconAccent,
  onClose,
  primaryAction,
  secondaryActions = [],
  note,
  aboutTitle = "What it does",
  description,
  descriptionTestId,
  capabilities = [],
  accessTitle = "Access",
  accessRows = [],
  accessExtra,
  usedByTitle = "Used by",
  usedBy = [],
  overviewExtra,
  settingsTab,
  versionSummary,
  footerDangerAction,
  footerNote,
  activeTab: controlledTab,
  onActiveTabChange,
  children,
  testId,
  dataAttributes,
}: {
  open: boolean;
  title: string;
  titleTestId?: string;
  subtitle: ReactNode;
  headerExtra?: ReactNode;
  status?: CardStatusKind | null;
  statusLabel?: string;
  icon?: ReactNode;
  iconAccent?: string | null;
  onClose: () => void;
  primaryAction?: SheetAction | null;
  secondaryActions?: readonly SheetAction[];
  note?: ReactNode;
  aboutTitle?: string;
  description?: string | null;
  descriptionTestId?: string;
  capabilities?: readonly (string | SheetRowItem)[];
  accessTitle?: string;
  accessRows?: readonly (string | SheetRowItem)[];
  accessExtra?: ReactNode;
  usedByTitle?: string;
  usedBy?: readonly SheetRowItem[];
  overviewExtra?: ReactNode;
  settingsTab?: ReactNode;
  versionSummary?: ReactNode;
  footerDangerAction?: SheetAction | null;
  footerNote?: ReactNode;
  activeTab?: DetailSheetTab;
  onActiveTabChange?: (tab: DetailSheetTab) => void;
  children?: ReactNode;
  testId?: string;
  dataAttributes?: Record<string, string | undefined>;
}) {
  const sheetHost = useContext(StoreSheetHostContext);
  const [internalTab, setInternalTab] = useState<DetailSheetTab>("overview");
  const [scrolled, setScrolled] = useState(false);

  const hasSettings = Boolean(settingsTab);
  const activeTab: DetailSheetTab = hasSettings ? (controlledTab ?? internalTab) : "overview";
  const setTab = (next: DetailSheetTab) => {
    setInternalTab(next);
    onActiveTabChange?.(next);
  };

  useEffect(() => {
    setInternalTab("overview");
    setScrolled(false);
  }, [title, open]);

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

  const hasActions = Boolean(primaryAction) || secondaryActions.length > 0;
  const isTwoActionSplit = Boolean(primaryAction) && secondaryActions.length === 1;
  const hasAccess = accessRows.length > 0 || Boolean(accessExtra);

  const renderPrimaryButton = () =>
    primaryAction ? (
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
    ) : null;

  const renderSecondaryButtons = () =>
    secondaryActions.map((action) => (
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
    ));

  const renderActions = (layout: "desktop" | "mobile") =>
    hasActions ? (
      <div className={`store-sheet-actions${layout === "mobile" && isTwoActionSplit ? " is-split" : ""}`}>
        {layout === "mobile" && isTwoActionSplit ? (
          <>
            {renderSecondaryButtons()}
            {renderPrimaryButton()}
          </>
        ) : (
          <>
            {renderPrimaryButton()}
            {renderSecondaryButtons()}
          </>
        )}
      </div>
    ) : null;

  const sheetNode = (
    <aside
      className="store-sheet"
      role="dialog"
      aria-label={`${title} details`}
      data-testid={testId ?? "store-detail-sheet"}
      data-scrolled={scrolled ? "true" : undefined}
      {...dataAttributes}
    >
      <div className="store-sheet-sticky-top" data-scrolled={scrolled ? "true" : undefined}>
        <div className="store-sheet-head">
          <div
            className={`store-icon-56${iconAccent ? " has-accent" : ""}`}
            style={iconTileStyle(iconAccent)}
            aria-hidden="true"
          >
            {icon ?? monogramFor(title)}
          </div>
          <div className="store-sheet-title-col">
            <h3 className="store-sheet-title" data-testid={titleTestId}>
              {title}
            </h3>
            <div className="store-sheet-sub">{subtitle}</div>
            {headerExtra && <div className="store-sheet-header-extra">{headerExtra}</div>}
            {status && (
              <div className="store-sheet-status-line">
                <StatusInline status={status} label={statusLabel} />
              </div>
            )}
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

        <div className="store-sheet-actions-desktop">{renderActions("desktop")}</div>

        {hasSettings && (
          <div className="store-sheet-tabs-wrap">
            <Segmented
              value={activeTab}
              options={SHEET_TAB_OPTIONS}
              onChange={setTab}
              height={28}
              className="store-sheet-tabs"
              aria-label="Detail sections"
              data-testid="store-sheet-tabs"
            />
          </div>
        )}
      </div>

      <div
        className="store-sheet-body"
        onScroll={(event) => {
          const next = event.currentTarget.scrollTop > 0;
          if (next !== scrolled) setScrolled(next);
        }}
      >
        {activeTab === "overview" ? (
          <div className="store-sheet-overview" data-testid="store-sheet-overview">
            {note && (
              <p className="store-sheet-note" data-testid="store-sheet-note">
                {note}
              </p>
            )}

            {(description || capabilities.length > 0) && (
              <section className="store-sheet-sec" aria-label={aboutTitle}>
                <h4 className="store-sheet-sec-title">{aboutTitle}</h4>
                {description && (
                  <p className="store-sheet-desc" data-testid={descriptionTestId}>
                    {description}
                  </p>
                )}
                {capabilities.length > 0 && (
                  <ul className="store-sheet-list">
                    {capabilities.map((cap) => {
                      const item: SheetRowItem =
                        typeof cap === "string"
                          ? { key: cap, label: cap, icon: <Check size={16} strokeWidth={1.75} className="store-sheet-row-icon" aria-hidden="true" /> }
                          : cap;
                      return (
                        <li key={item.key} className="store-sheet-row">
                          {item.icon ?? <Check size={16} strokeWidth={1.75} className="store-sheet-row-icon" aria-hidden="true" />}
                          <span className="store-sheet-row-text">{item.label}</span>
                          {item.meta && <span className="store-sheet-row-meta">{item.meta}</span>}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            )}

            {hasAccess && (
              <section className="store-sheet-sec" aria-label={accessTitle} data-testid="store-sheet-access">
                <h4 className="store-sheet-sec-title">{accessTitle}</h4>
                <ul className="store-sheet-list">
                  {accessRows.map((perm) => {
                    const item: SheetRowItem =
                      typeof perm === "string"
                        ? { key: perm, label: perm, icon: <Shield size={16} strokeWidth={1.75} className="store-sheet-row-icon" aria-hidden="true" /> }
                        : perm;
                    return (
                      <li key={item.key} className="store-sheet-row">
                        {item.icon ?? <Shield size={16} strokeWidth={1.75} className="store-sheet-row-icon" aria-hidden="true" />}
                        <span className="store-sheet-row-text">{item.label}</span>
                      </li>
                    );
                  })}
                  {accessExtra}
                </ul>
              </section>
            )}

            {usedBy.length > 0 && (
              <section className="store-sheet-sec" aria-label={usedByTitle} data-testid="store-sheet-used-by">
                <h4 className="store-sheet-sec-title">{usedByTitle}</h4>
                <ul className="store-sheet-list">
                  {usedBy.map((row) => (
                    <li key={row.key} className="store-sheet-row">
                      {row.icon}
                      <span className="store-sheet-row-text">{row.label}</span>
                      {row.meta && <span className="store-sheet-row-meta">{row.meta}</span>}
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {overviewExtra}
            {children}

            {versionSummary && (
              <section className="store-sheet-sec">
                <details className="store-sheet-details" data-testid="store-sheet-version">
                  <summary>
                    <ChevronRight size={12} strokeWidth={2} className="store-sheet-details-chevron" aria-hidden="true" />
                    <span>Version and changes</span>
                  </summary>
                  <div className="store-sheet-details-body">{versionSummary}</div>
                </details>
              </section>
            )}

            {(footerDangerAction || footerNote) && (
              <section className="store-sheet-sec store-sheet-footer-danger">
                {footerDangerAction && (
                  <button
                    type="button"
                    className="store-danger-text-btn"
                    data-testid={footerDangerAction.testId}
                    data-plugin-id={footerDangerAction.pluginId}
                    disabled={footerDangerAction.disabled}
                    title={footerDangerAction.title}
                    onClick={footerDangerAction.onClick}
                  >
                    {footerDangerAction.label}
                  </button>
                )}
                {footerNote && (
                  <p className="store-sheet-note" data-testid="store-sheet-note">
                    {footerNote}
                  </p>
                )}
              </section>
            )}
          </div>
        ) : (
          <div className="store-sheet-settings" data-testid="store-sheet-settings">
            {settingsTab}
          </div>
        )}
      </div>

      {hasActions && <div className="store-sheet-actions-mobile">{renderActions("mobile")}</div>}
    </aside>
  );

  return sheetHost ? createPortal(sheetNode, sheetHost) : sheetNode;
}
