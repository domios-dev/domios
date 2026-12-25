import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { AppRuntimeNeededCard, useAppRuntimeInstall } from "./AppRuntimeNeededCard";
import {
  ArrowDownLeft,
  Check,
  ChevronDown,
  ExternalLink,
  Maximize2,
  Minus,
  PanelRight,
  PictureInPicture2,
  RotateCw,
  X,
} from "lucide-react";
import {
  bindWorkspaceApp,
  closeWorkspaceApp,
  getLocalWorkspaceAppOrigin,
  nextRemoteFrameId,
  releaseLocalWorkspaceAppOrigin,
  normalizeAppPeerId,
  peekLocalWorkspaceAppOrigin,
  reloadWorkspaceApp,
  saveWorkspaceApp,
  setWorkspaceAppHandles,
  slugifyAppTitle,
  type ActiveAppInstance,
} from "../../lib/workspaceApps";
import { relayTarget } from "../../lib/webApi";
import { AnchoredPopover } from "../shared/AnchoredPopover";
import { DropdownMenu } from "../shared/DropdownMenu";
import { KebabGlyph } from "../shared/RowMenuButton";
import { isLiveTranscriptApp } from "../Terminal/liveTranscriptBridge";
import { AppIcon, controllerTabLabel } from "./appIcons";
import { formatStopAppError } from "./sidebarAppMenu";
import { useSeamlessAppFrame } from "./useSeamlessAppFrame";
import { useWorkspaceAppAreaAsk } from "./useWorkspaceAppAreaAsk";
import type { AppAskPeerDeps } from "./workspaceAppAskPeer";
import { WorkspaceAppAreaAskLayer, WorkspaceAppAskButton } from "./WorkspaceAppAreaAskLayer";
import { WorkspaceAppHandlesPopover, WorkspaceAppSavePopover } from "./WorkspaceAppPopovers";
import { buildMoreMenuEntries, WorkspaceAppHealthControl } from "./WorkspaceAppHeaderMenu";
import { splitBesideMain, splitMenuState } from "./splitDropActions";
import type { AppAskCaptureDeps } from "./workspaceAppAskCapture";
import type { AppAskTabCandidate } from "./workspaceAppAskModel";
import { appTargetOrigin, resolveWorkspaceAppIframeUrl } from "./workspaceAppBridgeModel";
import { useAppFrameOriginAdmitted } from "../../lib/appFrameAdmission";
import {
  buildWorkspaceAppMoreMenuModel,
  resolveAskButtonChrome,
  resolveFrameHealthIndicator,
  resolveHeaderAgentPart,
} from "./workspaceAppChromeModel";
import { useWorkspaceAppBridge } from "./useWorkspaceAppBridge";
import {
  WorkspaceAppNativeSurfaceBody,
  type SurfaceHostTestHooks,
} from "./WorkspaceAppNativeSurfaceBody";
import {
  isNativeSurfaceApp,
  resolveSurfaceAppCopyUrl,
} from "./workspaceAppHostModel";
import type { SurfaceState } from "../Surface/surfaceChromeModel";
import { isNativeDesktopAppWindowsSupported } from "./workspaceAppNativeWindows";
import { isAppSurfaceCrash, subscribeAppSurfaceCrashed } from "./appSurfaceFaults";
import { APP_FRAME_ALLOW, APP_FRAME_OPAQUE_SANDBOX, APP_FRAME_SANDBOX, hiddenFrameStyle } from "./appSurfaceHost";
import {
  buildRemoteAppFrameUrl,
  extractRemotePeerEntry,
  REMOTE_FRAME_BRIDGE_TIMEOUT_MS,
  REMOTE_FRAME_LOAD_STALL_MS,
  remoteFrameExpectsBridge,
  shouldUseRemoteAppFrame,
} from "./remoteAppFrameModel";
import { useRemoteAppFrame } from "./useRemoteAppFrame";
import { NativeAppSurfaceSlot } from "./nativeSurface/NativeAppSurfaceSlot";
import { useNativeAppSurface } from "./nativeSurface/useNativeAppSurface";
import {
  appSurface,
  createEmptyDockZones,
  type DockMoveDirection,
  type DockRightPosition,
  type DockZone,
  type DockZonesMap,
  type WorkspaceAppWindowMode,
} from "./workspaceAppWindowModel";
import { workspaceAppWindowStore } from "./workspaceAppWindowStore";
import { t } from "../../i18n";
import "./workspaceApps.css";
import "./scopedAppsSidebar.css";
import "./appFrameSwap.css";

export type WorkspaceAppAgentTab = AppAskTabCandidate;

export interface WorkspaceAppViewProps {
  app: ActiveAppInstance;
  peerId?: string | null;
  agentTabs: readonly WorkspaceAppAgentTab[];
  generalTab?: WorkspaceAppAgentTab | null;
  askCaptureDeps?: AppAskCaptureDeps;
  askPeerDeps?: AppAskPeerDeps;
  workspaceName?: string;
  mode?: WorkspaceAppWindowMode;
  dockZone?: DockZone | null;
  zones?: DockZonesMap;
  dockHidden?: boolean;
  dockedIndex?: number;
  dockedCount?: number;
  isDragging?: boolean;
  pointerShieldActive?: boolean;
  canPopOut?: boolean;
  onModeChange?: (mode: WorkspaceAppWindowMode) => void;
  onDockRight?: (position?: DockRightPosition) => void;
  onDockToZone?: (zone: DockZone) => void;
  onToggleDockHidden?: () => void;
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
  surfaceTestHooks?: SurfaceHostTestHooks;
}

export function WorkspaceAppView({
  app,
  peerId,
  agentTabs,
  generalTab = null,
  askCaptureDeps,
  askPeerDeps,
  mode = "full",
  dockZone = null,
  zones,
  isDragging = false,
  pointerShieldActive = false,
  canPopOut,
  onModeChange,
  onDockRight,
  onDockToZone,
  onToggleDockHidden,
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
  surfaceTestHooks,
}: WorkspaceAppViewProps) {
  const isSurface = isNativeSurfaceApp(app);
  const [liveSurfaceState, setLiveSurfaceState] = useState<SurfaceState | null>(null);
  const [bindMenuOpen, setBindMenuOpen] = useState(false);
  const [saveOpen, setSaveOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [handlesOpen, setHandlesOpen] = useState(false);
  const [healthPopoverOpen, setHealthPopoverOpen] = useState(false);
  const [saveTitle, setSaveTitle] = useState(app.title);
  const [saveSlug, setSaveSlug] = useState(app.slug ?? slugifyAppTitle(app.title));
  const [handlesDraft, setHandlesDraft] = useState((app.open_handles ?? []).join(", "));
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [localNotice, setLocalNotice] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const explicitPeerId = normalizeAppPeerId(peerId);
  const remotePeerId = explicitPeerId ?? relayTarget()?.id ?? null;
  const useRemoteFrame = !isSurface && shouldUseRemoteAppFrame();
  const [localAppOrigin, setLocalAppOrigin] = useState<string | null>(() =>
    !useRemoteFrame && remotePeerId ? peekLocalWorkspaceAppOrigin(remotePeerId, app.app_id) : null,
  );
  const [originError, setOriginError] = useState<string | null>(null);
  const [failedActiveFrameKey, setFailedActiveFrameKey] = useState<string | null>(null);
  const [activeFrameLoadedKey, setActiveFrameLoadedKey] = useState<string | null>(null);
  const [remoteBridgeConnectedKey, setRemoteBridgeConnectedKey] = useState<string | null>(null);
  const activeFrameKeyRef = useRef<string | null>(null);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const bodyWrapRef = useRef<HTMLDivElement | null>(null);
  const bindAnchorRef = useRef<HTMLDivElement | null>(null);
  const moreAnchorRef = useRef<HTMLDivElement | null>(null);
  const healthAnchorRef = useRef<HTMLDivElement | null>(null);
  const pendingIframeRef = useRef<HTMLIFrameElement | null>(null);
  const pendingReadyRef = useRef<() => void>(() => {});
  const activeReadyRef = useRef<() => void>(() => {});
  const onAskShortcutRef = useRef<() => void>(() => {});
  const localNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setLiveSurfaceState(null);
  }, [app.app_id]);

  // Every open and Reload asks the daemon again (a site can move after eviction or a re-pair)
  // and holds the site for this frame until it goes away.
  useEffect(() => {
    if (isSurface || !remotePeerId || useRemoteFrame) {
      setOriginError(null);
      return;
    }
    let cancelled = false;
    const frameId = nextRemoteFrameId();
    setLocalAppOrigin(peekLocalWorkspaceAppOrigin(remotePeerId, app.app_id));
    setOriginError(null);
    void getLocalWorkspaceAppOrigin(remotePeerId, app.app_id, frameId)
      .then((origin) => {
        if (!cancelled) setLocalAppOrigin(origin);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setLocalAppOrigin(null);
        setOriginError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
      releaseLocalWorkspaceAppOrigin(remotePeerId, app.app_id, frameId);
    };
  }, [isSurface, remotePeerId, useRemoteFrame, app.app_id, reloadNonce]);

  const remotePeerEntry = useMemo(
    () => (remotePeerId ? extractRemotePeerEntry(app) : null),
    [remotePeerId, app],
  );
  const remoteFrame = useRemoteAppFrame({
    enabled: useRemoteFrame,
    appId: app.app_id,
    appTitle: app.title,
    peerId: remotePeerId,
    entry: remotePeerEntry,
    reloadNonce,
  });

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
  const headerAgentPart = resolveHeaderAgentPart({ controllerLabel });
  const askChrome = resolveAskButtonChrome(mode);
  const resolvedUrls = useMemo(() => {
    if (isSurface) return null;
    if (useRemoteFrame) {
      if (!remoteFrame.session) return null;
      return {
        frameUrl: remoteFrame.session.url,
        iframeUrl: buildRemoteAppFrameUrl(remoteFrame.session.url, app, reloadNonce),
      };
    }
    return resolveWorkspaceAppIframeUrl(app, remotePeerId, localAppOrigin, reloadNonce);
  }, [isSurface, useRemoteFrame, remoteFrame.session, app, remotePeerId, localAppOrigin, reloadNonce]);
  const originAdmitted = useAppFrameOriginAdmitted(
    !useRemoteFrame && resolvedUrls ? appTargetOrigin(resolvedUrls.frameUrl) : null,
    !remotePeerId && app.source.kind === "url",
  );
  const frameAdmitted = useRemoteFrame ? Boolean(remoteFrame.session) : originAdmitted;
  const bridgeApp = useMemo(
    () => (resolvedUrls ? { ...app, frame_url: resolvedUrls.frameUrl } : app),
    [app, resolvedUrls],
  );
  const native = useNativeAppSurface({
    appId: app.app_id,
    peerId: remotePeerId,
    isSurface,
    mode,
    onAskShortcut: () => onAskShortcutRef.current(),
  });
  const { iframeRef, handleIframeLoad, requestInspectSnapshot, notice, keepAliveWhenHidden } = useWorkspaceAppBridge(
    bridgeApp,
    controllerLabel,
    {
      enabled: !isSurface && native.backend === "iframe",
      peerId: explicitPeerId,
      mode,
      surfaceVisible,
      surfaceZIndex,
      windowFocused,
      pendingIframeRef,
      remoteFrameNonce: useRemoteFrame ? (remoteFrame.session?.nonce ?? null) : null,
      onRemoteBridgeConnected: () => {
        const currentKey = activeFrameKeyRef.current;
        if (!currentKey) return;
        setRemoteBridgeConnectedKey(currentKey);
        setFailedActiveFrameKey((prev) => (prev === currentKey ? null : prev));
      },
      onPendingReady: () => pendingReadyRef.current(),
      onActiveReady: () => activeReadyRef.current(),
      onAskShortcut: () => onAskShortcutRef.current(),
    },
  );
  const askStateOverride = useMemo(() => {
    if (!isSurface || !liveSurfaceState) return undefined;
    const base =
      app.state && typeof app.state === "object" && !Array.isArray(app.state)
        ? (app.state as Record<string, unknown>)
        : {};
    return {
      ...base,
      ...(liveSurfaceState.url ? { url: liveSurfaceState.url } : {}),
      ...(liveSurfaceState.title ? { title: liveSurfaceState.title } : {}),
      ...(liveSurfaceState.profile ? { profile: liveSurfaceState.profile } : {}),
    };
  }, [isSurface, liveSurfaceState, app.state]);
  const canAreaAsk = !isLiveTranscriptApp(app);
  const areaAsk = useWorkspaceAppAreaAsk({
    app,
    peerId: remotePeerId,
    askPeerId: explicitPeerId,
    peerDeps: askPeerDeps,
    agentTabs,
    generalTab,
    iframeRef,
    captureTargetRef: isSurface || native.active ? bodyWrapRef : undefined,
    containerRef: rootRef,
    stateOverride: askStateOverride,
    enabled: canAreaAsk && surfaceVisible !== false,
    allowUnfocusedDocumentShortcut: mode === "detached",
    onBeforeToggle: () => closeAllMenus(),
    requestInspectSnapshot: native.requestInspectSnapshot ?? requestInspectSnapshot,
    onNotice: showLocalNotice,
    onError: setActionError,
    captureDeps: askCaptureDeps,
  });
  onAskShortcutRef.current = () => {
    if (!canAreaAsk || surfaceVisible === false) return;
    closeAllMenus();
    areaAsk.toggleAsk();
  };
  const iframeUrl = frameAdmitted ? (resolvedUrls?.iframeUrl ?? null) : null;
  const remoteSessionKey = useRemoteFrame ? (remoteFrame.session?.sessionKey ?? 0) : 0;
  const expectsRemoteBridge = useMemo(
    () => useRemoteFrame && remoteFrameExpectsBridge(app),
    [useRemoteFrame, app],
  );
  const frameTarget = useMemo(() => {
    if (!iframeUrl) return null;
    const identityKey = `${app.app_id}:${remotePeerId ?? "self"}`;
    const sessionSuffix = useRemoteFrame ? `:${remoteSessionKey}` : "";
    return {
      identityKey,
      frameKey: `${identityKey}:${app.revision}:${reloadNonce}${sessionSuffix}`,
      src: iframeUrl,
    };
  }, [app.app_id, app.revision, remotePeerId, reloadNonce, iframeUrl, useRemoteFrame, remoteSessionKey]);
  const activeFrameKey = frameTarget?.frameKey ?? null;
  activeFrameKeyRef.current = activeFrameKey;

  // Bounded failure detection for remote frames: catches HTTP 404/502/503 (which fire onLoad without
  // bridge.js) and stalled mobile connections without unmounting the iframe; clears automatically if
  // the slow frame finishes loading.
  useEffect(() => {
    if (!useRemoteFrame || !activeFrameKey) return;
    if (remoteBridgeConnectedKey === activeFrameKey) return;
    if (!expectsRemoteBridge && activeFrameLoadedKey === activeFrameKey) return;
    if (failedActiveFrameKey === activeFrameKey) return;
    const delayMs =
      activeFrameLoadedKey === activeFrameKey
        ? REMOTE_FRAME_BRIDGE_TIMEOUT_MS
        : REMOTE_FRAME_LOAD_STALL_MS;
    const timer = setTimeout(() => {
      setFailedActiveFrameKey(activeFrameKey);
    }, delayMs);
    return () => clearTimeout(timer);
  }, [
    useRemoteFrame,
    activeFrameKey,
    expectsRemoteBridge,
    remoteBridgeConnectedKey,
    activeFrameLoadedKey,
    failedActiveFrameKey,
  ]);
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
    bindHairlineRef,
  } = useSeamlessAppFrame({
    target: native.backend === "iframe" ? frameTarget : null,
    activeIframeRef: iframeRef,
    pendingIframeRef,
    onFrameReady: handleIframeLoad,
  });
  pendingReadyRef.current = handlePendingReady;
  activeReadyRef.current = handleActiveReady;
  // Hidden apps are display:none so the webview stops rendering them (rAF and WebGL loops halt).
  const framesHidden = surfaceVisible === false;
  const exitingFrameKey = frames.find((frame) => frame.role === "exiting")?.key;
  useEffect(() => {
    if (framesHidden && exitingFrameKey) handleExitingTransitionEnd(exitingFrameKey, "opacity");
  }, [framesHidden, exitingFrameKey, handleExitingTransitionEnd]);

  // A crash belongs to one frame: any new frame (Reload, a revision reload, another app) clears it.
  const frameKey = `${app.app_id}:${app.revision}:${reloadNonce}`;
  const [stoppedFrameKey, setStoppedFrameKey] = useState<string | null>(null);
  const appStopped = stoppedFrameKey === frameKey;
  const crashFrameUrl = resolvedUrls?.frameUrl ?? null;
  useEffect(() => {
    if (!crashFrameUrl) return;
    return subscribeAppSurfaceCrashed((event) => {
      if (isAppSurfaceCrash(event, app.app_id, crashFrameUrl)) setStoppedFrameKey(frameKey);
    });
  }, [app.app_id, crashFrameUrl, frameKey]);

  // A backend waiting for Node.js shows one calm card in the window instead of a frame that cannot load.
  const runtimeGate = useAppRuntimeInstall(app.app_id, app.backend_runtime, remotePeerId);
  const healthIndicator = resolveFrameHealthIndicator({
    appTitle: app.title,
    failedReload: failedReload ?? native.failedReload,
    backendRuntime: app.backend_runtime,
  });

  useEffect(() => {
    if (!healthIndicator) setHealthPopoverOpen(false);
  }, [healthIndicator]);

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
    setSaveOpen(false);
    setHandlesOpen(false);
    setHealthPopoverOpen(false);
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
      showLocalNotice(t("Saved to workspace"));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleCopyLink = async () => {
    const urlToCopy = isSurface
      ? resolveSurfaceAppCopyUrl(app, liveSurfaceState?.url)
      : useRemoteFrame
        ? app.frame_url
        : (resolvedUrls?.iframeUrl ?? app.frame_url);
    if (!urlToCopy) {
      showLocalNotice(t("No page URL yet"));
      return;
    }
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(urlToCopy);
        showLocalNotice(t("Link copied"));
      } else {
        showLocalNotice(urlToCopy);
      }
    } catch {
      setActionError(t("Could not copy link"));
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
      showLocalNotice(t("Handles updated"));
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

  const handleStop = async () => {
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
  const isDocked = mode === "docked";
  const isCompactMode = isFloating || isDocked;
  const dragRegionProps = isDetached ? ({ "data-tauri-drag-region": "" } as const) : undefined;
  const showPopOutButton = (canPopOut ?? isNativeDesktopAppWindowsSupported()) && !isDetached;
  const activeNotice = notice ?? native.notice ?? (localNotice ? { kind: "info" as const, text: localNotice } : null);

  const triggerDockRight = (position?: DockRightPosition) => {
    closeAllMenus();
    if (onDockToZone) {
      onDockToZone("right");
    } else if (onDockRight) {
      onDockRight(position);
    } else {
      onModeChange?.("docked");
    }
  };

  const moreMenuModel = buildWorkspaceAppMoreMenuModel({
    mode,
    showPopOut: showPopOutButton,
    isBound: controllerLabel !== null,
    isSaved: Boolean(app.saved),
    canDisconnect: !isLiveTranscriptApp(app),
    openHandlesCount: (app.open_handles ?? []).length,
    isSurface,
  });

  const moreMenuItems = buildMoreMenuEntries({
    model: moreMenuModel,
    appId: app.app_id,
    dockZone: mode === "docked" ? (dockZone ?? null) : "right",
    zones: zones ?? createEmptyDockZones(),
    zoneHasRoom: zones
      ? (zone) => workspaceAppWindowStore.zoneHasRoomFor(zone, appSurface(app.app_id))
      : undefined,
    split: moreMenuOpen ? splitMenuState(appSurface(app.app_id)) : undefined,
    onSplit: (edge) => splitBesideMain(appSurface(app.app_id), app.workspace_id, edge),
    agentTabs,
    controllerTabId: app.controller_tab_id ?? null,
    busyAction,
    onMoveToZone: (targetZone) => onDockToZone?.(targetZone),
    onFloat: () => onModeChange?.("floating"),
    onOpenAsTab: () => onModeChange?.("full"),
    onPopOut: () => onPopOut?.(),
    onClose: () => onClose?.(),
    onDockRightInDomios: () => onRedockRightInDomios?.(),
    onBind: (tabId) => void handleBind(tabId),
    onReload: () => void handleReload(),
    onCopyLink: () => void handleCopyLink(),
    onOpenSave: () => {
      closeAllMenus();
      setSaveOpen(true);
    },
    onOpenHandles: () => {
      closeAllMenus();
      setHandlesOpen(true);
    },
    onStop: () => void handleStop(),
  });

  return (
    <div
      ref={rootRef}
      data-testid="workspace-app-view"
      data-app-id={app.app_id}
      data-window-mode={mode}
      className={`workspace-app-view is-mode-${mode}`}
    >
      <header
        data-testid="workspace-app-header"
        data-dragging={isDragging ? "true" : undefined}
        data-window-focused={isDetached ? (windowFocused === false ? "false" : "true") : undefined}
        className={`workspace-app-header${isDetached ? " is-detached" : ""}${isDetached && windowChromeStart ? " has-chrome-start" : ""}${isFloating ? " is-compact" : ""}${isDocked ? " is-docked is-compact-dock" : ""}`}
        onPointerDown={!isDetached ? onHeaderPointerDown : undefined}
        {...dragRegionProps}
      >
        {windowChromeStart}
        <div className="workspace-app-header-left" {...dragRegionProps}>
          <span className="workspace-app-icon-tile" {...dragRegionProps}>
            <AppIcon icon={app.icon} size={isDocked ? 14 : isFloating ? 13 : 14} />
          </span>
          <span className="workspace-app-header-title" title={app.title} {...dragRegionProps}>
            {app.title}
          </span>
          {headerAgentPart.kind === "agent" && (
            <div className="workspace-app-header-agent" {...dragRegionProps}>
              <span className="workspace-app-header-sep" aria-hidden="true" {...dragRegionProps}>
                ·
              </span>
              {isSurface ? (
                <span
                  data-testid="workspace-app-connected-agent"
                  className="workspace-app-owner-btn"
                  title={t("Owned by {label}", { label: headerAgentPart.label })}
                  {...dragRegionProps}
                >
                  <span className="workspace-app-live-dot is-bound" aria-hidden="true" />
                  <span className="workspace-app-owner-label">{headerAgentPart.label}</span>
                </span>
              ) : (
                <div ref={bindAnchorRef} className="workspace-app-popover-anchor">
                  <button
                    type="button"
                    data-testid="workspace-app-bind-trigger"
                    className="workspace-app-owner-btn"
                    aria-haspopup="menu"
                    aria-expanded={bindMenuOpen}
                    aria-label="Change agent"
                    title="Change agent"
                    disabled={busyAction === "bind"}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={() => {
                      const next = !bindMenuOpen;
                      closeAllMenus();
                      setBindMenuOpen(next);
                    }}
                  >
                    <span className="workspace-app-live-dot is-bound" aria-hidden="true" />
                    <span className="workspace-app-owner-label">{headerAgentPart.label}</span>
                    <ChevronDown size={12} aria-hidden="true" />
                  </button>
                  <AnchoredPopover
                    open={bindMenuOpen}
                    anchor={bindAnchorRef}
                    placement="bottom-start"
                    gap={6}
                    shift
                    onClose={() => setBindMenuOpen(false)}
                  >
                    <div
                      role="menu"
                      aria-label="Connected agent"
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
                          className="workspace-app-menu-item"
                          onClick={() => void handleBind(null)}
                        >
                          <span>Disconnect agent</span>
                        </button>
                      )}
                    </div>
                  </AnchoredPopover>
                </div>
              )}
            </div>
          )}

          {healthIndicator && (
            <WorkspaceAppHealthControl
              indicator={healthIndicator}
              open={healthPopoverOpen}
              anchor={healthAnchorRef}
              reloading={busyAction === "reload"}
              onToggle={() => {
                const next = !healthPopoverOpen;
                closeAllMenus();
                setHealthPopoverOpen(next);
              }}
              onClose={() => setHealthPopoverOpen(false)}
              onReload={() => void handleReload()}
            />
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
        </div>

        {isDetached && (
          <div className="workspace-app-drag-spacer" data-tauri-drag-region="" aria-hidden="true" />
        )}

        <div className="workspace-app-header-right">
          {!isSurface && (
            <button
              type="button"
              data-testid="workspace-app-refresh-btn"
              className="workspace-app-ico-btn"
              aria-label={t("Refresh {title}", { title: app.title })}
              title="Refresh"
              disabled={busyAction === "reload"}
              data-busy={busyAction === "reload" || undefined}
              onClick={() => { closeAllMenus(); void handleReload(); }}
            >
              <RotateCw size={14} strokeWidth={1.8} aria-hidden="true" />
            </button>
          )}
          {canAreaAsk && (
            <>
              <WorkspaceAppAskButton
                ask={areaAsk}
                compact={askChrome.compact}
                onBeforeToggle={closeAllMenus}
              />
              {!isCompactMode && <span className="workspace-app-sep-v" aria-hidden="true" />}
            </>
          )}

          {mode === "full" && (
            <>
              <button
                type="button"
                data-testid="workspace-app-dock-btn"
                className="workspace-app-ico-btn"
                aria-label="Dock right"
                title="Dock right"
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
            </>
          )}

          {/* Same controls as a tab in the split: Float, and × that closes only this panel (the app keeps running). */}
          {isDocked && (
            <>
              <button
                type="button"
                data-testid="workspace-app-float-btn"
                className="workspace-app-ico-btn is-sm"
                aria-label="Float window"
                title="Float window"
                onClick={() => {
                  closeAllMenus();
                  onModeChange?.("floating");
                }}
              >
                <PictureInPicture2 size={14} strokeWidth={1.8} aria-hidden="true" />
              </button>
              {onClose ? (
                <button
                  type="button"
                  data-testid="workspace-app-close-panel-btn"
                  className="workspace-app-ico-btn is-sm"
                  aria-label="Close panel"
                  title="Close panel (the app keeps running)"
                  onClick={() => {
                    closeAllMenus();
                    onClose();
                  }}
                >
                  <X size={14} strokeWidth={1.8} aria-hidden="true" />
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="workspace-app-hide-btn"
                  className="workspace-app-ico-btn is-sm"
                  aria-label="Hide"
                  title="Hide"
                  onClick={() => onToggleDockHidden?.()}
                >
                  <Minus size={14} strokeWidth={1.8} aria-hidden="true" />
                </button>
              )}
            </>
          )}

          {isFloating && (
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
                aria-label="Open as tab"
                title="Open as tab"
                onClick={() => {
                  closeAllMenus();
                  onModeChange?.("full");
                }}
              >
                <Maximize2 size={14} strokeWidth={1.8} aria-hidden="true" />
              </button>
            </>
          )}

          {isDetached && (
            <>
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
              <span className="workspace-app-sep-v" aria-hidden="true" />
            </>
          )}

          <div ref={moreAnchorRef} className="workspace-app-popover-anchor">
            <DropdownMenu
              items={moreMenuItems}
              placement="bottom-end"
              menuLabel={t("App more actions")}
              menuTestId={isDocked ? `dock-header-menu-${app.app_id}` : "workspace-app-more-menu"}
              onOpenChange={(open) => {
                if (open) closeAllMenus();
                setMoreMenuOpen(open);
              }}
              trigger={
                <button
                  type="button"
                  data-testid="workspace-app-more-trigger"
                  className={`workspace-app-ico-btn${isCompactMode ? " is-sm" : ""}`}
                  aria-label="More actions"
                  title="More actions"
                >
                  <KebabGlyph />
                </button>
              }
            />
            {!app.saved && (
              <WorkspaceAppSavePopover
                open={saveOpen}
                anchor={moreAnchorRef}
                title={saveTitle}
                slug={saveSlug}
                busy={busyAction === "save"}
                onTitleChange={setSaveTitle}
                onSlugChange={setSaveSlug}
                onSubmit={() => void handleSave()}
                onClose={() => setSaveOpen(false)}
              />
            )}
            <WorkspaceAppHandlesPopover
              appId={app.app_id}
              open={handlesOpen}
              anchor={moreAnchorRef}
              value={handlesDraft}
              busy={busyAction === "handles"}
              onChange={setHandlesDraft}
              onSubmit={() => void handleSaveHandles()}
              onClose={() => setHandlesOpen(false)}
            />
          </div>

          {windowChromeEnd}
        </div>

        {hairline !== "hidden" && (
          <div
            ref={bindHairlineRef}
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
          <button
            type="button"
            className="workspace-app-ico-btn is-sm"
            aria-label="Dismiss error"
            onClick={() => setActionError(null)}
          >
            <X size={12} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
      )}

      <div ref={bodyWrapRef} className="workspace-app-iframe-wrap">
        {runtimeGate.view && runtimeGate.requirement ? (
          <div className="workspace-app-runtime-gate" data-testid="workspace-app-runtime-gate">
            <AppRuntimeNeededCard appTitle={app.title} appIcon={app.icon} requirement={runtimeGate.requirement} view={runtimeGate.view}
              onInstall={runtimeGate.install} onRecheck={runtimeGate.recheck} />
          </div>
        ) : isSurface ? (
          <WorkspaceAppNativeSurfaceBody
            app={app}
            peerId={remotePeerId}
            controllerLabel={controllerLabel}
            visible={surfaceVisible !== false}
            pointerShieldActive={pointerShieldActive || areaAsk.active}
            testHooks={surfaceTestHooks}
            onLiveStateChange={setLiveSurfaceState}
          />
        ) : resolvedUrls && native.active ? (
          <NativeAppSurfaceSlot
            surfaceKey={native.surfaceKey}
            app={bridgeApp}
            bridgePeerId={explicitPeerId}
            frame={frameTarget}
            controllerLabel={controllerLabel}
            mode={mode}
            visible={surfaceVisible !== false}
            windowFocused={windowFocused}
            zIndex={surfaceZIndex ?? (isFloating ? 45 : 26)}
            hostCover={areaAsk.active}
            stopped={appStopped}
            chromeRef={rootRef}
          />
        ) : resolvedUrls && native.backend === "pending" ? null : remoteFrame.error || originError ? (
          <div role="alert" data-testid="workspace-app-load-error" className="workspace-app-stopped">
            <span>{t("Could not load {title}", { title: app.title })}</span>
            {(remoteFrame.error || originError) && (
              <span className="workspace-app-load-detail">{remoteFrame.error ?? originError}</span>
            )}
            <button type="button" onClick={() => setReloadNonce((count) => count + 1)}>
              Reload
            </button>
          </div>
        ) : resolvedUrls && frameAdmitted ? (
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
                style={framesHidden ? hiddenFrameStyle(keepAliveWhenHidden) : shieldFrame ? { pointerEvents: "none" } : undefined}
                sandbox={useRemoteFrame ? APP_FRAME_OPAQUE_SANDBOX : APP_FRAME_SANDBOX}
                allow={APP_FRAME_ALLOW}
                onLoad={() => {
                  if (frame.role === "active") {
                    setActiveFrameLoadedKey(frame.key);
                    if (!expectsRemoteBridge) {
                      setFailedActiveFrameKey((prev) => (prev === frame.key ? null : prev));
                    }
                  } else if (frame.role === "pending") {
                    setActiveFrameLoadedKey(frame.key);
                  }
                  handleFrameLoad(frame.role, frame.key);
                }}
                onError={() => {
                  if (frame.role === "active") {
                    setFailedActiveFrameKey(frame.key);
                  }
                  handleFrameError(frame.role, frame.key);
                }}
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
        ) : (
          <div role="status" className="workspace-app-notice">
            {useRemoteFrame ? t("Loading {title}…", { title: app.title }) : t("Connecting to isolated app proxy…")}
          </div>
        )}
        {canAreaAsk && (
          <WorkspaceAppAreaAskLayer app={app} ask={areaAsk} onError={setActionError} />
        )}
        {frameTarget && failedActiveFrameKey === frameTarget.frameKey && !appStopped && (
          <div role="alert" data-testid="workspace-app-load-error" className="workspace-app-stopped">
            <span>{t("Could not load {title}", { title: app.title })}</span>
            <span className="workspace-app-load-detail">The app frame failed to load.</span>
            <button
              type="button"
              onClick={() => {
                setFailedActiveFrameKey(null);
                setReloadNonce((count) => count + 1);
              }}
            >
              Reload
            </button>
          </div>
        )}
        {appStopped && (
          <div role="alert" data-testid="workspace-app-stopped" className="workspace-app-stopped">
            <span>{t("{title} stopped", { title: app.title })}</span>
            <button type="button" onClick={() => setReloadNonce((count) => count + 1)}>
              Reload
            </button>
          </div>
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
