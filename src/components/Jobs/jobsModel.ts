import { isBlueprintDocument } from "../../lib/blueprintProjectionView";
import type { CronJob } from "../../lib/types";
import { ALL_JOBS_SCOPE, automationKey, type AutomationGraph, type AutomationIdentity } from "../Automation/types";
import { blueprintTitle, type BlueprintScenarioJob } from "../Automation/scenarios";
import { pipelineModel, type PipelineView } from "../Automation/pipelineModel";
import { t } from "../../i18n";

export interface BlueprintJob {
  pipeline: PipelineView;
  identity: AutomationIdentity;
  stopAllowed: boolean;
}

export function blueprintJobs(graph: AutomationGraph): BlueprintJob[] {
  return (graph.blueprints ?? []).filter((blueprint) => !isBlueprintDocument(blueprint.call_graph) || blueprint.call_graph.kind !== "watch").map((blueprint) => {
    const scenario = graph.scenarios.find((entry) => entry.id === blueprint.id);
    const identity: AutomationIdentity = scenario?.root ?? {
      kind: "blueprint", id: blueprint.id, workspace_id: graph.workspace_id,
      team_id: blueprint.owner?.team_id ?? null, owner_tab_id: blueprint.owner?.tab_id ?? null,
    };
    const root = graph.nodes.find((node) => automationKey(node.identity) === automationKey(identity));
    return { pipeline: pipelineModel(blueprint), identity, stopAllowed: root?.stop.allowed ?? true };
  });
}

export const ALL_JOBS = ALL_JOBS_SCOPE;

/** A null field is an absent capsule: no filter on that axis. */
export interface JobsFilter {
  workspaceId: string | null;
  teamId: string | null;
}

export const NO_JOBS_FILTER: JobsFilter = { workspaceId: null, teamId: null };

export type MergedJob =
  | { kind: "cron"; cron: CronJob; title: string; active: boolean; state: string }
  | { kind: "blueprint"; blueprint: BlueprintJob; title: string; active: boolean; state: string }
  | { kind: "sentinel"; sentinel: BlueprintScenarioJob; title: string; active: boolean; state: string };

/** A Cron works only while one of its runs is in progress; being enabled is only waiting for its schedule. */
export function isCronRunning(job: Pick<CronJob, "last_run">): boolean {
  return job.last_run?.status === "Running" || job.last_run?.status === "AwaitingOwnerPrompt";
}

export function cronStateCode(job: CronJob): "running" | "enabled" | "paused" {
  if (isCronRunning(job)) return "running";
  return job.enabled ? "enabled" : "paused";
}

export function cronState(job: CronJob): string {
  const code = cronStateCode(job);
  if (code === "running") return t("Running");
  return code === "enabled" ? t("Enabled") : t("Paused");
}

export function matchesJobsFilter(filter: JobsFilter, workspaceId: string, teamId: string | null | undefined): boolean {
  return (filter.workspaceId === null || workspaceId === filter.workspaceId)
    && (filter.teamId === null || (teamId ?? null) === filter.teamId);
}

export function mergeJobs(filter: JobsFilter, crons: readonly CronJob[], sentinels: readonly BlueprintScenarioJob[], blueprints: readonly BlueprintJob[] = [], teamNames: ReadonlyMap<string, string> = new Map()): MergedJob[] {
  const blueprintIds = new Set(blueprints.map((job) => JSON.stringify([job.identity.workspace_id, job.pipeline.id])));
  const jobs: MergedJob[] = [
    ...crons.filter((job) => matchesJobsFilter(filter, job.workspace_id, job.team_id)).map((cron): MergedJob => ({
      kind: "cron",
      cron,
      title: cron.role === "curator"
        ? t("Curator · {name}", { name: (cron.team_id && teamNames.get(cron.team_id)) || cron.curator_team_name || cron.curator_plan_name || cron.task })
        : cron.protected && cron.name === "mem-dreaming-auto" ? t("Tidy up memory") : cron.name,
      active: cron.enabled || isCronRunning(cron),
      state: cronStateCode(cron),
    })),
    ...blueprints.filter((job) => matchesJobsFilter(filter, job.identity.workspace_id, job.identity.team_id)).map((blueprint): MergedJob => ({
      kind: "blueprint", blueprint, title: blueprint.pipeline.name,
      active: ["active", "running", "finishing"].includes(blueprint.pipeline.state.toLowerCase()),
      state: blueprint.pipeline.state,
    })),
    ...sentinels.filter((job) => !blueprintIds.has(JSON.stringify([job.scenario.root.workspace_id, job.scenario.id])) && matchesJobsFilter(filter, job.scenario.root.workspace_id, job.scenario.root.team_id)).map((sentinel): MergedJob => ({
      kind: "sentinel",
      sentinel,
      title: blueprintTitle(sentinel.scenario, sentinel.root),
      active: ["active", "running", "finishing"].includes(sentinel.state.toLowerCase()),
      state: sentinel.state,
    })),
  ];
  return jobs.sort((a, b) => Number(b.active) - Number(a.active) || a.title.localeCompare(b.title));
}

export function clearableJobs(jobs: readonly MergedJob[]): MergedJob[] {
  return jobs.filter((job) => job.kind === "cron"
    ? !job.cron.protected && !job.cron.enabled && !isCronRunning(job.cron)
    : ["stopped", "expired", "finished"].includes(job.state.toLowerCase()));
}

export interface JobsIndicator {
  count: number;
  running: number;
}

/** A running Cron run or a live Blueprint graph; an enabled Cron waiting for its schedule is not running. */
/** The one rule every working count and dot follows: a run executes right now.
 *  A Cron run in progress, or a Blueprint or Sentinel running or finishing; an enabled Cron or a watching Sentinel is calm. */
export function isJobRunning(job: MergedJob): boolean {
  return job.kind === "cron" ? isCronRunning(job.cron) : ["running", "finishing"].includes(job.state.toLowerCase());
}

export function jobsIndicator(jobs: { crons: readonly CronJob[]; sentinels: readonly BlueprintScenarioJob[]; blueprints?: readonly BlueprintJob[] }, scope: JobsFilter): JobsIndicator {
  const merged = mergeJobs(scope, jobs.crons, jobs.sentinels, jobs.blueprints);
  return { count: merged.length, running: merged.filter(isJobRunning).length };
}

export function jobsAccessibleName({ count, running }: JobsIndicator): string {
  if (count === 0) return t("Jobs");
  return running > 0
    ? t("Jobs, {count}, {running} running", { count, running })
    : t("Jobs, {count}", { count });
}

export function canStopJob(job: MergedJob): boolean {
  if (job.kind === "blueprint") return job.state !== "stopped" && job.blueprint.stopAllowed;
  return job.kind === "cron"
    ? isCronRunning(job.cron)
    : ["active", "running", "finishing"].includes(job.state.toLowerCase()) && Boolean(job.sentinel.root?.stop.allowed);
}

/** Normalizes raw job states to the canonical English tone key used by `stateTone` (enabled crons stay calm yellow, never green). */
export function jobStateToneCode(state: string): string {
  const value = state.toLowerCase();
  if (["running", "finishing"].includes(value)) return "running";
  if (value === "active") return "active";
  if (["stopped", "paused", "expired", "finished"].includes(value)) return "stopped";
  if (value === "enabled" || value === "scheduled") return "scheduled";
  // i18n-ignore: raw state code consumed by stateTone for dot colour
  if (value === "awaitingownerprompt" || value === "waiting on you") return "waiting on you";
  return state;
}

export function jobStateLabel(state: string): string {
  const value = state.toLowerCase();
  if (["running", "finishing"].includes(value)) return t("running");
  if (value === "active") return t("active");
  if (["stopped", "paused", "expired", "finished"].includes(value)) return t("stopped");
  if (value === "enabled" || value === "scheduled") return t("scheduled");
  if (value === "awaitingownerprompt" || value === "waiting on you") return t("waiting on you");
  return state;
}

export type TabJobState = "waiting on you" | "active" | "scheduled" | "stopped";

export interface TabJob {
  id: string;
  title: string;
  kind: MergedJob["kind"];
  state: TabJobState;
}

const TAB_JOB_STATE_ORDER: readonly TabJobState[] = ["waiting on you", "active", "scheduled", "stopped"];

/** Creator, report target, and the latest run's tab bind a Cron; creator, owner, and tab handler targets bind a Sentinel. */
function boundTabIds(job: MergedJob): (string | null | undefined)[] {
  if (job.kind === "cron") return [job.cron.creator_tab_id, job.cron.report_target_tab_id, job.cron.last_run?.tab_id];
  if (job.kind === "blueprint") return [job.blueprint.identity.owner_tab_id];
  const { scenario, root } = job.sentinel;
  const targets = root?.outcomes.flatMap((outcome) => outcome.handlers.map((handler) => handler.target?.kind === "worker" ? handler.target.id : null)) ?? [];
  return [scenario.root.owner_tab_id, root?.identity.owner_tab_id, root?.blueprint_definition?.creator_tab_id, ...targets];
}

export function tabJobState(job: MergedJob): TabJobState {
  // i18n-ignore: TabJobState discriminant enum value
  if (job.kind === "cron" && job.cron.last_run?.status === "AwaitingOwnerPrompt") return "waiting on you";
  if (isJobRunning(job) || (job.kind !== "cron" && job.state.toLowerCase() === "active")) return "active";
  return (job.kind === "cron" && job.cron.enabled) || (job.kind === "blueprint" && job.state === "idle") ? "scheduled" : "stopped";
}

export function tabJobKey(job: Pick<TabJob, "kind" | "id">): string {
  return `${job.kind}:${job.id}`;
}

export function mergedJobId(job: MergedJob): string {
  if (job.kind === "blueprint") return job.blueprint.pipeline.id;
  return job.kind === "cron" ? job.cron.id : job.sentinel.scenario.id;
}

export function jobsForTab(jobs: readonly MergedJob[], tabId: string): TabJob[] {
  return jobs
    .filter((job) => boundTabIds(job).includes(tabId))
    .map((job): TabJob => ({ id: mergedJobId(job), title: job.title, kind: job.kind, state: tabJobState(job) }))
    .sort((a, b) => TAB_JOB_STATE_ORDER.indexOf(a.state) - TAB_JOB_STATE_ORDER.indexOf(b.state) || a.title.localeCompare(b.title));
}

export function tabJobAccessibleName(job: TabJob): string {
  return t("Job {title}, {state}", { title: job.title, state: jobStateLabel(job.state) });
}

export function jobWorkspace(job: MergedJob): string {
  if (job.kind === "blueprint") return job.blueprint.identity.workspace_id;
  return job.kind === "cron" ? job.cron.workspace_id : job.sentinel.scenario.root.workspace_id;
}
