import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { listen, type UnlistenFn } from "./bridge";
import { localJson, relayTarget, WebApiError, webFetch, webJson } from "./webApi";

export type AppScope =
  | { kind: "tab"; tab_id: string }
  | { kind: "team"; team_id: string }
  | { kind: "general" };

export type WorkspaceAppSource =
  | { kind: "dir"; path: string; entry?: string }
  | { kind: "url"; url: string }
  | { kind: "backend" };
export interface AppBackendSpec {
  command: string;
  args?: string[];
  cwd?: string | null;
  env?: Record<string, string>;
  mount?: string;
  health_path?: string | null;
  startup_timeout_ms?: number | null;
}
export type AppBackendStatus = "starting" | "running" | "exited" | "failed";
export interface AppBackendRuntimeInfo {
  status: AppBackendStatus;
  port?: number | null;
  exit_code?: number | null;
  error?: string | null;
}

export interface SavedWorkspaceApp {
  id: string;
  slug: string;
  workspace_id?: string;
  title: string;
  description?: string | null;
  icon?: string | null;
  open_handles?: string[];
  source: WorkspaceAppSource;
  backend?: AppBackendSpec | null;
  protocol_version: number;
  scope?: AppScope;
  bundled_by_team?: string | null;
  installed_scopes?: AppScope[];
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
  backend?: AppBackendSpec | null;
  backend_runtime?: AppBackendRuntimeInfo | null;
  serve_url: string;
  controller_tab_id: string | null;
  controller_tab_title?: string | null;
  scope?: AppScope;
  bundled_by_team?: string | null;
  installed_scopes?: AppScope[];
  revision: number;
  state?: unknown;
  created_at: number;
}

export interface WorkspaceAppsListResponse { active: ActiveAppInstance[]; saved: SavedWorkspaceApp[]; }
export interface ListAppsFilter { workspace_id?: string; team_id?: string; scope?: "general"; tab_id?: string; }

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
  scope?: AppScope;
  backend?: AppBackendSpec | null;
}

export interface SaveWorkspaceAppRequest {
  slug?: string;
  title?: string;
  description?: string;
  open_handles?: string[];
  backend?: AppBackendSpec | null;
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
  list(filter?: string | ListAppsFilter): Promise<WorkspaceAppsListResponse>;
  open(req: OpenWorkspaceAppRequest): Promise<ActiveAppInstance>;
  launch(slug: string, scope: AppScope, workspaceId?: string): Promise<ActiveAppInstance>;
  install(slug: string, scope: AppScope): Promise<SavedWorkspaceApp | void>;
  uninstall(slug: string, scope: AppScope): Promise<SavedWorkspaceApp | void>;
  save(appId: string, req?: SaveWorkspaceAppRequest): Promise<ActiveAppInstance>;
  bind(appId: string, controllerTabId: string | null, scope?: AppScope): Promise<ActiveAppInstance>;
  setHandles(appId: string, openHandles: string[]): Promise<ActiveAppInstance>;
  post(appId: string, payload: unknown, handle?: string): Promise<void>;
  setState(appId: string, state: unknown): Promise<void>;
  getState(appId: string): Promise<WorkspaceAppStateResponse>;
  reload(appId: string): Promise<ActiveAppInstance>;
  close(appId: string): Promise<void>;
  deleteSaved(slug: string): Promise<void>;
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

const GLOBAL_ENTRY_ID = "__all__";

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

export function sameAppScope(
  a: AppScope | null | undefined,
  b: AppScope | null | undefined,
): boolean {
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === "general" && b.kind === "general") return true;
  if (a.kind === "team" && b.kind === "team") return a.team_id === b.team_id;
  if (a.kind === "tab" && b.kind === "tab") return a.tab_id === b.tab_id;
  return false;
}

export function appScopeKey(scope: AppScope): string {
  if (scope.kind === "team") return `team:${scope.team_id}`;
  if (scope.kind === "tab") return `tab:${scope.tab_id}`;
  return "general";
}

export function resolveAppScope(app: {
  scope?: AppScope | null;
  controller_tab_id?: string | null;
}): AppScope {
  if (app.scope) return app.scope;
  if (app.controller_tab_id) return { kind: "tab", tab_id: app.controller_tab_id };
  return { kind: "general" };
}

export function activeAppMatchesScope(app: ActiveAppInstance, target: AppScope): boolean {
  return sameAppScope(resolveAppScope(app), target);
}

export function savedAppMatchesScope(app: SavedWorkspaceApp, target: AppScope): boolean {
  if (target.kind === "team" && app.bundled_by_team === target.team_id) return true;
  if (Array.isArray(app.installed_scopes)) {
    return app.installed_scopes.some((scope) => sameAppScope(scope, target));
  }
  if (app.scope) return sameAppScope(app.scope, target);
  return false;
}

export function filterAppsByScope(
  active: readonly ActiveAppInstance[],
  saved: readonly SavedWorkspaceApp[],
  scope: AppScope,
): { active: ActiveAppInstance[]; saved: SavedWorkspaceApp[] } {
  return {
    active: active.filter((app) => activeAppMatchesScope(app, scope)),
    saved: saved.filter((app) => savedAppMatchesScope(app, scope)),
  };
}

export interface ScopedAppRowItem {
  key: string;
  title: string;
  icon: string | null;
  description: string | null;
  running: boolean;
  activeInstance: ActiveAppInstance | null;
  savedApp: SavedWorkspaceApp | null;
  slug: string | null;
}

export function buildScopedAppItems(
  active: readonly ActiveAppInstance[],
  saved: readonly SavedWorkspaceApp[],
  order: readonly string[] = [],
): ScopedAppRowItem[] {
  const savedBySlug = new Map<string, SavedWorkspaceApp>();
  for (const item of saved) savedBySlug.set(item.slug, item);
  const runningSlugs = new Set<string>();
  const orderedActive = applyWorkspaceAppOrder(active, order);
  const items: ScopedAppRowItem[] = [];
  for (const instance of orderedActive) {
    if (instance.slug) runningSlugs.add(instance.slug);
    const matchingSaved = instance.slug ? savedBySlug.get(instance.slug) ?? null : null;
    items.push({
      key: `active:${instance.app_id}`,
      title: instance.title,
      icon: instance.icon ?? matchingSaved?.icon ?? null,
      description: instance.description ?? matchingSaved?.description ?? null,
      running: true,
      activeInstance: instance,
      savedApp: matchingSaved,
      slug: instance.slug ?? null,
    });
  }
  for (const savedApp of saved) {
    if (runningSlugs.has(savedApp.slug)) continue;
    items.push({
      key: `saved:${savedApp.slug}`,
      title: savedApp.title,
      icon: savedApp.icon ?? null,
      description: savedApp.description ?? null,
      running: false,
      activeInstance: null,
      savedApp,
      slug: savedApp.slug,
    });
  }
  return items;
}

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

function buildListQuery(filter?: string | ListAppsFilter): string {
  if (!filter) return "";
  if (typeof filter === "string") return `?workspace_id=${encodeURIComponent(filter)}`;
  const params = new URLSearchParams();
  if (filter.workspace_id) params.set("workspace_id", filter.workspace_id);
  if (filter.team_id) params.set("team_id", filter.team_id);
  if (filter.scope) params.set("scope", filter.scope);
  if (filter.tab_id) params.set("tab_id", filter.tab_id);
  const encoded = params.toString();
  return encoded ? `?${encoded}` : "";
}

const defaultClient: WorkspaceAppsClient = {
  list(filter?: string | ListAppsFilter) {
    return webJson<WorkspaceAppsListResponse>("GET", `/api/apps${buildListQuery(filter)}`);
  },
  open(req) {
    return webJson<ActiveAppInstance>("POST", "/api/apps/open", req);
  },
  launch(slug, scope, workspaceId) {
    return webJson<ActiveAppInstance>("POST", "/api/apps/launch", {
      slug,
      scope,
      ...(workspaceId ? { workspace_id: workspaceId } : {}),
    });
  },
  install(slug, scope) {
    return webJson<SavedWorkspaceApp>("POST", "/api/apps/install", { slug, scope });
  },
  uninstall(slug, scope) {
    return webJson<SavedWorkspaceApp>("POST", "/api/apps/uninstall", { slug, scope });
  },
  save(appId, req = {}) {
    return webJson<ActiveAppInstance>("POST", `/api/apps/${encodeURIComponent(appId)}/save`, req);
  },
  bind(appId, controllerTabId, scope) {
    return webJson<ActiveAppInstance>("POST", `/api/apps/${encodeURIComponent(appId)}/bind`, {
      controller_tab_id: controllerTabId,
      ...(scope ? { scope } : {}),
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
  deleteSaved(slug) {
    return requestVoid("DELETE", `/api/apps/saved/${encodeURIComponent(slug)}`);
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
    const scope = resolveAppScope(app);
    const controllerId = scope.kind === "tab" ? scope.tab_id : null;
    if (controllerId && (!tabSet || tabSet.has(controllerId))) {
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
  get(scopeKey: string): readonly string[] {
    return loadAppOrderMap().get(scopeKey) ?? EMPTY_APP_ORDER;
  },
  set(scopeKey: string, orderedAppIds: readonly string[]): void {
    const map = loadAppOrderMap();
    const clean = orderedAppIds.filter((id) => id.length > 0).slice(0, MAX_ORDER_APPS_PER_WORKSPACE);
    map.delete(scopeKey);
    if (clean.length > 0) map.set(scopeKey, clean);
    while (map.size > MAX_ORDER_WORKSPACES) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
    persistAppOrderMap(map);
    emitAppOrder();
  },
  reorder(scopeKey: string, orderedGroupAppIds: readonly string[]): void {
    const existing = this.get(scopeKey);
    this.set(scopeKey, mergeAppOrder(existing, orderedGroupAppIds));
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

export function reorderApps(scopeKey: string, orderedAppIds: readonly string[]): void {
  workspaceAppsOrderStore.reorder(scopeKey, orderedAppIds);
}

export function useWorkspaceAppsOrder(scopeKey: string | null | undefined): readonly string[] {
  const getSnapshot = useCallback(
    () => (scopeKey ? workspaceAppsOrderStore.get(scopeKey) : EMPTY_APP_ORDER),
    [scopeKey],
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
    if (
      selection.activeAppId === appId &&
      selection.activeAppWorkspaceId === workspaceId &&
      selection.appsPanelWorkspaceId === null
    ) {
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
  entryId: string;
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

function entryKey(entryId: string, peerKey = currentPeerKey()): string {
  return `${peerKey}:${entryId}`;
}

function getOrCreateEntry(entryId: string, peerKey = currentPeerKey()): WorkspaceStoreEntry {
  const key = entryKey(entryId, peerKey);
  let entry = entries.get(key);
  if (!entry) {
    entry = {
      peerKey,
      entryId,
      snapshot: EMPTY_SNAPSHOT,
      listeners: new Set(),
      inFlight: null,
      generation: 0,
    };
    entries.set(key, entry);
  }
  return entry;
}

function updateEntry(entryId: string, next: WorkspaceAppsSnapshot, peerKey = currentPeerKey()): void {
  const entry = getOrCreateEntry(entryId, peerKey);
  entry.snapshot = next;
  for (const listener of entry.listeners) listener();
}

function reconcileSelectionAfterList(entryId: string, active: readonly ActiveAppInstance[]): void {
  if (!selection.activeAppId) return;
  if (entryId === GLOBAL_ENTRY_ID || selection.activeAppWorkspaceId === entryId) {
    if (!active.some((app) => app.app_id === selection.activeAppId)) {
      workspaceAppsSelectionStore.closeApp(selection.activeAppId);
    }
  }
}

function refreshActivePeerEntries(): void {
  const activePeer = currentPeerKey();
  for (const entry of entries.values()) {
    if (entry.peerKey === activePeer && entry.listeners.size > 0) {
      void refreshEntry(entry.entryId);
    }
  }
}

function ensureChangedSubscription(): void {
  if (!resyncUnlisten && totalSubscribers > 0 && typeof window !== "undefined") {
    const onRefresh = () => {
      refreshActivePeerEntries();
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
    if (entries.has(entryKey(GLOBAL_ENTRY_ID, activePeer))) {
      void refreshEntry(GLOBAL_ENTRY_ID);
    }
    if (workspaceId) {
      if (entries.has(entryKey(workspaceId, activePeer))) void refreshEntry(workspaceId);
      return;
    }
    refreshActivePeerEntries();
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

async function refreshEntry(entryId: string): Promise<void> {
  const peerKey = currentPeerKey();
  const entry = getOrCreateEntry(entryId, peerKey);
  if (entry.inFlight) return entry.inFlight;
  const epoch = storeEpoch;
  const generation = ++entry.generation;
  updateEntry(entryId, { ...entry.snapshot, loading: true, error: null }, peerKey);
  const task = client()
    .list(entryId === GLOBAL_ENTRY_ID ? undefined : entryId)
    .then((response) => {
      if (epoch !== storeEpoch || entry.generation !== generation || currentPeerKey() !== peerKey) return;
      const active = Array.isArray(response?.active) ? response.active : [];
      const saved = Array.isArray(response?.saved) ? response.saved : [];
      updateEntry(entryId, {
        active,
        saved,
        loading: false,
        loaded: true,
        error: null,
      }, peerKey);
      reconcileSelectionAfterList(entryId, active);
    })
    .catch((error: unknown) => {
      if (epoch !== storeEpoch || entry.generation !== generation || currentPeerKey() !== peerKey) return;
      updateEntry(entryId, {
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

export function refreshAllApps(): Promise<void> {
  return refreshEntry(GLOBAL_ENTRY_ID);
}

export function refreshWorkspaceApps(workspaceId: string): Promise<void> {
  return refreshEntry(workspaceId);
}

function upsertActiveIntoEntry(entryId: string, instance: ActiveAppInstance, peerKey: string): void {
  const entry = entries.get(entryKey(entryId, peerKey));
  if (!entry) return;
  const exists = entry.snapshot.active.some((item) => item.app_id === instance.app_id);
  const active = exists
    ? entry.snapshot.active.map((item) => (item.app_id === instance.app_id ? instance : item))
    : [...entry.snapshot.active, instance];
  updateEntry(entryId, {
    ...entry.snapshot,
    active,
    loaded: true,
    error: null,
  }, peerKey);
}

function upsertActiveInCache(instance: ActiveAppInstance): void {
  const peerKey = currentPeerKey();
  upsertActiveIntoEntry(GLOBAL_ENTRY_ID, instance, peerKey);
  if (instance.workspace_id) upsertActiveIntoEntry(instance.workspace_id, instance, peerKey);
}

function removeActiveFromCache(appId: string): string[] {
  const activePeer = currentPeerKey();
  const touched: string[] = [];
  for (const entry of entries.values()) {
    if (entry.peerKey === activePeer && entry.snapshot.active.some((item) => item.app_id === appId)) {
      const active = entry.snapshot.active.filter((item) => item.app_id !== appId);
      updateEntry(entry.entryId, { ...entry.snapshot, active, error: null }, activePeer);
      touched.push(entry.entryId);
    }
  }
  return touched;
}

function refreshTouchedEntries(workspaceId?: string | null): void {
  const activePeer = currentPeerKey();
  if (entries.has(entryKey(GLOBAL_ENTRY_ID, activePeer))) void refreshEntry(GLOBAL_ENTRY_ID);
  if (workspaceId && entries.has(entryKey(workspaceId, activePeer))) void refreshEntry(workspaceId);
}

export function listWorkspaceApps(filter?: string | ListAppsFilter): Promise<WorkspaceAppsListResponse> {
  return client().list(filter);
}

export async function openWorkspaceApp(req: OpenWorkspaceAppRequest): Promise<ActiveAppInstance> {
  const instance = await client().open(req);
  upsertActiveInCache(instance);
  refreshTouchedEntries(instance.workspace_id);
  return instance;
}

export async function launchWorkspaceApp(
  slug: string,
  scope: AppScope,
  workspaceId?: string,
): Promise<ActiveAppInstance> {
  const instance = await client().launch(slug, scope, workspaceId);
  upsertActiveInCache(instance);
  refreshTouchedEntries(workspaceId ?? instance.workspace_id);
  return instance;
}

export async function installWorkspaceApp(
  slug: string,
  scope: AppScope,
): Promise<SavedWorkspaceApp | void> {
  const updated = await client().install(slug, scope);
  refreshTouchedEntries();
  return updated;
}

export async function uninstallWorkspaceApp(
  slug: string,
  scope: AppScope,
): Promise<SavedWorkspaceApp | void> {
  const updated = await client().uninstall(slug, scope);
  refreshTouchedEntries();
  return updated;
}

export async function saveWorkspaceApp(appId: string, req?: SaveWorkspaceAppRequest): Promise<ActiveAppInstance> {
  const instance = await client().save(appId, req);
  upsertActiveInCache(instance);
  refreshTouchedEntries(instance.workspace_id);
  return instance;
}

export async function bindWorkspaceApp(
  appId: string,
  controllerTabId: string | null,
  scope?: AppScope,
): Promise<ActiveAppInstance> {
  const activePeer = currentPeerKey();
  const nextScope: AppScope | undefined = scope ?? (controllerTabId ? { kind: "tab", tab_id: controllerTabId } : undefined);
  let previous: ActiveAppInstance | null = null;
  for (const entry of entries.values()) {
    if (entry.peerKey !== activePeer) continue;
    const match = entry.snapshot.active.find((item) => item.app_id === appId);
    if (match) {
      previous = match;
      upsertActiveInCache({
        ...match,
        controller_tab_id: controllerTabId,
        controller_tab_title: controllerTabId ? match.controller_tab_title : null,
        scope: nextScope ?? match.scope,
      });
      break;
    }
  }
  try {
    const instance = await client().bind(appId, controllerTabId, scope);
    upsertActiveInCache(instance);
    refreshTouchedEntries(instance.workspace_id);
    return instance;
  } catch (error) {
    if (previous) upsertActiveInCache(previous);
    throw error;
  }
}

export async function setWorkspaceAppHandles(appId: string, openHandles: string[]): Promise<ActiveAppInstance> {
  const instance = await client().setHandles(appId, openHandles);
  upsertActiveInCache(instance);
  refreshTouchedEntries(instance.workspace_id);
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
  refreshTouchedEntries(instance.workspace_id);
  return instance;
}

export async function closeWorkspaceApp(appId: string): Promise<void> {
  await client().close(appId);
  const touched = removeActiveFromCache(appId);
  workspaceAppsSelectionStore.closeApp(appId);
  for (const id of touched) void refreshEntry(id);
}

export async function deleteSavedWorkspaceApp(slug: string, workspaceId?: string): Promise<void> {
  await client().deleteSaved(slug);
  const activePeer = currentPeerKey();
  for (const entry of entries.values()) {
    if (entry.peerKey !== activePeer) continue;
    if (entry.snapshot.saved.some((item) => item.slug === slug)) {
      updateEntry(entry.entryId, {
        ...entry.snapshot,
        saved: entry.snapshot.saved.filter((item) => item.slug !== slug),
        error: null,
      }, activePeer);
    }
  }
  refreshTouchedEntries(workspaceId);
}

export function __seedAllAppsForTest(data: WorkspaceAppsListResponse): void {
  const peerKey = currentPeerKey();
  const entry = getOrCreateEntry(GLOBAL_ENTRY_ID, peerKey);
  entry.generation += 1;
  entry.inFlight = null;
  updateEntry(GLOBAL_ENTRY_ID, {
    active: data.active,
    saved: data.saved,
    loading: false,
    loaded: true,
    error: null,
  }, peerKey);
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

function subscribeEntry(
  entryId: string | null | undefined,
  peerKey: string,
  enabled: boolean,
  listener: () => void,
): () => void {
  if (!entryId || !enabled) return () => {};
  const entry = getOrCreateEntry(entryId, peerKey);
  entry.listeners.add(listener);
  totalSubscribers += 1;
  ensureChangedSubscription();
  return () => {
    entry.listeners.delete(listener);
    totalSubscribers = Math.max(0, totalSubscribers - 1);
    releaseChangedSubscriptionIfUnused();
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

export function useAllApps(enabled = true) {
  const peerKey = currentPeerKey();
  const subscribe = useCallback(
    (listener: () => void) => subscribeEntry(GLOBAL_ENTRY_ID, peerKey, enabled, listener),
    [peerKey, enabled],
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
      void refreshAllApps();
    }
  }, [peerKey, enabled]);

  return {
    ...snapshot,
    refresh: refreshAllApps,
    launch: launchWorkspaceApp,
    install: installWorkspaceApp,
    uninstall: uninstallWorkspaceApp,
    save: saveWorkspaceApp,
    bind: bindWorkspaceApp,
    reload: reloadWorkspaceApp,
    close: closeWorkspaceApp,
    deleteSaved: deleteSavedWorkspaceApp,
  };
}

function useScopedApps(scope: AppScope | null, enabled: boolean) {
  const all = useAllApps(enabled && scope !== null);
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
        ? launchWorkspaceApp(slug, scope, workspaceId)
        : Promise.reject(new Error("App scope required")),
    install: (slug: string) =>
      scope
        ? installWorkspaceApp(slug, scope)
        : Promise.reject(new Error("App scope required")),
    uninstall: (slug: string) =>
      scope
        ? uninstallWorkspaceApp(slug, scope)
        : Promise.reject(new Error("App scope required")),
  };
}

const GENERAL_SCOPE: AppScope = { kind: "general" };

export function useTeamApps(teamId: string | null | undefined, enabled = true) {
  const scope = useMemo<AppScope | null>(
    () => (teamId ? { kind: "team", team_id: teamId } : null),
    [teamId],
  );
  return useScopedApps(scope, enabled);
}

export function useGeneralApps(enabled = true) {
  return useScopedApps(GENERAL_SCOPE, enabled);
}

export function useTabApps(tabId: string | null | undefined, enabled = true) {
  const scope = useMemo<AppScope | null>(
    () => (tabId ? { kind: "tab", tab_id: tabId } : null),
    [tabId],
  );
  return useScopedApps(scope, enabled);
}

export function useWorkspaceApps(workspaceId: string | null | undefined, enabled = true) {
  const peerKey = currentPeerKey();
  const subscribe = useCallback(
    (listener: () => void) => subscribeEntry(workspaceId, peerKey, enabled, listener),
    [workspaceId, peerKey, enabled],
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
      void refreshWorkspaceApps(workspaceId);
    }
  }, [workspaceId, peerKey, enabled]);

  return {
    ...snapshot,
    refresh: () => (workspaceId ? refreshWorkspaceApps(workspaceId) : Promise.resolve()),
    launch: (slug: string, scope: AppScope = GENERAL_SCOPE) =>
      workspaceId
        ? launchWorkspaceApp(slug, scope, workspaceId)
        : Promise.reject(new Error("Workspace required")),
    install: installWorkspaceApp,
    uninstall: uninstallWorkspaceApp,
    save: saveWorkspaceApp,
    bind: bindWorkspaceApp,
    reload: reloadWorkspaceApp,
    close: closeWorkspaceApp,
    deleteSaved: (slug: string) => deleteSavedWorkspaceApp(slug, workspaceId ?? undefined),
  };
}
