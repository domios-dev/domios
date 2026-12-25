import { msg } from "../../i18n";
import { formatUntil } from "../../lib/timeLabels";
import { invoke } from "../../lib/bridge";

export type DelayedMessageState = import("../../../gen/DelayedMessageState").DelayedMessageState;

export type DeliveryTickView = import("../../../gen/DeliveryTickView").DeliveryTickView;

export type RecurrenceRule = Pick<import("../../../gen/RecurrenceRule").RecurrenceRule, "everyMs"> & Partial<Pick<import("../../../gen/RecurrenceRule").RecurrenceRule, "untilMs" | "count">>;

type WireDelayedMessage = import("../../../gen/DelayedMessageView").DelayedMessageView;
export type DelayedMessage = Pick<WireDelayedMessage, "id" | "tabId" | "text" | "scheduledAtMs" | "createdAtMs" | "state" | "sessionChanged"> & Partial<Omit<WireDelayedMessage, "recurrence">> & { recurrence?: RecurrenceRule | null };

// A remote peer or an older server may answer null or another shape; callers always get an array.
async function listOf(command: string, tabId: string, signal?: AbortSignal): Promise<DelayedMessage[]> {
  const answer = await invoke<unknown>(command, { tabId, signal });
  return Array.isArray(answer) ? (answer as DelayedMessage[]) : [];
}

export function listDelayedMessages(tabId: string, signal?: AbortSignal): Promise<DelayedMessage[]> {
  return listOf("delayed_send_list", tabId, signal);
}

export function listSystemHeartbeats(tabId: string, signal?: AbortSignal): Promise<DelayedMessage[]> {
  return listOf("system_heartbeat_list", tabId, signal);
}

export function createDelayedMessage(
  tabId: string,
  text: string,
  scheduledAtMs: number | null,
  recurrence?: RecurrenceRule,
): Promise<DelayedMessage> {
  return invoke<DelayedMessage>("delayed_send_create", {
    tabId,
    text,
    scheduledAtMs: scheduledAtMs ?? undefined,
    recurrence,
  });
}

export function updateDelayedMessage(
  id: string,
  patch: { text?: string; scheduledAtMs?: number; stash?: boolean; recurrence?: RecurrenceRule },
): Promise<DelayedMessage> {
  return invoke<DelayedMessage>("delayed_send_update", {
    id,
    text: patch.text,
    scheduledAtMs: patch.scheduledAtMs,
    stash: patch.stash,
    recurrence: patch.recurrence,
  });
}

export function deleteDelayedMessage(id: string): Promise<DelayedMessage> {
  return invoke<DelayedMessage>("delayed_send_delete", { id });
}

export function sendDelayedMessageNow(id: string): Promise<void> {
  return invoke<void>("delayed_send_send_now", { id });
}

export function toLocalInputValue(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function parseLocalInputValue(value: string): number | null {
  if (!value.trim()) return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

export function formatClock(ms: number): string {
  return new Intl.DateTimeFormat(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(ms));
}

export function formatScheduledTime(ms: number): string {
  return new Intl.DateTimeFormat(undefined, {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  }).format(new Date(ms));
}

export function formatRelative(ms: number, nowMs: number = Date.now()): string {
  return formatUntil(ms, nowMs);
}

export interface QuickPreset {
  label: string;
  resolve: (nowMs: number) => number;
}

function atHour(nowMs: number, hour: number, dayOffset: number): number {
  const date = new Date(nowMs);
  date.setDate(date.getDate() + dayOffset);
  date.setHours(hour, 0, 0, 0);
  return date.getTime();
}

export const QUICK_PRESETS: QuickPreset[] = [
  { label: "5m", resolve: (now) => now + 5 * 60_000 },
  { label: "10m", resolve: (now) => now + 10 * 60_000 },
  { label: "15m", resolve: (now) => now + 15 * 60_000 },
  { label: "30m", resolve: (now) => now + 30 * 60_000 },
  { label: "1h", resolve: (now) => now + 60 * 60_000 },
  { label: "3h", resolve: (now) => now + 3 * 60 * 60_000 },
  {
    label: msg("Tonight"),
    resolve: (now) => {
      const at = atHour(now, 20, 0);
      return at > now ? at : atHour(now, 20, 1);
    },
  },
  { label: msg("Tomorrow"), resolve: (now) => atHour(now, 9, 1) },
];
