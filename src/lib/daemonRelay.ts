import type { PeerEvent } from "./peerEventRail";

/**
 * A page with no daemon connection of its own reaches the daemon through its host page instead.
 * Native app surfaces use it: every daemon connection of theirs would count against WebKit's
 * per-host connection limit, which the host page and all its surfaces share.
 */
export interface DaemonRelay {
  invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  listen<T>(event: string, handler: (event: { payload: T }) => void): Promise<() => void>;
  observePeer(peerId: string, listener: (event: PeerEvent) => void): () => void;
}

let relay: DaemonRelay | null = null;

export function installDaemonRelay(next: DaemonRelay | null): void {
  relay = next;
}

export function daemonRelay(): DaemonRelay | null {
  return relay;
}
