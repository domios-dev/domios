import { useEffect } from "react";
import { useAllApps, useWorkspaceApps, type ActiveAppInstance } from "../../lib/workspaceApps";

export interface ExtraWorkspaceSnapshot {
  active: readonly ActiveAppInstance[];
  loaded: boolean;
  loading: boolean;
}

export function ExtraWorkspaceAppsFeed({
  workspaceId,
  onSnapshot,
}: {
  workspaceId: string;
  onSnapshot: (workspaceId: string, snapshot: ExtraWorkspaceSnapshot) => void;
}) {
  const { active, loaded, loading } = useWorkspaceApps(workspaceId, true);
  useEffect(() => {
    onSnapshot(workspaceId, { active, loaded, loading });
  }, [workspaceId, active, loaded, loading, onSnapshot]);
  return null;
}

export function ExtraPeerAppsFeed({
  peerId,
  onSnapshot,
}: {
  peerId: string;
  onSnapshot: (peerId: string, snapshot: ExtraWorkspaceSnapshot) => void;
}) {
  const { active, loaded, loading } = useAllApps(true, peerId);
  useEffect(() => {
    onSnapshot(peerId, { active, loaded, loading });
  }, [peerId, active, loaded, loading, onSnapshot]);
  return null;
}

export function updateExtraFeedRecord(
  prev: Record<string, ExtraWorkspaceSnapshot>,
  key: string,
  snapshot: ExtraWorkspaceSnapshot,
): Record<string, ExtraWorkspaceSnapshot> {
  const existing = prev[key];
  if (
    existing &&
    existing.active === snapshot.active &&
    existing.loaded === snapshot.loaded &&
    existing.loading === snapshot.loading
  ) {
    return prev;
  }
  return { ...prev, [key]: snapshot };
}
