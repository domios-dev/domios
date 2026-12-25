import { useCallback, useState } from "react";
import { invoke } from "../../lib/bridge";
import { createNoticePublisher } from "../../lib/notices";
import type { RemotePeerTabs } from "../../lib/remoteTabPortal";
import { parseCompositeTabId } from "../../lib/remoteTabTransport";
import { remoteMachineName } from "../../lib/remoteChatState";
import type { Tab } from "../../lib/types";
import { useMeshPeerName } from "../../lib/useMeshMachineIdentities";
import { CloseConfirmDialog } from "../shared/CloseConfirmDialog";
import { remoteMemberCloseDecision } from "./remoteMemberCloseModel";
import { t } from "../../i18n";

type Publish = ReturnType<typeof createNoticePublisher>;
interface Offline { tab: Tab; peerId: string; listedName?: string }

/**
 * Gate in front of a tab close. `handled` means the close ended here: the member was already gone,
 * or its machine is unreachable and the owner is asked whether to release it.
 */
export function useRemoteMemberClose(publish: Publish) {
  const [offline, setOffline] = useState<Offline | null>(null);

  const release = useCallback(async (tab: Tab, done: string) => {
    try {
      await invoke("team_release_member", { teamId: tab.team_id, member: tab.id });
      publish({ kind: "toast", tabId: null, title: done, detail: tab.title, severity: "Info" });
    } catch (error) {
      publish({ kind: "toast", tabId: tab.id, title: t("Member not removed"),
        detail: error instanceof Error ? error.message : String(error), severity: "Error" });
    }
  }, [publish]);

  const gate = useCallback(async (tab: Tab | undefined): Promise<"inspect" | "uninspected" | "handled"> => {
    const remote = tab?.remote_team_member ? parseCompositeTabId(tab.id) : null;
    if (!tab || !remote) return "inspect";
    const peer = await invoke<RemotePeerTabs>("mesh_peer_tabs_list", { peerId: remote.peerId }).catch(() => null);
    const listed = peer?.tabs.find((candidate) => candidate.id === remote.remoteTabId);
    const decision = remoteMemberCloseDecision({
      peerReachable: peer !== null, tabListed: Boolean(listed), workspaceListed: Boolean(listed?.workspace_id),
    });
    const machine = remoteMachineName(remote.peerId, peer?.peer_name, tab.remote_peer_name);
    if (decision === "already_gone") await release(tab, `Already closed on ${machine}`);
    else if (decision === "offline_release") setOffline({ tab, peerId: remote.peerId, listedName: peer?.peer_name });
    else return decision;
    return "handled";
  }, [release]);

  const dialog = offline && <OfflineMemberDialog
    offline={offline}
    onCancel={() => setOffline(null)}
    onConfirm={() => {
      setOffline(null);
      void release(offline.tab, "Removed from Team");
    }}
  />;

  return { gate, dialog };
}

/** Names the member and its machine the way the sidebar does; a raw peer id never reaches the owner. */
function OfflineMemberDialog({ offline, onCancel, onConfirm }: { offline: Offline; onCancel: () => void; onConfirm: () => void }) {
  const peerName = useMeshPeerName(offline.peerId);
  const machine = remoteMachineName(offline.peerId, peerName, offline.listedName, offline.tab.remote_peer_name);
  const member = offline.tab.title.trim() || "This tab";
  return <CloseConfirmDialog
    title={t("Remove {member} from this Team?", { member })}
    subtitleKind="Tab"
    machineName={machine}
    consequence={`${machine.charAt(0).toUpperCase()}${machine.slice(1)} is offline, so ${member} stays open there. It only leaves this Team.`}
    confirmLabel="Remove from Team"
    ariaLabel={t("Remove {member} from Team", { member })}
    onCancel={onCancel}
    onConfirm={onConfirm}
  />;
}
