import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { listen, type UnlistenFn } from "./bridge";
import { peerEventRail } from "./peerEventRail";
import {
  normalizeAppPeerId,
  resolveWorkspaceAppsClient,
  setWorkspaceAppsClientOverride,
} from "./workspaceAppsClient";
import {
  type ActiveAppInstance,
  type AppScope,
  type DropWorkspaceAppFilesResult,
  type ListAppsFilter,
  type OpenWorkspaceAppRequest,
  type RemoteAppFrameRequest,
  type RemoteAppFrameResponse,
  type RevealWorkspaceAppPathResult,
  type SaveWorkspaceAppRequest,
  type SavedWorkspaceApp,
  type WorkspaceAppInspectFramePayload,
  type WorkspaceAppInspectResultPayload,
  type WorkspaceAppStateResponse,
  type WorkspaceAppUpdatedEvent,
  type WorkspaceAppsChangedEvent,
  type WorkspaceAppsClientOverride,
  type WorkspaceAppsListResponse,
  type WorkspaceAppsSnapshot,
} from "./workspaceAppsTypes";

export * from "./workspaceAppsTypes";
export { askWorkspaceApp, createWorkspaceAppsClient, normalizeAppPeerId } from "./workspaceAppsClient";
export {
  dockWorkspaceApp,
  focusWorkspaceApp,
  submitWorkspaceAppPlacementResult,
  subscribeWorkspaceAppPlacement,
  undockWorkspaceApp,
  updateWorkspaceAppPlacementHost,
} from "./workspaceAppsPlacement";
export {
  applyWorkspaceAppOrder,
  mergeAppOrder,
  reorderApps,
  useWorkspaceAppsOrder,
  workspaceAppsOrderStore,
} from "./workspaceAppsOrder";
export {
  borrowedSlugsForScope,
  buildScopedAppItems,
  canRemoveAppFromScope,
  filterAppsForSidebarScope,
  findRunningInstanceInScope,
  isBundledInScope,
  isHomeAppScope,
  matchesSavedScope,
  resolveSidebarAppRowState,
  scopeAgentTabIds,
  shouldBreatheDot,
  SIDEBAR_APPS_AUTO_EXPAND_MAX_ITEMS,
  sidebarAppRowAriaLabel,
  sidebarAppsGroupSummary,
  sidebarScopeRemoveLabel,
  type ScopeAgentTabLike,
  type ScopedAppRowItem,
  type SidebarAppRowState,
} from "./workspaceAppsSidebarModel";
export {
  startingAppKey,
  useWorkspaceAppsPending,
  workspaceAppsPendingStore,
} from "./workspaceAppsPending";
export {
  activeAppMatchesScope,
  appScopeKey,
  appsIndicator,
  filterAppsByScope,
  parseAppAlreadyRunningError,
  partitionWorkspaceAppsByController,
  resolveAppScope,
  sameAppScope,
  savedAppMatchesScope,
  slugifyAppTitle,
  type PartitionedWorkspaceApps,
} from "./workspaceAppsScope";
export {
  appSelectionLeftBehind,
  resolveAppPeerKey,
  useWorkspaceAppsSelection,
  workspaceAppsSelectionStore,
  type WorkspaceAppActivationEvent,
} from "./workspaceAppsSelection";
import { workspaceAppsOrderStore } from "./workspaceAppsOrder";
import { workspaceAppsPendingStore } from "./workspaceAppsPending";
import { filterAppsByScope, sameAppScope } from "./workspaceAppsScope";
import {
  currentAppPeerKey,
  resolveAppPeerKey,
  workspaceAppsSelectionStore,
} from "./workspaceAppsSelection";
import { findStaleSurfaceAppIds, hasUnlistedSurfaceTab } from "./workspaceAppsSidebarModel";

const GLOBAL_ENTRY_ID = "__all__";

const EMPTY_SNAPSHOT: WorkspaceAppsSnapshot = {
  active: [],
  saved: [],
  loading: false,
  loaded: false,
  error: null,
};

const cachedLocalOrigins = new Map<string, string>();
const localOriginsInFlight = new Map<string, Promise<string>>();

export function __setWorkspaceAppsClientForTest(override: WorkspaceAppsClientOverride | null): void {
  setWorkspaceAppsClientOverride(override);
  cachedLocalOrigins.clear();
  localOriginsInFlight.clear();
}

function remoteAppKey(peerId: string, appId: string): string {
  return `${peerId}\u0000${appId}`;
}

let meshOriginInvalidation: Promise<UnlistenFn | null> | null = null;

/** Pairing changes can move remote-app sites (re-pair, eviction); forget every cached origin. */
function watchMeshForOriginChanges(): void {
  if (meshOriginInvalidation) return;
  meshOriginInvalidation = listen("mesh-state-changed", () => invalidateLocalWorkspaceAppOrigins()).catch(
    () => null,
  );
}

/** Forgets cached remote-app origins (all, or one peer's), e.g. after a frame failed to load. */
export function invalidateLocalWorkspaceAppOrigins(peerId?: string): void {
  if (!peerId) {
    cachedLocalOrigins.clear();
    return;
  }
  const prefix = remoteAppKey(peerId, "");
  for (const key of [...cachedLocalOrigins.keys()]) {
    if (key.startsWith(prefix)) cachedLocalOrigins.delete(key);
  }
}

/** Last known local origin of a remote (Mesh) app: a first-paint hint only, never authoritative. */
export function peekLocalWorkspaceAppOrigin(peerId: string, appId: string): string | null {
  return cachedLocalOrigins.get(remoteAppKey(peerId, appId)) ?? null;
}

/**
 * Asks the daemon for the remote app's current local origin on every call (cheap; it refreshes
 * the site's recency). With `frameId` the site stays up until {@link releaseLocalWorkspaceAppOrigin}.
 */
export function getLocalWorkspaceAppOrigin(peerId: string, appId: string, frameId?: string): Promise<string> {
  watchMeshForOriginChanges();
  const key = remoteAppKey(peerId, appId);
  const flightKey = frameId ? `${key}|frame:${frameId}` : key;
  const inFlight = localOriginsInFlight.get(flightKey);
  if (inFlight) return inFlight;
  const epoch = storeEpoch;
  const pending = resolveWorkspaceAppsClient()
    .localOrigin(peerId, appId, frameId)
    .then((origin) => {
      const normalized = origin.replace(/\/+$/, "");
      if (epoch === storeEpoch) cachedLocalOrigins.set(key, normalized);
      return normalized;
    })
    .catch((err: unknown) => {
      cachedLocalOrigins.delete(key);
      throw err;
    })
    .finally(() => {
      if (localOriginsInFlight.get(flightKey) === pending) localOriginsInFlight.delete(flightKey);
    });
  localOriginsInFlight.set(flightKey, pending);
  return pending;
}

let remoteFrameSeq = 0;

/** A fresh id for one showing of a remote app; a new id per showing keeps a late release from dropping a new hold. */
export function nextRemoteFrameId(): string {
  remoteFrameSeq += 1;
  return `frame_${Date.now().toString(36)}_${remoteFrameSeq}`;
}

/** The frame no longer shows the remote app; the daemon may retire its site again. */
export function releaseLocalWorkspaceAppOrigin(peerId: string, appId: string, frameId: string): void {
  void resolveWorkspaceAppsClient()
    .releaseLocalOrigin?.(peerId, appId, frameId)
    .catch(() => undefined);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

interface WorkspaceStoreEntry {
  peerKey: string;
  explicitPeerId: string | null;
  entryId: string;
  snapshot: WorkspaceAppsSnapshot;
  listeners: Set<() => void>;
  inFlight: Promise<void> | null;
  needsRefresh: boolean;
  generation: number;
}

const entries = new Map<string, WorkspaceStoreEntry>();
const peerRailSubscriptions = new Map<string, { count: number; stop: () => void }>();
let localSubscribers = 0;
let eventUnlisten: UnlistenFn | null = null;
let updatedEventUnlisten: UnlistenFn | null = null;
let resyncUnlisten: (() => void) | null = null;
let eventListenPending = false;
let updatedEventListenPending = false;
let storeEpoch = 0;

function currentPeerKey(): string {
  return currentAppPeerKey();
}

function entryKey(entryId: string, peerKey = currentPeerKey()): string {
  return `${peerKey}:${entryId}`;
}

function getOrCreateEntry(
  entryId: string,
  peerKey = currentPeerKey(),
  explicitPeerId: string | null = null,
): WorkspaceStoreEntry {
  const key = entryKey(entryId, peerKey);
  let entry = entries.get(key);
  if (!entry) {
    entry = {
      peerKey,
      explicitPeerId,
      entryId,
      snapshot: EMPTY_SNAPSHOT,
      listeners: new Set(),
      inFlight: null,
      needsRefresh: false,
      generation: 0,
    };
    entries.set(key, entry);
  }
  return entry;
}

function updateEntry(
  entryId: string,
  next: WorkspaceAppsSnapshot,
  peerKey = currentPeerKey(),
  explicitPeerId: string | null = null,
): void {
  const entry = getOrCreateEntry(entryId, peerKey, explicitPeerId);
  entry.snapshot = next;
  for (const listener of entry.listeners) listener();
}

function reconcileSelectionAfterList(
  entryId: string,
  active: readonly ActiveAppInstance[],
  peerKey: string,
): void {
  const current = workspaceAppsSelectionStore.get();
  if (!current.activeAppId) return;
  if (resolveAppPeerKey(current.activeAppPeerId) !== peerKey) return;
  if (entryId === GLOBAL_ENTRY_ID || current.activeAppWorkspaceId === entryId) {
    if (!active.some((app) => app.app_id === current.activeAppId)) {
      workspaceAppsSelectionStore.closeApp(current.activeAppId, current.activeAppPeerId);
    }
  }
}

function refreshSubscribedEntriesForPeer(peerKey: string, explicitPeerId: string | null): void {
  for (const entry of entries.values()) {
    if (entry.peerKey === peerKey && entry.listeners.size > 0) {
      void refreshEntry(entry.entryId, explicitPeerId);
    }
  }
}

function acquirePeerRailSubscription(peerId: string): void {
  const existing = peerRailSubscriptions.get(peerId);
  if (existing) {
    existing.count += 1;
    return;
  }
  const epoch = storeEpoch;
  const stop = peerEventRail.observe(peerId, (event) => {
    if (epoch !== storeEpoch) return;
    if (event.type === "reconcile") {
      refreshSubscribedEntriesForPeer(peerId, peerId);
      return;
    }
    if (event.type === "workspace-apps-changed") {
      const workspaceId = event.data?.workspace_id;
      if (entries.has(entryKey(GLOBAL_ENTRY_ID, peerId))) {
        void refreshEntry(GLOBAL_ENTRY_ID, peerId);
      }
      if (workspaceId) {
        if (entries.has(entryKey(workspaceId, peerId))) void refreshEntry(workspaceId, peerId);
        return;
      }
      refreshSubscribedEntriesForPeer(peerId, peerId);
      return;
    }
    if (event.type === "workspace-app-updated") {
      const instance = event.data?.instance;
      if (instance && typeof instance.app_id === "string") {
        upsertActiveInCache(instance, peerId);
      }
    }
  });
  peerRailSubscriptions.set(peerId, { count: 1, stop });
}

function releasePeerRailSubscription(peerId: string): void {
  const existing = peerRailSubscriptions.get(peerId);
  if (!existing) return;
  existing.count -= 1;
  if (existing.count <= 0) {
    peerRailSubscriptions.delete(peerId);
    existing.stop();
  }
}

function ensureChangedSubscription(): void {
  if (!resyncUnlisten && localSubscribers > 0 && typeof window !== "undefined") {
    const onRefresh = () => {
      refreshSubscribedEntriesForPeer(currentPeerKey(), null);
    };
    window.addEventListener("codeterm-refresh-mux-state", onRefresh);
    resyncUnlisten = () => window.removeEventListener("codeterm-refresh-mux-state", onRefresh);
  }
  if (localSubscribers <= 0) return;
  const epoch = storeEpoch;
  if (!eventUnlisten && !eventListenPending) {
    eventListenPending = true;
    void listen<WorkspaceAppsChangedEvent>("workspace-apps-changed", (event) => {
      if (epoch !== storeEpoch) return;
      const activePeer = currentPeerKey();
      const workspaceId = event.payload?.workspace_id;
      if (entries.has(entryKey(GLOBAL_ENTRY_ID, activePeer))) {
        void refreshEntry(GLOBAL_ENTRY_ID);
      }
      if (workspaceId) {
        if (entries.has(entryKey(workspaceId, activePeer))) void refreshEntry(workspaceId);
        return;
      }
      refreshSubscribedEntriesForPeer(activePeer, null);
    })
      .then((unlisten) => {
        eventListenPending = false;
        if (epoch !== storeEpoch || localSubscribers <= 0) {
          unlisten();
          return;
        }
        eventUnlisten = unlisten;
      })
      .catch(() => {
        eventListenPending = false;
      });
  }
  if (!updatedEventUnlisten && !updatedEventListenPending) {
    updatedEventListenPending = true;
    void listen<WorkspaceAppUpdatedEvent>("workspace-app-updated", (event) => {
      if (epoch !== storeEpoch) return;
      const instance = event.payload?.instance;
      if (instance && typeof instance.app_id === "string") {
        upsertActiveInCache(instance);
      }
    })
      .then((unlisten) => {
        updatedEventListenPending = false;
        if (epoch !== storeEpoch || localSubscribers <= 0) {
          unlisten();
          return;
        }
        updatedEventUnlisten = unlisten;
      })
      .catch(() => {
        updatedEventListenPending = false;
      });
  }
}

function releaseChangedSubscriptionIfUnused(): void {
  if (localSubscribers > 0) return;
  if (eventUnlisten) {
    eventUnlisten();
    eventUnlisten = null;
  }
  if (updatedEventUnlisten) {
    updatedEventUnlisten();
    updatedEventUnlisten = null;
  }
  if (resyncUnlisten) {
    resyncUnlisten();
    resyncUnlisten = null;
  }
}

async function refreshEntry(entryId: string, peerId?: string | null): Promise<void> {
  const explicitPeerId = normalizeAppPeerId(peerId);
  const peerKey = explicitPeerId ?? currentPeerKey();
  const entry = getOrCreateEntry(entryId, peerKey, explicitPeerId);
  if (entry.inFlight) {
    entry.needsRefresh = true;
    return entry.inFlight;
  }
  const epoch = storeEpoch;
  const generation = ++entry.generation;
  entry.needsRefresh = false;
  updateEntry(entryId, { ...entry.snapshot, loading: true, error: null }, peerKey, explicitPeerId);
  const isCurrentTarget = () =>
    epoch === storeEpoch &&
    entry.generation === generation &&
    (explicitPeerId !== null || currentPeerKey() === peerKey);
  const task = Promise.resolve()
    .then(() => resolveWorkspaceAppsClient(explicitPeerId).list(entryId === GLOBAL_ENTRY_ID ? undefined : entryId))
    .then((response) => {
      if (!isCurrentTarget()) return;
      const active = Array.isArray(response?.active) ? response.active : [];
      const saved = Array.isArray(response?.saved) ? response.saved : [];
      updateEntry(entryId, {
        active,
        saved,
        loading: false,
        loaded: true,
        error: null,
      }, peerKey, explicitPeerId);
      reconcileSelectionAfterList(entryId, active, peerKey);
    })
    .catch((error: unknown) => {
      if (!isCurrentTarget()) return;
      updateEntry(entryId, {
        ...entry.snapshot,
        loading: false,
        loaded: true,
        error: errorMessage(error),
      }, peerKey, explicitPeerId);
    })
    .finally(() => {
      if (entry.inFlight === task) {
        entry.inFlight = null;
        const stillValid = epoch === storeEpoch && (explicitPeerId !== null || currentPeerKey() === peerKey);
        if (entry.needsRefresh && stillValid) {
          entry.needsRefresh = false;
          void refreshEntry(entryId, explicitPeerId);
        }
      }
    });
  entry.inFlight = task;
  return task;
}

export function refreshAllApps(peerId?: string | null): Promise<void> {
  return refreshEntry(GLOBAL_ENTRY_ID, peerId);
}

export function refreshWorkspaceApps(workspaceId: string, peerId?: string | null): Promise<void> {
  return refreshEntry(workspaceId, peerId);
}

/**
 * A cache edit outdates a list() already in flight: that response predates the edit, so it is
 * dropped and fetched again instead of landing as a loaded feed without the edited app.
 */
function supersedeInFlight(entry: WorkspaceStoreEntry): void {
  if (!entry.inFlight) return;
  entry.generation += 1;
  entry.needsRefresh = true;
}

function upsertActiveIntoEntry(
  entryId: string,
  instance: ActiveAppInstance,
  peerKey: string,
  explicitPeerId: string | null,
): void {
  const entry = entries.get(entryKey(entryId, peerKey));
  if (!entry) return;
  supersedeInFlight(entry);
  const exists = entry.snapshot.active.some((item) => item.app_id === instance.app_id);
  const active = exists
    ? entry.snapshot.active.map((item) => (item.app_id === instance.app_id ? instance : item))
    : [...entry.snapshot.active, instance];
  updateEntry(entryId, {
    ...entry.snapshot,
    active,
    loaded: true,
    error: null,
  }, peerKey, explicitPeerId);
}

function upsertActiveInCache(instance: ActiveAppInstance, peerId?: string | null): void {
  const explicitPeerId = normalizeAppPeerId(peerId);
  const peerKey = explicitPeerId ?? currentPeerKey();
  upsertActiveIntoEntry(GLOBAL_ENTRY_ID, instance, peerKey, explicitPeerId);
  if (instance.workspace_id) upsertActiveIntoEntry(instance.workspace_id, instance, peerKey, explicitPeerId);
  for (const entry of entries.values()) {
    if (
      entry.peerKey === peerKey &&
      entry.entryId !== GLOBAL_ENTRY_ID &&
      entry.entryId !== instance.workspace_id &&
      entry.snapshot.active.some((item) => item.app_id === instance.app_id)
    ) {
      supersedeInFlight(entry);
      updateEntry(
        entry.entryId,
        {
          ...entry.snapshot,
          active: entry.snapshot.active.filter((item) => item.app_id !== instance.app_id),
          error: null,
        },
        peerKey,
        explicitPeerId,
      );
    }
  }
}

function removeActiveFromCache(appId: string, peerId?: string | null): string[] {
  const explicitPeerId = normalizeAppPeerId(peerId);
  const targetPeer = explicitPeerId ?? currentPeerKey();
  const touched: string[] = [];
  for (const entry of entries.values()) {
    if (entry.peerKey === targetPeer && entry.snapshot.active.some((item) => item.app_id === appId)) {
      supersedeInFlight(entry);
      const active = entry.snapshot.active.filter((item) => item.app_id !== appId);
      updateEntry(entry.entryId, { ...entry.snapshot, active, error: null }, targetPeer, explicitPeerId);
      touched.push(entry.entryId);
    }
  }
  return touched;
}

export function reconcileSurfaceAppsWithTabs(liveTabIds: ReadonlySet<string>, liveSurfaceTabIds?: ReadonlySet<string>): void {
  const peerKey = currentPeerKey();
  const staleIds = new Set<string>();
  for (const entry of entries.values()) if (entry.peerKey === peerKey) for (const id of findStaleSurfaceAppIds(entry.snapshot.active, liveTabIds)) staleIds.add(id);
  for (const id of staleIds) { removeActiveFromCache(id); workspaceAppsSelectionStore.closeApp(id, null); }
  const globalEntry = entries.get(entryKey(GLOBAL_ENTRY_ID, peerKey));
  if (staleIds.size > 0 || (liveSurfaceTabIds && globalEntry?.snapshot.loaded && hasUnlistedSurfaceTab(globalEntry.snapshot.active, liveSurfaceTabIds))) refreshSubscribedEntriesForPeer(peerKey, null);
}

function refreshTouchedEntries(workspaceId?: string | null, peerId?: string | null): void {
  const explicitPeerId = normalizeAppPeerId(peerId);
  const targetPeer = explicitPeerId ?? currentPeerKey();
  if (entries.has(entryKey(GLOBAL_ENTRY_ID, targetPeer))) void refreshEntry(GLOBAL_ENTRY_ID, explicitPeerId);
  if (workspaceId && entries.has(entryKey(workspaceId, targetPeer))) void refreshEntry(workspaceId, explicitPeerId);
}

export function listWorkspaceApps(
  filter?: string | ListAppsFilter,
  peerId?: string | null,
): Promise<WorkspaceAppsListResponse> {
  return resolveWorkspaceAppsClient(peerId).list(filter);
}

export async function openWorkspaceApp(
  req: OpenWorkspaceAppRequest,
  peerId?: string | null,
): Promise<ActiveAppInstance> {
  const instance = await resolveWorkspaceAppsClient(peerId).open(req);
  upsertActiveInCache(instance, peerId);
  refreshTouchedEntries(instance.workspace_id, peerId);
  return instance;
}

export async function launchWorkspaceApp(
  slug: string,
  scope: AppScope,
  workspaceId?: string,
  peerId?: string | null,
): Promise<ActiveAppInstance> {
  const instance = await resolveWorkspaceAppsClient(peerId).launch(slug, scope, workspaceId);
  upsertActiveInCache(instance, peerId);
  refreshTouchedEntries(workspaceId ?? instance.workspace_id, peerId);
  return instance;
}

function patchSavedScopeInCache(
  slug: string,
  scope: AppScope,
  mode: "install" | "uninstall",
  updated: SavedWorkspaceApp | void,
  peerId?: string | null,
): void {
  const explicitPeerId = normalizeAppPeerId(peerId);
  const targetPeer = explicitPeerId ?? currentPeerKey();
  for (const entry of entries.values()) {
    if (entry.peerKey !== targetPeer) continue;
    let changed = false;
    const saved = entry.snapshot.saved.map((item) => {
      if (item.slug !== slug) return item;
      changed = true;
      if (updated) return updated;
      const currentScopes = Array.isArray(item.installed_scopes)
        ? item.installed_scopes
        : item.scope
          ? [item.scope]
          : [];
      const nextScopes =
        mode === "install"
          ? currentScopes.some((s) => sameAppScope(s, scope))
            ? currentScopes
            : [...currentScopes, scope]
          : currentScopes.filter((s) => !sameAppScope(s, scope));
      return {
        ...item,
        installed_scopes: nextScopes,
        scope: mode === "uninstall" && sameAppScope(item.scope, scope) ? undefined : item.scope,
      };
    });
    if (changed) {
      updateEntry(entry.entryId, { ...entry.snapshot, saved, error: null }, targetPeer, explicitPeerId);
    }
  }
}

export function peekAllActiveApps(peerId?: string | null): readonly ActiveAppInstance[] {
  const explicitPeerId = normalizeAppPeerId(peerId);
  const peerKey = explicitPeerId ?? currentPeerKey();
  return entries.get(entryKey(GLOBAL_ENTRY_ID, peerKey))?.snapshot.active ?? [];
}

export function upsertActiveWorkspaceApp(instance: ActiveAppInstance, peerId?: string | null): void {
  upsertActiveInCache(instance, peerId);
}

export async function installWorkspaceApp(
  slug: string,
  scope: AppScope,
  peerId?: string | null,
): Promise<SavedWorkspaceApp | void> {
  const updated = await resolveWorkspaceAppsClient(peerId).install(slug, scope);
  patchSavedScopeInCache(slug, scope, "install", updated, peerId);
  refreshTouchedEntries(undefined, peerId);
  return updated;
}

export async function installOfficialChannelApp(
  slug: string,
  options?: { acceptConsent?: boolean; scope?: AppScope },
  peerId?: string | null,
): Promise<SavedWorkspaceApp | void> {
  const updated = await resolveWorkspaceAppsClient(peerId).install(slug, options?.scope, {
    acceptConsent: options?.acceptConsent,
  });
  refreshTouchedEntries(undefined, peerId);
  return updated;
}

export async function uninstallWorkspaceApp(
  slug: string,
  scope: AppScope,
  peerId?: string | null,
): Promise<SavedWorkspaceApp | void> {
  const updated = await resolveWorkspaceAppsClient(peerId).uninstall(slug, scope);
  patchSavedScopeInCache(slug, scope, "uninstall", updated, peerId);
  refreshTouchedEntries(undefined, peerId);
  return updated;
}

export async function saveWorkspaceApp(
  appId: string,
  req?: SaveWorkspaceAppRequest,
  peerId?: string | null,
): Promise<ActiveAppInstance> {
  const instance = await resolveWorkspaceAppsClient(peerId).save(appId, req);
  upsertActiveInCache(instance, peerId);
  refreshTouchedEntries(instance.workspace_id, peerId);
  return instance;
}

export async function bindWorkspaceApp(
  appId: string,
  controllerTabId: string | null,
  scope?: AppScope,
  peerId?: string | null,
): Promise<ActiveAppInstance> {
  const targetPeer = resolveAppPeerKey(peerId);
  const nextScope: AppScope | undefined = scope ?? (controllerTabId ? { kind: "tab", tab_id: controllerTabId } : undefined);
  let previous: ActiveAppInstance | null = null;
  for (const entry of entries.values()) {
    if (entry.peerKey !== targetPeer) continue;
    const match = entry.snapshot.active.find((item) => item.app_id === appId);
    if (match) {
      previous = match;
      upsertActiveInCache({
        ...match,
        controller_tab_id: controllerTabId,
        controller_tab_title: controllerTabId ? match.controller_tab_title : null,
        scope: nextScope ?? match.scope,
      }, peerId);
      break;
    }
  }
  try {
    const instance = await resolveWorkspaceAppsClient(peerId).bind(appId, controllerTabId, scope);
    upsertActiveInCache(instance, peerId);
    refreshTouchedEntries(instance.workspace_id, peerId);
    return instance;
  } catch (error) {
    if (previous) upsertActiveInCache(previous, peerId);
    throw error;
  }
}

export async function setWorkspaceAppHandles(
  appId: string,
  openHandles: string[],
  peerId?: string | null,
): Promise<ActiveAppInstance> {
  const instance = await resolveWorkspaceAppsClient(peerId).setHandles(appId, openHandles);
  upsertActiveInCache(instance, peerId);
  refreshTouchedEntries(instance.workspace_id, peerId);
  return instance;
}

export function postWorkspaceAppMessage(
  appId: string,
  payload: unknown,
  handle?: string,
  peerId?: string | null,
): Promise<void> {
  return resolveWorkspaceAppsClient(peerId).post(appId, payload, handle);
}

export function setWorkspaceAppState(
  appId: string,
  state: unknown,
  peerId?: string | null,
): Promise<void> {
  return resolveWorkspaceAppsClient(peerId).setState(appId, state);
}

export function getWorkspaceAppState(
  appId: string,
  peerId?: string | null,
): Promise<WorkspaceAppStateResponse> {
  return resolveWorkspaceAppsClient(peerId).getState(appId);
}

export async function reloadWorkspaceApp(
  appId: string,
  peerId?: string | null,
): Promise<ActiveAppInstance> {
  const instance = await resolveWorkspaceAppsClient(peerId).reload(appId);
  upsertActiveInCache(instance, peerId);
  refreshTouchedEntries(instance.workspace_id, peerId);
  return instance;
}

export async function closeWorkspaceApp(
  appId: string,
  peerId?: string | null,
): Promise<void> {
  await resolveWorkspaceAppsClient(peerId).close(appId);
  const touched = removeActiveFromCache(appId, peerId);
  workspaceAppsSelectionStore.forgetAppPeer(appId, peerId);
  workspaceAppsSelectionStore.closeApp(appId, peerId);
  for (const id of touched) void refreshEntry(id, peerId);
}

export async function deleteSavedWorkspaceApp(
  slug: string,
  workspaceId?: string,
  peerId?: string | null,
): Promise<void> {
  await resolveWorkspaceAppsClient(peerId).deleteSaved(slug);
  const explicitPeerId = normalizeAppPeerId(peerId);
  const targetPeer = explicitPeerId ?? currentPeerKey();
  for (const entry of entries.values()) {
    if (entry.peerKey !== targetPeer) continue;
    if (entry.snapshot.saved.some((item) => item.slug === slug)) {
      updateEntry(entry.entryId, {
        ...entry.snapshot,
        saved: entry.snapshot.saved.filter((item) => item.slug !== slug),
        error: null,
      }, targetPeer, explicitPeerId);
    }
  }
  refreshTouchedEntries(workspaceId, peerId);
}

export function __seedAllAppsForTest(data: WorkspaceAppsListResponse, peerId?: string | null): void {
  const explicitPeerId = normalizeAppPeerId(peerId);
  const peerKey = explicitPeerId ?? currentPeerKey();
  const entry = getOrCreateEntry(GLOBAL_ENTRY_ID, peerKey, explicitPeerId);
  entry.generation += 1;
  entry.inFlight = null;
  updateEntry(GLOBAL_ENTRY_ID, {
    active: data.active,
    saved: data.saved,
    loading: false,
    loaded: true,
    error: null,
  }, peerKey, explicitPeerId);
}

export function __seedWorkspaceAppsForTest(
  workspaceId: string,
  data: WorkspaceAppsListResponse,
  peerId?: string | null,
): void {
  const explicitPeerId = normalizeAppPeerId(peerId);
  const peerKey = explicitPeerId ?? currentPeerKey();
  const entry = getOrCreateEntry(workspaceId, peerKey, explicitPeerId);
  entry.generation += 1;
  entry.inFlight = null;
  updateEntry(workspaceId, {
    active: data.active,
    saved: data.saved,
    loading: false,
    loaded: true,
    error: null,
  }, peerKey, explicitPeerId);
}

export function __readWorkspaceAppsForTest(workspaceId: string): WorkspaceAppsSnapshot {
  return readEntrySnapshot(workspaceId, currentPeerKey(), true);
}

export function __resetWorkspaceAppsStoreForTest(): void {
  storeEpoch += 1;
  setWorkspaceAppsClientOverride(null);
  cachedLocalOrigins.clear();
  localOriginsInFlight.clear();
  entries.clear();
  for (const sub of peerRailSubscriptions.values()) sub.stop();
  peerRailSubscriptions.clear();
  localSubscribers = 0;
  eventListenPending = false;
  updatedEventListenPending = false;
  if (eventUnlisten) {
    eventUnlisten();
    eventUnlisten = null;
  }
  if (updatedEventUnlisten) {
    updatedEventUnlisten();
    updatedEventUnlisten = null;
  }
  if (resyncUnlisten) {
    resyncUnlisten();
    resyncUnlisten = null;
  }
  workspaceAppsSelectionStore.resetForTest();
  workspaceAppsOrderStore.reset();
  workspaceAppsPendingStore.reset();
}

function subscribeEntry(
  entryId: string | null | undefined,
  peerKey: string,
  explicitPeerId: string | null,
  enabled: boolean,
  listener: () => void,
): () => void {
  if (!entryId || !enabled) return () => {};
  const entry = getOrCreateEntry(entryId, peerKey, explicitPeerId);
  entry.listeners.add(listener);
  if (explicitPeerId) {
    acquirePeerRailSubscription(explicitPeerId);
  } else {
    localSubscribers += 1;
    ensureChangedSubscription();
  }
  return () => {
    entry.listeners.delete(listener);
    if (explicitPeerId) {
      releasePeerRailSubscription(explicitPeerId);
    } else {
      localSubscribers = Math.max(0, localSubscribers - 1);
      releaseChangedSubscriptionIfUnused();
    }
  };
}

function readEntrySnapshot(
  entryId: string | null | undefined,
  peerKey: string,
  enabled: boolean,
): WorkspaceAppsSnapshot {
  if (!entryId || !enabled) return EMPTY_SNAPSHOT;
  return entries.get(entryKey(entryId, peerKey))?.snapshot ?? EMPTY_SNAPSHOT;
}

/** The all-apps snapshot outside React, for chat cards, of this machine or a paired one; the first subscriber loads it. */
export function subscribeAllAppsSnapshot(listener: () => void, peerId?: string | null): () => void {
  const explicitPeerId = normalizeAppPeerId(peerId);
  const peerKey = explicitPeerId ?? currentPeerKey();
  const stop = subscribeEntry(GLOBAL_ENTRY_ID, peerKey, explicitPeerId, true, listener);
  const entry = entries.get(entryKey(GLOBAL_ENTRY_ID, peerKey));
  if (!entry || (!entry.snapshot.loaded && !entry.inFlight)) void refreshAllApps(explicitPeerId);
  return stop;
}

export function readAllAppsSnapshot(peerId?: string | null): WorkspaceAppsSnapshot {
  return readEntrySnapshot(GLOBAL_ENTRY_ID, normalizeAppPeerId(peerId) ?? currentPeerKey(), true);
}

export function useAllApps(enabled = true, peerId?: string | null) {
  const explicitPeerId = normalizeAppPeerId(peerId);
  const peerKey = explicitPeerId ?? currentPeerKey();
  const subscribe = useCallback(
    (listener: () => void) => subscribeEntry(GLOBAL_ENTRY_ID, peerKey, explicitPeerId, enabled, listener),
    [peerKey, explicitPeerId, enabled],
  );
  const getSnapshot = useCallback(
    () => readEntrySnapshot(GLOBAL_ENTRY_ID, peerKey, enabled),
    [peerKey, enabled],
  );
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_SNAPSHOT);

  useEffect(() => {
    if (!enabled) return;
    const entry = entries.get(entryKey(GLOBAL_ENTRY_ID, peerKey));
    if (!entry || (!entry.snapshot.loaded && !entry.inFlight)) {
      void refreshAllApps(explicitPeerId);
    }
  }, [peerKey, explicitPeerId, enabled]);

  return {
    ...snapshot,
    refresh: () => refreshAllApps(explicitPeerId),
    launch: (slug: string, scope: AppScope, workspaceId?: string) =>
      launchWorkspaceApp(slug, scope, workspaceId, explicitPeerId),
    install: (slug: string, scope: AppScope) => installWorkspaceApp(slug, scope, explicitPeerId),
    uninstall: (slug: string, scope: AppScope) => uninstallWorkspaceApp(slug, scope, explicitPeerId),
    save: (appId: string, req?: SaveWorkspaceAppRequest) => saveWorkspaceApp(appId, req, explicitPeerId),
    bind: (appId: string, controllerTabId: string | null, scope?: AppScope) =>
      bindWorkspaceApp(appId, controllerTabId, scope, explicitPeerId),
    reload: (appId: string) => reloadWorkspaceApp(appId, explicitPeerId),
    close: (appId: string) => closeWorkspaceApp(appId, explicitPeerId),
    deleteSaved: (slug: string, workspaceId?: string) =>
      deleteSavedWorkspaceApp(slug, workspaceId, explicitPeerId),
  };
}

function useScopedApps(scope: AppScope | null, enabled: boolean, peerId?: string | null) {
  const explicitPeerId = normalizeAppPeerId(peerId);
  const all = useAllApps(enabled && scope !== null, explicitPeerId);
  const filtered = useMemo(
    () => (scope ? filterAppsByScope(all.active, all.saved, scope) : { active: [], saved: [] }),
    [all.active, all.saved, scope],
  );
  return {
    ...all,
    active: filtered.active,
    saved: filtered.saved,
    launch: (slug: string, workspaceId?: string) =>
      scope
        ? launchWorkspaceApp(slug, scope, workspaceId, explicitPeerId)
        : Promise.reject(new Error("App scope required")),
    install: (slug: string) =>
      scope
        ? installWorkspaceApp(slug, scope, explicitPeerId)
        : Promise.reject(new Error("App scope required")),
    uninstall: (slug: string) =>
      scope
        ? uninstallWorkspaceApp(slug, scope, explicitPeerId)
        : Promise.reject(new Error("App scope required")),
  };
}

const GENERAL_SCOPE: AppScope = { kind: "general" };

export function useTeamApps(teamId: string | null | undefined, enabled = true, peerId?: string | null) {
  const scope = useMemo<AppScope | null>(
    () => (teamId ? { kind: "team", team_id: teamId } : null),
    [teamId],
  );
  return useScopedApps(scope, enabled, peerId);
}

export function useGeneralApps(enabled = true, peerId?: string | null) {
  return useScopedApps(GENERAL_SCOPE, enabled, peerId);
}

export function useTabApps(tabId: string | null | undefined, enabled = true, peerId?: string | null) {
  const scope = useMemo<AppScope | null>(
    () => (tabId ? { kind: "tab", tab_id: tabId } : null),
    [tabId],
  );
  return useScopedApps(scope, enabled, peerId);
}

export function useWorkspaceApps(
  workspaceId: string | null | undefined,
  enabled = true,
  peerId?: string | null,
) {
  const explicitPeerId = normalizeAppPeerId(peerId);
  const peerKey = explicitPeerId ?? currentPeerKey();
  const subscribe = useCallback(
    (listener: () => void) => subscribeEntry(workspaceId, peerKey, explicitPeerId, enabled, listener),
    [workspaceId, peerKey, explicitPeerId, enabled],
  );
  const getSnapshot = useCallback(
    () => readEntrySnapshot(workspaceId, peerKey, enabled),
    [workspaceId, peerKey, enabled],
  );
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_SNAPSHOT);

  useEffect(() => {
    if (!workspaceId || !enabled) return;
    const entry = entries.get(entryKey(workspaceId, peerKey));
    if (!entry || (!entry.snapshot.loaded && !entry.inFlight)) {
      void refreshWorkspaceApps(workspaceId, explicitPeerId);
    }
  }, [workspaceId, peerKey, explicitPeerId, enabled]);

  return {
    ...snapshot,
    refresh: () => (workspaceId ? refreshWorkspaceApps(workspaceId, explicitPeerId) : Promise.resolve()),
    launch: (slug: string, scope: AppScope = GENERAL_SCOPE) =>
      workspaceId
        ? launchWorkspaceApp(slug, scope, workspaceId, explicitPeerId)
        : Promise.reject(new Error("Workspace required")),
    install: (slug: string, scope: AppScope) => installWorkspaceApp(slug, scope, explicitPeerId),
    uninstall: (slug: string, scope: AppScope) => uninstallWorkspaceApp(slug, scope, explicitPeerId),
    save: (appId: string, req?: SaveWorkspaceAppRequest) => saveWorkspaceApp(appId, req, explicitPeerId),
    bind: (appId: string, controllerTabId: string | null, scope?: AppScope) =>
      bindWorkspaceApp(appId, controllerTabId, scope, explicitPeerId),
    reload: (appId: string) => reloadWorkspaceApp(appId, explicitPeerId),
    close: (appId: string) => closeWorkspaceApp(appId, explicitPeerId),
    deleteSaved: (slug: string) => deleteSavedWorkspaceApp(slug, workspaceId ?? undefined, explicitPeerId),
  };
}

export function revealWorkspaceAppPath(
  appId: string,
  path: string,
  peerId?: string | null,
): Promise<RevealWorkspaceAppPathResult> {
  const client = resolveWorkspaceAppsClient(peerId);
  if (!client.revealPath) {
    return Promise.resolve({
      ok: false,
      error: "reveal_unavailable",
      // i18n-ignore: programmatic bridge API error payload returned to app iframe
      message: "Show in folder is unavailable in this environment",
    });
  }
  return client.revealPath(appId, path);
}

export function dropWorkspaceAppFiles(
  appId: string,
  paths: string[],
  options?: { dropId?: string; maxBytes?: number; peerId?: string | null },
): Promise<DropWorkspaceAppFilesResult> {
  const client = resolveWorkspaceAppsClient(options?.peerId);
  if (!client.dropFiles) {
    return Promise.resolve({
      ok: false,
      drop_id: options?.dropId,
      error: "copy_failed",
      // i18n-ignore: programmatic bridge API error payload returned to app iframe
      message: "File drop import is unavailable in this environment",
    });
  }
  return client.dropFiles(appId, paths, {
    dropId: options?.dropId,
    maxBytes: options?.maxBytes,
  });
}

export function updateWorkspaceAppInspectFrame(
  appId: string,
  payload: WorkspaceAppInspectFramePayload,
): Promise<void> {
  const client = resolveWorkspaceAppsClient(null);
  return client.updateInspectFrame ? client.updateInspectFrame(appId, payload) : Promise.resolve();
}

export function submitWorkspaceAppInspectResult(
  appId: string,
  payload: WorkspaceAppInspectResultPayload,
): Promise<void> {
  const client = resolveWorkspaceAppsClient(null);
  return client.submitInspectResult ? client.submitInspectResult(appId, payload) : Promise.resolve();
}

export function requestRemoteWorkspaceAppFrame(
  appId: string,
  req: RemoteAppFrameRequest = {},
): Promise<RemoteAppFrameResponse> {
  const client = resolveWorkspaceAppsClient(null);
  if (!client.requestRemoteFrame) {
    return Promise.reject(new Error("Remote workspace app frames are unavailable in this environment"));
  }
  return client.requestRemoteFrame(appId, req);
}

export function revokeRemoteWorkspaceAppFrame(appId: string, ticket: string): void {
  const client = resolveWorkspaceAppsClient(null);
  if (!client.revokeRemoteFrame || !ticket) return;
  void client.revokeRemoteFrame(appId, ticket).catch(() => undefined);
}
