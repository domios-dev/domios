import {
  DomiosControlCommandSchema,
  apiUrl,
  type DomiosControlCommand,
  type DomiosStudioStateSnapshot,
} from '../shared/api-contract';
import {
  OPEN_HANDLE_NAMES,
  validateOpenHandlePayload,
  type OpenHandleName,
  type OpenHandlePayload,
  type StudioTheme,
} from '../shared/schema';

export interface DomiosThemePayload {
  mode: StudioTheme;
  vars?: Record<string, string>;
}

export interface DomiosMessageMeta {
  handle?: string;
  senderTabId?: string;
  senderTabTitle?: string;
}

export interface DomiosControllerInfo {
  controllerTabId: string | null;
  controllerTabTitle: string | null;
}

export interface DomiosHostDragEvent {
  active: boolean;
  phase?: 'enter' | 'over' | 'leave' | 'drop';
  clientX?: number;
  clientY?: number;
  x?: number;
  y?: number;
  count?: number;
  kinds?: string[];
}

export interface DomiosBridgeFileEntry {
  path?: string;
  name?: string;
  size?: number;
  mime?: string;
  file?: File;
}

export interface DomiosHostFilesEvent {
  ok?: boolean;
  source?: string;
  dropId?: string;
  paths: string[];
  browserFiles?: File[];
  files?: DomiosBridgeFileEntry[];
  error?: string;
  message?: string;
  clientX?: number;
  clientY?: number;
}

export interface DomiosRevealResult {
  ok?: boolean;
  error?: string;
  code?: string;
}

export interface DomiosOpenAppPayload {
  slug: string;
  project?: string;
  object?: string;
  payload?: Record<string, unknown>;
}

export interface DomiosOpenAppOptions {
  object?: string;
  payload?: Record<string, unknown>;
}

export interface DomiosOpenAppResult {
  ok?: boolean;
  opened?: boolean;
  unsupported?: boolean;
  error?: string;
  code?: string;
}

export interface DomiosEmbedContext {
  mode: 'embed';
  embedId?: string;
  view: string;
  params?: Record<string, unknown>;
  readOnly?: boolean;
  sourceTabId?: string | null;
  live?: boolean;
  throttleMs?: number;
  height?: {
    min?: number;
    max?: number;
    current?: number;
  };
}

export interface DomiosEmbedStateSnapshot {
  status?: string;
  progress?: number | null;
  summary?: string;
  thumbnailUrl?: string;
  updatedAt?: string;
}

export interface DomiosHostApi {
  theme?: DomiosThemePayload;
  openHandles?: string[];
  controllerTabId?: string | null;
  controllerTabTitle?: string | null;
  isRemoteMesh?: boolean;
  isEmbed?: boolean;
  embed?: DomiosEmbedContext;
  appBasePath?: string;
  apiUrl?: (rel: string) => string;
  embedState?: (snapshot: DomiosEmbedStateSnapshot) => void;
  resize?: (heightPx: number) => void;
  onTheme: (cb: (theme: DomiosThemePayload) => void) => (() => void) | void;
  onMessage: (cb: (payload: unknown, meta?: DomiosMessageMeta) => void) => (() => void) | void;
  onHandle: (
    name: string,
    cb: (payload: unknown, meta?: DomiosMessageMeta) => void,
  ) => (() => void) | void;
  onDrag?: (cb: (event: DomiosHostDragEvent) => void) => (() => void) | void;
  onFiles?: (cb: (event: DomiosHostFilesEvent) => void) => (() => void) | void;
  revealPath?: (absPath: string) => Promise<DomiosRevealResult | void> | DomiosRevealResult | void;
  openApp?: (
    slugOrPayload: string | DomiosOpenAppPayload,
    options?: DomiosOpenAppOptions,
  ) => Promise<DomiosOpenAppResult | boolean | void> | DomiosOpenAppResult | boolean | void;
  setState: (state: DomiosStudioStateSnapshot) => void;
  sendToAgent?: (text: string) => void;
  action?: (name: string, payload?: unknown) => Promise<unknown> | void;
  ready: () => void;
}

declare global {
  interface Window {
    domios?: DomiosHostApi;
    __STUDIO_RENDER__?: (timeSec: number) => Promise<{
      ok: boolean;
      timeSec: number;
      activeClipIds: string[];
      missingAssets: string[];
    }>;
  }
}

export interface DomiosBridgeHandlers {
  getActiveProjectSlug: () => string | null;
  onThemeChange: (theme: StudioTheme, vars?: Record<string, string>) => void;
  onControlCommand: (command: DomiosControlCommand, meta?: DomiosMessageMeta) => void;
  onOpenHandle: (
    event: OpenHandlePayload,
    meta?: DomiosMessageMeta,
  ) => void;
  onControllerChange?: (info: DomiosControllerInfo) => void;
  onHostDrag?: (event: DomiosHostDragEvent) => void;
  onHostFiles?: (event: DomiosHostFilesEvent) => void;
}

export interface DomiosBridgeController {
  readonly isHostConnected: boolean;
  publishState: (snapshot: DomiosStudioStateSnapshot) => void;
  sendAction: (name: string, payload?: unknown) => void;
  sendToAgent: (text: string) => void;
  dispatchLocalHandle: (
    handle: OpenHandleName,
    payload: unknown,
    meta?: DomiosMessageMeta,
  ) => Promise<void>;
  dispose: () => void;
}

const STATE_THROTTLE_MS = 250; // <= 4 Hz per ADR Section 3.3
const MAX_STATE_BYTES = 16_000;
const appliedHostVarKeys = new Set<string>();

// Tracks whether host revealPath reported `reveal_local_only` (e.g. over Owner Mesh)
let revealBlockedLocalOnly = false;
const revealCapabilityListeners = new Set<() => void>();

function notifyRevealCapabilityChange(): void {
  for (const fn of revealCapabilityListeners) {
    try {
      fn();
    } catch {
      // ignore listener errors
    }
  }
}

export function subscribeRevealCapability(listener: () => void): () => void {
  revealCapabilityListeners.add(listener);
  return () => {
    revealCapabilityListeners.delete(listener);
  };
}

export function canRevealInFolder(): boolean {
  if (typeof window === 'undefined') return false;
  if (revealBlockedLocalOnly) return false;
  if (window.domios?.isRemoteMesh === true) return false;
  return typeof window.domios?.revealPath === 'function';
}

export async function revealPathViaHost(
  absPath: string,
): Promise<{ ok: boolean; localOnly?: boolean; error?: string }> {
  if (typeof window === 'undefined' || typeof window.domios?.revealPath !== 'function') {
    return { ok: false, error: 'reveal_unavailable' };
  }
  const clean = absPath.trim();
  if (!clean) {
    return { ok: false, error: 'missing_path' };
  }
  try {
    const result = await window.domios.revealPath(clean);
    if (
      result &&
      typeof result === 'object' &&
      (result.error === 'reveal_local_only' || result.code === 'reveal_local_only')
    ) {
      revealBlockedLocalOnly = true;
      notifyRevealCapabilityChange();
      return { ok: false, localOnly: true, error: 'reveal_local_only' };
    }
    if (result && typeof result === 'object' && result.ok === false) {
      return { ok: false, error: result.error || result.code || 'reveal_failed' };
    }
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err ?? '');
    const code =
      err && typeof err === 'object' && 'code' in err
        ? String((err as { code?: unknown }).code ?? '')
        : '';
    if (msg.includes('reveal_local_only') || code === 'reveal_local_only') {
      revealBlockedLocalOnly = true;
      notifyRevealCapabilityChange();
      return { ok: false, localOnly: true, error: 'reveal_local_only' };
    }
    return { ok: false, error: msg || 'reveal_failed' };
  }
}

export function formatLinkedAppName(appSlug: string): string {
  const clean = appSlug.trim();
  if (!clean) return 'linked app';
  return clean
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

export async function openLinkedApp(
  appSlug: string,
  projectId: string,
): Promise<{ opened: boolean; fallbackComment?: string }> {
  const cleanSlug = appSlug.trim();
  const cleanProject = projectId.trim();
  const fallbackComment = `Owner wants to edit linked audio ${cleanProject || cleanSlug}`;

  if (typeof window === 'undefined' || typeof window.domios?.openApp !== 'function') {
    return { opened: false, fallbackComment };
  }

  try {
    const result = await window.domios.openApp(cleanSlug, {
      object: cleanProject || cleanSlug,
      payload: cleanProject ? { project: cleanProject } : undefined,
    });
    if (result === false) {
      return { opened: false, fallbackComment };
    }
    if (result && typeof result === 'object') {
      const code = typeof result.code === 'string' ? result.code.toLowerCase() : '';
      const err = typeof result.error === 'string' ? result.error.toLowerCase() : '';
      if (
        result.unsupported === true ||
        result.ok === false ||
        result.opened === false ||
        code === 'unsupported' ||
        code === 'not_supported' ||
        err.includes('unsupported') ||
        Boolean(result.error)
      ) {
        return { opened: false, fallbackComment };
      }
    }
    return { opened: true };
  } catch {
    return { opened: false, fallbackComment };
  }
}

export function applyThemeToDocument(
  mode: StudioTheme,
  vars?: Record<string, string>,
): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.dataset.theme = mode;
  root.dataset.ctTheme = mode;
  root.style.colorScheme = mode;

  if (vars) {
    const incomingKeys = new Set<string>();
    for (const [key, value] of Object.entries(vars)) {
      if (key.startsWith('--ct-') && typeof value === 'string') {
        root.style.setProperty(key, value);
        incomingKeys.add(key);
        appliedHostVarKeys.add(key);
      }
    }
    for (const prevKey of Array.from(appliedHostVarKeys)) {
      if (!incomingKeys.has(prevKey)) {
        root.style.removeProperty(prevKey);
        appliedHostVarKeys.delete(prevKey);
      }
    }
  }
}

export function detectInitialTheme(): StudioTheme {
  if (typeof window === 'undefined') return 'dark';

  const params = new URLSearchParams(window.location.search);
  if (params.get('mode') === 'capture') {
    const queryTheme = params.get('theme');
    if (queryTheme === 'light' || queryTheme === 'dark') {
      return queryTheme;
    }
  }

  const hostMode = window.domios?.theme?.mode;
  if (hostMode === 'light' || hostMode === 'dark') {
    return hostMode;
  }

  const attr =
    document.documentElement.dataset.ctTheme ||
    document.documentElement.dataset.theme;
  if (attr === 'light' || attr === 'dark') {
    return attr;
  }

  if (window.matchMedia?.('(prefers-color-scheme: light)').matches) {
    return 'light';
  }
  return 'dark';
}

/**
 * Forwards an incoming Domios open-handle payload to the Managed App Backend
 * via strictly relative `./api/projects/:slug/handles` so agent mutations persist.
 */
async function forwardHandleToBackend(
  projectSlug: string,
  handle: OpenHandleName,
  payload: unknown,
  meta?: DomiosMessageMeta,
): Promise<void> {
  const endpoint = apiUrl(`projects/${encodeURIComponent(projectSlug)}/handles`);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        handle,
        payload,
        meta: meta ?? {},
      }),
    });
    if (!res.ok) {
      console.warn(
        `[domios-bridge] Handle "${handle}" forward returned HTTP ${res.status}`,
      );
    }
  } catch (err) {
    console.warn(
      `[domios-bridge] Failed to forward handle "${handle}" to backend:`,
      err,
    );
  }
}

/**
 * Initializes the Domios Workspace App bridge (`window.domios`) with a clean
 * standalone fallback when running outside a Domios iframe (local dev / Playwright).
 *
 * Registers `onTheme`, `onMessage`, and all declared `onHandle` listeners BEFORE
 * calling `window.domios.ready()` per ADR Section 3.3.
 */
export function createDomiosBridge(
  handlers: DomiosBridgeHandlers,
): DomiosBridgeController {
  const host = typeof window !== 'undefined' ? window.domios : undefined;
  const isHostConnected = Boolean(host && typeof host.ready === 'function');
  const unsubscribers: Array<() => void> = [];

  let disposed = false;
  let lastStateSentAt = 0;
  let pendingState: DomiosStudioStateSnapshot | null = null;
  let stateTimer: ReturnType<typeof setTimeout> | null = null;

  const handleIncomingOpenHandle = async (
    handleName: OpenHandleName,
    rawPayload: unknown,
    meta?: DomiosMessageMeta,
  ): Promise<void> => {
    if (disposed) return;

    let validated: OpenHandlePayload;
    try {
      validated = validateOpenHandlePayload(handleName, rawPayload);
    } catch (err) {
      console.warn(
        `[domios-bridge] Rejected invalid payload on handle "${handleName}":`,
        err,
      );
      return;
    }

    // Apply immediately in UI state for zero-latency live updates
    handlers.onOpenHandle(validated, meta);

    // Pure UI navigation handles do not need backend persistence
    if (handleName === 'open_project') {
      return;
    }

    // Forward durably to relative ./api/projects/:slug/handles
    const targetSlug =
      ('projectSlug' in validated.payload ? validated.payload.projectSlug : undefined) ||
      handlers.getActiveProjectSlug();
    if (targetSlug) {
      await forwardHandleToBackend(
        targetSlug,
        handleName,
        validated.payload,
        meta,
      );
    }
  };

  const handleThemeUpdate = (themeEvent: DomiosThemePayload | undefined) => {
    if (disposed || !themeEvent) return;
    const mode: StudioTheme = themeEvent.mode === 'light' ? 'light' : 'dark';
    applyThemeToDocument(mode, themeEvent.vars);
    handlers.onThemeChange(mode, themeEvent.vars);
  };

  const handleMessageUpdate = (payload: unknown, meta?: DomiosMessageMeta) => {
    if (disposed) return;

    // If a message carries an open-handle tag, let the handle listener process it
    if (
      meta?.handle &&
      (OPEN_HANDLE_NAMES as readonly string[]).includes(meta.handle)
    ) {
      return;
    }

    const parsedCmd = DomiosControlCommandSchema.safeParse(payload);
    if (parsedCmd.success) {
      handlers.onControlCommand(parsedCmd.data, meta);
    }
  };

  // Apply initial theme immediately and bump themeRevision via onThemeChange
  const initialTheme = detectInitialTheme();
  applyThemeToDocument(initialTheme, host?.theme?.vars);
  handlers.onThemeChange(initialTheme, host?.theme?.vars);

  const emitControllerInfo = (
    rawTabId: unknown,
    rawTabTitle: unknown,
  ) => {
    if (disposed || !handlers.onControllerChange) return;
    const controllerTabId =
      typeof rawTabId === 'string' && rawTabId.trim().length > 0
        ? rawTabId.trim()
        : null;
    const controllerTabTitle =
      typeof rawTabTitle === 'string' && rawTabTitle.trim().length > 0
        ? rawTabTitle.trim()
        : null;
    handlers.onControllerChange({ controllerTabId, controllerTabTitle });
  };

  if (host && (host.controllerTabId !== undefined || host.controllerTabTitle !== undefined)) {
    emitControllerInfo(host.controllerTabId, host.controllerTabTitle);
  }

  // Listen for Domios host `domios:init` / `domios:controller` postMessage frames
  // so we track controllerTabId & controllerTabTitle dynamically as controllers connect/disconnect.
  if (typeof window !== 'undefined') {
    const onWindowMessage = (ev: MessageEvent) => {
      if (disposed) return;
      const isEmbedded = window.parent && window.parent !== window;
      if (isEmbedded) {
        if (ev.source !== window.parent) return;
      } else if (ev.source !== window && ev.origin !== window.location.origin) {
        return;
      }
      const data = ev.data as Record<string, unknown> | null | undefined;
      if (!data || typeof data !== 'object') return;
      if (data.protocol !== 'domios.app/1') return;
      if (data.type === 'domios:init' || data.type === 'domios:controller') {
        const tabId = data.controllerTabId ?? data.controller_tab_id ?? null;
        const tabTitle =
          data.controllerTabTitle ??
          data.controller_tab_title ??
          data.controllerName ??
          data.controller_name ??
          null;
        emitControllerInfo(tabId, tabTitle);
      }
    };
    window.addEventListener('message', onWindowMessage);
    unsubscribers.push(() => window.removeEventListener('message', onWindowMessage));

    const onCustomController = (ev: Event) => {
      const custom = ev as CustomEvent<{
        controllerTabId?: string | null;
        controllerTabTitle?: string | null;
      }>;
      if (custom.detail) {
        emitControllerInfo(
          custom.detail.controllerTabId ?? null,
          custom.detail.controllerTabTitle ?? null,
        );
      }
    };
    window.addEventListener('domios-controller-change', onCustomController);
    unsubscribers.push(() =>
      window.removeEventListener('domios-controller-change', onCustomController),
    );
  }

  if (isHostConnected && host) {
    // 1. Register theme listener
    const unsubTheme = host.onTheme?.(handleThemeUpdate);
    if (typeof unsubTheme === 'function') unsubscribers.push(unsubTheme);

    // 2. Register general message listener
    const unsubMessage = host.onMessage?.(handleMessageUpdate);
    if (typeof unsubMessage === 'function') unsubscribers.push(unsubMessage);

    // 3. Register all declared open handles (render_progress, scene_register, timeline_sync, region_feedback, generation)
    for (const handleName of OPEN_HANDLE_NAMES) {
      const unsubHandle = host.onHandle?.(handleName, (payload, meta) => {
        void handleIncomingOpenHandle(handleName, payload, meta);
      });
      if (typeof unsubHandle === 'function') unsubscribers.push(unsubHandle);
    }

    // 3b. Register optional COD-3385 desktop shell drag & file drop listeners
    if (typeof host.onDrag === 'function' && handlers.onHostDrag) {
      const unsubDrag = host.onDrag((ev) => {
        if (disposed || !ev) return;
        const active =
          typeof ev.active === 'boolean'
            ? ev.active
            : ev.phase === 'enter' || ev.phase === 'over';
        handlers.onHostDrag?.({
          ...ev,
          active,
          clientX: typeof ev.clientX === 'number' ? ev.clientX : ev.x,
          clientY: typeof ev.clientY === 'number' ? ev.clientY : ev.y,
        });
      });
      if (typeof unsubDrag === 'function') unsubscribers.push(unsubDrag);
    }

    if (typeof host.onFiles === 'function' && handlers.onHostFiles) {
      const unsubFiles = host.onFiles((ev) => {
        if (disposed || !ev) return;
        const rawEntries = Array.isArray(ev.files) ? ev.files : [];
        const entryPaths = rawEntries
          .map((f) => (f && typeof f.path === 'string' ? f.path.trim() : ''))
          .filter((p) => p.length > 0);
        const legacyPaths = Array.isArray(ev.paths)
          ? ev.paths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
          : [];
        const paths = entryPaths.length > 0 ? entryPaths : legacyPaths;
        const browserFiles = rawEntries
          .map((f) => (f && f.file instanceof File ? f.file : null))
          .filter((f): f is File => f !== null);
        if (paths.length > 0 || browserFiles.length > 0 || ev.ok === false) {
          handlers.onHostFiles?.({
            ...ev,
            paths,
            ...(browserFiles.length > 0 ? { browserFiles } : {}),
          });
        }
      });
      if (typeof unsubFiles === 'function') unsubscribers.push(unsubFiles);
    }

    // 4. Signal readiness AFTER all listeners are attached
    host.ready();
  } else if (typeof window !== 'undefined') {
    // Standalone fallback: listen to optional domios-theme-change CustomEvents
    const onCustomTheme = (ev: Event) => {
      const custom = ev as CustomEvent<DomiosThemePayload>;
      if (custom.detail && (custom.detail.mode || custom.detail.vars)) {
        handleThemeUpdate({
          mode: custom.detail.mode ?? detectInitialTheme(),
          vars: custom.detail.vars,
        });
      }
    };
    window.addEventListener('domios-theme-change', onCustomTheme);
    unsubscribers.push(() =>
      window.removeEventListener('domios-theme-change', onCustomTheme),
    );
  }

  // Always support custom window events for COD-3385 drag/files testing in both host and standalone
  if (typeof window !== 'undefined') {
    const onCustomHostDrag = (ev: Event) => {
      if (disposed) return;
      const detail = (ev as CustomEvent<DomiosHostDragEvent>).detail;
      if (detail) {
        handlers.onHostDrag?.(detail);
      }
    };
    const onCustomHostFiles = (ev: Event) => {
      if (disposed) return;
      const detail = (ev as CustomEvent<DomiosHostFilesEvent>).detail;
      if (detail && Array.isArray(detail.paths) && detail.paths.length > 0) {
        handlers.onHostFiles?.(detail);
      }
    };
    window.addEventListener('domios-host-drag', onCustomHostDrag);
    window.addEventListener('domios-host-files', onCustomHostFiles);
    unsubscribers.push(() => {
      window.removeEventListener('domios-host-drag', onCustomHostDrag);
      window.removeEventListener('domios-host-files', onCustomHostFiles);
    });
  }

  const flushState = (snapshot: DomiosStudioStateSnapshot) => {
    if (disposed || !isHostConnected || !host?.setState) return;
    try {
      const serialized = JSON.stringify(snapshot);
      if (serialized.length > MAX_STATE_BYTES) {
        // Trim selectedClipIds to keep snapshot strictly bounded < 16 KiB
        const compact: DomiosStudioStateSnapshot = {
          ...snapshot,
          selectedClipIds: snapshot.selectedClipIds.slice(0, 12),
        };
        host.setState(compact);
      } else {
        host.setState(snapshot);
      }
      lastStateSentAt = Date.now();
    } catch (err) {
      console.warn('[domios-bridge] Failed to publish state snapshot:', err);
    }
  };

  const publishState = (snapshot: DomiosStudioStateSnapshot) => {
    if (disposed || !isHostConnected) return;
    const now = Date.now();
    const elapsed = now - lastStateSentAt;
    if (elapsed >= STATE_THROTTLE_MS) {
      if (stateTimer) {
        clearTimeout(stateTimer);
        stateTimer = null;
      }
      pendingState = null;
      flushState(snapshot);
    } else {
      pendingState = snapshot;
      if (!stateTimer) {
        stateTimer = setTimeout(() => {
          stateTimer = null;
          if (pendingState && !disposed) {
            const next = pendingState;
            pendingState = null;
            flushState(next);
          }
        }, STATE_THROTTLE_MS - elapsed);
      }
    }
  };

  return {
    isHostConnected,
    publishState,
    sendAction(name: string, payload?: unknown) {
      if (disposed) return;
      if (isHostConnected && host?.action) {
        host.action(name, payload);
      }
    },
    sendToAgent(text: string) {
      if (disposed) return;
      if (isHostConnected && host?.sendToAgent) {
        host.sendToAgent(text);
      }
    },
    dispatchLocalHandle: handleIncomingOpenHandle,
    dispose() {
      disposed = true;
      if (stateTimer) {
        clearTimeout(stateTimer);
        stateTimer = null;
      }
      pendingState = null;
      for (const unsub of unsubscribers) {
        try {
          unsub();
        } catch {
          // ignore cleanup errors
        }
      }
      unsubscribers.length = 0;
    },
  };
}
