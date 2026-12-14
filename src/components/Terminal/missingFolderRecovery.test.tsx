import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { nativeBridge } from "../../lib/nativeBridge";
import { TransportError } from "../../lib/transportClient";
import type { Tab, Workspace } from "../../lib/types";
import { MultiplexerActionsContext, MuxStateStoreContext, type MultiplexerActionsContextType } from "../../store/multiplexer/context";
import { createMuxStateStore } from "../../store/multiplexer/selectorStore";
import type { ExtendedState } from "../../store/multiplexer/tree";
import { ChatDeliveryState, UnreadMessageNotice } from "./ChatDeliveryState";
import { ChatSetupState } from "./ChatSetupState";
import { SessionResumeRecovery } from "./recovery/SessionResumeRecovery";
import { restartRecovery } from "./recovery/restartRecovery";
import { sendTrackedChatMessage } from "./chatSendStatus";
import { addChatSend, beginChatSendRetry, forgetChatSendsInMemory, readChatSends } from "./chatSendStore";
import { canRetryChatSend, deliveryError, deliveryState } from "./chatDeliveryModel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const MISSING_PATH = "C:/Developer/qa-fold/moved-away";
const CWD_REFUSAL_PAYLOAD = JSON.stringify({
  class: "requires_workspace_repair",
  code: "workspace_cwd_missing",
  message: `Workspace Video Studio points to ${MISSING_PATH}, which no longer exists. Choose its new folder or recreate the workspace.`,
  path: MISSING_PATH,
  retry_hint: "Choose the workspace's new folder before retrying.",
  workspace_id: "ws-1",
});

const workspace: Workspace = {
  id: "ws-1",
  name: "Video Studio",
  tabs: ["tab-bound", "tab-unbound"],
  active_tab_id: "tab-bound",
  cwd: "C:/Developer/video-studio",
};

const boundSleepingTab: Tab = {
  id: "tab-bound",
  title: "BoundChat",
  tab_type: "Terminal",
  cwd: MISSING_PATH,
  pty_id: null,
  backing: { kind: "chat_backend", plugin_id: "runtime-a", session_id: "sess-1" },
  agent_type: "runtime-a",
  agent_session_id: "sess-1",
  session_bound: true,
  frozen: true,
  slept_at_ms: 1700000000000,
  boot_stage: "spawn_failed",
  boot_failure_reason: CWD_REFUSAL_PAYLOAD,
  agent_runtime_state: { state: "unloaded", epoch: 1 },
  workspace_id: workspace.id,
};

const unboundSleepingTab: Tab = {
  id: "tab-unbound",
  title: "UnboundChat",
  tab_type: "Terminal",
  cwd: MISSING_PATH,
  pty_id: null,
  backing: { kind: "chat_backend", plugin_id: "runtime-b", session_id: "" },
  agent_type: "runtime-b",
  agent_session_id: null,
  session_bound: false,
  frozen: true,
  slept_at_ms: 1700000000000,
  boot_stage: "spawn_failed",
  boot_failure_reason: CWD_REFUSAL_PAYLOAD,
  agent_runtime_state: { state: "unloaded", epoch: 1 },
  workspace_id: workspace.id,
};

function makeState(tabs: Record<string, Tab>): ExtendedState {
  return {
    workspaces: [workspace],
    tabs,
    teams: [],
    active_workspace_id: workspace.id,
    focused_tab_id: Object.keys(tabs)[0] ?? null,
    notifications: [],
    tabStatuses: {},
    toasts: [],
    activeTabIds: { [workspace.id]: Object.keys(tabs)[0] ?? null },
    generation: 1,
    pendingCloses: [],
  };
}

let host: HTMLDivElement;
let root: Root;
const originalDialogs = nativeBridge.dialogs;

beforeEach(() => {
  forgetChatSendsInMemory();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  __setInvokeForTest(null);
  __setListenForTest(null);
  nativeBridge.dialogs = originalDialogs;
  forgetChatSendsInMemory();
});

function wrap(node: React.ReactNode, tabs: Record<string, Tab> = { [boundSleepingTab.id]: boundSleepingTab, [unboundSleepingTab.id]: unboundSleepingTab }) {
  const actions = { setWorkspaceCwd: async () => ({ warnings: [] }) } as unknown as MultiplexerActionsContextType;
  return (
    <MuxStateStoreContext.Provider value={createMuxStateStore(() => makeState(tabs))}>
      <MultiplexerActionsContext.Provider value={actions}>
        {node}
      </MultiplexerActionsContext.Provider>
    </MuxStateStoreContext.Provider>
  );
}

describe("D1: missing chat folder shows one clear card and reuses folder repair", () => {
  it("sleeping session with prior turns names the gone folder with Choose folder and Try again, and relocates via existing repair", async () => {
    const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
      calls.push({ command, args });
      return {} as T;
    });
    nativeBridge.dialogs = { open: async () => "C:/Developer/qa-fold/new-home", save: async () => null };

    await act(async () => {
      root.render(wrap(
        <SessionResumeRecovery tabId={boundSleepingTab.id} reason={CWD_REFUSAL_PAYLOAD} readOnly={false} />,
      ));
    });

    expect(host.textContent).toContain(`The folder of this chat is gone: ${MISSING_PATH}`);
    expect(host.textContent).not.toContain("This session didn't resume");
    expect(host.textContent).not.toContain("The tab was asleep");

    const buttons = [...host.querySelectorAll<HTMLButtonElement>("button")];
    const choose = buttons.find((button) => button.textContent === "Choose folder");
    const tryAgain = buttons.find((button) => button.textContent === "Try again");
    expect(choose).toBeTruthy();
    expect(tryAgain).toBeTruthy();

    await act(async () => { choose!.click(); });
    expect(calls).toEqual([
      { command: "mux_update_tab_cwd", args: { tabId: boundSleepingTab.id, cwd: "C:/Developer/qa-fold/new-home" } },
      { command: "restart_agent_tab", args: { tabId: boundSleepingTab.id, fresh: false } },
    ]);
  });

  it("sleeping chat without prior turns (attach_failed) shows the same missing-folder card and recovers via Choose folder or Try again", async () => {
    const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
    let retriedAttach = 0;
    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
      calls.push({ command, args });
      return {} as T;
    });
    nativeBridge.dialogs = { open: async () => "C:/Developer/qa-fold/new-home", save: async () => null };

    await act(async () => {
      root.render(wrap(
        <ChatSetupState
          tab={unboundSleepingTab}
          workspace={workspace}
          providerName="Fixture"
          view={{ kind: "attach_failed", reason: "/api/tabs/tab-unbound/chat-raw/start → HTTP 409: Provider refused: Tab is sleeping; open or address it to wake" }}
          onRetry={() => { retriedAttach += 1; }}
        />,
      ));
    });

    expect(host.textContent).toContain(`The folder of this chat is gone: ${MISSING_PATH}`);
    expect(host.textContent).not.toContain("Chat didn't connect");
    expect(host.textContent).not.toContain("connection to the agent");

    const buttons = [...host.querySelectorAll<HTMLButtonElement>("button")];
    const choose = buttons.find((button) => button.textContent === "Choose folder");
    const tryAgain = buttons.find((button) => button.textContent === "Try again");
    expect(choose).toBeTruthy();
    expect(tryAgain).toBeTruthy();

    await act(async () => { tryAgain!.click(); });
    expect(calls).toEqual([
      { command: "restart_agent_tab", args: { tabId: unboundSleepingTab.id, fresh: true } },
    ]);
    expect(retriedAttach).toBe(1);

    calls.length = 0;
    await act(async () => { choose!.click(); });
    expect(calls).toEqual([
      { command: "mux_update_tab_cwd", args: { tabId: unboundSleepingTab.id, cwd: "C:/Developer/qa-fold/new-home" } },
      { command: "restart_agent_tab", args: { tabId: unboundSleepingTab.id, fresh: true } },
    ]);
    expect(retriedAttach).toBe(2);
  });
});

describe("D2: resume/restart never shows raw URL, HTTP status, or JSON", () => {
  it("shows the same missing-folder card when /api/tabs/.../agent/restart fails with HTTP 400 double-encoded JSON", async () => {
    const longPath = "C:/Developer/qa-fold/very-long-moved-directory-name/nested-segment/another-segment/project";
    const refusal = JSON.stringify({
      class: "requires_workspace_repair",
      code: "workspace_cwd_missing",
      message: `Workspace Video Studio points to ${longPath}, which no longer exists. Choose its new folder or recreate the workspace.`,
      path: longPath,
      retry_hint: "Choose the workspace's new folder before retrying.",
      workspace_id: "ws-1",
    });
    const restartBody = JSON.stringify({ error: refusal });
    expect(restartBody.length).toBeGreaterThan(300);

    __setInvokeForTest(async () => {
      throw new TransportError(400, "/api/tabs/tab-bound/agent/restart", restartBody);
    });

    const tabWithLongPath: Tab = { ...boundSleepingTab, cwd: longPath, boot_failure_reason: null };
    await act(async () => {
      root.render(wrap(
        <SessionResumeRecovery tabId={tabWithLongPath.id} reason={null} readOnly={false} />,
        { [tabWithLongPath.id]: tabWithLongPath },
      ));
    });

    const resumeButton = host.querySelector<HTMLButtonElement>('button[aria-label="Resume this session"]');
    expect(resumeButton).toBeTruthy();
    await act(async () => { resumeButton!.click(); });

    expect(host.textContent).toContain(`The folder of this chat is gone: ${longPath}`);
    expect(host.textContent).not.toMatch(/\/api\/|HTTP \d{3}|\{"error"|requires_workspace_repair|workspace_cwd_missing/);
  });

  it("restartRecovery never renders raw transport URL, HTTP status, or JSON inline for other errors", () => {
    const raw = '/api/tabs/e42a2d46/agent/restart → HTTP 500: {"error":"opaque_internal_failure"}';
    const view = restartRecovery(
      "Resume",
      { title: "This session didn't resume", detail: "The tab was asleep and its runtime closed." },
      { restart: async () => {}, restarting: false, error: raw, retryInSeconds: null },
      { onStartNewSession: async () => {}, startingNewSession: false, actionError: null },
    );
    const visible = `${view.title} ${view.detail ?? ""}`;
    expect(visible).not.toMatch(/\/api\/|HTTP \d{3}|\{"error"|opaque_internal_failure/);
    expect(view.details).toContain(raw);
  });
});

describe("D3: proven zero-write 409 refusal says not sent and preserves text without falsely classifying uncertainty", () => {
  it("classifies HTTP 409 with bytes_written=false as not sent, preserves text for Retry, and never shows unconfirmed or raw JSON", async () => {
    const tabId = "tab-bound";
    const typedText = "Reply with exactly AFTER-MOVE.";
    const serverBody = JSON.stringify({
      ok: false,
      error: {
        code: "tab_busy_refused",
        tab: tabId,
        bytes_written: false,
        delivery_state: "pending",
        detail: CWD_REFUSAL_PAYLOAD,
        message: `Tab ${tabId} refused delivery (nothing written): ${CWD_REFUSAL_PAYLOAD}`,
      },
    });
    const calls: string[] = [];
    __setInvokeForTest(async (command: string) => {
      calls.push(command);
      if (command === "chat_send_text") {
        throw new TransportError(409, `/api/tabs/${tabId}/chat-send`, serverBody);
      }
      return [] as never;
    });

    addChatSend(tabId, {
      id: "bubble-1",
      correlationId: "token-1",
      content: typedText,
      sentAtMs: 1000,
      draft: { text: typedText, attachments: [], recordedVoiceAttachments: [], capsules: {}, reply: null },
    });

    await expect(sendTrackedChatMessage(tabId, "token-1", typedText)).rejects.toThrow();
    expect(calls).toEqual(["chat_send_text"]);

    const [send] = readChatSends(tabId);
    expect(send.content).toBe(typedText);
    expect(send.draft?.text).toBe(typedText);
    expect(deliveryState(send)).toBe("failed");
    expect(canRetryChatSend(send)).toBe(true);

    const err = deliveryError(send);
    expect(err).not.toMatch(/\/api\/|HTTP \d{3}|\{"ok"|requires_workspace_repair|workspace_cwd_missing/);

    await act(async () => {
      root.render(
        <div>
          <ChatDeliveryState state={deliveryState(send)} error={err} onRetry={() => {}} onRemove={() => {}} />
          <UnreadMessageNotice state={deliveryState(send)} error={err} onResend={() => {}} onEdit={() => {}} />
        </div>,
      );
    });

    const status = host.querySelector<HTMLElement>('[role="status"]');
    expect(status?.dataset.state).toBe("failed");
    expect(status?.getAttribute("aria-label")).not.toContain("Delivery unconfirmed");
    expect(status?.getAttribute("aria-label")).not.toMatch(/\/api\/|HTTP 409|\{/);
    expect(host.textContent).toMatch(/not sent/i);
    expect(host.textContent).not.toContain("Delivery unconfirmed");
    expect(host.textContent).not.toMatch(/\/api\/|HTTP 409|\{/);
    // One visible line under the bubble and one way to resend (via the dot actions, not a second inline button).
    expect(host.querySelectorAll("span")).toHaveLength(3);
    expect(host.querySelectorAll("button")).toHaveLength(1);

    expect(beginChatSendRetry(tabId, "bubble-1")).toBeTruthy();
  });

  it("keeps uncertainty whenever the server may still hold, queue, or have written the message, even with bytes_written=false", async () => {
    for (const [label, statusCode, body] of [
      ["submit_unconfirmed", 502, JSON.stringify({ ok: false, error: { code: "submit_unconfirmed", bytes_written: true, delivery_state: "unconfirmed", message: "written" } })],
      ["admission_unknown", 503, JSON.stringify({ ok: false, admission: "unknown", safe_to_resend: false, error: { code: "admission_unknown", message: "admission_unknown: lost" } })],
      ["machine_sleeping", 503, JSON.stringify({ ok: false, error: { code: "machine_sleeping", bytes_written: false, delivery_state: "pending", message: "cloud peer draining" } })],
      ["cloud_wake_held", 202, JSON.stringify({ ok: true, held: true, bytes_written: false, send_id: "cloud-wake:1" })],
      ["cloud_outbox_queued", 202, JSON.stringify({ ok: true, queued: true, bytes_written: false, outbox_id: "outbox-1", status: "queued" })],
      ["delivery_pending_receipt", 200, JSON.stringify({ ok: true, delivery: "pending", send_id: "agent-pty:1", bytes_written: false })],
      ["safe_to_resend_false", 409, JSON.stringify({ ok: false, safe_to_resend: false, error: { code: "tab_busy_refused", bytes_written: false, delivery_state: "pending" } })],
      ["ingested_state", 409, JSON.stringify({ ok: false, error: { code: "tab_busy_refused", bytes_written: false, delivery_state: "ingested" } })],
      ["unknown_code", 409, JSON.stringify({ ok: false, error: { code: "future_parked_state", bytes_written: false, delivery_state: "pending" } })],
      ["duplicate_reservation", 409, JSON.stringify({ ok: false, error: { code: "tab_busy_refused", bytes_written: false, delivery_state: "pending", detail: "duplicate reservation must resolve the existing ledger status" } })],
    ] as const) {
      forgetChatSendsInMemory();
      const tabId = `tab-${label}`;
      __setInvokeForTest(async (command: string) => {
        if (command === "chat_send_text") throw new TransportError(statusCode, `/api/tabs/${tabId}/chat-send`, body);
        if (command === "chat_send_admissions") return [{ correlationId: "tok", evidence: "absent" }] as never;
        return [] as never;
      });
      addChatSend(tabId, { id: "b", correlationId: "tok", content: "hello", sentAtMs: 1 });
      await expect(sendTrackedChatMessage(tabId, "tok", "hello")).rejects.toThrow();
      const [send] = readChatSends(tabId);
      expect(deliveryState(send), label).toBe("uncertain");
      expect(canRetryChatSend(send), label).toBe(false);
    }
  });
});
