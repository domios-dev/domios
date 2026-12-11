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

/**
 * The child page has no daemon connection: the app bridge's daemon calls and events go through
 * the host, limited to what the bridge uses.
 */
export const RELAYED_CLIENT_METHODS = [
  "setState",
  "dropFiles",
  "revealPath",
  "submitInspectResult",
  "updateInspectFrame",
  "openLink",
] as const;
export type RelayedClientMethod = (typeof RELAYED_CLIENT_METHODS)[number];
export const RELAYED_COMMANDS = ["chat_send_text"] as const;
export type RelayedCommand = (typeof RELAYED_COMMANDS)[number];
export const RELAYED_EVENTS = [
  "workspace-app-message",
  "workspace-app-drop-progress",
  "workspace-app-inspect-request",
] as const;
export type RelayedEvent = (typeof RELAYED_EVENTS)[number];

export type DaemonCall =
  | { op: "client"; method: RelayedClientMethod; peerId: string | null; args: unknown[] }
  | { op: "invoke"; cmd: RelayedCommand; args: Record<string, unknown> };

/** The host's answers to a page's relay requests. */
export type DaemonReply =
  | { kind: "daemon-result"; callId: number; ok: true; value: unknown }
  | { kind: "daemon-result"; callId: number; ok: false; error: string }
  | { kind: "daemon-subscribed"; subId: number; ok: true }
  | { kind: "daemon-subscribed"; subId: number; ok: false; error: string }
  | { kind: "daemon-event"; subId: number; payload: unknown };

/** A reply names the page load it answers: a reloaded page reuses ids and ignores its predecessor's. */
export type AddressedDaemonReply = DaemonReply & { page: string };

export type HostToChildMessage =
  | { kind: "state"; state: EmbeddedSurfaceState }
  | AddressedDaemonReply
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
  | { kind: "release-focus" }
  | { kind: "daemon-call"; page: string; callId: number; call: DaemonCall }
  | { kind: "daemon-listen"; page: string; subId: number; event: RelayedEvent; peerId: string | null }
  | { kind: "daemon-unlisten"; page: string; subId: number };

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

function oneOf<T extends string>(allowed: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

function parsePeerId(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === "string" && value.length > 0 && value.length <= 200 ? value : undefined;
}

const MAX_RELAYED_ARGS = 4;

/** Each page load names itself, so the host tells a reloaded page's requests from its predecessor's. */
function isPageId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 64;
}

export function parseDaemonCall(value: unknown): DaemonCall | null {
  if (!isRecord(value)) return null;
  if (value.op === "client") {
    const peerId = parsePeerId(value.peerId);
    if (!oneOf(RELAYED_CLIENT_METHODS, value.method) || peerId === undefined) return null;
    if (!Array.isArray(value.args) || value.args.length > MAX_RELAYED_ARGS) return null;
    return { op: "client", method: value.method, peerId, args: value.args };
  }
  if (value.op === "invoke") {
    // chat_send_text is the only relayed command: exactly its tab and text go through.
    if (!oneOf(RELAYED_COMMANDS, value.cmd) || !isRecord(value.args)) return null;
    const { tabId, text } = value.args;
    if (typeof tabId !== "string" || typeof text !== "string") return null;
    return { op: "invoke", cmd: value.cmd, args: { tabId, text } };
  }
  return null;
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
    case "daemon-call": {
      const call = parseDaemonCall(value.call);
      if (!isPageId(value.page) || !isFiniteInt(value.callId) || !call) return null;
      return { kind: "daemon-call", page: value.page, callId: value.callId, call };
    }
    case "daemon-listen": {
      const peerId = parsePeerId(value.peerId);
      if (!isPageId(value.page) || !isFiniteInt(value.subId) || !oneOf(RELAYED_EVENTS, value.event) || peerId === undefined) {
        return null;
      }
      return { kind: "daemon-listen", page: value.page, subId: value.subId, event: value.event, peerId };
    }
    case "daemon-unlisten":
      if (!isPageId(value.page) || !isFiniteInt(value.subId)) return null;
      return { kind: "daemon-unlisten", page: value.page, subId: value.subId };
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
    case "daemon-result":
    case "daemon-subscribed":
    case "daemon-event": {
      const reply = parseDaemonReply(value);
      return reply && isPageId(value.page) ? { ...reply, page: value.page } : null;
    }
    default:
      return null;
  }
}

function parseDaemonReply(value: Record<string, unknown>): DaemonReply | null {
  switch (value.kind) {
    case "daemon-result":
      if (!isFiniteInt(value.callId)) return null;
      if (value.ok === true) return { kind: "daemon-result", callId: value.callId, ok: true, value: value.value };
      return typeof value.error === "string" ? { kind: "daemon-result", callId: value.callId, ok: false, error: value.error } : null;
    case "daemon-subscribed":
      if (!isFiniteInt(value.subId)) return null;
      if (value.ok === true) return { kind: "daemon-subscribed", subId: value.subId, ok: true };
      return typeof value.error === "string" ? { kind: "daemon-subscribed", subId: value.subId, ok: false, error: value.error } : null;
    case "daemon-event":
      return isFiniteInt(value.subId) ? { kind: "daemon-event", subId: value.subId, payload: value.payload } : null;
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
