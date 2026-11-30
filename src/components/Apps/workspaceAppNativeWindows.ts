import { invoke } from "@tauri-apps/api/core";
import { emitTo, listen } from "@tauri-apps/api/event";
import {
  appScopeKey,
  launchWorkspaceApp,
  parseAppAlreadyRunningError,
  resolveAppScope,
  sameAppScope,
  type ActiveAppInstance,
  type AppScope,
} from "../../lib/workspaceApps";

export const DETACHED_APPS_STORAGE_KEY = "codeterm.detachedWorkspaceApps.v1";
export const DETACHED_APP_REDOCK_STORAGE_KEY = "codeterm.detachedWorkspaceAppRedock.v1";
export const MAX_REMEMBERED_DETACHED_APPS = 32;

export const EVENT_APP_WINDOW_BOUNDS = "workspace-app-window-bounds";
export const EVENT_APP_WINDOW_CLOSED = "workspace-app-window-closed";
export const EVENT_APP_WINDOW_REDOCK = "workspace-app-redock";
export const EVENT_APP_WINDOW_DRAG = "workspace-app-window-drag";

export const MIN_DETACHED_WIDTH = 360;
export const MIN_DETACHED_HEIGHT = 280;

export interface DetachedAppWindowBounds {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}

export interface DetachedAppWindowInfo {
  app_id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DetachedAppWindowClosedEvent {
  app_id: string;
}

export type DetachedAppRedockTarget = "full" | "docked";

export interface DetachedAppRedockEvent {
  app_id: string;
  workspace_id: string;
  target_mode?: DetachedAppRedockTarget;
}

export type DetachedAppWindowDragPhase = "move" | "end" | "cancel";

export interface DetachedAppWindowDragEvent {
  app_id: string;
  phase: DetachedAppWindowDragPhase;
  cursor_x: number;
  cursor_y: number;
  x: number;
  y: number;
  width: number;
  height: number;
  main_visible: boolean;
}

export interface OpenWorkspaceAppWindowParams {
  appId: string;
  workspaceId: string;
  title: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}

export interface RememberedDetachedAppEntry {
  key: string;
  appId: string;
  slug: string | null;
  scope: AppScope;
  workspaceId: string;
  title: string;
  detached: boolean;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  updatedAt: number;
}

export interface NativeAppWindowsAdapter {
  supported: boolean;
  openWindow(params: OpenWorkspaceAppWindowParams): Promise<DetachedAppWindowInfo | null>;
  focusWindow(appId: string): Promise<boolean>;
  closeWindow(appId: string): Promise<boolean>;
  listWindows(): Promise<DetachedAppWindowInfo[]>;
  emitRedock(payload: DetachedAppRedockEvent): Promise<void>;
  listenBounds(handler: (info: DetachedAppWindowInfo) => void): Promise<() => void>;
  listenClosed(handler: (event: DetachedAppWindowClosedEvent) => void): Promise<() => void>;
  listenRedock(handler: (event: DetachedAppRedockEvent) => void): Promise<() => void>;
  listenDrag?(handler: (event: DetachedAppWindowDragEvent) => void): Promise<() => void>;
}

let adapterOverride: NativeAppWindowsAdapter | null = null;

export function __setNativeAppWindowsAdapterForTest(
  adapter: NativeAppWindowsAdapter | null,
): void {
  adapterOverride = adapter;
}

export function isNativeDesktopAppWindowsSupported(): boolean {
  if (adapterOverride) return adapterOverride.supported;
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function sanitizeDetachedBounds(
  bounds?: DetachedAppWindowBounds | null,
): DetachedAppWindowBounds {
  if (!bounds) return {};
  const result: DetachedAppWindowBounds = {};
  if (typeof bounds.x === "number" && Number.isFinite(bounds.x)) {
    result.x = Math.round(bounds.x);
  }
  if (typeof bounds.y === "number" && Number.isFinite(bounds.y)) {
    result.y = Math.round(bounds.y);
  }
  if (typeof bounds.width === "number" && Number.isFinite(bounds.width) && bounds.width > 0) {
    result.width = Math.max(MIN_DETACHED_WIDTH, Math.round(bounds.width));
  }
  if (typeof bounds.height === "number" && Number.isFinite(bounds.height) && bounds.height > 0) {
    result.height = Math.max(MIN_DETACHED_HEIGHT, Math.round(bounds.height));
  }
  return result;
}

export function detachedAppMemoryKey(input: {
  appId: string;
  slug?: string | null;
  scope?: AppScope | null;
}): string {
  const scopeKey = appScopeKey(input.scope ?? { kind: "general" });
  return input.slug ? `saved:${input.slug}:${scopeKey}` : `id:${input.appId}`;
}

function isValidAppScope(value: unknown): value is AppScope {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  if (candidate.kind === "general") return true;
  if (candidate.kind === "team" && typeof candidate.team_id === "string" && candidate.team_id.length > 0) {
    return true;
  }
  if (candidate.kind === "tab" && typeof candidate.tab_id === "string" && candidate.tab_id.length > 0) {
    return true;
  }
  return false;
}

function normalizeRememberedEntry(raw: unknown): RememberedDetachedAppEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  if (typeof item.appId !== "string" || !item.appId) return null;
  if (typeof item.workspaceId !== "string") return null;
  if (typeof item.title !== "string") return null;
  if (typeof item.detached !== "boolean") return null;
  const slug = typeof item.slug === "string" && item.slug.length > 0 ? item.slug : null;
  const scope: AppScope = isValidAppScope(item.scope) ? item.scope : { kind: "general" };
  const key =
    typeof item.key === "string" && item.key.length > 0
      ? item.key
      : detachedAppMemoryKey({ appId: item.appId, slug, scope });
  const bounds = sanitizeDetachedBounds({
    x: typeof item.x === "number" ? item.x : undefined,
    y: typeof item.y === "number" ? item.y : undefined,
    width: typeof item.width === "number" ? item.width : undefined,
    height: typeof item.height === "number" ? item.height : undefined,
  });
  const updatedAt =
    typeof item.updatedAt === "number" && Number.isFinite(item.updatedAt) ? item.updatedAt : 0;
  return {
    key,
    appId: item.appId,
    slug,
    scope,
    workspaceId: item.workspaceId,
    title: item.title,
    detached: item.detached,
    ...bounds,
    updatedAt,
  };
}

export function readRememberedDetachedApps(): RememberedDetachedAppEntry[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(DETACHED_APPS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const deduped = new Map<string, RememberedDetachedAppEntry>();
    for (const item of parsed) {
      const normalized = normalizeRememberedEntry(item);
      if (!normalized) continue;
      const existing = deduped.get(normalized.key);
      if (!existing || normalized.updatedAt >= existing.updatedAt) {
        deduped.set(normalized.key, normalized);
      }
    }
    return Array.from(deduped.values())
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_REMEMBERED_DETACHED_APPS);
  } catch {
    return [];
  }
}

export function writeRememberedDetachedApps(entries: readonly RememberedDetachedAppEntry[]): void {
  if (typeof localStorage === "undefined") return;
  try {
    const bounded = [...entries]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_REMEMBERED_DETACHED_APPS);
    localStorage.setItem(DETACHED_APPS_STORAGE_KEY, JSON.stringify(bounded));
  } catch {
    // Ignore storage quota or privacy-mode failures.
  }
}

export function getRememberedDetachedApp(app: {
  app_id: string;
  slug?: string | null;
  scope?: AppScope | null;
  controller_tab_id?: string | null;
}): RememberedDetachedAppEntry | null {
  const scope = resolveAppScope(app);
  const key = detachedAppMemoryKey({ appId: app.app_id, slug: app.slug ?? null, scope });
  const entries = readRememberedDetachedApps();
  return (
    entries.find((entry) => entry.key === key) ??
    entries.find((entry) => entry.appId === app.app_id) ??
    null
  );
}

export function upsertRememberedDetachedApp(
  input: Omit<RememberedDetachedAppEntry, "key" | "updatedAt"> & { updatedAt?: number },
): RememberedDetachedAppEntry {
  const key = detachedAppMemoryKey({
    appId: input.appId,
    slug: input.slug,
    scope: input.scope,
  });
  const entries = readRememberedDetachedApps();
  const existing =
    entries.find((entry) => entry.key === key) ??
    entries.find((entry) => entry.appId === input.appId);
  const incomingBounds = sanitizeDetachedBounds({
    x: input.x,
    y: input.y,
    width: input.width,
    height: input.height,
  });
  const next: RememberedDetachedAppEntry = {
    key,
    appId: input.appId,
    slug: input.slug,
    scope: input.scope,
    workspaceId: input.workspaceId,
    title: input.title,
    detached: input.detached,
    x: incomingBounds.x ?? existing?.x,
    y: incomingBounds.y ?? existing?.y,
    width: incomingBounds.width ?? existing?.width,
    height: incomingBounds.height ?? existing?.height,
    updatedAt: input.updatedAt ?? Date.now(),
  };
  const remaining = entries.filter((entry) => entry.key !== key && entry.appId !== input.appId);
  writeRememberedDetachedApps([next, ...remaining]);
  return next;
}

export function updateRememberedDetachedBounds(
  appId: string,
  bounds: DetachedAppWindowBounds,
): RememberedDetachedAppEntry | null {
  const clean = sanitizeDetachedBounds(bounds);
  if (
    clean.x === undefined &&
    clean.y === undefined &&
    clean.width === undefined &&
    clean.height === undefined
  ) {
    return null;
  }
  const entries = readRememberedDetachedApps();
  const index = entries.findIndex((entry) => entry.appId === appId);
  if (index < 0) return null;
  const existing = entries[index];
  const updated: RememberedDetachedAppEntry = {
    ...existing,
    x: clean.x ?? existing.x,
    y: clean.y ?? existing.y,
    width: clean.width ?? existing.width,
    height: clean.height ?? existing.height,
    updatedAt: Date.now(),
  };
  const next = [...entries];
  next[index] = updated;
  writeRememberedDetachedApps(next);
  return updated;
}

export function markRememberedDetachedState(
  appId: string,
  detached: boolean,
): RememberedDetachedAppEntry | null {
  const entries = readRememberedDetachedApps();
  const index = entries.findIndex((entry) => entry.appId === appId);
  if (index < 0) return null;
  const existing = entries[index];
  if (existing.detached === detached) return existing;
  const updated: RememberedDetachedAppEntry = {
    ...existing,
    detached,
    updatedAt: Date.now(),
  };
  const next = [...entries];
  next[index] = updated;
  writeRememberedDetachedApps(next);
  return updated;
}

export async function openWorkspaceAppWindow(
  params: OpenWorkspaceAppWindowParams,
): Promise<DetachedAppWindowInfo | null> {
  if (!isNativeDesktopAppWindowsSupported()) return null;
  const bounds = sanitizeDetachedBounds({
    x: params.x,
    y: params.y,
    width: params.width,
    height: params.height,
  });
  const payload: OpenWorkspaceAppWindowParams = {
    appId: params.appId,
    workspaceId: params.workspaceId,
    title: params.title,
    ...bounds,
  };
  if (adapterOverride) return adapterOverride.openWindow(payload);
  return invoke<DetachedAppWindowInfo>("open_workspace_app_window", {
    appId: payload.appId,
    workspaceId: payload.workspaceId,
    title: payload.title,
    x: payload.x ?? null,
    y: payload.y ?? null,
    width: payload.width ?? null,
    height: payload.height ?? null,
  });
}

export async function focusWorkspaceAppWindow(appId: string): Promise<boolean> {
  if (!isNativeDesktopAppWindowsSupported()) return false;
  if (adapterOverride) return adapterOverride.focusWindow(appId);
  return invoke<boolean>("focus_workspace_app_window", { appId });
}

export async function closeWorkspaceAppWindow(appId: string): Promise<boolean> {
  if (!isNativeDesktopAppWindowsSupported()) return false;
  if (adapterOverride) return adapterOverride.closeWindow(appId);
  return invoke<boolean>("close_workspace_app_window", { appId });
}

export async function listWorkspaceAppWindows(): Promise<DetachedAppWindowInfo[]> {
  if (!isNativeDesktopAppWindowsSupported()) return [];
  if (adapterOverride) return adapterOverride.listWindows();
  const result = await invoke<DetachedAppWindowInfo[]>("list_workspace_app_windows");
  return Array.isArray(result) ? result : [];
}

export async function emitWorkspaceAppRedock(
  appId: string,
  workspaceId: string,
  targetMode: DetachedAppRedockTarget = "full",
): Promise<void> {
  const payload: DetachedAppRedockEvent = {
    app_id: appId,
    workspace_id: workspaceId,
    target_mode: targetMode,
  };
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(
        DETACHED_APP_REDOCK_STORAGE_KEY,
        JSON.stringify({ ...payload, nonce: Date.now() }),
      );
    } catch {
      // Ignore storage failures.
    }
  }
  if (!isNativeDesktopAppWindowsSupported()) return;
  if (adapterOverride) {
    await adapterOverride.emitRedock(payload);
    return;
  }
  try {
    await emitTo("main", EVENT_APP_WINDOW_REDOCK, payload);
  } catch {
    // localStorage storage event already provides same-origin fallback.
  }
}

export async function subscribeWorkspaceAppWindowBounds(
  handler: (info: DetachedAppWindowInfo) => void,
): Promise<() => void> {
  if (!isNativeDesktopAppWindowsSupported()) return () => {};
  if (adapterOverride) return adapterOverride.listenBounds(handler);
  return listen<DetachedAppWindowInfo>(EVENT_APP_WINDOW_BOUNDS, (event) => {
    if (event.payload && typeof event.payload.app_id === "string") {
      handler(event.payload);
    }
  });
}

export async function subscribeWorkspaceAppWindowClosed(
  handler: (event: DetachedAppWindowClosedEvent) => void,
): Promise<() => void> {
  if (!isNativeDesktopAppWindowsSupported()) return () => {};
  if (adapterOverride) return adapterOverride.listenClosed(handler);
  return listen<DetachedAppWindowClosedEvent>(EVENT_APP_WINDOW_CLOSED, (event) => {
    if (event.payload && typeof event.payload.app_id === "string") {
      handler(event.payload);
    }
  });
}

export async function subscribeWorkspaceAppWindowDrag(
  handler: (event: DetachedAppWindowDragEvent) => void,
): Promise<() => void> {
  if (!isNativeDesktopAppWindowsSupported()) return () => {};
  if (adapterOverride) {
    return adapterOverride.listenDrag ? adapterOverride.listenDrag(handler) : () => {};
  }
  return listen<DetachedAppWindowDragEvent>(EVENT_APP_WINDOW_DRAG, (event) => {
    const payload = event.payload;
    if (
      payload &&
      typeof payload.app_id === "string" &&
      (payload.phase === "move" || payload.phase === "end" || payload.phase === "cancel") &&
      typeof payload.cursor_x === "number" &&
      typeof payload.cursor_y === "number"
    ) {
      handler(payload);
    }
  });
}

export async function subscribeWorkspaceAppRedock(
  handler: (event: DetachedAppRedockEvent) => void,
): Promise<() => void> {
  const recentByApp = new Map<string, number>();
  const dispatch = (payload: DetachedAppRedockEvent) => {
    if (!payload || typeof payload.app_id !== "string" || !payload.app_id) return;
    const now = Date.now();
    const prev = recentByApp.get(payload.app_id) ?? 0;
    if (now - prev < 250) return;
    recentByApp.set(payload.app_id, now);
    handler(payload);
  };

  const onStorage = (event: StorageEvent) => {
    if (event.key !== DETACHED_APP_REDOCK_STORAGE_KEY || !event.newValue) return;
    try {
      const parsed = JSON.parse(event.newValue) as Partial<DetachedAppRedockEvent>;
      if (typeof parsed.app_id === "string") {
        dispatch({
          app_id: parsed.app_id,
          workspace_id: typeof parsed.workspace_id === "string" ? parsed.workspace_id : "",
          target_mode: parsed.target_mode === "docked" ? "docked" : "full",
        });
      }
    } catch {
      // Ignore malformed storage signals.
    }
  };

  if (typeof window !== "undefined") {
    window.addEventListener("storage", onStorage);
  }

  let unlistenNative: (() => void) | null = null;
  if (isNativeDesktopAppWindowsSupported()) {
    unlistenNative = adapterOverride
      ? await adapterOverride.listenRedock(dispatch)
      : await listen<DetachedAppRedockEvent>(EVENT_APP_WINDOW_REDOCK, (event) => {
          if (event.payload) dispatch(event.payload);
        });
  }

  return () => {
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", onStorage);
    }
    unlistenNative?.();
  };
}

export interface RestoreDetachedAppsCallbacks {
  isCancelled: () => boolean;
  onSyncDetached: (appId: string, workspaceId: string, info?: DetachedAppWindowInfo) => void;
  onLaunched: (app: ActiveAppInstance) => void;
  onPendingAppId: (appId: string) => void;
}

export async function restoreRememberedDetachedApps(
  activeApps: readonly ActiveAppInstance[],
  callbacks: RestoreDetachedAppsCallbacks,
): Promise<void> {
  if (!isNativeDesktopAppWindowsSupported()) return;
  const existingWindows = await listWorkspaceAppWindows().catch(() => []);
  if (callbacks.isCancelled()) return;

  const existingByAppId = new Map<string, DetachedAppWindowInfo>();
  for (const win of existingWindows) {
    existingByAppId.set(win.app_id, win);
    const running = activeApps.find((item) => item.app_id === win.app_id);
    if (running) {
      callbacks.onSyncDetached(running.app_id, running.workspace_id, win);
    }
  }

  const remembered = readRememberedDetachedApps().filter((entry) => entry.detached);
  for (const entry of remembered) {
    if (callbacks.isCancelled()) return;
    const matched =
      activeApps.find((item) => item.app_id === entry.appId) ??
      (entry.slug
        ? activeApps.find(
            (item) =>
              item.slug === entry.slug && sameAppScope(resolveAppScope(item), entry.scope),
          )
        : undefined);

    if (matched) {
      const alreadyOpen = existingByAppId.get(matched.app_id);
      if (alreadyOpen) {
        callbacks.onSyncDetached(matched.app_id, matched.workspace_id, alreadyOpen);
        upsertRememberedDetachedApp({
          appId: matched.app_id,
          slug: matched.slug ?? entry.slug,
          scope: resolveAppScope(matched),
          workspaceId: matched.workspace_id,
          title: matched.title,
          detached: true,
          x: alreadyOpen.x,
          y: alreadyOpen.y,
          width: alreadyOpen.width,
          height: alreadyOpen.height,
        });
        continue;
      }
      const opened = await openWorkspaceAppWindow({
        appId: matched.app_id,
        workspaceId: matched.workspace_id,
        title: matched.title,
        x: entry.x,
        y: entry.y,
        width: entry.width,
        height: entry.height,
      }).catch(() => null);
      if (callbacks.isCancelled()) return;
      if (opened) existingByAppId.set(matched.app_id, opened);
      callbacks.onSyncDetached(matched.app_id, matched.workspace_id, opened ?? undefined);
      upsertRememberedDetachedApp({
        appId: matched.app_id,
        slug: matched.slug ?? entry.slug,
        scope: resolveAppScope(matched),
        workspaceId: matched.workspace_id,
        title: matched.title,
        detached: true,
        x: opened?.x ?? entry.x,
        y: opened?.y ?? entry.y,
        width: opened?.width ?? entry.width,
        height: opened?.height ?? entry.height,
      });
      continue;
    }

    if (!entry.slug) continue;
    try {
      const launched = await launchWorkspaceApp(
        entry.slug,
        entry.scope,
        entry.workspaceId || undefined,
      );
      if (callbacks.isCancelled()) return;
      callbacks.onLaunched(launched);
      const opened = await openWorkspaceAppWindow({
        appId: launched.app_id,
        workspaceId: launched.workspace_id,
        title: launched.title,
        x: entry.x,
        y: entry.y,
        width: entry.width,
        height: entry.height,
      }).catch(() => null);
      if (callbacks.isCancelled()) return;
      if (opened) existingByAppId.set(launched.app_id, opened);
      callbacks.onSyncDetached(launched.app_id, launched.workspace_id, opened ?? undefined);
      upsertRememberedDetachedApp({
        appId: launched.app_id,
        slug: launched.slug ?? entry.slug,
        scope: resolveAppScope(launched),
        workspaceId: launched.workspace_id,
        title: launched.title,
        detached: true,
        x: opened?.x ?? entry.x,
        y: opened?.y ?? entry.y,
        width: opened?.width ?? entry.width,
        height: opened?.height ?? entry.height,
      });
    } catch (error) {
      const conflict = parseAppAlreadyRunningError(error);
      if (conflict && !callbacks.isCancelled()) {
        callbacks.onPendingAppId(conflict.app_id);
        const alreadyOpen = existingByAppId.get(conflict.app_id);
        const opened = alreadyOpen
          ? alreadyOpen
          : await openWorkspaceAppWindow({
              appId: conflict.app_id,
              workspaceId: entry.workspaceId,
              title: entry.title,
              x: entry.x,
              y: entry.y,
              width: entry.width,
              height: entry.height,
            }).catch(() => null);
        if (!callbacks.isCancelled()) {
          callbacks.onSyncDetached(conflict.app_id, entry.workspaceId, opened ?? undefined);
        }
      }
    }
  }
}
