import { useCallback, useEffect, useSyncExternalStore } from "react";
import { listen, type UnlistenFn } from "./bridge";
import { localJson, relayTarget, WebApiError, webFetch, webJson } from "./webApi";

export type WorkspaceAppSource =
  | { kind: "dir"; path: string; entry?: string }
  | { kind: "url"; url: string };

export interface SavedWorkspaceApp {
  id: string;
  slug: string;
  workspace_id: string;
  title: string;
  description?: string | null;
  icon?: string | null;
  open_handles?: string[];
  source: WorkspaceAppSource;
  protocol_version: number;
  created_at: number;
  updated_at: number;
}

export interface ActiveAppInstance {
  app_id: string;
  slug?: string | null;
  workspace_id: string;
  title: string;
  description?: string | null;
  icon?: string | null;
  open_handles?: string[];
  saved: boolean;
  source: WorkspaceAppSource;
  serve_url: string;
  controller_tab_id: string | null;
  controller_tab_title?: string | null;
  revision: number;
  state?: unknown;
  created_at: number;
}

export interface WorkspaceAppsListResponse {
  active: ActiveAppInstance[];
  saved: SavedWorkspaceApp[];
}

export interface OpenWorkspaceAppRequest {
  workspace_id?: string;
  title: string;
  description?: string;
  icon?: string;
  open_handles?: string[];
  dir?: string;
  url?: string;
  entry?: string;
  slug?: string;
  save?: boolean;
}

export interface SaveWorkspaceAppRequest {
  slug?: string;
  title?: string;
  description?: string;
  open_handles?: string[];
}

export interface WorkspaceAppStateResponse {
  app_id: string;
  state: unknown;
  revision: number;
  controller_tab_id: string | null;
  controller_tab_title?: string | null;
}

export interface AppAlreadyRunningConflict {
  error: "app_already_running";
  app_id: string;
  controller_tab_id: string | null;
  controller_tab_title?: string | null;
}

export interface WorkspaceAppsChangedEvent {
  workspace_id?: string;
}

export interface WorkspaceAppMessageEvent {
  app_id: string;
  workspace_id: string;
  handle?: string | null;
  sender_tab_id?: string | null;
  sender_tab_title?: string | null;
  payload: unknown;
}

export interface AppsIndicator {
  count: number;
  running: number;
}

export interface WorkspaceAppsClient {
  list(workspaceId?: string): Promise<WorkspaceAppsListResponse>;
  open(req: OpenWorkspaceAppRequest): Promise<ActiveAppInstance>;
  launch(workspaceId: string, slug: string): Promise<ActiveAppInstance>;
  save(appId: string, req?: SaveWorkspaceAppRequest): Promise<ActiveAppInstance>;
  bind(appId: string, controllerTabId: string | null): Promise<ActiveAppInstance>;
  setHandles(appId: string, openHandles: string[]): Promise<ActiveAppInstance>;
  post(appId: string, payload: unknown, handle?: string): Promise<void>;
  setState(appId: string, state: unknown): Promise<void>;
  getState(appId: string): Promise<WorkspaceAppStateResponse>;
  reload(appId: string): Promise<ActiveAppInstance>;
  close(appId: string): Promise<void>;
  deleteSaved(workspaceId: string, slug: string): Promise<void>;
  localOrigin(): Promise<string>;
}

export interface WorkspaceAppsSnapshot {
  active: ActiveAppInstance[];
  saved: SavedWorkspaceApp[];
  loading: boolean;
  loaded: boolean;
  error: string | null;
}

export interface WorkspaceAppsSelection {
  appsPanelWorkspaceId: string | null;
  activeAppId: string | null;
  activeAppWorkspaceId: string | null;
}

const EMPTY_SNAPSHOT: WorkspaceAppsSnapshot = {
  active: [],
  saved: [],
  loading: false,
  loaded: false,
  error: null,
};

const EMPTY_SELECTION: WorkspaceAppsSelection = {
  appsPanelWorkspaceId: null,
  activeAppId: null,
  activeAppWorkspaceId: null,
};

async function requestVoid(method: string, path: string, body?: unknown): Promise<void> {
  const res = await webFetch(path, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new WebApiError(res.status, path, text);
  }
}

const defaultClient: WorkspaceAppsClient = {
  list(workspaceId?: string) {
    const query = workspaceId ? `?workspace_id=${encodeURIComponent(workspaceId)}` : "";
    return webJson<WorkspaceAppsListResponse>("GET", `/api/apps${query}`);
  },
  open(req) {
    return webJson<ActiveAppInstance>("POST", "/api/apps/open", req);
  },
  launch(workspaceId, slug) {
    return webJson<ActiveAppInstance>("POST", "/api/apps/launch", { workspace_id: workspaceId, slug });
  },
  save(appId, req = {}) {
    return webJson<ActiveAppInstance>("POST", `/api/apps/${encodeURIComponent(appId)}/save`, req);
  },
  bind(appId, controllerTabId) {
    return webJson<ActiveAppInstance>("POST", `/api/apps/${encodeURIComponent(appId)}/bind`, {
      controller_tab_id: controllerTabId,
    });
  },
  setHandles(appId, openHandles) {
    return webJson<ActiveAppInstance>("POST", `/api/apps/${encodeURIComponent(appId)}/handles`, {
      open_handles: openHandles,
    });
  },
  post(appId, payload, handle) {
    const body = handle === undefined ? { payload } : { payload, handle };
    return requestVoid("POST", `/api/apps/${encodeURIComponent(appId)}/post`, body);
  },
  setState(appId, state) {
    return requestVoid("POST", `/api/apps/${encodeURIComponent(appId)}/state`, { state });
  },
  getState(appId) {
    return webJson<WorkspaceAppStateResponse>("GET", `/api/apps/${encodeURIComponent(appId)}/state`);
  },
  reload(appId) {
    return webJson<ActiveAppInstance>("POST", `/api/apps/${encodeURIComponent(appId)}/reload`, {});
  },
  close(appId) {
    return requestVoid("DELETE", `/api/apps/${encodeURIComponent(appId)}`);
  },
  deleteSaved(workspaceId, slug) {
    return requestVoid(
      "DELETE",
      `/api/apps/saved/${encodeURIComponent(workspaceId)}/${encodeURIComponent(slug)}`,
    );
  },
  async localOrigin() {
    const res = await localJson<{ origin: string }>("GET", "/api/apps/local-origin");
    if (!res || typeof res.origin !== "string" || !res.origin) {
      throw new Error("Local daemon did not return an isolated workspace app origin");
    }
    return res.origin;
  },
};

let clientOverride: Partial<WorkspaceAppsClient> | null = null;
let cachedLocalOrigin: string | null = null;
let localOriginInFlight: Promise<string> | null = null;

function client(): WorkspaceAppsClient {
  return clientOverride ? { ...defaultClient, ...clientOverride } : defaultClient;
}

export function __setWorkspaceAppsClientForTest(override: Partial<WorkspaceAppsClient> | null): void {
  clientOverride = override;
  cachedLocalOrigin = null;
  localOriginInFlight = null;
}

export function peekLocalWorkspaceAppOrigin(): string | null {
  return cachedLocalOrigin;
}

export function getLocalWorkspaceAppOrigin(): Promise<string> {
  if (cachedLocalOrigin) return Promise.resolve(cachedLocalOrigin);
  if (localOriginInFlight) return localOriginInFlight;
  const epoch = storeEpoch;
  const pending = client()
    .localOrigin()
    .then((origin) => {
      const normalized = origin.replace(/\/+$/, "");
      if (epoch === storeEpoch) cachedLocalOrigin = normalized;
      return normalized;
    })
    .finally(() => {
      if (localOriginInFlight === pending) localOriginInFlight = null;
    });
  localOriginInFlight = pending;
  return pending;
}

export function parseAppAlreadyRunningError(error: unknown): AppAlreadyRunningConflict | null {
  if (!error || typeof error !== "object") return null;
  const candidate = error as { status?: unknown; body?: unknown };
  if (candidate.status !== 409 || typeof candidate.body !== "string") return null;
  try {
    const parsed = JSON.parse(candidate.body) as Record<string, unknown>;
    if (parsed.error === "app_already_running" && typeof parsed.app_id === "string") {
      return {
        error: "app_already_running",
        app_id: parsed.app_id,
        controller_tab_id: typeof parsed.controller_tab_id === "string" ? parsed.controller_tab_id : null,
        controller_tab_title: typeof parsed.controller_tab_title === "string" ? parsed.controller_tab_title : null,
      };
    }
  } catch {
    return null;
  }
  return null;
}

export function appsIndicator(
  active: readonly ActiveAppInstance[],
  saved: readonly SavedWorkspaceApp[],
): AppsIndicator {
  const savedSlugs = new Set(saved.map((app) => app.slug));
  const unsavedActive = active.filter((app) => !(app.saved && app.slug && savedSlugs.has(app.slug))).length;
  return {
    count: saved.length + unsavedActive,
    running: active.length,
  };
}

export function appsAccessibleName(apps: AppsIndicator): string {
  if (apps.count === 0) return "Apps";
  return apps.running > 0
    ? `Apps, ${apps.count}, ${apps.running} running`
    : `Apps, ${apps.count}`;
}

export function slugifyAppTitle(title: string): string {
  const normalized = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return normalized || "workspace-app";
}

export interface PartitionedWorkspaceApps {
  ownerApps: ActiveAppInstance[];
  boundByTab: Map<string, ActiveAppInstance[]>;
}

/** Splits active apps into top-level owner/orphaned apps and apps bound to a tab present in this workspace. */
export function partitionWorkspaceAppsByController(
  apps: readonly ActiveAppInstance[],
  workspaceTabIds?: ReadonlySet<string> | readonly string[],
): PartitionedWorkspaceApps {
  const tabSet = workspaceTabIds
    ? workspaceTabIds instanceof Set
      ? workspaceTabIds
      : new Set(workspaceTabIds)
    : null;
  const ownerApps: ActiveAppInstance[] = [];
  const boundByTab = new Map<string, ActiveAppInstance[]>();
  for (const app of apps) {
    const controllerId = app.controller_tab_id;
    if (controllerId && tabSet && tabSet.has(controllerId)) {
      const existing = boundByTab.get(controllerId);
      if (existing) existing.push(app);
      else boundByTab.set(controllerId, [app]);
    } else {
      ownerApps.push(app);
    }
  }
  return { ownerApps, boundByTab };
}

const APP_ORDER_STORAGE_KEY = "codeterm.workspaceAppsOrder.v1";
const MAX_ORDER_WORKSPACES = 40;
const MAX_ORDER_APPS_PER_WORKSPACE = 64;
const EMPTY_APP_ORDER: readonly string[] = [];

let appOrderByWorkspace: Map<string, readonly string[]> | null = null;
const appOrderListeners = new Set<() => void>();

function loadAppOrderMap(): Map<string, readonly string[]> {
  if (appOrderByWorkspace) return appOrderByWorkspace;
  const map = new Map<string, readonly string[]>();
  if (typeof localStorage !== "undefined") {
    try {
      const raw = localStorage.getItem(APP_ORDER_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          let count = 0;
          for (const [workspaceId, ids] of Object.entries(parsed as Record<string, unknown>)) {
            if (count >= MAX_ORDER_WORKSPACES) break;
            if (!Array.isArray(ids)) continue;
            const clean = ids
              .filter((id): id is string => typeof id === "string" && id.length > 0)
              .slice(0, MAX_ORDER_APPS_PER_WORKSPACE);
            if (clean.length > 0) {
              map.set(workspaceId, clean);
              count += 1;
            }
          }
        }
      }
    } catch {
      // Ignore malformed storage entries.
    }
  }
  appOrderByWorkspace = map;
  return map;
}

function persistAppOrderMap(map: Map<string, readonly string[]>): void {
  if (typeof localStorage === "undefined") return;
  try {
    const obj: Record<string, readonly string[]> = {};
    for (const [workspaceId, ids] of map) obj[workspaceId] = ids;
    localStorage.setItem(APP_ORDER_STORAGE_KEY, JSON.stringify(obj));
  } catch {
    // Ignore storage quota / privacy errors.
  }
}

function emitAppOrder(): void {
  for (const listener of appOrderListeners) listener();
}

export function applyWorkspaceAppOrder(
  apps: readonly ActiveAppInstance[],
  order: readonly string[],
): ActiveAppInstance[] {
  if (apps.length <= 1 || order.length === 0) return [...apps];
  const rank = new Map(order.map((id, index) => [id, index]));
  return [...apps].sort((a, b) => {
    const ra = rank.get(a.app_id);
    const rb = rank.get(b.app_id);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return 0;
  });
}

export function mergeAppOrder(
  existingOrder: readonly string[],
  orderedGroupIds: readonly string[],
): string[] {
  const uniqueGroup: string[] = [];
  const seen = new Set<string>();
  for (const id of orderedGroupIds) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    uniqueGroup.push(id);
  }
  const rest = existingOrder.filter((id) => !seen.has(id));
  return [...uniqueGroup, ...rest].slice(0, MAX_ORDER_APPS_PER_WORKSPACE);
}

export const workspaceAppsOrderStore = {
  get(workspaceId: string): readonly string[] {
    return loadAppOrderMap().get(workspaceId) ?? EMPTY_APP_ORDER;
  },
  set(workspaceId: string, orderedAppIds: readonly string[]): void {
    const map = loadAppOrderMap();
    const clean = orderedAppIds.filter((id) => id.length > 0).slice(0, MAX_ORDER_APPS_PER_WORKSPACE);
    map.delete(workspaceId);
    if (clean.length > 0) map.set(workspaceId, clean);
    while (map.size > MAX_ORDER_WORKSPACES) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
    persistAppOrderMap(map);
    emitAppOrder();
  },
  reorder(workspaceId: string, orderedGroupAppIds: readonly string[]): void {
    const existing = this.get(workspaceId);
    this.set(workspaceId, mergeAppOrder(existing, orderedGroupAppIds));
  },
  subscribe(listener: () => void): () => void {
    appOrderListeners.add(listener);
    return () => {
      appOrderListeners.delete(listener);
    };
  },
  reset(): void {
    appOrderByWorkspace = new Map();
    if (typeof localStorage !== "undefined") {
      try {
        localStorage.removeItem(APP_ORDER_STORAGE_KEY);
      } catch {
        // Ignore storage errors in tests.
      }
    }
    emitAppOrder();
  },
};

export function reorderApps(workspaceId: string, orderedAppIds: readonly string[]): void {
  workspaceAppsOrderStore.reorder(workspaceId, orderedAppIds);
}

export function useWorkspaceAppsOrder(workspaceId: string | null | undefined): readonly string[] {
  const getSnapshot = useCallback(
    () => (workspaceId ? workspaceAppsOrderStore.get(workspaceId) : EMPTY_APP_ORDER),
    [workspaceId],
  );
  return useSyncExternalStore(
    workspaceAppsOrderStore.subscribe,
    getSnapshot,
    () => EMPTY_APP_ORDER,
  );
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

let selection: WorkspaceAppsSelection = EMPTY_SELECTION;
const selectionListeners = new Set<() => void>();

function emitSelection(): void {
  for (const listener of selectionListeners) listener();
}

export const workspaceAppsSelectionStore = {
  openPanel(workspaceId: string) {
    if (selection.appsPanelWorkspaceId === workspaceId && selection.activeAppId === null) return;
    selection = { appsPanelWorkspaceId: workspaceId, activeAppId: null, activeAppWorkspaceId: null };
    emitSelection();
  },
  openApp(workspaceId: string, appId: string) {
    if (selection.activeAppId === appId && selection.activeAppWorkspaceId === workspaceId && selection.appsPanelWorkspaceId === null) {
      return;
    }
    selection = { appsPanelWorkspaceId: null, activeAppId: appId, activeAppWorkspaceId: workspaceId };
    emitSelection();
  },
  close() {
    if (selection.appsPanelWorkspaceId === null && selection.activeAppId === null) return;
    selection = EMPTY_SELECTION;
    emitSelection();
  },
  closeApp(appId: string) {
    if (selection.activeAppId !== appId) return;
    selection = EMPTY_SELECTION;
    emitSelection();
  },
  get(): WorkspaceAppsSelection {
    return selection;
  },
  subscribe(listener: () => void): () => void {
    selectionListeners.add(listener);
    return () => {
      selectionListeners.delete(listener);
    };
  },
};

export function useWorkspaceAppsSelection(): WorkspaceAppsSelection {
  return useSyncExternalStore(
    workspaceAppsSelectionStore.subscribe,
    workspaceAppsSelectionStore.get,
    () => EMPTY_SELECTION,
  );
}

interface WorkspaceStoreEntry {
  peerKey: string;
  workspaceId: string;
  snapshot: WorkspaceAppsSnapshot;
  listeners: Set<() => void>;
  inFlight: Promise<void> | null;
  generation: number;
}

const entries = new Map<string, WorkspaceStoreEntry>();
let totalSubscribers = 0;
let eventUnlisten: UnlistenFn | null = null;
let resyncUnlisten: (() => void) | null = null;
let eventListenPending = false;
let storeEpoch = 0;

function currentPeerKey(): string {
  return relayTarget()?.id ?? "self";
}

function entryKey(workspaceId: string, peerKey = currentPeerKey()): string {
  return `${peerKey}:${workspaceId}`;
}

function getOrCreateEntry(workspaceId: string, peerKey = currentPeerKey()): WorkspaceStoreEntry {
  const key = entryKey(workspaceId, peerKey);
  let entry = entries.get(key);
  if (!entry) {
    entry = {
      peerKey,
      workspaceId,
      snapshot: EMPTY_SNAPSHOT,
      listeners: new Set(),
      inFlight: null,
      generation: 0,
    };
    entries.set(key, entry);
  }
  return entry;
}

function updateEntry(workspaceId: string, next: WorkspaceAppsSnapshot, peerKey = currentPeerKey()): void {
  const entry = getOrCreateEntry(workspaceId, peerKey);
  entry.snapshot = next;
  for (const listener of entry.listeners) listener();
}

function reconcileSelectionAfterList(workspaceId: string, active: readonly ActiveAppInstance[]): void {
  if (
    selection.activeAppId &&
    selection.activeAppWorkspaceId === workspaceId &&
    !active.some((app) => app.app_id === selection.activeAppId)
  ) {
    workspaceAppsSelectionStore.closeApp(selection.activeAppId);
  }
}

function refreshActivePeerWorkspaces(): void {
  const activePeer = currentPeerKey();
  for (const entry of entries.values()) {
    if (entry.peerKey === activePeer && entry.listeners.size > 0) {
      void refreshWorkspaceApps(entry.workspaceId);
    }
  }
}

function ensureChangedSubscription(): void {
  if (!resyncUnlisten && totalSubscribers > 0 && typeof window !== "undefined") {
    const onRefresh = () => {
      refreshActivePeerWorkspaces();
    };
    window.addEventListener("codeterm-refresh-mux-state", onRefresh);
    resyncUnlisten = () => window.removeEventListener("codeterm-refresh-mux-state", onRefresh);
  }
  if (eventUnlisten || eventListenPending || totalSubscribers <= 0) return;
  eventListenPending = true;
  const epoch = storeEpoch;
  void listen<WorkspaceAppsChangedEvent>("workspace-apps-changed", (event) => {
    if (epoch !== storeEpoch) return;
    const activePeer = currentPeerKey();
    const workspaceId = event.payload?.workspace_id;
    if (workspaceId) {
      if (entries.has(entryKey(workspaceId, activePeer))) void refreshWorkspaceApps(workspaceId);
      return;
    }
    refreshActivePeerWorkspaces();
  })
    .then((unlisten) => {
      eventListenPending = false;
      if (epoch !== storeEpoch || totalSubscribers <= 0) {
        unlisten();
        return;
      }
      eventUnlisten = unlisten;
    })
    .catch(() => {
      eventListenPending = false;
    });
}

function releaseChangedSubscriptionIfUnused(): void {
  if (totalSubscribers > 0) return;
  if (eventUnlisten) {
    eventUnlisten();
    eventUnlisten = null;
  }
  if (resyncUnlisten) {
    resyncUnlisten();
    resyncUnlisten = null;
  }
}

export async function refreshWorkspaceApps(workspaceId: string): Promise<void> {
  const peerKey = currentPeerKey();
  const entry = getOrCreateEntry(workspaceId, peerKey);
  if (entry.inFlight) return entry.inFlight;
  const epoch = storeEpoch;
  const generation = ++entry.generation;
  updateEntry(workspaceId, { ...entry.snapshot, loading: true, error: null }, peerKey);
  const task = client()
    .list(workspaceId)
    .then((response) => {
      if (epoch !== storeEpoch || entry.generation !== generation || currentPeerKey() !== peerKey) return;
      const active = Array.isArray(response?.active) ? response.active : [];
      const saved = Array.isArray(response?.saved) ? response.saved : [];
      updateEntry(workspaceId, {
        active,
        saved,
        loading: false,
        loaded: true,
        error: null,
      }, peerKey);
      reconcileSelectionAfterList(workspaceId, active);
    })
    .catch((error: unknown) => {
      if (epoch !== storeEpoch || entry.generation !== generation || currentPeerKey() !== peerKey) return;
      updateEntry(workspaceId, {
        ...entry.snapshot,
        loading: false,
        loaded: true,
        error: errorMessage(error),
      }, peerKey);
    })
    .finally(() => {
      if (entry.inFlight === task) entry.inFlight = null;
    });
  entry.inFlight = task;
  return task;
}

function upsertActiveInCache(instance: ActiveAppInstance): void {
  const peerKey = currentPeerKey();
  const entry = entries.get(entryKey(instance.workspace_id, peerKey));
  if (!entry) return;
  const exists = entry.snapshot.active.some((item) => item.app_id === instance.app_id);
  const active = exists
    ? entry.snapshot.active.map((item) => (item.app_id === instance.app_id ? instance : item))
    : [...entry.snapshot.active, instance];
  updateEntry(instance.workspace_id, {
    ...entry.snapshot,
    active,
    loaded: true,
    error: null,
  }, peerKey);
}

function removeActiveFromCache(appId: string): string | null {
  const activePeer = currentPeerKey();
  for (const entry of entries.values()) {
    if (entry.peerKey === activePeer && entry.snapshot.active.some((item) => item.app_id === appId)) {
      const active = entry.snapshot.active.filter((item) => item.app_id !== appId);
      updateEntry(entry.workspaceId, { ...entry.snapshot, active, error: null }, activePeer);
      return entry.workspaceId;
    }
  }
  return null;
}

export function listWorkspaceApps(workspaceId?: string): Promise<WorkspaceAppsListResponse> {
  return client().list(workspaceId);
}

export async function openWorkspaceApp(req: OpenWorkspaceAppRequest): Promise<ActiveAppInstance> {
  const instance = await client().open(req);
  upsertActiveInCache(instance);
  void refreshWorkspaceApps(instance.workspace_id);
  return instance;
}

export async function launchWorkspaceApp(workspaceId: string, slug: string): Promise<ActiveAppInstance> {
  const instance = await client().launch(workspaceId, slug);
  upsertActiveInCache(instance);
  void refreshWorkspaceApps(workspaceId);
  return instance;
}

export async function saveWorkspaceApp(appId: string, req?: SaveWorkspaceAppRequest): Promise<ActiveAppInstance> {
  const instance = await client().save(appId, req);
  upsertActiveInCache(instance);
  void refreshWorkspaceApps(instance.workspace_id);
  return instance;
}

export async function bindWorkspaceApp(appId: string, controllerTabId: string | null): Promise<ActiveAppInstance> {
  const activePeer = currentPeerKey();
  let previous: ActiveAppInstance | null = null;
  for (const entry of entries.values()) {
    if (entry.peerKey !== activePeer) continue;
    const match = entry.snapshot.active.find((item) => item.app_id === appId);
    if (match) {
      previous = match;
      if (match.controller_tab_id !== controllerTabId) {
        upsertActiveInCache({
          ...match,
          controller_tab_id: controllerTabId,
          controller_tab_title: controllerTabId ? match.controller_tab_title : null,
        });
      }
      break;
    }
  }
  try {
    const instance = await client().bind(appId, controllerTabId);
    upsertActiveInCache(instance);
    void refreshWorkspaceApps(instance.workspace_id);
    return instance;
  } catch (error) {
    if (previous) upsertActiveInCache(previous);
    throw error;
  }
}

export async function setWorkspaceAppHandles(appId: string, openHandles: string[]): Promise<ActiveAppInstance> {
  const instance = await client().setHandles(appId, openHandles);
  upsertActiveInCache(instance);
  void refreshWorkspaceApps(instance.workspace_id);
  return instance;
}

export function postWorkspaceAppMessage(appId: string, payload: unknown, handle?: string): Promise<void> {
  return client().post(appId, payload, handle);
}

export function setWorkspaceAppState(appId: string, state: unknown): Promise<void> {
  return client().setState(appId, state);
}

export function getWorkspaceAppState(appId: string): Promise<WorkspaceAppStateResponse> {
  return client().getState(appId);
}

export async function reloadWorkspaceApp(appId: string): Promise<ActiveAppInstance> {
  const instance = await client().reload(appId);
  upsertActiveInCache(instance);
  void refreshWorkspaceApps(instance.workspace_id);
  return instance;
}

export async function closeWorkspaceApp(appId: string): Promise<void> {
  await client().close(appId);
  const workspaceId = removeActiveFromCache(appId);
  workspaceAppsSelectionStore.closeApp(appId);
  if (workspaceId) void refreshWorkspaceApps(workspaceId);
}

export async function deleteSavedWorkspaceApp(workspaceId: string, slug: string): Promise<void> {
  await client().deleteSaved(workspaceId, slug);
  const peerKey = currentPeerKey();
  const entry = entries.get(entryKey(workspaceId, peerKey));
  if (entry) {
    updateEntry(workspaceId, {
      ...entry.snapshot,
      saved: entry.snapshot.saved.filter((item) => item.slug !== slug),
      error: null,
    }, peerKey);
  }
  void refreshWorkspaceApps(workspaceId);
}

export function __seedWorkspaceAppsForTest(workspaceId: string, data: WorkspaceAppsListResponse): void {
  const peerKey = currentPeerKey();
  const entry = getOrCreateEntry(workspaceId, peerKey);
  entry.generation += 1;
  entry.inFlight = null;
  updateEntry(workspaceId, {
    active: data.active,
    saved: data.saved,
    loading: false,
    loaded: true,
    error: null,
  }, peerKey);
}

export function __resetWorkspaceAppsStoreForTest(): void {
  storeEpoch += 1;
  clientOverride = null;
  cachedLocalOrigin = null;
  localOriginInFlight = null;
  entries.clear();
  totalSubscribers = 0;
  eventListenPending = false;
  if (eventUnlisten) {
    eventUnlisten();
    eventUnlisten = null;
  }
  if (resyncUnlisten) {
    resyncUnlisten();
    resyncUnlisten = null;
  }
  workspaceAppsSelectionStore.close();
  workspaceAppsOrderStore.reset();
}

function subscribeWorkspace(
  workspaceId: string | null | undefined,
  peerKey: string,
  enabled: boolean,
  listener: () => void,
): () => void {
  if (!workspaceId || !enabled) return () => {};
  const entry = getOrCreateEntry(workspaceId, peerKey);
  entry.listeners.add(listener);
  totalSubscribers += 1;
  ensureChangedSubscription();
  return () => {
    entry.listeners.delete(listener);
    totalSubscribers = Math.max(0, totalSubscribers - 1);
    releaseChangedSubscriptionIfUnused();
  };
}

function readWorkspaceSnapshot(
  workspaceId: string | null | undefined,
  peerKey: string,
  enabled: boolean,
): WorkspaceAppsSnapshot {
  if (!workspaceId || !enabled) return EMPTY_SNAPSHOT;
  return entries.get(entryKey(workspaceId, peerKey))?.snapshot ?? EMPTY_SNAPSHOT;
}

export function useWorkspaceApps(workspaceId: string | null | undefined, enabled = true) {
  const peerKey = currentPeerKey();
  const subscribe = useCallback(
    (listener: () => void) => subscribeWorkspace(workspaceId, peerKey, enabled, listener),
    [workspaceId, peerKey, enabled],
  );
  const getSnapshot = useCallback(
    () => readWorkspaceSnapshot(workspaceId, peerKey, enabled),
    [workspaceId, peerKey, enabled],
  );
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_SNAPSHOT);

  useEffect(() => {
    if (!workspaceId || !enabled) return;
    const entry = entries.get(entryKey(workspaceId, peerKey));
    if (!entry || (!entry.snapshot.loaded && !entry.inFlight)) {
      void refreshWorkspaceApps(workspaceId);
    }
  }, [workspaceId, peerKey, enabled]);

  return {
    ...snapshot,
    refresh: () => (workspaceId ? refreshWorkspaceApps(workspaceId) : Promise.resolve()),
    launch: (slug: string) => (workspaceId ? launchWorkspaceApp(workspaceId, slug) : Promise.reject(new Error("Workspace required"))),
    save: saveWorkspaceApp,
    bind: bindWorkspaceApp,
    reload: reloadWorkspaceApp,
    close: closeWorkspaceApp,
    deleteSaved: (slug: string) => (workspaceId ? deleteSavedWorkspaceApp(workspaceId, slug) : Promise.reject(new Error("Workspace required"))),
  };
}
