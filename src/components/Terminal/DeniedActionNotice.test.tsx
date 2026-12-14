import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NormalizedChatMessage } from "@codeterm/chat-core";

vi.mock("../../lib/bridge", () => ({ invoke: vi.fn(async () => undefined), listen: vi.fn(async () => () => {}) }));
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
  afterEach(() => { vi.mocked(invoke).mockReset(); document.body.replaceChildren(); });

  async function mount(row: NormalizedChatMessage, canApprove = true) {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(<DeniedActionNotice message={row} denied={deniedAction(row)!} tabId="tab" canApprove={canApprove} />));
    return { host, root, button: () => host.querySelector("button") };
  }

  it("sends the provider's own description once and stays answered after a remount", async () => {
    const row = message("once");
    const first = await mount(row);
    expect(first.host.textContent).toContain("opaque reason");
    await act(async () => first.button()!.click());
    expect(vi.mocked(invoke).mock.calls).toEqual([["agent_runtime_controls", { tabId: "tab", request: { action: "approveDenied", threadId: "thread", bindingNonce: "nonce", epoch: 4, approval } }]]);
    expect(first.button()).toBeNull();
    await act(async () => first.root.unmount());
    expect((await mount(row)).button()).toBeNull();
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
});
