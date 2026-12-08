import type { ActiveAppInstance } from "../../../lib/workspaceApps";
import type { AppInspectSnapshot } from "../workspaceAppAskModel";
import type { WorkspaceAppWindowMode } from "../workspaceAppWindowModel";

/**
 * Control channel between the host page and an embedded child page. Both ends are host code:
 * app bytes never cross it. The app bridge itself runs unchanged inside the child page.
 */
export const EVENT_HOST_TO_CHILD = "app-surface://host";
export const EVENT_CHILD_TO_HOST = "app-surface://child";

export interface EmbeddedSurfaceState {
  app: ActiveAppInstance;
  peerId: string | null;
  iframeUrl: string;
  identityKey: string;
  frameKey: string;
  controllerLabel: string | null;
  mode: WorkspaceAppWindowMode;
  visible: boolean;
  windowFocused: boolean | undefined;
  zIndex: number | undefined;
  themeVars: Record<string, string>;
  colorScheme: string;
  fontSize: string;
}

export type HostToChildMessage =
  | { kind: "state"; state: EmbeddedSurfaceState }
  | { kind: "ping"; seq: number }
  | { kind: "inspect"; requestId: number; timeoutMs: number }
  | { kind: "focus-app" };

export interface ForwardedShortcut {
  code: string;
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

export type ChildToHostMessage =
  | { kind: "ready" }
  /** The app's frame loaded or the page took a new size: a still taken before now may be stale. */
  | { kind: "content-ready" }
  | { kind: "alive"; seq: number }
  | { kind: "ask-shortcut" }
  | { kind: "notice"; notice: { kind: "info" | "warn"; text: string } | null }
  | { kind: "frame-health"; failedReload: { detail: string } | null }
  | { kind: "inspect-result"; requestId: number; snapshot: AppInspectSnapshot | null }
  | { kind: "open-app-placement"; appId: string; peerId: string | null }
  | { kind: "shortcut"; shortcut: ForwardedShortcut }
  | { kind: "focused" }
  | { kind: "release-focus" };

/** What the native shell delivers to the host: the sender's identity comes from its webview label. */
export interface ChildToHostEnvelope {
  key: string;
  message: ChildToHostMessage;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function parseShortcut(value: unknown): ForwardedShortcut | null {
  if (!isRecord(value)) return null;
  const { code, key, ctrlKey, metaKey, altKey, shiftKey } = value;
  if (typeof code !== "string" || typeof key !== "string" || code.length > 64 || key.length > 64) return null;
  if (![ctrlKey, metaKey, altKey, shiftKey].every((flag) => typeof flag === "boolean")) return null;
  return {
    code,
    key,
    ctrlKey: ctrlKey as boolean,
    metaKey: metaKey as boolean,
    altKey: altKey as boolean,
    shiftKey: shiftKey as boolean,
  };
}

/** Rebuilds a typed message from untrusted JSON, keeping only the declared fields. */
export function parseChildToHostMessage(value: unknown): ChildToHostMessage | null {
  if (!isRecord(value) || typeof value.kind !== "string") return null;
  switch (value.kind) {
    case "ready":
    case "content-ready":
    case "ask-shortcut":
    case "focused":
    case "release-focus":
      return { kind: value.kind };
    case "alive":
      return isFiniteInt(value.seq) ? { kind: "alive", seq: value.seq } : null;
    case "notice": {
      if (value.notice === null) return { kind: "notice", notice: null };
      if (!isRecord(value.notice)) return null;
      const { kind, text } = value.notice;
      if ((kind !== "info" && kind !== "warn") || typeof text !== "string") return null;
      return { kind: "notice", notice: { kind, text: text.slice(0, 500) } };
    }
    case "frame-health": {
      if (value.failedReload === null) return { kind: "frame-health", failedReload: null };
      if (!isRecord(value.failedReload) || typeof value.failedReload.detail !== "string") return null;
      return { kind: "frame-health", failedReload: { detail: value.failedReload.detail.slice(0, 500) } };
    }
    case "inspect-result":
      if (!isFiniteInt(value.requestId)) return null;
      return {
        kind: "inspect-result",
        requestId: value.requestId,
        snapshot: isRecord(value.snapshot) ? (value.snapshot as AppInspectSnapshot) : null,
      };
    case "open-app-placement":
      if (typeof value.appId !== "string" || !value.appId) return null;
      if (value.peerId !== null && typeof value.peerId !== "string") return null;
      return { kind: "open-app-placement", appId: value.appId, peerId: value.peerId };
    case "shortcut": {
      const shortcut = parseShortcut(value.shortcut);
      return shortcut ? { kind: "shortcut", shortcut } : null;
    }
    default:
      return null;
  }
}

export function parseHostToChildMessage(value: unknown): HostToChildMessage | null {
  if (!isRecord(value) || typeof value.kind !== "string") return null;
  switch (value.kind) {
    case "state":
      return isRecord(value.state) && isRecord(value.state.app) && typeof value.state.iframeUrl === "string"
        ? { kind: "state", state: value.state as unknown as EmbeddedSurfaceState }
        : null;
    case "ping":
      return isFiniteInt(value.seq) ? { kind: "ping", seq: value.seq } : null;
    case "inspect":
      return isFiniteInt(value.requestId) && isFiniteInt(value.timeoutMs)
        ? { kind: "inspect", requestId: value.requestId, timeoutMs: value.timeoutMs }
        : null;
    case "focus-app":
      return { kind: "focus-app" };
    default:
      return null;
  }
}

/**
 * Keys the child page hands back to the host while its own document (not the app frame) has
 * focus: modifier chords for host shortcuts. Escape releases focus back to the host instead.
 */
export function shouldForwardShortcut(event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey">): boolean {
  if (event.key === "Escape") return false;
  return event.ctrlKey || event.metaKey || event.altKey;
}
