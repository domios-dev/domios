import {
  applyThemeToDocument,
  detectInitialTheme,
  type DomiosEmbedContext,
  type DomiosEmbedStateSnapshot,
  type DomiosHostApi,
} from '../../bridge/domios-bridge';
import type { StudioTheme } from '../../shared/schema';

export type VideoStudioEmbedViewId =
  | 'shots'
  | 'timeline-range'
  | 'take-compare'
  | 'render-progress'
  | 'references';

export const EMBED_VIEW_IDS: readonly VideoStudioEmbedViewId[] = [
  'shots',
  'timeline-range',
  'take-compare',
  'render-progress',
  'references',
] as const;

export interface ParsedEmbedRoute {
  view: string;
  params: Record<string, unknown>;
  readOnly: boolean;
  live: boolean;
  throttleMs: number;
  embedId: string | null;
}

const MAX_PARAMS_BYTES = 4096;
const MAX_STATUS_LEN = 160;
const MAX_SUMMARY_LEN = 240;
const MAX_DATA_URI_BYTES = 64 * 1024;
const DEFAULT_THROTTLE_MS = 500;

export function isKnownEmbedView(view: string | null | undefined): view is VideoStudioEmbedViewId {
  return Boolean(view && (EMBED_VIEW_IDS as readonly string[]).includes(view));
}

export function extractEmbedViewFromPath(pathname: string): string | null {
  const clean = pathname.trim();
  if (!clean) return null;
  // Matches /embed/<view>, /apps/<id>/embed/<view>, /mesh-apps/<peer>/<id>/embed/<view>
  const match = clean.match(
    /(?:^|\/(?:mesh-apps\/[^/]+\/[^/]+|apps\/[^/]+))\/embed\/([a-z0-9][a-z0-9_-]{0,63})\/?$/i,
  );
  return match ? match[1].toLowerCase() : null;
}

export function parseEmbedParamsJson(raw: string | null | undefined): Record<string, unknown> {
  if (!raw || typeof raw !== 'string') return {};
  const trimmed = raw.trim();
  if (!trimmed) return {};
  if (new TextEncoder().encode(trimmed).byteLength > MAX_PARAMS_BYTES) {
    return {};
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore malformed params JSON; view renders calm validation state
  }
  return {};
}

export function detectEmbedRoute(
  loc?: { pathname?: string; search?: string } | null,
  domios?: Partial<DomiosHostApi> | null,
): ParsedEmbedRoute | null {
  const effectiveLoc =
    loc ??
    (typeof window !== 'undefined'
      ? { pathname: window.location.pathname, search: window.location.search }
      : { pathname: '', search: '' });
  const effectiveDomios =
    domios ?? (typeof window !== 'undefined' ? window.domios : undefined);

  const search = new URLSearchParams(effectiveLoc.search || '');
  const pathView = extractEmbedViewFromPath(effectiveLoc.pathname || '');
  const queryView = search.get('embed')?.trim().toLowerCase() || null;
  const hostEmbed: DomiosEmbedContext | undefined = effectiveDomios?.embed;
  const hostView = hostEmbed?.view?.trim().toLowerCase() || null;

  const view = pathView || queryView || (effectiveDomios?.isEmbed ? hostView : null);
  if (!view) return null;

  const queryParams = parseEmbedParamsJson(search.get('params'));
  const hostParams =
    hostEmbed?.params && typeof hostEmbed.params === 'object' && !Array.isArray(hostEmbed.params)
      ? hostEmbed.params
      : {};

  // Allow standalone convenience query params (?project=foo) when ?params= omitted
  const mergedParams: Record<string, unknown> = {
    ...queryParams,
    ...hostParams,
  };
  const standaloneProject = search.get('project')?.trim();
  if (standaloneProject && typeof mergedParams.project !== 'string') {
    mergedParams.project = standaloneProject;
  }

  const roQuery = search.get('readOnly')?.trim().toLowerCase();
  const readOnly =
    hostEmbed?.readOnly === true ||
    roQuery === '1' ||
    roQuery === 'true' ||
    roQuery === 'yes';

  const live = hostEmbed?.live === true || view === 'render-progress';
  const rawThrottle = typeof hostEmbed?.throttleMs === 'number' ? hostEmbed.throttleMs : DEFAULT_THROTTLE_MS;
  const throttleMs = Math.max(500, Math.min(5000, Math.round(rawThrottle)));

  return {
    view,
    params: mergedParams,
    readOnly,
    live,
    throttleMs,
    embedId: hostEmbed?.embedId ?? null,
  };
}

export function sanitizeEmbedStateSnapshot(
  snapshot: DomiosEmbedStateSnapshot,
): DomiosEmbedStateSnapshot {
  const out: DomiosEmbedStateSnapshot = {};
  if (typeof snapshot.status === 'string' && snapshot.status.trim()) {
    out.status = snapshot.status.trim().slice(0, MAX_STATUS_LEN);
  }
  if (snapshot.progress === null) {
    out.progress = null;
  } else if (typeof snapshot.progress === 'number' && Number.isFinite(snapshot.progress)) {
    out.progress = Math.max(0, Math.min(100, Math.round(snapshot.progress * 10) / 10));
  }
  if (typeof snapshot.summary === 'string' && snapshot.summary.trim()) {
    out.summary = snapshot.summary.trim().slice(0, MAX_SUMMARY_LEN);
  }
  if (typeof snapshot.thumbnailUrl === 'string' && snapshot.thumbnailUrl.trim()) {
    const url = snapshot.thumbnailUrl.trim();
    if (url.startsWith('data:')) {
      if (new TextEncoder().encode(url).byteLength <= MAX_DATA_URI_BYTES) {
        out.thumbnailUrl = url;
      }
    } else if (
      url.startsWith('/') ||
      url.startsWith('./') ||
      (typeof window !== 'undefined' && url.startsWith(window.location.origin))
    ) {
      out.thumbnailUrl = url;
    }
  }
  out.updatedAt = snapshot.updatedAt || new Date().toISOString();
  return out;
}

export interface EmbedActionGuard {
  readonly inFlight: boolean;
  send: (
    name: string,
    payload: Record<string, unknown> & { label: string },
  ) => Promise<{ ok: boolean; reason?: string }>;
}

/**
 * Creates a contract-compliant action dispatcher with readOnly enforcement
 * and one-in-flight guard per embed (no cooldown timers).
 */
export function createEmbedActionGuard(
  readOnly: boolean,
  domios?: Partial<DomiosHostApi> | null,
): EmbedActionGuard {
  let active = false;
  return {
    get inFlight() {
      return active;
    },
    async send(name, payload) {
      if (readOnly) {
        return { ok: false, reason: 'read_only' };
      }
      if (active) {
        return { ok: false, reason: 'in_flight' };
      }
      const host = domios ?? (typeof window !== 'undefined' ? window.domios : undefined);
      active = true;
      try {
        if (typeof host?.action === 'function') {
          await Promise.resolve(host.action(name, payload));
          return { ok: true };
        }
        return { ok: true, reason: 'standalone' };
      } catch (err) {
        return {
          ok: false,
          reason: err instanceof Error ? err.message : 'action_failed',
        };
      } finally {
        active = false;
      }
    },
  };
}

export async function openEmbedInApp(
  opts: {
    readOnly: boolean;
    object?: string;
    project?: string;
    view: string;
    extra?: Record<string, unknown>;
  },
  domios?: Partial<DomiosHostApi> | null,
): Promise<{ ok: boolean; reason?: string }> {
  if (opts.readOnly) {
    return { ok: false, reason: 'read_only' };
  }
  const host = domios ?? (typeof window !== 'undefined' ? window.domios : undefined);
  if (typeof host?.openApp !== 'function') {
    return { ok: false, reason: 'standalone' };
  }
  try {
    await Promise.resolve(
      host.openApp('video-studio', {
        object: opts.object || opts.project || undefined,
        payload: {
          project: opts.project,
          view: opts.view,
          ...(opts.extra ?? {}),
        },
      }),
    );
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : 'open_failed',
    };
  }
}

export function createThrottledEmbedStatePublisher(
  throttleMs = DEFAULT_THROTTLE_MS,
  domios?: Partial<DomiosHostApi> | null,
): {
  publish: (snapshot: DomiosEmbedStateSnapshot) => boolean;
  reset: () => void;
} {
  const effectiveThrottle = Math.max(500, Math.min(5000, Math.round(throttleMs)));
  let lastSentAt = 0;
  let lastSignature = '';

  return {
    publish(snapshot) {
      const clean = sanitizeEmbedStateSnapshot(snapshot);
      const sig = JSON.stringify({
        status: clean.status ?? null,
        progress: clean.progress ?? null,
        summary: clean.summary ?? null,
        thumbnailUrl: clean.thumbnailUrl ?? null,
      });
      const now = Date.now();
      if (sig === lastSignature && now - lastSentAt < effectiveThrottle * 4) {
        return false;
      }
      if (lastSentAt > 0 && now - lastSentAt < effectiveThrottle) {
        return false;
      }
      lastSentAt = now;
      lastSignature = sig;
      const host = domios ?? (typeof window !== 'undefined' ? window.domios : undefined);
      if (typeof host?.embedState === 'function') {
        host.embedState(clean);
        return true;
      }
      return false;
    },
    reset() {
      lastSentAt = 0;
      lastSignature = '';
    },
  };
}

export function initEmbedBridge(
  onThemeChange: (mode: StudioTheme, vars?: Record<string, string>) => void,
): () => void {
  const initialMode = detectInitialTheme();
  applyThemeToDocument(initialMode, typeof window !== 'undefined' ? window.domios?.theme?.vars : undefined);
  onThemeChange(initialMode, typeof window !== 'undefined' ? window.domios?.theme?.vars : undefined);

  if (typeof window === 'undefined') return () => {};
  const host = window.domios;
  if (!host) return () => {};

  const unsub =
    typeof host.onTheme === 'function'
      ? host.onTheme((payload) => {
          const mode: StudioTheme = payload?.mode === 'light' ? 'light' : 'dark';
          applyThemeToDocument(mode, payload?.vars);
          onThemeChange(mode, payload?.vars);
        })
      : undefined;

  if (typeof host.ready === 'function') {
    host.ready();
  }

  return () => {
    if (typeof unsub === 'function') unsub();
  };
}
