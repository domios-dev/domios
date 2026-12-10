import { invoke, listen } from "../../../lib/bridge";
import { peerEventRail } from "../../../lib/peerEventRail";
import { resolveWorkspaceAppsClient } from "../../../lib/workspaceAppsClient";
import {
  armEarlyAppEventCapture,
  claimEarlyAppEvents,
  disarmEarlyAppEventCapture,
  releaseEarlyAppEventSubscription,
} from "../appEarlyEventCapture";
import { traceDockEvent } from "../dockZoneTrace";
import type { ChildToHostMessage, DaemonCall, DaemonReply, HostToChildMessage } from "./nativeSurfaceProtocol";

/** The app a surface shows, as the host last sent it to the page. */
export interface SurfaceBinding {
  appId: string;
  peerId: string | null;
  controllerTabId: string | null;
}

/**
 * The host's one daemon connection serves each surface's page, for that surface's own app only.
 * An entry lives from the surface's mount to its unmount; messages for any other key are dropped.
 */
interface SurfaceRelay {
  appId: string;
  binding: SurfaceBinding | null;
  /** The page load the subscriptions belong to; a request from another one replaces it. */
  page: string | null;
  generation: number;
  subscriptions: Map<number, () => void>;
  /** Inspect frame ids registered by the current page, removed on unmount or page reload. */
  inspectFrames: Map<string, { peerId: string | null; frameId: string }>;
  /** The page's client calls reach the daemon in the order it sent them (state, frame updates). */
  clientCalls: Promise<unknown>;
}

type Post = (key: string, message: HostToChildMessage) => void;
type ListenMessage = Extract<ChildToHostMessage, { kind: "daemon-listen" }>;

export const MAX_SURFACE_SUBSCRIPTIONS = 16;

const relays = new Map<string, SurfaceRelay>();
let generations = 0;

function releaseAll(relay: SurfaceRelay): void {
  for (const release of relay.subscriptions.values()) release();
  relay.subscriptions.clear();
}

function releaseInspectFrames(relay: SurfaceRelay): void {
  if (relay.inspectFrames.size === 0) return;
  const frames = Array.from(relay.inspectFrames.values());
  relay.inspectFrames.clear();
  const appId = relay.appId;
  for (const { peerId, frameId } of frames) {
    relay.clientCalls = relay.clientCalls
      .then(() => {
        const client = resolveWorkspaceAppsClient(peerId);
        if (typeof client?.updateInspectFrame === "function") {
          return client.updateInspectFrame(appId, { frame_id: frameId, action: "remove" });
        }
        return undefined;
      })
      .catch(() => undefined);
  }
}

function trackInspectFrameCall(relay: SurfaceRelay, call: DaemonCall): void {
  if (call.op !== "client" || call.method !== "updateInspectFrame") return;
  const payload = call.args[1];
  if (typeof payload !== "object" || payload === null) return;
  const { frame_id, action } = payload as { frame_id?: unknown; action?: unknown };
  if (typeof frame_id !== "string" || frame_id.length === 0) return;
  const entryKey = `${call.peerId ?? "self"}:${frame_id}`;
  if (action === "upsert") {
    relay.inspectFrames.set(entryKey, { peerId: call.peerId, frameId: frame_id });
  } else if (action === "remove") {
    relay.inspectFrames.delete(entryKey);
  }
}

export function openSurfaceDaemonRelay(key: string, appId: string): void {
  const existing = relays.get(key);
  if (existing?.appId === appId) {
    armEarlyAppEventCapture(key, appId);
    return;
  }
  if (existing) {
    disarmEarlyAppEventCapture(key);
    releaseAll(existing);
    releaseInspectFrames(existing);
  }
  generations += 1;
  relays.set(key, {
    appId,
    binding: null,
    page: null,
    generation: generations,
    subscriptions: new Map(),
    inspectFrames: new Map(),
    clientCalls: Promise.resolve(),
  });
  armEarlyAppEventCapture(key, appId);
}

/** The surface's webview is gone: its subscriptions end and late replies are dropped. */
export function closeSurfaceDaemonRelay(key: string, options?: { preserveCapture?: boolean }): void {
  const relay = relays.get(key);
  if (!relay) {
    if (!options?.preserveCapture) disarmEarlyAppEventCapture(key);
    return;
  }
  relays.delete(key);
  releaseAll(relay);
  releaseInspectFrames(relay);
  if (options?.preserveCapture) {
    armEarlyAppEventCapture(key, relay.appId);
  } else {
    disarmEarlyAppEventCapture(key);
  }
}

/**
 * The first request of a new page load (a reload, or a webview recreated after a crash) ends
 * the previous page's subscriptions and drops its pending replies. Nothing else does: a page's
 * own requests may arrive before or after its ready message.
 */
function adoptPage(key: string, relay: SurfaceRelay, page: string): void {
  if (relay.page === page) return;
  const previous = relay.page;
  const released = relay.subscriptions.size;
  releaseAll(relay);
  releaseInspectFrames(relay);
  generations += 1;
  relay.generation = generations;
  relay.page = page;
  if (previous !== null) {
    armEarlyAppEventCapture(key, relay.appId);
    traceDockEvent({ cause: "relay-page", key, released });
  }
}

export function bindSurfaceDaemonRelay(key: string, binding: SurfaceBinding): void {
  const relay = relays.get(key);
  if (relay && binding.appId === relay.appId) relay.binding = binding;
}

/** The tab a surface may send chat to: its app's controller, in mesh form for a peer's app. */
function controllerTarget(binding: SurfaceBinding): string | null {
  const tabId = binding.controllerTabId;
  if (!tabId) return null;
  return binding.peerId && !tabId.startsWith("mesh:") ? `mesh:${binding.peerId}/${tabId}` : tabId;
}

/** Every relayed event names its app; a surface is sent only its own app's events. */
export function eventConcernsApp(payload: unknown, appId: string): boolean {
  return typeof payload === "object" && payload !== null && (payload as { app_id?: unknown }).app_id === appId;
}

/** Why `call` is refused for a surface bound as `binding`, or null when it may run. */
export function refuseDaemonCall(binding: SurfaceBinding | null, call: DaemonCall): string | null {
  if (!binding) return "the surface has no app yet";
  if (call.op === "invoke") {
    const target = controllerTarget(binding);
    return target !== null && call.args.tabId === target ? null : "chat goes only to the app's controller";
  }
  if (call.peerId !== binding.peerId) return "the call names another peer";
  const first = call.args[0];
  const subject = call.method === "openLink" ? (first as { caller_app_id?: unknown } | null)?.caller_app_id : first;
  return subject === binding.appId ? null : "the call names another app";
}

export function runDaemonCall(call: DaemonCall): Promise<unknown> {
  if (call.op === "invoke") return invoke(call.cmd, call.args);
  const client = resolveWorkspaceAppsClient(call.peerId);
  const method = client[call.method] as ((...args: unknown[]) => Promise<unknown>) | undefined;
  if (typeof method !== "function") return Promise.reject(new Error(`${call.method} is unavailable`));
  return method.apply(client, call.args);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function subscribe(
  key: string,
  relay: SurfaceRelay,
  message: ListenMessage,
  forward: (payload: unknown) => void,
  settled: (error: string | null) => void,
): void {
  const { subId, event, peerId } = message;
  if (peerId) {
    const stop = peerEventRail.observe(peerId, (peerEvent) => {
      if (peerEvent.type === event) forward((peerEvent as { data?: unknown }).data ?? null);
    });
    relay.subscriptions.set(subId, stop);
    settled(null);
    return;
  }
  let release: (() => void) | null = null;
  let released = false;
  let claimed = false;
  relay.subscriptions.set(subId, () => {
    released = true;
    if (claimed) {
      claimed = false;
      releaseEarlyAppEventSubscription(key, event);
    }
    release?.();
  });
  const listening = listen<unknown>(event, (received) => {
    forward(received.payload);
  });
  // `webListen` registers synchronously: claim before the microtask settles so an event
  // arriving in that window is never recorded by capture and forwarded a second time.
  claimed = true;
  for (const buffered of claimEarlyAppEvents(key, event)) {
    forward(buffered);
  }
  listening.then(
    (unlisten) => {
      if (released) {
        unlisten();
        return;
      }
      release = unlisten;
      settled(null);
    },
    (error: unknown) => {
      if (released) return;
      if (claimed) {
        claimed = false;
        releaseEarlyAppEventSubscription(key, event);
      }
      relay.subscriptions.delete(subId);
      settled(errorText(error));
    },
  );
}

/** Serves one relay message of surface `key`; false when `message` is not a relay message. */
export function handleSurfaceDaemonMessage(key: string, message: ChildToHostMessage, post: Post): boolean {
  if (message.kind !== "daemon-call" && message.kind !== "daemon-listen" && message.kind !== "daemon-unlisten") {
    return false;
  }
  const relay = relays.get(key);
  if (!relay) {
    traceDockEvent({ cause: "relay-dropped", key, kind: message.kind });
    return true;
  }
  adoptPage(key, relay, message.page);
  const generation = relay.generation;
  // A reply for a page that reloaded or went away meanwhile is dropped.
  const { page } = message;
  const reply = (answer: DaemonReply) => {
    if (relays.get(key) === relay && relay.generation === generation) post(key, { ...answer, page });
  };
  if (message.kind === "daemon-unlisten") {
    relay.subscriptions.get(message.subId)?.();
    relay.subscriptions.delete(message.subId);
    traceDockEvent({ cause: "relay-unlisten", key, subId: message.subId, subscriptions: relay.subscriptions.size });
    return true;
  }
  if (message.kind === "daemon-call") {
    const { callId } = message;
    const refusal = refuseDaemonCall(relay.binding, message.call);
    if (refusal) {
      reply({ kind: "daemon-result", callId, ok: false, error: refusal });
      return true;
    }
    const { call } = message;
    trackInspectFrameCall(relay, call);
    const result =
      call.op === "client" ? relay.clientCalls.then(() => runDaemonCall(call)) : runDaemonCall(call);
    if (call.op === "client") relay.clientCalls = result.catch(() => undefined);
    result.then(
      (value) => reply({ kind: "daemon-result", callId, ok: true, value: value ?? null }),
      (error: unknown) => reply({ kind: "daemon-result", callId, ok: false, error: errorText(error) }),
    );
    return true;
  }
  const { subId } = message;
  const settled = (error: string | null) =>
    reply(error === null ? { kind: "daemon-subscribed", subId, ok: true } : { kind: "daemon-subscribed", subId, ok: false, error });
  if (relay.subscriptions.has(subId)) return true;
  // This machine's events are open to every surface; a peer's only to that peer's app.
  if (message.peerId !== null && message.peerId !== relay.binding?.peerId) settled("the subscription names another peer");
  else if (relay.subscriptions.size >= MAX_SURFACE_SUBSCRIPTIONS) settled("too many subscriptions");
  else {
    const { event } = message;
    // Each forwarded message or inspect request is logged in DEV; drop progress is too chatty.
    const traced = event !== "workspace-app-drop-progress";
    subscribe(key, relay, message, (payload) => {
      if (!eventConcernsApp(payload, relay.appId)) return;
      if (traced) traceDockEvent({ cause: "relay-event", key, event, subId });
      reply({ kind: "daemon-event", subId, payload });
    }, settled);
    traceDockEvent({ cause: "relay-listen", key, event, subId, subscriptions: relay.subscriptions.size });
    return true;
  }
  traceDockEvent({ cause: "relay-subscribe-refused", key, event: message.event });
  return true;
}

export function surfaceDaemonSubscriptionCount(key: string): number {
  return relays.get(key)?.subscriptions.size ?? 0;
}
