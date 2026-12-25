import { useEffect, useState } from "react";
import type { NeighborPermission, NeighborRuntimeClient } from "./neighborRuntimeClient";
import { t } from "../../i18n";

export interface ReceiverGrantDecision { choice: "keep" | "adopt"; expected_digest: string; scope?: string }
export interface ReceiverGrantPreview {
  revision: number;
  previous_machine: string | null;
  local: NeighborPermission;
  previous: NeighborPermission | null;
  different: boolean;
  digest: string;
  unavailable: boolean;
}

export function grantSummary(grant: NeighborPermission): string {
  const status = grant.allowed ? t("Enabled") : t("Disabled");
  const folder = grant.effective_folder || grant.folder || t("friend's default folder");
  const memRead = grant.allow_memory
    ? (grant.memory_areas?.join(", ") ?? t("all non-secret areas")) || t("none")
    : t("off");
  const memWrite = grant.memory_write_areas.join(", ") || (grant.machine_access === "full" ? t("all current areas") : t("none"));
  const memKinds = grant.machine_access === "full" ? t("facts, notes, skills") : t("facts, notes");
  const workspaces = grant.workspaces?.join(", ") || t("none");
  const onOff = (flag: boolean) => (flag ? t("on") : t("off"));
  return t(
    "{status} · Machine: {access} · Folder: {folder} · Writes: {writes} · Memory reads: {memRead} · Memory writes: {memWrite} ({memKinds}; never secrets) · Workspaces: {workspaces} · Tab requests: {tabs} · Files: {files} · Interactive content: {interactive}",
    {
      status,
      access: grant.machine_access,
      folder,
      writes: grant.folder_enforcement.writes,
      memRead,
      memWrite,
      memKinds,
      workspaces,
      tabs: onOff(grant.allow_tab_requests),
      files: onOff(grant.allow_files),
      interactive: onOff(grant.allow_interactive_content),
    },
  );
}

export function useReceiverGrants(client: Pick<NeighborRuntimeClient, "receiverGrants">, friendship: string, revision: number, enabled: boolean, attempt = 0) {
  const [result, setResult] = useState<{ friendship: string; revision: number; attempt: number; preview?: ReceiverGrantPreview; error?: string } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    void client.receiverGrants(friendship, controller.signal).then(preview => {
      if (!controller.signal.aborted) setResult({ friendship, revision, attempt, preview });
    }, (error: unknown) => {
      if (!controller.signal.aborted) setResult({ friendship, revision, attempt, error: error instanceof Error ? error.message : "Could not read receiver permissions" });
    });
    return () => controller.abort();
  }, [client, friendship, revision, enabled, attempt]);
  return result?.friendship === friendship && result.revision === revision && result.attempt === attempt ? result : null;
}
