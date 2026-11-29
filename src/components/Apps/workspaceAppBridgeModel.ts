import type { ActiveAppInstance } from "../../lib/workspaceApps";

export const DOMIOS_APP_PROTOCOL = "domios.app/1" as const;

export const APP_THEME_VAR_NAMES = [
  "--ct-bg",
  "--ct-fg",
  "--ct-surface",
  "--ct-border",
  "--ct-accent",
  "--ct-muted-fg",
  "--ct-font-ui",
  "--ct-font-mono",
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
  theme: DomiosAppTheme;
}

export interface DomiosThemeMessage {
  protocol: typeof DOMIOS_APP_PROTOCOL;
  type: "domios:theme";
  theme: DomiosAppTheme;
}

export interface DomiosAppPayloadMessage {
  protocol: typeof DOMIOS_APP_PROTOCOL;
  type: "domios:message";
  payload: unknown;
}

export function buildAppIframeUrl(serveUrl: string, revision: number): string {
  try {
    const parsed = new URL(serveUrl);
    parsed.searchParams.set("rev", String(revision));
    return parsed.toString();
  } catch {
    const hashIndex = serveUrl.indexOf("#");
    const base = hashIndex >= 0 ? serveUrl.slice(0, hashIndex) : serveUrl;
    const hash = hashIndex >= 0 ? serveUrl.slice(hashIndex) : "";
    const sep = base.includes("?") ? "&" : "?";
    return `${base}${sep}rev=${encodeURIComponent(String(revision))}${hash}`;
  }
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
  for (const name of APP_THEME_VAR_NAMES) {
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

export function buildDomiosPayloadMessage(payload: unknown): DomiosAppPayloadMessage {
  return {
    protocol: DOMIOS_APP_PROTOCOL,
    type: "domios:message",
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
