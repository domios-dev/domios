import { defineProviderIo, ioValue, type HostIoSteps, type IoExports, type AnalyticsQuery, type AnalyticsSnapshot, type AgentCommandCtx, type PluginModule } from "@codeterm/plugin-sdk";
import { cohortsVerb, type Ask } from "./cohort/verb";

/** What the view receives: a snapshot, the host's refusal, or no answer at all. Never a synthesized figure. */
export type QueryOutcome =
  | { kind: "snapshot"; snapshot: AnalyticsSnapshot }
  | { kind: "refused"; message: string }
  | { kind: "unavailable" };

/** Compare report outcome: task cards + cell summaries, a refusal, or no answer. */
export type CompareOutcome =
  | { kind: "compare"; snapshot: CompareSnapshot }
  | { kind: "refused"; message: string }
  | { kind: "unavailable" };

export type CompareSnapshot = {
  fairness: string;
  task_class?: unknown;
  task_cards: unknown[];
  cell_summaries: unknown[];
};

/** One run of the plugin's own advisor schedule, as the host's cron history reports it. */
export type AdviceRun = {
  run_id: string;
  started_at: number;
  finished_at: number | null;
  status: string;
  summary: string | null;
};

/** Advisor runs, a started run, the host's refusal, or no answer. */
export type AdviceOutcome =
  | { kind: "runs"; runs: AdviceRun[] }
  | { kind: "started"; run_id: string }
  | { kind: "refused"; message: string }
  | { kind: "unavailable" };

/** The one schedule the Advice section reads and starts; the host scopes it to this plugin. */
const ADVISOR_SCHEDULE = "model-choice-review";

type AnalyticsPort = { query(query: unknown): unknown };
type ComparePort = { compare(query: unknown): unknown };

function isSnapshot(value: object): value is AnalyticsSnapshot {
  const candidate = value as Partial<AnalyticsSnapshot>;
  return typeof candidate.scope === "object" && typeof candidate.recording === "object" && typeof candidate.tokens === "object";
}

function isCompareSnapshot(value: object): value is CompareSnapshot {
  const candidate = value as Partial<CompareSnapshot>;
  return Array.isArray(candidate.task_cards) && Array.isArray(candidate.cell_summaries);
}

function refusalMessage(answer: object): string | null {
  const refusal = answer as { error?: unknown; message?: unknown };
  if (typeof refusal.error !== "string") return null;
  return typeof refusal.message === "string" ? refusal.message : refusal.error;
}

export function runQuery(query: unknown, analytics?: AnalyticsPort): QueryOutcome {
  if (!analytics) return { kind: "unavailable" };
  if (!query || typeof query !== "object" || Array.isArray(query)) {
    return { kind: "refused", message: "query must be an object" };
  }
  const answer = analytics.query(query);
  if (!answer || typeof answer !== "object") return { kind: "unavailable" };
  const message = refusalMessage(answer);
  if (message) return { kind: "refused", message };
  return isSnapshot(answer) ? { kind: "snapshot", snapshot: answer } : { kind: "unavailable" };
}

export function runCompare(query: unknown, port?: ComparePort): CompareOutcome {
  if (!port) return { kind: "unavailable" };
  if (!query || typeof query !== "object" || Array.isArray(query)) {
    return { kind: "refused", message: "query must be an object" };
  }
  const answer = port.compare(query);
  if (!answer || typeof answer !== "object") return { kind: "unavailable" };
  const message = refusalMessage(answer);
  if (message) return { kind: "refused", message };
  return isCompareSnapshot(answer) ? { kind: "compare", snapshot: answer } : { kind: "unavailable" };
}

/** The plugin's own "better statistics" switch; the host only receives it as a query option. */
function jevSplit(): boolean {
  try {
    return (JSON.parse(host.settingsJson()) as { use_jev?: unknown } | null)?.use_jev === true;
  } catch {
    return false;
  }
}

export function adviceOutcome(answer: unknown, method: "adviceRuns" | "adviceRun"): AdviceOutcome {
  if (!answer || typeof answer !== "object") return { kind: "unavailable" };
  const message = refusalMessage(answer);
  if (message) return { kind: "refused", message };
  const reply = answer as { runs?: unknown; run_id?: unknown };
  if (method === "adviceRuns") {
    return Array.isArray(reply.runs) ? { kind: "runs", runs: reply.runs as AdviceRun[] } : { kind: "unavailable" };
  }
  return typeof reply.run_id === "string" ? { kind: "started", run_id: reply.run_id } : { kind: "unavailable" };
}

function* viewCall(method: string, args: unknown): HostIoSteps<QueryOutcome | CompareOutcome | AdviceOutcome> {
  if (method === "adviceRuns" || method === "adviceRun") {
    const op = method === "adviceRuns" ? "scheduleRuns" : "scheduleTrigger";
    return adviceOutcome(yield* ioValue<unknown>({op, schedule: ADVISOR_SCHEDULE}), method);
  }
  const query = (args as { query?: unknown } | null)?.query;
  if (!query || typeof query !== "object" || Array.isArray(query)) {
    return { kind: "refused", message: "query must be an object" };
  }
  if (method === "query") {
    const answer = yield* ioValue<unknown>({op: "analyticsQuery", query: {...(query as AnalyticsQuery), jev_split: jevSplit()}});
    return runQuery(query, {query: () => answer});
  }
  if (method === "compare") {
    const answer = yield* ioValue<unknown>({op: "analyticsCompare", query: query as AnalyticsQuery});
    return runCompare(query, {compare: () => answer});
  }
  return { kind: "refused", message: `unknown method: ${method}` };
}

const askSnapshot: Ask = function* (query) {
  const answer = yield* ioValue<unknown>({op: "analyticsQuery", query: {...query, jev_split: jevSplit()}});
  const result = runQuery(query, {query: () => answer});
  if (result.kind === "snapshot") return { groups: result.snapshot.tokens.groups };
  return { error: result.kind === "refused" ? result.message : "analytics unavailable" };
};

function* onAgentCommand(ctx: AgentCommandCtx): HostIoSteps<{ result: string } | { error: string }> {
  if (ctx.verb !== "cohorts") return { error: `unknown verb: ${ctx.verb}` };
  const out = yield* cohortsVerb(ctx.args, askSnapshot);
  const parsed = JSON.parse(out) as { error?: string };
  return typeof parsed.error === "string" ? { error: parsed.error } : { result: out };
}

const plugin: IoExports<PluginModule> = {
  viewCall,
  onAgentCommand,
};

export default defineProviderIo(plugin, () => host.io);
