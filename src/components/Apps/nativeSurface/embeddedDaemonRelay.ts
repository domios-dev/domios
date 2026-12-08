import { installDaemonRelay, type DaemonRelay } from "../../../lib/daemonRelay";
import type { PeerEvent } from "../../../lib/peerEventRail";
import { setWorkspaceAppsClientOverride } from "../../../lib/workspaceAppsClient";
import type { WorkspaceAppsClient } from "../../../lib/workspaceAppsTypes";
import {
  RELAYED_CLIENT_METHODS,
  RELAYED_COMMANDS,
  RELAYED_EVENTS,
  type ChildToHostMessage,
  type DaemonCall,
  type HostToChildMessage,
  type RelayedCommand,
  type RelayedEvent,
} from "./nativeSurfaceProtocol";

export interface EmbeddedRelayPort {
  send(message: ChildToHostMessage): Promise<void>;
  /** Resolves once host messages reach `handler`. */
  subscribe(handler: (message: HostToChildMessage) => void): Promise<unknown>;
}

function isOneOf(allowed: readonly string[], value: string): boolean {
  return allowed.includes(value);
}

/**
 * The child page's daemon access: calls and events go through the host page, so the child
 * holds no daemon connection (or credentials) of its own.
 */
export interface EmbeddedDaemonRelay extends DaemonRelay {
  /** The relayed methods of the workspace apps client for `peerId`. */
  client(peerId: string | null): Partial<WorkspaceAppsClient>;
}

export function createEmbeddedDaemonRelay(port: EmbeddedRelayPort): EmbeddedDaemonRelay {
  let nextId = 1;
  const calls = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  const subscriptions = new Map<number, (payload: unknown) => void>();
  const ready = port.subscribe((message) => {
    if (message.kind === "daemon-result") {
      const pending = calls.get(message.callId);
      if (!pending) return;
      calls.delete(message.callId);
      if (message.ok) pending.resolve(message.value);
      else pending.reject(new Error(message.error));
    } else if (message.kind === "daemon-event") {
      subscriptions.get(message.subId)?.(message.payload);
    }
  });

  const call = (daemonCall: DaemonCall): Promise<unknown> =>
    ready.then(
      () =>
        new Promise<unknown>((resolve, reject) => {
          const callId = nextId++;
          calls.set(callId, { resolve, reject });
          port.send({ kind: "daemon-call", callId, call: daemonCall }).catch((error: unknown) => {
            calls.delete(callId);
            reject(error instanceof Error ? error : new Error(String(error)));
          });
        }),
    );

  const subscribe = (event: string, peerId: string | null, receive: (payload: unknown) => void): Promise<() => void> => {
    if (!isOneOf(RELAYED_EVENTS, event)) return Promise.reject(new Error(`${event} is not relayed to app surfaces`));
    const subId = nextId++;
    subscriptions.set(subId, receive);
    const stop = () => {
      if (!subscriptions.delete(subId)) return;
      void port.send({ kind: "daemon-unlisten", subId }).catch(() => undefined);
    };
    return ready
      .then(() => port.send({ kind: "daemon-listen", subId, event: event as RelayedEvent, peerId }))
      .then(() => stop);
  };

  return {
    client(peerId: string | null): Partial<WorkspaceAppsClient> {
      return Object.fromEntries(
        RELAYED_CLIENT_METHODS.map((method) => [method, (...args: unknown[]) => call({ op: "client", method, peerId, args })]),
      ) as Partial<WorkspaceAppsClient>;
    },
    invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
      if (!isOneOf(RELAYED_COMMANDS, cmd)) return Promise.reject(new Error(`${cmd} is not available in an app surface`));
      return call({ op: "invoke", cmd: cmd as RelayedCommand, args: args ?? {} }) as Promise<T>;
    },
    listen<T>(event: string, handler: (received: { payload: T }) => void): Promise<() => void> {
      return subscribe(event, null, (payload) => handler({ payload: payload as T }));
    },
    observePeer(peerId: string, listener: (event: PeerEvent) => void): () => void {
      let stop: (() => void) | null = null;
      let stopped = false;
      void subscribe("workspace-app-message", peerId, (data) =>
        listener({ type: "workspace-app-message", data } as PeerEvent),
      ).then((release) => {
        if (stopped) release();
        else stop = release;
      });
      return () => {
        stopped = true;
        stop?.();
      };
    },
  };
}

/** Child page entry: every daemon call of the app bridge goes through the host from now on. */
export function installEmbeddedDaemonRelay(port: EmbeddedRelayPort): void {
  const relay = createEmbeddedDaemonRelay(port);
  installDaemonRelay(relay);
  setWorkspaceAppsClientOverride((peerId) => relay.client(peerId));
}
