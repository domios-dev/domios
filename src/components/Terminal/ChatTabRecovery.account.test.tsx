import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { __setInvokeForTest } from "../../lib/bridge";
import type { AgentRuntimeState } from "../../lib/agentRuntimeState";
import { ChatTabRecovery } from "./ChatTabRecovery";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { __setInvokeForTest(null); vi.useRealTimers(); });

const binding = { tabId: "own", providerId: "fixture", account: "default", sessionId: "s", nonce: "n", epoch: 1 };
const state: AgentRuntimeState = { state: "loaded", epoch: 1, auth: "unknown", loginBinding: binding };
type Reply = { access: string; established: boolean };

async function refused({ replies, active = true, untouched = true }: { replies: Reply[]; active?: boolean; untouched?: boolean }) {
  const check = vi.fn(async () => replies.length > 1 ? replies.shift()! : replies[0]);
  __setInvokeForTest(check as never);
  const resume = vi.fn(() => untouched);
  const dismiss = vi.fn();
  const issue = { title: "", detail: "", raw: "", access: { kind: "temporary" as const, key: "key", startedAt: performance.now(), resume } };
  const host = document.createElement("div");
  const root = createRoot(host);
  const render = (active: boolean) => act(async () => root.render(<ChatTabRecovery tabId="own" tab={null} activity={{ kind: "idle" } as never}
    restartable={false} composerError={issue} onDismissError={dismiss} accountRecovery={{ providerId: "fixture", state, active }}
    bindingSessionId={null} canRepair={false} heldElsewhere={0} messages={[]} providerName="Fixture" />));
  await render(active);
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  return { check, resume, dismiss, host, render, pass, close: () => act(async () => root.unmount()) };
}

const ready = { access: "ready", established: true };
const temporary = { access: "temporary", established: true };

it("sends the waiting message once, only on the account it was written for and soon after", async () => {
  for (const [name, replies, untouched, sent] of [
    ["same account", [temporary, ready], true, true],
    ["account first seen now", [{ ...temporary, established: false }, ready], true, false],
    ["changed draft", [temporary, ready], false, false],
  ] as const) {
    const tab = await refused({ replies: [...replies], untouched });
    await tab.pass(5_000);
    expect(tab.dismiss.mock.calls.length, name).toBe(sent ? 1 : 0);
    expect(tab.host.textContent?.includes("Fixture is available again"), name).toBe(!sent);
    if (name === "account first seen now") expect(tab.resume).not.toHaveBeenCalled();
    await tab.close();
  }
});

it("only says that it works again after a minute, and looks only while the tab is open", async () => {
  const replies = [temporary];
  const tab = await refused({ replies });
  await tab.pass(61_000);
  expect(tab.host.textContent).toContain("Couldn't check your account");
  await tab.render(false);
  const before = tab.check.mock.calls.length;
  await tab.pass(120_000);
  expect(tab.check).toHaveBeenCalledTimes(before);
  replies[0] = ready;
  await tab.render(true);
  await tab.pass(0);
  expect(tab.host.textContent).toContain("Fixture is available againSend your message.");
  expect(tab.resume).not.toHaveBeenCalled();
  await tab.close();
});
