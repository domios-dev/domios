import { formatUntil } from "../../lib/timeLabels";
import type { HandlingState, HistoryEntry } from "./neighborConciergeClient";
import { t } from "../../i18n";

/** Pages arrive newest first; the conversation reads oldest first, one copy per message id. */
export function mergeHistory(current: readonly HistoryEntry[], page: readonly HistoryEntry[]): HistoryEntry[] {
  const byId = new Map(current.map(entry => [entry.message_id, entry]));
  for (const entry of page) byId.set(entry.message_id, entry);
  return [...byId.values()].sort((a, b) => a.at - b.at || a.message_id.localeCompare(b.message_id));
}

export function speaker(entry: HistoryEntry, friendName: string): string {
  if (entry.author === "me") return t("You");
  if (entry.author === "friend") return friendName;
  return typeof entry.author === "object" ? entry.author.name : entry.author;
}

/** A calendar day label for the first message of each day, in the viewer's locale. */
export function dayLabel(at: number, previous: number | null, locale?: string): string | null {
  const day = new Date(at).toDateString();
  if (previous !== null && new Date(previous).toDateString() === day) return null;
  return new Date(at).toLocaleDateString(locale, { weekday: "short", month: "short", day: "numeric" });
}

/** Where your own message stands, as messengers mark it: sending until the relay took it, then sent, delivered, read. */
export type ReceiptMark = "sending" | "sent" | "delivered" | "read" | "not_delivered";

export function receiptMark(entry: HistoryEntry): ReceiptMark | null {
  if (entry.direction !== "out" || !entry.delivery_status) return null;
  if (entry.delivery_status === "not_delivered") return "not_delivered";
  if (entry.read_at !== undefined) return "read";
  if (entry.delivery_status === "delivered") return "delivered";
  return entry.submission === "accepted" ? "sent" : "sending";
}

export interface OutgoingSend {
  key: string;
  body: string;
  at: number;
  state: "sending" | "failed";
  messageId: string;
  reason?: string;
  /** Refused for good: nothing went out and sending it again cannot succeed, so the bubble offers no Retry. */
  final?: boolean;
}

/** Which sends history now holds, as send key to message id, each history entry claimed once. */
export function landedSends(sends: readonly OutgoingSend[], entries: readonly HistoryEntry[]): Map<string, string> {
  const landed = new Map<string, string>();
  for (const send of sends) {
    const entry = entries.find(item => item.direction === "out" && item.author === "me" && item.message_id === send.messageId);
    if (!entry) continue;
    landed.set(send.key, entry.message_id);
  }
  return landed;
}

export function conversationMessages(sends: readonly OutgoingSend[], entries: readonly HistoryEntry[]) {
  const landed = landedSends(sends, entries);
  const pendingSends = sends.filter(item => !landed.has(item.key));
  const shown: HistoryEntry[] = [...entries, ...pendingSends.map((item): HistoryEntry =>
    ({ direction: "out", kind: "question", author: "me", body: item.body, at: item.at, message_id: item.key }))];
  return { landed, pendingSends, shown };
}

/** Why a message of yours did not reach them, in plain words, with when to try again when that is known. */
export function refusalLine(entry: HistoryEntry, friendName: string, now: number): string | null {
  const retry = entry.retry_after_seconds !== undefined ? ` ${t("Try again {until}.", { until: formatUntil(now + entry.retry_after_seconds * 1000, now) })}` : "";
  switch (entry.reason) {
    case "neighbor_daily_limit": {
      const limitText = entry.limit ?? t("a few");
      const base = t("Limit reached: {friendName} allows {limit} messages a day; ask them to raise it.", { friendName, limit: limitText });
      return entry.resets_at ? `${base} ${t("Resets {until}.", { until: formatUntil(entry.resets_at, now) })}` : base;
    }
    case "rate_limited": return t("Not delivered: {friendName} is getting too many messages right now.{retry}", { friendName, retry });
    case "aggregate_limited": return t("Not delivered: you have sent too many Neighbor messages for now.{retry}", { retry });
    case "aggregate_daily_limited": {
      const base = entry.limit !== undefined
        ? t("You reached today's sending limit ({limit}).", { limit: entry.limit })
        : t("You reached today's sending limit.");
      return entry.resets_at ? `${base} ${t("It resets {until}.", { until: formatUntil(entry.resets_at, now) })}` : base;
    }
    case "friends_locked": return t("Not delivered: your plan pauses Neighbor messages.");
    case "recipient_locked": return t("Not delivered: {friendName}'s plan pauses their Neighbor messages.", { friendName });
    case "recipient_not_receiving": return t("Not delivered: {friendName} is not receiving right now.", { friendName });
    case "receiver_moved": return t("Not delivered: {friendName}'s receiving machine changed.", { friendName });
    case "recipient_paused": return t("Not delivered: {friendName} disabled messages from you.", { friendName });
    default: return null;
  }
}

/** Who a message is from, as the reader sees it: you, your agent, your friend, or your friend's concierge. */
export type AuthorKind = "me" | "my-agent" | "friend" | "friend-agent";

export function authorKind(entry: HistoryEntry): AuthorKind {
  if (entry.direction === "out") return entry.author === "me" ? "me" : "my-agent";
  return entry.kind === "answer" || entry.kind === "refusal" ? "friend-agent" : "friend";
}

/** Where your concierge stands on a message from your friend. */
export type ConciergeWork = HandlingState;

export const CONCIERGE_WORK_LINE: Record<ConciergeWork, string> = {
  delivered_to_concierge: "With your concierge", working: "Your concierge is working", answered: "Answered", refused: "Declined",
  no_reply: "No reply needed", failed: "Couldn't reach your concierge", waiting: "Waiting for a concierge on this machine", stopped: "Stopped",
};

/** States your concierge is still busy with; Stop applies to them. */
export const activeWork = (work: ConciergeWork) => work === "delivered_to_concierge" || work === "working";

/** A reason worth showing: the runtime's own words. A bare code such as "queued_for_concierge" says nothing a person
 *  can use, and the state line already says it, so it is left out. */
export function readableReason(reason: string | undefined): string | undefined {
  const text = reason?.trim();
  return text && !/^[a-z0-9]+(?:[_.:-][a-z0-9]+)*$/.test(text) ? text : undefined;
}

/** Which messages show their concierge's standing. A settled outcome (Answered, Declined, Stopped, failed) shows on its
 *  own message; "no reply needed" shows nowhere; work still under way or waiting shows once, on the newest such message. */
export function shownWork(work: ReadonlyMap<string, ConciergeWorkEntry>, order: readonly string[]): Map<string, ConciergeWorkEntry> {
  const pending = (entry: ConciergeWorkEntry) => activeWork(entry.work) || entry.work === "waiting";
  const newestPending = [...order].reverse().find(id => { const entry = work.get(id); return entry !== undefined && pending(entry); });
  const shown = new Map<string, ConciergeWorkEntry>();
  for (const [id, entry] of work) {
    if (entry.work === "no_reply" || (pending(entry) && id !== newestPending)) continue;
    shown.set(id, { ...entry, reason: readableReason(entry.reason) });
  }
  return shown;
}

export interface ConciergeWorkEntry { work: ConciergeWork; reply?: string; reason?: string }

/** Each friend message's standing from the runtime's handling state, with the reply it links to.
 *  Before a runtime reports handling, the concierge tab's activity marks only the newest open message. */
export function conciergeWork(entries: readonly HistoryEntry[], concierge: { working: boolean; missing: boolean }): Map<string, ConciergeWorkEntry> {
  const replies = new Map<string, string>();
  for (const entry of entries) if (entry.direction === "out" && entry.in_reply_to) replies.set(entry.in_reply_to, entry.message_id);
  const work = new Map<string, ConciergeWorkEntry>();
  const reported = entries.some(entry => entry.handling_state !== undefined);
  let open: string | null = null;
  for (const entry of entries) {
    if (authorKind(entry) !== "friend") continue;
    const reply = replies.get(entry.message_id);
    const reason = entry.handling_reason ?? entry.reason;
    const settled = (state: ConciergeWork) => work.set(entry.message_id, { work: state, ...(reply ? { reply } : {}), ...(reason ? { reason } : {}) });
    if (entry.handling_state) settled(entry.handling_state);
    else if (entry.outcome === "refused") settled("refused");
    else if (entry.outcome === "answered" || reply) settled("answered");
    else open = entry.message_id;
  }
  if (!reported && open && (concierge.working || concierge.missing)) work.set(open, { work: concierge.working ? "working" : "waiting" });
  return work;
}

const ATTACHMENT_LINE =/^\[Neighbor attachment: .* \(\d+ bytes\), handle ([0-9a-f]+)\]$/;

/** The words a person reads: the agent's attachment lines go when their files show as chips, and stay as the only trace otherwise. */
export function readableBody(body: string, fileIds: ReadonlySet<string>): string {
  if (fileIds.size === 0) return body;
  return body.split("\n").filter(line => !fileIds.has(ATTACHMENT_LINE.exec(line)?.[1] ?? "")).join("\n").trimEnd();
}

/** A message continues its author's group when the same author spoke last on the same day. */
export function continuesGroup(entry: HistoryEntry, previous: HistoryEntry | null): boolean {
  if (!previous || authorKind(entry) !== authorKind(previous)) return false;
  if (new Date(entry.at).toDateString() !== new Date(previous.at).toDateString()) return false;
  const name = (value: HistoryEntry) => typeof value.author === "object" ? value.author.agent : value.author;
  return name(entry) === name(previous);
}
