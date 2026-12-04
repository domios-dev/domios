import { useCallback, useState } from "react";
import { invoke } from "../../lib/bridge";
import { createNoticePublisher } from "../../lib/notices";
import type { RemotePeerTabs } from "../../lib/remoteTabPortal";
import { parseCompositeTabId } from "../../lib/remoteTabTransport";
import type { Tab } from "../../lib/types";
import { CloseConfirmDialog } from "../shared/CloseConfirmDialog";
import { remoteMemberCloseDecision } from "./remoteMemberCloseModel";

type Publish = ReturnType<typeof createNoticePublisher>;
interface Offline { tab: Tab; machine: string }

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
      publish({ kind: "toast", tabId: tab.id, title: "Member not removed",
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
    const machine = peer?.peer_name ?? tab.remote_peer_name ?? "The machine";
    if (decision === "already_gone") await release(tab, `Already closed on ${machine}`);
    else if (decision === "offline_release") setOffline({ tab, machine });
    else return decision;
    return "handled";
  }, [release]);

  const dialog = offline && <CloseConfirmDialog
    title={`${offline.machine} is offline; remove from Team?`}
    subtitleKind="Tab"
    machineName={offline.machine}
    consequence="The tab is not closed on that machine. It only leaves this Team."
    confirmLabel="Remove from Team"
    ariaLabel={`Remove ${offline.tab.title} from Team`}
    onCancel={() => setOffline(null)}
    onConfirm={() => {
      setOffline(null);
      void release(offline.tab, "Removed from Team");
    }}
  />;

  return { gate, dialog };
}
