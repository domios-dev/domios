// i18n-ignore-file: programmatic JSON-RPC bridge error payloads returned to app iframes
import type {
  ActiveAppInstance,
  RevealWorkspaceAppPathResult,
} from "../../lib/workspaceApps";

export const DOMIOS_APP_PROTOCOL = "domios.app/1" as const;

export const APP_THEME_VAR_NAMES = [
  "--ct-bg",
  "--ct-fg",
  "--ct-surface",
  "--ct-bg-elev",
  "--ct-bg-hover",
  "--ct-bg-active",
  "--ct-bg-selected",
  "--ct-sidebar-bg",
  "--ct-titlebar-bg",
  "--ct-border",
  "--ct-border-subtle",
  "--ct-border-default",
  "--ct-input-border",
  "--ct-hover",
  "--ct-active",
  "--ct-accent",
  "--ct-on-accent",
  "--ct-muted",
  "--ct-muted-fg",
  "--ct-ok",
  "--ct-warn",
  "--ct-err",
  "--ct-red",
  "--ct-green",
  "--ct-yellow",
  "--ct-blue",
  "--ct-font-ui",
  "--ct-font-mono",
  "--ct-font-size-sm",
  "--ct-font-size-meta",
  "--ct-font-size-lg",
  "--ct-ease-liquid-breathe",
  "--ct-ease-decel",
  "--ct-duration-fast",
  "--ct-duration-normal",
] as const;

export const MAX_APP_MESSAGE_CHARS = 4000;

export interface DomiosAppTheme {
  mode: "light" | "dark";
  vars: Record<string, string>;
}

export interface DomiosInitMessage {
  protocol: typeof DOMIOS_APP_PROTOCOL;
  type: "domios:init";
  appId: string;
  title: string;
  controllerTabId: string | null;
  openHandles: string[];
  state: unknown;
  isRemoteMesh: boolean;
  isDesktop?: boolean;
  theme: DomiosAppTheme;
}

export type DomiosRevealResultMessage =
  | {
      protocol: typeof DOMIOS_APP_PROTOCOL;
      type: "domios:reveal-result";
      id: number;
      ok: true;
    }
  | {
      protocol: typeof DOMIOS_APP_PROTOCOL;
      type: "domios:reveal-result";
      id: number;
      ok: false;
      error: string;
      message: string;
    };

export interface DomiosThemeMessage {
  protocol: typeof DOMIOS_APP_PROTOCOL;
  type: "domios:theme";
  theme: DomiosAppTheme;
}

export interface DomiosThemeSyncMessage {
  protocol: typeof DOMIOS_APP_PROTOCOL;
  type: "theme";
  theme: "light" | "dark";
  vars: Record<string, string>;
}

export interface DomiosAppMessageMeta {
  handle?: string | null;
  sender_tab_id?: string | null;
  sender_tab_title?: string | null;
}

export interface DomiosAppPayloadMessage {
  protocol: typeof DOMIOS_APP_PROTOCOL;
  type: "domios:message";
  handle: string | null;
  sender_tab_id: string | null;
  sender_tab_title: string | null;
  payload: unknown;
}

export function buildAppIframeUrl(
  serveUrl: string,
  revision: number,
  reloadNonce = 0,
): string {
  try {
    const parsed = new URL(serveUrl);
    parsed.searchParams.set("rev", String(revision));
    if (reloadNonce > 0) {
      parsed.searchParams.set("reload", String(reloadNonce));
    }
    return parsed.toString();
  } catch {
    const hashIndex = serveUrl.indexOf("#");
    const base = hashIndex >= 0 ? serveUrl.slice(0, hashIndex) : serveUrl;
    const hash = hashIndex >= 0 ? serveUrl.slice(hashIndex) : "";
    const sep = base.includes("?") ? "&" : "?";
    const noncePart = reloadNonce > 0 ? `&reload=${encodeURIComponent(String(reloadNonce))}` : "";
    return `${base}${sep}rev=${encodeURIComponent(String(revision))}${noncePart}${hash}`;
  }
}

export function extractAppEntryAndQuery(
  app: Pick<ActiveAppInstance, "app_id" | "source" | "serve_url">,
): { entry: string; search: string; hash: string } {
  let parsedPath = "";
  let search = "";
  let hash = "";
  try {
    const parsed = new URL(app.serve_url);
    parsedPath = parsed.pathname;
    search = parsed.search;
    hash = parsed.hash;
  } catch {
    parsedPath = "";
  }

  const source = app.source;
  switch (source.kind) {
    case "dir": {
      const explicit = source.entry?.trim().replace(/^\/+/, "");
      const entry = explicit || stripAppMount(parsedPath, app.app_id) || "index.html";
      return { entry, search, hash };
    }
    case "builtin":
    case "core":
      return { entry: stripAppMount(parsedPath, app.app_id) || "index.html", search, hash };
    case "backend":
      return { entry: stripAppMount(parsedPath, app.app_id), search, hash };
    // An external URL has no app mount: its own path is what the owner proxies.
    case "url":
    // Surfaces are native views with no served content.
    case "surface":
      return { entry: parsedPath.replace(/^\/+/, ""), search, hash };
    default: {
      const unhandled: never = source;
      throw new Error(`Unknown workspace app source: ${JSON.stringify(unhandled)}`);
    }
  }
}

function stripAppMount(path: string, appId: string): string {
  for (const prefix of [`/apps/${encodeURIComponent(appId)}/`, `/apps/${appId}/`]) {
    if (path.startsWith(prefix)) return path.slice(prefix.length);
  }
  return path.replace(/^\/+/, "");
}

export function buildMeshAppServeUrl(
  remoteAppOrigin: string,
  peerId: string,
  app: Pick<ActiveAppInstance, "app_id" | "source" | "serve_url">,
): string {
  const baseOrigin = remoteAppOrigin.replace(/\/+$/, "");
  const { entry, search, hash } = extractAppEntryAndQuery(app);
  const encodedEntry = entry
    ? entry
        .split("/")
        .filter(Boolean)
        .map((segment) => {
          try {
            return encodeURIComponent(decodeURIComponent(segment));
          } catch {
            return encodeURIComponent(segment);
          }
        })
        .join("/")
    : "";
  const basePath = `/mesh-apps/${encodeURIComponent(peerId)}/${encodeURIComponent(app.app_id)}`;
  const fullPath = encodedEntry ? `${basePath}/${encodedEntry}` : `${basePath}/`;
  return `${baseOrigin}${fullPath}${search}${hash}`;
}

/**
 * URL a frame loads for `app`: the daemon-issued `frame_url` locally, or the remote app's path on
 * its own local Mesh site. `serve_url` is for processes and is never framed (on Windows it is the
 * loopback IP shared by every app, so framing it would collapse per-app isolation).
 */
export function resolveWorkspaceAppIframeUrl(
  app: Pick<ActiveAppInstance, "app_id" | "source" | "serve_url" | "frame_url" | "revision">,
  peerId: string | null,
  remoteAppOrigin: string | null,
  reloadNonce = 0,
): { frameUrl: string; iframeUrl: string } | null {
  if (!peerId) {
    if (!app.frame_url) return null;
    return {
      frameUrl: app.frame_url,
      iframeUrl: buildAppIframeUrl(app.frame_url, app.revision, reloadNonce),
    };
  }
  if (!remoteAppOrigin || app.source.kind === "surface") return null;
  const frameUrl = buildMeshAppServeUrl(remoteAppOrigin, peerId, app);
  return {
    frameUrl,
    iframeUrl: buildAppIframeUrl(frameUrl, app.revision, reloadNonce),
  };
}

/**
 * The exact origin of an app's frame, or null when its URL has none (unparsable, opaque).
 * Fails closed: the bridge never posts to, or trusts, a frame without a concrete origin.
 */
export function appTargetOrigin(frameUrl: string): string | null {
  try {
    const parsed = new URL(frameUrl);
    return parsed.origin && parsed.origin !== "null" ? parsed.origin : null;
  } catch {
    return null;
  }
}

/** A frame that navigated away from its app's own origin loses the bridge. */
export function isAppMessageOrigin(eventOrigin: string, frameUrl: string): boolean {
  const expected = appTargetOrigin(frameUrl);
  return expected !== null && eventOrigin === expected;
}

export type AppFrameBridgeAuth =
  | { mode: "origin"; frameUrl: string }
  | { mode: "opaque-nonce"; nonce: string };

/**
 * Remote ticketed frames run with an opaque origin (`"null"`) and prove document identity via a
 * per-frame secret nonce injected into their ticketed `bridge.js`. Desktop/local frames never use
 * this path and keep the strict concrete-origin check in {@link isAppMessageOrigin}.
 */
export function isAuthorizedOpaqueBridgeHandshake(
  eventOrigin: string,
  messageNonce: unknown,
  expectedNonce: string | null | undefined,
): boolean {
  return (
    eventOrigin === "null" &&
    typeof expectedNonce === "string" &&
    expectedNonce.length > 0 &&
    typeof messageNonce === "string" &&
    messageNonce === expectedNonce
  );
}

export function isAuthorizedAppMessage(
  eventOrigin: string,
  auth: AppFrameBridgeAuth,
  messageNonce?: unknown,
): boolean {
  if (auth.mode === "origin") {
    return isAppMessageOrigin(eventOrigin, auth.frameUrl);
  }
  return isAuthorizedOpaqueBridgeHandshake(eventOrigin, messageNonce, auth.nonce);
}

export function collectDomiosTheme(): DomiosAppTheme {
  const root = document.documentElement;
  const computed = getComputedStyle(root);
  const vars: Record<string, string> = {};
  for (let i = 0; i < root.style.length; i += 1) {
    const name = root.style.item(i);
    if (!name.startsWith("--ct-")) continue;
    const value = root.style.getPropertyValue(name).trim() || computed.getPropertyValue(name).trim();
    if (value) vars[name] = value;
  }
  for (const name of APP_THEME_VAR_NAMES) {
    if (vars[name]) continue;
    const value = computed.getPropertyValue(name).trim();
    if (value) vars[name] = value;
  }
  const mode = root.dataset.ctTheme === "light" || root.style.colorScheme === "light"
    ? "light"
    : "dark";
  return { mode, vars };
}

export function buildDomiosInitMessage(
  app: ActiveAppInstance,
  options?: { isRemoteMesh?: boolean },
): DomiosInitMessage {
  return {
    protocol: DOMIOS_APP_PROTOCOL,
    type: "domios:init",
    appId: app.app_id,
    title: app.title,
    controllerTabId: app.controller_tab_id,
    openHandles: Array.isArray(app.open_handles) ? [...app.open_handles] : [],
    state: app.state ?? null,
    isRemoteMesh: options?.isRemoteMesh === true,
    isDesktop: typeof window !== "undefined" && "__TAURI_INTERNALS__" in window,
    theme: collectDomiosTheme(),
  };
}

export function buildDomiosThemeMessage(): DomiosThemeMessage {
  return {
    protocol: DOMIOS_APP_PROTOCOL,
    type: "domios:theme",
    theme: collectDomiosTheme(),
  };
}

export function buildDomiosThemeSyncMessage(): DomiosThemeSyncMessage {
  const collected = collectDomiosTheme();
  return {
    protocol: DOMIOS_APP_PROTOCOL,
    type: "theme",
    theme: collected.mode,
    vars: collected.vars,
  };
}

export function buildDomiosPayloadMessage(
  payload: unknown,
  meta?: DomiosAppMessageMeta,
): DomiosAppPayloadMessage {
  return {
    protocol: DOMIOS_APP_PROTOCOL,
    type: "domios:message",
    handle: meta?.handle ?? null,
    sender_tab_id: meta?.sender_tab_id ?? null,
    sender_tab_title: meta?.sender_tab_title ?? null,
    payload,
  };
}

export function isAcceptedInboundProtocol(protocol: unknown): boolean {
  return protocol === undefined || protocol === DOMIOS_APP_PROTOCOL;
}

function clampText(text: string): string {
  return text.length > MAX_APP_MESSAGE_CHARS
    ? `${text.slice(0, MAX_APP_MESSAGE_CHARS - 1)}…`
    : text;
}

export function formatAppOutboundMessage(
  app: Pick<ActiveAppInstance, "app_id" | "title">,
  data: Record<string, unknown>,
): string | null {
  if (data.type === "domios:send") {
    if (typeof data.text !== "string") return null;
    const trimmed = data.text.trim();
    if (!trimmed) return null;
    return clampText(`[App "${app.title}" (${app.app_id})] ${trimmed}`);
  }
  if (data.type === "domios:action") {
    if (typeof data.action !== "string") return null;
    const action = data.action.trim();
    if (!action) return null;
    let payloadPart = "";
    if (data.payload !== undefined) {
      try {
        payloadPart = `\n${JSON.stringify(data.payload)}`;
      } catch {
        payloadPart = "";
      }
    }
    return clampText(`[App "${app.title}" (${app.app_id}) action: ${action}]${payloadPart}`);
  }
  return null;
}

/**
 * Host-observed user intent captured synchronously when a `domios:reveal` frame arrives.
 * Flags sent by the untrusted app iframe are never consulted.
 */
export interface AppRevealIntent {
  shown: boolean;
  frameFocused: boolean;
  activated: boolean;
}

export function hasAppRevealGesture(intent: AppRevealIntent): boolean {
  return intent.shown && intent.frameFocused && intent.activated;
}

export const APP_REVEAL_COOLDOWN_MS = 500;

export function createAppRevealGate(now: () => number = () => Date.now()) {
  let busy = false;
  let quietUntil = 0;
  return {
    claim(): boolean {
      if (busy || now() < quietUntil) return false;
      busy = true;
      return true;
    },
    release(acted: boolean) {
      busy = false;
      if (acted) quietUntil = now() + APP_REVEAL_COOLDOWN_MS;
    },
  };
}

export type AppRevealGate = ReturnType<typeof createAppRevealGate>;

export type AppRevealOutcome =
  | { ok: true }
  | { ok: false; error: string; message: string };

export interface HandleAppRevealParams {
  appId: string;
  rawPath: unknown;
  isRemoteMesh: boolean;
  intent: AppRevealIntent;
  gate: AppRevealGate;
  isCurrent: () => boolean;
  admitPath: (appId: string, path: string) => Promise<RevealWorkspaceAppPathResult>;
  revealNative: ((path: string) => Promise<void>) | null;
}

export function buildDomiosRevealResultMessage(
  id: number,
  outcome: AppRevealOutcome,
): DomiosRevealResultMessage {
  if (outcome.ok) {
    return {
      protocol: DOMIOS_APP_PROTOCOL,
      type: "domios:reveal-result",
      id,
      ok: true,
    };
  }
  return {
    protocol: DOMIOS_APP_PROTOCOL,
    type: "domios:reveal-result",
    id,
    ok: false,
    error: outcome.error,
    message: outcome.message,
  };
}

export async function handleAppRevealRequest({
  appId,
  rawPath,
  isRemoteMesh,
  intent,
  gate,
  isCurrent,
  admitPath,
  revealNative,
}: HandleAppRevealParams): Promise<AppRevealOutcome> {
  if (isRemoteMesh) {
    return {
      ok: false,
      error: "reveal_local_only",
      message: "Show in folder is only available on the local machine",
    };
  }
  if (!hasAppRevealGesture(intent)) {
    return {
      ok: false,
      error: "gesture_required",
      message: "Show in folder requires a direct user gesture in the app",
    };
  }
  if (!revealNative) {
    return {
      ok: false,
      error: "reveal_unavailable",
      message: "Show in folder is only available in the desktop app",
    };
  }
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    return {
      ok: false,
      error: "invalid_path",
      message: "A non-empty file path is required",
    };
  }
  if (!gate.claim()) {
    return {
      ok: false,
      error: "busy",
      message: "A reveal request is already in progress",
    };
  }
  let acted = false;
  try {
    const admitted = await admitPath(appId, rawPath);
    if (!admitted.ok) {
      return {
        ok: false,
        error: admitted.error,
        message: admitted.message,
      };
    }
    if (!isCurrent()) {
      return {
        ok: false,
        error: "stale",
        message: "App frame changed before reveal completed",
      };
    }
    acted = true;
    await revealNative(admitted.path);
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: "reveal_failed",
      message: err instanceof Error ? err.message : "Unable to reveal file",
    };
  } finally {
    gate.release(acted);
  }
}
