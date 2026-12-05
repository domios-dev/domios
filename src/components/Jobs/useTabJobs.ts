import { jobWorkspace } from "./jobsModel";
import { useCallback, useContext, useMemo, useSyncExternalStore } from "react";
import { daemonTransportForPeer } from "../../lib/daemonBootstrap";
import { usePeerCrons } from "../../lib/peerCrons";
import { projectRemoteTabCrons, type RemoteCronAuthority } from "../../lib/remoteCronModel";
import { parseCompositeTabId } from "../../lib/remoteTabTransport";
import type { ReturnTo } from "../../lib/returnTo";
import { MuxStateStoreContext } from "../../store/multiplexer/context";
import { hostAutomationAdapter } from "../Automation/hostAdapter";
import type { AutomationGraphAdapter } from "../Automation/types";
import { hostJobsActionAdapter, type JobActionContext, type JobsActionAdapter } from "./jobActions";
import { jobsForTab, mergeJobs, mergedJobId, NO_JOBS_FILTER, tabJobKey, type MergedJob } from "./jobsModel";
import { requestOpenJob } from "./openJobEvent";
import { useCronJobs } from "./useCronJobs";
import { useWorkspaceGraphs } from "./useWorkspaceGraphs";
import { tabBlueprintJobs } from "./tabBlueprintJobs";

const NO_SOURCES: readonly string[] = [];
const noMuxSubscription = () => () => {};

export function openTabJob(
  job: MergedJob,
  returnTo?: ReturnTo,
  remote?: { peerId: string; peerName?: string | null } | null,
) {
  requestOpenJob({
    workspaceId: jobWorkspace(job),
    returnTo,
    ...(remote ? { peerId: remote.peerId, peerName: remote.peerName } : {}),
    target: job.kind === "cron" ? { teamId: null, cronId: job.cron.id } : job.kind === "blueprint" ? { teamId: null, blueprintId: job.blueprint.pipeline.id } : { teamId: null, scenarioId: job.sentinel.scenario.id },
  });
}

function peerJobsActionAdapter(peerId: string): JobsActionAdapter {
  const client = daemonTransportForPeer(peerId);
  return {
    stopCron: (job) => client.json("POST", `/api/crons/${encodeURIComponent(job.id)}/cancel`),
    deleteCron: (job) => client.json("DELETE", `/api/crons/${encodeURIComponent(job.id)}`),
  };
}

/** Jobs bound to a tab, read from the same Cron list and Sentinel graph sources as the Jobs view. */
export function useTabJobs(
  tabId: string,
  workspaceId: string | null,
  adapter: AutomationGraphAdapter = hostAutomationAdapter,
  jobActionAdapter: JobsActionAdapter = hostJobsActionAdapter,
) {
  const remote = useMemo(() => parseCompositeTabId(tabId), [tabId]);
  const muxStore = useContext(MuxStateStoreContext);
  const readRemotePeerName = () => (remote && muxStore ? muxStore.getState().tabs[tabId]?.remote_peer_name ?? null : null);
  const remotePeerName = useSyncExternalStore(
    remote && muxStore ? muxStore.subscribe : noMuxSubscription,
    readRemotePeerName,
    readRemotePeerName,
  );
  const sources = useMemo(() => (!remote && workspaceId ? [workspaceId] : NO_SOURCES), [remote, workspaceId]);
  const graphs = useWorkspaceGraphs(adapter, "sidebar", sources);
  const localCrons = useCronJobs(null);
  const peerCrons = usePeerCrons(remote?.peerId, Boolean(remote));
  const remoteProjected = useMemo(
    () => remote ? projectRemoteTabCrons({
      peerId: remote.peerId,
      peerName: remotePeerName,
      rawTabId: remote.remoteTabId,
      crons: peerCrons.crons,
      inventoryResources: peerCrons.resources,
    }) : [],
    [remote, remotePeerName, peerCrons.crons, peerCrons.resources],
  );
  const { blueprints, sentinels } = useMemo(
    () => (remote ? { blueprints: [], sentinels: [] } : tabBlueprintJobs(graphs, tabId)),
    [remote, graphs, tabId],
  );
  const activeCrons = useMemo(
    () => (remote ? remoteProjected.map((entry) => entry.job) : (localCrons.jobs ?? [])),
    [remote, remoteProjected, localCrons.jobs],
  );
  const effectiveTabId = remote ? remote.remoteTabId : tabId;
  const merged = useMemo(() => mergeJobs(NO_JOBS_FILTER, activeCrons, sentinels), [activeCrons, sentinels]);
  const chips = useMemo(() => jobsForTab(merged, effectiveTabId), [merged, effectiveTabId]);
  const byKey = useMemo(() => new Map(merged.map((job) => [tabJobKey({ kind: job.kind, id: mergedJobId(job) }), job])), [merged]);
  const authorityByKey = useMemo(() => {
    if (!remote) return null;
    const map = new Map<string, RemoteCronAuthority>();
    for (const entry of remoteProjected) map.set(`cron:${entry.job.id}`, entry.authority);
    return map;
  }, [remote, remoteProjected]);
  const graphFor = useCallback((id: string) => graphs.find((graph) => graph.attachment.workspace_id === id), [graphs]);
  const effectiveActionAdapter = useMemo(
    () => (remote && jobActionAdapter === hostJobsActionAdapter ? peerJobsActionAdapter(remote.peerId) : jobActionAdapter),
    [remote, jobActionAdapter],
  );
  const refreshCrons = remote ? peerCrons.refresh : localCrons.refresh;
  const context = useMemo<JobActionContext>(
    () => ({ adapter, jobActions: effectiveActionAdapter, graphFor, refreshCrons }),
    [adapter, effectiveActionAdapter, graphFor, refreshCrons],
  );
  const refresh = useCallback(
    () => Promise.allSettled([refreshCrons(), ...graphs.map((graph) => graph.refresh())]),
    [refreshCrons, graphs],
  );
  const remoteTarget = useMemo(
    () => (remote ? { peerId: remote.peerId, peerName: remotePeerName } : null),
    [remote, remotePeerName],
  );
  return { chips, byKey, authorityByKey, remoteTarget, blueprints, context, refresh };
}
