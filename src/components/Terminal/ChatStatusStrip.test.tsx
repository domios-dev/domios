import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { ChatStatusContent, ChatStatusScope } from "./ChatStatusScope";
import { ChatStatusStrip } from "./ChatStatusStrip";
import { ChatTurnTailViewProvider } from "./useChatTurnTail";
import type { ChatTurnTailView } from "./chatTurnTailModel";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

test("late status uses the same opener and preserves focus and an unsaved overlay field", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const action = vi.fn();
  const working: ChatTurnTailView = { kind: "thinking", text: "Working", fullText: "Working", shimmer: true,
    tone: "muted", startedAtMs: 1_000, revealMessageId: null, srText: "Working" };
  const render = (queued: number, attention: boolean, view: ChatTurnTailView | null = null) => root.render(
    <ChatStatusScope><ChatTurnTailViewProvider view={view}>
      <ChatStatusStrip />
      <textarea aria-label="Draft" />
      {queued > 0 && <ChatStatusContent queued={queued} attention={attention} label="Connection needs help">
        <input aria-label="Unsaved queue detail" />
        <button type="button" onClick={action}>Inspect exact target</button>
      </ChatStatusContent>}
    </ChatTurnTailViewProvider></ChatStatusScope>,
  );
  try {
    await act(async () => render(0, false));
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Chat status"]')!;
    const draft = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Draft"]')!;
    draft.focus();
    await act(async () => render(2, true));
    expect(document.activeElement).toBe(draft);
    expect(host.querySelector('input[aria-label="Unsaved queue detail"]')).toBeNull();
    expect(host.querySelector("button")).toBe(trigger);
    expect(trigger.getAttribute("aria-label")).toContain("Connection needs help");
    await act(async () => trigger.click());
    const field = document.querySelector<HTMLInputElement>('input[aria-label="Unsaved queue detail"]')!;
    field.value = "An unsaved addition";
    field.focus();
    await act(async () => render(3, false, working));
    expect(document.activeElement).toBe(field);
    expect(host.querySelector("button")).toBe(trigger);
    await act(async () => document.querySelector<HTMLButtonElement>('button:not([aria-label])')!.click());
    expect(action).toHaveBeenCalledOnce();
    await act(async () => field.dispatchEvent(new KeyboardEvent("keydown", { code: "Escape", bubbles: true })));
    expect(document.activeElement).toBe(trigger);
    expect(document.querySelector('input[aria-label="Unsaved queue detail"]')).toBeNull();
    await act(async () => trigger.click());
    expect(document.querySelector('input[aria-label="Unsaved queue detail"]')).toBe(field);
    expect(field.value).toBe("An unsaved addition");
    await act(async () => render(0, false));
    expect(host.querySelector("button")).toBe(trigger);
    expect(trigger.getAttribute("aria-label")).toBe("Chat status");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
