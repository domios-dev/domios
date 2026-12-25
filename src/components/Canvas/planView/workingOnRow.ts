import type { PlanTaskView as Task } from "../planProjection";
import { formatAge } from "../../../lib/timeLabels";
import type { Tab } from "../../../lib/types";
import type { TaskStatus } from "../types";
import { CHIP_FIELD_LABELS, pickHighestLaneWarning, type LaneWarningId } from "./laneWatchdogLabels";
import { middleTruncateSlug } from "./textTruncate";
import { t } from "../../../i18n";

export type WorkingOnTone = "info" | "amber" | "red" | "grey";

export type WorkingOnChipKind = "model" | "tab" | "peer" | "branch" | "age" | "warn";

export interface WorkingOnChip {
  kind: WorkingOnChipKind;
  tone: WorkingOnTone;
  fieldLabel: string;
  label: string;
}

export interface WorkingOnRowModel {
  chips: WorkingOnChip[];
}

const WORKING_STATUSES = new Set<TaskStatus>(["in_progress", "in_review"]);
const LOCAL_PEERS = new Set(["", "local", "localhost", "self"]);
const CHIP_ORDER: WorkingOnChipKind[] = ["model", "tab", "peer", "branch", "age", "warn"];

const EMPTY_LABELS = new Set(["", "unknown"]);

export interface WorkingOnTask {
  id: string;
  status: TaskStatus;
  model?: string | null;
  peer?: string | null;
  assigned_tab_id?: string | null;
  taken_by_role?: string | null;
  created_at?: number;
  updated_at?: number;
  status_changed_at?: number;
  activity_at?: number;
  lane?: Pick<NonNullable<Task["lane"]>, "tab_id" | "branch"> | null;
  milestones?: Task["milestones"];
}

function clean(value?: string | null): string | null {
  const text = value?.trim() ?? "";
  return text && !EMPTY_LABELS.has(text.toLowerCase()) ? text : null;
}

function shortId(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id;
}

function remotePeer(task: WorkingOnTask): string | null {
  const peer = clean(task.peer);
  return peer && !LOCAL_PEERS.has(peer.toLowerCase()) ? peer : null;
}

function activityTs(task: WorkingOnTask): number {
  let ts = task.activity_at ?? task.status_changed_at ?? task.updated_at ?? task.created_at ?? 0;
  for (const m of task.milestones ?? []) if (m.ts > ts) ts = m.ts;
  return ts;
}

function ageLabel(ts: number, now: number): string | null {
  return ts > 0 ? formatAge(ts, now) : null;
}

function chip(
  kind: WorkingOnChipKind,
  tone: WorkingOnTone,
  label: string,
): WorkingOnChip {
  return { kind, tone, fieldLabel: t(CHIP_FIELD_LABELS[kind]), label };
}

function sortChips(chips: WorkingOnChip[]): WorkingOnChip[] {
  return [...chips].sort(
    (a, b) => CHIP_ORDER.indexOf(a.kind) - CHIP_ORDER.indexOf(b.kind),
  );
}

// Lane hygiene warnings (branch missing, tab gone) are active-task-only via working-on chips.
// Done/paused/pending cards surface branch metadata when present, not duplicate warn chips.
export function deriveWorkingOnRow(
  task: WorkingOnTask,
  tabs: Record<string, Tab>,
  now: number = Date.now(),
): WorkingOnRowModel | null {
  if (!WORKING_STATUSES.has(task.status)) return null;

  const chips: WorkingOnChip[] = [];
  const warnings: LaneWarningId[] = [];

  const model = clean(task.model);
  if (model) chips.push(chip("model", "info", model));

  const peer = remotePeer(task);
  const tabId = clean(task.assigned_tab_id) ?? clean(task.lane?.tab_id);
  if (tabId) {
    const tab = tabs[tabId];
    if (tab) {
      chips.push(chip("tab", "info", clean(tab.title) ?? shortId(tabId)));
    } else if (peer) {
      chips.push(chip("tab", "grey", shortId(tabId)));
    } else {
      warnings.push("tab_gone");
    }
  } else {
    warnings.push("no_tab_recorded");
  }

  if (peer) chips.push(chip("peer", "grey", peer));

  const branch = clean(task.lane?.branch);
  if (branch) chips.push(chip("branch", "info", middleTruncateSlug(branch)));
  else warnings.push("branch_missing");

  const age = ageLabel(activityTs(task), now);
  if (age) chips.push(chip("age", "info", age));

  const warn = pickHighestLaneWarning(warnings);
  if (warn) chips.push(chip("warn", warn.tone, warn.label));

  return { chips: sortChips(chips) };
}
