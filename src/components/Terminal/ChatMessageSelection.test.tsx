import { act, useMemo, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DOMIOS_TEXT_MIME, formatAttachmentMarker, materializeToolEvent, type NormalizedChatMessage } from "@codeterm/chat-core";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { isMac } from "../../lib/keybindings";
import { createMuxStateStore } from "../../store/multiplexer/selectorStore";
import { MuxStateStoreContext } from "../../store/multiplexer/context";
import type { ExtendedState } from "../../store/multiplexer/tree";
import { ChatComposer } from "./ChatComposer";
import { RichMarkdown } from "@codeterm/chat-ui";
import { ChatMessageRow } from "./ChatMessageRow";
import { capsuleSpans } from "./composerCapsules";
import { composerInsertionStore } from "./composerInsertion";
import { composerReplyStore } from "./composerReply";
import { MessageSelectionBar } from "./MessageSelectionBar";
import { useChatMessageSelection, type SelectableRow } from "./useChatMessageSelection";
import { UndeliveredHistory, undeliveredHistoryEntries } from "./UndeliveredHistory";
import type { ChatTranscriptRowContext } from "./ChatTranscriptRow";
import type { DeliverySend } from "./chatDeliveryModel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const stored = vi.hoisted(() => ({ blobs: [] as { name: string; text: Promise<string> }[] }));
vi.mock("./voice/audio", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./voice/audio")>()),
  storeBlob: async (blob: Blob, name: string) => {
    stored.blobs.push({ name, text: blob.text() });
    return `/tmp/ct/${stored.blobs.length}-${name}`;
  },
}));

const IMAGE = formatAttachmentMarker("/tmp/shot.png", "image", "image1");
const message = (id: string, type: NormalizedChatMessage["type"], content: string, extra: Partial<NormalizedChatMessage> = {}): NormalizedChatMessage => ({ id, type, content, ...extra });
const asRow = (msg: NormalizedChatMessage): SelectableRow => {
  const event = materializeToolEvent(msg);
  return { msg, item: event ? { kind: "tool", event } : { kind: "message", message: msg } };
};
const ROWS: SelectableRow[] = [
  asRow(message("u1", "user", `fix ${IMAGE} please`)),
  asRow(message("a1", "assistant", "Done **now**.")),
  asRow(message("t1", "tool_call", "", { toolName: "Bash", toolKind: "command", toolInput: { command: "ls" }, toolResult: "a.ts\n" })),
  asRow(message("a2", "assistant", "plain reply")),
];

// The composer's tab is the user-selected active tab, so its mount takes focus as on a real tab switch.
const muxState = (tabId: string): ExtendedState => ({
  workspaces: [{ id: "ws-1", name: "Workspace", tabs: [tabId], active_tab_id: tabId, cwd: null }],
  tabs: { [tabId]: { id: tabId, pty_id: null, tab_type: "Terminal", title: "Composer", cwd: null } }, teams: [], active_workspace_id: "ws-1", focused_tab_id: tabId, notifications: [],
  tabStatuses: {}, toasts: [], activeTabIds: { "ws-1": tabId }, generation: 1, pendingCloses: [], selectionOrigin: "user", selectionSeq: 1,
});

function Harness({ tabId, rows, onCopyError, history = [] }: { tabId: string; rows: SelectableRow[]; onCopyError: (message: string) => void; history?: readonly DeliverySend[] }) {
  const surfaceRef = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const entries = useMemo(() => expanded ? undeliveredHistoryEntries(history) : [], [expanded, history]);
  const indexed = useMemo(() => [...rows, ...entries.map(value => value.entry)], [rows, entries]);
  const selection = useChatMessageSelection({ tabId, rows: indexed, agent: "Fermi", surfaceRef, onCopyError });
  const noop = () => {};
  const context: ChatTranscriptRowContext = {
    tabId, promptAnswers: false, answeredInteractiveIds: new Set(), agentName: "Fermi", handlers: selection.rowHandlers,
    onContentLayout: noop, resolveTabName: () => undefined, resolvePeerName: () => undefined,
    onOpenPlan: noop, resolvePlanRef: () => ({ title: "", planTitle: "", state: "loading", rawLabel: "", fullRef: "" }),
    onRerunShellCommand: noop, onStopReminder: noop, onOpenJobs: noop, onFocusTab: noop,
    onJumpToMessage: noop, onAnswerAsk: noop, deleteSend: deleteOutcome, retrySend: noop, forkFrom: noop, revertTo: noop,
  };
  return (
    <div ref={surfaceRef} role="log" onKeyDown={selection.onKeyDown}>
      {rows.map(({ msg }, index) => (
        <ChatMessageRow key={msg.id} msg={msg} ariaLabel={msg.id}
          selected={selection.selected.has(msg.id)}
          joinNext={selection.selected.has(rows[index + 1]?.msg.id ?? "")}
          selecting={selection.active}
          cursor={selection.cursor ? selection.cursor === msg.id : index === rows.length - 1}
          handlers={selection.rowHandlers}>
          {msg.type === "assistant" ? <RichMarkdown text={msg.content} /> : <p>{msg.content}</p>}
        </ChatMessageRow>
      ))}
      {history.length > 0 && <UndeliveredHistory sends={history} context={context} expanded={expanded}
        onToggle={() => setExpanded(value => !value)} entries={entries} selecting={selection.active} />}
      <MessageSelectionBar count={selection.count} onCopy={selection.copySelection} onQuote={selection.quoteSelection} onAsk={selection.askSelection} onClear={selection.clear} />
    </div>
  );
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let clipboard: Record<string, string>[] = [];
let calls: { command: string; args: Record<string, unknown> }[] = [];
let execCommandDescriptor: PropertyDescriptor | undefined;
const copyError = vi.fn();
const deleteOutcome = vi.fn();

function resetSharedState() {
  __setInvokeForTest(null); __setListenForTest(null);
  composerInsertionStore.clear(); composerReplyStore.clear(); stored.blobs.length = 0;
  document.getSelection()?.removeAllRanges();
  window.localStorage.clear(); window.sessionStorage.clear();
}

beforeEach(() => {
  vi.useRealTimers();
  resetSharedState();
  clipboard = [];
  copyError.mockClear();
  calls = [];
  execCommandDescriptor = Object.getOwnPropertyDescriptor(document, "execCommand");
  document.execCommand = vi.fn((command: string) => {
    if (command !== "copy") return false;
    const written: Record<string, string> = {};
    const event = Object.assign(new Event("copy", { bubbles: true, cancelable: true }), {
      clipboardData: { setData: (format: string, value: string) => { written[format] = value; } },
    });
    document.dispatchEvent(event);
    clipboard.push(written);
    return true;
  }) as typeof document.execCommand;
});

afterEach(async () => {
  await act(async () => root?.unmount()); root = null; host?.remove(); host = null;
  resetSharedState();
  vi.restoreAllMocks();
  if (execCommandDescriptor) Object.defineProperty(document, "execCommand", execCommandDescriptor);
  else Reflect.deleteProperty(document, "execCommand");
});

async function render(tabId: string, rows = ROWS, history?: readonly DeliverySend[]) {
  __setInvokeForTest((async (command: string, args: Record<string, unknown> = {}) => {
    calls.push({ command, args });
    return command === "delayed_send_list" ? [] : {};
  }) as never);
  __setListenForTest((async () => () => {}) as never);
  host = document.createElement("div"); document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(<MuxStateStoreContext.Provider value={createMuxStateStore(() => muxState(tabId))}>
    <Harness tabId={tabId} rows={rows} onCopyError={copyError} history={history} />
    <ChatComposer tabId={tabId} tabProvider={null} pendingPrompt={null} attachments={[]} addAttachments={() => {}}
      removeAttachment={() => {}} clearAttachments={() => {}} handlePasteEvent={() => {}} onWillSendMessage={() => {}}
      addOptimistic={() => "optimistic"} updateOptimistic={() => {}} observeChatSendStatus={() => {}} showComposerError={() => {}} />
  </MuxStateStoreContext.Provider>));
  // The composer's mount focus must finish before a row takes focus.
  await vi.waitFor(() => expect(document.activeElement).toBe(composer()));
}

const row = (id: string) => host!.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!;
const dot = (id: string) => row(id).querySelector<HTMLButtonElement>('button[aria-label^="Message actions"], [data-message-menu-trigger]');
// The menu portals to the document; it belongs to the row whose dot is expanded.
const menu = (id: string) => { const trigger = dot(id); return trigger?.getAttribute("aria-expanded") === "true" ? document.getElementById(trigger.getAttribute("aria-controls") ?? "") ?? document.querySelector<HTMLElement>('[role="menu"][aria-label="Message actions"]') : null; };
const item = (id: string, label: string) => [...(menu(id)?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])].find(button => (button.getAttribute("aria-label") ?? button.textContent?.trim()) === label) ?? null;
const barButton = (text: string) => Array.from(host!.querySelectorAll<HTMLButtonElement>('[role="toolbar"][aria-label="Selected messages"] button')).find((button) => button.textContent === text)!;
const bar = () => host!.querySelector('[role="toolbar"][aria-label="Selected messages"]');
const composer = () => host!.querySelector<HTMLTextAreaElement>('[data-testid="chat-composer"]')!;
const capsules = () => capsuleSpans(composer().value).map((span) => span.label);
const replyBlock = () => host!.querySelector<HTMLElement>('[data-testid="reply-quote"]');
const sends = () => calls.filter(({ command }) => /send|write_pty|submit/i.test(command) && command !== "delayed_send_list");
const settle = () => act(async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve(); });

async function hover(id: string) {
  await act(async () => row(id).focus());
  return vi.waitFor(() => {
    const trigger = dot(id);
    expect(trigger).not.toBeNull();
    return trigger!;
  });
}
async function openMenu(id: string) {
  const trigger = await hover(id);
  await act(async () => trigger.focus());
  if (trigger.getAttribute("aria-expanded") !== "true") await act(async () => trigger.click());
  await vi.waitFor(() => expect(menu(id)).not.toBeNull());
}
async function keyOn(target: Element, code: string, shiftKey = false, key = code, altKey = false, repeat = false) {
  const event = new KeyboardEvent("keydown", { code, key, shiftKey, altKey, repeat, bubbles: true, cancelable: true });
  await act(async () => { target.dispatchEvent(event); });
  return event;
}
async function key(code: string, shiftKey = false, altKey = false) { return keyOn(document.activeElement ?? document.body, code, shiftKey, code, altKey); }
async function copyChord(target: Element) {
  const event = new KeyboardEvent("keydown", {
    code: "KeyC", key: "Unidentified", ctrlKey: !isMac, metaKey: isMac, bubbles: true, cancelable: true,
  });
  await act(async () => { target.dispatchEvent(event); });
  return event.defaultPrevented;
}
function mouse(target: Element, type: string, init: MouseEventInit = {}) {
  return target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init }));
}
async function shiftClick(id: string) {
  await act(async () => {
    const text = row(id).querySelector("p")!;
    mouse(text, "mousedown", { shiftKey: true });
    mouse(document.body, "mouseup", { shiftKey: true });
    mouse(text, "click", { shiftKey: true });
  });
}
async function typeInComposer(text: string) {
  await act(async () => {
    const el = composer();
    el.focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(el, text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("keeps one stationary marker before hover and hides actions while selecting", async () => {
  await render("dot-tab");
  const marker = dot("a1");
  expect(marker).not.toBeNull();
  await hover("a1");
  expect(dot("a1")).toBe(marker);
  expect(dot("a1")?.getAttribute("aria-expanded")).toBe("false");
  expect(dot("a1")?.closest("[data-message-gutter]")).not.toBeNull();
  expect(dot("u1")).not.toBeNull();
  expect(menu("a1")).toBeNull();
  await shiftClick("t1");
  expect(dot("a1")).toBeNull();
});

it("places the action in the right gutter for every message kind", async () => {
  await render("right-dot-tab");
  for (const id of ["u1", "a1", "t1"]) {
    await hover(id);
    expect(dot(id)?.closest("[data-message-gutter]")?.getAttribute("data-side")).toBe("end");
    expect(row(id).querySelectorAll('button[aria-label^="Message actions"], [data-message-menu-trigger]')).toHaveLength(1);
  }
});

it("shows beads only in block mode and connects a selected range", async () => {
  await render("bead-tab");
  expect(host!.querySelector(".ct-msg-bead")).toBeNull();
  await shiftClick("u1");
  expect(host!.querySelectorAll(".ct-msg-bead")).toHaveLength(4);
  expect(row("u1").querySelector(".ct-msg-bead")?.getAttribute("data-selected")).toBe("true");
  expect(row("a1").querySelector(".ct-msg-bead")?.hasAttribute("data-selected")).toBe(false);
  await shiftClick("a2");
  expect(host!.querySelectorAll(".ct-msg-thread")).toHaveLength(3);
  expect(host!.querySelectorAll(".ct-msg-bead[data-selected]")).toHaveLength(4);
  await act(async () => { mouse(row("t1").querySelector('[data-side="end"]')!, "mousedown"); mouse(document.body, "mouseup"); });
  expect(row("t1").querySelector(".ct-msg-bead")?.hasAttribute("data-selected")).toBe(false);
  expect(host!.querySelectorAll(".ct-msg-thread")).toHaveLength(1);
});

it("reaches the dot by Tab from its row and opens the menu with Enter, Esc closes it", async () => {
  await render("keys-menu-tab");
  const trigger = await hover("a2");
  const focusable = row("a2").querySelector<HTMLElement>('button, a[href], input, textarea, [tabindex="0"]');
  expect(focusable).toBe(trigger);
  await keyOn(trigger, "Enter");
  await vi.waitFor(() => expect(menu("a2")).not.toBeNull());
  expect(document.activeElement).toBe(item("a2", "Reply"));
  await key("ArrowDown");
  expect(document.activeElement).toBe(item("a2", "Copy"));
  await key("Escape");
  expect(menu("a2")).toBeNull();
  expect(document.activeElement).toBe(dot("a2"));
  expect(bar()).toBeNull();
});

it("copies a message as it really is from the menu, once", async () => {
  await render("copy-tab");
  await openMenu("u1");
  expect(item("u1", "Copy as Markdown")).not.toBeNull();
  await act(async () => item("u1", "Copy")!.click());
  expect(document.execCommand).toHaveBeenCalledTimes(1);
  expect(clipboard).toEqual([{ "text/plain": "fix image please", [DOMIOS_TEXT_MIME]: `fix ${IMAGE} please` }]);
  expect(item("u1", "Copied")).not.toBeNull();
});

it("offers Copy as Markdown only where the rendered text differs, and copies the exact source", async () => {
  await render("md-tab");
  await openMenu("a2");
  expect(item("a2", "Copy as Markdown")).toBeNull();
  await openMenu("a1");
  await act(async () => item("a1", "Copy as Markdown")!.click());
  expect(clipboard).toEqual([{ "text/plain": "Done **now**.", [DOMIOS_TEXT_MIME]: "Done **now**." }]);
});

it("copies a tool row as its command and output", async () => {
  await render("tool-tab");
  await openMenu("t1");
  await act(async () => item("t1", "Copy")!.click());
  expect(clipboard[0]["text/plain"]).toBe("$ ls\na.ts");
});

it("the menu offers Reply first before Copy and no separate Quote or Ask about this item", async () => {
  await render("ask-tab");
  await openMenu("a1");
  expect(item("a1", "Quote into composer")).toBeFalsy();
  expect(item("a1", "Ask about this")).toBeFalsy();
  expect(item("a1", "Reply")).toBeTruthy();
  const labels = Array.from(menu("a1")!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).map((node) => node.getAttribute("aria-label"));
  expect(labels.indexOf("Reply")).toBe(0);
  expect(labels.indexOf("Copy")).toBe(1);
});

it("Select enters block selection with that message", async () => {
  await render("select-item-tab");
  await openMenu("a1");
  await act(async () => item("a1", "Select")!.click());
  expect(bar()?.textContent).toContain("1 message");
  expect(row("a1").dataset.selected).toBe("true");
  const selectedPart = row("a1").querySelector<HTMLElement>('[data-message-part-id][data-selected="true"]');
  expect(selectedPart).not.toBeNull();
  expect(document.activeElement).toBe(selectedPart);
});

it("Quote docks one reply block above the composer input, replaces it, and never inserts a capsule", async () => {
  await render("quote-tab");
  await openMenu("a1");
  await act(async () => item("a1", "Reply")!.click());
  await settle();
  expect(menu("a1")).toBeNull();
  expect(replyBlock()?.getAttribute("aria-label")).toBe("Replying to Fermi");
  expect(replyBlock()?.textContent).toContain("Done now.");
  expect(composer().value).toBe("");
  expect(await stored.blobs[0].text).toBe("Fermi:\n> Done **now**.");
  await openMenu("a2");
  await act(async () => item("a2", "Reply")!.click());
  await settle();
  expect(host!.querySelectorAll('[data-testid="reply-quote"]')).toHaveLength(1);
  expect(replyBlock()?.textContent).toContain("plain reply");
  await act(async () => replyBlock()!.querySelector<HTMLButtonElement>('button[aria-label="Remove quote"]')!.click());
  expect(replyBlock()).toBeNull();
  expect(sends()).toEqual([]);
});

it("Esc in an empty composer removes the reply block", async () => {
  await render("quote-esc-tab");
  await openMenu("a1");
  await act(async () => item("a1", "Reply")!.click());
  await settle();
  await act(async () => composer().focus());
  await keyOn(composer(), "Escape");
  expect(replyBlock()).toBeNull();
});

it("sends the reply once as its quote attachment ahead of the text, then clears it", async () => {
  await render("quote-send-tab");
  await openMenu("a1");
  await act(async () => item("a1", "Reply")!.click());
  await settle();
  await typeInComposer("why?");
  await keyOn(composer(), "Enter", false, "Enter");
  await settle();
  const sent = sends();
  expect(sent).toHaveLength(1);
  const text = String(sent[0].args.text);
  expect(text).toBe(`${formatAttachmentMarker("/tmp/ct/1-quote-fermi.md", "quote", "Fermi", { ref: "a1", excerpt: "Done now." })}\nwhy?`);
  expect(text.match(/kind="quote"/g)).toHaveLength(1);
  expect(replyBlock()).toBeNull();
});

it("shows a human tool quote and sends its unchanged full content and marker", async () => {
  await render("tool-quote-send-tab");
  await openMenu("t1");
  await act(async () => item("t1", "Reply")!.click());
  await settle();
  expect(replyBlock()?.getAttribute("aria-label")).toBe("Replying to Command");
  expect(replyBlock()?.textContent).toContain("ls");
  expect(await stored.blobs[0].text).toBe("Tool · Bash:\n> $ ls\n> a.ts");
  await typeInComposer("why?");
  await keyOn(composer(), "Enter", false, "Enter");
  await settle();
  expect(String(sends()[0].args.text)).toBe(`${formatAttachmentMarker("/tmp/ct/1-quote-bash.md", "quote", "Bash", { ref: "t1", excerpt: "$ ls a.ts" })}\nwhy?`);
});

it("selects with Shift+click, copies in order with role headings, and asks about the selection as one quote", async () => {
  await render("select-tab");
  await shiftClick("a1");
  await shiftClick("t1");
  expect(bar()?.textContent).toContain("2 messages");
  expect(row("a1").dataset.joinNext).toBe("true");
  await act(async () => barButton("Copy").click());
  expect(clipboard).toEqual([{
    "text/plain": "Fermi\nDone now.\n\nTool · Bash\n$ ls\na.ts",
    [DOMIOS_TEXT_MIME]: "### Fermi\n\nDone **now**.\n\n### Tool · Bash\n\n$ ls\na.ts",
  }]);
  await act(async () => barButton("Ask about these").click());
  await settle();
  expect(replyBlock()?.getAttribute("aria-label")).toBe("Replying to 2 messages");
  expect(capsules()).toEqual([]);
  expect(bar()).toBeNull();
  expect(sends()).toEqual([]);
});

it("copies selected messages in transcript order and exits selection mode on the copy shortcut", async () => {
  await render("shortcut-copy");
  await act(async () => composer().focus());
  await shiftClick("t1");
  await shiftClick("a1");
  expect(bar()?.textContent).toContain("2 messages");
  expect(document.activeElement).toBe(row("t1"));

  expect(await copyChord(row("t1"))).toBe(true);
  expect(clipboard).toEqual([{
    "text/plain": "Fermi\nDone now.\n\nTool · Bash\n$ ls\na.ts",
    [DOMIOS_TEXT_MIME]: "### Fermi\n\nDone **now**.\n\n### Tool · Bash\n\n$ ls\na.ts",
  }]);
  expect(bar()).toBeNull();
});

it("yields the copy shortcut to the composer and to native message text selection", async () => {
  await render("native-copy");
  await shiftClick("a1");
  await shiftClick("t1");
  await typeInComposer("draft text");
  composer().select();

  expect(await copyChord(composer())).toBe(false);
  expect(clipboard).toEqual([]);
  expect(bar()?.textContent).toContain("2 messages");

  await act(async () => {
    row("a1").focus();
    const range = document.createRange();
    range.selectNodeContents(row("a1").querySelector("p")!);
    document.getSelection()?.removeAllRanges();
    document.getSelection()?.addRange(range);
  });

  expect(await copyChord(row("a1"))).toBe(false);
  expect(clipboard).toEqual([]);
  expect(bar()?.textContent).toContain("2 messages");
});

it("keeps the selection and reports the error if the clipboard rejects the copy", async () => {
  await render("failed-copy");
  await act(async () => composer().focus());
  await shiftClick("a1");
  await shiftClick("t1");
  vi.mocked(document.execCommand).mockReturnValue(false);
  const writeText = vi.spyOn(navigator.clipboard, "writeText").mockRejectedValueOnce(new Error("Denied"));

  expect(await copyChord(row("a1"))).toBe(true);
  expect(writeText).toHaveBeenCalledWith("Fermi\nDone now.\n\nTool · Bash\n$ ls\na.ts");
  expect(copyError).toHaveBeenCalledTimes(1);
  expect(bar()?.textContent).toContain("2 messages");
});

it("Quote on a block selection docks one reply for all of it", async () => {
  await render("quote-many-tab");
  await shiftClick("a1");
  await shiftClick("a2");
  await act(async () => barButton("Ask about these").click());
  await settle();
  expect(replyBlock()?.getAttribute("aria-label")).toBe("Replying to 3 messages");
  expect(capsules()).toEqual([]);
  expect(bar()).toBeNull();
});

it("pressing and dragging in the gutter selects whole rows, not text", async () => {
  await render("drag-tab");
  const gutter = row("u1").querySelector("[data-message-gutter]")!;
  let allowed = true;
  await act(async () => { allowed = mouse(gutter, "mousedown", { clientY: 10 }); });
  expect(allowed).toBe(false);
  expect(bar()).toBeNull();
  await act(async () => {
    mouse(row("a1").querySelector("p")!, "mousemove", { clientY: 60 });
    mouse(row("t1").querySelector("p")!, "mousemove", { clientY: 110 });
  });
  expect(bar()?.textContent).toContain("3 messages");
  await act(async () => { mouse(row("a1").querySelector("p")!, "mousemove", { clientY: 60 }); });
  expect(bar()?.textContent).toContain("2 messages");
  await act(async () => { mouse(document.body, "mouseup"); });
  expect(["u1", "a1", "t1", "a2"].map((id) => row(id).dataset.selected === "true")).toEqual([true, true, false, false]);
  expect(document.getSelection()?.toString() ?? "").toBe("");
});

it("in block mode a drag over message text picks rows, and Esc leaves block mode", async () => {
  await render("block-drag-tab");
  await shiftClick("u1");
  let allowed = true;
  await act(async () => { allowed = mouse(row("t1").querySelector("p")!, "mousedown", { clientY: 100 }); });
  expect(allowed).toBe(false);
  await act(async () => {
    mouse(row("a2").querySelector("p")!, "mousemove", { clientY: 150 });
    mouse(document.body, "mouseup");
  });
  expect(bar()?.textContent).toContain("3 messages");
  await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { code: "Escape", key: "Escape", bubbles: true, cancelable: true })); });
  expect(bar()).toBeNull();
  expect(host!.querySelector("[data-selected]")).toBeNull();
});

it("outside block mode a press on message text stays a text selection", async () => {
  await render("text-tab");
  let allowed = false;
  await act(async () => { allowed = mouse(row("a1").querySelector("p")!, "mousedown", { clientY: 60 }); });
  expect(allowed).toBe(true);
  await act(async () => {
    mouse(row("a2").querySelector("p")!, "mousemove", { clientY: 160 });
    mouse(document.body, "mouseup");
  });
  expect(bar()).toBeNull();
});

it("leaves plain arrows native, moves with Alt+arrows, toggles with Space and extends with Shift+arrows", async () => {
  await render("keys-tab");
  expect(row("a2").tabIndex).toBe(0);
  await act(async () => row("a2").focus());
  for (const code of ["ArrowUp", "ArrowDown"]) {
    for (let repeat = 0; repeat < 10; repeat++) {
      expect((await keyOn(row("a2"), code, false, code, false, repeat > 0)).defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(row("a2"));
      expect(row("a2").tabIndex).toBe(0);
    }
  }
  expect((await keyOn(row("a2"), "ArrowUp", false, "Unidentified", true)).defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(row("t1"));
  expect((await key("ArrowDown", false, true)).defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(row("a2").querySelector("[data-message-part-id]"));
  await key("ArrowUp", false, true);
  await key("Space");
  expect(bar()?.textContent).toContain("1 message");
  await key("ArrowUp", true);
  await key("ArrowUp", true);
  expect(bar()?.textContent).toContain("3 messages");
  expect(document.activeElement).toBe(row("u1"));
  await key("ArrowDown", true);
  expect(bar()?.textContent).toContain("2 messages");
  await key("Escape");
  expect(bar()).toBeNull();
});

it("leaves a native text selection alone", async () => {
  await render("native-tab");
  await act(async () => {
    const range = document.createRange();
    range.selectNodeContents(row("a1").querySelector("p")!);
    document.getSelection()?.removeAllRanges();
    document.getSelection()?.addRange(range);
  });
  await shiftClick("a1");
  expect(bar()).toBeNull();
});

it("materializes only the targeted part in the quote file", async () => {
  const source = "First paragraph.\n\nSecond **paragraph**.";
  await render("part-files", [asRow(message("parts", "assistant", source))]);
  await openMenu("parts");
  await act(async () => item("parts", "Reply")!.click());
  expect(replyBlock()?.textContent).toContain("First paragraph.");
  expect(await stored.blobs[0].text).toBe("Fermi:\n> First paragraph.");
  expect(sends()).toEqual([]);
});

it("the closed mixed outcome group removes only settled entries through the existing action", async () => {
  deleteOutcome.mockClear();
  const history: DeliverySend[] = ["failed", "submit_unconfirmed", "held"].map((state, index) => ({
    id: `outcome-${index}`, content: `body ${index}`, sentAtMs: Date.now(),
    status: { tab_id: "remove-group", send_id: `native-${index}`, state: state as "failed" | "submit_unconfirmed" | "held",
      error: state === "failed" ? "launch_degraded_before_write" : null, ledger_id: "ledger", sequence: index + 1, retained_from: 1 },
  }));
  await render("remove-group", [], history);
  const system = { ...history[0], content: "", status: { ...history[0].status!,
    system_send: { content: "retained system body", sent_at_ms: Date.now() } } };
  expect(undeliveredHistoryEntries([system])[0].entry.msg.content).toBe("retained system body");
  const group = host!.querySelector<HTMLElement>('[data-testid="chat-unresolved-sends"]')!;
  await act(async () => group.querySelector<HTMLButtonElement>('button[aria-label="Message actions"]')!.click());
  const remove = [...document.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')].find(button => button.textContent?.includes("Remove all"))!;
  expect(remove).toBeTruthy();
  await act(async () => remove.click());
  expect(deleteOutcome.mock.calls.map(args => args[0])).toEqual(["outcome-0", "outcome-1"]);
});

for (const touch of [false, true]) it(`selects, copies and quotes an expanded unresolved receipt with touch=${touch}`, async () => {
  const history: DeliverySend[] = ["failed", "submit_unconfirmed"].map((state, index) => ({
    id: `local-${index}`, correlationId: `local-${index}`, content: `retained outcome ${index}`, sentAtMs: Date.now(),
    status: { tab_id: "history-selection", send_id: `native-${index}`, state: state as "failed" | "submit_unconfirmed",
      error: null, ledger_id: "ledger", sequence: index + 1, retained_from: 1 },
  }));
  await render("history-selection", [], history);
  await act(async () => host!.querySelector<HTMLElement>('[data-testid="chat-unresolved-sends"] summary[aria-expanded]')!.click());
  if (touch) {
    vi.useFakeTimers();
    const text = row("native-0").querySelector("p, pre")!;
    const pointer = (type: string) => text.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true,
      pointerType: "touch", pointerId: 1, isPrimary: true, clientX: 20, clientY: 20 }));
    await act(async () => { pointer("pointerdown"); });
    await act(async () => vi.advanceTimersByTime(450));
    await act(async () => { pointer("pointerup"); });
    expect(menu("native-0")).not.toBeNull();
    vi.useRealTimers();
  } else await openMenu("native-0");
  await act(async () => item("native-0", "Select")!.click());
  expect(bar()?.textContent).toContain("1 message");
  await act(async () => barButton("Copy").click());
  expect(clipboard[clipboard.length - 1]?.["text/plain"]).toContain("retained outcome 0");
  await act(async () => barButton("Ask about these").click());
  await settle();
  expect(replyBlock()?.textContent).toContain("retained outcome 0");
  expect(sends()).toEqual([]);
});

it("clicking the message gutter moves focus from document.body into the message row", async () => {
  await render("gutter-focus-tab");
  await act(async () => composer().blur());
  expect(document.activeElement).toBe(document.body);
  const gutter = row("a1").querySelector("[data-message-gutter]")!;
  let allowed = true;
  await act(async () => {
    allowed = mouse(gutter, "mousedown", { clientY: 10 });
    mouse(document.body, "mouseup");
  });
  expect(allowed).toBe(false);
  expect(document.activeElement).toBe(row("a1"));
});
