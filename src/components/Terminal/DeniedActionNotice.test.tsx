import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NormalizedChatMessage } from "@codeterm/chat-core";

vi.mock("../../lib/bridge", () => ({ invoke: vi.fn(), listen: vi.fn(async () => () => {}) }));
let active = true;
vi.mock("../../lib/useTabActivity", () => ({ useTabActivity: () => ({ active }) }));
const tabs = { tab: { agent_session_id: "thread", session_binding_nonce: "nonce", agent_runtime_state: { epoch: 4 } } };
vi.mock("../../store/multiplexer/hooks", () => ({ useMuxSelector: (select: (state: unknown) => unknown) => select({ tabs }) }));

import { invoke } from "../../lib/bridge";
import { DeniedActionNotice, deniedAction } from "./DeniedActionNotice";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const approval = { threadId: "child", event: { id: "review" } };
const message = (id: string, extra: object = { approval }) => ({
  id, type: "system", systemSubtype: "action_denied", content: "opaque",
  toolInput: { title: "Blocked", subject: "opaque command", reason: "opaque reason", ...extra },
}) as unknown as NormalizedChatMessage;

describe("DeniedActionNotice", () => {
  afterEach(() => { active = true; vi.mocked(invoke).mockReset(); document.body.replaceChildren(); });

  async function mount(row: NormalizedChatMessage, canApprove = true, onSendText?: (text: string) => void) {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(<DeniedActionNotice message={row} denied={deniedAction(row)!} tabId="tab" canApprove={canApprove} onSendText={onSendText} />));
    return { host, root, button: () => host.querySelector("button") };
  }

  it("names only the row and stays answered once the host marked it", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({ ok: true, retry: false });
    const row = message("once");
    const sent = vi.fn();
    const first = await mount(row, true, sent);
    expect(first.host.textContent).toContain("opaque reason");
    await act(async () => first.button()!.click());
    expect(vi.mocked(invoke).mock.calls).toEqual([["agent_runtime_controls", { tabId: "tab", request: { action: "approveDenied", threadId: "thread", bindingNonce: "nonce", epoch: 4, messageId: "once" } }]]);
    expect(sent).not.toHaveBeenCalled();
    expect(first.button()).toBeNull();
    await act(async () => first.root.unmount());
    expect((await mount(message("once", { approval, approved: true }))).button()).toBeNull();
  });

  it("asks a stopped agent to try again once, and only after the approval was taken", async () => {
    active = false;
    const sent = vi.fn();
    vi.mocked(invoke).mockRejectedValueOnce(new Error("opaque")).mockResolvedValueOnce({ ok: true, retry: true });
    const stopped = await mount(message("stopped"), true, sent);
    await act(async () => stopped.button()!.click());
    expect(sent).not.toHaveBeenCalled();
    await act(async () => stopped.button()!.click());
    expect(sent).toHaveBeenCalledTimes(1);
    expect(sent.mock.calls[0][0]).toContain("opaque command");
    expect(stopped.button()).toBeNull();
  });

  it("keeps the choice open after a failure and offers none to a viewer or without an approval", async () => {
    vi.mocked(invoke).mockRejectedValueOnce(new Error("opaque internals"));
    const failed = await mount(message("failed"));
    await act(async () => failed.button()!.click());
    expect(failed.host.querySelector('[role="alert"]')).not.toBeNull();
    expect(failed.host.textContent).not.toContain("opaque internals");
    expect(failed.button()).not.toBeNull();
    expect((await mount(message("viewer"), false)).button()).toBeNull();
    expect((await mount(message("none", {}))).button()).toBeNull();
  });

  it("sends nothing from a window that came second and shows the host's mark instead of an error", async () => {
    active = false;
    const sent = vi.fn();
    vi.mocked(invoke).mockRejectedValueOnce(new Error("opaque"));
    const late = await mount(message("late"), true, sent);
    await act(async () => late.button()!.click());
    const marked = message("late", { approval, approved: true, unconfirmed: true });
    await act(async () => late.root.render(<DeniedActionNotice message={marked} denied={deniedAction(marked)!} tabId="tab" canApprove onSendText={sent} />));
    expect([late.button(), late.host.querySelector('[role="alert"]'), sent.mock.calls.length]).toEqual([null, null, 0]);
    expect(late.host.querySelector('[data-testid="chat-action-approved"]')?.textContent).toContain("did not confirm");
  });
});
