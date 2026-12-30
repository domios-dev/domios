import {
  type CSSProperties,
  type ComponentProps,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
} from "react";
import { useTabPrewarm } from "../../hooks/terminal/useTabPrewarm";
import {
  needsBackendPrewarm,
  workspacePrewarmInput,
} from "../../hooks/terminal/workspacePrewarmModel";
import { invoke } from "../../lib/bridge";
import { dockedWorkspaceTabIds } from "./tabWindowActions";
import type {
  ApiConfig,
  FontConfig,
  Tab,
  TerminalConfigSettings,
  ThemeConfig,
  Workspace,
} from "../../lib/types";
import { useMuxSelector } from "../../store/multiplexer";
import { t } from "../../i18n";
import type { ExtendedState } from "../../store/multiplexer/tree";
import {
  tabSurfaceFocusStore,
  useSurfaceHostShell,
} from "../Apps/surfaceHostContext";
import {
  DEFAULT_FLOATING_HEIGHT,
  DEFAULT_FLOATING_WIDTH,
  DEFAULT_VIEWPORT,
  FLOATING_BASE_Z_INDEX,
  getSurfaceEntry,
  surfaceKey,
  tabSurface,
  type DockMoveDirection,
  type DockRightPosition,
  type FloatingSurfaceRect,
  type FloatingWindowState,
  type StickyEdgeAnchor,
  type SurfaceWindowMode,
  type ViewportSize,
} from "../Apps/surfaceWindowModel";
import { useSurfaceWindowFocus } from "../Apps/useWorkspaceAppFocus";
import { registerMainTabActivator } from "../Apps/splitDropActions";
import {
  surfaceWindowStore,
  useSurfaceWindowState,
} from "../Apps/workspaceAppWindowStore";
import "../Apps/appWindowMotion.css";
import { WorkspacePaneState } from "../shared/FolderPaneState";
import { TabContent } from "./TabContent";
import { TabContentPortal } from "./TabContentPortal";
import { TransientTabChatContext, type TransientChatMount } from "./transientTabChat";
import { TabWindowContext, type TabWindowChromeState } from "./TabWindowChrome";
import { resolveTabLayerVisibility } from "./tabWindowModel";
import { EmptyMainPane } from "./EmptyMainPane";
import { resolveEmptyMainPane } from "./emptyMainPaneModel";
import { useLiveTranscriptHost } from "./useLiveTranscriptPanel";
import { tabInView, useTabInView } from "./windowPresence";
import { useTabWindowDrag } from "./useTabWindowDrag";
import { chatChangesStore } from "./chatChangesStore";
import { chatDocumentsStore } from "./chatDocumentsStore";
import { estimateHostChatChars as estimateTabTranscriptChars } from "./hostChatPictures";

function currentViewport(): ViewportSize {
  if (typeof window === "undefined") return DEFAULT_VIEWPORT;
  return {
    width: window.innerWidth || DEFAULT_VIEWPORT.width,
    height: window.innerHeight || DEFAULT_VIEWPORT.height,
  };
}

// Selects its own tab so live telemetry re-renders only this tab's content.
const MountedTabContent = memo(function MountedTabContent({
  tabId,
  ...props
}: Omit<ComponentProps<typeof TabContent>, "tab"> & { tabId: string }) {
  const tab = useMuxSelector(useCallback((state: ExtendedState) => state.tabs[tabId], [tabId]), Object.is, { tabId });
  return <TabContent tab={tab} {...props} />;
});

const keepPortalOpen = () => {};

export function shouldMountWorkspaceTab(input: {
  isActiveTab: boolean;
  isMainTab: boolean;
  prewarmed: boolean;
  isTranscriptOwner: boolean;
  isWindowed?: boolean;
}): boolean {
  return (
    input.isActiveTab ||
    input.isMainTab ||
    input.prewarmed ||
    input.isTranscriptOwner ||
    input.isWindowed === true
  );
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
    prewarmMode: "intent",
    tabMemoryWeight: estimateTabTranscriptChars,
  });
}

interface WorkspaceTabSurfaceItemProps {
  tab: Tab;
  workspaceId: string;
  workspaceCwd: string | null;
  isActiveTab: boolean;
  isFocused: boolean;
  workspaceViewActive: boolean;
  workspaceCanvasVisible: boolean;
  coveredByOverlay: boolean;
  mainCovered: boolean;
  mode: SurfaceWindowMode;
  floating: FloatingWindowState;
  edgeAnchor: StickyEdgeAnchor | null;
  onFocusTab: (tabId: string) => void;
  onReturnTabToFull?: (workspaceId: string, tabId: string) => void;
  onPtySpawned: (tabId: string, ptyId: string) => void;
  onRegisterSurface: (key: string, node: HTMLElement | null) => void;
  onFlushPendingFocus: (key: string, mode: SurfaceWindowMode, visible: boolean) => void;
  theme: ThemeConfig;
  fontConfig: FontConfig;
  terminalConfig: TerminalConfigSettings;
  usageEnabledByProvider: Record<string, boolean | undefined>;
  api: ApiConfig;
  uiFontScale: number;
  chatPortal?: TransientChatMount | null;
}

const WorkspaceTabSurfaceItem = memo(function WorkspaceTabSurfaceItem({
  tab,
  workspaceId,
  workspaceCwd,
  isActiveTab,
  isFocused,
  workspaceViewActive,
  workspaceCanvasVisible,
  coveredByOverlay,
  mainCovered,
  mode,
  floating,
  edgeAnchor,
  onFocusTab,
  onReturnTabToFull,
  onPtySpawned,
  onRegisterSurface,
  onFlushPendingFocus,
  theme,
  fontConfig,
  terminalConfig,
  usageEnabledByProvider,
  api,
  uiFontScale,
  chatPortal,
}: WorkspaceTabSurfaceItemProps) {
  const tabId = tab.id;
  const inPortal = chatPortal != null;
  const key = surfaceKey(tabSurface(tabId));
  const surfaceNodeRef = useRef<HTMLDivElement | null>(null);
  const shell = useSurfaceHostShell();
  const dockedSlot = mode === "docked" ? (shell.dockedSlotsByKey.get(key) ?? null) : null;

  const visibility = resolveTabLayerVisibility({
    mode,
    isActiveTab,
    workspaceViewActive,
    workspaceCanvasVisible,
    coveredByOverlay,
    mainCovered,
  });
  useTabInView(tabId, tabInView({
    inPortal,
    mode,
    isActiveTab,
    hasDockSlot: dockedSlot !== null,
    workspaceViewActive,
    workspaceCanvasVisible,
    covered: coveredByOverlay || mainCovered,
  }));

  useEffect(() => {
    onFlushPendingFocus(key, mode, visibility.isVisible);
  }, [key, mode, visibility.isVisible, onFlushPendingFocus]);

  // Evict per-tab derived caches only when this surface truly unmounts (never while docked/floating/main keeps it mounted).
  useEffect(() => () => {
    chatChangesStore.evict(tabId);
    chatDocumentsStore.evict(tabId);
  }, [tabId]);

  const handleRef = useCallback(
    (node: HTMLDivElement | null) => {
      surfaceNodeRef.current = node;
      onRegisterSurface(key, node);
    },
    [key, onRegisterSurface],
  );

  const handleBringToFront = useCallback(() => {
    surfaceWindowStore.bringSurfaceToFront(tabSurface(tabId));
  }, [tabId]);

  const handleDockToZone = useCallback(
    (zone: "top" | "right" | "bottom" | "bottom-right" = "right", insertIndex?: number) => {
      surfaceWindowStore.dockSurface(tabSurface(tabId), workspaceId, zone, {
        ...(insertIndex !== undefined ? { index: insertIndex } : {}),
        viewport: currentViewport(),
      });
      onFocusTab(tabId);
    },
    [onFocusTab, tabId, workspaceId],
  );

  const handleDockRight = useCallback(
    (position?: DockRightPosition) => {
      surfaceWindowStore.dockSurface(tabSurface(tabId), workspaceId, "right", {
        position,
        viewport: currentViewport(),
      });
      onFocusTab(tabId);
    },
    [onFocusTab, tabId, workspaceId],
  );

  const handleStickFloating = useCallback(
    (rect: FloatingSurfaceRect, anchor: StickyEdgeAnchor) => {
      surfaceWindowStore.stickFloatingSurface(
        tabSurface(tabId),
        workspaceId,
        rect,
        anchor,
        currentViewport(),
        shell.getShellBounds(),
      );
      onFocusTab(tabId);
    },
    [onFocusTab, shell, tabId, workspaceId],
  );

  const handleFloat = useCallback(() => {
    surfaceWindowStore.setSurfaceMode(tabSurface(tabId), workspaceId, "floating", currentViewport());
    onFocusTab(tabId);
  }, [onFocusTab, tabId, workspaceId]);

  const handleReturnToFull = useCallback(() => {
    surfaceWindowStore.undockSurfaceToFull(tabSurface(tabId), workspaceId, currentViewport());
    if (onReturnTabToFull) {
      onReturnTabToFull(workspaceId, tabId);
    } else {
      onFocusTab(tabId);
    }
  }, [onFocusTab, onReturnTabToFull, tabId, workspaceId]);

  // Remove from split: the tab leaves the grid but stays open in the tab list (nothing is terminated).
  // A docked pane simply undocks into the background; the full pane hands the main area to its first docked
  // neighbour, so the main area never goes blank.
  const handleRemoveFromSplit = useCallback(() => {
    if (mode === "docked") {
      surfaceWindowStore.undockSurfaceToFull(tabSurface(tabId), workspaceId, currentViewport());
      return;
    }
    const [neighbour] = dockedWorkspaceTabIds(workspaceId).filter(id => id !== tabId);
    if (!neighbour) return;
    surfaceWindowStore.undockSurfaceToFull(tabSurface(neighbour), workspaceId, currentViewport());
    if (onReturnTabToFull) onReturnTabToFull(workspaceId, neighbour);
    else onFocusTab(neighbour);
  }, [mode, onFocusTab, onReturnTabToFull, tabId, workspaceId]);

  const handleFloatFromSplit = useCallback(() => {
    const [neighbour] = dockedWorkspaceTabIds(workspaceId).filter(id => id !== tabId);
    handleFloat();
    if (!neighbour) return;
    surfaceWindowStore.undockSurfaceToFull(tabSurface(neighbour), workspaceId, currentViewport());
    if (onReturnTabToFull) onReturnTabToFull(workspaceId, neighbour);
  }, [handleFloat, onReturnTabToFull, tabId, workspaceId]);

  const handleMoveDocked = useCallback(
    (direction: DockMoveDirection) => {
      surfaceWindowStore.moveDockedSurfaceInZone(tabSurface(tabId), direction, currentViewport());
    },
    [tabId],
  );

  const drag = useTabWindowDrag({
    tabId,
    workspaceId,
    mode,
    floating,
    surfaceNodeRef,
    getShellBounds: shell.getShellBounds,
    getLiveDockContext: shell.getLiveDockContext,
    onDockToZone: handleDockToZone,
    onStickFloating: handleStickFloating,
    onBringToFront: handleBringToFront,
    onSnapPreviewChange: shell.onSnapPreviewChange,
    onInteractionChange: shell.onInteractionChange,
  });

  const surfaceWidth =
    mode === "floating"
      ? floating.width
      : mode === "docked"
        ? (dockedSlot?.widthPx ?? shell.splitWidth)
        : shell.shellBounds.width;

  const windowChrome = useMemo<TabWindowChromeState>(
    () => ({
      mode,
      isDragging: drag.dragging,
      surfaceWidth,
      dockedIndex: dockedSlot?.index,
      dockedCount: mode === "docked" ? (dockedSlot?.count ?? shell.dockedCount) : shell.dockedCount,
      onHeaderPointerDown: drag.handleHeaderPointerDown,
      onDockRight: () => handleDockRight(),
      onFloat: mode === "full" && shell.dockedCount > 0 ? handleFloatFromSplit : handleFloat,
      onReturnToFull: handleReturnToFull,
      onMoveDocked: handleMoveDocked,
      splitBeside: mode === "full" && shell.dockedCount > 0,
      onRemoveFromSplit: mode === "docked" || (mode === "full" && shell.dockedCount > 0) ? handleRemoveFromSplit : undefined,
    }),
    [
      handleRemoveFromSplit,
      handleFloatFromSplit,
      dockedSlot?.count,
      dockedSlot?.index,
      drag.dragging,
      drag.handleHeaderPointerDown,
      handleDockRight,
      handleFloat,
      handleMoveDocked,
      handleReturnToFull,
      mode,
      shell.dockedCount,
      surfaceWidth,
    ],
  );

  const surfaceStyle = useMemo<CSSProperties>(() => {
    if (mode === "floating") {
      return {
        position: "fixed",
        left: `${floating.x}px`,
        top: `${floating.y}px`,
        width: `${floating.width}px`,
        height: `${floating.height}px`,
        zIndex: floating.zIndex,
        opacity: 1,
        pointerEvents: "auto",
        visibility: "visible",
      };
    }
    if (mode === "docked") {
      if (visibility.isVisible && dockedSlot) {
        return {
          position: "fixed",
          left: `${dockedSlot.leftPx}px`,
          top: `${dockedSlot.topPx}px`,
          width: `${dockedSlot.widthPx}px`,
          height: `${dockedSlot.heightPx}px`,
          zIndex: 26,
          opacity: 1,
          pointerEvents: "auto",
          visibility: "visible",
        };
      }
      return {
        position: "fixed",
        left: 0,
        top: 0,
        width: `${shell.splitWidth}px`,
        height: `${shell.shellBounds.height}px`,
        zIndex: 0,
        opacity: 0,
        pointerEvents: "none",
        visibility: "hidden",
      };
    }
    return {
      zIndex: visibility.isVisible ? 1 : 0,
      opacity: visibility.isVisible ? 1 : 0,
      pointerEvents: visibility.isVisible ? "auto" : "none",
      visibility: visibility.isVisible ? "visible" : "hidden",
    };
  }, [
    dockedSlot,
    floating.height,
    floating.width,
    floating.x,
    floating.y,
    floating.zIndex,
    mode,
    shell.shellBounds.height,
    shell.splitWidth,
    visibility.isVisible,
  ]);

  const className =
    mode === "floating"
      ? "workspace-app-surface ct-tab-window-surface is-floating"
      : mode === "docked"
        ? "workspace-app-surface ct-tab-window-surface is-docked"
        : "absolute inset-0 flex flex-col";

  const content = <MountedTabContent
    tabId={tabId}
    isFocused={inPortal || isFocused}
    onFocusTab={inPortal ? keepPortalOpen : onFocusTab}
    onPtySpawned={onPtySpawned}
    theme={theme}
    fontConfig={fontConfig}
    terminalConfig={terminalConfig}
    usageEnabledByProvider={usageEnabledByProvider}
    api={api}
    workspaceCwd={workspaceCwd}
    workspaceId={workspaceId}
    uiFontScale={uiFontScale}
    isVisible={inPortal || visibility.isVisible}
  />;

  return (
    <div
      ref={handleRef}
      tabIndex={mode !== "full" ? -1 : undefined}
      data-tab-surface={tabId}
      data-window-mode={mode}
      data-split-focused={isFocused && (mode === "docked" || (mode === "full" && shell.dockedCount > 0)) ? "" : undefined}
      data-dragging={drag.dragging ? "true" : undefined}
      data-edge-anchor={mode === "floating" && edgeAnchor && !drag.dragging ? edgeAnchor : undefined}
      data-dock-index={dockedSlot ? String(dockedSlot.index) : undefined}
      className={className}
      data-appearance-lab-chat={visibility.isVisible ? "" : undefined}
      data-motion={visibility.dataMotion}
      data-layer-hidden={visibility.dataLayerHidden}
      inert={inPortal || visibility.inert || undefined}
      style={inPortal ? { ...surfaceStyle, visibility: "hidden" } : surfaceStyle}
      onPointerDownCapture={() => {
        if (inPortal) return;
        if (mode === "floating") {
          handleBringToFront();
        }
        if (!isFocused) {
          onFocusTab(tabId);
        }
      }}
      onFocusCapture={() => {
        if (!inPortal && !isFocused) {
          onFocusTab(tabId);
        }
      }}
    >
      <TabWindowContext.Provider value={inPortal ? null : windowChrome}>
        {chatPortal === undefined ? content : <TabContentPortal host={chatPortal?.host ?? null}>
          <TransientTabChatContext.Provider value={chatPortal?.request ?? null}>{content}</TransientTabChatContext.Provider>
        </TabContentPortal>}
      </TabWindowContext.Provider>
      {mode === "floating" && (
        <button
          type="button"
          data-testid={`tab-window-resize-${tabId}`}
          className="workspace-app-float-resize"
          aria-label={t("Resize floating tab {title}", { title: tab.title })}
          title="Drag or use arrow keys to resize"
          onPointerDown={drag.handleResizePointerDown}
          onKeyDown={drag.handleResizeKeyDown}
        />
      )}
      {mode !== "full" && shell.pointerShieldActive && !drag.dragging && (
        <div className="absolute inset-0 z-10" aria-hidden="true" />
      )}
    </div>
  );
});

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
  /** Another full view hides the main tab without making it inert. */
  mainCovered?: boolean;
  onFocusTab: (tabId: string) => void;
  onReturnTabToFull?: (workspaceId: string, tabId: string) => void;
  /** Opens a new tab in the active workspace; offered when the main pane is empty. */
  onNewTab?: () => void;
  onTabPty: (tabId: string, ptyId: string) => void;
  theme: ThemeConfig;
  fontConfig: FontConfig;
  terminalConfig: TerminalConfigSettings;
  usageEnabledByProvider: Record<string, boolean | undefined>;
  api: ApiConfig;
  uiFontScale: number;
  portalTabId?: string;
  chatPortal?: TransientChatMount | null;
}

const DEFAULT_TAB_FLOATING: FloatingWindowState = {
  x: 64,
  y: 56,
  width: DEFAULT_FLOATING_WIDTH,
  height: DEFAULT_FLOATING_HEIGHT,
  zIndex: FLOATING_BASE_Z_INDEX,
};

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
  mainCovered = false,
  onFocusTab,
  onReturnTabToFull,
  onNewTab,
  onTabPty,
  theme,
  fontConfig,
  terminalConfig,
  usageEnabledByProvider,
  api,
  uiFontScale,
  portalTabId,
  chatPortal = null,
}: WorkspaceTabLayerProps) {
  const liveTranscript = useLiveTranscriptHost();
  const windowState = useSurfaceWindowState();
  const { registerSurfaceByKey, requestSurfaceFocus, flushPendingSurfaceFocus } =
    useSurfaceWindowFocus();

  const onFocusTabRef = useRef(onFocusTab);
  onFocusTabRef.current = onFocusTab;

  const onReturnTabToFullRef = useRef(onReturnTabToFull);
  onReturnTabToFullRef.current = onReturnTabToFull;
  useEffect(
    () =>
      registerMainTabActivator((workspaceId, tabId) => {
        if (onReturnTabToFullRef.current) onReturnTabToFullRef.current(workspaceId, tabId);
        else onFocusTabRef.current(tabId);
      }),
    [],
  );

  useEffect(() => {
    return tabSurfaceFocusStore.subscribe(({ tabId, seq }) => {
      requestSurfaceFocus(tabSurface(tabId), seq, () => {
        onFocusTabRef.current(tabId);
      });
    });
  }, [requestSurfaceFocus]);
  const modeOf = useCallback(
    (tabId: string): SurfaceWindowMode => {
      const mode = getSurfaceEntry(windowState, tabSurface(tabId))?.mode;
      return mode === "floating" || mode === "docked" ? mode : "full";
    },
    [windowState],
  );
  const placeTab = useCallback((workspaceId: string, tabId: string) => {
    if (onReturnTabToFullRef.current) onReturnTabToFullRef.current(workspaceId, tabId);
    else onFocusTabRef.current(tabId);
  }, []);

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
            const entry = getSurfaceEntry(windowState, tabSurface(tabId));
            const mode: SurfaceWindowMode =
              entry?.mode === "floating" || entry?.mode === "docked" ? entry.mode : "full";
            const isWindowed = mode === "floating" || mode === "docked";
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
                isWindowed,
              })
            ) {
              return null;
            }
            return (
              <WorkspaceTabSurfaceItem
                key={tabId}
                tab={tab}
                workspaceId={ws.id}
                workspaceCwd={ws.cwd ?? null}
                isActiveTab={isActiveTab}
                isFocused={focusedTabId === tabId}
                workspaceViewActive={workspaceViewActive}
                workspaceCanvasVisible={workspaceCanvasVisible}
                coveredByOverlay={coveredByOverlay}
                mainCovered={mainCovered}
                mode={mode}
                floating={entry?.floating ?? DEFAULT_TAB_FLOATING}
                edgeAnchor={mode === "floating" ? (entry?.edgeAnchor ?? null) : null}
                onFocusTab={onFocusTab}
                onReturnTabToFull={onReturnTabToFull}
                onPtySpawned={handlePtySpawned}
                onRegisterSurface={registerSurfaceByKey}
                onFlushPendingFocus={flushPendingSurfaceFocus}
                theme={theme}
                fontConfig={fontConfig}
                terminalConfig={terminalConfig}
                usageEnabledByProvider={usageEnabledByProvider}
                api={api}
                uiFontScale={uiFontScale}
                chatPortal={tabId === portalTabId ? chatPortal : undefined}
              />
            );
          })}
          {ws.id === activeWorkspaceId && onNewTab
            ? (() => {
                const empty = resolveEmptyMainPane({
                  workspaceId: ws.id,
                  tabIds: ws.tabs.filter((tabId) => tabs[tabId]),
                  activeTabId: activeTabIds[ws.id],
                  modeOf,
                  visible: workspaceViewActive && !workspaceCanvasVisible && !coveredByOverlay,
                });
                return empty ? (
                  <EmptyMainPane candidates={empty.candidates} tabs={tabs} onOpenTab={onNewTab} onPlaceTab={placeTab} />
                ) : null;
              })()
            : null}
        </WorkspacePaneState>
      ))}
    </>
  );
}
