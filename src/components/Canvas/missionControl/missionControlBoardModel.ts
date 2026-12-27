import { curatorPresentation } from "./missionControlEventPresentation";
import { formatDuration } from "../../../lib/timeLabels";
import { getLocale, msg, t, tp } from "@codeterm/chat-core";
// Pure reading of the stored Mission Control projection. Nothing here opens a
// session log, parses note prose, or invents a figure the contract does not carry.

import { resolveModelDisplayName, type ModelDisplayCatalogue } from "../../../lib/agentModelName";
import { classify, type UsageState } from "../../../types/usage";
import type { MilestoneKind } from "../types";
import type {
  EventLog,
  HeldForDecision,
  KpiNotRecordingReason,
  MissionControlSpend,
  PlanEvent,
  PlanTaskCounts,
  ProviderSpend,
} from "./missionControlState";

export type BoardLayout = "wide" | "narrow";

/** Below this the board stacks its panels in one column. */
export const BOARD_NARROW_MAX_PX = 720;

export function boardLayout(width: number): BoardLayout {
  return width > 0 && width <= BOARD_NARROW_MAX_PX ? "narrow" : "wide";
}

/** Spend, models and the active plan side by side on a wide board; one column on a phone. */
export const BOARD_ROW_COLUMNS: Record<BoardLayout, string> = {
  wide: "repeat(3, minmax(0, 1fr))",
  narrow: "minmax(0, 1fr)",
};

export function formatCount(value: number): string {
  const locale = getLocale();
  return Math.round(value).toLocaleString(locale === "en" ? "en-US" : locale);
}

/** A small share keeps one decimal so a real model never rounds away to 0%. */
export function formatSharePct(value: number): string {
  if (!Number.isFinite(value)) return "0%";
  const rounded = value >= 10 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${rounded}%`;
}

export function formatCountOf(count: number, one: string, many: string): string {
  return `${formatCount(count)} ${count === 1 ? one : many}`;
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

export function formatClock(ts: number): string {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatHourBand(ts: number): string {
  return `${pad(new Date(ts).getHours())}:00`;
}

const KIND_LABELS: Record<string, string> = {
  curator_round: msg("Curator"),
  tab_todo_linked: msg("Checklist"),
  tab_todo_shared: msg("Checklist shared"),
  tab_todo_approved: msg("Checklist approved"),
  tab_todo_amended: msg("Checklist amended"),
  curator: msg("Curator"),
  planning: msg("Planning"),
  task_created: msg("Task added"),
  decision: msg("Decision"),
  review: msg("Verdict"),
  worker_report: msg("Report"),
  gate: msg("Question"),
  status_update: msg("Status"),
  qa: msg("QA"),
  bounce: msg("Bounce"),
  accepted: msg("Accepted"),
  acceptance: msg("Accepted"),
  dispatch: msg("Dispatch"),
  incident: msg("Incident"),
  evidence: msg("Evidence"),
  testing: msg("Testing"),
  verification: msg("Verification"),
  integration: msg("Integration"),
  cleanup: msg("Cleanup"),
  skill: msg("Skill kept"),
  regression: msg("Regression gate"),
  retrospective: msg("Retrospective"),
  note: msg("Note"),
  opened: msg("Opened"),
  activated: msg("Activated"),
  archived: msg("Archived"),
  closed: msg("Closed"),
  paused: msg("Paused"),
  resumed: msg("Resumed"),
};

/** Standard daemon lifecycle event bodies translated by event.kind code. */
const LIFECYCLE_EVENT_TEXT: Record<string, string> = {
  opened: msg("Plan opened"),
  activated: msg("Plan activated"),
  archived: msg("Plan archived"),
  closed: msg("Plan closed"),
  paused: msg("Plan paused"),
  resumed: msg("Plan resumed"),
};

/** Kinds the log renders at full strength; everything else stays quiet. */
const STRONG_KINDS = new Set(["planning", "review", "decision", "gate", "incident"]);

export function eventKindLabel(kind: string, declared: readonly MilestoneKind[] = []): string {
  const declaredLabel = declared.find((entry) => entry.key === kind)?.label?.trim();
  if (declaredLabel) return declaredLabel;
  const known = KIND_LABELS[kind];
  if (known) return t(known);
  return kind.replace(/[_-]+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

export interface EventRow {
  key: string;
  time: string;
  kindLabel: string;
  strong: boolean;
  author: string;
  /** The event's task, so the row can name it by its key and open it. */
  taskId: string | null;
  linkedTasks: Array<{ id: string; name: string }>;
  taskName: string | null;
  /** Bounded single-line reading of `body`; never the only copy of the text. */
  preview: string;
  /** The stored note exactly as recorded, reachable through the row's reveal. */
  body: string;
  expandable: boolean;
  /** Present only for a collapsed run of same-agent, same-task reports. */
  runLabel: string | null;
}

export type EventLogRow =
  | { key: string; kind: "day"; label: string }
  | { key: string; kind: "hour"; label: string }
  | { key: string; kind: "event"; event: EventRow };

const DAY_MS = 86_400_000;

function startOfLocalDay(ts: number): number {
  const d = new Date(ts);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** "Today", "Yesterday", else a short local date that names the year only when it is not this one. */
export function formatDayLabel(ts: number, now: number): string {
  const days = Math.round((startOfLocalDay(now) - startOfLocalDay(ts)) / DAY_MS);
  if (days === 0) return t("Today");
  if (days === 1) return t("Yesterday");
  const sameYear = new Date(ts).getFullYear() === new Date(now).getFullYear();
  return new Date(ts).toLocaleDateString(getLocale() === "ru" ? "ru-RU" : "en-US", {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  });
}

/** The log prints a task only as a locator, so a long name is clipped, not wrapped. */
export const EVENT_TASK_NAME_MAX = 36;

/** Punctuation the row prints between a clipped task name and the note itself. */
export const EVENT_PART_SEPARATOR = " · ";

/** The log is an index: a decision or question is read here, not consumed here. */
export const EVENT_PREVIEW_MAX = 100;
export const EVENT_LINKED_TASKS_PREVIEW = 3;

export const EVENT_REVEAL_SHOW_LABEL = msg("Show full event text");
export const EVENT_REVEAL_HIDE_LABEL = msg("Hide full event text");

export function clipTaskName(name: string | null): string | null {
  if (!name) return null;
  return name.length > EVENT_TASK_NAME_MAX ? `${name.slice(0, EVENT_TASK_NAME_MAX)}…` : name;
}

/** A word-boundary cut of one flattened line, so the preview never ends mid-token. */
export function eventPreview(body: string): string {
  const flat = body.replace(/\s+/g, " ").trim();
  if (flat.length <= EVENT_PREVIEW_MAX) return flat;
  const cut = flat.slice(0, EVENT_PREVIEW_MAX);
  const lastSpace = cut.lastIndexOf(" ");
  const head = lastSpace > EVENT_PREVIEW_MAX / 2 ? cut.slice(0, lastSpace) : cut;
  return `${head.replace(/[\s,;:.–—-]+$/, "")}…`;
}

function eventRow(event: PlanEvent, index: number, declared: readonly MilestoneKind[]): EventRow {
  const curator = event.kind === "curator_round" ? curatorPresentation(event.text) : null;
  const lifecycleKey = LIFECYCLE_EVENT_TEXT[event.kind];
  const localizedLifecycle = lifecycleKey && event.text === `Plan ${event.kind}` ? t(lifecycleKey) : null;
  const body = curator?.body ?? localizedLifecycle ?? event.text;
  const preview = eventPreview(curator?.preview ?? body);
  return {
    key: `event-${event.ts}-${event.kind}-${index}`,
    time: formatClock(event.ts),
    kindLabel: eventKindLabel(event.kind, declared),
    strong: STRONG_KINDS.has(event.kind),
    author: event.author,
    taskId: event.task_id,
    linkedTasks: event.linked_tasks ?? [],
    taskName: event.task_name === event.text ? null : clipTaskName(event.task_name),
    preview,
    body,
    expandable: preview !== body || (event.linked_tasks?.length ?? 0) > EVENT_LINKED_TASKS_PREVIEW,
    runLabel:
      event.count > 1
        ? t("×{count}, {start} to {end}", { count: event.count, start: formatClock(event.ts), end: formatClock(event.last_ts) })
        : null,
  };
}

/** Rows in the order given, with a day label wherever the local day changes and an hour band wherever the hour turns over.
 *  A page is read alone, so its first row is measured against today. */
export function eventLogRows(
  log: EventLog,
  declared: readonly MilestoneKind[] = [],
  indexOffset = 0,
  now = Date.now(),
): EventLogRow[] {
  const rows: EventLogRow[] = [];
  let day = startOfLocalDay(now);
  let band: string | null = null;
  log.entries.forEach((entry, position) => {
    const index = indexOffset + position;
    const entryDay = startOfLocalDay(entry.ts);
    if (entryDay !== day) {
      day = entryDay;
      band = null;
      rows.push({ key: `day-${index}-${entryDay}`, kind: "day", label: formatDayLabel(entry.ts, now) });
    }
    const hour = formatHourBand(entry.ts);
    if (hour !== band) {
      band = hour;
      rows.push({ key: `band-${index}-${hour}`, kind: "hour", label: hour });
    }
    const event = eventRow(entry, index, declared);
    if (entry.kind === "tab_todo_linked") {
      event.taskName = null;
      event.author = "";
    }
    rows.push({ key: `row-${index}`, kind: "event", event });
  });
  return rows;
}

/** Events per page of the log. */
export const EVENT_LOG_PAGE = 50;

/** Page numbers for the pager: all of them when few, otherwise the ends and the neighbours of the current page. */
export function pagerPages(current: number, count: number): Array<number | "gap"> {
  if (count <= 7) return Array.from({ length: count }, (_, index) => index + 1);
  const shown = new Set([1, count, current - 1, current, current + 1].filter((page) => page >= 1 && page <= count));
  const pages: Array<number | "gap"> = [];
  let previous = 0;
  for (const page of [...shown].sort((a, b) => a - b)) {
    if (page - previous > 1) pages.push("gap");
    pages.push(page);
    previous = page;
  }
  return pages;
}

/** Where the log reads its pages from: the plan's stored log, or the team's cursor-paged event stream. */
export interface EventPager {
  error?: string | null;
  /** Pages known so far, including one more when the source says older events exist. */
  pageCount: number;
  /** One page of events, newest first; null while that page is not loaded yet. */
  page(index: number): PlanEvent[] | null;
  /** Asks the source to fetch a page it does not hold yet. */
  load?(index: number): void;
  /** Short count for the log header. */
  caption: string;
}

export function planEventPager(log: EventLog): EventPager {
  const newest = [...log.entries].reverse();
  return {
    pageCount: Math.max(1, Math.ceil(newest.length / EVENT_LOG_PAGE)),
    page: (index) => newest.slice(index * EVENT_LOG_PAGE, (index + 1) * EVENT_LOG_PAGE),
    caption: eventLogCaption(log),
  };
}

const REF_PATTERN = /\b(?:pl|task)_[a-z0-9]+\b/g;

export type RefPart = { kind: "text"; text: string } | { kind: "ref"; id: string };

/** Splits stored text around plan and task ids so each can be shown by its title. */
export function splitRefs(text: string): RefPart[] {
  const parts: RefPart[] = [];
  let last = 0;
  for (const match of text.matchAll(REF_PATTERN)) {
    const at = match.index ?? 0;
    if (at > last) parts.push({ kind: "text", text: text.slice(last, at) });
    parts.push({ kind: "ref", id: match[0] });
    last = at + match[0].length;
  }
  if (last < text.length) parts.push({ kind: "text", text: text.slice(last) });
  return parts;
}

export function eventLogCaption(log: EventLog): string {
  const events = tp("{count} event", "{count} events", log.recorded_events);
  return log.truncated ? t("latest of {events}", { events }) : events;
}

/** One thing waiting on the owner: an open decision gate or a review held for a decision. */
export interface NeedsYouItem {
  key: string;
  kind: "gate" | "review";
  title: string;
  /** The held review's task; gates name no single task. */
  taskId: string | null;
  facts: string[];
  /** The tab a gate row jumps to; reviews have none. */
  tabId: string | null;
}

export const GATE_NO_TAB_COPY = msg("unavailable: no tab asked or answers this gate");

export function needsYouItems(held: HeldForDecision): NeedsYouItem[] {
  const gates = held.open_gates.map<NeedsYouItem>((gate) => ({
    key: `gate-${gate.id}`,
    kind: "gate",
    taskId: null,
    tabId: gate.tab_id,
    title: eventPreview(gate.question),
    facts: [
      t("decision gate"),
      t("waiting {duration}", { duration: formatDuration(gate.age_ms) }),
      ...(gate.blocking_task_count > 0
        ? [t("blocks {tasks}", { tasks: tp("{count} task", "{count} tasks", gate.blocking_task_count) })]
        : []),
    ],
  }));
  const reviews = held.held_reviews.map<NeedsYouItem>((review) => ({
    key: `review-${review.task_id}`,
    kind: "review",
    taskId: review.task_id,
    tabId: null,
    title: review.name,
    facts: [
      t("review held"),
      ...(review.age_ms == null ? [] : [t("waiting {duration}", { duration: formatDuration(review.age_ms) })]),
      tp("{count} verdict", "{count} verdicts", review.verdicts),
    ],
  }));
  return [...gates, ...reviews];
}

/** One provider allowance window already consumed. Never a per-model figure. */
export interface SpendWindow {
  key: string;
  variant: "weekly" | "session";
  pct: number;
  state: UsageState;
}

export const SPEND_WINDOW_LABELS: Record<SpendWindow["variant"], string> = {
  weekly: msg("week"),
  session: msg("session"),
};

export interface SpendProviderGroup {
  key: string;
  label: string;
  /** Position among providers; picks the provider's swatch colour. */
  tone: number;
  windows: SpendWindow[];
}

export interface SpendReading {
  recording: boolean;
  /** Why the ledger is not measuring; null while it is. */
  note: string | null;
  /** Replaces the readings when there is nothing at all to show; never a dash. */
  emptyCopy: string | null;
  groups: SpendProviderGroup[];
}

/** One model's new input, the spend that costs, and its share of all new input. */
export interface ModelSpendRow {
  key: string;
  label: string;
  unassigned: boolean;
  tone: number;
  sharePct: number;
  newInput: number;
}

/** Models the card shows before its Show all control. */
export const MODELS_PREVIEW = 5;

export function modelSpendRows(spend: MissionControlSpend, catalogue: ModelDisplayCatalogue): ModelSpendRow[] {
  return spend.providers
    .flatMap((provider, tone) =>
      provider.models.map((model, index) => ({
        key: `${provider.provider}-${model.model ?? `unassigned-${index}`}`,
        label: model.model == null
          ? t(UNASSIGNED_MODEL_LABEL)
          : resolveModelDisplayName(catalogue, provider.provider, model.model),
        unassigned: model.model == null,
        tone,
        sharePct: model.token_share_pct,
        newInput: model.uncached_input_tokens,
      })),
    )
    .sort((a, b) => b.newInput - a.newInput);
}

/** The row label for a ledger model the provider never resolved. */
export const UNASSIGNED_MODEL_LABEL = msg("Unassigned model");

export const SPEND_SCOPE_CAPTION = msg("this machine");

function hasAllowanceWindow(pct: number | null, resetsAt: number | null): pct is number {
  return pct != null && Number.isFinite(pct) && resetsAt != null && Number.isFinite(resetsAt);
}

const SPEND_WINDOWS = [
  { variant: "weekly", pct: "weekly_used_pct", reset: "weekly_resets_at" },
  { variant: "session", pct: "session_used_pct", reset: "session_resets_at" },
] as const;

/** Only complete windows are read; an incomplete one is left out rather than guessed. */
function providerWindows(provider: ProviderSpend): SpendWindow[] {
  return SPEND_WINDOWS.flatMap((reading) => {
    const pct = provider.allowance?.[reading.pct] ?? null;
    const resetsAt = provider.allowance?.[reading.reset] ?? null;
    if (!hasAllowanceWindow(pct, resetsAt)) return [];
    return [{ key: `${provider.provider}-${reading.variant}`, variant: reading.variant, pct, state: classify(pct) }];
  });
}

/** Machine scope has no plan to miss: an empty ledger is simply no data. */
const SPEND_NOT_RECORDING_COPY: Record<KpiNotRecordingReason, string> = {
  disabled: msg("not recording"),
  no_rows_for_plan: msg("no data"),
  unreadable: msg("ledger unavailable"),
  not_read: msg("ledger not read"),
};

export function spendNotRecordingCopy(
  reason: KpiNotRecordingReason | null,
  enableSetting: string | null = null,
): string {
  if (reason === "disabled" && enableSetting) return t("not recording, enable {setting}", { setting: enableSetting });
  return t(reason ? SPEND_NOT_RECORDING_COPY[reason] : SPEND_NOT_RECORDING_COPY.not_read);
}

export function spendReading(spend: MissionControlSpend): SpendReading {
  const recording = spend.state === "recording";
  const note = recording
    ? null
    : spendNotRecordingCopy(spend.not_recording_reason, spend.enable_setting);
  const groups = spend.providers.map<SpendProviderGroup>((provider, tone) => ({
    key: provider.provider || "unassigned-provider",
    label: provider.label.trim() || provider.provider,
    tone,
    windows: providerWindows(provider),
  }));
  return {
    recording,
    note,
    emptyCopy: groups.length === 0 ? note ?? t(SPEND_NOT_RECORDING_COPY.no_rows_for_plan) : null,
    groups,
  };
}

export const TASK_STATUS_FIELDS = [
  { key: "pending", label: msg("pending") },
  { key: "in_progress", label: msg("in progress") },
  { key: "in_review", label: msg("in review") },
  { key: "blocked", label: msg("blocked") },
  { key: "paused", label: msg("paused") },
  { key: "done", label: msg("done") },
  { key: "cancelled", label: msg("cancelled") },
] as const;

export type TaskStatusKey = (typeof TASK_STATUS_FIELDS)[number]["key"];

/** Done fills the bar from the left, the working frontier follows, waiting work and cancelled close it. */
export const PROGRESS_BAR_ORDER: readonly TaskStatusKey[] = [
  "done",
  "in_review",
  "in_progress",
  "blocked",
  "paused",
  "pending",
  "cancelled",
];

const OPEN_STATUSES: readonly TaskStatusKey[] = ["pending", "in_progress", "in_review", "blocked", "paused"];

/** Below this many a percentage overstates, so the figure stays a plain fraction. */
export const SMALL_SAMPLE_MAX = 10;

export interface ProgressRatio {
  part: number;
  whole: number;
  percent: number | null;
}

export function progressRatio(part: number, whole: number): ProgressRatio {
  return { part, whole, percent: whole >= SMALL_SAMPLE_MAX ? Math.round((part / whole) * 100) : null };
}

export interface ProgressReading {
  total: number;
  /** Statuses holding at least one task, in bar order; empty statuses are not shown. */
  segments: Array<{ key: TaskStatusKey; label: string; count: number }>;
  /** Done over every task that can still finish; cancelled tasks leave the whole. */
  done: ProgressRatio;
  open: number;
  blocked: number;
}

export function progressReading(counts: PlanTaskCounts): ProgressReading {
  const labels = new Map<TaskStatusKey, string>(TASK_STATUS_FIELDS.map((status) => [status.key, t(status.label)]));
  return {
    total: counts.total,
    segments: PROGRESS_BAR_ORDER.map((key) => ({ key, label: labels.get(key) ?? key, count: counts[key] })).filter(
      (status) => status.count > 0,
    ),
    done: progressRatio(counts.done, Math.max(0, counts.total - counts.cancelled)),
    open: OPEN_STATUSES.reduce((sum, key) => sum + counts[key], 0),
    blocked: counts.blocked,
  };
}

export function doneCaption({ part, whole, percent }: ProgressRatio): string {
  if (whole === 0) return t("no tasks yet");
  if (percent !== null) return t("{part} of {whole}", { part: formatCount(part), whole: formatCount(whole) });
  if (part === whole) return t("all done");
  if (part === 0) return t("just started");
  return t("{remaining} to go", { remaining: formatCount(whole - part) });
}

export function openCaption(open: number): string {
  return open === 0 ? t("nothing open") : t("of {count} open", { count: formatCount(open) });
}

/** A plan's goal statement when it has one; the title always names the plan. */
export function planGoal(plan: { goal?: { vector: string } | null }): string | null {
  return plan.goal?.vector?.trim() || null;
}

export function formatPlanDate(ms: number): string {
  return new Date(ms).toLocaleDateString(getLocale() === "ru" ? "ru-RU" : "en-US", { month: "short", day: "numeric" });
}
