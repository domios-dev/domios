import { act } from "react";
import type { Root } from "react-dom/client";
import type { HostTranscriptRow } from "@codeterm/chat-core";
import { observeDeliveryStatus } from "./chatSendStore";
import type { ChatSendStatus } from "./chatSendStatus";
import { hostChange, hostChatEvent } from "./hostTranscript.testSupport";

type Fixture = { host: HTMLDivElement; root: Root; dispatch: (event: string, payload: unknown) => void };
type Mount = (tabId: string, runtime: undefined, intent: undefined, error: undefined,
  seed: { working: boolean; messages: HostTranscriptRow[] }) => Promise<Fixture>;
function assert(value: unknown, reason: string): asserts value { if (!value) throw new Error(reason); }

export async function proveRelayReceiptHandoff(mount: Mount, sameId: boolean, statusFirst: boolean): Promise<void> {
  const tabId = `relay-handoff-${sameId}-${statusFirst}`;
  const work: HostTranscriptRow = { id: "work", seq: 1, type: "assistant", content: "opaque work" };
  const { host, root, dispatch } = await mount(tabId, undefined, undefined, undefined, { working: true, messages: [work] });
  const relays: { native: string; item: string }[] = [];
  let revision = 1;
  const emit = async (rows: HostTranscriptRow[]) => act(async () => dispatch(`tab-chat-msg-${tabId}`,
    hostChatEvent(tabId, hostChange(++revision, { epoch: `epoch-${tabId}`, upserts: rows }))));
  const check = () => {
    for (const relay of relays) {
      const wrappers = [...host.querySelectorAll<HTMLElement>("[data-source-message-id]")]
        .filter(row => row.dataset.sourceMessageId === relay.native || row.dataset.sourceMessageId === relay.item);
      assert(wrappers.length === 1, `${relay.native}: one message before and after the host row/status handoff`);
      const disclosure = wrappers[0].querySelector<HTMLDetailsElement>("details[data-chat-disclosure]");
      assert(disclosure && !disclosure.open, `${relay.native}: a relay stays folded while queued, written and delivered`);
    }
    assert(!host.textContent?.includes("<domios"), "a host-witnessed relay tail never paints raw wire text");
  };
  try {
    for (let index = 0; index < 16; index++) {
      const native = `native-${index}`, item = sameId ? native : `provider-${index}`;
      const attrs = { from: "tab", label: "Relay", tab: "opaque-sender" };
      const body = `opaque relay ${index}`;
      const content = `<domios from="tab" label="Relay" tab="opaque-sender">${body}<tip>opaque</tip></domios>`;
      const written: ChatSendStatus = { tab_id: tabId, send_id: native, correlationId: native,
        state: "written", error: null, ledger_id: "relay-ledger", sequence: 2 * index + 1, retained_from: 1,
        system_send: { content, sent_at_ms: Date.now(), runtime_source_item_id: item,
          placement: { sourceSessionId: "session-1", toolFlowId: "flow", inputMidTurn: true } } };
      await act(async () => { await observeDeliveryStatus(written); });
      relays.push({ native, item }); check();
      const delivered: ChatSendStatus = { ...written, state: "delivered", sequence: written.sequence + 1,
        matched_row: { source: { source_session_id: "session-1", record: { kind: "structured", thread_id: "session-1", item_id: item } }, ordinal: index + 1 } };
      const row: HostTranscriptRow = { id: item, seq: index + 2, type: "user", content, sourceSessionId: "session-1",
        segments: [{ type: "frame", kind: "tab", from: "tab", attrs, body, tip: "opaque" }] };
      if (statusFirst) {
        await act(async () => { await observeDeliveryStatus(delivered); }); check();
        await emit([{ ...work, content: `opaque work ${index}` }]); check();
        await emit([row]);
      } else {
        await emit([row]); check();
        await act(async () => { await observeDeliveryStatus(delivered); });
      }
      check();
      if (!sameId) assert(!host.querySelector(`[data-source-message-id="${native}"]`), "no delivered receipt remains below its named provider row");
    }
  } finally { await act(async () => root.unmount()); host.remove(); }
}
