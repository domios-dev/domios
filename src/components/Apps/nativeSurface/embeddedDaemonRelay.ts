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
  type RelayedClientMethod,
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

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

// Every client method: the ones not relayed reject here, never reaching a daemon transport.
const CLIENT_METHODS: Record<keyof WorkspaceAppsClient, true> = {
  list: true,
  open: true,
  launch: true,
  install: true,
  uninstall: true,
  save: true,
  ask: true,
  bind: true,
  setHandles: true,
  post: true,
  setState: true,
  getState: true,
  reload: true,
  dock: true,
  undock: true,
  focus: true,
  close: true,
  deleteSaved: true,
  fork: true,
  unfork: true,
  exportDomapp: true,
  previewDomappImport: true,
  importDomapp: true,
  revealPath: true,
  openLink: true,
  dropFiles: true,
  updateInspectFrame: true,
  submitInspectResult: true,
  updatePlacementHost: true,
  submitPlacementResult: true,
  localOrigin: true,
  releaseLocalOrigin: true,
  requestRemoteFrame: true,
  revokeRemoteFrame: true,
};

/**
 * The child page's daemon access: calls and events go through the host page, so the child
 * holds no daemon connection (or credentials) of its own.
 */
export interface EmbeddedDaemonRelay extends DaemonRelay {
  /** The whole workspace apps client for `peerId`: relayed methods, the rest refused. */
  client(peerId: string | null): Partial<WorkspaceAppsClient>;
}

interface PendingSubscription {
  resolve: () => void;
  reject: (error: Error) => void;
}

function newPageId(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/** `page` names this page load: the host ends a predecessor's subscriptions on its first request. */
export function createEmbeddedDaemonRelay(port: EmbeddedRelayPort, page: string = newPageId()): EmbeddedDaemonRelay {
  let nextId = 1;
  const calls = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  const subscriptions = new Map<number, (payload: unknown) => void>();
  const pendingSubscriptions = new Map<number, PendingSubscription>();
  const ready = port.subscribe((message) => {
    if ("page" in message && message.page !== page) return;
    if (message.kind === "daemon-result") {
      const pending = calls.get(message.callId);
      if (!pending) return;
      calls.delete(message.callId);
      if (message.ok) pending.resolve(message.value);
      else pending.reject(new Error(message.error));
    } else if (message.kind === "daemon-subscribed") {
      const pending = pendingSubscriptions.get(message.subId);
      if (!pending) return;
      pendingSubscriptions.delete(message.subId);
      if (message.ok) pending.resolve();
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
          port.send({ kind: "daemon-call", page, callId, call: daemonCall }).catch((error: unknown) => {
            calls.delete(callId);
            reject(asError(error));
          });
        }),
    );

  /** Resolves once the host listens, so no event sent after it can be missed. */
  const subscribe = (event: string, peerId: string | null, receive: (payload: unknown) => void): Promise<() => void> => {
    if (!isOneOf(RELAYED_EVENTS, event)) return Promise.reject(new Error(`${event} is not relayed to app surfaces`));
    const subId = nextId++;
    subscriptions.set(subId, receive);
    const stop = () => {
      if (!subscriptions.delete(subId)) return;
      void port.send({ kind: "daemon-unlisten", page, subId }).catch(() => undefined);
    };
    const subscribed = new Promise<void>((resolve, reject) => pendingSubscriptions.set(subId, { resolve, reject }));
    return ready
      .then(() => port.send({ kind: "daemon-listen", page, subId, event: event as RelayedEvent, peerId }))
      .then(() => subscribed)
      .then(
        () => stop,
        (error: unknown) => {
          subscriptions.delete(subId);
          pendingSubscriptions.delete(subId);
          throw asError(error);
        },
      );
  };

  const refused = (method: string) => () => Promise.reject(new Error(`${method} is not available in an app surface`));

  return {
    client(peerId: string | null): Partial<WorkspaceAppsClient> {
      return Object.fromEntries(
        Object.keys(CLIENT_METHODS).map((method) => [
          method,
          isOneOf(RELAYED_CLIENT_METHODS, method)
            ? (...args: unknown[]) => call({ op: "client", method: method as RelayedClientMethod, peerId, args })
            : refused(method),
        ]),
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
      subscribe("workspace-app-message", peerId, (data) => listener({ type: "workspace-app-message", data } as PeerEvent)).then(
        (release) => {
          if (stopped) release();
          else stop = release;
        },
        () => undefined,
      );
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
