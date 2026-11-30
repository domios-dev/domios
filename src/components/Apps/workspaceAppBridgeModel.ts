import type { ActiveAppInstance } from "../../lib/workspaceApps";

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
  theme: DomiosAppTheme;
}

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

function extractAppEntryAndQuery(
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

  if (app.source.kind === "dir") {
    const explicit = app.source.entry?.trim().replace(/^\/+/, "");
    if (explicit) {
      return { entry: explicit, search, hash };
    }
    const appPrefix = `/apps/${encodeURIComponent(app.app_id)}/`;
    const rawPrefix = `/apps/${app.app_id}/`;
    let fromUrl = parsedPath;
    if (fromUrl.startsWith(appPrefix)) {
      fromUrl = fromUrl.slice(appPrefix.length);
    } else if (fromUrl.startsWith(rawPrefix)) {
      fromUrl = fromUrl.slice(rawPrefix.length);
    } else {
      fromUrl = fromUrl.replace(/^\/+/, "");
    }
    return { entry: fromUrl || "index.html", search, hash };
  }

  if (app.source.kind === "backend") {
    const appPrefix = `/apps/${encodeURIComponent(app.app_id)}/`;
    const rawPrefix = `/apps/${app.app_id}/`;
    let fromUrl = parsedPath;
    if (fromUrl.startsWith(appPrefix)) {
      fromUrl = fromUrl.slice(appPrefix.length);
    } else if (fromUrl.startsWith(rawPrefix)) {
      fromUrl = fromUrl.slice(rawPrefix.length);
    } else {
      fromUrl = fromUrl.replace(/^\/+/, "");
    }
    return { entry: fromUrl, search, hash };
  }

  if (app.source.kind === "builtin") {
    const appPrefix = `/apps/${encodeURIComponent(app.app_id)}/`;
    const rawPrefix = `/apps/${app.app_id}/`;
    let fromUrl = parsedPath;
    if (fromUrl.startsWith(appPrefix)) {
      fromUrl = fromUrl.slice(appPrefix.length);
    } else if (fromUrl.startsWith(rawPrefix)) {
      fromUrl = fromUrl.slice(rawPrefix.length);
    } else {
      fromUrl = fromUrl.replace(/^\/+/, "");
    }
    return { entry: fromUrl || "index.html", search, hash };
  }

  return { entry: parsedPath.replace(/^\/+/, ""), search, hash };
}

export function buildMeshAppServeUrl(
  localAppOrigin: string,
  peerId: string,
  app: Pick<ActiveAppInstance, "app_id" | "source" | "serve_url">,
): string {
  const baseOrigin = localAppOrigin.replace(/\/+$/, "");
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

export function resolveWorkspaceAppIframeUrl(
  app: Pick<ActiveAppInstance, "app_id" | "source" | "serve_url" | "revision">,
  peerId: string | null,
  localAppOrigin: string | null,
  reloadNonce = 0,
): { serveUrl: string; iframeUrl: string } | null {
  if (!peerId) {
    return {
      serveUrl: app.serve_url,
      iframeUrl: buildAppIframeUrl(app.serve_url, app.revision, reloadNonce),
    };
  }
  if (!localAppOrigin) return null;
  const serveUrl = buildMeshAppServeUrl(localAppOrigin, peerId, app);
  return {
    serveUrl,
    iframeUrl: buildAppIframeUrl(serveUrl, app.revision, reloadNonce),
  };
}

export function appTargetOrigin(serveUrl: string): string {
  try {
    const parsed = new URL(serveUrl);
    if (parsed.origin && parsed.origin !== "null") return parsed.origin;
  } catch {
    return "*";
  }
  return "*";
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

export function buildDomiosInitMessage(app: ActiveAppInstance): DomiosInitMessage {
  return {
    protocol: DOMIOS_APP_PROTOCOL,
    type: "domios:init",
    appId: app.app_id,
    title: app.title,
    controllerTabId: app.controller_tab_id,
    openHandles: Array.isArray(app.open_handles) ? [...app.open_handles] : [],
    state: app.state ?? null,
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
