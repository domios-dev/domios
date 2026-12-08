import { invoke, listen } from "../../../lib/bridge";
import { peerEventRail } from "../../../lib/peerEventRail";
import { resolveWorkspaceAppsClient } from "../../../lib/workspaceAppsClient";
import type { ChildToHostMessage, DaemonCall, HostToChildMessage } from "./nativeSurfaceProtocol";

/**
 * Host side of each surface's daemon relay: the host's one daemon connection serves the calls
 * and events of every child page. Keyed by surface, not slot, so a slot remount keeps it.
 */
interface SurfaceRelay {
  generation: number;
  subscriptions: Map<number, () => void>;
}

type Post = (key: string, message: HostToChildMessage) => void;

const relays = new Map<string, SurfaceRelay>();
let generations = 0;

function relayFor(key: string): SurfaceRelay {
  let relay = relays.get(key);
  if (!relay) {
    generations += 1;
    relay = { generation: generations, subscriptions: new Map() };
    relays.set(key, relay);
  }
  return relay;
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

/** Serves one relay message of surface `key`; false when `message` is not a relay message. */
export function handleSurfaceDaemonMessage(key: string, message: ChildToHostMessage, post: Post): boolean {
  switch (message.kind) {
    case "daemon-call": {
      const generation = relayFor(key).generation;
      // A result for a page that reloaded or went away meanwhile is dropped.
      const current = () => relays.get(key)?.generation === generation;
      const { callId } = message;
      void runDaemonCall(message.call).then(
        (value) => current() && post(key, { kind: "daemon-result", callId, ok: true, value: value ?? null }),
        (error: unknown) => current() && post(key, { kind: "daemon-result", callId, ok: false, error: errorText(error) }),
      );
      return true;
    }
    case "daemon-listen": {
      const relay = relayFor(key);
      if (relay.subscriptions.has(message.subId)) return true;
      const { subId, event } = message;
      const forward = (payload: unknown) => post(key, { kind: "daemon-event", subId, payload });
      if (message.peerId) {
        const stop = peerEventRail.observe(message.peerId, (peerEvent) => {
          if (peerEvent.type === event) forward((peerEvent as { data?: unknown }).data ?? null);
        });
        relay.subscriptions.set(subId, stop);
        return true;
      }
      let release: (() => void) | null = null;
      let released = false;
      relay.subscriptions.set(subId, () => {
        released = true;
        release?.();
      });
      void listen<unknown>(event, (received) => forward(received.payload))
        .then((unlisten) => {
          if (released) unlisten();
          else release = unlisten;
        })
        .catch(() => undefined);
      return true;
    }
    case "daemon-unlisten": {
      const relay = relays.get(key);
      relay?.subscriptions.get(message.subId)?.();
      relay?.subscriptions.delete(message.subId);
      return true;
    }
    default:
      return false;
  }
}

/** The surface's page went away (a reload or its webview closed): its subscriptions end. */
export function resetSurfaceDaemonRelay(key: string): void {
  const relay = relays.get(key);
  if (!relay) return;
  relays.delete(key);
  for (const release of relay.subscriptions.values()) release();
}

export function surfaceDaemonSubscriptionCount(key: string): number {
  return relays.get(key)?.subscriptions.size ?? 0;
}
