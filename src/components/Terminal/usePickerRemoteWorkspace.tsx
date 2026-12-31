import { useEffect, useState } from "react";
import { invoke } from "../../lib/bridge";
import type { Workspace } from "../../lib/types";
import { DropdownSelect } from "../shared/DropdownMenu";
import { t } from "../../i18n";

export function usePickerRemoteWorkspace(peerId: string | undefined, initialPeerId: string | undefined,
  initialWorkspaceId: string | undefined, machine: string, disabled: boolean) {
  const exact = peerId && peerId === initialPeerId ? initialWorkspaceId : undefined;
  const [inventory, setInventory] = useState<{ peerId: string; rows: Workspace[]; error: string | null } | null>(null);
  const [selection, setSelection] = useState<{ peerId: string; id: string } | null>(null);
  useEffect(() => {
    if (!peerId || exact) return;
    const controller = new AbortController();
    void invoke<Workspace[]>("mesh_peer_workspaces_list", { peerId, signal: controller.signal }).then(rows => {
      if (!Array.isArray(rows)) throw new Error(t("Could not read workspaces on {machine}.", { machine }));
      if (!controller.signal.aborted) setInventory({ peerId, rows: rows.filter(row => !row.protected), error: null });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setInventory({ peerId, rows: [], error: error instanceof Error ? error.message : String(error) });
    });
    return () => controller.abort();
  }, [peerId, exact, machine]);
  const current = inventory?.peerId === peerId ? inventory : null;
  const selectedId = selection?.peerId === peerId ? selection?.id : undefined;
  const selected = current?.rows.find(row => row.id === selectedId);
  const workspaceId = exact ?? selected?.id;
  const control = peerId && !exact ? <div className="flex flex-col gap-2">
    <DropdownSelect aria-label={t("Workspace")} disabled={disabled || !current || Boolean(current.error)}
      value={workspaceId ?? ""} options={[{ value: "", label: t("Choose a workspace") }, ...(current?.rows ?? []).map(row => ({ value: row.id, label: row.name }))]}
      onChange={id => setSelection({ peerId, id })} />
    {current?.error && <p role="alert" className="m-0 text-sm">{t("Could not read workspaces on {machine}.", { machine })} {current.error}</p>}
  </div> : null;
  return { workspaceId, cwd: selected?.cwd, ready: !peerId || Boolean(workspaceId), control };
}
