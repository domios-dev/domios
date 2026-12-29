import { act, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { ChatStatusContent, ChatStatusScope, useChatStatusScope } from "./ChatStatusScope";
import { ChatStatusStrip } from "./ChatStatusStrip";
import { ChatTurnTailViewProvider } from "./useChatTurnTail";
import type { ChatTurnTailView } from "./chatTurnTailModel";
import { projectChatTurnTail, stabilizeChatTurnTail } from "./chatTurnTailModel";
import { ChatComposerSurface } from "./ChatComposerSurface";
import { RecoveryNotice } from "./recovery/RecoveryNotice";
import { RecoveryScope } from "./recovery/RecoveryScope";
import { InputWriteFailureLine } from "./InputWriteFailureLine";
import type { Tab } from "../../lib/types";
import { AnchoredPopover } from "../shared/AnchoredPopover";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

test("equal status metadata and removing an absent status converge without publishing another snapshot", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  function Publisher() {
    const scope = useChatStatusScope()!;
    useLayoutEffect(() => {
      scope.publish("absent", null);
      scope.publish("existing", { label: "Owned status", attention: true });
    }, [scope]);
    return <p>{scope.entries.size}</p>;
  }
  try {
    await act(async () => root.render(<ChatStatusScope><Publisher /></ChatStatusScope>));
    expect(host.textContent).toBe("1");
  } finally { await act(async () => root.unmount()); }
});

function NestedStatusDetail() {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return <><input aria-label="Retained detail" /><button ref={anchor} onClick={() => setOpen(true)}>Open nested detail</button>
    <AnchoredPopover open={open} anchor={anchor}><div role="dialog" aria-label="Nested detail">Exact target</div></AnchoredPopover></>;
}

test("closing the strip hides nested popovers while retaining its editor", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<ChatStatusScope><ChatStatusStrip /><ChatStatusContent label="Details"><NestedStatusDetail /></ChatStatusContent></ChatStatusScope>));
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Chat status"]')!;
    await act(async () => trigger.click());
    const field = document.querySelector<HTMLInputElement>('input[aria-label="Retained detail"]')!;
    field.value = "Unsubmitted change";
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Open nested detail")!.click());
    expect(document.querySelector('[role="dialog"][aria-label="Nested detail"]')).not.toBeNull();
    await act(async () => trigger.click());
    expect(document.querySelector('[role="dialog"][aria-label="Nested detail"]')).toBeNull();
    expect(document.querySelector('input[aria-label="Retained detail"]')).toBeNull();
    await act(async () => trigger.click());
    expect(document.querySelector('input[aria-label="Retained detail"]')).toBe(field);
    expect(field.value).toBe("Unsubmitted change");
  } finally { await act(async () => root.unmount()); host.remove(); }
});

test("sign-in appears directly over the mounted editor independently of other recovery", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const render = (signIn: boolean) => root.render(<RecoveryScope>
    <ChatComposerSurface view={{ kind: "none" }}><textarea aria-label="Message draft" /></ChatComposerSurface>
    <RecoveryNotice cause="connection" severity="red" title="Connection failed" needsAttention />
    {signIn && <RecoveryNotice cause="auth" severity="yellow" title="Sign in" needsAttention presentation="card"
      body={<section aria-label="Sign-in card"><input aria-label="Sign-in code" /><button>Cancel</button></section>} />}
  </RecoveryScope>);
  try {
    await act(async () => render(false));
    const draft = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message draft"]')!;
    draft.value = "Keep this draft";
    await act(async () => render(true));
    const code = host.querySelector<HTMLInputElement>('input[aria-label="Sign-in code"]')!;
    expect(code).not.toBeNull();
    expect(draft.parentElement?.hasAttribute("inert")).toBe(true);
    expect(draft.parentElement?.style.visibility).toBe("hidden");
    expect(draft.parentElement?.getAttribute("aria-hidden")).toBe("true");
    expect(host.querySelector('button[aria-expanded="true"]')).toBeNull();
    code.value = "Partial code";
    await act(async () => render(true));
    expect(host.querySelector('input[aria-label="Sign-in code"]')).toBe(code);
    expect(code.value).toBe("Partial code");
    code.focus();
    await act(async () => render(false));
    expect(host.querySelector('input[aria-label="Sign-in code"]')).toBeNull();
    expect(host.querySelector('textarea[aria-label="Message draft"]')).toBe(draft);
    expect(draft.value).toBe("Keep this draft");
    expect(draft.parentElement?.hasAttribute("inert")).toBe(false);
    expect(draft.parentElement?.style.visibility).toBe("");
    expect(document.activeElement).not.toBe(draft);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

test("the sign-in card owns its auth reason while unrelated billing errors retain the strip marker", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const render = (billing: boolean) => root.render(<ChatStatusScope>
    <ChatComposerSurface view={{ kind: "none" }}><textarea aria-label="Saved draft" /></ChatComposerSurface>
    <ChatStatusContent signIn signInCard attention label="Sign in to continue"><section aria-label="Auth card"><input aria-label="Auth code" /></section></ChatStatusContent>
    {billing && <ChatStatusContent attention label="Billing decision"><p>Choose the account billing mode.</p></ChatStatusContent>}
  </ChatStatusScope>);
  try {
    await act(async () => render(false));
    const trigger = host.querySelector<HTMLButtonElement>('[aria-label="Chat status"]')!;
    expect(trigger.getAttribute("aria-disabled")).toBe("true");
    expect(trigger.tabIndex).toBe(-1);
    const code = host.querySelector<HTMLInputElement>('[aria-label="Auth code"]')!;
    expect(code).not.toBeNull();
    await act(async () => render(true));
    expect(host.querySelector('[aria-label="Auth code"]')).toBe(code);
    expect(trigger.getAttribute("aria-label")).toContain("Billing decision");
    expect(trigger.getAttribute("aria-label")).not.toContain("Sign in to continue");
    await act(async () => trigger.click());
    const panel = document.querySelector('[role="dialog"][aria-label="Chat status"]')!;
    expect(panel.textContent).toContain("Choose the account billing mode.");
    expect(panel.textContent).not.toContain("Sign in to continue");
  } finally { await act(async () => root.unmount()); host.remove(); }
});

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
    expect([...host.querySelectorAll('[role="status"]')].some(node => node.textContent === working.srText)).toBe(true);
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

test("working read-only and Concierge chats retain the strip without enabling input", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const candidate = projectChatTurnTail({
    activity: { kind: "working", phase: "work", label: "Working", genericWork: true, active: true },
    surfaceReady: true, rows: [], runtimeState: { state: "loaded", active_turn_started_at_ms: 1_000 },
  });
  const view = stabilizeChatTurnTail(null, candidate, 161_000).shown!;
  expect(view).not.toBeNull();
  const tabs: Pick<Tab, "role_profile" | "neighbor_authority" | "locked">[] = [
    { role_profile: "curator" },
    { neighbor_authority: { uid: "owner", friendship_id: "fixture", root_tab_id: null } },
  ];
  try {
    for (const tab of tabs) {
      await act(async () => root.render(<RecoveryScope><ChatTurnTailViewProvider view={view}>
        <ChatComposerSurface view={{ kind: "none" }} tab={tab}><span>Management remains read-only</span></ChatComposerSurface>
      </ChatTurnTailViewProvider></RecoveryScope>));
      expect(host.textContent).toContain(view.text);
      expect(host.querySelector('button[aria-label="Chat status"]')).not.toBeNull();
      expect(host.querySelector("textarea")).toBeNull();
      expect(host.textContent).toContain(tab.role_profile === "curator" ? "Curator round, read-only" : "Management remains read-only");
    }
  } finally { await act(async () => root.unmount()); host.remove(); }
});

test("a failed input announces attention explicitly while an automatic recovery with an action stays quiet", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const render = (failed: boolean) => root.render(<RecoveryScope>
    <ChatStatusStrip />
    {failed ? <InputWriteFailureLine onDismiss={() => {}} /> : <RecoveryNotice needsAttention={false}
      cause="automatic" severity="yellow" title="Automatic recovery" primary={{ label: "Optional check", run: () => {} }} />}
  </RecoveryScope>);
  try {
    await act(async () => render(false));
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Chat status"]')!;
    expect(trigger).not.toBeNull();
    await act(async () => render(true));
    expect(host.querySelector("button")).toBe(trigger);
    expect(trigger.getAttribute("aria-label")).toContain("Terminal input failed");
    expect([...host.querySelectorAll('[role="status"]')].some(node => node.textContent?.includes("Terminal input failed"))).toBe(true);
    expect(host.querySelector('[data-testid="input-write-failure"]')).toBeNull();
    await act(async () => trigger.click());
    expect(document.querySelector('[data-testid="input-write-failure"]')?.textContent).toContain("Check the connection before sending again.");
  } finally { await act(async () => root.unmount()); host.remove(); }
});
