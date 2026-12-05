import { useEffect, useMemo, useState } from "react";
import { invoke, listen } from "../../lib/bridge";
import { useCloudMachinesUiEnabled } from "../../lib/cloudMachines/featureFlag";
import type { EnrichedMeshPeersResponse } from "../../lib/cloudMachines/types";
import type { MeshPeersResponse } from "../../lib/types";
import type { MeshIdentityProjection } from "../../lib/machineIdentity";
import { machinePlacementChoices, type MachinePlacementChoice } from "../../lib/machinePlacement";
import { rememberMachineIdentities, useAccountMachineNames } from "../../lib/useMeshMachineIdentities";

export function useMachinePlacementInventory(enabled = true) {
  const cloudUiEnabled = useCloudMachinesUiEnabled();
  const [response, setResponse] = useState<(MeshPeersResponse & MeshIdentityProjection) | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let generation = 0;
    let stop: (() => void) | undefined;
    const refresh = async () => {
      const current = ++generation;
      try {
        const next = await invoke<MeshPeersResponse & MeshIdentityProjection>("mesh_list_peers");
        if (!active || current !== generation || !Array.isArray(next?.paired)) return;
        rememberMachineIdentities(next);
        setResponse(next);
        setFailed(false);
      } catch {
        if (active && current === generation) setFailed(true);
      }
    };
    void refresh();
    void listen("mesh-state-changed", refresh).then((unlisten) => {
      if (active) stop = unlisten;
      else unlisten();
    }, () => undefined);
    return () => {
      active = false;
      generation += 1;
      stop?.();
    };
  }, [enabled]);

  const choices = useMemo<MachinePlacementChoice[] | null>(() => {
    if (!response) return null;
    if (cloudUiEnabled) return machinePlacementChoices(response);
    const enriched = response as EnrichedMeshPeersResponse & MeshIdentityProjection;
    return machinePlacementChoices({
      ...response,
      paired: (enriched.paired ?? []).filter((peer) => peer.kind !== "cloud" && !peer.cloud),
    });
  }, [response, cloudUiEnabled]);

  const accountNames = useAccountMachineNames();
  const namedChoices = useMemo(() => choices?.map(choice => ({
    ...choice, name: (choice.local ? accountNames.local : accountNames.peers.get(choice.id)) ?? choice.name,
  })) ?? null, [choices, accountNames]);
  return { choices: namedChoices, failed };
}
