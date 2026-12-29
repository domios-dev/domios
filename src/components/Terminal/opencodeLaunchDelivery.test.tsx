import { beforeEach, expect, test } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { tabActivity } from "../../lib/tabActivity";
import { ChatDeliveryState } from "./ChatDeliveryState";
import { deliveryState } from "./chatDeliveryModel";
import { observeDeliveryStatus, readChatSends, beginChatSendRetry, forgetChatSendsInMemory,
  __setChatSendRepositoryForTest, ensureChatSendTabHydrated } from "./chatSendStore";
import type { ChatSendStatus } from "./chatSendStatus";
import { MemoryChatSendRepository } from "./chatSendRepository.testSupport";

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  __setChatSendRepositoryForTest(new MemoryChatSendRepository());
});

test("a lazy provider's ready composer ends Starting before a session exists", () => {
  const tab = {
    agent_type: "lazy-fixture", agent_session_id: null, agent_booting: false,
    pty_id: "own-pty", session_binding_nonce: "own-nonce",
  };
  expect(tabActivity({ ...tab, boot_stage: "launch_written" }).kind).toBe("starting");
  expect(tabActivity({ ...tab, boot_stage: "agent_ready" }).kind).toBe("idle");
  expect(tabActivity({ ...tab, boot_stage: "agent_ready", pending_prompt: { question: "opaque", options: [] } }).kind).toBe("waiting-on-user");
  const composerReady = {
    ...tab,
    boot_stage: "provider_ready" as const,
    provisional_launch: {first_turn_payload_written: false,
      pty_id: "own-pty", binding_nonce: "own-nonce", reason: "opaque",
      awaiting_binding_ack: true, first_turn_input_ready: true,
    },
  };
  expect(tabActivity(composerReady).kind).toBe("idle");
  expect(tabActivity({ ...composerReady, provisional_launch: { ...composerReady.provisional_launch, pty_id: "other-pty" } }).kind).toBe("starting");
  expect(tabActivity({ ...composerReady, session_binding_nonce: "other-nonce" }).kind).toBe("starting");
});

test("continuation status hydrates one bubble and never enables retry of uncertain input", async () => {
  const status: ChatSendStatus = {
    tab_id: "continue-fixture", send_id: "continue-send", correlationId: "continue-send",
    state: "held", ledger_id: "ledger", sequence: 1, retained_from: 1, error: null,
    system_send: { content: "opaque", sent_at_ms: 1000 },
  };
  await observeDeliveryStatus(status);
  await observeDeliveryStatus({ ...status, state: "submit_unconfirmed", sequence: 2 });
  forgetChatSendsInMemory();
  await ensureChatSendTabHydrated(status.tab_id);
  const sends = readChatSends(status.tab_id);
  expect(sends).toHaveLength(1);
  expect(sends[0].content).toBe(status.system_send!.content);
  expect(deliveryState(sends[0])).toBe("uncertain");
  expect(beginChatSendRetry(status.tab_id, sends[0].id)).toBeUndefined();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  let retries = 0;
  try {
    await act(async () => root.render(<ChatDeliveryState state={deliveryState(sends[0])} onRetry={() => { retries++; }} />));
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!;
    expect(trigger.getAttribute("aria-label")).toBe("Delivery unconfirmed; may have reached the agent");
    await act(async () => trigger.click());
    const details = document.querySelector('[role="dialog"][aria-label="Delivery actions"]')!;
    expect(details.textContent).toContain("Delivery unconfirmed; may have reached the agent");
    expect([...details.querySelectorAll("button")].some(button => button.textContent === "Retry")).toBe(false);
    expect(retries).toBe(0);
    await act(async () => {
      await observeDeliveryStatus({ ...status, state: "delivered", sequence: 3 });
      root.render(<ChatDeliveryState state={deliveryState(readChatSends(status.tab_id)[0])} />);
    });
    expect(readChatSends(status.tab_id)).toHaveLength(1);
    expect(deliveryState(readChatSends(status.tab_id)[0])).toBe("delivered");
    expect(host.querySelector('[role="status"]')).toBeNull();
    expect(document.querySelector('[role="dialog"][aria-label="Delivery actions"]')).toBeNull();
  } finally { await act(async () => root.unmount()); host.remove(); }
});
