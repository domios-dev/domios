import { useEffect, useRef, useState } from "react";
import { neighborClient, type NeighborClient } from "./neighborClient";
import type { NeighborCommand, NeighborList } from "./neighborModel";
import { neighborReads } from "./neighborReads";
import { pausedFriendsEpoch, reconcilePausedFriends } from "./neighborPause";
import { NeighborListFailure, neighborFailureText } from "./neighborListFailure";

interface LoadedNeighbors {
  identity: string | null;
  list: NeighborList | null;
  error: Error | string | null;
}

export function useNeighbors(identity: string | null, client: NeighborClient = neighborClient, enabled = true) {
  const [loaded, setLoaded] = useState<LoadedNeighbors>({ identity, list: null, error: null });
  const [pending, setPending] = useState(false);
  const [refreshingIdentity, setRefreshingIdentity] = useState<string | null>(null);
  const busy = useRef(false);
  const wasSuspended = useRef(false);
  const currentIdentity = useRef(identity);
  currentIdentity.current = identity;

  useEffect(() => {
    if (!enabled) {
      wasSuspended.current = true;
      return;
    }
    const forceRefresh = wasSuspended.current;
    wasSuspended.current = false;
    const shared = neighborReads(client, identity);
    if (!shared) { setLoaded({ identity, list: null, error: null }); return; }
    let live = true;
    const show = (list: NeighborList) => { if (live) setLoaded({ identity, list, error: null }); };
    const showRead = (read: Promise<NeighborList>) => {
      void read.then(show, (failure: unknown) => {
        if (live) setLoaded(previous => ({ identity,
          list: previous.identity === identity && previous.list ? { ...previous.list, can_invite: false } : null,
          error: failure instanceof Error ? failure : new NeighborListFailure("unavailable") }));
      });
    };
    const unsubscribe = shared.list.subscribe(show);
    const stopReloads = shared.subscribeReloads(client, showRead);
    if (shared.list.value) show(shared.list.value);
    const readEpoch = pausedFriendsEpoch();
    const read = shared.list.read(() => client.list(), forceRefresh);
    if (forceRefresh) {
      void read.then(() => { if (live) reconcilePausedFriends(readEpoch); }, () => {});
    }
    showRead(read);
    return () => { live = false; unsubscribe(); stopReloads(); };
  }, [identity, client, enabled]);

  async function refresh() {
    if (!identity) return;
    const shared = neighborReads(client, identity);
    if (!shared) return;
    setRefreshingIdentity(identity);
    try {
      const readEpoch = pausedFriendsEpoch();
      await shared.list.read(() => client.list(undefined, true), true);
      reconcilePausedFriends(readEpoch);
    }
    catch (failure: unknown) {
      if (currentIdentity.current === identity) setLoaded(previous => ({ ...previous,
        error: failure instanceof Error ? failure : new NeighborListFailure("unavailable") }));
    } finally {
      setRefreshingIdentity(current => current === identity ? null : current);
    }
  }

  async function apply(command: Exclude<NeighborCommand, { operation: "list" }>): Promise<boolean> {
    if (busy.current || !identity) return false;
    busy.current = true;
    setPending(true);
    try {
      await client.apply(command);
      if (currentIdentity.current !== identity) return false;
      await refresh();
      return true;
    } catch (failure: unknown) {
      if (currentIdentity.current === identity) setLoaded(previous => ({ ...previous,
        list: command.operation === "request" && previous.list ? { ...previous.list, can_invite: false } : previous.list,
        error: failure instanceof Error ? failure : new NeighborListFailure("request") }));
      return false;
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  const list = loaded.identity === identity ? loaded.list : null;
  return { list, referral: list?.referral_trial ?? null,
    error: loaded.identity === identity ? neighborFailureText(loaded.error) : null, pending,
    refreshing: identity !== null && identity === refreshingIdentity, apply, refresh };
}
