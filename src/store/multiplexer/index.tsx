import { remoteChatOpenFailure, remoteChatOpenNotice } from "./remoteChatOpenNotice";
import { rememberCrashTab } from "../../lib/renderCrashJournal";
import { createNoticePublisher } from "../../lib/notices";
import { describeError } from "../../lib/describeError";
import { agentTabSelection, recordProductEvent } from "../../lib/productAnalytics";
import { useContextCompactionObserver } from "../../components/Terminal/useContextCompactionObserver";
import { tabCloseRejectionNotice } from "./tabCloseRejection";
import { requestTabClose } from "./requestTabClose";
import { isWorkspaceCwdRefusal, spawnErrorMessage } from "../../lib/spawnErrorMessage";
import {
  useCallback,
  useMemo,
  useReducer,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useNotificationRetention } from "./useNotificationRetention";
import { notificationAnswerResult, type AnswerResult } from "../../lib/notificationAnswerSend";
import { invoke, listen, reopenClosedTab, reopenClosedGroup, restoreOrphanedTab } from "../../lib/bridge";
import { useEntitlementRefresh } from "./useEntitlementRefresh";
import { APP_ACTIVITY_EVENT, recordAppActivity, recordSurfaceActivity, SURFACE_ACTIVITY_EVENT } from "../../lib/surfaceActivity";
import { IS_WEB, webJson } from "../../lib/webApi";
import {
  loadCachedStateSync,
  loadCachedStateAsync,
  saveStateSnapshot,
  createWriteGate,
  type WriteGate,
} from "../../lib/stateCache";
import { mountWebLifecycle } from "../../lib/lifecycle";
import { uid } from "../../lib/uid";
import { reorderFailureToast } from "./reorderFailure";
import { commitTabRename } from "./tabRename";
import { workspaceIdOfTab } from "../../lib/surfaceTab";
import { freeLimitGate, precheckFreeLimit, raiseFreeLimit } from "../../components/billing/freeLimitGate";
import { isFreeLimitRefusal, limitCounts, reusesWorkspace } from "../../components/billing/freeLimitModel";
import { requestOrchestrationPair } from "./orchestrationPair";
import { setPendingCommand, setPendingCwd } from "../../lib/pendingCommands";
import { defaultSpawnProviderId, getAgentDescriptor } from "../../lib/agentDescriptorCache";
import {atomicSpawnPreset} from "../../lib/remoteExecution";
import { TitleLevel } from "../../lib/types";
import { adoptStoredActions } from "../../lib/notificationActions";
import { adoptNotificationPayload } from "../../lib/notificationPayload";
import type {
  MultiplexerState,
  Notification,
  TabStatus,
  AtomicSpawn,
  OrchestrationPairInput,
  OrchestrationPairResult,
  TabBootStageEvent,
} from "../../lib/types";
import { reducer } from "./reducer";
import { acceptsPageFocus, initialPageSelection, shouldRecordHydratedSelection, type SavedPageSelection } from "./pageSelection";
import { loadClientPageSelection } from "../../lib/clientPageSelection";
import { buildInitialState, HYDRATED_GENERATION } from "./initialState";
import { applyPendingTabGuard, type TabGuards } from "./pendingTabGuard";
import { mountMuxPerfTestHook } from "./muxPerfTestHook";
import { isCodeTermFrontendTestMode } from "../../components/Terminal/useChatSession";
import { reconcilePeerChatSends } from "../../components/Terminal/chatSendStatus";
import { MultiplexerActionsContext, MuxStateStoreContext, PairedWorkspaceInventoryContext, type MultiplexerActionsContextType, type SpawnedTab } from "./context";
import { createMuxStateStore } from "./selectorStore";
import { createRefreshCoalescer } from "./refreshCoalescer";
import { isMuxStatusDelta, statusDeltaAction, type MuxStatusDelta } from "./statusDelta";
import { cachedLineageValue } from "./stateRevisions";
import { mountNotificationHistory } from "./notificationHistory";
import { onResync } from "../../lib/resync";
import { EVENT_STREAM_READY, eventStreamVersion } from "../../lib/eventStreamReady";
import { mountSnapshotReadiness } from "./snapshotReadiness";
import { createPeerRebindGate } from "./peerRebindGate";
import type { Tab } from "../../lib/types";
import { reconcileInFlightRemoteProjection, remoteControllerSignature, remoteTabsFromOrdinaryProjection, refreshAttachedRemoteAgentStates, shouldRefreshRemoteTabs } from "./remoteTabProjection";
import {
  loadAttachedRemoteTabs,
  hydrateAttachedRemoteTabs,
  reconcileAttachedRemoteTabs,
  saveAttachedRemoteTabs,
  type RemotePeerTabs,
} from "../../lib/remoteTabPortal";
import { onRemoteTransportState, type RemoteTransportAvailability, type RemoteTransportChannel } from "../../lib/remoteTabTransportState";
import { clearPeerRemoteChatFailures, remoteChatPeer, resetRemoteChatStatus } from "../../lib/remoteChatStatus";
import { useMeshPeerProjection, type PairedRoster } from "./useMeshPeerProjection";
import { useMuxNotificationActions } from "./useMuxNotificationActions";
import { useRemoteAttachments } from "./useRemoteAttachments";
import { hasObservedRemoteViewer } from "./pairedWorkspaceProjection";
import { resumeRemoteOutputStreams } from "../../lib/outputStream";
import { resumeRemoteTabEvents } from "../../lib/remoteTabEvents";
import type { PeerEvent } from "../../lib/peerEventRail";
import { usePeerStatusRail } from "./usePeerStatusRail";
import { spawnFreshGeneralSession, type SessionLaunchIntent } from "../../lib/generalSession";
import { usePairedWorkspaces } from "./usePairedWorkspaces";
import { useSurfaceAppSync } from "./useSurfaceAppSync";
import { parseCompositeTabId } from "../../lib/remoteTabTransport";

import { isSnapshotRefusal, isStorageUnavailableError, muxStateEventAction, tabBootStageEventAction } from "./stateEvents";
import { t } from "../../i18n";
export { STORAGE_UNAVAILABLE_MESSAGE, isStorageUnavailableError, isSnapshotRefusal, muxStateEventAction, tabBootStageEventAction } from "./stateEvents";

export { useMultiplexer, usePairedWorkspaceInventory } from "./context";
export { useMuxState, useMuxSelector } from "./selectorStore";
export { highestTitleLevel } from "./tree";

/** True when this runtime already has a cache projection before reconcile. */
export function webBootHasSyncCache(): boolean {
  return IS_WEB && loadCachedStateSync() !== null;
}

export function MultiplexerProvider({ children, pairedCacheAccount }: { children: ReactNode; pairedCacheAccount?: string | false | null }) {
  const [state, dispatch] = useReducer(reducer, null, buildInitialState);
  useNotificationRetention(state.notifications, dispatch);
  useContextCompactionObserver(
    state.tabs,
    state.tabStatuses,
    state.generation > HYDRATED_GENERATION,
    state,
  );
  const upsertToast = useCallback(
    (toast: Omit<Notification, "timestamp" | "read">) => {
      dispatch({
        type: "UPSERT_TOAST",
        toast: {
          ...toast,
          timestamp: Date.now(),
          read: false,
        },
      });
    },
    [],
  );

  const publishNotice = useMemo(() => createNoticePublisher({ upsertToast }), [upsertToast]);
  const stateRef = useRef(state);
  const backendStateRevisionRef = useRef(0);
  stateRef.current = state;
  const muxStateStoreRef = useRef(createMuxStateStore(() => stateRef.current));
  // so one click = exactly one tab (no duplicate on double-fire).
  const spawnInFlight = useRef<Set<string>>(new Set());
  // Web writes wait until async cache discovery or authoritative reconcile.
  const writeGateRef = useRef<WriteGate>(createWriteGate(IS_WEB));
  const reconciledRef = useRef(false);
  const hydrationSelectionRef = useRef<(SavedPageSelection & { onRecorded?: () => void }) | null | undefined>(undefined);
  // In-flight user tab selections; masks stale snapshots until the backend
  // confirms the switch, rejects it, or removes the target tab.
  const pendingTabSwitchRef = useRef<TabGuards>({});
  const peerSwitchRef = useRef(0);
  const attachedRemoteTabsRef = useRef<Record<string, Tab>>(loadAttachedRemoteTabs());

  const applyRemoteProjection = useCallback((tabs: Record<string, Tab>, remoteStatuses?: Record<string, TabStatus | null>) => {
    dispatch({ type: "SET_REMOTE_TABS", tabs: reconcileAttachedRemoteTabs(tabs, attachedRemoteTabsRef.current), remoteStatuses });
  }, []);

  useEffect(() => {
    if (!IS_WEB) return;
    if (stateRef.current.generation === HYDRATED_GENERATION) {
      writeGateRef.current.lock();
      window.dispatchEvent(new Event("codeterm-cache-hydrated"));
      return;
    }
    let active = true;
    void loadCachedStateAsync().then((cached) => {
      if (!active) return;
      if (!cached) {
        if (!reconciledRef.current) writeGateRef.current.unlock();
        return;
      }
      if (reconciledRef.current) return;
      writeGateRef.current.lock();
      const displayState = { ...cached, generation: HYDRATED_GENERATION };
      dispatch({ type: "SET_STATE", state: displayState, pageOwnedSelection: true,
        initialSelection: initialPageSelection(displayState, loadClientPageSelection()) });
      window.dispatchEvent(new Event("codeterm-cache-hydrated"));
    });
    return () => { active = false; };
  }, []);
  const applyBackendState = useCallback((s: MultiplexerState, force = false) => {
    backendStateRevisionRef.current++;
    // here silently dropped the closed-history on every reload.
    const guarded = applyPendingTabGuard(s, pendingTabSwitchRef.current);
    // Every client owns its selection: the daemon's active tab only seeds a client that has none yet.
    dispatch({ type: "SET_STATE", state: guarded, force, pageOwnedSelection: true,
      initialSelection: !reconciledRef.current ? initialPageSelection(guarded, loadClientPageSelection()) : undefined });
    const remoteTabs = remoteTabsFromOrdinaryProjection(Object.values(stateRef.current.tabs));
    if (Object.keys(remoteTabs).length > 0) applyRemoteProjection(remoteTabs);
  }, [applyRemoteProjection]);

  const { generation, workspaces, tabs, teams, activeTabIds, active_workspace_id,
    focused_tab_id, recently_closed, closed_structures, tabStatuses } = state;
  // A reload paints the cache at HYDRATED_GENERATION, so a snapshot that changed only the generation is not rewritten.
  const cacheReady = generation > 0;
  useEffect(() => {
    if (!IS_WEB || !cacheReady) return;
    void saveStateSnapshot({ generation: stateRef.current.generation, tabs, teams, active_workspace_id, focused_tab_id,
      recently_closed, closed_structures, workspaces, activeTabIds, tab_statuses: tabStatuses });
  }, [cacheReady, workspaces, tabs, teams, activeTabIds, active_workspace_id,
    focused_tab_id, recently_closed, closed_structures, tabStatuses]);

  const cachedBackendGenerationRef = useRef<number | undefined>(undefined);
  const acceptBackendState = useCallback((s: MultiplexerState, force = false) => {
    if (!force && s.generation !== undefined && cachedBackendGenerationRef.current !== undefined
      && s.generation <= cachedBackendGenerationRef.current) return;
    cachedBackendGenerationRef.current = s.generation;
    const wasReconciled = reconciledRef.current;
    applyBackendState(s, force);
    reconciledRef.current = true;
    writeGateRef.current.unlock();
    peerRebindGateRef.current.acceptedSnapshot(peerSwitchRef.current);
    if (!wasReconciled) {
      const navigation = hydrationSelectionRef.current;
      hydrationSelectionRef.current = undefined;
      const selection = navigation === undefined ? loadClientPageSelection() : navigation;
      if (selection && shouldRecordHydratedSelection(s, selection, stateRef.current.pendingCloses)) {
        const { workspaceId, tabId } = selection;
        const write = tabId == null
          ? invoke("mux_set_active_workspace", { workspaceId })
          : invoke("mux_set_active_tab_and_workspace", { workspaceId, tabId });
        void write.then(navigation?.onRecorded).catch(() => {});
      }
    }
    if (IS_WEB && !wasReconciled) window.dispatchEvent(new Event("codeterm-cache-reconciled"));
  }, [applyBackendState]);

  // letting a cache-painted UI act on a target that may no longer exist.
  const guardedInvoke = useCallback(
    <T,>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
      if (!writeGateRef.current.canWrite()) {
        return Promise.reject(new Error(`Blocked "${cmd}": awaiting first daemon reconcile`));
      }
      return invoke<T>(cmd, args);
    },
    [],
  );

  const guardedWebJson = useCallback(
    <T,>(method: string, path: string, body?: unknown): Promise<T> => {
      if (!writeGateRef.current.canWrite()) {
        return Promise.reject(new Error(`Blocked "${path}": awaiting first daemon reconcile`));
      }
      return webJson<T>(method, path, body);
    },
    [],
  );

  useEffect(() => mountWebLifecycle(), []);

  const remoteProjectionActiveRef = useRef(true);
  const remoteProjectionGeneration = useRef(0);
  const hasPairedPeersRef = useRef<boolean | null>(null);
  const refreshRemoteProjection = useCallback(async () => {
    if (!shouldRefreshRemoteTabs(hasPairedPeersRef.current, stateRef.current.tabs, attachedRemoteTabsRef.current)) return;
    const generation = remoteProjectionGeneration.current;
    const ordinary = await invoke<Tab[]>("ordinary_tabs_list");
    if (!remoteProjectionActiveRef.current || generation !== remoteProjectionGeneration.current) return;
    const remote = remoteTabsFromOrdinaryProjection(ordinary);
    const retained = Object.values(stateRef.current.tabs).filter(tab => {
      const presence = remoteChatPeer(tab.remote_peer_id)?.presence;
      return !tab.remote_team_member && tab.remote_peer_id && presence && presence !== "online" && !remote[tab.id];
    });
    const attached = attachedRemoteTabsRef.current;
    const attachedLive = Object.fromEntries(
      Object.entries(attached).map(([id, tab]) => {
        const liveChannels = tab.remote_channels ?? stateRef.current.tabs[id]?.remote_channels;
        return [id, liveChannels ? { ...tab, remote_channels: liveChannels } : tab];
      }),
    );
    const starting = { ...Object.fromEntries(retained.map(tab => [tab.id, tab])), ...attachedLive };
    const projection = await refreshAttachedRemoteAgentStates(
      reconcileAttachedRemoteTabs(remote, starting),
      remote,
      (peerId) => {
        const presence = remoteChatPeer(peerId)?.presence;
        return presence && presence !== "online" ? Promise.reject(new Error(presence))
          : invoke<RemotePeerTabs>("mesh_peer_tabs_list", { peerId });
      },
    );
    if (!remoteProjectionActiveRef.current || generation !== remoteProjectionGeneration.current) return;
    const current = attachedRemoteTabsRef.current;
    const { kept, tabs: mergedTabs } = reconcileInFlightRemoteProjection(starting, attached, current, projection.tabs, remote);
    attachedRemoteTabsRef.current = kept;
    if (Object.keys(kept).length !== Object.keys(current).length) saveAttachedRemoteTabs(kept);
    applyRemoteProjection(mergedTabs, projection.statuses);
    resumeRemoteOutputStreams();
    resumeRemoteTabEvents();
  }, [applyRemoteProjection]);

  const remoteRefreshRunRef = useRef<() => Promise<boolean>>(() => Promise.resolve(false));
  const remoteRefreshCoalescerRef = useRef(
    createRefreshCoalescer(() => remoteRefreshRunRef.current(), isSnapshotRefusal),
  );
  const requestRemoteRefresh = useCallback(
    (): Promise<boolean> => remoteRefreshCoalescerRef.current.request(),
    [],
  );
  const runRemoteRefresh = useCallback(async (): Promise<boolean> => {
    try {
      await refreshRemoteProjection();
      return remoteProjectionActiveRef.current;
    } catch (error) {
      if (isSnapshotRefusal(error)) throw error;
      console.warn("Failed to refresh ordinary tabs:", error);
      return false;
    }
  }, [refreshRemoteProjection]);
  remoteRefreshRunRef.current = runRemoteRefresh;

  // Saved attachments come back on every client after a restart, then the peer refresh reconnects or drops them.
  useEffect(() => {
    let active = true;
    let contextGeneration = 0;
    const reset = () => {
      contextGeneration++;
      resetRemoteChatStatus();
      attachedRemoteTabsRef.current = {};
      applyRemoteProjection(remoteTabsFromOrdinaryProjection(Object.values(stateRef.current.tabs)));
    };
    const hydrate = () => {
      const generation = ++contextGeneration;
      void hydrateAttachedRemoteTabs().then((attached) => {
        if (!active || generation !== contextGeneration) return;
        attachedRemoteTabsRef.current = { ...attached };
        applyRemoteProjection(remoteTabsFromOrdinaryProjection(Object.values(stateRef.current.tabs)));
        if (Object.keys(attached).length > 0) void requestRemoteRefresh();
      });
    };
    window.addEventListener("codeterm-peer-switch-reset", reset);
    window.addEventListener("codeterm-peer-switch-rebind", hydrate);
    hydrate();
    return () => { active = false; window.removeEventListener("codeterm-peer-switch-reset", reset); window.removeEventListener("codeterm-peer-switch-rebind", hydrate); };
  }, [applyRemoteProjection, requestRemoteRefresh]);

  const runRefresh = useCallback(async (force = false): Promise<boolean> => {
    try {
      const startedAt = cachedBackendGenerationRef.current;
      const revision = backendStateRevisionRef.current;
      const s = await invoke<MultiplexerState>("mux_get_state");
      if (s) {
        const unchanged = cachedBackendGenerationRef.current === startedAt && backendStateRevisionRef.current === revision;
        if (force && !unchanged && s.generation !== undefined && s.generation <= (cachedBackendGenerationRef.current ?? -1)) {
          void refreshCoalescerRef.current.request(undefined, true);
        } else acceptBackendState(s, force && unchanged);
      }
      return !!s;
    } catch (e) {
      // Back-pressure, not failure: rethrow so the coalescer records it and
      // the next event's request retries. Never logged as an error.
      if (isSnapshotRefusal(e)) throw e;
      if (isStorageUnavailableError(e)) {
        dispatch({ type: "STORAGE_UNAVAILABLE" });
        return false;
      }
      if (!(e instanceof DOMException && e.name === "AbortError")) {
        console.warn("Failed to refresh state:", e);
      }
      return false;
    }
  }, [acceptBackendState]);
  const runRefreshRef = useRef(runRefresh);
  runRefreshRef.current = runRefresh;
  const refreshCoalescerRef = useRef(
    createRefreshCoalescer((force) => runRefreshRef.current(force), isSnapshotRefusal,
      () => cachedBackendGenerationRef.current),
  );
  const peerRebindGateRef = useRef(
    createPeerRebindGate({
      unlock: () => writeGateRef.current.unlock(),
      announce: (switchId, success) =>
        window.dispatchEvent(new CustomEvent("codeterm-peer-switch-ready", {
          detail: { switchId, success },
        })),
    }),
  );
  const refreshFromBackend = useCallback(
    (generation?: number, force = false): Promise<boolean> => refreshCoalescerRef.current.request(generation, force),
    [],
  );

  const restoreFromBackend = useCallback(() => refreshFromBackend(undefined, true), [refreshFromBackend]);
  useEffect(() => {
    if (!state.muxResyncRequired) return;
    cachedBackendGenerationRef.current = undefined;
    void restoreFromBackend();
  }, [state.muxResyncRequired, restoreFromBackend]);

  const updateRemoteChannel = useCallback((tabId: string, channel: RemoteTransportChannel, availability: RemoteTransportAvailability) => {
    const attached = attachedRemoteTabsRef.current[tabId];
    if (attached && attached.remote_channels?.[channel] !== availability) {
      attachedRemoteTabsRef.current = { ...attachedRemoteTabsRef.current, [tabId]: { ...attached, remote_channels: { ...attached.remote_channels, [channel]: availability } } };
    }
    dispatch({ type: "UPDATE_REMOTE_CHANNEL", tabId, channel, availability });
  }, []);
  const markRemoteChannelsReconnecting = useCallback((peerId?: string) => {
    remoteProjectionGeneration.current++;
    for (const tab of Object.values({ ...stateRef.current.tabs, ...attachedRemoteTabsRef.current })) {
      if (!tab.remote_peer_id || (peerId && tab.remote_peer_id !== peerId)) continue;
      for (const channel of ["control", "output", "chat"] as const) updateRemoteChannel(tab.id, channel, "reconnecting");
    }
  }, [updateRemoteChannel]);
  const [pairedRoster, setPairedRoster] = useState<PairedRoster | null>(null);
  const [rosterSettled, setRosterSettled] = useState(false);
  const settleInitialRoster = useCallback(() => setRosterSettled(true), []);
  useMeshPeerProjection(remoteProjectionActiveRef, hasPairedPeersRef, markRemoteChannelsReconnecting, requestRemoteRefresh, setPairedRoster, settleInitialRoster);
  const { generals, browse, peerWorkspaces, refreshPeerInventory, invalidatePeerInventory, ready } = usePairedWorkspaces(pairedRoster, rosterSettled, pairedCacheAccount ?? null);
  const pairedInventory = useMemo(() => ({ generals, browse, peerWorkspaces, refreshPeerInventory, ready }), [generals, browse, peerWorkspaces, refreshPeerInventory, ready]);
  const pairedInventoryRef = useRef(pairedInventory);
  pairedInventoryRef.current = pairedInventory;

  useSurfaceAppSync(tabs, reconciledRef.current, state);
  // Live telemetry leaves the controller signature unchanged, so a streaming snapshot never re-reads remote tabs.
  const remoteControllers = useMemo(
    () => cachedLineageValue(state, "remoteControllers", "remoteControllers", () => remoteControllerSignature(state.tabs)),
    [state],
  );
  const remoteControllersRef = useRef(remoteControllers);
  useEffect(() => {
    if (remoteControllersRef.current === remoteControllers) return;
    remoteControllersRef.current = remoteControllers;
    void requestRemoteRefresh();
  }, [remoteControllers, requestRemoteRefresh]);

  usePeerStatusRail(pairedRoster, useCallback((peerId: string, event: PeerEvent) => {
    if (event.type === "chat-send-status" || event.type === "chat-send-queue-changed" || event.type === "plan-changed" || event.type === "plans-loaded" || event.type === "cron-run-finished") return;
    if (event.type === "invalidate") { invalidatePeerInventory(peerId); markRemoteChannelsReconnecting(peerId); return; }
    if (event.type === "reconcile") { clearPeerRemoteChatFailures(peerId); resumeRemoteOutputStreams(); resumeRemoteTabEvents(peerId); reconcilePeerChatSends(peerId); }
    refreshPeerInventory(peerId);
    if (Object.values(stateRef.current.tabs).some(tab => tab.remote_peer_id === peerId)) void requestRemoteRefresh();
  }, [invalidatePeerInventory, markRemoteChannelsReconnecting, refreshPeerInventory, requestRemoteRefresh]));

  const attachRemoteTab = useRemoteAttachments({
    attachedRef: attachedRemoteTabsRef, stateRef, dispatch, applyRemoteProjection,
  });

  useEffect(() => onRemoteTransportState(({ ordinaryTabId, channel, availability }) => updateRemoteChannel(ordinaryTabId, channel, availability)), [updateRemoteChannel]);

  useEffect(() => {
    const unlisteners: (() => void)[] = [];

    listen<{ paths: string[]; workspace_id: string }>("close-lanes-preserved", ({ payload }) => {
      if (!payload.paths.length) return;
      publishNotice({ kind: "debug", id: uid(),
        tabId: null,
        workspaceId: payload.workspace_id,
        title: t("Lanes preserved"),
        detail: payload.paths.join("\n"),
        severity: "Info" });
    }).then(unlisten => unlisteners.push(unlisten));

    listen<unknown>("notification-created", (event) => {
      const notification = adoptNotificationPayload(event.payload);
      if (notification) {
        dispatch({ type: "ADD_NOTIFICATION", notification });
      }
    }).then((unlisten) => unlisteners.push(unlisten));

    listen<{ id: string; title: string; body: string }>("notification-updated", (event) => {
      dispatch({ type: "UPDATE_NOTIFICATION_SUMMARY", ...event.payload });
    }).then((unlisten) => unlisteners.push(unlisten));

    listen<AnswerResult & { id: string; answered: string }>("notification-answered", ({ payload }) => {
      if (payload?.id && payload.answered) {
        dispatch({ type: "UPDATE_NOTIFICATION_ANSWER", id: payload.id, update: notificationAnswerResult(payload) });
      }
    }).then((unlisten) => unlisteners.push(unlisten));

    listen<{ id: string }>("notification-resolved", (event) => {
      if (!event.payload?.id) return;
      dispatch({ type: "RESOLVE_NOTIFICATION", id: event.payload.id });
    }).then((unlisten) => unlisteners.push(unlisten));

    listen<{ id: string }>("notification-cleared", (event) => {
      if (!event.payload?.id) return;
      dispatch({ type: "DELETE_NOTIFICATION", id: event.payload.id });
      dispatch({ type: "DISMISS_TOAST", id: event.payload.id });
    }).then((unlisten) => unlisteners.push(unlisten));

    listen<{ tab_id: string; status: TabStatus }>(
      "tab-status-changed",
      (event) => {
        if (!event.payload) return;
        dispatch({
          type: "UPDATE_TAB_STATUS",
          tabId: event.payload.tab_id,
          status: event.payload.status,
        });
      },
    ).then((unlisten) => unlisteners.push(unlisten));

    listen<{ tab_id: string; pty_id: string; state: import("../../lib/shellCommandState").ShellCommandState }>(
      "shell-state-changed", (event) => {
        if (!event.payload?.tab_id) return;
        dispatch({ type: "UPDATE_SHELL_STATE", tabId: event.payload.tab_id,
          ptyId: event.payload.pty_id, state: event.payload.state });
        void refreshFromBackend();
      },
    ).then((unlisten) => unlisteners.push(unlisten));

    listen<TabBootStageEvent>("tab-boot-stage", (event) => {
      if (!event.payload) return;
      dispatch(tabBootStageEventAction(event.payload));
    }).then((unlisten) => unlisteners.push(unlisten));

    listen<{ tab_id: string; title: string }>("tab-title-pinned", (event) => {
      dispatch({
        type: "SET_TAB_TITLE",
        tabId: event.payload.tab_id,
        title: event.payload.title,
        level: TitleLevel.User,
      });
    }).then((unlisten) => unlisteners.push(unlisten));

    let muxUnlisten: (() => void) | null = null;
    let stopSnapshotReadiness: (() => void) | undefined;
    let muxListenGeneration = 0;
    const eventStats = window as unknown as {
      __ctEvents?: { received: number; lastAt: number; reconnects: number; breakMuxStream?: () => void };
    };
    const applyMuxEvent = (event: { payload: MultiplexerState | MuxStatusDelta }) => {
      (eventStats.__ctEvents ??= { received: 0, lastAt: 0, reconnects: 0 }).received++;
      eventStats.__ctEvents.lastAt = Date.now();
      const s = event.payload;
      if (isMuxStatusDelta(s)) {
        if (stateRef.current.muxResyncRequired) {
          void refreshFromBackend(s.generation, true);
          return;
        }
        const action = statusDeltaAction(cachedBackendGenerationRef.current, s);
        if (action === "apply") {
          cachedBackendGenerationRef.current = s.generation;
          dispatch({ type: "APPLY_STATUS_DELTA", delta: s });
        } else if (action === "refresh") {
          void refreshFromBackend(s.generation, true);
        }
      } else if (muxStateEventAction(s) === "apply-snapshot") {
        acceptBackendState(s as MultiplexerState);
        // Resize tabs after layout changes so xterms fit new container sizes.
        requestAnimationFrame(() => {
          window.dispatchEvent(new Event("codeterm-tab-resize"));
        });
      } else {
        void refreshFromBackend(s?.generation);
      }
    };
    // Local listener registration precedes server stream attachment; its ready acknowledgement closes that gap.
    const renewMuxListener = () => {
      const generation = ++muxListenGeneration;
      stopSnapshotReadiness?.();
      muxUnlisten?.();
      muxUnlisten = null;
      void listen<MultiplexerState | MuxStatusDelta>("mux-state-changed", applyMuxEvent)
        .then((unlisten) => {
          if (generation !== muxListenGeneration) {
            unlisten();
            return;
          }
          muxUnlisten = unlisten;
          (eventStats.__ctEvents ??= { received: 0, lastAt: 0, reconnects: 0 }).reconnects++;
          stopSnapshotReadiness = mountSnapshotReadiness({
            readyVersion: eventStreamVersion,
            subscribeReady: (refresh) => {
              window.addEventListener(EVENT_STREAM_READY, refresh);
              return () => window.removeEventListener(EVENT_STREAM_READY, refresh);
            },
            refresh: () => { void refreshFromBackend(); },
          });
        })
        .catch((error) => {
          console.warn("Failed to renew mux event listener:", error);
          if (generation === muxListenGeneration) void refreshFromBackend();
        });
    };
    renewMuxListener();
    if (isCodeTermFrontendTestMode()) {
      // Test-only seam simulating a stream disconnect by forcing a rebind.
      (eventStats.__ctEvents ??= { received: 0, lastAt: 0, reconnects: 0 }).breakMuxStream = renewMuxListener;
    }
    unlisteners.push(() => {
      muxListenGeneration++;
      stopSnapshotReadiness?.();
      muxUnlisten?.();
      delete eventStats.__ctEvents?.breakMuxStream;
    });

    const refreshMuxState = () => void refreshFromBackend();
    window.addEventListener("codeterm-refresh-mux-state", refreshMuxState);
    unlisteners.push(() => window.removeEventListener("codeterm-refresh-mux-state", refreshMuxState));

    const resetPeerContext = (event: Event) => {
      const switchId = (event as CustomEvent<{ switchId: number }>).detail.switchId;
      peerSwitchRef.current = switchId;
      pendingTabSwitchRef.current = {};
      hydrationSelectionRef.current = undefined;
      writeGateRef.current.lock();
      reconciledRef.current = false;
      cachedBackendGenerationRef.current = undefined;
      dispatch({ type: "RESET_PEER_CONTEXT" });
    };
    const rebindPeerContext = (event: Event) => {
      const switchId = (event as CustomEvent<{ switchId: number }>).detail.switchId;
      peerRebindGateRef.current.open(switchId);
      void refreshFromBackend().then((success) => {
        if (peerSwitchRef.current !== switchId || success) return;
        // A refusal is not-yet: stay open and let a later accepted snapshot
        // settle it. Anything else is a real failure and closes the rebind.
        if (refreshCoalescerRef.current.lastWasRefused()) {
          peerRebindGateRef.current.refused(switchId);
          return;
        }
        peerRebindGateRef.current.failed(switchId);
      });
    };
    window.addEventListener("codeterm-peer-switch-reset", resetPeerContext);
    window.addEventListener("codeterm-peer-switch-rebind", rebindPeerContext);
    unlisteners.push(() => window.removeEventListener("codeterm-peer-switch-reset", resetPeerContext));
    unlisteners.push(() => window.removeEventListener("codeterm-peer-switch-rebind", rebindPeerContext));

    const onBootChanged = () => {
      cachedBackendGenerationRef.current = undefined;
      dispatch({ type: "RESET_GENERATION" });
    };
    window.addEventListener("codeterm-web-boot-changed", onBootChanged);
    unlisteners.push(() => window.removeEventListener("codeterm-web-boot-changed", onBootChanged));

    // The daemon's focus is another client's selection; only a tab this client already shows may take it.
    listen<{ tab_id: string }>("tab-focused", (event) => {
      const tabId = event.payload.tab_id;
      if (stateRef.current.tabs[tabId] && acceptsPageFocus(stateRef.current, tabId, true)) dispatch({ type: "SET_FOCUSED_TAB", tabId });
    }).then((unlisten) => unlisteners.push(unlisten));

    for (const [name, record] of [[SURFACE_ACTIVITY_EVENT, recordSurfaceActivity], [APP_ACTIVITY_EVENT, recordAppActivity]] as const) listen<unknown>(name, (event) => record(event.payload)).then((unlisten) => unlisteners.push(unlisten));

    const beforeUnload = () => { invoke("save_session").catch(() => {}); };
    window.addEventListener("beforeunload", beforeUnload);

    return () => {
      for (const unlisten of unlisteners) unlisten();
      window.removeEventListener("beforeunload", beforeUnload);
    };
  }, [acceptBackendState, refreshFromBackend, publishNotice]);


  // The mux-state-changed listener above owns the first authoritative read and
  // every read after a refusal, so no timer or caller-side retry is needed.
  useEffect(() => {
    return mountNotificationHistory(
      () => invoke<Notification[]>("list_notifications", { unreadOnly: false }),
      (notifications) =>
        dispatch({
          type: "HYDRATE_NOTIFICATIONS",
          // Ingress for stored rows: an action written before actions carried
          // daemon provenance loads with its invoke stripped, never accepted.
          notifications: notifications.map((notification) => ({
            ...notification,
            actions: adoptStoredActions(notification.actions),
          })),
        }),
      (refresh) => {
        const unsubscribe = onResync(refresh);
        window.addEventListener(EVENT_STREAM_READY, refresh);
        return () => {
          unsubscribe();
          window.removeEventListener(EVENT_STREAM_READY, refresh);
        };
      },
      (error) => console.warn("Failed to load notification history:", error),
    );
  }, []);

  useEffect(() => freeLimitGate.countWith(() => limitCounts(stateRef.current)), []);
  useEntitlementRefresh(refreshFromBackend);

  const createTab = useCallback(async (workspaceId: string, cwd?: string, shell?: string) => {
    if (precheckFreeLimit(["agent.tabs"])) return undefined;
    try {
      guardedInvoke("mux_set_active_workspace", { workspaceId }).catch(() => {});
      dispatch({ type: "SET_ACTIVE_WORKSPACE", source: "program", id: workspaceId });
      const ws = stateRef.current.workspaces.find((w) => w.id === workspaceId);
      const effectiveCwd = cwd || ws?.cwd || undefined;
      const tabInfo = await guardedInvoke<{ id: string; title: string }>("mux_create_tab", { workspaceId, activate: true, shell, cwd: effectiveCwd });
      if (effectiveCwd) {
        setPendingCwd(tabInfo.id, effectiveCwd);
        await guardedInvoke("mux_update_tab_cwd", { tabId: tabInfo.id, cwd: effectiveCwd });
      }
      await guardedInvoke("mux_set_active_tab", { workspaceId, tabId: tabInfo.id });
      // Select only once the page holds a snapshot containing the Tab: a page-owned selection drops a Tab the
      // snapshot lacks, and an older in-flight snapshot would otherwise put the previous Tab back.
      const snapshot = await invoke<MultiplexerState>("mux_get_state");
      if (snapshot && snapshot.workspaces.length > 0) applyBackendState(snapshot);
      dispatch({ type: "SET_ACTIVE_WORKSPACE", source: "program", id: workspaceId });
      dispatch({ type: "SET_ACTIVE_TAB", source: "program", workspaceId, tabId: tabInfo.id });
      // Explicit New Tab click focuses the new tab; background spawns don't.
      guardedInvoke("mux_set_focused_tab", { tabId: tabInfo.id }).catch(() => {});
      dispatch({ type: "SET_FOCUSED_TAB", tabId: tabInfo.id });
      return { id: tabInfo.id };
    } catch (e) {
      if (!raiseFreeLimit(e, "agent.tabs")) console.error("Failed to create tab:", e);
    }
  }, [guardedInvoke, applyBackendState]);

  const reopenClosed = useCallback(async (workspaceId: string, index = 0) => {
    try {
      const tabInfo = await reopenClosedTab(workspaceId, index);
      dispatch({ type: "REMOVE_PENDING_CLOSE", tabIds: [tabInfo.tab_id] });
      guardedInvoke("mux_set_active_tab_and_workspace", { workspaceId, tabId: tabInfo.tab_id }).catch(() => {});
      dispatch({ type: "SET_ACTIVE_WORKSPACE", source: "program", id: workspaceId });
      dispatch({ type: "SET_ACTIVE_TAB", source: "program", workspaceId, tabId: tabInfo.tab_id });
      guardedInvoke("mux_set_focused_tab", { tabId: tabInfo.tab_id }).catch(() => {});
      dispatch({ type: "SET_FOCUSED_TAB", tabId: tabInfo.tab_id });
      refreshFromBackend();
    } catch (e) {
      console.error("Failed to reopen closed tab:", e);
    }
  }, [refreshFromBackend, guardedInvoke]);

  const reopenGroup = useCallback(async (groupId: string) => {
    try {
      const result = await reopenClosedGroup(groupId);
      const restored = await guardedInvoke<MultiplexerState>("mux_get_state");
      const tabIds = Object.values(restored.tabs).filter((tab) =>
        tab.close_restore?.record_id === groupId || tab.id === result.tab_id,
      ).map((tab) => tab.id);
      dispatch({ type: "REMOVE_PENDING_CLOSE", tabIds });
      guardedInvoke("mux_set_active_workspace", { workspaceId: result.workspace_id }).catch(() => {});
      dispatch({ type: "SET_ACTIVE_WORKSPACE", source: "program", id: result.workspace_id });
      dispatch({ type: "SET_ACTIVE_TAB", source: "program", workspaceId: result.workspace_id, tabId: result.tab_id });
      guardedInvoke("mux_set_focused_tab", { tabId: result.tab_id }).catch(() => {});
      dispatch({ type: "SET_FOCUSED_TAB", tabId: result.tab_id });
      refreshFromBackend();
    } catch (e) {
      console.error("Failed to reopen closed group:", e);
      throw e;
    }
  }, [refreshFromBackend, guardedInvoke]);

  const restoreOrphaned = useCallback(async (tabId: string) => {
    try {
      const result = await restoreOrphanedTab(tabId);
      dispatch({ type: "REMOVE_PENDING_CLOSE", tabIds: [tabId, result.tab_id] });
      guardedInvoke("mux_set_active_workspace", { workspaceId: result.workspace_id }).catch(() => {});
      dispatch({ type: "SET_ACTIVE_WORKSPACE", source: "program", id: result.workspace_id });
      dispatch({ type: "SET_ACTIVE_TAB", source: "program", workspaceId: result.workspace_id, tabId: result.tab_id });
      guardedInvoke("mux_set_focused_tab", { tabId: result.tab_id }).catch(() => {});
      dispatch({ type: "SET_FOCUSED_TAB", tabId: result.tab_id });
      refreshFromBackend();
    } catch (e) {
      console.error("Failed to restore orphaned tab:", e);
    }
  }, [refreshFromBackend, guardedInvoke]);

  const createWorkspace = useCallback(async (name: string, cwd?: string, opts?: { activate?: boolean }) => {
    if (!reusesWorkspace(stateRef.current.workspaces, cwd) && precheckFreeLimit(["workspaces"])) return undefined;
    try {
      // Reuse existing workspace for the same cwd; avoid duplicate tabs.
      const activate = opts?.activate ?? true;
      const info = await guardedInvoke<{ id: string; name: string }>("mux_create_workspace", { name, cwd: cwd ?? null, activate });
      const s = await invoke<MultiplexerState>("mux_get_state");
      if (s && s.workspaces.length > 0) applyBackendState(s);
      // A page-owned selection ignores the daemon's active workspace, so the page selects what it created.
      if (activate) dispatch({ type: "SET_ACTIVE_WORKSPACE", source: "program", id: info.id });
      return info;
    } catch (e) {
      if (!raiseFreeLimit(e, "workspaces")) console.error("Failed to create workspace:", e);
      return undefined;
    }
  }, [guardedInvoke, applyBackendState]);

  const setActiveWorkspace = useCallback((id: string, opts?: { background?: boolean }) => {
    if (reconciledRef.current) {
      void guardedInvoke("mux_set_active_workspace", { workspaceId: id }).catch(() => {});
    } else {
      hydrationSelectionRef.current = { workspaceId: id, tabId: null };
    }
    dispatch({ type: "SET_ACTIVE_WORKSPACE", source: opts?.background ? "restore" : "user", id });
  }, [guardedInvoke]);

  const closeWorkspace = useCallback(
    function closeWorkspace(id: string, force = false) {
      const ws = stateRef.current.workspaces.find((w) => w.id === id);
      const tabIds = ws ? [...ws.tabs] : [];
      dispatch({ type: "CLOSE_WORKSPACE", id });
      guardedInvoke("mux_close_workspace", { workspaceId: id, force })
        .then(() => refreshFromBackend())
        .catch(async (error: unknown) => {
          const revision = backendStateRevisionRef.current;
          const current = await invoke<MultiplexerState>("mux_get_state").catch(() => null);
          if (!current) return;
          const remaining = current.workspaces.find(workspace => workspace.id === id);
          dispatch({ type: "REMOVE_PENDING_CLOSE", tabIds });
          acceptBackendState(current, current.generation === cachedBackendGenerationRef.current && revision === backendStateRevisionRef.current);
          if (!remaining) return;
          publishNotice({ kind: "toast", id: uid(),
            tabId: null,
            workspaceId: id,
            title: t("Could not close this workspace."),
            detail: JSON.stringify({ code: "workspace_close_failed", raw: describeError(error).raw }),
            severity: "Error",
            actions: [{ label: t("Retry"), run: () => closeWorkspace(id, true) }] });
          void restoreFromBackend();
        });
    },
    [guardedInvoke, refreshFromBackend, restoreFromBackend, acceptBackendState, publishNotice],
  );

  const renameWorkspace = useCallback((id: string, name: string) => {
    guardedInvoke("mux_rename_workspace", { workspaceId: id, name }).catch(() => {});
    dispatch({ type: "RENAME_WORKSPACE", id, name });
  }, [guardedInvoke]);

  const moveTab = useCallback((tabId: string, fromWorkspaceId: string, toWorkspaceId: string) => {
    guardedInvoke("mux_move_tab", { tabId, fromWorkspaceId, toWorkspaceId }).catch(() => { void restoreFromBackend(); });
    dispatch({ type: "MOVE_TAB", tabId, fromWorkspaceId, toWorkspaceId });
  }, [guardedInvoke, restoreFromBackend]);

  // The optimistic order stays until the daemon's state arrives; a refused save snaps back now and says why.
  const commitReorder = useCallback((command: string, args: Record<string, unknown>, workspaceId: string | null) => {
    guardedInvoke(command, args).catch((error: unknown) => {
      void restoreFromBackend();
      publishNotice(reorderFailureToast(workspaceId, error));
    });
  }, [guardedInvoke, restoreFromBackend, publishNotice]);

  const reorderTabs = useCallback(
    (args: { workspaceId?: string; parentTabId?: string; orderedTabIds: string[] }) => {
      dispatch({ type: "REORDER_TABS", orderedTabIds: args.orderedTabIds });
      if (args.parentTabId) {
        commitReorder("mux_reorder_child", { parentTabId: args.parentTabId, orderedTabIds: args.orderedTabIds }, args.workspaceId ?? null);
      } else if (args.workspaceId) {
        commitReorder("mux_reorder_tab", { workspaceId: args.workspaceId, orderedTabIds: args.orderedTabIds }, args.workspaceId);
      }
    },
    [commitReorder],
  );

  const reorderDisplay = useCallback((args: { workspaceId: string; orderedTabIds: string[] }) => {
    dispatch({ type: "REORDER_DISPLAY", orderedTabIds: args.orderedTabIds });
    commitReorder("mux_reorder_display", args, args.workspaceId);
  }, [commitReorder]);

  const reorderWorkspaces = useCallback((orderedWorkspaceIds: string[]) => {
    dispatch({ type: "REORDER_WORKSPACES", orderedWorkspaceIds });
    commitReorder("mux_reorder_workspace", { orderedWorkspaceIds }, null);
  }, [commitReorder]);

  const setWorkspaceCwd = useCallback(async (workspaceId: string, cwd: string) => {
    const result = await guardedInvoke<{ warnings: string[] }>("mux_set_workspace_cwd", { workspaceId, cwd });
    const snapshot = await guardedInvoke<MultiplexerState>("mux_get_state");
    applyBackendState(snapshot);
    if (result.warnings.length > 0) publishNotice({ kind: "toast", id: uid(),
      tabId: null,
      workspaceId: workspaceId,
      title: t("Workspace folder updated"),
      detail: result.warnings.join("\n"),
      severity: "Warning" });
    return result;
  }, [guardedInvoke, applyBackendState, publishNotice]);

  const spawnAgentTab = useCallback(async (
    workspaceId: string,
    agentId: string,
    cwd?: string,
    model?: string,
    reasoningEffort?: string,
    preset?: string,
    intent?: SessionLaunchIntent,
    executionMode?: string,
    launchProfile?: string,
    accountId?: string,
    machineId?: string,
    remoteWorkspaceId?: string,
    beforeRemoteTabSelect?: () => void,
  ): Promise<SpawnedTab | null> => {
    if (machineId === undefined && precheckFreeLimit(["agent.tabs"])) return null;
    const attachPeerSpawn = async (peerId: string, remoteTabId: string, beforeSelect?: () => void): Promise<SpawnedTab> => {
      const peer = await guardedInvoke<RemotePeerTabs>("mesh_peer_tabs_list", { peerId });
      const tab = peer.tabs.find((candidate) => candidate.id === remoteTabId);
      if (!tab) throw new Error(`${peer.peer_name} did not publish the created agent tab`);
      beforeSelect?.();
      attachRemoteTab(workspaceId, peer, tab);
      return { workspaceId, tabId: `mesh:${peerId}/${remoteTabId}` };
    };
    if (intent === "fresh_general") {
      const guardKey = `${workspaceId}:fresh_general`;
      if (spawnInFlight.current.has(guardKey)) return null;
      spawnInFlight.current.add(guardKey);
      try {
        const result = await spawnFreshGeneralSession(workspaceId, agentId, guardedInvoke,
          machineId !== undefined ? {} : { model, reasoningEffort, preset, accountId }, machineId);
        if (machineId !== undefined) return await attachPeerSpawn(machineId, result.tab_id, beforeRemoteTabSelect);
        applyBackendState(result.snapshot);
        return { workspaceId: result.workspace_id, tabId: result.tab_id };
      } catch (error) {
        raiseFreeLimit(error, "agent.tabs");
        refreshFromBackend();
        throw error;
      } finally {
        spawnInFlight.current.delete(guardKey);
      }
    }
    const guardKey = `${workspaceId}:${agentId}`;
    if (spawnInFlight.current.has(guardKey)) return null;
    spawnInFlight.current.add(guardKey);
    try {
      const res = await guardedInvoke<AtomicSpawn>("mux_spawn_tab", {
        ...(machineId !== undefined ? { peerId: machineId } : {}),
        params: { agentId, workspaceId, cwd, model, reasoningEffort, ...(launchProfile ? { launchProfile } : {}), ...(accountId ? { accountId } : {}),
          ...(remoteWorkspaceId ? { remoteWorkspaceId } : {}), ...atomicSpawnPreset(getAgentDescriptor(agentId), preset, executionMode) },
      });
      if (machineId !== undefined) return await attachPeerSpawn(machineId, res.tab_id, beforeRemoteTabSelect);
      applyBackendState(res.snapshot);
      if (res.launch_command) {
        if (cwd) setPendingCwd(res.tab_id, cwd);
        setPendingCommand(res.tab_id, res.launch_command);
      }
      pendingTabSwitchRef.current[res.workspace_id] = { tabId: res.tab_id };
      // The owner spawned it here: only this client moves, and it records that as the last selection.
      guardedInvoke("mux_set_active_tab_and_workspace", { workspaceId: res.workspace_id, tabId: res.tab_id }).catch(() => {});
      dispatch({ type: "SET_ACTIVE_WORKSPACE", source: "program", id: res.workspace_id });
      dispatch({ type: "SET_ACTIVE_TAB", source: "program", workspaceId: res.workspace_id, tabId: res.tab_id });
      dispatch({ type: "SET_FOCUSED_TAB", tabId: res.tab_id });
      return { workspaceId: res.workspace_id, tabId: res.tab_id };
    } catch (e) {
      raiseFreeLimit(e, "agent.tabs");
      refreshFromBackend();
      throw e;
    } finally {
      spawnInFlight.current.delete(guardKey);
    }
  }, [refreshFromBackend, guardedInvoke, guardedWebJson, applyBackendState, attachRemoteTab]);

  // from the descriptor registry rather than hardcoding a vendor id.
  const spawnClaudeTab = useCallback(async (workspaceId: string, cwd?: string) => {
    void spawnAgentTab(workspaceId, defaultSpawnProviderId(), cwd).catch((error) => {
      if (isWorkspaceCwdRefusal(error) || isFreeLimitRefusal(error)) return;
      publishNotice({ kind: "toast", id: uid(),
        tabId: null,
        workspaceId: workspaceId,
        title: t("Session start failed"),
        detail: spawnErrorMessage(error),
        severity: "Error" });
    });
  }, [spawnAgentTab, publishNotice]);

  const createOrchestrationPair = useCallback(
    async (input: OrchestrationPairInput): Promise<OrchestrationPairResult> => {
      const result = await requestOrchestrationPair(guardedInvoke, input);
      refreshFromBackend();
      return result;
    },
    [guardedInvoke, refreshFromBackend],
  );

  const remoteCloses = useRef(new Set<string>());
  const closeTab = useCallback(
    (workspaceId: string, tabId: string) => {
      const remote = parseCompositeTabId(tabId);
      if (remote) {
        if (remoteCloses.current.has(tabId)) return;
        remoteCloses.current.add(tabId);
        void requestTabClose(guardedInvoke, workspaceId, tabId)
          .then(closed => {
            if (!closed) return;
            refreshPeerInventory(remote.peerId);
            return requestRemoteRefresh();
          })
          .catch((error: unknown) => publishNotice(tabCloseRejectionNotice(error, workspaceId, tabId)))
          .finally(() => remoteCloses.current.delete(tabId));
        return;
      }
      const ws = stateRef.current.workspaces.find((w) => w.id === workspaceId);
      if (!ws?.tabs.includes(tabId)) return;
      const restoreTab = () => {
        dispatch({ type: "REMOVE_PENDING_CLOSE", tabIds: [tabId] });
        void restoreFromBackend();
      };
      dispatch({ type: "CLOSE_TAB", workspaceId, tabId, removedTabIds: [tabId] });
      requestTabClose(guardedInvoke, workspaceId, tabId)
        .then((closed) => {
          if (!closed) return restoreTab();
          refreshFromBackend();
        })
        .catch((error: unknown) => {
          publishNotice(tabCloseRejectionNotice(error, workspaceId, tabId));
          restoreTab();
        });
    },
    [refreshFromBackend, restoreFromBackend, refreshPeerInventory, requestRemoteRefresh, guardedInvoke, publishNotice],
  );

  const setActiveTab = useCallback((workspaceId: string, tabId: string, opts?: { background?: boolean }) => {
    const remote = stateRef.current.tabs[tabId];
    const route = parseCompositeTabId(tabId);
    if (route) {
      const { generals, peerWorkspaces } = pairedInventoryRef.current;
      const general = generals.find(peer => peer.peerId === route.peerId);
      if (remote) {
        if (remote.remote_peer_id !== route.peerId || remote.remote_tab_id !== route.remoteTabId || !remote.workspace_id) { if (!opts?.background) publishNotice(remoteChatOpenNotice(tabId, "unavailable")); return; }
        workspaceId = remote.workspace_id;
      } else {
        const session = (general?.cached ? undefined : general?.sessions.find(item => item.viewerId === tabId))
          ?? (general?.availability === "online" ? peerWorkspaces?.filter(workspace => workspace.peerId === route.peerId)
            .flatMap(workspace => [...workspace.tabs, ...(workspace.hiddenTabs ?? [])])
            .find(item => !item.peerId && item.viewerId === tabId) : undefined);
        const viewerWorkspace = stateRef.current.workspaces.find(workspace => workspace.protected);
        const refusal = remoteChatOpenFailure({ viewerWorkspace: Boolean(viewerWorkspace), peer: Boolean(general), availability: general?.availability, cached: general?.cached, session: Boolean(session) });
        if (refusal) { if (!opts?.background) publishNotice(remoteChatOpenNotice(tabId, refusal)); return; }
        if (!general || !session || !viewerWorkspace) return;
        attachRemoteTab(viewerWorkspace.id, { peer_id: route.peerId, peer_name: general.name, tabs: [] }, session.tab, session.status);
        if (general.availability === "online") void guardedInvoke("mux_set_focused_tab", { tabId }).catch(() => undefined);
        return;
      }
    } else if (tabId.startsWith("mesh:") || remote?.remote_peer_id) { if (!opts?.background) publishNotice(remoteChatOpenNotice(tabId, "unavailable")); return; }
    // A Team card can list a member that lives in another workspace: open the tab where it is.
    else workspaceId = workspaceIdOfTab(stateRef.current.workspaces, tabId) ?? workspaceId;
    const selected = stateRef.current.activeTabIds[workspaceId];
    const event = agentTabSelection(stateRef.current.active_workspace_id !== workspaceId || selected !== tabId, remote?.agent_type);
    const recordSelection = () => { if (event) void recordProductEvent(event); };
    if (remote?.remote_peer_id) {
      if (!reconciledRef.current) hydrationSelectionRef.current = null;
      dispatch({ type: "SET_ACTIVE_WORKSPACE", source: opts?.background ? "restore" : "user", id: workspaceId });
      dispatch({ type: "SET_ACTIVE_TAB", source: opts?.background ? "restore" : "user", workspaceId, tabId });
      dispatch({ type: "SET_FOCUSED_TAB", tabId });
      const presence = pairedInventoryRef.current.generals.find(peer => peer.peerId === remote.remote_peer_id)?.availability;
      if (presence === "online" || presence === "reconnecting") void guardedInvoke("mux_set_focused_tab", { tabId }).then(recordSelection).catch(() => undefined);
      else recordSelection();
      return;
    }
    if (reconciledRef.current) {
      pendingTabSwitchRef.current[workspaceId] = { tabId };
      guardedInvoke("mux_set_active_tab_and_workspace", { workspaceId, tabId }).then(recordSelection).catch(() => {
        delete pendingTabSwitchRef.current[workspaceId];
        void restoreFromBackend();
      });
    } else {
      hydrationSelectionRef.current = { workspaceId, tabId, onRecorded: recordSelection };
    }
    dispatch({ type: "SET_ACTIVE_WORKSPACE", source: opts?.background ? "restore" : "user", id: workspaceId });
    dispatch({ type: "SET_ACTIVE_TAB", source: opts?.background ? "restore" : "user", workspaceId, tabId });
    dispatch({ type: "SET_FOCUSED_TAB", tabId });
  }, [attachRemoteTab, guardedInvoke, restoreFromBackend, publishNotice]);

  // Select + focus a just-spawned tab by resolving its owning tab; a fresh
  // tab may lag local state, so fall back to an authoritative snapshot.
  const selectTabByTab = useCallback(async (workspaceId: string, requestedTabId: string) => {
    if (requestedTabId.startsWith("mesh:")) {
      const { generals, peerWorkspaces } = pairedInventoryRef.current;
      if (stateRef.current.tabs[requestedTabId] || hasObservedRemoteViewer(generals, peerWorkspaces, requestedTabId)) setActiveTab(workspaceId, requestedTabId);
      return;
    }
    const findTab = (s: MultiplexerState) =>
      s.workspaces.find((w) => w.id === workspaceId)?.tabs.find((id) => id === requestedTabId) ?? null;
    let tabId = findTab(stateRef.current);
    if (!tabId) {
      try {
        const s = await invoke<MultiplexerState>("mux_get_state");
        if (s && s.workspaces.length > 0) {
          applyBackendState(s);
          tabId = findTab(s);
        }
      } catch (e) {
        console.warn("Failed to resolve spawned tab:", e);
      }
    }
    if (!tabId) return;
    guardedInvoke("mux_set_active_tab_and_workspace", { workspaceId, tabId }).catch(() => {});
    dispatch({ type: "SET_ACTIVE_WORKSPACE", source: "program", id: workspaceId });
    dispatch({ type: "SET_ACTIVE_TAB", source: "program", workspaceId, tabId });
    guardedInvoke("mux_set_focused_tab", { tabId }).catch(() => {});
    dispatch({ type: "SET_FOCUSED_TAB", tabId });
  }, [guardedInvoke, applyBackendState, setActiveTab]);

  const setFocusedTab = useCallback((tabId: string) => {
    dispatch({ type: "SET_FOCUSED_TAB", tabId });
    // The daemon records it as the last selection only; no other client follows it.
    guardedInvoke("mux_set_focused_tab", { tabId }).catch(() => {});
  }, [guardedInvoke]);

  const setTabPty = useCallback((tabId: string, ptyId: string) => {
    dispatch({ type: "SET_TAB_PTY", tabId, ptyId });
  }, []);

  const { markRead, markAllRead, deleteNotification, clearNotifications, answerNotification } =
    useMuxNotificationActions(stateRef, pairedRoster, dispatch);

  const dismissToast = useCallback((id: string) => {
    dispatch({ type: "DISMISS_TOAST", id });
  }, []);

  const renameTab = useCallback((workspaceId: string, tabId: string, title: string) => {
    void commitTabRename(stateRef.current, {
      dispatch,
      persist: (args) => guardedInvoke("mux_rename_tab", args),
      notify: publishNotice,
      onRemoteRenamed: refreshPeerInventory,
    }, workspaceId, tabId, title);
  }, [guardedInvoke, publishNotice, refreshPeerInventory]);

  const setAgentType = useCallback((tabId: string, agentType: string | null) => {
    dispatch({ type: "SET_AGENT_TYPE", tabId, agentType });
  }, []);

  const updateTabStatus = useCallback((tabId: string, status: TabStatus) => {
    dispatch({ type: "UPDATE_TAB_STATUS", tabId, status });
  }, []);

  useEffect(() => {
    muxStateStoreRef.current.notify();
  }, [state]);

  useEffect(
    () => mountMuxPerfTestHook(isCodeTermFrontendTestMode(), () => stateRef.current, dispatch),
    [],
  );

  const actions = useMemo<MultiplexerActionsContextType>(
    () => ({
      createWorkspace,
      setActiveWorkspace,
      closeWorkspace,
      renameWorkspace,
      moveTab,
      reorderTabs,
      reorderDisplay,
      reorderWorkspaces,
      createTab,
      attachRemoteTab,
      closeTab,
      reopenClosed,
      reopenGroup,
      restoreOrphaned,
      setActiveTab,
      selectTabByTab,
      setFocusedTab,
      setTabPty,
      upsertToast,
      markRead,
      markAllRead,
      deleteNotification,
      clearNotifications,
      answerNotification,
      dismissToast,
      renameTab,
      setAgentType,
      updateTabStatus,
      spawnClaudeTab,
      spawnAgentTab,
      setWorkspaceCwd,
      createOrchestrationPair,
    }),
    [
      createWorkspace,
      setActiveWorkspace,
      closeWorkspace,
      renameWorkspace,
      moveTab,
      reorderTabs,
      reorderDisplay,
      reorderWorkspaces,
      createTab,
      attachRemoteTab,
      closeTab,
      reopenClosed,
      reopenGroup,
      restoreOrphaned,
      setActiveTab,
      selectTabByTab,
      setFocusedTab,
      setTabPty,
      upsertToast,
      markRead,
      markAllRead,
      deleteNotification,
      clearNotifications,
      answerNotification,
      dismissToast,
      renameTab,
      setAgentType,
      updateTabStatus,
      spawnClaudeTab,
      spawnAgentTab,
      setWorkspaceCwd,
      createOrchestrationPair,
    ],
  );

  useEffect(() => rememberCrashTab(focused_tab_id), [focused_tab_id]);
  return (
    <MuxStateStoreContext.Provider value={muxStateStoreRef.current}>
      <MultiplexerActionsContext.Provider value={actions}>
        <PairedWorkspaceInventoryContext.Provider value={pairedInventory}>
          {children}
        </PairedWorkspaceInventoryContext.Provider>
      </MultiplexerActionsContext.Provider>
    </MuxStateStoreContext.Provider>
  );
}
