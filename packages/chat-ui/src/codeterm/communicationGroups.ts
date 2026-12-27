import { timestampMs, type NormalizedChatMessage, type TimelineItem } from "@codeterm/chat-core";
import { communicationNeedsAttention } from "./communicationPreview";
import { parseInboundReport } from "./inboundReportModel";
import { parseCoordinationReport } from "./coordinationReport";
import { parseDeliveredTaskOutcome } from "./reportOutcome";

export interface CommunicationEntry {
  msg: NormalizedChatMessage;
  item?: TimelineItem;
  origin?: { kind: string; title?: string; label?: string; report?: boolean; context?: string };
  communicationGroup?: readonly CommunicationEntry[];
}

const eligible = new WeakMap<NormalizedChatMessage, boolean>();
export function quietCommunication(entry: CommunicationEntry): boolean {
  const { msg, origin, item } = entry;
  if (msg.type !== "user" || entry.communicationGroup || item?.kind === "tool") return false;
  const routed = origin?.kind === "tab" || origin?.kind === "mesh" || msg.inboundKind === "tab"
    || msg.inboundKind === "report" || msg.inboundKind === "mesh";
  if (!routed) return false;
  const previous = eligible.get(msg);
  if (previous !== undefined) return previous;
  const report = parseInboundReport(msg.content);
  const coordination = parseCoordinationReport(msg.content);
  const result = !communicationNeedsAttention(msg, Boolean(coordination)) && !msg.parsePending
    && !/^(?:blocked|error|failed)$/i.test(report.status ?? "")
    && !parseDeliveredTaskOutcome(report.body)
    && (!coordination || coordination.kind === "worker_ack");
  eligible.set(msg, result);
  return result;
}

const days = new WeakMap<NormalizedChatMessage, string>();
function day(message: NormalizedChatMessage): string {
  const previous = days.get(message);
  if (previous !== undefined) return previous;
  const at = timestampMs(message.timestamp);
  const value = at == null ? "" : new Date(at).toDateString();
  days.set(message, value);
  return value;
}

const cached = new WeakMap<object, { members: readonly CommunicationEntry[]; row: CommunicationEntry }>();
/** A bounded presentation projection; source messages and their identities remain intact. */
export function groupCommunications<T extends CommunicationEntry>(entries: readonly T[], blocked: (entry: T) => boolean = () => false): T[] {
  const result: T[] = [];
  for (let index = 0; index < entries.length;) {
    const first = entries[index]!;
    let end = index + 1;
    if (quietCommunication(first) && !blocked(first)) {
      while (end < entries.length && end - index < 32 && quietCommunication(entries[end]!) && !blocked(entries[end]!)
        && day(entries[end]!.msg) === day(first.msg)) end += 1;
    }
    if (end === index + 1) result.push(first);
    else {
      const members = entries.slice(index, end);
      const prior = cached.get(first);
      if (prior && prior.members.length === members.length && members.every((entry, i) => entry === prior.members[i])) result.push(prior.row as T);
      else {
        const row = { ...first, msg: { ...first.msg, collapsedSourceIds: members.flatMap(({ msg }) => [msg.id, ...(msg.sourceMessageId ? [msg.sourceMessageId] : []), ...(msg.collapsedSourceIds ?? [])]) }, communicationGroup: members };
        cached.set(first, { members, row });
        result.push(row);
      }
    }
    index = end;
  }
  return result.length === entries.length && result.every((row, i) => row === entries[i]) ? entries as T[] : result;
}
