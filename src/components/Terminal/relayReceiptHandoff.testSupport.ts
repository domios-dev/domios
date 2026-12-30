import { act } from "react";
import type { Root } from "react-dom/client";
import type { HostTranscriptRow } from "@codeterm/chat-core";
import { __setChatSendRepositoryForTest, observeDeliveryStatus, readChatSends } from "./chatSendStore";
import { MemoryChatSendRepository } from "./chatSendRepository.testSupport";
import { openDeliveryActions } from "./chatStatus.testSupport";
import type { ChatSendStatus } from "./chatSendStatus";
import { hostChange, hostChatEvent } from "./hostTranscript.testSupport";

type Fixture = { host: HTMLDivElement; root: Root; dispatch: (event: string, payload: unknown) => void; setWorking: (working: boolean) => void };
type Mount = (tabId: string, runtime: undefined, intent: undefined, error: undefined,
  seed: { working: boolean; messages: HostTranscriptRow[] }) => Promise<Fixture>;
function assert(value: unknown, reason: string): asserts value { if (!value) throw new Error(reason); }

export async function proveRelayReceiptHandoff(mount: Mount, sameId: boolean, statusFirst: boolean): Promise<void> {
  const tabId = `relay-handoff-${sameId}-${statusFirst}`;
  const work: HostTranscriptRow = { id: "work", seq: 1, type: "assistant", content: "opaque work" };
  const { host, root, dispatch } = await mount(tabId, undefined, undefined, undefined, { working: true, messages: [work] });
  const relays: { native: string; item: string; open: boolean; node?: HTMLElement; paintKey?: string }[] = [];
  let revision = 1;
  let stage = "admission";
  const emit = async (rows: HostTranscriptRow[]) => act(async () => dispatch(`tab-chat-msg-${tabId}`,
    hostChatEvent(tabId, hostChange(++revision, { epoch: `epoch-${tabId}`, upserts: rows }))));
  const check = () => {
    for (const relay of relays) {
      const wrappers = [...host.querySelectorAll<HTMLElement>("[data-source-message-id]")]
        .filter(row => row.dataset.sourceMessageId === relay.native || row.dataset.sourceMessageId === relay.item);
      assert(wrappers.length === 1, `${relay.native}: one message before and after the host row/status handoff`);
      const disclosure = wrappers[0].querySelector<HTMLDetailsElement>("details[data-chat-disclosure]");
      assert(disclosure && disclosure.open === relay.open, `${relay.native}: disclosure state survives the exact row handoff (${JSON.stringify({ stage, sameNode: !relay.node || wrappers[0] === relay.node, beforeKey: relay.paintKey, afterKey: wrappers[0].dataset.presentationKey, open: disclosure?.open, controlled: disclosure?.querySelector("summary")?.getAttribute("aria-expanded"), expected: relay.open })})`);
      if (relay.node) assert(wrappers[0] === relay.node, `${relay.native}: the painted message node never unmounts`);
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
      const relay = { native, item, open: false, node: undefined as HTMLElement | undefined, paintKey: undefined as string | undefined };
      relays.push(relay); check();
      if (index === 0) {
        relay.node = host.querySelector<HTMLElement>(`[data-source-message-id="${native}"]`)!;
        relay.paintKey = relay.node.dataset.presentationKey;
        await act(async () => relay.node!.querySelector<HTMLElement>("details[data-chat-disclosure] > summary")!.click());
        relay.open = true; check();
        assert(relay.node.querySelector("details[data-chat-disclosure] > summary")?.getAttribute("aria-expanded") === "true", "the real summary click committed the controlled open state");
        await openDeliveryActions(relay.node);
        stage = "menu opened before Select"; check();
        const select = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(button => (button.getAttribute("aria-label") ?? button.textContent?.trim()) === "Select");
        assert(select, "the relay can be selected before its canonical row arrives");
        await act(async () => select.click());
        stage = "selected before handoff"; check();
      }
      const delivered: ChatSendStatus = { ...written, state: "delivered", sequence: written.sequence + 1,
        matched_row: { source: { source_session_id: "session-1", record: { kind: "structured", thread_id: "session-1", item_id: item } }, ordinal: index + 1 } };
      const row: HostTranscriptRow = { id: item, seq: index + 2, type: "user", content, sourceSessionId: "session-1",
        segments: [{ type: "frame", kind: "tab", from: "tab", attrs, body, tip: "opaque" }] };
      if (statusFirst) {
        stage = "delivered before row";
        await act(async () => { await observeDeliveryStatus(delivered); }); check();
        stage = "assistant before row";
        await emit([{ ...work, content: `opaque work ${index}` }]); check();
        stage = "row after delivered";
        await emit([row]);
      } else {
        stage = "row before delivered";
        await emit([row]); check();
        stage = "delivered after row";
        await act(async () => { await observeDeliveryStatus(delivered); });
      }
      check();
      if (index === 0) {
        assert(relay.node?.dataset.selected === "true", "selection follows the same presentation key through the handoff");
        await act(async () => host.querySelector('[data-testid="tab-session-chat-messages"]')!.dispatchEvent(new KeyboardEvent("keydown", { code: "Escape", key: "Escape", bubbles: true })));
      }
      if (!sameId) assert(!host.querySelector(`[data-source-message-id="${native}"]`), "no delivered receipt remains below its named provider row");
    }
  } finally { await act(async () => root.unmount()); host.remove(); }
}

export async function proveRowlessDeliveredHistory(mount: Mount, working: boolean): Promise<void> {
  __setChatSendRepositoryForTest(new MemoryChatSendRepository());
  const tabId = `rowless-delivered-${working}`;
  const { host, root, setWorking } = await mount(tabId, undefined, undefined, undefined, { working, messages: [] });
  try {
    for (let index = 0; index < 16; index++) {
      const content = `opaque rowless ${index}`;
      const written: ChatSendStatus = { tab_id: tabId, send_id: `rowless-${index}`, correlationId: `rowless-${index}`,
        state: "written", error: null, ledger_id: "rowless-ledger", sequence: 2 * index + 1, retained_from: 1,
        system_send: { content, sent_at_ms: Date.now() } };
      await act(async () => { await observeDeliveryStatus(written); });
      await act(async () => { await observeDeliveryStatus({ ...written, state: "delivered", sequence: written.sequence + 1 }); });
    }
    if (working) await act(async () => setWorking(false));
    const group = host.querySelector('[data-testid="chat-unresolved-sends"]')!;
    const disclosure = group?.querySelector<HTMLDetailsElement>("details");
    assert(disclosure && !disclosure.open, "sixteen rowless confirmations have one closed outcome home");
    assert(group.textContent?.includes("Delivered") && group.textContent.includes("16"), "the group names delivery honestly and keeps the count");
    assert(host.querySelectorAll('[data-chat-window-row]').length === 0, "delivered outcomes never pose as canonical transcript membership while closed");
    await act(async () => disclosure.querySelector<HTMLElement>("summary")!.click());
    const first = group.querySelector('[data-source-message-id="rowless-0"]')!;
    await openDeliveryActions(first);
    const items = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    assert(!items.some(button => /Retry|Edit and resend/.test(button.textContent ?? "")), "delivered history never replays input");
    const remove = items.find(button => (button.getAttribute("aria-label") ?? button.textContent?.trim()) === "Delete");
    assert(remove, "a delivered outcome can be dismissed locally");
    await act(async () => remove.click());
    assert(!group.querySelector('[data-source-message-id="rowless-0"]'), "Delete removes the outcome from its inspectable home");
    assert(readChatSends(tabId).every(send => send.id !== "rowless-0" || send.dismissed), "the dismissal is retained without replay");
  } finally { await act(async () => root.unmount()); host.remove(); __setChatSendRepositoryForTest(null); }
}
