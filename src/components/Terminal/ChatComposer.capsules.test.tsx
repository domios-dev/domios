import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { DOMIOS_TEXT_MIME, formatAttachmentMarker, type NormalizedChatMessage } from "@codeterm/chat-core";
import { ChatBlockHostProvider, LocalArtifactScope, MessageBubble, type ChatBlockHost, type ChatMentionValue } from "@codeterm/chat-ui";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { createMuxStateStore } from "../../store/multiplexer/selectorStore";
import { MuxStateStoreContext } from "../../store/multiplexer/context";
import type { ExtendedState } from "../../store/multiplexer/tree";
import { ChatComposer } from "./ChatComposer";
import { composerDraftPersistence } from "../../lib/frontendUpdate/draftPersistence";

vi.mock("../../lib/frontendUpdate/draftStorage", () => ({
  createDraftStorage: () => ({ read: async () => new Map<string, string>(), write: async () => {} }),
}));
import { capsuleToken } from "./composerCapsules";
import type { InlineAttachmentSink } from "./useComposerCapsules";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SHOT_1 = String.raw`C:\Users\dev\AppData\Local\Temp\codeterm-chat\a1-pasted-image-1.png`;
const SHOT_2 = String.raw`C:\Users\dev\AppData\Local\Temp\codeterm-chat\b2-pasted-image-2.png`;
const stored = vi.hoisted(() => ({
  path: String.raw`C:\Users\dev\AppData\Local\Temp\codeterm-chat\c3-pasted-text.txt`,
  pending: null as Promise<void> | null,
  blobs: [] as { name: string; text: Promise<string> }[],
}));
const TEXT_FILE = stored.path;

vi.mock("./voice/audio", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./voice/audio")>()),
  storeBlob: async (blob: Blob, name: string) => {
    stored.blobs.push({ name, text: blob.text() });
    await stored.pending;
    return stored.path;
  },
}));

const muxState = (tabId: string): ExtendedState => ({
  workspaces: [], tabs: { [tabId]: { id: tabId, pty_id: null, tab_type: "Terminal", title: "Composer", cwd: null } }, teams: [], active_workspace_id: null, focused_tab_id: null, notifications: [],
  tabStatuses: {}, toasts: [], activeTabIds: {}, generation: 1, pendingCloses: [],
});

interface Call { command: string; args: Record<string, unknown> }
let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(async () => {
  await act(async () => root?.unmount()); root = null; host?.remove(); host = null;
  __setInvokeForTest(null); __setListenForTest(null);
  stored.pending = null; vi.restoreAllMocks();
  try { window.localStorage.clear(); } catch { /* storage may be unavailable */ }
});

async function renderComposer(tabId: string, mentions?: ChatBlockHost["mentions"]) {
  const calls: Call[] = [];
  __setInvokeForTest((async (command: string, args: Record<string, unknown> = {}) => {
    calls.push({ command, args });
    if (command === "delayed_send_list") return [];
    if (command === "chat_send_text") return { send_id: "s", tab_id: tabId, state: "written", error: null, ledger_id: "l", sequence: 1, retained_from: 1 };
    return {};
  }) as never);
  __setListenForTest((async () => () => {}) as never);
  const sink = createRef<InlineAttachmentSink | null>() as { current: InlineAttachmentSink | null };
  const handlePasteEvent = vi.fn();
  host = document.createElement("div"); document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(<ChatBlockHostProvider value={{ mentions }}><MuxStateStoreContext.Provider value={createMuxStateStore(() => muxState(tabId))}>
    <ChatComposer tabId={tabId} tabProvider={null} pendingPrompt={null} attachments={[]} addAttachments={() => {}}
      removeAttachment={() => {}} clearAttachments={() => {}} handlePasteEvent={handlePasteEvent} onWillSendMessage={() => {}}
      addOptimistic={() => "optimistic"} updateOptimistic={() => {}} observeChatSendStatus={() => {}} showComposerError={() => {}}
      inlineAttachmentSink={sink} />
  </MuxStateStoreContext.Provider></ChatBlockHostProvider>));
  const textarea = host.querySelector<HTMLTextAreaElement>('[data-testid="chat-composer"]')!;
  return { textarea, sink, calls, handlePasteEvent };
}

async function setValue(el: HTMLTextAreaElement, value: string, caret = value.length) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, value);
    el.setSelectionRange(caret, caret);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function key(el: HTMLTextAreaElement, code: string) {
  await act(async () => { el.dispatchEvent(new KeyboardEvent("keydown", { key: code, code, bubbles: true, cancelable: true })); });
}

async function paste(el: HTMLTextAreaElement, data: string | Record<string, string>) {
  const flavours = typeof data === "string" ? { "text/plain": data } : data;
  const event = Object.assign(new Event("paste", { bubbles: true, cancelable: true }), {
    clipboardData: { items: [], getData: (type: string) => flavours[type] ?? "" },
  });
  await act(async () => { el.dispatchEvent(event); });
  await act(async () => { await Promise.resolve(); });
  await act(async () => { await Promise.resolve(); });
  return event;
}

async function copyFrom(target: Element, type: "copy" | "cut" = "copy") {
  const written: Record<string, string> = {};
  const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
    clipboardData: { setData: (format: string, value: string) => { written[format] = value; } },
  });
  await act(async () => { target.dispatchEvent(event); });
  return { written, prevented: event.defaultPrevented };
}

async function sendAndRead(textarea: HTMLTextAreaElement, calls: Call[]) {
  await key(textarea, "Enter");
  await act(async () => { await Promise.resolve(); });
  return calls.filter((call) => call.command === "chat_send_text").map((call) => call.args.text);
}

const mirror = () => document.querySelector('[data-testid="composer-capsule-mirror"]');

const taskMarker = '<domios id="task_c3c9hm" plan="pl_7lsisa" type="task" />';
function taskReferences() {
  let value: ChatMentionValue | null = { kind: "task", id: "task_c3c9hm", title: "COD-42 Fix drafts", planId: "pl_7lsisa", targetId: "task_c3c9hm" };
  const listeners = new Set<() => void>();
  const read = vi.fn(() => value);
  return {
    host: { binding: { read, subscribe: (changed: () => void) => { listeners.add(changed); return () => { listeners.delete(changed); }; }, refresh: () => {} }, open: vi.fn() },
    read,
    update(next: ChatMentionValue | null) { value = next; listeners.forEach(changed => changed()); },
  };
}

it("pastes a task amid text as an atomic draft reference and sends its exact marker once", async () => {
  const refs = taskReferences();
  const { textarea, calls } = await renderComposer("draft-task", refs.host);
  await setValue(textarea, "Before  after", 7);
  await paste(textarea, `see ${taskMarker} now`);
  expect(textarea.value).toBe("Before see @COD-42 Fix drafts now after");
  const chip = host!.querySelector('[data-testid="chat-task-link"]');
  expect(chip?.getAttribute("data-target-id")).toBe("task_c3c9hm");
  expect(chip?.getAttribute("data-plan-id")).toBe("pl_7lsisa");
  expect(refs.read).toHaveBeenCalledWith('["draft-task","task","task_c3c9hm"]');
  textarea.setSelectionRange(11, 11);
  await key(textarea, "ArrowRight");
  expect(textarea.selectionStart).toBe(29);
  await key(textarea, "ArrowLeft");
  expect(textarea.selectionStart).toBe(11);
  textarea.setSelectionRange(13, 16);
  const copied = await copyFrom(textarea);
  expect(copied.written[DOMIOS_TEXT_MIME]).toBe(taskMarker);
  textarea.setSelectionRange(11, 11);
  await key(textarea, "Delete");
  expect(textarea.value).toBe("Before see  now after");
  await paste(textarea, copied.written[DOMIOS_TEXT_MIME]);
  expect(await sendAndRead(textarea, calls)).toEqual([`Before see ${taskMarker} now after`]);
  expect(textarea.value).toBe("");
});

it("keeps selection and surrounding edits usable as task resolution loads, succeeds and disappears", async () => {
  const refs = taskReferences();
  refs.update({ kind: "task", id: "task_c3c9hm", title: "task_c3c9hm", state: "loading" });
  const { textarea, calls } = await renderComposer("loading-task", refs.host);
  await paste(textarea, `Before ${taskMarker} after`);
  expect(host!.querySelector('[data-ref-kind="task"]')?.getAttribute("data-ref-state")).toBe("loading");
  textarea.setSelectionRange(textarea.value.length - 6, textarea.value.length);
  await act(async () => refs.update({ kind: "task", id: "task_c3c9hm", title: "COD-42 Fix drafts", planId: "pl_7lsisa", targetId: "task_c3c9hm" }));
  expect(textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)).toBe(" after");
  expect(textarea.value).toBe("Before @COD-42 Fix drafts after");
  await act(async () => refs.update(null));
  expect(host!.querySelector('[data-ref-kind="task"]')?.getAttribute("data-ref-state")).toBe("missing");
  expect(textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)).toBe(" after");
  await setValue(textarea, textarea.value.replace(" after", " later"));
  expect(await sendAndRead(textarea, calls)).toEqual([`Before ${taskMarker} later`]);
});

it("projects a completed typed task marker and leaves the caret after the token", async () => {
  const refs = taskReferences();
  const { textarea, calls } = await renderComposer("typed-task", refs.host);
  await setValue(textarea, `Before ${taskMarker.slice(0, -1)}`);
  expect(host!.querySelector('[data-ref-kind="task"]')).toBeNull();
  await setValue(textarea, `Before ${taskMarker}`);
  expect(textarea.value).toBe("Before @COD-42 Fix drafts");
  expect(textarea.selectionStart).toBe(textarea.value.length);
  expect(await sendAndRead(textarea, calls)).toEqual([`Before ${taskMarker}`]);
});
function expectImageWithoutOrdinal() {
  const visible = (mirror()?.textContent ?? "").replace(/[⁠⁨⁩  \s]/g, "");
  expect(visible).toContain("image");
  expect(visible).not.toMatch(/\d/);
}

it("inserts dropped images as numbered capsules at the caret and sends tags with absolute paths", async () => {
  const { textarea, sink, calls } = await renderComposer("capsule-insert");
  await setValue(textarea, "look  here", 5);
  await act(async () => sink.current?.([{ path: SHOT_1, kind: "image" }, { path: SHOT_2, kind: "image" }]));
  expect(textarea.value).toBe(`look ${capsuleToken("image1")} ${capsuleToken("image2")} here`);
  expectImageWithoutOrdinal();
  expect(await sendAndRead(textarea, calls)).toEqual([
    `look ${formatAttachmentMarker(SHOT_1, "image", "image1")} ${formatAttachmentMarker(SHOT_2, "image", "image2")} here`,
  ]);
  expect(textarea.value).toBe("");
});

it("removes a whole capsule with Backspace and brings it back when the text is restored", async () => {
  const { textarea, sink, calls } = await renderComposer("capsule-backspace");
  await setValue(textarea, "see ");
  await act(async () => sink.current?.([{ path: SHOT_1, kind: "image" }]));
  const withCapsule = textarea.value;
  textarea.setSelectionRange(withCapsule.trimEnd().length, withCapsule.trimEnd().length);
  await key(textarea, "Backspace");
  expect(textarea.value).toBe("see  ");
  expect(mirror()).toBeNull();
  await setValue(textarea, withCapsule);
  expectImageWithoutOrdinal();
  expect(await sendAndRead(textarea, calls)).toEqual([`see ${formatAttachmentMarker(SHOT_1, "image", "image1")}`]);
});

it("removes a whole capsule on touch virtual-keyboard beforeinput deletion and extends selection with Shift+Arrow", async () => {
  const { textarea, sink } = await renderComposer("capsule-touch-delete");
  await setValue(textarea, "see ");
  await act(async () => sink.current?.([{ path: SHOT_1, kind: "image" }]));
  const tokenEnd = textarea.value.trimEnd().length;
  textarea.setSelectionRange(tokenEnd, tokenEnd);
  await act(async () => {
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", code: "ArrowLeft", shiftKey: true, bubbles: true, cancelable: true }));
  });
  expect(textarea.selectionStart).toBe(4);
  expect(textarea.selectionEnd).toBe(tokenEnd);

  textarea.setSelectionRange(tokenEnd, tokenEnd);
  await act(async () => {
    textarea.dispatchEvent(new InputEvent("beforeinput", { inputType: "deleteContentBackward", bubbles: true, cancelable: true }));
  });
  expect(textarea.value).toBe("see  ");
  expect(mirror()).toBeNull();
});

it("deletes the whole capsule on beforeinput when the caret is inside a capsule or selection is partial", async () => {
  const { textarea, sink } = await renderComposer("capsule-beforeinput-interior");
  await setValue(textarea, "abc");
  await act(async () => sink.current?.([{ path: SHOT_1, kind: "image" }]));
  const withCapsule = textarea.value;
  // Caret inside the first half of the capsule: must remove the capsule, not the space or "c" before it.
  const capsuleStart = 4;
  textarea.setSelectionRange(capsuleStart + 2, capsuleStart + 2);
  await act(async () => {
    textarea.dispatchEvent(new InputEvent("beforeinput", { inputType: "deleteContentBackward", bubbles: true, cancelable: true }));
  });
  expect(textarea.value).toBe("abc  ");
  expect(mirror()).toBeNull();

  // Partial selection spanning "c " into the capsule: must widen and remove both prefix and whole capsule.
  await setValue(textarea, withCapsule);
  textarea.setSelectionRange(2, capsuleStart + 3);
  await act(async () => {
    textarea.dispatchEvent(new InputEvent("beforeinput", { inputType: "deleteContentBackward", bubbles: true, cancelable: true }));
  });
  expect(textarea.value).toBe("ab ");
  expect(mirror()).toBeNull();
});

it("ignores capsule beforeinput while composing, for composition input types, and on readOnly editors", async () => {
  const { textarea, sink } = await renderComposer("capsule-beforeinput-composing");
  await setValue(textarea, "see ");
  await act(async () => sink.current?.([{ path: SHOT_1, kind: "image" }]));
  const withCapsule = textarea.value;
  const tokenEnd = withCapsule.trimEnd().length;

  textarea.setSelectionRange(tokenEnd, tokenEnd);
  const composingEvent = new InputEvent("beforeinput", { inputType: "deleteContentBackward", isComposing: true, bubbles: true, cancelable: true });
  await act(async () => { textarea.dispatchEvent(composingEvent); });
  expect(composingEvent.defaultPrevented).toBe(false);
  expect(textarea.value).toBe(withCapsule);

  const compTypeEvent = new InputEvent("beforeinput", { inputType: "deleteByComposition", bubbles: true, cancelable: true });
  await act(async () => { textarea.dispatchEvent(compTypeEvent); });
  expect(compTypeEvent.defaultPrevented).toBe(false);
  expect(textarea.value).toBe(withCapsule);

  await act(async () => { textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })); });
  const duringIme = new InputEvent("beforeinput", { inputType: "deleteContentBackward", bubbles: true, cancelable: true });
  await act(async () => { textarea.dispatchEvent(duringIme); });
  expect(duringIme.defaultPrevented).toBe(false);
  expect(textarea.value).toBe(withCapsule);
  await act(async () => { textarea.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })); });

  textarea.readOnly = true;
  const readOnlyEvent = new InputEvent("beforeinput", { inputType: "deleteContentBackward", bubbles: true, cancelable: true });
  await act(async () => { textarea.dispatchEvent(readOnlyEvent); });
  expect(readOnlyEvent.defaultPrevented).toBe(false);
  expect(textarea.value).toBe(withCapsule);
});

it("returns focus and the image-chip caret to the compact editor on close", async () => {
  const originalScrollHeight = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "scrollHeight");
  Object.defineProperty(HTMLTextAreaElement.prototype, "scrollHeight", { configurable: true, get: () => 260 });
  try {
    const { textarea: initialTextarea, sink } = await renderComposer("capsule-expanded-toggle");
    await setValue(initialTextarea, "see ");
    await act(async () => sink.current?.([{ path: SHOT_1, kind: "image" }]));

    const expandButton = document.querySelector<HTMLButtonElement>('button[aria-label="Expand message editor"]')!;
    expect(expandButton).not.toBeNull();
    await act(async () => { expandButton.click(); });

    const expandedTextarea = document.querySelector<HTMLTextAreaElement>('[data-testid="chat-composer"]')!;
    expect(expandedTextarea).not.toBe(initialTextarea);
    const expandedEnd = expandedTextarea.value.trimEnd().length;
    expandedTextarea.setSelectionRange(expandedEnd, expandedEnd);
    await act(async () => {
      expandedTextarea.dispatchEvent(new InputEvent("beforeinput", { inputType: "deleteContentBackward", bubbles: true, cancelable: true }));
    });
    expect(expandedTextarea.value).toBe("see  ");

    await act(async () => sink.current?.([{ path: SHOT_2, kind: "image" }]));
    const chipEnd = expandedTextarea.value.trimEnd().length;
    expandedTextarea.setSelectionRange(chipEnd, chipEnd);
    const closeButton = document.querySelector<HTMLButtonElement>('button[aria-label="Close expanded editor"]')!;
    expect(closeButton).not.toBeNull();
    await act(async () => { closeButton.focus(); closeButton.click(); });

    const collapsedTextarea = document.querySelector<HTMLTextAreaElement>('[data-testid="chat-composer"]')!;
    expect(collapsedTextarea).not.toBe(expandedTextarea);
    expect(document.activeElement).toBe(collapsedTextarea);
    expect(collapsedTextarea.selectionStart).toBe(chipEnd);
    expect(collapsedTextarea.selectionEnd).toBe(chipEnd);
    await act(async () => {
      collapsedTextarea.dispatchEvent(new InputEvent("beforeinput", { inputType: "deleteContentBackward", bubbles: true, cancelable: true }));
    });
    expect(collapsedTextarea.value).toBe("see  ");
  } finally {
    if (originalScrollHeight) Object.defineProperty(HTMLTextAreaElement.prototype, "scrollHeight", originalScrollHeight);
    else Reflect.deleteProperty(HTMLTextAreaElement.prototype, "scrollHeight");
  }
});

it("saves a long paste to a file and inserts a text capsule the agent reads by path", async () => {
  const { textarea, calls, handlePasteEvent } = await renderComposer("capsule-long-paste");
  const long = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n");
  const event = await paste(textarea, long);
  expect(event.defaultPrevented).toBe(true);
  expect(handlePasteEvent).not.toHaveBeenCalled();
  const [saved] = stored.blobs.splice(0);
  expect(saved.name).toMatch(/^pasted-text-\d+\.txt$/);
  expect(await saved.text).toBe(long);
  expect(textarea.value).toBe(`${capsuleToken("text1 · 50 lines")} `);
  expect(await sendAndRead(textarea, calls)).toEqual([formatAttachmentMarker(TEXT_FILE, "text", "text1 · 50 lines")]);
});

it("keeps a short paste as ordinary text", async () => {
  const { textarea, handlePasteEvent } = await renderComposer("capsule-short-paste");
  const event = await paste(textarea, "just a few words");
  expect(event.defaultPrevented).toBe(false);
  expect(handlePasteEvent).toHaveBeenCalledTimes(1);
});

it("restores copied image tags as inline file references", async () => {
  const { textarea, calls } = await renderComposer("capsule-paste-tags");
  await paste(textarea, `again ${formatAttachmentMarker(SHOT_2, "image", "image1")}`);
  expect(textarea.value).toBe("again @b2-pasted-image-2.png ");
  expect(await sendAndRead(textarea, calls)).toEqual([`again ${formatAttachmentMarker(SHOT_2, "image", "image1")}`]);
});

it("restores a draft with its capsules after the composer remounts", async () => {
  const first = await renderComposer("capsule-draft");
  await setValue(first.textarea, "keep ");
  await act(async () => first.sink.current?.([{ path: SHOT_1, kind: "image" }]));
  const draft = first.textarea.value;
  await act(async () => root?.unmount()); root = null; host?.remove(); host = null;

  const second = await renderComposer("capsule-draft");
  expect(second.textarea.value).toBe(draft);
  expectImageWithoutOrdinal();
  expect(await sendAndRead(second.textarea, second.calls)).toEqual([`keep ${formatAttachmentMarker(SHOT_1, "image", "image1")}`]);
});

it("leaves an old plain draft untouched", async () => {
  composerDraftPersistence.edit("tab-session-chat:capsule-old", "an older draft");
  const { textarea, calls } = await renderComposer("capsule-old");
  expect(textarea.value).toBe("an older draft");
  expect(mirror()).toBeNull();
  expect(await sendAndRead(textarea, calls)).toEqual(["an older draft"]);
});

it("copying a composer selection with capsules writes their tags in the plain and Domios flavours", async () => {
  const { textarea, sink } = await renderComposer("capsule-copy");
  await setValue(textarea, "see ");
  await act(async () => sink.current?.([{ path: SHOT_1, kind: "image" }]));
  textarea.setSelectionRange(0, textarea.value.length);
  const tagged = `see ${formatAttachmentMarker(SHOT_1, "image", "image1")}`;
  const { written, prevented } = await copyFrom(textarea);
  expect(prevented).toBe(true);
  expect(written["text/plain"].trimEnd()).toBe(tagged);
  expect(written[DOMIOS_TEXT_MIME]).toBe(written["text/plain"]);
});

it("a selection copied from a sent bubble pastes back as inline capsules", async () => {
  const sent = `inspect ${formatAttachmentMarker("/tmp/first-selection.txt", "text", "text2")} and ${formatAttachmentMarker(TEXT_FILE, "text", "text1 · 702 lines")} please`;
  const bubbleHost = document.createElement("div");
  document.body.append(bubbleHost);
  const bubbleRoot = createRoot(bubbleHost);
  const message: NormalizedChatMessage = { id: "u1", type: "user", content: sent };
  await act(async () => bubbleRoot.render(<LocalArtifactScope tabId="owner"><MessageBubble message={message} /></LocalArtifactScope>));
  const text = bubbleHost.querySelector('[data-testid="chat-inline-attachment-text"]')!;
  const range = document.createRange();
  range.selectNodeContents(text);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  const { written } = await copyFrom(text);
  window.getSelection()!.removeAllRanges();
  await act(async () => bubbleRoot.unmount());
  bubbleHost.remove();
  expect(written["text/plain"]).toBe("inspect text and text · 702 lines please");

  const { textarea, calls } = await renderComposer("capsule-bubble-paste");
  await paste(textarea, written);
  expect(textarea.value).toBe(`inspect ${capsuleToken("text2")} and ${capsuleToken("text1 · 702 lines")} please`);
  expect(await sendAndRead(textarea, calls)).toEqual([sent]);
});

it("typing after a chip appends normally over an inert mirror", async () => {
  const { textarea, sink } = await renderComposer("capsule-typing");
  await setValue(textarea, "see ");
  await act(async () => sink.current?.([{ path: SHOT_1, kind: "image" }]));
  await setValue(textarea, `${textarea.value}вот тут`);
  expect(textarea.value).toBe(`see ${capsuleToken("image1")} вот тут`);
  expect(mirror()?.textContent).toBe(textarea.value);
  expect(mirror()?.getAttribute("aria-hidden")).not.toBeNull();
  expect(mirror()?.querySelectorAll("button, a, input, [tabindex]")).toHaveLength(0);
});

it("keeps both mirrors and the caret on the same draft through multiline image drops", async () => {
  const { textarea, sink, calls } = await renderComposer("capsule-mixed");
  const first = "Русский и English wrap together";
  const second = "Before Keyboard after the line break";
  await setValue(textarea, `${first}\n${second}\n`, first.length + 1);
  await act(async () => textarea.dispatchEvent(new CustomEvent("domios-insert-tab-mention", {
    detail: { id: "capsule-mixed" },
  })));
  await act(async () => sink.current!([
    { path: "/src/report.md", kind: "file" },
    { path: "/skills/review/SKILL.md", kind: "file", label: "$review" },
  ]));
  textarea.setSelectionRange(first.length + 1, first.length + 1);
  await act(async () => sink.current!([{ path: SHOT_1, kind: "image" }, { path: SHOT_2, kind: "image" }]));
  textarea.setSelectionRange(first.length, first.length);
  await act(async () => sink.current!([{ path: "/images/three.png", kind: "image" }]));
  const midWord = textarea.value.indexOf("Keyboard") + 3;
  textarea.setSelectionRange(midWord, midWord);
  await act(async () => sink.current!([{ path: "/images/four.png", kind: "image" }]));

  const expected = `${first} ${capsuleToken("image3")}\n${capsuleToken("image1")} ${capsuleToken("image2")} @Composer ${capsuleToken("report.md")} ${capsuleToken("$review")} Before Key ${capsuleToken("image4")} board after the line break\n`;
  const highlight = host!.querySelector('[data-testid="composer-mention-highlight"]');
  expect(textarea.value).toBe(expected);
  expect(textarea.selectionStart).toBe(expected.indexOf("board"));
  expect(textarea.selectionEnd).toBe(textarea.selectionStart);
  expect(mirror()?.textContent).toBe(expected + " ");
  expect(highlight?.textContent).toBe(expected + " ");
  expect(highlight?.querySelector("span")?.textContent).toBe("@Composer");
  expect([...mirror()!.querySelectorAll("[data-capsule-start]")].map(element => element.getAttribute("title"))).toEqual([
    "/images/three.png", SHOT_1, SHOT_2, "/src/report.md", "/skills/review/SKILL.md", "/images/four.png",
  ]);
  expect(calls.some(call => call.command === "chat_send_text")).toBe(false);
});

it("keeps a deferred paste in its receiving composer after switching to another mounted tab", async () => {
  const first = await renderComposer("paste-owner");
  const firstRoot = root!;
  const firstHost = host!;
  const second = await renderComposer("paste-other");
  let resolve!: () => void;
  stored.pending = new Promise<void>(done => { resolve = done; });
  try {
    first.textarea.focus();
    await paste(first.textarea, Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n"));
    firstHost.hidden = true;
    second.textarea.focus();
    vi.spyOn(first.textarea, "focus").mockImplementation(() => {});
    const edit = vi.fn((_command: string, _show?: boolean, text?: string) => {
      const target = document.activeElement as HTMLTextAreaElement;
      target.setRangeText(text ?? "", target.selectionStart, target.selectionEnd, "end");
      target.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    });
    Object.defineProperty(document, "execCommand", { configurable: true, value: edit });
    await act(async () => resolve());
    expect(document.activeElement).toBe(second.textarea);
    expect(second.textarea.value).toBe("");
    expect(first.textarea.value).toBe(`${capsuleToken("text1 · 50 lines")} `);
    expect(edit).not.toHaveBeenCalled();
    firstHost.hidden = false;
    expect(await sendAndRead(first.textarea, second.calls)).toEqual([formatAttachmentMarker(TEXT_FILE, "text", "text1 · 50 lines")]);
    expect(second.calls.filter(call => call.command === "chat_send_text").map(call => call.args.tabId)).toEqual(["paste-owner"]);
  } finally {
    Reflect.deleteProperty(document, "execCommand");
    await act(async () => firstRoot.unmount()); firstHost.remove();
  }
});
