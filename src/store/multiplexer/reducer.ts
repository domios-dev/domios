import { updateNotificationAnswer, type AnswerUpdate } from "../../lib/notificationAnswer";
import { admitBellNotification, isRemoteNotification, pruneBellNotifications } from "../../lib/notificationAdmission";
import { remoteNotificationRoute } from "../../lib/remoteNotifications";
import { applyShellState, type ShellCommandState } from "../../lib/shellCommandState";
import { isSurfaceTab } from "../../lib/surfaceTab";
import { reconcilePageSelection, seededSelection, tabAfterClose, type PageSelection } from "./pageSelection";
import { TitleLevel } from "../../lib/types";
import type {
  MultiplexerState,
  Workspace,
  Tab,
  Notification,
  TabStatus,
  BootStage,
  TabBootStageEvent,
} from "../../lib/types";
import {
  highestTitleLevel,
  reconcileBackendWorkspaceTabs,
  type ExtendedState,
} from "./tree";
import type { RemoteTransportAvailability, RemoteTransportChannel } from "../../lib/remoteTabTransportState";
import { parseCompositeTabId } from "../../lib/remoteTabTransport";
import { remoteMemberStatuses } from "./remoteTabProjection";
import { shareSnapshotState } from "./structuralShare";
import { applyStatusDelta, type MuxStatusDelta } from "./statusDelta";
import { recordStatusDelta } from "./stateRevisions";

export type Action =
  | { type: "APPLY_STATUS_DELTA"; delta: MuxStatusDelta }
  | { type: "UPDATE_SHELL_STATE"; tabId: string; ptyId: string; state: ShellCommandState }
  | { type: "SET_STATE"; state: MultiplexerState; force?: boolean; pageOwnedSelection?: boolean; initialSelection?: PageSelection }
  | { type: "ADD_WORKSPACE"; workspace: Workspace; tab: Tab }
  | { type: "SET_ACTIVE_WORKSPACE"; id: string; source: "user" | "program" | "restore" }
  | { type: "CLOSE_WORKSPACE"; id: string }
  | { type: "RENAME_WORKSPACE"; id: string; name: string }
  | { type: "MOVE_TAB"; tabId: string; fromWorkspaceId: string; toWorkspaceId: string }
  | { type: "REORDER_TABS"; orderedTabIds: string[] }
  | { type: "REORDER_DISPLAY"; orderedTabIds: string[] }
  | { type: "REORDER_WORKSPACES"; orderedWorkspaceIds: string[] }
  | { type: "ADD_TAB"; workspaceId: string; tab: Tab }
  | { type: "CLOSE_TAB"; workspaceId: string; tabId: string; removedTabIds: string[] }
  | { type: "SET_ACTIVE_TAB"; workspaceId: string; tabId: string; source: "user" | "program" | "restore" }
  | { type: "SET_FOCUSED_TAB"; tabId: string | null }
  | { type: "SET_TAB_PTY"; tabId: string; ptyId: string }
  | { type: "ADD_NOTIFICATION"; notification: Notification }
  | { type: "HYDRATE_NOTIFICATIONS"; notifications: Notification[] }
  | { type: "PRUNE_NOTIFICATIONS"; now: number }
  | { type: "REPLACE_REMOTE_NOTIFICATION_HISTORY"; peerId: string; notifications: Notification[] }
  | { type: "UPSERT_TOAST"; toast: Notification }
  | { type: "MARK_READ"; id: string }
  | { type: "UPDATE_NOTIFICATION_SUMMARY"; id: string; title: string; body: string }
  | { type: "RESOLVE_NOTIFICATION"; id: string }
  | { type: "UPDATE_NOTIFICATION_ANSWER"; id: string; update: AnswerUpdate }
  | { type: "ANSWER_NOTIFICATION"; id: string; answered: string; delivered: boolean }
  | { type: "MARK_ALL_READ" }
  | { type: "DELETE_NOTIFICATION"; id: string }
  | { type: "CLEAR_NOTIFICATIONS" }
  | { type: "DISMISS_TOAST"; id: string }
  | { type: "SET_TAB_TITLE"; tabId: string; title: string; level?: TitleLevel }
  | { type: "REVERT_TAB_TITLE"; tabId: string; attempted: string; title: string; level?: TitleLevel }
  | { type: "SET_AGENT_TYPE"; tabId: string; agentType: string | null }
  | { type: "UPDATE_TAB_STATUS"; tabId: string; status: TabStatus }
  | { type: "UPDATE_BOOT_STAGE"; tabId: string; stage: BootStage; reason?: string | null; agent_booting?: boolean; session_bound?: boolean; provisional_launch?: Tab["provisional_launch"]; launchGeneration?: TabBootStageEvent["launch_generation"] }
  | { type: "REMOVE_PENDING_CLOSE"; tabIds: string[] }
  | { type: "RESET_PEER_CONTEXT" }
  | { type: "STORAGE_UNAVAILABLE" }
  | { type: "RESET_GENERATION" }
  | { type: "SET_REMOTE_TABS"; tabs: Record<string, Tab>; remoteStatuses?: Record<string, TabStatus | null> }
  | { type: "UPDATE_REMOTE_CHANNEL"; tabId: string; channel: RemoteTransportChannel; availability: RemoteTransportAvailability };

/**
 * Merge a fresh `tab_statuses` snapshot into the known map, then drop the
 * synthetic "Waiting" the backend derives from a tab's `pending_prompt` once
 * that prompt is gone and the fresh snapshot doesn't re-affirm any status for
 * the tab. Plain merging alone leaves "Waiting" stuck forever for a tab
 * with no attached PTY (nothing for `snapshot_with_status` to report once
 * `pending_prompt` clears, so the key is simply absent from every future
 * snapshot) — e.g. a hook-driven attention prompt on a tab that hasn't
 * opened a real terminal yet. Any OTHER status (real Idle/Working/Dead, or a
 * re-affirmed "Waiting" status) is left untouched since the fresh snapshot
 * explicitly carries it.
 */
function reconcileTabStatuses(
  prev: Record<string, TabStatus>,
  incoming: Record<string, TabStatus> | undefined,
  prevTabs: Record<string, Tab>,
  tabs: Record<string, Tab>,
): Record<string, TabStatus> {
  const merged = incoming ? { ...prev, ...incoming } : { ...prev };
  const snapshotCarriesTabs = Object.keys(tabs).length > 0;
  for (const id of Object.keys(merged)) {
    if (!tabs[id] && !incoming?.[id] && (Boolean(prevTabs[id]) || snapshotCarriesTabs)) {
      delete merged[id];
      continue;
    }
    if (
      merged[id] === "Waiting" &&
      !tabs[id]?.pending_prompt &&
      !incoming?.[id]
    ) {
      delete merged[id];
    }
  }
  return merged;
}

/** Mirrors `BootStage::carries_reason`: the stage's reason is its own evidence. */
const STAGES_CARRYING_REASON = new Set<BootStage>([
  "spawn_failed",
  "launch_deadline_elapsed",
  "launch_binding_unconfirmed",
]);

function capToasts(toasts: Notification[]): Notification[] {
  return toasts.slice(-3);
}

function attachRemoteTabs(
  workspaces: Workspace[],
  baseTabs: Record<string, Tab>,
  remoteTabs: Record<string, Tab>,
): { workspaces: Workspace[]; tabs: Record<string, Tab> } {
  const remoteIds = Object.keys(remoteTabs);
  const nextWorkspaces = workspaces.map((workspace, index) => ({
    ...workspace,
    tabs: [
      ...workspace.tabs.filter((id) => baseTabs[id]),
      ...remoteIds.filter((id) => {
        const target = remoteTabs[id]?.workspace_id;
        return target ? target === workspace.id : index === 0;
      }),
    ],
  }));
  return { workspaces: nextWorkspaces, tabs: { ...baseTabs, ...remoteTabs } };
}

function addPendingCloses(current: string[], tabIds: string[]): string[] {
  if (tabIds.length === 0) return current;
  const next = new Set(current);
  for (const id of tabIds) next.add(id);
  return next.size === current.length ? current : [...next];
}

export function reducer(state: ExtendedState, action: Action): ExtendedState {
  switch (action.type) {
    case "APPLY_STATUS_DELTA":
      return applyStatusDelta(state, action.delta);
    case "UPDATE_REMOTE_CHANNEL": {
      const tab = state.tabs[action.tabId];
      if (!tab?.remote_peer_id || tab.remote_channels?.[action.channel] === action.availability) return state;
      return {
        ...state,
        tabs: {
          ...state.tabs,
          [action.tabId]: {
            ...tab,
            remote_channels: { ...tab.remote_channels, [action.channel]: action.availability },
          },
        },
      };
    }
    case "SET_REMOTE_TABS": {
      const localTabs = Object.fromEntries(
        Object.entries(state.tabs).filter(([, tab]) => !tab.remote_peer_id),
      );
      const merged = attachRemoteTabs(state.workspaces, localTabs, action.tabs);
      let tabStatuses = state.tabStatuses;
      const setRemoteStatus = (id: string, status: TabStatus | null) => {
        const present = Object.prototype.hasOwnProperty.call(tabStatuses, id);
        if (status === null ? !present : present && tabStatuses[id] === status) return;
        if (tabStatuses === state.tabStatuses) tabStatuses = { ...state.tabStatuses };
        if (status === null) delete tabStatuses[id];
        else tabStatuses[id] = status;
      };
      for (const id of Object.keys(state.tabStatuses)) {
        if (state.tabs[id]?.remote_peer_id && !merged.tabs[id]) setRemoteStatus(id, null);
      }
      for (const [id, status] of Object.entries({ ...remoteMemberStatuses(merged.tabs), ...action.remoteStatuses })) {
        const identity = parseCompositeTabId(id);
        const tab = merged.tabs[id];
        if (!identity || tab?.remote_peer_id !== identity.peerId || tab.remote_tab_id !== identity.remoteTabId) continue;
        setRemoteStatus(id, status);
      }
      return shareSnapshotState(state, {
        ...state,
        workspaces: merged.workspaces,
        tabs: merged.tabs,
        tabStatuses,
      });
    }
    case "RESET_PEER_CONTEXT":
      return {
        ...state,
        workspaces: [],
        tabs: {},
        teams: [],
        active_workspace_id: null,
        focused_tab_id: null,
        tabStatuses: {},
        activeTabIds: {},
        generation: -1,
        pendingCloses: [],
        storageUnavailable: false,
        muxResyncRequired: false,
      };

    case "STORAGE_UNAVAILABLE":
      return { ...state, storageUnavailable: true };

    case "SET_STATE": {
      const incomingGen = action.state.generation;
      if (!action.force && typeof incomingGen === "number" && incomingGen <= state.generation) {
        return state;
      }
      // This snapshot is accepted. Apply optimistic-close tombstones now, so a
      // tombstone clears only against a snapshot the generation guard accepted.
      const stillPending: string[] = [];
      const maskedTabIds = new Set<string>();
      for (const tabId of state.pendingCloses) {
        const present =
          Boolean(action.state.tabs[tabId]) ||
          action.state.workspaces.some((workspace) => workspace.tabs.includes(tabId));
        if (present) {
          stillPending.push(tabId);
          maskedTabIds.add(tabId);
        }
      }
      const sourceTabs = maskedTabIds.size
        ? Object.fromEntries(
            Object.entries(action.state.tabs).filter(([id]) => !maskedTabIds.has(id)),
          )
        : action.state.tabs;
      const sourceWorkspaces = maskedTabIds.size
        ? action.state.workspaces.map((w) => ({
            ...w,
            tabs: w.tabs.filter((tabId) => !maskedTabIds.has(tabId)),
          }))
        : action.state.workspaces;
      // Backend is authoritative; one tab per tab means no split ratio.
      const mergedTabs = { ...sourceTabs };
      const mergedWorkspaces = reconcileBackendWorkspaceTabs(sourceWorkspaces, mergedTabs);
      for (const [id, backendTab] of Object.entries(mergedTabs)) {
        const existing = state.tabs[id];
        // Keep the last known value only while a restart transiently reports null, so the indicator never flashes blank.
        const agentType = backendTab.agent_type ?? existing?.agent_type;
        const backendLevel = backendTab.title_level || TitleLevel.Default;
        const frontendLevel = existing?.title_level || TitleLevel.Default;
        const highestLevel = highestTitleLevel(backendLevel, frontendLevel);
        const keepFrontendTitle =
          existing &&
          existing.title_pending_local === true &&
          highestLevel === frontendLevel &&
          frontendLevel !== TitleLevel.Auto;
        const title = keepFrontendTitle ? existing.title : backendTab.title;
        // Backend has caught up once its title matches what we're keeping;
        // otherwise the local rename is still in flight.
        const title_pending_local = Boolean(keepFrontendTitle && backendTab.title !== existing.title);
        mergedTabs[id] = {
          ...backendTab,
          title_level: highestLevel as TitleLevel,
          title,
          title_pending_local,
          ...(agentType ? { agent_type: agentType } : {}),
        };
      }
      // Remote-projected tabs live outside the local snapshot; re-attach them so an
      // authoritative local snapshot never drops their identity, selection, or focus.
      const remoteTabs = Object.fromEntries(
        Object.entries(state.tabs).filter(([, tab]) => Boolean(tab.remote_peer_id)),
      );
      const attached = attachRemoteTabs(mergedWorkspaces, mergedTabs, remoteTabs);
      const activeTabIds: Record<string, string> = {};
      for (const w of attached.workspaces) {
        const prevActive = state.activeTabIds[w.id];
        if (prevActive && attached.tabs[prevActive]?.remote_peer_id && w.tabs.includes(prevActive)) {
          activeTabIds[w.id] = prevActive;
        } else if (action.pageOwnedSelection && prevActive && isSurfaceTab(state.tabs[prevActive]) && !attached.tabs[prevActive]) {
          const oldWorkspace = state.workspaces.find((workspace) => workspace.id === w.id);
          const fallback = tabAfterClose(prevActive, oldWorkspace?.tabs ?? [], state.tabs, w.tabs, attached.tabs);
          if (fallback) activeTabIds[w.id] = fallback;
        } else if (w.active_tab_id) {
          activeTabIds[w.id] = w.active_tab_id;
        }
      }
      // Preserve prior focus only while its tab still exists.
      const incomingFocus = action.state.focused_tab_id;
      const focused_tab_id =
        incomingFocus && attached.tabs[incomingFocus]
          ? incomingFocus
          : state.focused_tab_id && attached.tabs[state.focused_tab_id]
            ? state.focused_tab_id
            : null;
      const seed = seededSelection(state.selectionNavigated === true, action.initialSelection);
      const selection = seed ?? reconcilePageSelection(state, {
        focused_tab_id,
        active_workspace_id: action.state.active_workspace_id,
        activeTabIds,
      }, attached.workspaces, action.pageOwnedSelection === true);
      const prevActiveTab = state.active_workspace_id ? state.activeTabIds[state.active_workspace_id] ?? null : null;
      const nextActiveTab = selection.active_workspace_id ? selection.activeTabIds[selection.active_workspace_id] ?? null : null;
      const selectionChanged = Boolean(seed)
        || state.active_workspace_id !== selection.active_workspace_id
        || prevActiveTab !== nextActiveTab;
      // Snapshots arrive many times a second while agents stream; unchanged parts keep their identity so subscribers skip them.
      return shareSnapshotState(state, {
        ...state,
        workspaces: attached.workspaces,
        tabs: attached.tabs,
        teams: action.state.teams ?? [],
        ...selection,
        ...(seed ? { selectionSeeds: (state.selectionSeeds ?? 0) + 1 } : {}),
        ...(selectionChanged ? { selectionOrigin: "background" as const, selectionSeq: (state.selectionSeq ?? 0) + 1 } : {}),
        // Prefer the authoritative recently closed list when it is present.
        recently_closed: action.state.recently_closed ?? state.recently_closed,
        closed_structures: action.state.closed_structures ?? [],
        // Keep newer live status events when a snapshot omits them, while pruning tabs gone from the snapshot.
        tabStatuses: reconcileTabStatuses(
          state.tabStatuses,
          action.state.tab_statuses,
          state.tabs,
          mergedTabs,
        ),
        generation:
          typeof incomingGen === "number" ? incomingGen : state.generation,
        pendingCloses: stillPending,
        storageUnavailable: false,
        muxResyncRequired: false,
      });
    }

    case "ADD_WORKSPACE": {
      return {
        ...state,
        workspaces: [...state.workspaces, action.workspace],
        tabs: { ...state.tabs, [action.tab.id]: action.tab },
        active_workspace_id: action.workspace.id,
        selectionOrigin: "user",
        selectionSeq: (state.selectionSeq ?? 0) + 1,
      };
    }

    case "SET_ACTIVE_WORKSPACE":
      return {
        ...state,
        active_workspace_id: action.id,
        selectionNavigated: state.selectionNavigated || action.source === "user" || action.source === "restore",
        selectionOrigin: action.source === "restore" ? "background" : "user",
        selectionSeq: (state.selectionSeq ?? 0) + 1,
      };

    case "CLOSE_WORKSPACE": {
      const ws = state.workspaces.find((w) => w.id === action.id);
      const removedTabIds = ws ? [...ws.tabs] : [];
      const newTabs = { ...state.tabs };
      const newStatuses = { ...state.tabStatuses };
      for (const pid of removedTabIds) {
        delete newTabs[pid];
        delete newStatuses[pid];
      }
      const remaining = state.workspaces.filter((w) => w.id !== action.id);
      const newActiveTabIds = { ...state.activeTabIds };
      delete newActiveTabIds[action.id];
      // keep focused_tab_id untouched; close_workspace emits fallback focus separately.
      return {
        ...state,
        workspaces: remaining,
        tabs: newTabs,
        tabStatuses: newStatuses,
        activeTabIds: newActiveTabIds,
        pendingCloses: addPendingCloses(state.pendingCloses, removedTabIds),
        active_workspace_id:
          state.active_workspace_id === action.id
            ? (remaining[0]?.id ?? null)
            : state.active_workspace_id,
        selectionOrigin: "user",
        selectionSeq: (state.selectionSeq ?? 0) + 1,
      };
    }

    case "RENAME_WORKSPACE": {
      return {
        ...state,
        workspaces: state.workspaces.map((ws) =>
          ws.id === action.id ? { ...ws, name: action.name } : ws,
        ),
      };
    }

    case "MOVE_TAB": {
      const fromWs = state.workspaces.find((w) => w.id === action.fromWorkspaceId);
      const tabId = fromWs?.tabs.find((id) => id === action.tabId);
      if (!fromWs || !tabId || fromWs.tabs.length <= 1) return state;

      const newActiveTabIds = { ...state.activeTabIds };
      const fromActiveTabId = newActiveTabIds[action.fromWorkspaceId];
      if (fromActiveTabId === action.tabId) {
        const remaining = fromWs.tabs.filter((id) => id !== action.tabId);
        const fallback = remaining[remaining.length - 1];
        if (fallback) {
          newActiveTabIds[action.fromWorkspaceId] = fallback;
        } else {
          delete newActiveTabIds[action.fromWorkspaceId];
        }
      }
      newActiveTabIds[action.toWorkspaceId] = action.tabId;

      return {
        ...state,
        workspaces: state.workspaces.map((ws) => {
          if (ws.id === action.fromWorkspaceId) {
            const newTabs = ws.tabs.filter((id) => id !== action.tabId);
            return {
              ...ws,
              tabs: newTabs,
              active_tab_id: ws.active_tab_id === action.tabId
                ? newTabs[newTabs.length - 1] ?? null
                : ws.active_tab_id,
            };
          }
          if (ws.id === action.toWorkspaceId) {
            return {
              ...ws,
              tabs: [...ws.tabs, tabId],
              active_tab_id: action.tabId,
            };
          }
          return ws;
        }),
        activeTabIds: newActiveTabIds,
        active_workspace_id: action.toWorkspaceId,
        selectionOrigin: "user",
        selectionSeq: (state.selectionSeq ?? 0) + 1,
      };
    }

    case "REORDER_TABS": {
      const orderById = new Map(action.orderedTabIds.map((id, i) => [id, i]));
      return {
        ...state,
        workspaces: state.workspaces.map((ws) => {
          if (!ws.tabs.some((tabId) => orderById.has(tabId))) return ws;
          return {
            ...ws,
            tabs: [...ws.tabs].sort(
              (a, b) => (orderById.get(a) ?? Number.MAX_SAFE_INTEGER)
                - (orderById.get(b) ?? Number.MAX_SAFE_INTEGER),
            ),
          };
        }),
      };
    }

    case "REORDER_DISPLAY": {
      const tabs = { ...state.tabs };
      action.orderedTabIds.forEach((id, index) => {
        const tab = tabs[id];
        if (tab) tabs[id] = { ...tab, sort_order: index };
      });
      return { ...state, tabs };
    }

    case "REORDER_WORKSPACES": {
      const orderById = new Map(action.orderedWorkspaceIds.map((id, i) => [id, i]));
      return {
        ...state,
        workspaces: state.workspaces.map((ws) =>
          orderById.has(ws.id) ? { ...ws, sort_order: orderById.get(ws.id)! } : ws,
        ),
      };
    }

    case "ADD_TAB": {
      // Caller decides focus on tab creation; don't auto-focus here.
      return {
        ...state,
        workspaces: state.workspaces.map((ws) =>
          ws.id === action.workspaceId
            ? { ...ws, tabs: [...ws.tabs, action.tab.id], active_tab_id: action.tab.id }
            : ws,
        ),
        tabs: { ...state.tabs, [action.tab.id]: action.tab },
        activeTabIds: { ...state.activeTabIds, [action.workspaceId]: action.tab.id },
        selectionOrigin: "user",
        selectionSeq: (state.selectionSeq ?? 0) + 1,
      };
    }

    case "CLOSE_TAB": {
      const newTabs = { ...state.tabs };
      const newStatuses = { ...state.tabStatuses };
      const removedSet = new Set(action.removedTabIds);
      for (const pid of action.removedTabIds) {
        delete newTabs[pid];
        delete newStatuses[pid];
      }
      const newActiveTabIds = { ...state.activeTabIds };
      // focused_tab_id intentionally untouched — see CLOSE_WORKSPACE comment.
      return {
        ...state,
        workspaces: state.workspaces.map((ws) => {
          if (ws.id !== action.workspaceId) return ws;
          const removedTabIds = new Set(
            ws.tabs.filter((id) => id === action.tabId || removedSet.has(id)),
          );
          const remaining = ws.tabs.filter((id) => !removedTabIds.has(id));
          const currentActive = newActiveTabIds[action.workspaceId];
          const fallback = (id: string) => tabAfterClose(id, ws.tabs, state.tabs, remaining, newTabs);
          if (currentActive && removedTabIds.has(currentActive)) {
            const nextActive = fallback(currentActive);
            if (nextActive) {
              newActiveTabIds[action.workspaceId] = nextActive;
            } else {
              delete newActiveTabIds[action.workspaceId];
            }
          }
          return {
            ...ws,
            tabs: remaining,
            active_tab_id:
              ws.active_tab_id && removedTabIds.has(ws.active_tab_id)
                ? (fallback(ws.active_tab_id) ?? null)
                : ws.active_tab_id,
          };
        }),
        tabs: newTabs,
        tabStatuses: newStatuses,
        activeTabIds: newActiveTabIds,
        pendingCloses: addPendingCloses(state.pendingCloses, action.removedTabIds),
        selectionOrigin: "user",
        selectionSeq: (state.selectionSeq ?? 0) + 1,
      };
    }

    case "SET_ACTIVE_TAB":
      return {
        ...state,
        activeTabIds: { ...state.activeTabIds, [action.workspaceId]: action.tabId },
        selectionNavigated: state.selectionNavigated || action.source === "user" || action.source === "restore",
        selectionOrigin: action.source === "restore" ? "background" : "user",
        selectionSeq: (state.selectionSeq ?? 0) + 1,
      };

    case "REMOVE_PENDING_CLOSE": {
      if (action.tabIds.length === 0) return state;
      const remove = new Set(action.tabIds);
      const next = state.pendingCloses.filter((id) => !remove.has(id));
      return next.length === state.pendingCloses.length
        ? state
        : { ...state, pendingCloses: next };
    }

    case "SET_FOCUSED_TAB":
      // Ignore focus updates for unknown tabs while state merge is in flight.
      // The daemon echoes our own selection back; an unchanged focus keeps the state for every subscriber.
      if ((action.tabId && !state.tabs[action.tabId]) || state.focused_tab_id === action.tabId) return state;
      return { ...state, focused_tab_id: action.tabId };

    case "UPDATE_SHELL_STATE": {
      const tab = state.tabs[action.tabId];
      if (!tab) return state;
      const updated = applyShellState(tab, action.ptyId, action.state);
      return updated === tab ? state : { ...state, tabs: { ...state.tabs, [action.tabId]: updated } };
    }
    case "SET_TAB_PTY": {
      const tab = state.tabs[action.tabId];
      if (!tab) return state;
      return {
        ...state,
        tabs: {
          ...state.tabs,
          [action.tabId]: { ...tab, pty_id: action.ptyId, shell_command_state: tab.pty_id === action.ptyId ? tab.shell_command_state : undefined },
        },
      };
    }

    case "SET_TAB_TITLE": {
      const tab = state.tabs[action.tabId];
      if (!tab) return state;
      const levels = [TitleLevel.Default, TitleLevel.Auto, TitleLevel.Agent, TitleLevel.User];
      const newLevel = action.level || TitleLevel.Auto;
      const curLevel = tab.title_level || TitleLevel.Default;
      if (levels.indexOf(newLevel) < levels.indexOf(curLevel)) return state;
      return {
        ...state,
        tabs: {
          ...state.tabs,
          [action.tabId]: {
            ...tab,
            title: action.title,
            title_level: newLevel,
            title_pending_local: true,
          },
        },
      };
    }

    // A newer title since the refused rename wins; only the attempted one is rolled back.
    case "REVERT_TAB_TITLE": {
      const tab = state.tabs[action.tabId];
      if (!tab || tab.title !== action.attempted) return state;
      return {
        ...state,
        tabs: {
          ...state.tabs,
          [action.tabId]: { ...tab, title: action.title, title_level: action.level, title_pending_local: false },
        },
      };
    }

    // A coalesced notification is re-emitted under its existing id; replacing it
    // keeps one row instead of stacking a second copy of the same event.
    case "ADD_NOTIFICATION": {
      const notifications = admitBellNotification(state.notifications, action.notification, "agent_notification");
      if (notifications === state.notifications) return state;
      return {
        ...state,
        notifications,
      };
    }

    case "UPDATE_NOTIFICATION_SUMMARY": {
      const update = (items: Notification[]) => items.map((item) => item.id === action.id
        ? { ...item, title: action.title, body: action.body } : item);
      return { ...state, notifications: update(state.notifications), toasts: update(state.toasts) };
    }

    case "UPSERT_TOAST": {
      const matches = (entry: Notification) => entry.id === action.toast.id
        || (!!action.toast.key && entry.key === action.toast.key);
      const existing = state.toasts.find(matches);
      const toast = existing ? { ...action.toast, id: existing.id } : action.toast;
      const archived = state.notifications.some(matches);
      const toasts = !existing && archived && toast.update_only ? state.toasts : existing
        ? state.toasts.map((entry) => matches(entry) ? toast : entry)
        : capToasts([...state.toasts, toast]);
      const notifications = admitBellNotification(
        state.notifications,
        toast,
        toast.retain_in_notifications ? "agent_notification" : "local_notice",
      );
      return { ...state, toasts, notifications };
    }

    case "UPDATE_NOTIFICATION_ANSWER":
    case "ANSWER_NOTIFICATION": {
      const update: AnswerUpdate = action.type === "ANSWER_NOTIFICATION"
        ? { answered: action.answered, delivered: action.delivered }
        : action.update;
      const withAnswer = (entry: Notification): Notification => entry.id === action.id
        ? updateNotificationAnswer(entry, update) : entry;
      return {
        ...state,
        notifications: state.notifications.map(withAnswer),
        toasts: state.toasts.map(withAnswer),
      };
    }

    case "MARK_READ":
      return {
        ...state,
        notifications: state.notifications.map((n) =>
          n.id === action.id ? { ...n, read: true } : n,
        ),
      };

    case "RESOLVE_NOTIFICATION": {
      const resolve = (notification: Notification): Notification =>
        notification.id === action.id
          ? { ...notification, resolved: true, read: true, actions: [] }
          : notification;
      return {
        ...state,
        notifications: state.notifications.map(resolve),
        toasts: state.toasts.map(resolve),
      };
    }

    case "MARK_ALL_READ":
      return {
        ...state,
        notifications: state.notifications.map((n) => isRemoteNotification(n) || n.read ? n : { ...n, read: true }),
      };

    case "HYDRATE_NOTIFICATIONS": {
      const notifications = new Map(action.notifications.map((notification) => [notification.id, notification]));
      for (const notification of state.notifications) notifications.set(notification.id, notification);
      return { ...state, notificationsLoaded: true, notifications: [...notifications.values()].reduce<Notification[]>((records, notification) => admitBellNotification(records, notification, "agent_notification"), []) };
    }

    case "PRUNE_NOTIFICATIONS": {
      const notifications = pruneBellNotifications(state.notifications, action.now);
      return notifications === state.notifications ? state : { ...state, notifications };
    }

    case "REPLACE_REMOTE_NOTIFICATION_HISTORY": {
      const notifications = state.notifications.filter(row => row.remote_origin?.peerId !== action.peerId);
      const peerRows = action.notifications.filter(row => remoteNotificationRoute(row)?.peerId === action.peerId);
      if (notifications.length === state.notifications.length && peerRows.length === 0) return state;
      const pendingAnswers = new Set(state.notifications.filter(
        row => row.remote_origin?.peerId === action.peerId && row.answer_pending,
      ).map(row => row.id));
      return {
        ...state,
        notifications: peerRows.reduce((records, row) => {
          const pending = pendingAnswers.has(row.id) && row.answer && !row.answer.delivered && !row.resolved;
          return admitBellNotification(records, pending ? { ...row, answer_pending: true } : row, "agent_notification");
        }, notifications),
      };
    }

    case "DELETE_NOTIFICATION":
      return {
        ...state,
        notifications: state.notifications.filter((n) => n.id !== action.id),
        toasts: state.toasts.filter((n) => n.id !== action.id),
      };

    case "CLEAR_NOTIFICATIONS":
      return {
        ...state,
        notifications: state.notifications.filter(isRemoteNotification),
      };

    case "DISMISS_TOAST":
      return {
        ...state,
        toasts: state.toasts.filter((t) => t.id !== action.id),
      };

    case "SET_AGENT_TYPE": {
      const agentTab = state.tabs[action.tabId];
      if (!agentTab) return state;
      return {
        ...state,
        tabs: {
          ...state.tabs,
          [action.tabId]: { ...agentTab, agent_type: action.agentType },
        },
      };
    }

    case "UPDATE_TAB_STATUS": {
      if (state.tabStatuses[action.tabId] === action.status) return state;
      const next: ExtendedState = {
        ...state,
        tabStatuses: {
          ...state.tabStatuses,
          [action.tabId]: action.status,
        },
      };
      return recordStatusDelta(state, next, { changedTabIds: [action.tabId], sidebar: true });
    }

    case "UPDATE_BOOT_STAGE": {
      const tab = state.tabs[action.tabId];
      if (!tab) return state;
      const launch = action.launchGeneration;
      if (launch) {
        const currentEpoch = tab.lifecycle_epoch;
        const identityMismatch = Boolean((launch.operation_id && tab.lifecycle_operation_id && launch.operation_id !== tab.lifecycle_operation_id)
          || (launch.pty_id && tab.pty_id && launch.pty_id !== tab.pty_id)
          || (launch.binding_nonce && tab.session_binding_nonce && launch.binding_nonce !== tab.session_binding_nonce));
        if (launch.epoch != null && currentEpoch != null) {
          if (launch.epoch < currentEpoch || (launch.epoch === currentEpoch && identityMismatch)) return state;
        } else if (identityMismatch) {
          return state;
        }
      }
      const ready = action.stage === "agent_ready";
      return {
        ...state,
        tabs: {
          ...state.tabs,
          [action.tabId]: {
            ...tab,
            boot_stage: action.stage,
            agent_booting: action.agent_booting ?? tab.agent_booting,
            session_bound: action.session_bound ?? tab.session_bound,
            provisional_launch: action.provisional_launch !== undefined
              ? action.provisional_launch
              : action.stage === "launch_binding_unconfirmed" || action.stage === "launch_deadline_elapsed"
                ? tab.provisional_launch
                : null,
            pty_id: launch?.pty_id ?? tab.pty_id,
            session_binding_nonce: launch?.binding_nonce ?? tab.session_binding_nonce,
            lifecycle_epoch: launch?.epoch ?? tab.lifecycle_epoch,
            lifecycle_operation_id: launch?.operation_id ?? tab.lifecycle_operation_id,
            frozen: ready ? false : tab.frozen,
            slept_at_ms: ready ? null : tab.slept_at_ms,
            boot_failure_reason: STAGES_CARRYING_REASON.has(action.stage)
              ? (action.reason ?? null)
              : null,
          },
        },
      };
    }

    case "RESET_GENERATION":
      return state.generation === 0 ? state : { ...state, generation: 0 };

    default:
      return state;
  }
}
