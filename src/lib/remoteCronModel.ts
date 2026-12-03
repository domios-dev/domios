import type { CronJob } from "./types";
import type { ObservedPeerTab } from "../store/multiplexer/pairedWorkspaceProjection";
import { cronMeta } from "../components/Jobs/jobRowModel";
import { isCronRunning } from "../components/Jobs/jobsModel";
import { capabilityFor } from "../components/MeshPanel/meshResourceActions";
import { CRON_ID_PREFIX, type InventoryCapability, type InventoryOperation, type Service } from "../components/MeshPanel/types";

export interface RemoteCronAuthority {
  canRead: boolean;
  canToggle: boolean;
  canDelete: boolean;
  canTrigger: boolean;
  canCancel: boolean;
  canEditSchedule: boolean;
  readOnly: boolean;
}

export interface RemoteProjectedCron {
  job: CronJob;
  service: Service;
  authority: RemoteCronAuthority;
  running: boolean;
  runningTab: ObservedPeerTab | null;
  runningTabVisible: boolean;
  meta: string;
}

export interface RemoteWorkspaceCronProjection {
  byTeam: Map<string, RemoteProjectedCron[]>;
  workspaceCrons: RemoteProjectedCron[];
  all: RemoteProjectedCron[];
  runningCount: number;
}

const READ_ONLY_CRON_CAPABILITIES: Record<InventoryOperation, InventoryCapability> = {
  get: { allowed: true },
  history: { allowed: true },
  update_schedule: { allowed: false, unavailable_reason: "not_authorized" },
  delete: { allowed: false, unavailable_reason: "not_authorized" },
  enable: { allowed: false, unavailable_reason: "not_authorized" },
  disable: { allowed: false, unavailable_reason: "not_authorized" },
  trigger: { allowed: false, unavailable_reason: "not_authorized" },
  cancel: { allowed: false, unavailable_reason: "not_authorized" },
};

/** Fallback cron service projection when inventory is absent: readable, never mutating. */
export function synthesizeReadOnlyCronService(
  job: CronJob,
  peerId: string,
  peerName?: string | null,
): Service {
  const id = `${CRON_ID_PREFIX}${job.id}`;
  return {
    id,
    resource_id: id,
    name: job.name,
    kind: "cron",
    protected: job.protected === true,
    ...(job.description ? { description: job.description } : {}),
    health_mode: "http",
    health_interval: 0,
    health_ttl: 0,
    health: { status: "unknown" },
    push_enabled: false,
    schedule: job.schedule,
    ...(job.next_run != null ? { next_run: job.next_run } : {}),
    ...(job.last_run ? { last_run_status: job.last_run.status } : {}),
    registered_at: job.created_at,
    updated_at: job.created_at,
    enabled: job.enabled,
    source_peer_id: peerId,
    source_peer: peerName ?? undefined,
    machine_id: peerId,
    machine_name: peerName ?? peerId,
    capabilities: {
      ...READ_ONLY_CRON_CAPABILITIES,
      ...(job.protected ? { delete: { allowed: false, unavailable_reason: "protected_resource" } } : {}),
    },
  };
}

/** Merge authoritative peer inventory capabilities onto a remote cron service, defaulting read-only when absent. */
export function resolveRemoteCronService(
  job: CronJob,
  peerId: string,
  inventoryResources: readonly Service[],
  peerName?: string | null,
): Service {
  const targetId = `${CRON_ID_PREFIX}${job.id}`;
  const found = inventoryResources.find(
    (resource) => resource.id === targetId || resource.resource_id === targetId,
  );
  if (!found) return synthesizeReadOnlyCronService(job, peerId, peerName);
  const name = peerName ?? found.machine_name ?? found.source_peer ?? peerId;
  return {
    ...found,
    source_peer_id: peerId,
    source_peer: name,
    machine_id: found.machine_id ?? peerId,
    machine_name: name,
    capabilities: found.capabilities ?? READ_ONLY_CRON_CAPABILITIES,
  };
}

export function remoteCronAuthority(
  job: Pick<CronJob, "enabled" | "protected">,
  service: Service,
  peerOnline = true,
): RemoteCronAuthority {
  const canRead = capabilityFor(service, "get").allowed;
  const canToggle = peerOnline && capabilityFor(service, job.enabled ? "disable" : "enable").allowed;
  const canDelete = peerOnline && !job.protected && capabilityFor(service, "delete").allowed;
  const canTrigger = peerOnline && capabilityFor(service, "trigger").allowed;
  const canCancel = peerOnline && capabilityFor(service, "cancel").allowed;
  const canEditSchedule = peerOnline && capabilityFor(service, "update_schedule").allowed;
  return {
    canRead,
    canToggle,
    canDelete,
    canTrigger,
    canCancel,
    canEditSchedule,
    readOnly: !canToggle && !canDelete && !canTrigger && !canCancel && !canEditSchedule,
  };
}

function cronBoundToAnyTab(job: CronJob, rawTabIds: ReadonlySet<string>): boolean {
  if (rawTabIds.size === 0) return false;
  return Boolean(
    (job.creator_tab_id && rawTabIds.has(job.creator_tab_id))
    || (job.report_target_tab_id && rawTabIds.has(job.report_target_tab_id))
    || (job.last_run?.tab_id && rawTabIds.has(job.last_run.tab_id)),
  );
}

function compareProjectedCrons(left: RemoteProjectedCron, right: RemoteProjectedCron): number {
  const leftActive = Number(left.running || left.job.enabled);
  const rightActive = Number(right.running || right.job.enabled);
  return Number(right.running) - Number(left.running)
    || rightActive - leftActive
    || left.job.name.localeCompare(right.job.name);
}

export function projectRemoteWorkspaceCrons(params: {
  peerId: string;
  peerName?: string | null;
  workspaceId: string;
  crons: readonly CronJob[];
  inventoryResources: readonly Service[];
  visibleTabs: readonly ObservedPeerTab[];
  hiddenTabs?: readonly ObservedPeerTab[];
  teamIds: ReadonlySet<string>;
  peerOnline?: boolean;
}): RemoteWorkspaceCronProjection {
  const {
    peerId,
    peerName,
    workspaceId,
    crons,
    inventoryResources,
    visibleTabs,
    hiddenTabs = [],
    teamIds,
    peerOnline = true,
  } = params;

  const visibleByRawId = new Map<string, ObservedPeerTab>();
  for (const session of visibleTabs) {
    if (!session.peerId) visibleByRawId.set(session.tab.id, session);
  }
  const hiddenByRawId = new Map<string, ObservedPeerTab>();
  for (const session of hiddenTabs) {
    if (!session.peerId && !visibleByRawId.has(session.tab.id)) {
      hiddenByRawId.set(session.tab.id, session);
    }
  }
  const allRawTabIds = new Set<string>([...visibleByRawId.keys(), ...hiddenByRawId.keys()]);

  const byTeam = new Map<string, RemoteProjectedCron[]>();
  const workspaceCrons: RemoteProjectedCron[] = [];
  const all: RemoteProjectedCron[] = [];

  for (const job of crons) {
    if (job.workspace_id !== workspaceId && !cronBoundToAnyTab(job, allRawTabIds)) continue;
    const service = resolveRemoteCronService(job, peerId, inventoryResources, peerName);
    const authority = remoteCronAuthority(job, service, peerOnline);
    if (!authority.canRead) continue;

    const running = isCronRunning(job);
    const runTabId = running ? job.last_run?.tab_id ?? null : null;
    const visibleMatch = runTabId ? visibleByRawId.get(runTabId) ?? null : null;
    const hiddenMatch = runTabId && !visibleMatch ? hiddenByRawId.get(runTabId) ?? null : null;

    const entry: RemoteProjectedCron = {
      job,
      service,
      authority,
      running,
      runningTab: visibleMatch ?? hiddenMatch,
      runningTabVisible: visibleMatch !== null,
      meta: cronMeta(job),
    };
    all.push(entry);

    if (job.team_id && teamIds.has(job.team_id)) {
      const list = byTeam.get(job.team_id);
      if (list) list.push(entry);
      else byTeam.set(job.team_id, [entry]);
    } else {
      workspaceCrons.push(entry);
    }
  }

  for (const list of byTeam.values()) list.sort(compareProjectedCrons);
  workspaceCrons.sort(compareProjectedCrons);
  all.sort(compareProjectedCrons);

  return {
    byTeam,
    workspaceCrons,
    all,
    runningCount: all.filter((entry) => entry.running).length,
  };
}

export function projectRemoteTabCrons(params: {
  peerId: string;
  peerName?: string | null;
  rawTabId: string;
  crons: readonly CronJob[];
  inventoryResources: readonly Service[];
  peerOnline?: boolean;
}): RemoteProjectedCron[] {
  const { peerId, peerName, rawTabId, crons, inventoryResources, peerOnline = true } = params;
  const tabSet = new Set([rawTabId]);
  const projected: RemoteProjectedCron[] = [];
  for (const job of crons) {
    if (!cronBoundToAnyTab(job, tabSet)) continue;
    const service = resolveRemoteCronService(job, peerId, inventoryResources, peerName);
    const authority = remoteCronAuthority(job, service, peerOnline);
    if (!authority.canRead) continue;
    projected.push({
      job,
      service,
      authority,
      running: isCronRunning(job),
      runningTab: null,
      runningTabVisible: false,
      meta: cronMeta(job),
    });
  }
  return projected.sort(compareProjectedCrons);
}

/** Resolve the best matching peer cron when opening from a chat completion card ("Cron · <name> · <status>"). */
export function resolveRemoteCronForOpenJob(
  crons: readonly CronJob[],
  cronNameOrId: string,
  context: { workspaceId?: string | null; teamId?: string | null; tabId?: string | null } = {},
): CronJob | null {
  const target = cronNameOrId.trim();
  if (!target) return null;
  const byId = crons.find((job) => job.id === target);
  if (byId) return byId;
  const matches = crons.filter((job) => job.name === target);
  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0];
  if (context.tabId) {
    const tabSet = new Set([context.tabId]);
    const tabBound = matches.find((job) => cronBoundToAnyTab(job, tabSet));
    if (tabBound) return tabBound;
  }
  if (context.teamId) {
    const teamMatch = matches.find((job) => job.team_id === context.teamId);
    if (teamMatch) return teamMatch;
  }
  if (context.workspaceId) {
    const wsMatch = matches.find((job) => job.workspace_id === context.workspaceId);
    if (wsMatch) return wsMatch;
  }
  return matches[0];
}
