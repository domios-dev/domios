import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { ChatBlockActivityProvider } from "../../../packages/chat-ui/src/blocks/liveBinding";
import { ComposerQueueTray, useQueuePresentation } from "./ComposerQueueTray";
import { applyQueuedSendEdit, composerSendFeedback, type QueuedSendItem } from "./composerQueueModel";
import type { ChatSendStatus } from "./chatSendStatus";
import { ChatStatusScope } from "./ChatStatusScope";
import { ChatStatusStrip } from "./ChatStatusStrip";

const change = vi.hoisted(() => vi.fn());
vi.mock("./chatSendStatus", () => ({ changeComposerSendQueue: change }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const item: QueuedSendItem = { sendId: "send", correlationId: "original-token", version: 2, preview: "Original [image]" };
const held: ChatSendStatus = { send_id: "send", tab_id: "tab", correlationId: item.correlationId,
  ledger_id: "ledger", sequence: 1, retained_from: 1, error: null, state: "held" };

test("the held-limit queue offers an explicit Send now even when only reports are waiting", async () => {
  change.mockReset().mockResolvedValue({ outcome: "released" });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<ComposerQueueTray tabId="tab" items={[]} editable limitUntil={Date.UTC(2026, 11, 28, 2, 23)} />));
    expect(host.querySelector('[role="status"]')?.textContent).toContain("Waiting for limit reset");
    const sendNow = [...host.querySelectorAll("button")].find(button => button.textContent === "Send now")!;
    await act(async () => sendNow.click());
    expect(change).toHaveBeenCalledExactlyOnceWith("tab", { action: "send_now", until: Date.UTC(2026, 11, 28, 2, 23) });
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("queue feedback counts editable items and shows sending from actual admissions or handoffs", () => {
  const queue = { items: [item], claimed: [], edits: [] };
  const local = { id: "local", content: "opaque", sentAtMs: 1, correlationId: item.correlationId };
  expect(composerSendFeedback([local], [], { ...queue, items: [] })).toEqual({ sending: true, items: [], unsettled: true });
  expect(composerSendFeedback([], [held], queue)).toEqual({ sending: false, items: [item], unsettled: true });
  expect(composerSendFeedback([], [held], { ...queue, items: [], claimed: ["send"] })).toEqual({ sending: true, items: [], unsettled: true });
  expect(composerSendFeedback([], [{ ...held, state: "written" }], queue)).toEqual({ sending: true, items: [], unsettled: true });
  for (const state of ["submit_unconfirmed", "delivered"] as const) {
    expect(composerSendFeedback([], [{ ...held, state }], queue)).toEqual({ sending: false, items: [], unsettled: false });
  }
  const addition = { ...item, appended: "\n\nnew line" };
  const revised = applyQueuedSendEdit({ ...local, status: held }, addition);
  expect(revised.content).toBe("opaque\n\nnew line");
  expect(applyQueuedSendEdit(revised, addition)).toBe(revised);
  expect(applyQueuedSendEdit({ ...local, status: { ...held, send_id: "other" } }, addition).content).toBe("opaque");
});

test("the tray submits the observed version and surfaces a refused claim race", async () => {
  change.mockResolvedValue({ outcome: "unavailable" });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const queueHeader = document.createElement("div");
  document.body.append(queueHeader);
  try {
    await act(async () => root.render(<ComposerQueueTray tabId="tab" items={[item]} editable />));
    const trigger = host.querySelector("button")!;
    expect(trigger.textContent).toBe("Queued · 1");
    await act(async () => trigger.click());
    const dialog = document.querySelector('[role="dialog"][aria-label="Queued messages"]')!;
    const append = dialog.querySelector<HTMLButtonElement>('button[aria-label="Append to queued message 1"]')!;
    await act(async () => append.click());
    const editor = dialog.querySelector("textarea")!;
    expect(document.activeElement).toBe(editor);
    const value = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      value.call(editor, "a detail");
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    const key = { sendId: item.sendId, correlationId: item.correlationId, version: item.version };
    expect(change).toHaveBeenLastCalledWith("tab", { ...key, action: "append", text: "a detail" });
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/left the editable queue or changed/);
    await act(async () => root.render(<ComposerQueueTray tabId="tab" items={[item]} editable target={queueHeader} />));
    expect(queueHeader.querySelector('[role="alert"]')?.textContent).toMatch(/left the editable queue or changed/);
    expect(document.querySelector('[aria-label="Queued messages"] textarea')).toBe(editor);
    expect(editor.value).toBe("a detail");
    await act(async () => dialog.querySelector<HTMLButtonElement>('button[aria-label="Cancel queued message 1"]')!.click());
    expect(change).toHaveBeenLastCalledWith("tab", { ...key, action: "cancel" });
    await act(async () => queueHeader.querySelector<HTMLButtonElement>('button[aria-label="Queued · 1"]')!.click());
    expect(document.querySelector('[aria-label="Queued messages"]')).toBeNull();
    expect(queueHeader.querySelector('[role="alert"]')?.textContent).toMatch(/left the editable queue or changed/);
    await act(async () => root.render(<ComposerQueueTray tabId="tab" items={[]} editable />));
    expect(document.querySelector('[aria-label="Queued messages"]')).toBeNull();
    expect(host.textContent).not.toContain("Sending…");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    queueHeader.remove();
  }
});


test("switching chats removes queue actions and restores the unsaved addition on return", async () => {
  change.mockClear();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const view = (active: boolean) => <ChatBlockActivityProvider active={active}>
    <ComposerQueueTray tabId="chat-a" items={[item]} editable />
  </ChatBlockActivityProvider>;
  try {
    await act(async () => root.render(view(true)));
    await act(async () => host.querySelector<HTMLButtonElement>("button")!.click());
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Append to queued message 1"]')!.click());
    const editor = document.querySelector("textarea")!;
    const value = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      value.call(editor, "unsaved addition");
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => root.render(view(false)));
    expect(document.querySelector('[aria-label="Queued messages"]')).toBeNull();
    expect(document.querySelector('[aria-label="Cancel queued message 1"]')).toBeNull();
    expect(host.querySelector<HTMLButtonElement>("button")!.disabled).toBe(true);
    await act(async () => host.querySelector<HTMLButtonElement>("button")!.click());
    expect(change).not.toHaveBeenCalled();
    await act(async () => root.render(view(true)));
    expect(document.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("unsaved addition");
    expect(document.activeElement).toBe(document.querySelector("textarea"));
    expect(change).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("the queue slot keeps a read-only count when no composer controls mount", async () => {
  function LockedComposerQueue() {
    const presentation = useQueuePresentation(3);
    return presentation.slot;
  }
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<LockedComposerQueue />));
    expect(host.querySelector('[role="status"]')?.textContent).toBe("Queued · 3");
    expect(host.querySelector("button")).toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});

test("the shared status popover retains a queue addition and refuses its stale version", async () => {
  change.mockReset().mockResolvedValue({ outcome: "unavailable" });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const render = (version: number) => root.render(<ChatStatusScope>
    <ChatStatusStrip />
    <ComposerQueueTray tabId="chat-a" items={[{ ...item, version }]} editable />
  </ChatStatusScope>);
  try {
    await act(async () => render(2));
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Chat status"]')!;
    expect(document.querySelector('[aria-label="Append to queued message 1"]')).toBeNull();
    await act(async () => trigger.click());
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Append to queued message 1"]')!.click());
    const editor = document.querySelector<HTMLTextAreaElement>("textarea")!;
    const value = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      value.call(editor, "unsaved addition");
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => editor.dispatchEvent(new KeyboardEvent("keydown", { code: "Escape", bubbles: true })));
    expect(document.activeElement).toBe(trigger);
    expect(document.querySelector("textarea")).toBeNull();
    await act(async () => trigger.click());
    expect(document.querySelector("textarea")).toBe(editor);
    expect(editor.value).toBe("unsaved addition");
    const submit = document.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await act(async () => submit.click());
    expect(change).toHaveBeenLastCalledWith("chat-a", { sendId: item.sendId, correlationId: item.correlationId, version: 2, action: "append", text: "unsaved addition" });
    expect(document.querySelector('[role="alert"]')?.textContent).toMatch(/left the editable queue or changed/);
    await act(async () => render(3));
    expect(submit.disabled).toBe(true);
    await act(async () => submit.click());
    expect(change).toHaveBeenCalledOnce();
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Cancel queued message 1"]')!.click());
    expect(change).toHaveBeenLastCalledWith("chat-a", { sendId: item.sendId, correlationId: item.correlationId, version: 3, action: "cancel" });
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
