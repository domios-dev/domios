import { useCallback, useEffect, useSyncExternalStore } from "react";
import { daemonTransportForPeer } from "./daemonBootstrap";
import { DEV_BUILD } from "./devBuild";
import { peerEventRail } from "./peerEventRail";
import { resolveRemoteCronForOpenJob } from "./remoteCronModel";
import { TransportError, type TransportClient } from "./transportClient";
import type { CronJob } from "./types";
import { cronSelectionStore } from "../components/Cron/cronSelectionStore";
import type { MeshInventoryView } from "../components/MeshPanel/servicesView";
import type { Service } from "../components/MeshPanel/types";

export interface PeerCronsSnapshot {
  crons: readonly CronJob[];
  resources: readonly Service[];
  loading: boolean;
  ready: boolean;
  restricted: boolean;
  failed: boolean;
}

const EMPTY_SNAPSHOT: PeerCronsSnapshot = {
  crons: [],
  resources: [],
  loading: false,
  ready: false,
  restricted: false,
  failed: false,
};

interface PeerCronsEntry {
  peerId: string;
  snapshot: PeerCronsSnapshot;
  listeners: Set<() => void>;
  controller: AbortController | null;
  sequence: number;
  inFlight: boolean;
  dirty: boolean;
  stopRail: (() => void) | null;
}

const entries = new Map<string, PeerCronsEntry>();
let clientOverride: ((peerId: string) => TransportClient) | null = null;
let storeEpoch = 0;

function clientForPeer(peerId: string): TransportClient {
  return clientOverride ? clientOverride(peerId) : daemonTransportForPeer(peerId);
}

function isAuthorizationRefusal(error: unknown): boolean {
  if (!(error instanceof TransportError)) return false;
  return error.status === 401 || error.status === 403;
}

function notify(entry: PeerCronsEntry): void {
  for (const listener of entry.listeners) listener();
}

function getOrCreateEntry(peerId: string): PeerCronsEntry {
  let entry = entries.get(peerId);
  if (!entry) {
    entry = {
      peerId,
      snapshot: { ...EMPTY_SNAPSHOT, loading: true },
      listeners: new Set(),
      controller: null,
      sequence: 0,
      inFlight: false,
      dirty: false,
      stopRail: null,
    };
    entries.set(peerId, entry);
  }
  return entry;
}

async function fetchPeerCrons(entry: PeerCronsEntry): Promise<PeerCronsSnapshot> {
  if (entry.inFlight) {
    entry.dirty = true;
    return entry.snapshot;
  }
  entry.inFlight = true;
  const epoch = storeEpoch;
  try {
    do {
      entry.dirty = false;
      const read = ++entry.sequence;
      entry.controller?.abort();
      const controller = new AbortController();
      entry.controller = controller;
      const client = clientForPeer(entry.peerId);
      try {
        const [crons, inventory] = await Promise.all([
          client.json<CronJob[]>("GET", "/api/crons", undefined, { signal: controller.signal }),
          client.json<MeshInventoryView>("GET", "/api/mesh/inventory", undefined, { signal: controller.signal }).catch(() => null),
        ]);
        if (epoch !== storeEpoch || controller.signal.aborted || read !== entry.sequence) {
          return entry.snapshot;
        }
        if (!Array.isArray(crons)) throw new Error("Peer cron list is unavailable");
        entry.snapshot = {
          crons,
          resources: Array.isArray(inventory?.resources) ? inventory.resources : [],
          loading: false,
          ready: true,
          restricted: false,
          failed: false,
        };
        notify(entry);
      } catch (error) {
        if (epoch !== storeEpoch || controller.signal.aborted || read !== entry.sequence) {
          return entry.snapshot;
        }
        if (isAuthorizationRefusal(error)) {
          entry.snapshot = {
            crons: [],
            resources: [],
            loading: false,
            ready: true,
            restricted: true,
            failed: false,
          };
        } else {
          if (DEV_BUILD) console.debug("Background peer crons refresh failed", error);
          entry.snapshot = {
            ...entry.snapshot,
            loading: false,
            failed: true,
          };
        }
        notify(entry);
      }
    } while (entry.dirty && epoch === storeEpoch && entry.listeners.size > 0);
  } finally {
    entry.inFlight = false;
  }
  return entry.snapshot;
}

function attachRail(entry: PeerCronsEntry): void {
  if (entry.stopRail) return;
  const epoch = storeEpoch;
  entry.stopRail = peerEventRail.observe(entry.peerId, (event) => {
    if (epoch !== storeEpoch) return;
    if (event.type === "cron-run-finished" || event.type === "reconcile") {
      void fetchPeerCrons(entry);
      return;
    }
    if (event.type === "invalidate") {
      entry.controller?.abort();
      entry.snapshot = { ...entry.snapshot, loading: false, failed: true };
      notify(entry);
    }
  });
}

function detachIfUnused(entry: PeerCronsEntry): void {
  if (entry.listeners.size > 0) return;
  entry.stopRail?.();
  entry.stopRail = null;
  entry.controller?.abort();
  entry.controller = null;
}

/** Event-driven per-peer cron list + capabilities read backed by peerEventRail (no polling). */
export function usePeerCrons(peerId: string | null | undefined, enabled = true): PeerCronsSnapshot & { refresh: () => Promise<void> } {
  const activePeerId = enabled && peerId ? peerId : null;
  const subscribe = useCallback((listener: () => void) => {
    if (!activePeerId) return () => undefined;
    const entry = getOrCreateEntry(activePeerId);
    const first = entry.listeners.size === 0;
    entry.listeners.add(listener);
    attachRail(entry);
    if (first && !entry.snapshot.ready) {
      void fetchPeerCrons(entry);
    }
    return () => {
      entry.listeners.delete(listener);
      detachIfUnused(entry);
    };
  }, [activePeerId]);

  const getSnapshot = useCallback(() => {
    if (!activePeerId) return EMPTY_SNAPSHOT;
    return entries.get(activePeerId)?.snapshot ?? EMPTY_SNAPSHOT;
  }, [activePeerId]);

  const snapshot = useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_SNAPSHOT);

  useEffect(() => {
    if (!activePeerId) return;
    const entry = getOrCreateEntry(activePeerId);
    if (!entry.snapshot.ready && !entry.inFlight) {
      void fetchPeerCrons(entry);
    }
  }, [activePeerId]);

  const refresh = useCallback(async () => {
    if (!activePeerId) return;
    const entry = getOrCreateEntry(activePeerId);
    await fetchPeerCrons(entry);
  }, [activePeerId]);

  return { ...snapshot, refresh };
}

/** Return cached peer crons when fresh, or perform one on-demand read (used by chat "Open job"). */
export async function readPeerCronsOnce(peerId: string): Promise<PeerCronsSnapshot> {
  const existing = entries.get(peerId);
  if (existing?.snapshot.ready && !existing.snapshot.failed) return existing.snapshot;
  const entry = getOrCreateEntry(peerId);
  return fetchPeerCrons(entry);
}

/** Open the owning cron job (remote or local) from a chat completion card's "Open job" action. */
export async function openChatAutomationJob(params: {
  origin?: { kind: "automation"; source: "cron" | "blueprint" | "utility"; name: string };
  peerId?: string | null;
  peerName?: string | null;
  workspaceId?: string | null;
  teamId?: string | null;
  rawTabId?: string | null;
}): Promise<void> {
  const { origin, peerId, peerName, workspaceId, teamId, rawTabId } = params;
  if (origin?.source === "cron" && origin.name) {
    if (peerId) {
      const snapshot = await readPeerCronsOnce(peerId);
      const matched = resolveRemoteCronForOpenJob(snapshot.crons, origin.name, {
        workspaceId,
        teamId,
        tabId: rawTabId,
      });
      cronSelectionStore.open({
        cronId: matched?.id ?? origin.name,
        workspaceId: matched?.workspace_id ?? workspaceId ?? "",
        peerId,
        peerName,
      });
      return;
    }
    cronSelectionStore.open({
      cronId: origin.name,
      workspaceId: workspaceId ?? "",
    });
    return;
  }
  window.dispatchEvent(new CustomEvent("codeterm:open-panel", { detail: { panel: "settings:jobs" } }));
}

export function __resetPeerCronsStoreForTest(): void {
  storeEpoch += 1;
  for (const entry of entries.values()) {
    entry.stopRail?.();
    entry.controller?.abort();
  }
  entries.clear();
  clientOverride = null;
}

export function __setPeerCronsClientForTest(factory: ((peerId: string) => TransportClient) | null): void {
  clientOverride = factory;
}

export function __seedPeerCronsForTest(peerId: string, snapshot: Partial<PeerCronsSnapshot>): void {
  const entry = getOrCreateEntry(peerId);
  entry.snapshot = {
    crons: snapshot.crons ?? [],
    resources: snapshot.resources ?? [],
    loading: snapshot.loading ?? false,
    ready: snapshot.ready ?? true,
    restricted: snapshot.restricted ?? false,
    failed: snapshot.failed ?? false,
  };
  notify(entry);
}
