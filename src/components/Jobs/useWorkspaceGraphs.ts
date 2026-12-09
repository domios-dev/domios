import { useEffect, useMemo, useSyncExternalStore } from "react";
import { useSyncExternalStoreWithSelector } from "use-sync-external-store/shim/with-selector";
import { primeWorkspaceGraphs } from "../Automation/hostAdapter";
import { AutomationResource, type AutomationSnapshot } from "../Automation/resource";
import { ALL_JOBS_SCOPE, type AutomationAttachment, type AutomationGraphAdapter } from "../Automation/types";
import { createWorkspaceGraphReads } from "./workspaceGraphReads";

export interface WorkspaceGraph extends AutomationSnapshot {
  attachment: AutomationAttachment;
  stop: AutomationResource["stop"];
  refresh: AutomationResource["refresh"];
}

class WorkspaceGraphSet {
  readonly entries: ReadonlyArray<{ attachment: AutomationAttachment; resource: AutomationResource }>;
  private cached: readonly AutomationSnapshot[] = [];

  constructor(adapter: AutomationGraphAdapter, connectionId: string, workspaceIds: readonly string[]) {
    const bounded: AutomationGraphAdapter = {
      read: createWorkspaceGraphReads(adapter.read.bind(adapter)),
      peek: adapter.peek?.bind(adapter),
      subscribe: adapter.subscribe.bind(adapter),
      stop: adapter.stop.bind(adapter),
      delete: adapter.delete.bind(adapter),
    };
    this.entries = workspaceIds.map((workspace_id) => {
      const attachment = { connection_id: connectionId, workspace_id, team_id: ALL_JOBS_SCOPE };
      return { attachment, resource: new AutomationResource(bounded, attachment) };
    });
  }

  subscribe = (listener: () => void) => {
    const stops = this.entries.map(({ resource }) => resource.subscribe(listener));
    return () => { for (const stop of stops) stop(); };
  };

  getSnapshot = () => {
    const next = this.entries.map(({ resource }) => resource.getSnapshot());
    if (next.length !== this.cached.length || next.some((snapshot, index) => snapshot !== this.cached[index])) this.cached = next;
    return this.cached;
  };
}

/** Keeps every listed workspace's graph known to this page, so switching to one finds its jobs already there. */
export function usePrimedWorkspaceGraphs(workspaceIds: readonly string[]) {
  const key = workspaceIds.join("\n");
  useEffect(() => {
    const controller = new AbortController();
    void primeWorkspaceGraphs(key ? key.split("\n") : [], controller.signal);
    return () => controller.abort();
  }, [key]);
}

/** One all-Teams graph subscription per workspace; Team filtering happens on the merged job list. */
export function useWorkspaceGraphs(adapter: AutomationGraphAdapter, connectionId: string, workspaceIds: readonly string[]): readonly WorkspaceGraph[] {
  const key = workspaceIds.join("\n");
  const set = useMemo(() => new WorkspaceGraphSet(adapter, connectionId, workspaceIds), [adapter, connectionId, key]);
  const snapshots = useSyncExternalStore(set.subscribe, set.getSnapshot, set.getSnapshot);
  return useMemo(() => set.entries.map(({ attachment, resource }, index) => ({
    ...snapshots[index], attachment, stop: resource.stop, refresh: resource.refresh,
  })), [set, snapshots]);
}

/** One value derived from the listed workspaces' graphs; a read or loading change that leaves it equal renders nothing. */
export function useWorkspaceGraphSelection<T>(adapter: AutomationGraphAdapter, connectionId: string, workspaceIds: readonly string[],
  select: (graphs: readonly (AutomationSnapshot & { attachment: AutomationAttachment })[]) => T, equal: (left: T, right: T) => boolean): T {
  const key = workspaceIds.join("\n");
  const set = useMemo(() => new WorkspaceGraphSet(adapter, connectionId, workspaceIds), [adapter, connectionId, key]);
  return useSyncExternalStoreWithSelector(set.subscribe, set.getSnapshot, set.getSnapshot,
    (snapshots) => select(set.entries.map(({ attachment }, index) => ({ ...snapshots[index], attachment }))), equal);
}
