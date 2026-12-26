import "./ChatComposer.composition.harness";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { frontendSignals } from "../../lib/frontendUpdate/appState";
import { DraftPersistence } from "../../lib/frontendUpdate/draftPersistence";
import { TransportError } from "../../lib/transportClient";
import { DraftPersistenceContext } from "../../lib/usePersistentDraft";
import { createMuxStateStore } from "../../store/multiplexer/selectorStore";
import { MuxStateStoreContext } from "../../store/multiplexer/context";
import type { ExtendedState } from "../../store/multiplexer/tree";
import type { PromptElicitation, Tab } from "../../lib/types";
import { ChatComposer } from "./ChatComposer";
import { QuestionElicitationDock, type RespondPrompt } from "./QuestionElicitationDock";

type Questions = Extract<PromptElicitation, { mode: "questions" }>;
const color: Questions = { mode: "questions", message: "Which color?", questions: [
  { id: "q", header: "Color", question: "Which color?", options: [{ label: "Red" }, { label: "Blue" }] }] };
const two: Questions = { ...color, questions: [...color.questions, { id: "r", header: "Size", question: "Which size?", options: [{ label: "S" }] }] };

let cleanup: (() => Promise<void>) | null = null;
let refuseSend = false;
afterEach(async () => { await cleanup?.(); cleanup = null; refuseSend = false; });

const flush = () => act(async () => { await new Promise<void>((resolve) => setImmediate(resolve)); });

async function mount(elicitation: Questions, onRespond: RespondPrompt, attachments: string[] = []) {
  const sent: string[] = [];
  const written: string[] = [];
  const persistence = new DraftPersistence({ read: async () => new Map(), write: async (_scope, value) => { written.push(value ?? ""); } });
  frontendSignals.hydrate({ activeWorkspaceId: null, activeTabId: null, drafts: {}, scroll: {} });
  __setInvokeForTest((async (command: string, args?: Record<string, unknown>) => {
    if (command === "chat_send_text") {
      sent.push(String((args?.request as { text?: string } | undefined)?.text ?? args?.text));
      if (refuseSend) throw new Error("runtime_auth_refused: access_temporary: Couldn't check the account.");
      return { send_id: "sent", tab_id: "tab-q", state: "delivered", ledger_id: "ledger", sequence: 1, retained_from: 0 };
    }
    return command.endsWith("_list") || command === "list_agent_providers" ? [] : {};
  }) as never);
  __setListenForTest((async () => () => {}) as never);
  const tab = { id: "tab-q", pty_id: null, tab_type: "Terminal", title: "Q", cwd: "/w", agent_type: null } as unknown as Tab;
  const state = { workspaces: [], tabs: { [tab.id]: tab }, teams: [], active_workspace_id: null, focused_tab_id: tab.id,
    notifications: [], tabStatuses: {}, toasts: [], activeTabIds: {}, generation: 1, pendingCloses: [] } as unknown as ExtendedState;
  const store = createMuxStateStore(() => state);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  let close = () => {};
  let refresh = () => {};
  function Harness() {
    const [open, setOpen] = useState(true);
    const [, setVersion] = useState(0);
    close = () => setOpen(false);
    refresh = () => setVersion((now) => now + 1);
    return <MuxStateStoreContext.Provider value={store}><DraftPersistenceContext.Provider value={persistence}>
      <ChatComposer tabId={tab.id} tabProvider={null} pendingPrompt={null} attachments={[...attachments]} addAttachments={() => {}} removeAttachment={() => {}}
        clearAttachments={() => {}} handlePasteEvent={() => {}} onWillSendMessage={() => {}} addOptimistic={() => "o"} updateOptimistic={() => {}}
        observeChatSendStatus={() => {}} showComposerError={() => {}}
        promptDock={open ? <QuestionElicitationDock elicitation={elicitation} tabId={tab.id} active onRespond={onRespond} /> : null} />
    </DraftPersistenceContext.Provider></MuxStateStoreContext.Provider>;
  }
  await act(async () => root.render(<Harness />));
  await flush();
  cleanup = async () => {
    await act(async () => root.unmount());
    host.remove();
    __setInvokeForTest(null);
    __setListenForTest(null);
  };
  const el = host.querySelector<HTMLTextAreaElement>('[data-testid="chat-composer"]')!;
  const write = (text: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  /** True when the digit was taken as an answer instead of text. */
  const press = async (digit: string, init: KeyboardEventInit = {}, on: HTMLElement = el) => {
    const event = new KeyboardEvent("keydown", { key: digit, code: `Digit${digit}`, bubbles: true, cancelable: true, ...init });
    await act(async () => { on.dispatchEvent(event); });
    return event.defaultPrevented;
  };
  const type = async (text: string) => {
    await write(text);
    await act(async () => { el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true })); });
    await flush();
  };
  return { el, host, sent, written, type,write, press, close: () => act(async () => close()), rerender: async () => refresh() };
}

it("sends typed text as the answer to the open question, and as a message once it closed", async () => {
  const answers: string[] = [];
  const chat = await mount(color, async (value) => { answers.push(value); });
  await chat.type("Green");
  expect(answers).toEqual([JSON.stringify({ action: "answer", answers: { q: "Green" } })]);
  expect(chat.el.value).toBe("");
  expect(chat.sent).toEqual([]);
  await chat.close();
  await chat.type("One more thing");
  expect(answers).toHaveLength(1);
  expect(chat.sent).toEqual(["One more thing"]);
});

it("turns text that lost the race into an ordinary message", async () => {
  const chat = await mount(color, async () => { throw new TransportError(409, "/", JSON.stringify({ ok: false, reason: "stale_prompt" })); });
  await chat.type("Green");
  expect(chat.sent).toEqual(["Green"]);
  expect(chat.el.value).toBe("");
});

it("returns the text to the composer when the answer could not be sent", async () => {
  const chat = await mount(color, async () => { throw new Error("offline"); });
  await chat.type("Green");
  expect(chat.el.value).toBe("Green");
  expect(chat.sent).toEqual([]);
});

const key: Questions = { mode: "questions", message: "Which key?", questions: [
  { id: "k", header: "Key", question: "Which key?", options: [], secret: true }] };
const recalled = async (chat: Awaited<ReturnType<typeof mount>>) => {
  await act(async () => { chat.el.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", code: "ArrowUp", bubbles: true, cancelable: true })); });
  return chat.el.value;
};

it("moves a secret typed in the composer to the hidden field and never into history", async () => {
  const answers: string[] = [];
  const chat = await mount(key, async (value) => { answers.push(value); });
  await chat.type("hunter2");
  expect(chat.el.value).toBe("");
  expect(answers).toEqual([]);
  expect(chat.sent).toEqual([]);
  const hidden = chat.host.querySelector<HTMLInputElement>('input[type="password"]')!;
  expect(hidden.value).toBe("hunter2");
  expect(chat.host.textContent).not.toContain("hunter2");
  expect(await recalled(chat)).not.toBe("hunter2");
});

it("does not recall a taken question answer on ArrowUp, and still returns a refused answer", async () => {
  const refused = await mount(color, async () => { throw new Error("offline"); });
  await refused.type("Teal");
  await act(async () => { refused.el.setSelectionRange(0, 0); });
  expect(refused.el.value).toBe("Teal");
  await cleanup?.();
  const chat = await mount(color, async () => {});
  await chat.type("Green");
  expect(await recalled(chat)).toBe("");
});

it("keeps both texts when an answer comes back while the person types on", async () => {
  let fail = (_error: Error) => {};
  const chat = await mount(color, () => new Promise((_resolve, reject) => { fail = reject; }));
  await chat.type("Green");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(chat.el, "and more");
    chat.el.dispatchEvent(new Event("input", { bubbles: true }));
    fail(new Error("offline"));
  });
  await flush();
  expect(chat.el.value).toBe("Green\nand more");
});

it("keeps typed text in the first open question until every question has an answer", async () => {
  const answers: string[] = [];
  const chat = await mount(two, async (value) => { answers.push(value); });
  await chat.type("Green");
  expect(answers).toEqual([]);
  expect(chat.host.querySelector('[aria-label="Question"]')?.textContent).toContain("Green");
  await chat.type("");
  expect(answers).toEqual([]);
  await chat.type("XL");
  expect(answers).toEqual([]);
  await chat.type("");
  expect(answers).toEqual([JSON.stringify({ action: "answer", answers: { q: "Green", r: "XL" } })]);
});

it("adds typed text as one more choice and waits for the person to send", async () => {
  const answers: string[] = [];
  const sizes: Questions = { ...color, questions: [{ id: "s", header: "Sizes", question: "Which sizes?", multiSelect: true, options: [{ label: "S" }, { label: "M" }] }] };
  const chat = await mount(sizes, async (value) => { answers.push(value); });
  await chat.type("2");
  await chat.type("XL");
  expect(answers).toEqual([]);
  await chat.type("");
  expect(answers).toEqual([JSON.stringify({ action: "answer", answers: { s: ["M", "XL"] } })]);
});

it("never answers by a key in the composer, and a lone number picks its option only with Enter", async () => {
  const answers: string[] = [];
  const chat = await mount(color, async (value) => { answers.push(value); });
  expect(await chat.press("2")).toBe(false);
  expect(answers).toEqual([]);
  await chat.type("2");
  expect(answers).toEqual([JSON.stringify({ action: "answer", answers: { q: "Blue" } })]);
  await cleanup?.();
  const free = await mount(color, async (value) => { answers.push(value); });
  await free.type("100ms");
  expect(answers[1]).toBe(JSON.stringify({ action: "answer", answers: { q: "100ms" } }));
});

it("answers by the typed digit while the focus is on the card, not while composing, repeating or on another key", async () => {
  const answers: string[] = [];
  const chat = await mount(color, async (value) => { answers.push(value); });
  const card = chat.host.querySelector<HTMLElement>('[aria-label="Question"] button')!;
  expect(await chat.press("2", { code: "Digit2", key: "é" }, card)).toBe(false);
  expect(await chat.press("2", { repeat: true }, card)).toBe(false);
  expect(await chat.press("2", { isComposing: true }, card)).toBe(false);
  expect(await chat.press("2", { keyCode: 229 }, card)).toBe(false);
  expect(answers).toEqual([]);
  expect(await chat.press("2", {}, card)).toBe(true);
  expect(answers).toEqual([JSON.stringify({ action: "answer", answers: { q: "Blue" } })]);
});

it("never writes what is typed to disk while a secret question is open, nor what is left of it afterwards", async () => {
  const chat = await mount(key, async () => {});
  await chat.write("hunter2");
  await chat.close();
  await chat.write("hunter2 and more");
  await flush();
  expect(chat.written.join("|")).not.toContain("hunter2");
  expect(JSON.stringify(frontendSignals.checkpointView().drafts)).not.toContain("hunter2");
  expect(chat.el.value).toBe("hunter2 and more");
  await chat.write("");
  await chat.write("an ordinary draft");
  await flush();
  expect(chat.written).toContain("an ordinary draft");
});

it("never sends text as a message while a secret question is open, whatever is attached", async () => {
  const answers: string[] = [];
  const chat = await mount(key, async (value) => { answers.push(value); }, ["/w/a.txt"]);
  await chat.type("hunter2");
  expect(chat.sent).toEqual([]);
  expect(answers).toEqual([]);
  expect(chat.el.value).toBe("hunter2");
  expect(chat.host.querySelector('[aria-label="Question"] [role="alert"]')?.textContent).toContain("hidden field");
});

it("offers to skip only where the agent takes a question back", async () => {
  const answers: string[] = [];
  const skip = (chat: Awaited<ReturnType<typeof mount>>) => [...chat.host.querySelectorAll("button")].find((item) => item.textContent === "Skip");
  expect(skip(await mount(color, async () => {}))).toBeUndefined();
  await cleanup?.();
  const chat = await mount({ ...color, canSkip: true }, async (value) => { answers.push(value); });
  await act(async () => skip(chat)!.click());
  expect(answers).toEqual([JSON.stringify({ action: "cancel" })]);
});

it("sends a message with a file its normal way and says that the question is still open", async () => {
  const answers: string[] = [];
  const chat = await mount(color, async (value) => { answers.push(value); }, ["/w/a.txt"]);
  await chat.type("See this file");
  expect(answers).toEqual([]);
  expect(chat.host.querySelector('[aria-label="Question"] [role="status"]')?.textContent).toContain("still open");
});

it("gives a message the account refuses back and does not call it sent", async () => {
  refuseSend = true;
  const chat = await mount(color, async () => {}, ["/opaque/file.txt"]);
  await chat.type("Look at this");
  expect(chat.sent).toHaveLength(1);
  expect(chat.el.value).toBe("Look at this");
  expect(chat.host.querySelector('[aria-label="Question"] [role="status"]')).toBeNull();
});

it("gives late text back when files for another message are waiting", async () => {
  const files: string[] = [];
  const chat = await mount(color, async () => {
    files.push("/opaque/returned.png");
    await chat.rerender();
    throw new TransportError(409, "/", JSON.stringify({ ok: false, reason: "stale_prompt" }));
  }, files);
  await chat.type("Green");
  expect(chat.sent).toEqual([]);
  expect(chat.el.value).toBe("Green");
});
