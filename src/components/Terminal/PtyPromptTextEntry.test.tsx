import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PendingPrompt, Tab } from "../../lib/types";
import { PtyStartupWaitingCard } from "./PtyPromptCard";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("../../lib/bridge", () => ({ invoke }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const prompt: PendingPrompt = { question: "opaque-question", options: [{ label: "opaque-back", value: "1" }] };
const link = "https://example.invalid/opaque-sign-in";
const tab: Tab = {
  id: "tab-text", title: "agent", tab_type: "Terminal", pty_id: "pty-1", cwd: "/work", agent_type: "claude",
  pending_prompt: prompt, pending_prompt_kind: "provider", pending_prompt_text_entry: true, pending_prompt_link: link,
};
const identity = { kind: "provider", options: [{ label: "opaque-back", value: "1" }] };

function setInput(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("Chat sign-in code entry", () => {
  afterEach(() => invoke.mockReset());

  it("opens the link, maps Back to the option and writes one fenced code answer", async () => {
    let settle: () => void = () => {};
    invoke.mockImplementation((command: string) =>
      command === "mux_respond_prompt" ? new Promise<void>((resolve) => { settle = resolve; }) : Promise.resolve());
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(<PtyStartupWaitingCard tab={tab} providerName="Agent" prompt={prompt} knownPrompt
          screen={{ excerpt: null, pid: null, capturedAtMs: null }} />);
      });
      expect(host.querySelector('[data-testid="pty-prompt-link"]')?.getAttribute("href")).toBe(link);
      const button = (label: string) => [...host.querySelectorAll("button")].find((node) => node.textContent?.includes(label))!;
      await act(async () => button("Open sign-in page").click());
      expect(invoke).toHaveBeenCalledWith("open_url", { url: link });

      const input = host.querySelector<HTMLInputElement>('input[aria-label="Sign-in code"]')!;
      await act(async () => setInput(input, "  opaque-code  "));
      const form = host.querySelector("form")!;
      await act(async () => {
        form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
      const answers = invoke.mock.calls.filter(([command]) => command === "mux_respond_prompt");
      expect(answers).toEqual([["mux_respond_prompt", { tabId: "tab-text", text: "opaque-code", identity }]]);
      expect(answers[0][1]).not.toHaveProperty("value");
      await act(async () => settle());
      expect(input.value).toBe("");

      await act(async () => button("opaque-back").click());
      expect(invoke).toHaveBeenLastCalledWith("mux_respond_prompt", { tabId: "tab-text", value: "1", identity });
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
