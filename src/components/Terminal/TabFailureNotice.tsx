import type { Tab, Workspace } from "../../lib/types";
import { isReadOnlyTab } from "../../lib/tabInputPolicy";
import { tabFailureDescription, type TabFailure } from "../../lib/tabFailure";
import { describeError, describeNeighborWakeRefusal, findMissingFolderFailure, parseMissingFolderFailure } from "../../lib/describeError";
import { useMuxSelector } from "../../store/multiplexer/selectorStore";
import { openNeighborPage } from "../Neighbors/neighborFocus";
import { paneStateModel } from "../shared/paneStateModel";
import { RemoteFolderPicker } from "../shared/RemoteFolderPicker";
import { useFolderRecovery } from "../shared/useFolderRecovery";
import { relocateTabFolder } from "./TabLaunchFailure";
import { useTabRecovery } from "./useTabRecovery";
import { RecoveryNotice, type RecoveryAction } from "./recovery/RecoveryNotice";
import { restartRecovery } from "./recovery/restartRecovery";
import { t } from "../../i18n";

/** A launched session's recovery. */
export function TabFailureNotice({ tab, failure, detail, workspaceId }: {
  tab: Tab;
  failure: TabFailure;
  detail: string | null;
  workspaceId: string | null;
}) {
  const readOnly = isReadOnlyTab(tab);
  const { restart, fresh } = useTabRecovery(tab.id, readOnly ? null : failure.recovery);
  const workspace = useMuxSelector(state => state.workspaces.find(candidate => candidate.id === workspaceId));
  const description = tabFailureDescription(failure, detail);
  const described = describeError(detail, { operation: "resuming this session" });
  const neighborRefusal = describeNeighborWakeRefusal(detail);
  const view = restartRecovery("Restart", {
    title: (neighborRefusal ? neighborRefusal.title : description?.cause.split(". ")[0] ?? described.title).replace(/\.$/, ""),
    detail: neighborRefusal ? neighborRefusal.cause : t("Your conversation is saved."),
    details: detail,
  }, restart, fresh);
  const actions: { primary?: RecoveryAction; secondary?: RecoveryAction } = readOnly || !failure.recovery ? {}
    : failure.recovery === "restart" ? { primary: view.primary, secondary: view.secondary } : { primary: view.secondary };
  const missingFolder = findMissingFolderFailure([detail, restart.error, fresh.actionError], tab.cwd ?? workspace?.cwd)
    ?? (paneStateModel(detail).actions.includes("choose-folder") ? { path: tab.cwd ?? workspace?.cwd ?? null } : null);
  if (missingFolder) {
    return <FolderRecoveryNotice tab={tab} workspace={workspace} detail={[restart.error, fresh.actionError, detail].filter(Boolean).join("\n\n")}
      missingPath={missingFolder.path} readOnly={readOnly} fresh={failure.recovery === "start_new_session"}
      restart={actions.primary ? { ...actions.primary, label: t("Try again") } : undefined} />;
  }
  if (neighborRefusal && tab.neighbor_authority) {
    const friendship = tab.neighbor_authority.friendship_id;
    return <RecoveryNotice needsAttention={!neighborRefusal.pending && !view.busy} cause="access" severity="yellow" rank={2} testId="tab-neighbor-access-required"
      title={view.busy ? view.title : neighborRefusal.title}
      detail={view.busy ? view.detail : neighborRefusal.cause}
      details={view.details}
      busy={view.busy}
      primary={{ label: neighborRefusal.primaryLabel, ariaLabel: neighborRefusal.primaryAriaLabel, run: () => openNeighborPage(friendship, neighborRefusal.section) }}
      secondary={actions.primary ? { ...actions.primary, label: t("Try again"), ariaLabel: t("Try again") } : undefined} />;
  }
  return <RecoveryNotice needsAttention={!view.busy} cause="runtime" severity="red" rank={2} testId="runtime-chat-notice" {...view}
    primary={actions.primary} secondary={actions.secondary} />;
}

export function FolderRecoveryNotice({ tab, workspace, detail, missingPath, restart, rank = 4, readOnly = false, fresh = false, onAfterRelocate }: {
  tab: Tab;
  workspace?: Workspace | null;
  detail: string | null;
  missingPath?: string | null;
  restart?: RecoveryAction;
  rank?: number;
  readOnly?: boolean;
  fresh?: boolean;
  onAfterRelocate?: () => void;
}) {
  const target = workspace ?? { id: tab.workspace_id ?? "", name: tab.title || "this chat", cwd: tab.cwd };
  const recovery = useFolderRecovery(target, async (path) => {
    await relocateTabFolder(tab.id, path, fresh);
    onAfterRelocate?.();
  });
  const folderPath = missingPath ?? parseMissingFolderFailure(detail, tab.cwd)?.path ?? tab.cwd ?? workspace?.cwd ?? null;
  const title = folderPath ? t("The folder of this chat is gone: {folderPath}", { folderPath }) : t("The folder of this chat is gone");
  const secondary = !readOnly && restart ? { ...restart, label: t("Try again") } : undefined;
  return <>
    <RecoveryNotice needsAttention={!recovery.busy && !secondary?.loading} cause="runtime" severity="red" rank={rank} testId="folder-recovery-notice" title={title}
      detail={recovery.error != null ? t("That folder couldn't be used. Choose another.") : null}
      details={[detail, recovery.error != null ? String(recovery.error) : ""].filter(Boolean).join("\n\n")}
      busy={recovery.busy || Boolean(secondary?.loading)}
      primary={readOnly ? undefined : { label: t("Choose folder"), disabled: recovery.busy, run: () => { void recovery.chooseFolder(); } }}
      secondary={secondary} />
    {recovery.remotePicker && <RemoteFolderPicker title={t("Choose folder for {name}", { name: target.name })} onCancel={recovery.cancel} onSelect={path => { void recovery.relocate(path); }} />}
  </>;
}
