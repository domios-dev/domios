import { useEffect, useRef, useSyncExternalStore } from "react";
import type { NeighborConciergeClient } from "./neighborConciergeClient";
import { t } from "../../i18n";

// Every surface reads one record, so pausing in the friend window dims the sidebar row and the node at once.
const changed = new Map<string, boolean>();
const changedEpoch = new Map<string, number>();
const listeners = new Set<() => void>();
const latest = new Map<string, number>();
const inFlight = new Map<string, number>();
const activeStreams = new WeakMap<NeighborConciergeClient, number>();
let version = 0;
let epoch = 0;

function publish(friendship: string, paused: boolean) {
  changed.set(friendship, paused);
  changedEpoch.set(friendship, ++epoch);
  version++;
  for (const listener of listeners) listener();
}

function clearSettledOverrides(maxEpoch = Infinity) {
  let removed = false;
  for (const friendship of Array.from(changed.keys())) {
    if (inFlight.has(friendship)) continue;
    if ((changedEpoch.get(friendship) ?? 0) > maxEpoch) continue;
    changed.delete(friendship);
    changedEpoch.delete(friendship);
    removed = true;
  }
  if (!removed) return;
  version++;
  for (const listener of listeners) listener();
}

export function pausedFriendsEpoch(): number {
  return epoch;
}

/** Drops settled local overrides older than a fresh server list read; preserves in-flight writes and newer events. */
export function reconcilePausedFriends(beforeFetchEpoch: number) {
  clearSettledOverrides(beforeFetchEpoch);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

const NOOP_SUBSCRIBE = () => () => {};

/** Whether you paused a friend: the list's value until a pause event or your own change says otherwise. */
export function usePausedFriends(client: NeighborConciergeClient, enabled = true): (friendship: string, listed: boolean | undefined) => boolean {
  const wasSuspended = useRef(false);
  useSyncExternalStore(enabled ? subscribe : NOOP_SUBSCRIBE, () => version);
  useEffect(() => {
    if (!enabled) {
      wasSuspended.current = true;
      return;
    }
    const activeBefore = activeStreams.get(client) ?? 0;
    activeStreams.set(client, activeBefore + 1);
    if (wasSuspended.current && activeBefore === 0) {
      clearSettledOverrides();
    }
    wasSuspended.current = false;
    let stop: (() => void) | undefined;
    let live = true;
    void client.onPausedChanged(publish).then(unlisten => { if (live) stop = unlisten; else unlisten(); });
    return () => {
      live = false;
      const remaining = (activeStreams.get(client) ?? 1) - 1;
      if (remaining <= 0) activeStreams.delete(client);
      else activeStreams.set(client, remaining);
      stop?.();
    };
  }, [client, enabled]);
  return (friendship, listed) => changed.get(friendship) ?? listed ?? false;
}

/** Pauses or resumes at once; only the newest change's answer lands, and a failure restores the state before it. */
export function setFriendPaused(client: NeighborConciergeClient, friendship: string, paused: boolean, current: boolean,
  onError: (message: string) => void) {
  const change = (latest.get(friendship) ?? 0) + 1;
  latest.set(friendship, change);
  inFlight.set(friendship, change);
  publish(friendship, paused);
  void client.setPaused(friendship, paused).then(saved => {
    if (latest.get(friendship) !== change) return;
    inFlight.delete(friendship);
    publish(friendship, saved);
  }, (failure: unknown) => {
    if (latest.get(friendship) !== change) return;
    inFlight.delete(friendship);
    publish(friendship, current);
    onError(failure instanceof Error ? failure.message : paused ? t("The friend could not be disabled.") : t("The friend could not be enabled."));
  });
}

/** Disabling (the runtime's pause) is one way: it stops their messages to you and leaves yours to them. */
export const pausedLine = (name: string) => t("You disabled {name}. They can't write to you until you enable them again; you can still write to them.", { name });
export const theyPausedLine = (name: string) => t("{name} disabled messages from you.", { name });

/** Forget local pause changes; they belong to the account they were made in. */
export function resetPausedFriends() {
  changed.clear();
  changedEpoch.clear();
  latest.clear();
  inFlight.clear();
  version++;
  for (const listener of listeners) listener();
}
