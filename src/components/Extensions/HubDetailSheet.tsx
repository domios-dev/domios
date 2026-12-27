import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronRight, Shield } from "lucide-react";
import { SidePanelFrame } from "../Canvas/planView/SidePanelFrame";
import { DropdownMenu } from "../shared/DropdownMenu";
import { KebabGlyph } from "../shared/RowMenuButton";
import { usePresence, type PresenceMotion } from "../Canvas/usePresence";
import { Segmented, type SegmentedOption } from "../shared/Segmented";
import { iconTileStyle, StatusInline } from "./HubCard";
import type { CardStatusKind } from "./storeModel";
import { monogramFor } from "./storeModel";
import { msg, t } from "../../i18n";

export const StoreSheetHostContext = createContext<HTMLElement | null>(null);

export type DetailSheetTab = "overview" | "settings";

const STORE_SHEET_MOTION: PresenceMotion = {
  enter: "ct-plan-side-panel-in",
  exit: "ct-plan-side-panel-out",
};

const SHEET_TAB_OPTIONS: readonly SegmentedOption<DetailSheetTab>[] = [
  { value: "overview", label: msg("Overview") },
  { value: "settings", label: msg("Settings") },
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

export interface HubDetailSheetProps {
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
  /** Occasional actions, such as export, kept in the header ⋯ menu instead of beside the primary action. */
  overflowActions?: readonly SheetAction[];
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
}

export function HubDetailSheet(props: HubDetailSheetProps) {
  const { open, title, onClose, testId, dataAttributes } = props;
  const sheetHost = useContext(StoreSheetHostContext);
  const [internalTab, setInternalTab] = useState<DetailSheetTab>("overview");
  const [scrolled, setScrolled] = useState(false);

  const lastOpenPropsRef = useRef<HubDetailSheetProps | null>(null);
  if (open) {
    lastOpenPropsRef.current = props;
  }

  const openerRef = useRef<HTMLElement | null>(null);
  const finishExit = useCallback((panel: HTMLElement | null) => {
    lastOpenPropsRef.current = null;
    const opener = openerRef.current;
    openerRef.current = null;
    const active = document.activeElement;
    const focusLeftBehind = !active || active === document.body || Boolean(panel?.contains(active));
    if (opener?.isConnected && focusLeftBehind) {
      opener.focus();
    }
  }, []);

  const derivedKey = open
    ? [
        testId ?? "",
        dataAttributes?.["data-plugin-id"] ??
          dataAttributes?.["data-app-id"] ??
          dataAttributes?.["data-team-id"] ??
          "",
        title,
      ].join("|")
    : null;

  const presence = usePresence<string>(derivedKey, STORE_SHEET_MOTION, finishExit);

  // Capture the opener before SidePanelFrame's layout effect moves focus into the panel.
  const prevOpenKeyRef = useRef<string | null>(null);
  if (derivedKey !== prevOpenKeyRef.current) {
    prevOpenKeyRef.current = derivedKey;
    if (derivedKey !== null && typeof document !== "undefined") {
      const active = document.activeElement;
      if (
        active instanceof HTMLElement &&
        active !== document.body &&
        active !== document.documentElement &&
        !presence.ref.current?.contains(active)
      ) {
        openerRef.current = active;
      }
    }
  }

  const [contentTrack, setContentTrack] = useState<{ key: string | null; replaced: boolean }>({
    key: presence.item,
    replaced: false,
  });
  if (presence.item !== contentTrack.key) {
    setContentTrack({
      key: presence.item,
      replaced: contentTrack.key !== null && presence.item !== null && presence.state === "open",
    });
  }

  useEffect(() => {
    setInternalTab("overview");
    setScrolled(false);
  }, [presence.item]);

  useEffect(() => {
    if (!open || presence.state === "closing") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.key !== "Escape" && event.code !== "Escape") || event.defaultPrevented) return;
      const target = event.target;
      if (target instanceof Node && presence.ref.current?.contains(target)) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]')) {
        return;
      }
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, presence.state, presence.ref, onClose]);

  const view = open ? props : lastOpenPropsRef.current;
  if (!presence.state || !view) return null;

  const {
    title: viewTitle,
    titleTestId,
    subtitle,
    headerExtra,
    status,
    statusLabel,
    icon,
    iconAccent,
    onClose: viewOnClose,
    primaryAction,
    secondaryActions = [],
    overflowActions = [],
    note,
    aboutTitle = t("What it does"),
    description,
    descriptionTestId,
    capabilities = [],
    accessTitle = t("Access"),
    accessRows = [],
    accessExtra,
    usedByTitle = t("Used by"),
    usedBy = [],
    overviewExtra,
    settingsTab,
    versionSummary,
    footerDangerAction,
    footerNote,
    activeTab: controlledTab,
    onActiveTabChange,
    children,
    testId: viewTestId,
    dataAttributes: viewDataAttributes,
  } = view;

  const hasSettings = Boolean(settingsTab);
  const activeTab: DetailSheetTab = hasSettings ? (controlledTab ?? internalTab) : "overview";
  const setTab = (next: DetailSheetTab) => {
    setInternalTab(next);
    onActiveTabChange?.(next);
  };

  const hasActions = Boolean(primaryAction) || secondaryActions.length > 0;
  const hasToolbar = hasActions || hasSettings;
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
    <div className="plan-side-panel-layer" data-testid="store-side-panel-layer">
      <SidePanelFrame
        panelRef={presence.ref}
        state={presence.state}
        label={t("{title} details", { title: viewTitle })}
        closeLabel={t("Close details")}
        closeTestId="store-sheet-close"
        onClose={viewOnClose}
        contentKey={presence.item ?? undefined}
        replaced={contentTrack.replaced}
        className="store-sheet"
        bodyClassName="store-sheet-body"
        onBodyScroll={(event) => {
          const next = event.currentTarget.scrollTop > 0;
          if (next !== scrolled) setScrolled(next);
        }}
        data-testid={viewTestId ?? "store-detail-sheet"}
        data-scrolled={scrolled ? "true" : undefined}
        data-has-toolbar={hasToolbar ? "true" : "false"}
        {...viewDataAttributes}
        actions={overflowActions.length > 0 ? (
          <DropdownMenu
            menuLabel={t("More actions for {title}", { title: viewTitle })}
            placement="bottom-end"
            items={overflowActions.map((action) => ({
              label: action.label,
              disabled: action.disabled,
              danger: action.danger,
              title: action.title,
              "data-testid": action.testId,
              onClick: action.onClick,
            }))}
            trigger={
              <button type="button" className="plan-side-panel__action" data-testid="store-sheet-more"
                aria-label={t("More actions for {title}", { title: viewTitle })} title="More actions">
                <KebabGlyph />
              </button>
            }
          />
        ) : undefined}
        title={
          <div className="store-sheet-head">
            <div
              className={`store-icon-56${iconAccent ? " has-accent" : ""}`}
              style={iconTileStyle(iconAccent)}
              aria-hidden="true"
            >
              {icon ?? monogramFor(viewTitle)}
            </div>
            <div className="store-sheet-title-col">
              <h3 className="store-sheet-title" data-testid={titleTestId}>
                {viewTitle}
              </h3>
              <div className="store-sheet-sub">{subtitle}</div>
              {headerExtra && <div className="store-sheet-header-extra">{headerExtra}</div>}
              {status && (
                <div className="store-sheet-status-line">
                  <StatusInline status={status} label={statusLabel} />
                </div>
              )}
            </div>
          </div>
        }
        toolbar={
          hasToolbar ? (
            <div className="store-sheet-toolbar" data-scrolled={scrolled ? "true" : undefined}>
              <div className="store-sheet-actions-desktop">{renderActions("desktop")}</div>
              {hasSettings && (
                <div className="store-sheet-tabs-wrap">
                  <Segmented
                    value={activeTab}
                    options={SHEET_TAB_OPTIONS.map((opt) => ({ ...opt, label: t(opt.label) }))}
                    onChange={setTab}
                    height={28}
                    className="store-sheet-tabs"
                    aria-label={t("Detail sections")}
                    data-testid="store-sheet-tabs"
                  />
                </div>
              )}
            </div>
          ) : undefined
        }
        footer={
          hasActions ? (
            <div className="store-sheet-actions-mobile">{renderActions("mobile")}</div>
          ) : undefined
        }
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
      </SidePanelFrame>
    </div>
  );

  return sheetHost ? createPortal(sheetNode, sheetHost) : sheetNode;
}
