import { nativeBridge } from "../../lib/nativeBridge";
import { harnessWindow } from "./ChatComposer.composition.harness";
import assert from "node:assert/strict";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { TabItem } from "../Sidebar/TabItem";
import { TabSessionChat } from "./TabSessionChat";
import { MultiplexerActionsContext, type MultiplexerActionsContextType, MuxStateStoreContext } from "../../store/multiplexer/context";
import { createMuxStateStore } from "../../store/multiplexer/selectorStore";
import type { ExtendedState } from "../../store/multiplexer/tree";
import type { Tab, TabStatus } from "../../lib/types";
import { restoredBoundAgent } from "../../lib/tabActivity.restore.fixture";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { setEventStreamId } from "../../lib/eventStreamReady";
import { clearHostChatPictures } from "./hostChatPictures";
import { hostPage, hostStartPage } from "./hostTranscript.testSupport";

nativeBridge.fileDrop = undefined;
delete (harnessWindow as unknown as { __TAURI_INTERNALS__?: object }).__TAURI_INTERNALS__;

const agent: Tab = { id: "grok", title: "Grok", agent_type: "grok", pty_id: "pty", tab_type: "Terminal", cwd: null, agent_session_id: "own-session", session_binding_nonce: "own-nonce" };
let state: ExtendedState = {
  workspaces: [], tabs: { grok: agent }, teams: [], active_workspace_id: null, focused_tab_id: null,
  notifications: [], tabStatuses: {}, toasts: [], activeTabIds: {}, generation: 0, pendingCloses: [],
};
const store = createMuxStateStore(() => ({ ...state, tabs: { grok: { ...state.tabs.grok } } }));
let stopped = 0;
setEventStreamId("fixture-stream");
__setInvokeForTest(async (command, args) => {
  if (command === "interrupt_agent") stopped++;
  if (command === "chat_start") return hostStartPage(args?.subscriptionId, hostPage([], { epoch: "epoch-parity" })) as never;
  if (command === "delayed_send_list" || command === "system_heartbeat_list" || command === "chat_send_status") return [] as never;
  return {} as never;
});
__setListenForTest(async () => () => {});
const noop = () => {};
const actions = {
  setFocusedTab: noop, selectTabByTab: async () => {}, upsertToast: noop, dismissToast: noop, answerNotification: noop,
} as unknown as MultiplexerActionsContextType;
const host = document.createElement("div");
document.body.append(host);
const root = createRoot(host);

async function main() {
  try {
    const cases: Array<[Tab, TabStatus | null, boolean, boolean]> = [
      [agent, "Working", true, true],
      [{ ...agent, agent_state: { state: "idle" } }, "Working", true, true],
      [{ ...agent, agent_state: { state: "working" } }, "Idle", false, false],
      [{ ...agent, agent_state: { state: "question", subtype: "permission" } }, "Waiting", false, false],
      [{ ...agent, boot_stage: "agent_launching" }, "Working", false, false],
      [{ ...agent, boot_stage: "agent_ready", agent_state: { state: "idle" } }, "Idle", false, false],
      [{ ...restoredBoundAgent, id: agent.id }, "Working", true, true],
      [{ ...restoredBoundAgent, id: agent.id, agent_state: { state: "idle" } }, "Idle", false, false],
      [{ ...restoredBoundAgent, id: agent.id, agent_state: { state: "question", subtype: "permission" } }, "Waiting", false, false],
    ];
    const runtime: Tab = {
      ...agent, pty_id: null, boot_stage: "agent_ready",
      backing: { kind: "chat_backend", plugin_id: "runtime-fixture", session_id: "own-session" },
      agent_state: { state: "working" },
      agent_runtime_state: { state: "loaded", epoch: 1, active_turn_started_at_ms: Date.now() - 5_000 },
    };
    cases.push(
      [runtime, "Working", true, true],
      [{ ...runtime, agent_state: { state: "idle" }, agent_runtime_state: {
        state: "loaded", epoch: 1, last_turn_duration_ms: 5_000,
      } }, "Idle", false, false],
    );
    for (const [tab, status, active, canStop] of cases) {
      state = { ...state, tabs: { grok: tab }, tabStatuses: status ? { grok: status } : {} };
      await act(async () => {
        root.render(<MuxStateStoreContext.Provider value={store}>
          <TabItem tab={tab} status={status} hasAgent index={0} isActive={false} onClick={() => {}} onClose={() => {}} canClose workspaceId="ws" />
          <MultiplexerActionsContext.Provider value={actions}><TabSessionChat tabId="grok" /></MultiplexerActionsContext.Provider>
        </MuxStateStoreContext.Provider>);
        store.notify();
      });
      const sidebar = host.querySelector('[data-testid="tab-working-activity"]');
      const liveTail = host.querySelector('[data-testid="chat-live-tail"]');
      assert.equal(Boolean(sidebar), active, "sidebar shows dots only for a working turn");
      assert.equal(Boolean(liveTail), active, "chat live line is shown only when the sidebar shows work");
      assert.equal(
        host.querySelector('[data-testid="tab-item"]')?.getAttribute("data-tab-activity"),
        host.querySelector('[data-testid="agent-state"]')?.getAttribute("data-tab-activity"),
        "sidebar and real chat row render the same activity kind",
      );
      if (tab.reported_session_binding_nonce) {
        assert.equal(host.querySelector('[data-testid="agent-state"]')?.getAttribute("data-tab-activity"),
          tab.agent_state?.state === "question" ? "waiting-on-user" : tab.agent_state?.state,
          "restored composer follows its bound tab while chat attachment is independent");
      }
      const stop = host.querySelector<HTMLButtonElement>('button[aria-label="Stop the agent"]');
      assert.equal(Boolean(stop && !stop.disabled), canStop, "Stop follows activity, including non-stoppable launch");
      if (tab.backing?.kind === "chat_backend") {
        const footer = host.querySelector('[data-testid="agent-state"]');
        if (active) {
          assert.equal(footer?.getAttribute("aria-label"), "Agent working", "working composer has a stable accessible status");
          assert.doesNotMatch(footer?.textContent ?? "", /Elapsed \d/, "working composer keeps changing timing out of its visible label");
            assert.match(liveTail?.querySelector(".ct-chat-live-tail__time")?.textContent ?? "", /^\d{2}:\d{2}:\d{2}$/, "live line shows active turn time in its fixed clock field");
        } else {
          assert.match(footer?.textContent ?? "", /Last turn 5s/, "idle composer retains the completed duration");
        }
      }
      if (canStop && stopped === 0) await act(async () => stop!.click());
    }
    assert.equal(stopped, 1, "Stop reaches the actual interrupt command exactly once");
    console.log("sidebar and chat activity parity: working, idle, waiting, starting passed");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    __setInvokeForTest(null);
    __setListenForTest(null);
    clearHostChatPictures();
    setEventStreamId(null);
    await harnessWindow.happyDOM.abort();
    harnessWindow.close();
  }
}
void main().catch((error) => { console.error(error); process.exitCode = 1; });
