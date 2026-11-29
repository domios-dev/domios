import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useConfig } from "../../hooks/useConfig";
import { appearanceLookStyle } from "../../lib/appearance";
import { invoke } from "../../lib/bridge";
import { DEFAULT_THEME, isLightColor, readCachedTheme, readCachedThemeVars } from "../../lib/themeCss";
import type { Tab, Workspace } from "../../lib/types";
import { useAllApps, type ActiveAppInstance } from "../../lib/workspaceApps";
import { displayTitleForTab } from "../../store/multiplexer/tree";
import { Loader } from "../shared/Loader";
import { WorkspaceAppView, type WorkspaceAppAgentTab } from "./WorkspaceAppView";
import {
  closeWorkspaceAppWindow,
  emitWorkspaceAppRedock,
} from "./workspaceAppNativeWindows";

export interface DetachedAppWindowProps {
  appId: string;
  workspaceId?: string;
}

interface MuxStateSnapshot {
  workspaces?: Workspace[];
  tabs?: Record<string, Tab>;
}

const EMPTY_AGENT_TABS: readonly WorkspaceAppAgentTab[] = [];

export function DetachedAppWindow({ appId, workspaceId }: DetachedAppWindowProps) {
  const { config } = useConfig(true);
  const allAppsFeed = useAllApps(true);
  const [muxSnapshot, setMuxSnapshot] = useState<MuxStateSnapshot | null>(null);
  const [appOverride, setAppOverride] = useState<ActiveAppInstance | null>(null);
  const closingRef = useRef(false);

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
    void invoke<MuxStateSnapshot>("mux_get_state")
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
  }, [appId]);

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

  const closeOwnWindow = useCallback(async () => {
    if (closingRef.current) return;
    closingRef.current = true;
    try {
      const closed = await closeWorkspaceAppWindow(appId);
      if (!closed && typeof window !== "undefined") {
        window.close();
      }
    } catch {
      if (typeof window !== "undefined") window.close();
    }
  }, [appId]);

  // Close the OS window automatically when the running app disappears (stopped externally).
  useEffect(() => {
    if (!allAppsFeed.loaded || allAppsFeed.loading) return;
    if (!feedApp) {
      void closeOwnWindow();
    }
  }, [allAppsFeed.loaded, allAppsFeed.loading, feedApp, closeOwnWindow]);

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
        result.push({ id: tab.id, title: displayTitleForTab(tab) });
      }
    }
    return result;
  }, [effectiveWorkspaceId, muxSnapshot]);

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

  return (
    <div
      data-testid="detached-app-window"
      data-app-id={appId}
      className="flex flex-col w-screen h-screen overflow-hidden"
      style={{
        backgroundColor: activeTheme.background,
        color: activeTheme.foreground,
      }}
    >
      {app ? (
        <WorkspaceAppView
          app={app}
          workspaceName={workspaceName}
          agentTabs={agentTabs}
          mode="detached"
          canPopOut={false}
          onRedockInDomios={() => void handleRedockInDomios()}
          onRedockRightInDomios={() => void handleRedockRightInDomios()}
          onStop={handleStop}
          onAppUpdated={(next) => setAppOverride(next)}
        />
      ) : (
        <div className="flex-1 relative">
          <Loader variant="region" label="Loading workspace app" />
        </div>
      )}
    </div>
  );
}
