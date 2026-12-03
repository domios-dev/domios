import {
  useEffect, useMemo, useRef, useState,
  type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode,
} from "react";
import {
  ArrowDown, ArrowDownLeft, ArrowUp, BookmarkPlus, Check, ChevronDown, ChevronRight,
  Copy, ExternalLink, Link2, Maximize2, MoreVertical, PanelRight, PictureInPicture2,
  RotateCw, Square, X,
} from "lucide-react";
import {
  bindWorkspaceApp, closeWorkspaceApp, getLocalWorkspaceAppOrigin, normalizeAppPeerId,
  peekLocalWorkspaceAppOrigin, reloadWorkspaceApp, saveWorkspaceApp, setWorkspaceAppHandles,
  slugifyAppTitle, type ActiveAppInstance,
} from "../../lib/workspaceApps";
import { relayTarget } from "../../lib/webApi";
import { AnchoredPopover } from "../shared/AnchoredPopover";
import { Button } from "../shared/Button";
import { isLiveTranscriptApp } from "../Terminal/liveTranscriptBridge";
import { AppIcon, controllerTabLabel } from "./appIcons";
import { formatStopAppError } from "./sidebarAppMenu";
import { useSeamlessAppFrame } from "./useSeamlessAppFrame";
import { useWorkspaceAppAreaAsk } from "./useWorkspaceAppAreaAsk";
import { WorkspaceAppAreaAskLayer, WorkspaceAppAskButton } from "./WorkspaceAppAreaAskLayer";
import type { AppAskCaptureDeps } from "./workspaceAppAskCapture";
import type { AppAskTabCandidate } from "./workspaceAppAskModel";
import { resolveWorkspaceAppIframeUrl } from "./workspaceAppBridgeModel";
import { useWorkspaceAppBridge } from "./useWorkspaceAppBridge";
import { isNativeDesktopAppWindowsSupported } from "./workspaceAppNativeWindows";
import type { DockMoveDirection, DockRightPosition, WorkspaceAppWindowMode } from "./workspaceAppWindowModel";
import "./workspaceApps.css";
import "./appFrameSwap.css";

export type WorkspaceAppAgentTab = AppAskTabCandidate;

export interface WorkspaceAppViewProps {
  app: ActiveAppInstance;
  peerId?: string | null;
  agentTabs: readonly WorkspaceAppAgentTab[];
  generalTab?: WorkspaceAppAgentTab | null;
  askCaptureDeps?: AppAskCaptureDeps;
  workspaceName?: string;
  mode?: WorkspaceAppWindowMode;
  dockedIndex?: number;
  dockedCount?: number;
  isDragging?: boolean;
  pointerShieldActive?: boolean;
  canPopOut?: boolean;
  onModeChange?: (mode: WorkspaceAppWindowMode) => void;
  onDockRight?: (position?: DockRightPosition) => void;
  onMoveDocked?: (direction: DockMoveDirection) => void;
  onPopOut?: () => void;
  onRedockInDomios?: () => void;
  onRedockRightInDomios?: () => void;
  onHeaderPointerDown?: (event: ReactPointerEvent<HTMLElement>) => void;
  onResizePointerDown?: (event: ReactPointerEvent<HTMLButtonElement>) => void;
  onResizeKeyDown?: (event: ReactKeyboardEvent<HTMLButtonElement>) => void;
  onClose?: () => void;
  onStop?: () => void;
  onAppUpdated?: (next: ActiveAppInstance) => void;
  windowChromeStart?: ReactNode;
  windowChromeEnd?: ReactNode;
  windowFocused?: boolean;
  surfaceVisible?: boolean;
  surfaceZIndex?: number;
}

export function WorkspaceAppView({
  app,
  peerId,
  agentTabs,
  generalTab = null,
  askCaptureDeps,
  workspaceName,
  mode = "full",
  dockedIndex,
  dockedCount = 0,
  isDragging = false,
  pointerShieldActive = false,
  canPopOut,
  onModeChange,
  onDockRight,
  onMoveDocked,
  onPopOut,
  onRedockInDomios,
  onRedockRightInDomios,
  onHeaderPointerDown,
  onResizePointerDown,
  onResizeKeyDown,
  onClose,
  onStop,
  onAppUpdated,
  windowChromeStart,
  windowChromeEnd,
  windowFocused,
  surfaceVisible,
  surfaceZIndex,
}: WorkspaceAppViewProps) {
  const [bindMenuOpen, setBindMenuOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [saveOpen, setSaveOpen] = useState(false);
  const [saveFromMore, setSaveFromMore] = useState(false);
  const [handlesOpen, setHandlesOpen] = useState(false);
  const [stalePopoverOpen, setStalePopoverOpen] = useState(false);
  const [saveTitle, setSaveTitle] = useState(app.title);
  const [saveSlug, setSaveSlug] = useState(app.slug ?? slugifyAppTitle(app.title));
  const [handlesDraft, setHandlesDraft] = useState((app.open_handles ?? []).join(", "));
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [localNotice, setLocalNotice] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const explicitPeerId = normalizeAppPeerId(peerId);
  const remotePeerId = explicitPeerId ?? relayTarget()?.id ?? null;
  const [localAppOrigin, setLocalAppOrigin] = useState<string | null>(() =>
    remotePeerId ? peekLocalWorkspaceAppOrigin() : null,
  );
  const [originError, setOriginError] = useState<string | null>(null);

  const bindAnchorRef = useRef<HTMLDivElement | null>(null);
  const moreAnchorRef = useRef<HTMLDivElement | null>(null);
  const saveAnchorRef = useRef<HTMLDivElement | null>(null);
  const staleAnchorRef = useRef<HTMLDivElement | null>(null);
  const pendingIframeRef = useRef<HTMLIFrameElement | null>(null);
  const pendingReadyRef = useRef<() => void>(() => {});
  const activeReadyRef = useRef<() => void>(() => {});
  const localNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!remotePeerId) {
      setOriginError(null);
      return;
    }
    const cached = peekLocalWorkspaceAppOrigin();
    if (cached) {
      setLocalAppOrigin(cached);
      setOriginError(null);
      return;
    }
    let cancelled = false;
    setOriginError(null);
    void getLocalWorkspaceAppOrigin()
      .then((origin) => {
        if (!cancelled) setLocalAppOrigin(origin);
      })
      .catch((err: unknown) => {
        if (!cancelled) setOriginError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [remotePeerId]);

  useEffect(() => {
    return () => {
      if (localNoticeTimerRef.current) clearTimeout(localNoticeTimerRef.current);
    };
  }, []);

  const showLocalNotice = (text: string) => {
    setLocalNotice(text);
    if (localNoticeTimerRef.current) clearTimeout(localNoticeTimerRef.current);
    localNoticeTimerRef.current = setTimeout(() => {
      localNoticeTimerRef.current = null;
      setLocalNotice(null);
    }, 2400);
  };

  const tabTitles = useMemo(
    () => Object.fromEntries(agentTabs.map((tab) => [tab.id, tab.title])),
    [agentTabs],
  );
  const controllerLabel = controllerTabLabel(app, tabTitles);
  const scopeLabel = controllerLabel ?? (workspaceName?.trim() || "General");
  const resolvedUrls = useMemo(
    () => resolveWorkspaceAppIframeUrl(app, remotePeerId, localAppOrigin, reloadNonce),
    [app, remotePeerId, localAppOrigin, reloadNonce],
  );
  const bridgeApp = useMemo(
    () => (resolvedUrls ? { ...app, serve_url: resolvedUrls.serveUrl } : app),
    [app, resolvedUrls],
  );
  const { iframeRef, handleIframeLoad, requestInspectSnapshot, notice } = useWorkspaceAppBridge(
    bridgeApp,
    controllerLabel,
    {
      peerId: explicitPeerId,
      mode,
      surfaceVisible,
      surfaceZIndex,
      pendingIframeRef,
      onPendingReady: () => pendingReadyRef.current(),
      onActiveReady: () => activeReadyRef.current(),
    },
  );
  const canAreaAsk = !isLiveTranscriptApp(app);
  const areaAsk = useWorkspaceAppAreaAsk({
    app,
    peerId: remotePeerId,
    agentTabs,
    generalTab,
    iframeRef,
    requestInspectSnapshot,
    onNotice: showLocalNotice,
    onError: setActionError,
    captureDeps: askCaptureDeps,
  });
  const iframeUrl = resolvedUrls?.iframeUrl ?? null;
  const frameTarget = useMemo(() => {
    if (!iframeUrl) return null;
    const identityKey = `${app.app_id}:${remotePeerId ?? "self"}`;
    return {
      identityKey,
      frameKey: `${identityKey}:${app.revision}:${reloadNonce}`,
      src: iframeUrl,
    };
  }, [app.app_id, app.revision, remotePeerId, reloadNonce, iframeUrl]);
  const {
    frames,
    hairline,
    failedReload,
    reducedMotionActive,
    bindFrameRef,
    handleFrameLoad,
    handleFrameError,
    handlePendingReady,
    handleActiveReady,
    handleExitingTransitionEnd,
    handleHairlineTransitionEnd,
  } = useSeamlessAppFrame({
    target: frameTarget,
    activeIframeRef: iframeRef,
    pendingIframeRef,
    onFrameReady: handleIframeLoad,
  });
  pendingReadyRef.current = handlePendingReady;
  activeReadyRef.current = handleActiveReady;

  useEffect(() => {
    if (!failedReload) setStalePopoverOpen(false);
  }, [failedReload]);

  const openHandlesSignature = (app.open_handles ?? []).join(",");

  useEffect(() => {
    setSaveTitle(app.title);
    setSaveSlug(app.slug ?? slugifyAppTitle(app.title));
  }, [app.app_id, app.title, app.slug]);

  useEffect(() => {
    setHandlesDraft((app.open_handles ?? []).join(", "));
  }, [app.app_id, openHandlesSignature]);

  const closeAllMenus = () => {
    setBindMenuOpen(false);
    setMoreMenuOpen(false);
    setSaveOpen(false);
    setHandlesOpen(false);
    setStalePopoverOpen(false);
  };

  const handleBind = async (controllerTabId: string | null) => {
    setBusyAction("bind");
    setActionError(null);
    setBindMenuOpen(false);
    try {
      const updated = await bindWorkspaceApp(app.app_id, controllerTabId, undefined, explicitPeerId);
      onAppUpdated?.(updated);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSave = async () => {
    setBusyAction("save");
    setActionError(null);
    try {
      const title = saveTitle.trim() || app.title;
      const slug = saveSlug.trim() || slugifyAppTitle(title);
      const updated = await saveWorkspaceApp(app.app_id, { title, slug }, explicitPeerId);
      onAppUpdated?.(updated);
      setSaveOpen(false);
      showLocalNotice("Saved to workspace");
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleCopyUrl = async () => {
    setMoreMenuOpen(false);
    const urlToCopy = resolvedUrls?.iframeUrl ?? app.serve_url;
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(urlToCopy);
        showLocalNotice("URL copied");
      } else {
        showLocalNotice(urlToCopy);
      }
    } catch {
      setActionError("Could not copy URL");
    }
  };

  const handleSaveHandles = async () => {
    setBusyAction("handles");
    setActionError(null);
    try {
      const parsed = handlesDraft
        .split(/[,\n]/)
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
      const updated = await setWorkspaceAppHandles(app.app_id, parsed, explicitPeerId);
      onAppUpdated?.(updated);
      setHandlesOpen(false);
      showLocalNotice("Handles updated");
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleReload = async () => {
    setBusyAction("reload");
    setActionError(null);
    try {
      const updated = await reloadWorkspaceApp(app.app_id, explicitPeerId);
      onAppUpdated?.(updated);
      if (updated.revision === app.revision) {
        setReloadNonce((count) => count + 1);
      }
    } catch {
      setReloadNonce((count) => count + 1);
    } finally {
      setBusyAction(null);
    }
  };

  const handleDismissView = () => {
    closeAllMenus();
    onClose?.();
  };

  const handleStop = async () => {
    setMoreMenuOpen(false);
    setBusyAction("stop");
    setActionError(null);
    try {
      await closeWorkspaceApp(app.app_id, explicitPeerId);
      onStop?.();
    } catch (err) {
      setActionError(formatStopAppError(app.title, err));
    } finally {
      setBusyAction(null);
    }
  };

  const isFloating = mode === "floating";
  const isDetached = mode === "detached";
  const dragRegionProps = isDetached ? ({ "data-tauri-drag-region": "" } as const) : undefined;
  const isStackedDock = mode === "docked" && dockedCount > 1;
  const canMoveUp = isStackedDock && typeof dockedIndex === "number" && dockedIndex > 0;
  const canMoveDown =
    isStackedDock && typeof dockedIndex === "number" && dockedIndex < dockedCount - 1;
  const dockedBtnClass = `workspace-app-ico-btn${isStackedDock ? " is-sm" : ""}`;
  const showPopOutButton = (canPopOut ?? isNativeDesktopAppWindowsSupported()) && !isDetached;
  const activeNotice = notice ?? (localNotice ? { kind: "info" as const, text: localNotice } : null);
  const backendRuntime = app.backend_runtime;
  const backendProblemText =
    backendRuntime && (backendRuntime.status === "failed" || backendRuntime.status === "exited")
      ? backendRuntime.error?.trim() ||
        (backendRuntime.status === "exited" && typeof backendRuntime.exit_code === "number"
          ? `Backend exited (code ${backendRuntime.exit_code})`
          : backendRuntime.status === "exited"
            ? "Backend exited"
            : "Backend failed")
      : null;

  const triggerDockRight = (position?: DockRightPosition) => {
    closeAllMenus();
    if (onDockRight) {
      onDockRight(position);
    } else {
      onModeChange?.("docked");
    }
  };

  const renderReloadBtn = (className: string) => (
    <button
      type="button"
      data-testid="workspace-app-reload-btn"
      className={className}
      aria-label="Reload app"
      title="Reload app"
      disabled={busyAction === "reload"}
      onClick={() => void handleReload()}
    >
      <RotateCw size={14} strokeWidth={1.8} aria-hidden="true" />
    </button>
  );

  return (
    <div
      data-testid="workspace-app-view"
      data-app-id={app.app_id}
      data-window-mode={mode}
      className={`workspace-app-view is-mode-${mode}`}
    >
      <header
        data-testid="workspace-app-header"
        data-dragging={isDragging ? "true" : undefined}
        data-window-focused={isDetached ? (windowFocused === false ? "false" : "true") : undefined}
        className={`workspace-app-header${isDetached ? " is-detached" : ""}${isDetached && windowChromeStart ? " has-chrome-start" : ""}${isFloating ? " is-compact" : ""}${mode === "docked" ? " is-docked" : ""}${isStackedDock ? " is-compact-dock" : ""}`}
        onPointerDown={!isDetached ? onHeaderPointerDown : undefined}
        {...dragRegionProps}
      >
        {windowChromeStart}
        <div className="workspace-app-header-left" {...dragRegionProps}>
          <span className="workspace-app-icon-tile" {...dragRegionProps}>
            <AppIcon icon={app.icon} size={isFloating ? 13 : 14} />
          </span>
          <span className="workspace-app-header-title" title={app.title} {...dragRegionProps}>
            {app.title}
          </span>
          <span className="workspace-app-header-sep" aria-hidden="true" {...dragRegionProps}>
            ·
          </span>
          <div ref={bindAnchorRef} className="workspace-app-popover-anchor">
            <button
              type="button"
              data-testid="workspace-app-bind-trigger"
              className="workspace-app-owner-btn"
              aria-haspopup="menu"
              aria-expanded={bindMenuOpen}
              aria-label="Change controlling tab or scope"
              title={isDetached ? scopeLabel : "Change controlling tab or scope"}
              disabled={busyAction === "bind"}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={() => {
                const next = !bindMenuOpen;
                closeAllMenus();
                setBindMenuOpen(next);
              }}
            >
              {controllerLabel && (
                <span className="workspace-app-live-dot is-bound" aria-hidden="true" />
              )}
              <span className="workspace-app-owner-label">{scopeLabel}</span>
              <ChevronDown size={12} aria-hidden="true" />
            </button>
            <AnchoredPopover
              open={bindMenuOpen}
              anchor={bindAnchorRef}
              placement="bottom-start"
              gap={6}
              onClose={() => setBindMenuOpen(false)}
            >
              <div
                role="menu"
                aria-label="Bind app controller"
                className="workspace-app-popover"
              >
                {agentTabs.map((tab) => {
                  const selected = app.controller_tab_id === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="menuitem"
                      className={`workspace-app-menu-item${selected ? " is-selected" : ""}`}
                      onClick={() => void handleBind(tab.id)}
                    >
                      <span>{tab.title}</span>
                      {selected && <Check size={12} aria-hidden="true" />}
                    </button>
                  );
                })}
                {!isLiveTranscriptApp(app) && (
                  <button
                    type="button"
                    role="menuitem"
                    className={`workspace-app-menu-item${app.controller_tab_id === null ? " is-selected" : ""}`}
                    onClick={() => void handleBind(null)}
                  >
                    <span>Owner only (unbind)</span>
                    {app.controller_tab_id === null && <Check size={12} aria-hidden="true" />}
                  </button>
                )}
              </div>
            </AnchoredPopover>
          </div>

          {failedReload && (
            <div ref={staleAnchorRef} className="workspace-app-popover-anchor">
              <button
                type="button"
                data-testid="workspace-app-stale-status"
                className="app-frame-stale-btn"
                aria-haspopup="dialog"
                aria-expanded={stalePopoverOpen}
                onPointerDown={(event) => event.stopPropagation()}
                onClick={() => {
                  const next = !stalePopoverOpen;
                  closeAllMenus();
                  setStalePopoverOpen(next);
                }}
              >
                <span className="app-frame-stale-dot" aria-hidden="true" />
                <span>Not updated</span>
              </button>
              <AnchoredPopover
                open={stalePopoverOpen}
                anchor={staleAnchorRef}
                placement="bottom-start"
                gap={6}
                onClose={() => setStalePopoverOpen(false)}
              >
                <div
                  role="dialog"
                  data-testid="workspace-app-stale-popover"
                  aria-label="Reload failed"
                  className="workspace-app-popover app-frame-stale-popover"
                  onPointerDown={(event) => event.stopPropagation()}
                >
                  <p className="app-frame-stale-message">
                    Couldn&rsquo;t load the latest version of {app.title}.
                  </p>
                  <Button
                    variant="outline"
                    className="app-frame-reload-btn"
                    disabled={busyAction === "reload"}
                    onClick={() => {
                      setStalePopoverOpen(false);
                      void handleReload();
                    }}
                  >
                    Reload
                  </Button>
                  <details className="app-frame-stale-details">
                    <summary className="app-frame-stale-summary">
                      <ChevronRight size={12} aria-hidden="true" className="app-frame-stale-chevron" />
                      <span>Details</span>
                    </summary>
                    <pre className="app-frame-stale-pre">{failedReload.detail}</pre>
                  </details>
                </div>
              </AnchoredPopover>
            </div>
          )}

          {activeNotice && (
            <span
              role="status"
              data-testid="workspace-app-bridge-notice"
              className={`workspace-app-notice${activeNotice.kind === "warn" ? " is-warn" : ""}`}
              title={activeNotice.text}
            >
              {activeNotice.text}
            </span>
          )}
          {backendProblemText && (
            <span
              role="alert"
              data-testid="workspace-app-backend-notice"
              className="workspace-app-notice is-warn"
              title={backendProblemText}
            >
              <span>{backendProblemText}</span>
              <button
                type="button"
                className="workspace-app-btn"
                style={{ marginLeft: 6, padding: "1px 6px", fontSize: 11 }}
                disabled={busyAction === "reload"}
                onPointerDown={(event) => event.stopPropagation()}
                onClick={() => void handleReload()}
              >
                Reload
              </button>
            </span>
          )}
        </div>

        {isDetached && (
          <div className="workspace-app-drag-spacer" data-tauri-drag-region="" aria-hidden="true" />
        )}

        <div
          className="workspace-app-header-right"
          onPointerDown={!isDetached ? (event) => event.stopPropagation() : undefined}
        >
            {canAreaAsk && (
              <>
                <WorkspaceAppAskButton
                  ask={areaAsk}
                  compact={isFloating || isStackedDock}
                  onBeforeToggle={closeAllMenus}
                />
                {!isFloating && !isStackedDock && (
                  <span className="workspace-app-sep-v" aria-hidden="true" />
                )}
              </>
            )}
            {mode === "full" && (
              <>
                <button
                  type="button"
                  data-testid="workspace-app-dock-btn"
                  className="workspace-app-ico-btn"
                  aria-label="Dock right (Split)"
                  title={
                    dockedCount > 0
                      ? "Dock right (stack in right pane)"
                      : "Dock right (side-by-side with chat)"
                  }
                  onClick={() => triggerDockRight()}
                >
                  <PanelRight size={14} strokeWidth={1.8} aria-hidden="true" />
                </button>
                {showPopOutButton ? (
                  <button
                    type="button"
                    data-testid="workspace-app-popout-btn"
                    className="workspace-app-ico-btn"
                    aria-label="Pop out to separate window"
                    title="Pop out to separate window"
                    onClick={() => {
                      closeAllMenus();
                      onPopOut?.();
                    }}
                  >
                    <ExternalLink size={14} strokeWidth={1.8} aria-hidden="true" />
                  </button>
                ) : (
                  <button
                    type="button"
                    data-testid="workspace-app-float-btn"
                    className="workspace-app-ico-btn"
                    aria-label="Float window"
                    title="Float as draggable window"
                    onClick={() => {
                      closeAllMenus();
                      onModeChange?.("floating");
                    }}
                  >
                    <PictureInPicture2 size={14} strokeWidth={1.8} aria-hidden="true" />
                  </button>
                )}
                <span className="workspace-app-sep-v" aria-hidden="true" />
                {renderReloadBtn("workspace-app-ico-btn")}
              </>
            )}

            {mode === "docked" && (
              <>
                {isStackedDock && (
                  <>
                    <button
                      type="button"
                      data-testid="workspace-app-move-up-btn"
                      className={dockedBtnClass}
                      aria-label="Move app up in dock"
                      title="Move up in right dock"
                      disabled={!canMoveUp}
                      onClick={() => {
                        closeAllMenus();
                        onMoveDocked?.("up");
                      }}
                    >
                      <ArrowUp size={13} strokeWidth={1.8} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      data-testid="workspace-app-move-down-btn"
                      className={dockedBtnClass}
                      aria-label="Move app down in dock"
                      title="Move down in right dock"
                      disabled={!canMoveDown}
                      onClick={() => {
                        closeAllMenus();
                        onMoveDocked?.("down");
                      }}
                    >
                      <ArrowDown size={13} strokeWidth={1.8} aria-hidden="true" />
                    </button>
                  </>
                )}
                <button
                  type="button"
                  data-testid="workspace-app-full-btn"
                  className={`${dockedBtnClass} is-active`}
                  aria-label="Return to full tab"
                  title="Return to full tab"
                  onClick={() => {
                    closeAllMenus();
                    onModeChange?.("full");
                  }}
                >
                  <Maximize2 size={14} strokeWidth={1.8} aria-hidden="true" />
                </button>
                {showPopOutButton ? (
                  <button
                    type="button"
                    data-testid="workspace-app-popout-btn"
                    className={dockedBtnClass}
                    aria-label="Pop out to separate window"
                    title="Pop out to separate window"
                    onClick={() => {
                      closeAllMenus();
                      onPopOut?.();
                    }}
                  >
                    <ExternalLink size={14} strokeWidth={1.8} aria-hidden="true" />
                  </button>
                ) : (
                  <button
                    type="button"
                    data-testid="workspace-app-float-btn"
                    className={dockedBtnClass}
                    aria-label="Float window"
                    title="Float as overlay window"
                    onClick={() => {
                      closeAllMenus();
                      onModeChange?.("floating");
                    }}
                  >
                    <PictureInPicture2 size={14} strokeWidth={1.8} aria-hidden="true" />
                  </button>
                )}
                {renderReloadBtn(dockedBtnClass)}
              </>
            )}

            {mode === "floating" && (
              <>
                <button
                  type="button"
                  data-testid="workspace-app-dock-btn"
                  className="workspace-app-ico-btn is-sm"
                  aria-label="Dock right"
                  title="Dock right"
                  onClick={() => triggerDockRight()}
                >
                  <PanelRight size={14} strokeWidth={1.8} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  data-testid="workspace-app-full-btn"
                  className="workspace-app-ico-btn is-sm"
                  aria-label="Return to full tab"
                  title="Return to full tab"
                  onClick={() => {
                    closeAllMenus();
                    onModeChange?.("full");
                  }}
                >
                  <Maximize2 size={14} strokeWidth={1.8} aria-hidden="true" />
                </button>
                {showPopOutButton && (
                  <button
                    type="button"
                    data-testid="workspace-app-popout-btn"
                    className="workspace-app-ico-btn is-sm"
                    aria-label="Pop out to separate window"
                    title="Pop out to separate window"
                    onClick={() => {
                      closeAllMenus();
                      onPopOut?.();
                    }}
                  >
                    <ExternalLink size={14} strokeWidth={1.8} aria-hidden="true" />
                  </button>
                )}
              </>
            )}

            {mode === "detached" && (
              <>
                <button
                  type="button"
                  data-testid="workspace-app-redock-right-btn"
                  className="workspace-app-ico-btn"
                  aria-label="Dock right in Domios"
                  title="Dock right in Domios"
                  onClick={() => {
                    closeAllMenus();
                    onRedockRightInDomios?.();
                  }}
                >
                  <PanelRight size={14} strokeWidth={1.8} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  data-testid="workspace-app-redock-btn"
                  className="workspace-app-ico-btn"
                  aria-label="Return to Domios"
                  title="Return to Domios"
                  onClick={() => {
                    closeAllMenus();
                    onRedockInDomios?.();
                  }}
                >
                  <ArrowDownLeft size={14} strokeWidth={1.8} aria-hidden="true" />
                </button>
                {renderReloadBtn("workspace-app-ico-btn")}
              </>
            )}

            {!isFloating && !app.saved && (
              <div ref={saveAnchorRef} className="workspace-app-popover-anchor">
                <button
                  type="button"
                  data-testid="workspace-app-save-trigger"
                  className="workspace-app-ico-btn"
                  aria-label="Save to workspace"
                  title="Save to workspace"
                  aria-expanded={saveOpen}
                  onClick={() => {
                    const next = !saveOpen;
                    closeAllMenus();
                    setSaveFromMore(false);
                    setSaveOpen(next);
                  }}
                >
                  <BookmarkPlus size={14} strokeWidth={1.8} aria-hidden="true" />
                </button>
              </div>
            )}

            {!app.saved && (
              <AnchoredPopover
                open={saveOpen}
                anchor={saveFromMore || isFloating ? moreAnchorRef : saveAnchorRef}
                placement="bottom-end"
                gap={6}
                onClose={() => setSaveOpen(false)}
              >
                <form
                  className="workspace-app-popover"
                  aria-label="Save app to workspace"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void handleSave();
                  }}
                >
                  <input
                    type="text"
                    className="workspace-app-input"
                    aria-label="Save app title"
                    value={saveTitle}
                    onChange={(event) => setSaveTitle(event.target.value)}
                  />
                  <input
                    type="text"
                    className="workspace-app-input"
                    aria-label="Save app slug"
                    value={saveSlug}
                    onChange={(event) => setSaveSlug(event.target.value)}
                  />
                  <div className="workspace-app-card-actions">
                    <button
                      type="submit"
                      className="workspace-app-btn is-primary"
                      disabled={busyAction === "save"}
                    >
                      Save
                    </button>
                    <button
                      type="button"
                      className="workspace-app-btn"
                      onClick={() => setSaveOpen(false)}
                    >
                      Cancel
                    </button>
                  </div>
                </form>
              </AnchoredPopover>
            )}

            <div ref={moreAnchorRef} className="workspace-app-popover-anchor">
              <button
                type="button"
                data-testid="workspace-app-more-trigger"
                className={`workspace-app-ico-btn${isFloating || isStackedDock ? " is-sm" : ""}`}
                aria-label="More actions"
                title="More actions"
                aria-haspopup="menu"
                aria-expanded={moreMenuOpen}
                onClick={() => {
                  const next = !moreMenuOpen;
                  closeAllMenus();
                  setMoreMenuOpen(next);
                }}
              >
                <MoreVertical size={14} strokeWidth={2} aria-hidden="true" />
              </button>
              <AnchoredPopover
                open={moreMenuOpen}
                anchor={moreAnchorRef}
                placement="bottom-end"
                gap={6}
                onClose={() => setMoreMenuOpen(false)}
              >
                <div
                  role="menu"
                  aria-label="App more actions"
                  className="workspace-app-popover"
                >
                  {mode === "full" && dockedCount > 0 && (
                    <>
                      <button
                        type="button"
                        role="menuitem"
                        data-testid="workspace-app-dock-top-item"
                        className="workspace-app-menu-item"
                        onClick={() => triggerDockRight("top")}
                      >
                        <span className="workspace-app-menu-item-label">
                          <ArrowUp size={13} aria-hidden="true" />
                          <span>Dock right (top)</span>
                        </span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        data-testid="workspace-app-dock-bottom-item"
                        className="workspace-app-menu-item"
                        onClick={() => triggerDockRight("bottom")}
                      >
                        <span className="workspace-app-menu-item-label">
                          <ArrowDown size={13} aria-hidden="true" />
                          <span>Dock right (bottom)</span>
                        </span>
                      </button>
                    </>
                  )}
                  {isStackedDock && (
                    <>
                      <button
                        type="button"
                        role="menuitem"
                        data-testid="workspace-app-move-up-item"
                        className="workspace-app-menu-item"
                        disabled={!canMoveUp}
                        onClick={() => {
                          setMoreMenuOpen(false);
                          onMoveDocked?.("up");
                        }}
                      >
                        <span className="workspace-app-menu-item-label">
                          <ArrowUp size={13} aria-hidden="true" />
                          <span>Move up</span>
                        </span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        data-testid="workspace-app-move-down-item"
                        className="workspace-app-menu-item"
                        disabled={!canMoveDown}
                        onClick={() => {
                          setMoreMenuOpen(false);
                          onMoveDocked?.("down");
                        }}
                      >
                        <span className="workspace-app-menu-item-label">
                          <ArrowDown size={13} aria-hidden="true" />
                          <span>Move down</span>
                        </span>
                      </button>
                    </>
                  )}
                  {isDetached && (
                    <button
                      type="button"
                      role="menuitem"
                      data-testid="workspace-app-redock-right-item"
                      className="workspace-app-menu-item workspace-app-narrow-only-item"
                      onClick={() => {
                        closeAllMenus();
                        onRedockRightInDomios?.();
                      }}
                    >
                      <span className="workspace-app-menu-item-label">
                        <PanelRight size={13} aria-hidden="true" />
                        <span>Dock right in Domios</span>
                      </span>
                    </button>
                  )}
                  {!app.saved && (
                    <button
                      type="button"
                      role="menuitem"
                      className="workspace-app-menu-item"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        setSaveFromMore(true);
                        setSaveOpen(true);
                      }}
                    >
                      <span className="workspace-app-menu-item-label">
                        <BookmarkPlus size={13} aria-hidden="true" />
                        <span>Save to workspace</span>
                      </span>
                    </button>
                  )}
                  <button
                    type="button"
                    role="menuitem"
                    className="workspace-app-menu-item"
                    onClick={() => void handleCopyUrl()}
                  >
                    <span className="workspace-app-menu-item-label">
                      <Copy size={13} aria-hidden="true" />
                      <span>Copy URL</span>
                    </span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="workspace-app-menu-item"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      setHandlesOpen(true);
                    }}
                  >
                    <span className="workspace-app-menu-item-label">
                      <Link2 size={13} aria-hidden="true" />
                      <span>Open handles</span>
                    </span>
                    <span className="workspace-app-menu-item-meta">
                      {(app.open_handles ?? []).length}
                    </span>
                  </button>
                  <div className="workspace-app-menu-divider" role="separator" />
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="workspace-app-stop-item"
                    className="workspace-app-menu-item"
                    style={{ color: "var(--ct-red)" }}
                    disabled={busyAction === "stop"}
                    onClick={() => void handleStop()}
                  >
                    <span className="workspace-app-menu-item-label">
                      <Square size={13} aria-hidden="true" />
                      <span>Stop app</span>
                    </span>
                  </button>
                </div>
              </AnchoredPopover>
              <AnchoredPopover
                open={handlesOpen}
                anchor={moreAnchorRef}
                placement="bottom-end"
                gap={6}
                onClose={() => setHandlesOpen(false)}
              >
                <form
                  className="workspace-app-popover"
                  aria-label="Edit app open handles"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void handleSaveHandles();
                  }}
                >
                  <label className="workspace-app-popover-label" htmlFor={`handles-${app.app_id}`}>
                    Open handles (comma-separated)
                  </label>
                  <input
                    id={`handles-${app.app_id}`}
                    type="text"
                    className="workspace-app-input"
                    aria-label="Open handles"
                    placeholder="e.g. alert, checkin"
                    value={handlesDraft}
                    onChange={(event) => setHandlesDraft(event.target.value)}
                  />
                  <div className="workspace-app-card-actions">
                    <button
                      type="submit"
                      className="workspace-app-btn is-primary"
                      disabled={busyAction === "handles"}
                    >
                      Apply
                    </button>
                    <button
                      type="button"
                      className="workspace-app-btn"
                      onClick={() => setHandlesOpen(false)}
                    >
                      Cancel
                    </button>
                  </div>
                </form>
              </AnchoredPopover>
            </div>

            {!isDetached && mode !== "full" && (
              <button
                type="button"
                data-testid="workspace-app-close-btn"
                className={`workspace-app-ico-btn${isFloating || isStackedDock ? " is-sm" : ""}`}
                aria-label="Return to tab"
                title="Return to tab"
                onClick={handleDismissView}
              >
                <X size={14} strokeWidth={2} aria-hidden="true" />
              </button>
            )}
            {windowChromeEnd}
          </div>
          {hairline !== "hidden" && (
            <div
              data-testid="workspace-app-reload-hairline"
              data-state={hairline}
              className={`app-frame-hairline${hairline === "leaving" ? " is-leaving" : ""}${reducedMotionActive ? " is-reduced-motion" : ""}`}
              aria-hidden="true"
              onTransitionEnd={(event) => handleHairlineTransitionEnd(event.propertyName)}
            >
              <span className="app-frame-hairline-bar" />
            </div>
          )}
        </header>

      {actionError && (
        <div role="alert" data-testid="workspace-app-action-error" className="workspace-app-action-error">
          <span>{actionError}</span>
          <button type="button" className="workspace-app-ico-btn is-sm" aria-label="Dismiss error" onClick={() => setActionError(null)}>
            <X size={12} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
      )}

      <div className="workspace-app-iframe-wrap">
        {resolvedUrls ? (
          frames.map((frame) => {
            const isPending = frame.role === "pending";
            const isExiting = frame.role === "exiting";
            const shieldFrame = pointerShieldActive || areaAsk.active;
            return (
              <iframe
                key={frame.key}
                ref={bindFrameRef(frame.role, frame.key)}
                src={frame.src}
                title={app.title}
                data-frame-role={frame.role}
                aria-hidden={isPending || isExiting ? true : undefined}
                tabIndex={isPending || isExiting ? -1 : undefined}
                className={`workspace-app-iframe is-layered is-${frame.role}${shieldFrame ? " is-pointer-shielded" : ""}`}
                style={shieldFrame ? { pointerEvents: "none" } : undefined}
                sandbox="allow-scripts allow-same-origin allow-forms allow-downloads allow-pointer-lock allow-modals allow-popups allow-popups-to-escape-sandbox"
                allow="autoplay; fullscreen; pointer-lock"
                onLoad={() => handleFrameLoad(frame.role, frame.key)}
                onError={() => handleFrameError(frame.role, frame.key)}
                onTransitionEnd={
                  isExiting
                    ? (event) => {
                        if (event.target === event.currentTarget) {
                          handleExitingTransitionEnd(frame.key, event.propertyName);
                        }
                      }
                    : undefined
                }
              />
            );
          })
        ) : originError ? (
          <div role="alert" className="workspace-app-notice is-warn">
            {originError}
          </div>
        ) : (
          <div role="status" className="workspace-app-notice">
            Connecting to isolated app proxy…
          </div>
        )}
        {canAreaAsk && (
          <WorkspaceAppAreaAskLayer app={app} ask={areaAsk} onError={setActionError} />
        )}
      </div>

      {isFloating && (
        <button
          type="button"
          data-testid="workspace-app-float-resize"
          className="workspace-app-float-resize"
          aria-label="Resize floating app"
          title="Drag corner to resize"
          onPointerDown={onResizePointerDown}
          onKeyDown={onResizeKeyDown}
        />
      )}
    </div>
  );
}
