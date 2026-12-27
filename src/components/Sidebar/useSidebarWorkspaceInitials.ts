import { useCallback, useMemo, useState } from "react";
import type { Workspace } from "../../lib/types";
import { sidebarWorkspaceKey } from "./sidebarMachineFilter";
import { inventoryWorkspaceInitials, loadWorkspaceInitials, persistWorkspaceInitials, type WorkspaceInitialsEntry } from "./workspaceCardMetadata";

export function useSidebarWorkspaceInitials(entries: readonly WorkspaceInitialsEntry[], general: Workspace | null | undefined) {
  const [custom, setCustom] = useState(loadWorkspaceInitials);
  const inventory = useMemo(() => general
    ? [...entries, { key: sidebarWorkspaceKey(null, general.id), peerId: null, workspace: general }]
    : entries, [entries, general]);
  const labels = useMemo(() => inventoryWorkspaceInitials(inventory, custom), [inventory, custom]);
  const change = useCallback((key: string, value: string) => {
    const entry = inventory.find(entry => entry.key === key);
    if (!entry) return;
    const storageKey = entry.peerId === null ? entry.workspace.id : entry.key;
    setCustom(previous => {
      const next = { ...previous, [storageKey]: value };
      persistWorkspaceInitials(next);
      return next;
    });
  }, [inventory]);
  return { labels, change };
}
