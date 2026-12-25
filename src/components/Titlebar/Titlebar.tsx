import { useCallback, useRef, useState, type Ref } from "react";
import type { ApiConfig, ThemeConfig } from "../../lib/types";
import { HamburgerIcon } from "../Icons";

import { IS_WEB } from "../../lib/webApi";
import { UI_TRAY_DIVIDER } from "../shared/design";
import { KeepAwakeTray } from "./KeepAwakeTray";
import { PhoneDoorPopover, PhoneDoorTray } from "../PhoneDoor/PhoneDoorTray";
import { PluginTray } from "./PluginTray";
import { ExtensionsTray } from "./ExtensionsTray";
import { AnalyticsTray } from "./AnalyticsTray";
import { AccountTray } from "./AccountTray";
import { RateUsTray } from "./RateUsTray";
import { SettingsMenu } from "./SettingsMenu";
import { requestStoreSection } from "../Extensions/ExtensionsView";
import type { SettingsLinkId } from "../Settings/sections";
import { NotificationToastContainer } from "../Notifications/NotificationToast";
import type { Notification } from "../../lib/types";
import { NotificationBell } from "../Notifications/NotificationBell";
import { developmentBuildLabel } from "./buildIdentity";
import { DevBuildDot } from "./DevBuildDot";
import { useWindowFrameState, WindowControls } from "./WindowControls";
import "./Titlebar.css";
import { WebPeerPicker } from "../WebPeerPicker/WebPeerPicker";
import { FirstRunControls } from "../AgentPicker/FirstRunControls";
import { usePhoneViewport } from "../../hooks/useSidebarViewport";
import type { DropdownMenuEntry } from "../shared/DropdownMenu";
import { t } from "../../i18n";

interface TitlebarProps {
  locked?: boolean;
  api?: ApiConfig;
  meshEnabled?: boolean;
  onToggleSidebar?: () => void;
  showSidebarToggle?: boolean;
  onNewTab?: () => void;
  theme: ThemeConfig;
  onOpenExtensions?: () => void;
  analyticsOpen?: boolean;
  onToggleAnalytics?: () => void;
  analyticsButtonRef?: Ref<HTMLButtonElement>;
  onOpenSettings?: (section?: SettingsLinkId) => void;
  notifications?: Notification[];
  notificationsLoaded?: boolean;
  /** The master bell switch. False removes the indicator; nothing about what is
   *  recorded changes, so flipping it back reveals the complete log. */
  showBell?: boolean;
  toasts?: Notification[];
  onMarkNotificationRead?: (id: string) => void;
  onMarkAllNotificationsRead?: () => void;
  onDeleteNotification?: (id: string) => void;
  onClearNotifications?: () => void;
  onAnswerNotification?: (id: string, label: string) => void;
  onDismissToast?: (id: string) => void;
  onNavigateToast?: (tabId: string, workspaceId: string | null) => void;
}

export function Titlebar({
  locked = false,
  api,
  meshEnabled,
  onToggleSidebar,
  showSidebarToggle = false,
  theme: _theme,
  onOpenExtensions,
  analyticsOpen = false,
  onToggleAnalytics,
  analyticsButtonRef,
  onOpenSettings,
  notifications = [],
  notificationsLoaded = true,
  showBell = true,
  toasts = [],
  onMarkNotificationRead,
  onMarkAllNotificationsRead,
  onDeleteNotification,
  onClearNotifications,
  onAnswerNotification,
  onDismissToast,
  onNavigateToast,
}: TitlebarProps) {
  void _theme;
  // Window chrome controls only exist in the Tauri shell; the browser tab owns its own window in web-mirror mode.
  const { native: isTauri, mac, maximized, focused } = useWindowFrameState();
  const narrow = usePhoneViewport();
  const phone = narrow && IS_WEB;
  const [narrowPhoneOpen, setNarrowPhoneOpen] = useState(false);
  const narrowOverflowAnchorRef = useRef<HTMLButtonElement>(null);
  const mergeOverflowTriggerRef = useCallback(
    (node: HTMLButtonElement | null) => {
      narrowOverflowAnchorRef.current = node;
      if (typeof analyticsButtonRef === "function") {
        analyticsButtonRef(node);
      } else if (analyticsButtonRef && typeof analyticsButtonRef === "object") {
        (analyticsButtonRef as { current: HTMLButtonElement | null }).current = node;
      }
    },
    [analyticsButtonRef],
  );
  const openStoreSection = useCallback(
    (section: "apps" | "plugins") => {
      requestStoreSection(section);
      onOpenExtensions?.();
    },
    [onOpenExtensions],
  );
  const overflowActions: DropdownMenuEntry[] = [];
  if (onOpenExtensions) {
    overflowActions.push(
      { label: t("Apps"), onClick: () => openStoreSection("apps") },
      { label: t("Plugins"), onClick: () => openStoreSection("plugins") },
    );
  }
  if (onToggleAnalytics) overflowActions.push({ label: t("Analytics"), checked: analyticsOpen, onClick: onToggleAnalytics });
  if (narrow && !phone && !locked) {
    overflowActions.push({ label: t("Connect a phone"), onClick: () => setNarrowPhoneOpen(true) });
  }
  const buildLabel = developmentBuildLabel(__CODETERM_DEV__, __APP_VERSION__);
  const hasToolsGroup = !narrow && Boolean(onOpenExtensions || onToggleAnalytics);
  const showBellControl = Boolean(
    showBell && onMarkNotificationRead && onMarkAllNotificationsRead && onDeleteNotification && onClearNotifications && onNavigateToast,
  );
  const showSettingsGroup = Boolean(onOpenSettings || (narrow && overflowActions.length > 0));
  const hasRightGroup = showBellControl || showSettingsGroup;

  return (
    <FirstRunControls locked={locked}>
    <div
      data-testid="titlebar"
      data-toast-obstacle
      className={`ct-titlebar flex min-w-0 items-center select-none shrink-0 ${IS_WEB ? "relative z-50 max-sm:min-h-[calc(44px+var(--ct-safe-top,0px))]" : ""} ${phone ? "ct-titlebar--phone" : ""} ${narrow ? "ct-titlebar--narrow" : ""}`}
      style={{
        height: "calc(2rem + var(--ct-safe-top, 0px))",
        paddingTop: "var(--ct-safe-top, 0px)",
      }}
      data-tauri-drag-region
    >
      {/* macOS: traffic lights on the left */}
      {isTauri && mac && (
        <WindowControls
          variant="titlebar"
          maximized={maximized}
          focused={focused}
          closeLabel="Close"
          platformOverride="macos"
        />
      )}
      {showSidebarToggle && onToggleSidebar && (
        <button
          type="button"
          data-testid="web-sidebar-open"
          aria-label="Open sidebar"
          title="Open sidebar"
          onClick={onToggleSidebar}
          className="inline-flex h-full w-8 shrink-0 items-center justify-center text-[var(--ct-muted-fg)] hover:bg-[var(--ct-hover)] hover:text-[var(--ct-fg)]"
        >
          <HamburgerIcon size={15} />
        </button>
      )}

      <div className="ct-titlebar-machine flex h-full min-w-0 items-center px-1 sm:px-2">
        <WebPeerPicker compact />
      </div>

      <div
        className="hidden h-full shrink-0 items-center pr-2 min-[430px]:flex"
        data-tauri-drag-region
      >
        {buildLabel && <DevBuildDot label={buildLabel} version={__APP_VERSION__} />}
      </div>

      <div className="ml-auto flex shrink-0 items-center gap-0.5 pr-1 sm:gap-1 sm:pr-1.5">
        <RateUsTray locked={locked} />
        <PluginTray locked={locked} />
        <KeepAwakeTray />
        {!narrow && !phone && <PhoneDoorTray locked={locked} meshEnabled={meshEnabled} apiPort={api?.port} />}
        {hasToolsGroup && (
          <>
            <span className={UI_TRAY_DIVIDER} aria-hidden />
            {onOpenExtensions && <ExtensionsTray onOpen={onOpenExtensions} />}
            {onToggleAnalytics && (
              <AnalyticsTray ref={analyticsButtonRef} open={analyticsOpen} onToggle={onToggleAnalytics} />
            )}
          </>
        )}
        {(hasRightGroup || onDismissToast) && (
          <>
            {hasRightGroup && <span className={UI_TRAY_DIVIDER} aria-hidden />}
            <div className="relative flex items-center gap-0.5 sm:gap-1">
              {onDismissToast && <NotificationToastContainer toasts={toasts} onDismiss={onDismissToast} onMarkRead={onMarkNotificationRead} onNavigate={onNavigateToast} />}
              {showBellControl && (
                <NotificationBell
                  notifications={notifications}
                  loading={!notificationsLoaded}
                  onMarkRead={onMarkNotificationRead!}
                  onMarkAllRead={onMarkAllNotificationsRead!}
                  onDelete={onDeleteNotification!}
                  onClearAll={onClearNotifications!}
                  onNavigate={onNavigateToast!}
                  onAnswer={onAnswerNotification}
                />
              )}
              {showSettingsGroup && (
                <SettingsMenu
                  onOpenSection={onOpenSettings}
                  onOpenStore={!narrow && onOpenExtensions ? openStoreSection : undefined}
                  onToggleAnalytics={!narrow ? onToggleAnalytics : undefined}
                  overflowActions={narrow ? overflowActions : undefined}
                  triggerRef={narrow ? mergeOverflowTriggerRef : undefined}
                  afterGear={onOpenSettings ? <span data-first-run-allowed="true" style={{ display: "contents" }}><AccountTray locked={locked} onOpenPlans={() => { if (!locked) onOpenSettings("plans"); }} /></span> : undefined} />
              )}
            </div>
          </>
        )}
      </div>

      {/* Windows/Linux: controls on the right */}
      {isTauri && !mac && (
        <WindowControls
          variant="titlebar"
          maximized={maximized}
          focused={focused}
          closeLabel="Close"
          platformOverride="windows"
        />
      )}
      {narrow && !phone && !locked && (
        <PhoneDoorPopover
          open={narrowPhoneOpen}
          anchor={narrowOverflowAnchorRef}
          meshEnabledProp={meshEnabled}
          apiPort={api?.port}
          onClose={() => setNarrowPhoneOpen(false)}
        />
      )}
    </div>
    </FirstRunControls>
  );
}
