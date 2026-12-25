import { ChevronRight } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useConfig } from "../../hooks/useConfig";
import { appearanceLookStyle } from "../../lib/appearance";
import { invoke } from "../../lib/bridge";
import { nativeBridge } from "../../lib/nativeBridge";
import { DEFAULT_THEME, isLightColor, readCachedTheme, readCachedThemeVars } from "../../lib/themeCss";
import type { Tab, Workspace } from "../../lib/types";
import { useAllApps, type ActiveAppInstance } from "../../lib/workspaceApps";
import { displayTitleForTab } from "../../store/multiplexer/tree";
import { Button } from "../shared/Button";
import { Loader } from "../shared/Loader";
import { t } from "../../i18n";
import {
  useWindowFrameState,
  WindowControls,
  type WindowFrameState,
} from "../Titlebar/WindowControls";
import { readDetachedAppPeer } from "./detachedAppPeer";
import { WorkspaceAppView, type WorkspaceAppAgentTab } from "./WorkspaceAppView";
import type { SurfaceHostTestHooks } from "./WorkspaceAppNativeSurfaceBody";
import { findLocalGeneralAgentTab, toWorkspaceAppAgentTab } from "./workspaceAppAskModel";
import {
  closeWorkspaceAppWindow,
  emitWorkspaceAppRedock,
} from "./workspaceAppNativeWindows";

export interface DetachedAppWindowProps {
  appId: string;
  workspaceId?: string;
  frameStateOverride?: Partial<WindowFrameState>;
  loadTimeoutMs?: number;
  surfaceTestHooks?: SurfaceHostTestHooks;
}

interface MuxStateSnapshot {
  workspaces?: Workspace[];
  tabs?: Record<string, Tab>;
}

const EMPTY_AGENT_TABS: readonly WorkspaceAppAgentTab[] = [];
const DEFAULT_LOAD_TIMEOUT_MS = 8_000;

function sanitizeInitialTitle(raw: string | null | undefined): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed || trimmed === "Domios" || trimmed === "CodeTerm") return "";
  return trimmed;
}

function readInitialDetachedTitle(): string {
  if (typeof window !== "undefined") {
    const injected = (window as { __CODETERM_DETACHED_APP__?: { title?: string } })
      .__CODETERM_DETACHED_APP__?.title;
    const cleanInjected = sanitizeInitialTitle(injected);
    if (cleanInjected) return cleanInjected;
  }
  if (typeof document !== "undefined") {
    return sanitizeInitialTitle(document.title);
  }
  return "";
}

export function DetachedAppWindow({
  appId,
  workspaceId,
  frameStateOverride,
  loadTimeoutMs = DEFAULT_LOAD_TIMEOUT_MS,
  surfaceTestHooks,
}: DetachedAppWindowProps) {
  const { config } = useConfig(true);
  const [peerId] = useState(() => readDetachedAppPeer(appId));
  const allAppsFeed = useAllApps(true, peerId);
  const liveFrameState = useWindowFrameState();
  const [muxSnapshot, setMuxSnapshot] = useState<MuxStateSnapshot | null>(null);
  const [appOverride, setAppOverride] = useState<ActiveAppInstance | null>(null);
  const [initialWindowTitle, setInitialWindowTitle] = useState<string>(readInitialDetachedTitle);
  const [loadTimedOut, setLoadTimedOut] = useState(false);
  const closingRef = useRef(false);

  const frameState = useMemo<WindowFrameState>(() => {
    if (!frameStateOverride) return liveFrameState;
    const platform = frameStateOverride.platform ?? liveFrameState.platform;
    const mac = frameStateOverride.mac ?? (frameStateOverride.platform ? platform === "macos" : liveFrameState.mac);
    return {
      native: frameStateOverride.native ?? liveFrameState.native,
      mac,
      platform,
      maximized: frameStateOverride.maximized ?? liveFrameState.maximized,
      focused: frameStateOverride.focused ?? liveFrameState.focused,
    };
  }, [liveFrameState, frameStateOverride]);

  const initialTheme = useMemo(() => readCachedTheme() ?? DEFAULT_THEME, []);
  const initialVars = useMemo(() => readCachedThemeVars(), []);
  const activeTheme = config?.theme ?? initialTheme;
  const activeTuning = config?.appearance ?? null;
  const themeStyles = useMemo(
    () => (config?.theme ? appearanceLookStyle({ theme: activeTheme, tuning: activeTuning }) : initialVars ?? appearanceLookStyle({ theme: activeTheme, tuning: activeTuning })),
    [activeTheme, activeTuning, config?.theme, initialVars],
  );

  useLayoutEffect(() => {
    const root = document.documentElement;
    for (const [key, value] of Object.entries(themeStyles)) {
      if (root.style.getPropertyValue(key) !== value) {
        root.style.setProperty(key, value);
      }
    }
    const scheme = isLightColor(activeTheme.background) ? "light" : "dark";
    root.style.colorScheme = scheme;
    root.dataset.ctTheme = scheme;
    const fontSize = (config?.font?.size ?? 13) + 2 + (activeTuning?.font_size ?? 0);
    root.style.fontSize = `${fontSize}px`;
  }, [themeStyles, activeTheme.background, config?.font?.size, activeTuning?.font_size]);

  useEffect(() => {
    let cancelled = false;
    const readTitle = nativeBridge.window?.title;
    if (typeof readTitle !== "function") return;
    void readTitle()
      .then((value) => {
        if (cancelled) return;
        const clean = sanitizeInitialTitle(value);
        if (clean) setInitialWindowTitle(clean);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const read = peerId
      ? invoke<MuxStateSnapshot>("mesh_peer_mux_state", { peerId })
      : invoke<MuxStateSnapshot>("mux_get_state");
    void read
      .then((snapshot) => {
        if (!cancelled && snapshot && typeof snapshot === "object") {
          setMuxSnapshot(snapshot);
        }
      })
      .catch(() => {
        // Detached window remains functional with app's controller metadata even without mux snapshot.
      });
    return () => {
      cancelled = true;
    };
  }, [appId, peerId]);

  const feedApp = useMemo(
    () => allAppsFeed.active.find((item) => item.app_id === appId) ?? null,
    [allAppsFeed.active, appId],
  );

  useEffect(() => {
    if (feedApp) {
      setAppOverride(null);
    }
  }, [feedApp]);

  const app = feedApp ?? (appOverride && appOverride.app_id === appId ? appOverride : null);
  const effectiveWorkspaceId = app?.workspace_id ?? workspaceId ?? "";

  useEffect(() => {
    if (app?.title) {
      document.title = app.title;
    }
  }, [app?.title]);

  // A window torn off a moment ago can fail its first fetch before its connection is up; the
  // feed refreshes on app events, so an error only counts once the load deadline has passed.
  useEffect(() => {
    if (app || (allAppsFeed.loaded && !allAppsFeed.error)) {
      setLoadTimedOut(false);
      return;
    }
    const timer = setTimeout(() => {
      setLoadTimedOut(true);
    }, loadTimeoutMs);
    return () => clearTimeout(timer);
  }, [app, allAppsFeed.loaded, allAppsFeed.error, loadTimeoutMs]);

  const closeOwnWindow = useCallback(async () => {
    if (closingRef.current) return;
    closingRef.current = true;
    try {
      const closed = await closeWorkspaceAppWindow(appId);
      if (!closed) {
        if (nativeBridge.window) {
          await nativeBridge.window.close();
        } else if (typeof window !== "undefined") {
          window.close();
        }
      }
    } catch {
      if (nativeBridge.window) {
        await nativeBridge.window.close().catch(() => {});
      } else if (typeof window !== "undefined") {
        window.close();
      }
    }
  }, [appId]);

  // Close the OS window automatically when the running app disappears (stopped externally).
  useEffect(() => {
    if (!allAppsFeed.loaded || allAppsFeed.loading || allAppsFeed.error) return;
    if (!feedApp) {
      void closeOwnWindow();
    }
  }, [allAppsFeed.loaded, allAppsFeed.loading, allAppsFeed.error, feedApp, closeOwnWindow]);

  const workspaceName = useMemo(() => {
    if (!effectiveWorkspaceId || !muxSnapshot?.workspaces) return undefined;
    return muxSnapshot.workspaces.find((ws) => ws.id === effectiveWorkspaceId)?.name;
  }, [effectiveWorkspaceId, muxSnapshot]);

  const agentTabs = useMemo<readonly WorkspaceAppAgentTab[]>(() => {
    if (!effectiveWorkspaceId || !muxSnapshot?.workspaces || !muxSnapshot?.tabs) {
      return EMPTY_AGENT_TABS;
    }
    const workspace = muxSnapshot.workspaces.find((ws) => ws.id === effectiveWorkspaceId);
    if (!workspace) return EMPTY_AGENT_TABS;
    const result: WorkspaceAppAgentTab[] = [];
    for (const tabId of workspace.tabs) {
      const tab = muxSnapshot.tabs[tabId];
      if (!tab) continue;
      if (tab.agent_type || tab.backing?.kind === "chat_backend") {
        result.push(toWorkspaceAppAgentTab(tab, displayTitleForTab(tab)));
      }
    }
    return result;
  }, [effectiveWorkspaceId, muxSnapshot]);

  const generalTab = useMemo(
    () => findLocalGeneralAgentTab(muxSnapshot?.tabs, displayTitleForTab),
    [muxSnapshot],
  );

  const handleRedockInDomios = useCallback(async () => {
    await emitWorkspaceAppRedock(appId, effectiveWorkspaceId, "full");
    await closeOwnWindow();
  }, [appId, effectiveWorkspaceId, closeOwnWindow]);

  const handleRedockRightInDomios = useCallback(async () => {
    await emitWorkspaceAppRedock(appId, effectiveWorkspaceId, "docked");
    await closeOwnWindow();
  }, [appId, effectiveWorkspaceId, closeOwnWindow]);

  const handleStop = useCallback(() => {
    void closeOwnWindow();
  }, [closeOwnWindow]);

  const handleWindowClose = useCallback(() => {
    void closeOwnWindow();
  }, [closeOwnWindow]);

  const windowChromeStart = frameState.native && frameState.mac ? (
    <WindowControls
      variant="detached"
      maximized={frameState.maximized}
      focused={frameState.focused}
      platformOverride="macos"
      onClose={handleWindowClose}
    />
  ) : undefined;

  const windowChromeEnd = frameState.native && !frameState.mac ? (
    <div className="workspace-app-chrome-end">
      <span className="workspace-app-sep-v workspace-app-chrome-sep" aria-hidden="true" />
      <WindowControls
        variant="detached"
        maximized={frameState.maximized}
        focused={frameState.focused}
        platformOverride="windows"
        onClose={handleWindowClose}
      />
    </div>
  ) : undefined;

  const windowFrame = frameState.platform === "linux" && !frameState.maximized ? "inset" : "none";
  const loadFailed = !app && loadTimedOut;

  return (
    <div
      data-testid="detached-app-window"
      data-app-id={appId}
      data-maximized={frameState.maximized ? "true" : "false"}
      data-window-focused={frameState.focused ? "true" : "false"}
      data-window-frame={windowFrame}
      className="detached-app-window flex flex-col w-screen h-screen overflow-hidden"
      style={{
        backgroundColor: activeTheme.background,
        color: activeTheme.foreground,
      }}
    >
      {app ? (
        <WorkspaceAppView
          app={app}
          peerId={peerId}
          workspaceName={workspaceName}
          agentTabs={agentTabs}
          generalTab={generalTab}
          mode="detached"
          canPopOut={false}
          windowChromeStart={windowChromeStart}
          windowChromeEnd={windowChromeEnd}
          windowFocused={frameState.focused}
          onRedockInDomios={() => void handleRedockInDomios()}
          onRedockRightInDomios={() => void handleRedockRightInDomios()}
          onStop={handleStop}
          onAppUpdated={(next) => setAppOverride(next)}
          surfaceTestHooks={surfaceTestHooks}
        />
      ) : (
        <>
          <header
            className={`workspace-app-header is-detached${windowChromeStart ? " has-chrome-start" : ""}`}
            data-testid="workspace-app-header"
            data-state={loadFailed ? "error" : "loading"}
            data-window-focused={frameState.focused ? "true" : "false"}
            data-tauri-drag-region=""
          >
            {windowChromeStart}
            <div className="workspace-app-header-left" data-tauri-drag-region="">
              <span className="workspace-app-icon-tile" data-tauri-drag-region="" aria-hidden="true" />
              {initialWindowTitle && (
                <span
                  className="workspace-app-header-title is-loading-title"
                  data-tauri-drag-region=""
                  title={initialWindowTitle}
                >
                  {initialWindowTitle}
                </span>
              )}
            </div>
            <div className="workspace-app-drag-spacer" data-tauri-drag-region="" aria-hidden="true" />
            {windowChromeEnd && (
              <div className="workspace-app-header-right">
                {windowChromeEnd}
              </div>
            )}
          </header>
          {loadFailed ? (
            <div className="detached-app-error-body" data-testid="detached-app-error">
              <p className="detached-app-error-message">Couldn&apos;t reach Domios to load this app.</p>
              <Button variant="outline" className="detached-app-error-btn" onClick={handleWindowClose}>
                Close window
              </Button>
              {allAppsFeed.error && (
                <details className="detached-app-error-details">
                  <summary className="detached-app-error-summary">
                    <ChevronRight size={12} aria-hidden="true" className="detached-app-error-chevron" />
                    <span>Details</span>
                  </summary>
                  <pre className="detached-app-error-pre">{allAppsFeed.error}</pre>
                </details>
              )}
            </div>
          ) : (
            <div className="flex-1 relative">
              <Loader variant="region" label={t("Loading workspace app")} />
            </div>
          )}
        </>
      )}
    </div>
  );
}
