import { act } from "react";
import type { Root } from "react-dom/client";
import type { HostTranscriptRow } from "@codeterm/chat-core";
import type { Tab } from "../../lib/types";
import { hostChange, hostChatEvent, hostPage, hostStartPage } from "./hostTranscript.testSupport";

type Mount = (tabId: string, runtime: undefined, intent: undefined, error: undefined, seed: {
  authority: Partial<Tab>; start: (args: Record<string, unknown>) => unknown; onCommit: (host: HTMLDivElement) => void;
}) => Promise<{ host: HTMLDivElement; root: Root; dispatch: (event: string, payload: unknown) => void; setTabAccess: (patch: Partial<Tab>) => void }>;
function assert(value: unknown, detail: string): asserts value { if (!value) throw new Error(detail); }
const own = "session-1";
// Stored current-visit rows may omit sourceSessionId; live cache rows may carry it.
// Archived rows always retain their own source session and host-qualified IDs.
const stored: HostTranscriptRow[] = [
  { id: "provider-session:inherited:msg-1", seq: -4, type: "user", content: "ancestor input", sourceSessionId: "ancestor-session" },
  { id: "provider-session:other-visit:msg-1", seq: -3, type: "assistant", content: "other visit", sourceSessionId: "other-session" },
  { id: "msg-1", seq: -2, type: "user", content: "current input" },
  { id: "msg-2", seq: -1, type: "assistant", content: "stored answer" },
];
const live: HostTranscriptRow[] = [
  { ...stored[0] }, { ...stored[1] },
  { id: "msg-1", seq: -2, type: "user", content: "current input", sourceSessionId: own },
  { id: "msg-2", seq: -1, type: "assistant", content: "live amended answer", sourceSessionId: own },
  { id: "msg-3", seq: 0, type: "assistant", content: "live tail", sourceSessionId: own },
];
const authority: Partial<Tab> = { agent_type: "lmstudio", agent_booting: true,
  context_epoch_archives: [{ provider: "lmstudio", cwd: "", session_id: "old-session", boundary: "provider_handoff" }] };
const rowIds = (host: HTMLElement) => Array.from(host.querySelectorAll<HTMLElement>("[data-chat-window-row]"), row => row.dataset.chatWindowRow!);
const node = (host: HTMLElement, id: string) => Array.from(host.querySelectorAll<HTMLElement>("[data-message-id]")).find(row => row.dataset.messageId === id);

/** Through the real TabSessionChat, projection, mounted window, and row components. Only host I/O is supplied. */
export async function proveStoppedChatOpening(mount: Mount): Promise<void> {
  const tabId = "opening-stopped-history";
  const starts: Record<string, unknown>[] = [];
  let finish!: (value: unknown) => void;
  const response = new Promise(resolve => { finish = resolve; });
  const commits: string[][] = [];
  const h = await mount(tabId, undefined, undefined, undefined, { authority,
    onCommit: host => { commits.push(rowIds(host)); }, start: args => {
      starts.push(args);
      if (Number(starts.length) === 1) return hostStartPage(args.subscriptionId, hostPage(stored, { epoch: "stopped-owner" }));
      if (Number(starts.length) === 2) return response;
      if (Number(starts.length) === 3) return hostStartPage(args.subscriptionId, hostPage(live, { epoch: "daemon-restarted", revision: 1 }));
      throw new Error("An unchanged opening must not allocate another reader");
    } });
  const original = new Map(stored.map(row => [row.id, node(h.host, row.id)]));
  const expected = stored.map(row => row.id);
  const inspectKept = () => {
    assert(JSON.stringify(rowIds(h.host)) === JSON.stringify(expected), "stored rows keep their exact host order while replacement is unresolved");
    for (const [id, element] of original) assert(element != null && node(h.host, id) === element, `${id}: kept row node survives`);
  };
  try {
    assert(Number(starts.length) === 1, "first answer paints stored history with exactly one start while booting");
    inspectKept();
    await act(async () => h.dispatch(`tab-chat-msg-${tabId}`, hostChatEvent(tabId,
      hostChange(1, { epoch: "live-owner", upserts: [] }))));
    assert(Number(starts.length) === 2, "a genuinely new live owner requires one full replacement");
    const pendingSignal = starts[1].signal as AbortSignal;
    await act(async () => h.setTabAccess({ agent_booting: false }));
    assert(Number(starts.length) === 2, "ending booting on the same tab/session/nonce cannot rebuild the reader");
    assert(!pendingSignal.aborted, "boot completion does not cancel the needed owner read");
    inspectKept();
    const before = commits.length;
    await act(async () => finish(hostStartPage(starts[1].subscriptionId,
      hostPage(live, { epoch: "live-owner", revision: 1 }))));
    assert(JSON.stringify(rowIds(h.host)) === JSON.stringify(live.map(row => row.id)), "live owner keeps stored order and appends its tail");
    for (const [id, element] of original) assert(node(h.host, id) === element, `${id}: epoch replacement retains the exact message node`);
    assert(node(h.host, "msg-2")?.textContent?.includes("live amended answer"), "a kept node still updates its changed body");
    const transitions = commits.slice(before).filter((ids, i, all) => i === 0 || JSON.stringify(ids) !== JSON.stringify(all[i - 1]));
    assert(transitions.length === 1, "live page replaces the mounted list in one structural commit");
    await act(async () => h.dispatch(`tab-chat-msg-${tabId}`, hostChatEvent(tabId,
      hostChange(1, { epoch: "daemon-restarted", upserts: [] }))));
    assert(Number(starts.length) === 3, "daemon restart requests exactly one authoritative replacement");
    for (const [id, element] of original) assert(node(h.host, id) === element, `${id}: same-session daemon restart preserves the node`);
    const first = commits.findIndex(ids => ids.length > 0);
    assert(first >= 0 && commits.slice(first).every(ids => expected.every((id, i) => ids[i] === id)), "after first paint there is no empty or reordered historical list");
    assert(new Set(rowIds(h.host)).size === rowIds(h.host).length, "inherited visits and current numbered IDs are unique in one list");
    assert(starts.every(args => args.knownCut == null), "foreign epochs request full pages, never a false catchup cut");
  } finally { finish(hostStartPage(starts[1]?.subscriptionId, hostPage(live, { epoch: "live-owner" }))); await act(async () => h.root.unmount()); h.host.remove(); }

  // Boot can finish before the first answer as well: no original read is aborted or duplicated.
  const coldStarts: Record<string, unknown>[] = [];
  let answer!: (value: unknown) => void;
  const coldPage = new Promise(resolve => { answer = resolve; });
  const cold = await mount("opening-deferred-first", undefined, undefined, undefined, { authority,
    onCommit: () => {}, start: args => { coldStarts.push(args); return coldPage; } });
  try {
    await act(async () => cold.setTabAccess({ agent_booting: false }));
    assert(Number(coldStarts.length) === 1 && !(coldStarts[0].signal as AbortSignal).aborted, "boot completion preserves the first in-flight read");
    await act(async () => answer(hostStartPage(coldStarts[0].subscriptionId, hostPage(stored, { epoch: "first-owner" }))));
    assert(JSON.stringify(rowIds(cold.host)) === JSON.stringify(expected), "deferred first answer paints all stored rows once");
  } finally { answer(hostStartPage(coldStarts[0]?.subscriptionId, hostPage(stored))); await act(async () => cold.root.unmount()); cold.host.remove(); }
}
