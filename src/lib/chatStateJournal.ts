import { createContext } from "react";

export const ChatStateJournalScope = createContext<string | undefined>(undefined);
export enum ChatStateWriter {
  SendsEcho, SendsStatus, TranscriptAnchor, TranscriptTrim, WindowSize, MountedHeight, MountedRange,
  ScrollShowDown, Mode, Fill, Reveal, Marker, StatusScope, MountedLayoutStop,
}
const names = ["sends/echo", "sends/status", "transcript/anchor", "transcript/trim", "window/size", "mounted/height",
  "mounted/range", "scroll/showDown", "mode", "fill", "reveal", "marker", "statusScope", "mounted/layoutStop"] as const;
type WriterName = typeof names[number];
export interface ChatCrashState {
  counts: { writer: WriterName; changed: number; unchanged: number }[];
  last: { writer: WriterName; changed: boolean }[];
  duplicateIds: number;
  mountedStart: number;
  mountedEnd: number;
  mountedTotal: number;
  mode: "pinned" | "detached";
  newer: boolean;
  hole: boolean;
  turnRunning: boolean;
  alternating?: { writer: WriterName; first: number; second: number };
}
interface Journal {
  slots: Uint8Array;
  next: number;
  size: number;
  duplicateIds: number;
  mountedStart: number;
  mountedEnd: number;
  mountedTotal: number;
  mode: "pinned" | "detached";
  newer: boolean;
  hole: boolean;
  turnRunning: boolean;
  values: Float64Array;
  valueSlots: Uint8Array;
  valueCount: Uint8Array;
  alternatingWriter: number;
  alternatingSlot: number;
  first: number;
  second: number;
}
const CAPACITY = 60;
const journals = new Map<string, Journal>();
const windowOwners = new Map<string, string>();

export function bindChatStateWindow(key: string, tabId: string): void {
  if (windowOwners.get(key) === tabId) return;
  windowOwners.set(key, tabId);
  if (windowOwners.size > 128) windowOwners.delete(windowOwners.keys().next().value!);
}

export function recordChatWindowWrite(key: string, writer: ChatStateWriter, changed: boolean): void {
  recordChatStateWrite(windowOwners.get(key), writer, changed);
}

function journalFor(tabId: string): Journal {
  let journal = journals.get(tabId);
  if (!journal) {
    journal = { slots: new Uint8Array(CAPACITY), next: 0, size: 0, duplicateIds: 0, mountedStart: 0,
      mountedEnd: 0, mountedTotal: 0, mode: "pinned", newer: false, hole: false, turnRunning: false,
      values: new Float64Array(names.length * 2), valueSlots: new Uint8Array(names.length * 2),
      valueCount: new Uint8Array(names.length), alternatingWriter: -1, alternatingSlot: -1, first: 0, second: 0 };
    journals.set(tabId, journal);
    if (journals.size > 64) journals.delete(journals.keys().next().value!);
  }
  return journal;
}

export function recordChatStateWrite(tabId: string | undefined, writer: ChatStateWriter, changed: boolean, value?: number): void {
  if (!tabId) return;
  const journal = journalFor(tabId);
  if (journal.alternatingSlot === journal.next) journal.alternatingWriter = -1;
  if (journal.size === CAPACITY) {
    const overwritten = Math.floor(journal.slots[journal.next] / 2), offset = overwritten * 2;
    if (journal.valueSlots[offset] === journal.next) journal.valueCount[overwritten] = Math.min(1, journal.valueCount[overwritten]);
    if (journal.valueSlots[offset + 1] === journal.next) journal.valueCount[overwritten] = 0;
  }
  if (value !== undefined && Number.isFinite(value) && value >= 0 && value <= 1_000_000_000) {
    const offset = writer * 2, count = journal.valueCount[writer];
    if (count === 0 || journal.values[offset + 1] !== value) {
      if (count === 2 && journal.values[offset] === value) {
        journal.alternatingWriter = writer; journal.alternatingSlot = journal.next;
        journal.first = value; journal.second = journal.values[offset + 1];
      }
      journal.values[offset] = journal.values[offset + 1]; journal.valueSlots[offset] = journal.valueSlots[offset + 1];
      journal.values[offset + 1] = value; journal.valueSlots[offset + 1] = journal.next;
      journal.valueCount[writer] = Math.min(2, count + 1);
    }
  }
  journal.slots[journal.next] = writer * 2 + Number(changed);
  journal.next = (journal.next + 1) % CAPACITY;
  if (journal.size < CAPACITY) journal.size++;
}

export function recordChatMountedState(tabId: string | undefined, start: number, end: number, total: number, duplicates: number): void {
  if (!tabId) return;
  const journal = journalFor(tabId);
  journal.mountedStart = start; journal.mountedEnd = end; journal.mountedTotal = total; journal.duplicateIds = duplicates;
}

export function recordChatLogicalState(tabId: string | undefined, pinned: boolean, newer: boolean, hole: boolean, turnRunning?: boolean): void {
  if (!tabId) return;
  const journal = journalFor(tabId);
  journal.mode = pinned ? "pinned" : "detached";
  journal.newer = newer; journal.hole = hole;
  if (turnRunning !== undefined) journal.turnRunning = turnRunning;
}

export function recordChatTurnState(tabId: string, running: boolean): void {
  journalFor(tabId).turnRunning = running;
}

export function readChatCrashState(tabId: string | undefined): ChatCrashState | undefined {
  const journal = tabId ? journals.get(tabId) : undefined;
  if (!journal) return undefined;
  const counts = names.map(writer => ({ writer, changed: 0, unchanged: 0 }));
  const last: ChatCrashState["last"] = [];
  for (let index = 0; index < journal.size; index++) {
    const code = journal.slots[(journal.next - journal.size + index + CAPACITY) % CAPACITY];
    const writer = Math.floor(code / 2);
    const changed = code % 2 === 1;
    counts[writer][changed ? "changed" : "unchanged"]++;
    if (index >= journal.size - 8) last.push({ writer: names[writer], changed });
  }
  return { counts: counts.filter(count => count.changed + count.unchanged > 0), last, duplicateIds: journal.duplicateIds,
    mountedStart: journal.mountedStart, mountedEnd: journal.mountedEnd, mountedTotal: journal.mountedTotal,
    mode: journal.mode, newer: journal.newer, hole: journal.hole, turnRunning: journal.turnRunning,
    ...(journal.alternatingWriter < 0 ? {} : { alternating: { writer: names[journal.alternatingWriter], first: journal.first, second: journal.second } }) };
}
