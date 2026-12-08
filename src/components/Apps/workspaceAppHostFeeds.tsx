import { useEffect } from "react";
import { useAllApps, useWorkspaceApps, type ActiveAppInstance } from "../../lib/workspaceApps";

export interface ExtraWorkspaceSnapshot {
  active: readonly ActiveAppInstance[];
  loaded: boolean;
  loading: boolean;
  /** When the host took this snapshot (DEV traces). */
  receivedAt?: number;
}

/** null: the feed went away. Its record goes too, so a later feed for the key never starts from it. */
type ReportSnapshot = (key: string, snapshot: ExtraWorkspaceSnapshot | null) => void;

export function ExtraWorkspaceAppsFeed({
  workspaceId,
  onSnapshot,
}: {
  workspaceId: string;
  onSnapshot: ReportSnapshot;
}) {
  const { active, loaded, loading } = useWorkspaceApps(workspaceId, true);
  useEffect(() => {
    onSnapshot(workspaceId, { active, loaded, loading });
  }, [workspaceId, active, loaded, loading, onSnapshot]);
  useEffect(() => () => onSnapshot(workspaceId, null), [workspaceId, onSnapshot]);
  return null;
}

export function ExtraPeerAppsFeed({
  peerId,
  onSnapshot,
}: {
  peerId: string;
  onSnapshot: ReportSnapshot;
}) {
  const { active, loaded, loading } = useAllApps(true, peerId);
  useEffect(() => {
    onSnapshot(peerId, { active, loaded, loading });
  }, [peerId, active, loaded, loading, onSnapshot]);
  useEffect(() => () => onSnapshot(peerId, null), [peerId, onSnapshot]);
  return null;
}

/**
 * A record lives exactly as long as its feed: a workspace that stops being extra loses it, so
 * when it is extra again nothing prunes against the snapshot from its previous turn (which
 * lacks every app opened there meanwhile) before its feed reports afresh.
 */
export function updateExtraFeedRecord(
  prev: Record<string, ExtraWorkspaceSnapshot>,
  key: string,
  snapshot: ExtraWorkspaceSnapshot | null,
): Record<string, ExtraWorkspaceSnapshot> {
  const existing = prev[key];
  if (snapshot === null) {
    if (!existing) return prev;
    const { [key]: _gone, ...rest } = prev;
    return rest;
  }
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
