import { useCallback, useEffect, useRef, useState } from "react";
import { invoke, listen } from "../../lib/bridge";
import { daemonTransportForPeer } from "../../lib/daemonBootstrap";
import { DEV_BUILD } from "../../lib/devBuild";
import { peerEventRail } from "../../lib/peerEventRail";
import { resolveRemoteCronService } from "../../lib/remoteCronModel";
import { readWhenMuxCapacityAvailable } from "../../lib/streamMuxRequestModel";
import { orchestrationTransport } from "../../lib/transport/orchestrationRuntime";
import { relayTarget } from "../../lib/webApi";
import type { CronJob } from "../../lib/types";
import type { MeshInventoryView } from "../MeshPanel/servicesView";
import { CRON_ID_PREFIX, type Service } from "../MeshPanel/types";

export function selectCronService(inventory: MeshInventoryView, cronId: string): Service | null {
  return inventory.resources.find((resource) => resource.id === `${CRON_ID_PREFIX}${cronId}`) ?? null;
}

interface CronDetails {
  cronId: string;
  peerId?: string;
  job: CronJob | null;
  service: Service | null;
  error: unknown;
}

export function useCronDetails(cronId: string, explicitPeerId?: string | null, peerName?: string | null) {
  const peerId = explicitPeerId || relayTarget()?.id;
  const remoteExplicit = Boolean(explicitPeerId);
  const [state, setState] = useState<CronDetails>({ cronId, peerId, job: null, service: null, error: null });
  const refreshRef = useRef<(() => Promise<void>) | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    let off: (() => void) | undefined;
    let reading = false;
    let dirty = false;
    const refresh = async () => {
      if (reading) { dirty = true; return; }
      reading = true;
      try {
        do {
          dirty = false;
          try {
            if (remoteExplicit && peerId) {
              const client = daemonTransportForPeer(peerId);
              const [job, inventory] = await Promise.all([
                readWhenMuxCapacityAvailable(
                  () => client.json<CronJob>("GET", `/api/crons/${encodeURIComponent(cronId)}`, undefined, { signal: controller.signal }),
                  controller.signal,
                ),
                readWhenMuxCapacityAvailable(
                  () => client.json<MeshInventoryView>("GET", "/api/mesh/inventory", undefined, { signal: controller.signal }).catch(() => null),
                  controller.signal,
                ),
              ]);
              if (!controller.signal.aborted) {
                const service = resolveRemoteCronService(job, peerId, inventory?.resources ?? [], peerName ?? inventory?.machine_name);
                setState({ cronId, peerId, job, service, error: null });
              }
            } else {
              const [job, inventory] = await Promise.all([
                readWhenMuxCapacityAvailable(() => orchestrationTransport().cron_get({ id: cronId }), controller.signal),
                readWhenMuxCapacityAvailable(() => invoke<MeshInventoryView>("mesh_inventory_list"), controller.signal),
              ]);
              if (!controller.signal.aborted) {
                const service = selectCronService(inventory, job.id) ?? selectCronService(inventory, cronId);
                setState({ cronId, peerId, job, service: service && peerId ? { ...service, source_peer_id: peerId } : service, error: null });
              }
            }
          } catch (error) {
            if (controller.signal.aborted) return;
            if (DEV_BUILD) console.debug("Background Cron details refresh failed", error);
            setState((current) => current.cronId === cronId && current.peerId === peerId && current.job ? current : { cronId, peerId, job: null, service: null, error });
          }
        } while (dirty && !controller.signal.aborted);
      } finally { reading = false; }
    };
    refreshRef.current = refresh;
    void refresh();
    if (remoteExplicit && peerId) {
      off = peerEventRail.observe(peerId, (event) => {
        if (!controller.signal.aborted && (event.type === "cron-run-finished" || event.type === "reconcile")) {
          void refresh();
        }
      });
    } else {
      void listen("cron-run-finished", () => { if (!controller.signal.aborted) void refresh(); }).then((stop) => {
        if (controller.signal.aborted) stop();
        else off = stop;
      });
    }
    return () => { controller.abort(); off?.(); if (refreshRef.current === refresh) refreshRef.current = null; };
  }, [cronId, peerId, peerName, remoteExplicit]);
  const refresh = useCallback(() => refreshRef.current?.() ?? Promise.resolve(), []);
  const current = state.cronId === cronId && state.peerId === peerId ? state : { cronId, peerId, job: null, service: null, error: null };
  return { ...current, refresh };
}
