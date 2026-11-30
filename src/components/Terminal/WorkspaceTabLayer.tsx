import { type ComponentProps, memo, useCallback, useRef } from "react";
import { useTabPrewarm } from "../../hooks/terminal/useTabPrewarm";
import {
  needsBackendPrewarm,
  workspacePrewarmInput,
} from "../../hooks/terminal/workspacePrewarmModel";
import { invoke } from "../../lib/bridge";
import type {
  ApiConfig,
  FontConfig,
  Tab,
  TerminalConfigSettings,
  ThemeConfig,
  Workspace,
} from "../../lib/types";
import { useMuxSelector } from "../../store/multiplexer";
import type { ExtendedState } from "../../store/multiplexer/tree";
import { WorkspacePaneState } from "../shared/FolderPaneState";
import { TabContent } from "./TabContent";
import { useLiveTranscriptHost } from "./useLiveTranscriptPanel";

// Selects its own tab so live telemetry re-renders only this tab's content.
const MountedTabContent = memo(function MountedTabContent({
  tabId,
  ...props
}: Omit<ComponentProps<typeof TabContent>, "tab"> & { tabId: string }) {
  const tab = useMuxSelector(useCallback((state: ExtendedState) => state.tabs[tabId], [tabId]));
  return <TabContent tab={tab} {...props} />;
});

export function shouldMountWorkspaceTab(input: {
  isActiveTab: boolean;
  isMainTab: boolean;
  prewarmed: boolean;
  isTranscriptOwner: boolean;
}): boolean {
  return input.isActiveTab || input.isMainTab || input.prewarmed || input.isTranscriptOwner;
}

export function useWorkspaceTabPrewarm(input: {
  locked: boolean;
  activeWorkspace: Workspace | undefined;
  activeTabId: string | null;
  workspaces: readonly Workspace[];
  tabs: Readonly<Record<string, Tab>>;
}): ReadonlySet<string> {
  const tabsRef = useRef(input.tabs);
  tabsRef.current = input.tabs;
  const prewarmBackendTab = useCallback(async (tabId: string) => {
    const tab = tabsRef.current[tabId];
    if (!needsBackendPrewarm(tab)) return;
    await invoke("spawn_pty", {
      tabId: tab.id,
      cwd: tab.cwd ?? undefined,
      cols: 120,
      rows: 30,
    }).catch((error) => {
      console.warn(`[prewarm] failed to activate backend for tab ${tabId}:`, error);
    });
  }, []);
  return useTabPrewarm({
    ...workspacePrewarmInput(
      input.locked ? undefined : input.activeWorkspace,
      input.activeTabId,
      input.tabs,
    ),
    liveTabIds: input.workspaces.flatMap((ws) => ws.tabs),
    prewarmTab: prewarmBackendTab,
  });
}

export interface WorkspaceTabLayerProps {
  workspaces: readonly Workspace[];
  tabs: Readonly<Record<string, Tab>>;
  activeWorkspaceId: string | null;
  activeTabIds: Readonly<Record<string, string | null | undefined>>;
  focusedTabId: string | null;
  prewarmTabIds: ReadonlySet<string>;
  workspaceViewActive: boolean;
  workspaceCanvasVisible: boolean;
  coveredByOverlay: boolean;
  onFocusTab: (tabId: string) => void;
  onTabPty: (tabId: string, ptyId: string) => void;
  theme: ThemeConfig;
  fontConfig: FontConfig;
  terminalConfig: TerminalConfigSettings;
  usageEnabledByProvider: Record<string, boolean | undefined>;
  api: ApiConfig;
  uiFontScale: number;
}

export function WorkspaceTabLayer({
  workspaces,
  tabs,
  activeWorkspaceId,
  activeTabIds,
  focusedTabId,
  prewarmTabIds,
  workspaceViewActive,
  workspaceCanvasVisible,
  coveredByOverlay,
  onFocusTab,
  onTabPty,
  theme,
  fontConfig,
  terminalConfig,
  usageEnabledByProvider,
  api,
  uiFontScale,
}: WorkspaceTabLayerProps) {
  const liveTranscript = useLiveTranscriptHost();
  const handlePtySpawned = useCallback(
    (tabId: string, ptyId: string) => {
      invoke("mux_link_pty", { tabId, ptyId }).catch(() => {});
      onTabPty(tabId, ptyId);
    },
    [onTabPty],
  );

  return (
    <>
      {workspaces.map((ws) => (
        <WorkspacePaneState
          key={ws.id}
          workspace={ws}
          visible={workspaceViewActive && ws.id === activeWorkspaceId}
        >
          {ws.tabs.map((tabId) => {
            const tab = tabs[tabId];
            if (!tab) return null;
            const isActiveTab = ws.id === activeWorkspaceId && tabId === activeTabIds[ws.id];
            // Main tab mounts on boot so its chat/SSE state stays live.
            const isMainTab = ws.protected === true && tab.protected === true;
            if (
              !shouldMountWorkspaceTab({
                isActiveTab,
                isMainTab,
                prewarmed: prewarmTabIds.has(tabId),
                isTranscriptOwner: Boolean(
                  liveTranscript?.hasSession?.(tabId) || liveTranscript?.ownerId === tabId,
                ),
              })
            ) {
              return null;
            }
            const isVisible = workspaceViewActive && isActiveTab && !workspaceCanvasVisible;
            return (
              <div
                key={tabId}
                className="absolute inset-0"
                data-appearance-lab-chat={isVisible ? "" : undefined}
                data-motion={isVisible ? undefined : "paused"}
                data-layer-hidden={isVisible ? undefined : "true"}
                inert={!isVisible || coveredByOverlay || undefined}
                style={{
                  zIndex: isVisible ? 1 : 0,
                  opacity: isVisible ? 1 : 0,
                  pointerEvents: isVisible ? "auto" : "none",
                  visibility: isVisible ? "visible" : "hidden",
                }}
              >
                <MountedTabContent
                  tabId={tabId}
                  isFocused={focusedTabId === tabId}
                  onFocusTab={onFocusTab}
                  onPtySpawned={handlePtySpawned}
                  theme={theme}
                  fontConfig={fontConfig}
                  terminalConfig={terminalConfig}
                  usageEnabledByProvider={usageEnabledByProvider}
                  api={api}
                  workspaceCwd={ws.cwd ?? null}
                  workspaceId={ws.id}
                  uiFontScale={uiFontScale}
                  isVisible={isVisible}
                />
              </div>
            );
          })}
        </WorkspacePaneState>
      ))}
    </>
  );
}
