import { useContext, useSyncExternalStore } from "react";
import { describeError, findMissingFolderFailure, isNeighborRestoreGrantRequired } from "../../../lib/describeError";
import { activeBootFailureReason, tabSessionBound } from "../../../lib/tabFailure";
import type { Tab, Workspace } from "../../../lib/types";
import { MuxStateStoreContext } from "../../../store/multiplexer/context";
import { openNeighborPage } from "../../Neighbors/neighborFocus";
import { FolderRecoveryNotice } from "../TabFailureNotice";
import { useRestartTab } from "../useRestartTab";
import { useStartNewSession } from "../useStartNewSession";
import { RecoveryNotice } from "./RecoveryNotice";
import { restartRecovery } from "./restartRecovery";

const NOOP_SUBSCRIBE = () => () => {};

/** A sleeping or cached tab whose session would not come back. */
export function SessionResumeRecovery({ tabId, reason, readOnly, tab: providedTab, workspaceId }: {
  tabId: string;
  reason: string | null;
  readOnly: boolean;
  tab?: Tab | null;
  workspaceId?: string | null;
}) {
  const store = useContext(MuxStateStoreContext);
  const storeTab = useSyncExternalStore(
    store?.subscribe ?? NOOP_SUBSCRIBE,
    () => store?.getState().tabs[tabId],
    () => undefined,
  );
  const tab = providedTab ?? storeTab;
  const resolvedWorkspaceId = workspaceId ?? tab?.workspace_id ?? null;
  const workspace: Workspace | undefined = useSyncExternalStore(
    store?.subscribe ?? NOOP_SUBSCRIBE,
    () => (resolvedWorkspaceId ? store?.getState().workspaces.find(candidate => candidate.id === resolvedWorkspaceId) : undefined),
    () => undefined,
  );
  const restart = useRestartTab(tabId);
  const fresh = useStartNewSession(tabId);
  const missingFolder = findMissingFolderFailure(
    [restart.error, fresh.actionError, reason, activeBootFailureReason(tab)],
    tab?.cwd ?? workspace?.cwd,
  );
  if (missingFolder) {
    const targetTab = tab ?? ({ id: tabId, title: "", tab_type: "Terminal", cwd: missingFolder.path, pty_id: null } as Tab);
    const startFresh = Boolean(tab?.backing?.kind === "chat_backend" && tab.agent_runtime_state && !tabSessionBound(tab));
    const tryAgain = {
      label: "Try again",
      ariaLabel: "Try again",
      loading: restart.restarting || restart.retryInSeconds !== null,
      run: () => { void restart.restart(startFresh ? { fresh: true } : undefined); },
    };
    const combinedDetail = [restart.error, fresh.actionError, reason, activeBootFailureReason(tab)].filter(Boolean).join("\n\n");
    return <FolderRecoveryNotice tab={targetTab} workspace={workspace} detail={combinedDetail || null}
      missingPath={missingFolder.path} rank={5} readOnly={readOnly} fresh={startFresh} restart={tryAgain} />;
  }
  const grantDetail = [reason, activeBootFailureReason(tab)].find(isNeighborRestoreGrantRequired);
  const describedGrant = grantDetail ? describeError(grantDetail, { operation: "resuming this session" }) : null;
  const view = restartRecovery("Resume", {
    title: describedGrant?.title ?? "This session didn't resume",
    detail: describedGrant?.cause ?? "The tab was asleep and its runtime closed.",
    details: reason,
  }, restart, fresh);
  if (grantDetail && tab?.neighbor_authority) {
    const friendship = tab.neighbor_authority.friendship_id;
    return <RecoveryNotice cause="access" severity="yellow" rank={5} testId="session-resume-recovery"
      title={view.busy ? view.title : (describedGrant?.title ?? "Waiting for neighbor permissions")}
      detail={view.busy ? view.detail : "This concierge waits for its neighbor's permission before it can start."}
      details={view.details}
      busy={view.busy}
      primary={{ label: "Review access", ariaLabel: "Review concierge access", run: () => openNeighborPage(friendship, "permissions") }}
      secondary={readOnly || !view.primary ? undefined : { ...view.primary, label: "Try again", ariaLabel: "Try again" }} />;
  }
  return <RecoveryNotice cause="runtime" severity="red" rank={5} testId="session-resume-recovery" {...view}
    primary={readOnly ? undefined : view.primary} secondary={readOnly ? undefined : view.secondary} />;
}
