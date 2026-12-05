// Run: npx tsx src/components/Surface/StreamSurfaceView.test.tsx

import { FakeResizeObserver } from "./surfaceDomGlobals.testdata";
import { resetCaptureOwnershipForTest } from "../Terminal/voice/localRecordingCaptureModel";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { connectNoticeToasts, type ToastInput } from "../../lib/notices";
import { copyFromTab } from "../../lib/tabClipboardRegistry";
import { act } from "react";
import { BROWSER_SURFACE_CHROME, BROWSER_SURFACE_TITLE } from "./browserChrome";
import { surfaceControlStore } from "../../lib/surfaceControlStore";
import { createFakeStreamTransport, type FakeStreamTransport } from "./fakeStreamTransport.testdata";
import type { FrameDecoder } from "./frameFeed";
import { StreamSurfaceView } from "./StreamSurfaceView";
import { SNIP_IMAGE_LABEL } from "./PointAndAsk";
import {
  blockedNotice,
  grabSendArgs,
  needsHumanNotice,
  NEW_PROFILE_OPTION,
  DELETE_PROFILE_OPTION,
  profileSwitchedNotice,
  SNIP_DIALOG_LABEL,
  surfaceLabel,
  type GrabSelection,
  type SnipCapture,
  type SurfaceState,
} from "./surfaceChromeModel";
import { resizeArgs, SURFACE_METHOD, type StreamFrame } from "./surfaceStreamTransport";
import { PREVIEW_PAUSED_TEXT } from "./SurfacePreviewPaused";
import { changeValue, flushAsync, getByRole, queryByRole, render, resizeStages, testSuite } from "./surfaceTestDom.testdata";

const suite = testSuite("StreamSurfaceView");
const decode: FrameDecoder = async () => ({ width: 800, height: 600, image: {} as CanvasImageSource, close: () => undefined });
const state: SurfaceState = { owner: "Jev", title: "Login", url: "https://a.test/", activity: "typing", profile: "clean", profiles: [] };
const label = surfaceLabel(state.owner, BROWSER_SURFACE_TITLE);

interface MountOptions {
  ownerName?: string;
  surfaceTabId?: string;
  opened?: string[];
  clipboard?: Pick<Clipboard, "readText" | "writeText">;
}

let raisedNotices: ToastInput[] = [];

async function mount({ ownerName, surfaceTabId, opened = [], clipboard }: MountOptions = {}) {
  const fake = createFakeStreamTransport();
  raisedNotices = [];
  const disconnectNotices = connectNoticeToasts((notice) => raisedNotices.push(notice));
  const view = await render(
    <StreamSurfaceView
      transport={fake.transport}
      chrome={BROWSER_SURFACE_CHROME}
      surfaceTitle={BROWSER_SURFACE_TITLE}
      initialState={{ owner: state.owner }}
      ownerName={ownerName}
      surfaceTabId={surfaceTabId}
      decode={decode}
      openExternal={(url) => opened.push(url)}
      clipboard={clipboard}
    />,
  );
  return { ...view, unmount: async () => { disconnectNotices(); await view.unmount(); }, fake, region: () => getByRole(view.host, "region", label) };
}

const SURFACE_TAB = "surface-1";

/** Owner annotations must leave the page to the agent: no input and no Take control on the way. */
function watchControl(fake: FakeStreamTransport) {
  const flips: boolean[] = [];
  const unsubscribe = surfaceControlStore.subscribe(() => flips.push(surfaceControlStore.get(SURFACE_TAB)));
  return {
    assertUntouched(region: HTMLElement) {
      unsubscribe();
      assert.deepEqual(fake.callsTo(SURFACE_METHOD.input), [], "no page input");
      assert.deepEqual(flips, [], "no control transition");
      assert.equal(surfaceControlStore.get(SURFACE_TAB), false, "the agent keeps control");
      assert.equal(queryByRole(region, "status", blockedNotice(state.owner)), null, "no Take control prompt");
    },
  };
}

suite.test("connects with the first measured viewport and keeps it fixed through layout and reconnect", async () => {
  const { fake, unmount } = await mount();
  assert.equal(fake.connections.length, 0, "no stream before the stage has a size");
  await resizeStages(640, 480);
  assert.deepEqual(fake.connections, [{ w: 640, h: 480, dpr: window.devicePixelRatio }]);
  await act(async () => fake.emitState({ ...state, viewportOwner: fake.viewer() }));
  await act(async () => fake.emitOpen());
  await resizeStages(800, 600);
  await act(async () => fake.emitOpen());
  assert.deepEqual(fake.callsTo(SURFACE_METHOD.resize), []);
  assert.deepEqual(fake.callsTo("viewport.claim"), []);
  assert.equal(fake.connections.length, 1, "a layout change never reconnects");
  await unmount();
  assert.equal(fake.disconnects(), 1, "unmount disconnects the stream");
});

suite.test("pushed state drives the label; Take control enables navigation", async () => {
  const { fake, region, unmount } = await mount();
  await resizeStages(640, 480);
  await act(async () => fake.emitState(state));
  assert.equal(queryByRole(region(), "status"), null, "an agent with no need shows no notice");
  const back = getByRole(region(), "button", "Back") as HTMLButtonElement;
  assert.ok(back.disabled, "navigation waits for Take control");
  await act(async () => getByRole(region(), "button", "Take control").click());
  assert.ok(!back.disabled);
  await act(async () => back.click());
  assert.deepEqual(fake.callsTo("nav").map((call) => call.args), [{ action: "back" }]);
  await unmount();
});

suite.test("copy reads remote selection and paste sends local clipboard text once", async () => {
  const copied: string[] = [];
  const { fake, region, unmount } = await mount({ clipboard: {
    readText: async () => "local paste",
    writeText: async (text) => { copied.push(text); },
  } });
  await resizeStages(640, 480);
  await act(async () => fake.emitState(state));
  fake.respond("selection.copy", () => ({ text: "remote selection" }));
  await act(async () => getByRole(region(), "button", "Take control").click());
  const canvas = getByRole(region(), "application");
  await act(async () => canvas.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "c", code: "KeyC", ctrlKey: true })));
  await flushAsync();
  assert.deepEqual(copied, ["remote selection"]);
  await act(async () => canvas.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "v", code: "KeyV", ctrlKey: true })));
  await flushAsync();
  assert.deepEqual(fake.callsTo("input").map((call) => call.args), [{ kind: "text", text: "local paste" }]);
  await unmount();
});

suite.test("toolbar Copy, Cyrillic Ctrl+C, chrome-focused Ctrl+C and tab copy shortcut all write the selection", async () => {
  const copied: string[] = [];
  const { fake, region, unmount } = await mount({
    surfaceTabId: SURFACE_TAB,
    clipboard: { readText: async () => "", writeText: async (text) => { copied.push(text); } },
  });
  await resizeStages(640, 480);
  await act(async () => fake.emitState(state));
  fake.respond("selection.copy", () => ({ text: "selected text" }));
  await act(async () => getByRole(region(), "button", "Take control").click());

  await act(async () => getByRole(region(), "button", "Copy selected text").click());
  await flushAsync();
  const canvas = getByRole(region(), "application");
  await act(async () => canvas.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "с", code: "KeyC", ctrlKey: true })));
  await flushAsync();
  const back = getByRole(region(), "button", "Back");
  await act(async () => back.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "c", code: "KeyC", ctrlKey: true })));
  await flushAsync();
  assert.equal(copyFromTab(SURFACE_TAB), true);
  await flushAsync();

  assert.deepEqual(copied, ["selected text", "selected text", "selected text", "selected text"]);
  assert.equal(raisedNotices.length, 0);
  await unmount();
  surfaceControlStore.set(SURFACE_TAB, false);
});

suite.test("copy starts ClipboardItem write synchronously before selection.copy resolves and falls back on NotAllowedError", async () => {
  let finishCopy: ((value: { text: string }) => void) | null = null;
  const writtenItems: unknown[][] = [];
  const previousClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  const previousClipboardItem = (globalThis as Record<string, unknown>).ClipboardItem;
  const previousExecCommand = document.execCommand;
  class FakeClipboardItem {
    constructor(public readonly items: Record<string, Promise<Blob> | Blob>) {}
  }
  Object.defineProperty(globalThis, "ClipboardItem", { value: FakeClipboardItem, configurable: true });
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      write: async (items: FakeClipboardItem[]) => {
        writtenItems.push(items);
        await items[0]!.items["text/plain"];
      },
      writeText: async () => { throw new DOMException("NotAllowedError"); },
    },
  });
  try {
    const { fake, region, unmount } = await mount();
    await resizeStages(640, 480);
    await act(async () => fake.emitState(state));
    fake.respond("selection.copy", () => new Promise<{ text: string }>((resolve) => { finishCopy = resolve; }));
    await act(async () => getByRole(region(), "button", "Take control").click());
    await act(async () => getByRole(region(), "button", "Copy selected text").click());
    assert.equal(writtenItems.length, 1, "ClipboardItem write starts synchronously inside the user gesture");
    const blobPromise = (writtenItems[0]![0] as FakeClipboardItem).items["text/plain"] as Promise<Blob>;
    finishCopy!({ text: "async selection" });
    await flushAsync();
    assert.equal(await (await blobPromise).text(), "async selection");
    assert.equal(raisedNotices.length, 0);

    // When async clipboard APIs reject (NotAllowedError), execCommand('copy') succeeds without raising a toast.
    const execWritten: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        write: async () => { throw new DOMException("User activation expired", "NotAllowedError"); },
        writeText: async () => { throw new DOMException("User activation expired", "NotAllowedError"); },
      },
    });
    document.execCommand = (command: string) => {
      if (command !== "copy") return false;
      const event = new Event("copy", { bubbles: true, cancelable: true }) as ClipboardEvent;
      Object.defineProperty(event, "clipboardData", {
        value: { setData: (_type: string, data: string) => { execWritten.push(data); } },
      });
      document.dispatchEvent(event);
      return true;
    };
    fake.respond("selection.copy", () => ({ text: "fallback selection" }));
    await act(async () => getByRole(region(), "button", "Copy selected text").click());
    await flushAsync();
    assert.deepEqual(execWritten, ["fallback selection"]);
    assert.equal(raisedNotices.length, 0, "fallback copy raises no error toast");

    // Empty selection leaves the clipboard untouched and raises no toast.
    fake.respond("selection.copy", () => ({ text: "" }));
    await act(async () => getByRole(region(), "button", "Copy selected text").click());
    await flushAsync();
    assert.deepEqual(execWritten, ["fallback selection"]);
    assert.equal(raisedNotices.length, 0);
    await unmount();
  } finally {
    document.execCommand = previousExecCommand;
    if (previousClipboard) Object.defineProperty(navigator, "clipboard", previousClipboard);
    else delete (navigator as unknown as Record<string, unknown>).clipboard;
    if (previousClipboardItem === undefined) delete (globalThis as Record<string, unknown>).ClipboardItem;
    else Object.defineProperty(globalThis, "ClipboardItem", { value: previousClipboardItem, configurable: true });
  }
});

suite.test("selection.js reads page text, inputs, textareas, same-origin iframes and skips passwords", () => {
  const script = readFileSync(new URL("../../../src-tauri/crates/codeterm-surface/src/surface/browser/selection.js", import.meta.url), "utf8");
  const evalSelection = (doc: unknown) => new Function("document", "window", `return ${script}`)(doc, (doc as { defaultView?: unknown }).defaultView);

  const makeDoc = (opts: { activeElement?: unknown; selection?: string; frames?: unknown[] }) => ({
    activeElement: opts.activeElement ?? null,
    defaultView: { getSelection: () => opts.selection ?? "" },
    querySelectorAll: () => opts.frames ?? [],
  });

  assert.equal(evalSelection(makeDoc({ selection: "page text" })), "page text");
  assert.equal(evalSelection(makeDoc({
    activeElement: { tagName: "INPUT", type: "text", value: "hello world", selectionStart: 6, selectionEnd: 11 },
  })), "world");
  assert.equal(evalSelection(makeDoc({
    activeElement: { tagName: "TEXTAREA", value: "line1\nline2", selectionStart: 0, selectionEnd: 5 },
  })), "line1");
  assert.equal(evalSelection(makeDoc({
    activeElement: { tagName: "INPUT", type: "password", value: "secret", selectionStart: 0, selectionEnd: 6 },
    selection: "should not leak",
  })), "");
  assert.equal(evalSelection(makeDoc({
    activeElement: { tagName: "INPUT", type: "text", value: "focused", selectionStart: 2, selectionEnd: 2 },
    selection: "page selection survives collapsed input",
  })), "page selection survives collapsed input");
  assert.equal(evalSelection(makeDoc({
    activeElement: {
      tagName: "IFRAME",
      contentDocument: makeDoc({ activeElement: { tagName: "INPUT", type: "text", value: "in frame", selectionStart: 3, selectionEnd: 8 } }),
    },
  })), "frame");
  assert.equal(evalSelection(makeDoc({
    frames: [
      { get contentDocument() { throw new Error("SecurityError"); } },
      { contentDocument: makeDoc({ selection: "same-origin iframe text" }) },
    ],
  })), "same-origin iframe text");
});

suite.test("failed input releases Take control and keeps the reason until an explicit new attempt", async () => {
  const { fake, region, unmount } = await mount({ surfaceTabId: SURFACE_TAB });
  await resizeStages(640, 480);
  await act(async () => fake.emitState(state));
  await act(async () => fake.emitFrame({ data: "", metadata: { deviceWidth: 800, deviceHeight: 600 } }));
  fake.respond("input", () => { throw new Error("CDP session closed"); });
  await act(async () => getByRole(region(), "button", "Take control").click());
  await act(async () => getByRole(region(), "application").dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 100, clientY: 100 })));
  await flushAsync();
  assert.equal(surfaceControlStore.get(SURFACE_TAB), false);
  assert.ok(getByRole(region(), "alert").textContent?.includes("CDP session closed"));
  assert.equal(fake.callsTo("input").length, 1);
  await act(async () => getByRole(region(), "img").click());
  assert.equal(fake.callsTo("input").length, 1, "a failed action is never replayed");
  fake.respond("input", () => undefined);
  await act(async () => getByRole(region(), "button", "Take control").click());
  assert.equal(queryByRole(region(), "alert"), null);
  await act(async () => getByRole(region(), "application").dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 120, clientY: 100 })));
  assert.equal(fake.callsTo("input").length, 2, "only the new click is forwarded");
  await unmount();
});

suite.test("a disconnected stream marks the retained page unavailable until a fresh frame arrives", async () => {
  const { fake, region, unmount } = await mount();
  await resizeStages(640, 480);
  await act(async () => fake.emitState(state));
  await act(async () => fake.emitFrame({ data: "", metadata: { deviceWidth: 800, deviceHeight: 600 } }));
  await act(async () => getByRole(region(), "button", "Take control").click());
  const failure = { text: "Live view unavailable: CDP session closed", tone: "error", kind: "unavailable" } as const;
  await act(async () => fake.emitNotice(failure));
  assert.equal(getByRole(region(), "alert").textContent, failure.text);
  assert.equal(queryByRole(region(), "application"), null);
  await act(async () => getByRole(region(), "img").dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 100, clientY: 100 })));
  assert.equal(fake.callsTo("input").length, 0);
  await act(async () => fake.emitOpen());
  assert.ok(queryByRole(region(), "alert"), "an open connection alone does not prove a live page");
  await act(async () => fake.emitFrame({ data: "", metadata: { deviceWidth: 800, deviceHeight: 600 } }));
  assert.equal(queryByRole(region(), "alert"), null);
  assert.ok(queryByRole(region(), "application"));
  await unmount();
});

const capture: SnipCapture = { id: "s1", width: 640, height: 480, thumbnail: "data:image/jpeg;base64,AA==" };
const pointer = (type: string, clientX: number, clientY: number) =>
  new PointerEvent(type, { bubbles: true, cancelable: true, clientX, clientY, button: 0, pointerId: 1 });
const snipOverlay = (scope: ParentNode) => scope.querySelector<HTMLElement>("[data-testid='surface-snip']");
const escape = () => new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
const snipFrame = (scope: ParentNode) => scope.querySelector<HTMLElement>("[data-testid='surface-snip-frame']");
const byTestId = (scope: ParentNode, id: string) => scope.querySelector<HTMLElement>(`[data-testid='${id}']`);

function assertSnipRestored(scope: ParentNode) {
  assert.equal(snipOverlay(scope), null, "the selection overlay is gone");
  assert.equal(snipFrame(scope), null, "the selected frame is gone");
  assert.equal(queryByRole(scope, "dialog"), null, "the ask dialog is closed");
  assert.equal(scope.querySelector<HTMLCanvasElement>(".ct-surface-canvas")?.dataset.mode, "watch", "the canvas is live and unobscured");
  assert.equal((getByRole(scope, "button", "Snip and ask") as HTMLButtonElement).getAttribute("aria-pressed"), "false");
}

function assertFrameAtSelection(scope: ParentNode) {
  const frame = snipFrame(scope);
  assert.ok(frame, "the snipped area stays outlined on the live page");
  assert.deepEqual(
    [frame.style.left, frame.style.top, frame.style.width, frame.style.height],
    ["100px", "75px", "100px", "75px"],
    "the frame sits where the area was dragged, in stage px",
  );
}

function assertNoLargeImage(scope: ParentNode) {
  const images = [...scope.querySelectorAll("img")];
  assert.ok(
    images.every((image) => image.dataset.testid === "attachment-chip-thumb"),
    "the only image in the surface is the chip thumbnail",
  );
}

async function startSnip(options: MountOptions = {}) {
  const view = await mount({ surfaceTabId: SURFACE_TAB, ...options });
  view.fake.respond(SURFACE_METHOD.snipCapture, () => capture);
  view.fake.respond(SURFACE_METHOD.snipSend, () => ({ markdown: "", delivered: true }));
  await resizeStages(400, 300);
  await act(async () => view.fake.emitState(state));
  await act(async () => view.fake.emitFrame({ data: "", metadata: { deviceWidth: 400, deviceHeight: 300, scrollOffsetX: 0, scrollOffsetY: 640 } }));
  await flushAsync();
  const control = watchControl(view.fake);
  await act(async () => getByRole(view.region(), "button", "Snip and ask").click());
  return { ...view, control };
}

async function dragArea(scope: ParentNode) {
  const overlay = snipOverlay(scope);
  assert.ok(overlay, "the camera opens the area selection over the stream");
  await act(async () => { overlay.dispatchEvent(pointer("pointerdown", 100, 75)); });
  await act(async () => { overlay.dispatchEvent(pointer("pointermove", 200, 150)); });
  assert.equal(overlay.querySelector("[data-testid='surface-snip-size']")?.textContent, "100 × 75", "the live size is in page CSS px");
  await act(async () => { overlay.dispatchEvent(pointer("pointerup", 200, 150)); });
  await flushAsync();
}

async function ask(host: HTMLElement, text: string) {
  const dialog = getByRole(host, "dialog", SNIP_DIALOG_LABEL);
  const editor = getByRole(dialog, "textbox", "Your question") as HTMLTextAreaElement;
  await changeValue(editor as unknown as HTMLInputElement, text, "input");
  await act(async () => { editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  await flushAsync();
}

suite.test("snip and ask works beside the agent: drag, capture in page coords, one image send", async () => {
  const { fake, region, host, control, unmount } = await startSnip();
  await dragArea(region());
  assert.equal(snipOverlay(region()), null, "release finishes the selection");
  assert.deepEqual(fake.callsTo(SURFACE_METHOD.snipCapture).map((call) => call.args), [{ x: 100, y: 715, w: 100, h: 75 }], "canvas rect maps to the scrolled page");
  assertFrameAtSelection(region());
  assertNoLargeImage(host);
  const dialog = getByRole(host, "dialog", SNIP_DIALOG_LABEL);
  const chip = dialog.querySelector<HTMLElement>("[data-testid='attachment-chip']");
  assert.equal(chip?.textContent, SNIP_IMAGE_LABEL, "the snip sits in the input as a screenshot chip");
  assert.equal(chip?.querySelector("img")?.getAttribute("src"), capture.thumbnail);
  assert.ok(dialog.textContent?.includes("Area 100×75 at (100, 715) · Login · https://a.test/"));
  await ask(host, "why is this cut off?");
  assert.deepEqual(fake.callsTo(SURFACE_METHOD.snipSend).map((call) => call.args), [{ id: "s1", comment: "why is this cut off?", image: true }]);
  assert.equal(fake.callsTo(SURFACE_METHOD.snipCancel).length, 0, "a sent capture is not discarded");
  assertSnipRestored(region());
  control.assertUntouched(region());
  await unmount();
});

suite.test("a failed send closes the ask UI and restores the live canvas", async () => {
  const { fake, region, host, unmount } = await startSnip();
  fake.respond(SURFACE_METHOD.snipSend, () => Promise.reject(new Error("send failed")));
  await dragArea(region());
  await ask(host, "what is this?");
  assertSnipRestored(region());
  assert.ok(raisedNotices.some((notice) => notice.body?.includes("send failed")), "the send failure reaches the toast publisher");
  await unmount();
});

suite.test("a failed capture removes its pending frame and selection state", async () => {
  const { fake, region, unmount } = await startSnip();
  fake.respond(SURFACE_METHOD.snipCapture, () => Promise.reject(new Error("capture failed")));
  await dragArea(region());
  assertSnipRestored(region());
  assert.ok(raisedNotices.some((notice) => notice.body?.includes("capture failed")), "the capture failure reaches the toast publisher");
  assert.equal(fake.callsTo(SURFACE_METHOD.snipSend).length, 0);
  await unmount();
});

suite.test("removing the screenshot chip sends the question with only the area context", async () => {
  const { fake, region, host, control, unmount } = await startSnip();
  await dragArea(region());
  const dialog = getByRole(host, "dialog", SNIP_DIALOG_LABEL);
  await act(async () => getByRole(dialog, "button", `Remove ${SNIP_IMAGE_LABEL}`).click());
  assert.equal(dialog.querySelector("[data-testid='attachment-chip']"), null, "x removes the chip");
  assert.ok(dialog.textContent?.includes("Area 100×75 at (100, 715)"), "the context stays");
  await ask(host, "what is this?");
  assert.deepEqual(fake.callsTo(SURFACE_METHOD.snipSend).map((call) => call.args), [{ id: "s1", comment: "what is this?", image: false }]);
  control.assertUntouched(region());
  await unmount();
});

suite.test("Esc cancels the selection and the composer without sending anything", async () => {
  const { fake, region, host, control, unmount } = await startSnip();
  await act(async () => { snipOverlay(region())!.dispatchEvent(escape()); });
  assert.equal(snipOverlay(region()), null, "Esc leaves the selection");
  assert.equal(region().querySelector<HTMLCanvasElement>(".ct-surface-canvas")?.dataset.mode, "watch");
  assert.deepEqual(fake.calls.filter((call) => call.method.startsWith("snip.")), [], "nothing captured");
  await act(async () => getByRole(region(), "button", "Snip and ask").click());
  await act(async () => { snipOverlay(region())!.dispatchEvent(escape()); });
  assertSnipRestored(region());
  await act(async () => getByRole(region(), "button", "Snip and ask").click());
  await dragArea(region());
  assertFrameAtSelection(region());
  const editor = getByRole(getByRole(host, "dialog", SNIP_DIALOG_LABEL), "textbox", "Your question");
  await changeValue(editor as unknown as HTMLInputElement, "draft", "input");
  await act(async () => { editor.dispatchEvent(escape()); });
  await flushAsync();
  assertSnipRestored(region());
  assert.deepEqual(fake.callsTo(SURFACE_METHOD.snipSend), [], "nothing sent");
  assert.deepEqual(fake.callsTo(SURFACE_METHOD.snipCancel).map((call) => call.args), [{ id: "s1" }], "the capture is discarded");
  control.assertUntouched(region());
  await unmount();
});

suite.test("closing an empty ask dialog from outside cancels the snip exactly once", async () => {
  const { fake, region, unmount } = await startSnip();
  await dragArea(region());
  await act(async () => { document.body.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  await flushAsync();
  assertSnipRestored(region());
  assert.deepEqual(fake.callsTo(SURFACE_METHOD.snipCancel).map((call) => call.args), [{ id: "s1" }]);
  await unmount();
});

suite.test("toggling the snip button off closes the ask dialog and restores watch mode", async () => {
  const { fake, region, unmount } = await startSnip();
  await dragArea(region());
  await act(async () => { getByRole(region(), "button", "Snip and ask").click(); });
  await flushAsync();
  assertSnipRestored(region());
  assert.deepEqual(fake.callsTo(SURFACE_METHOD.snipCancel).map((call) => call.args), [{ id: "s1" }]);
  await unmount();
});

suite.test("a snip cancelled while its capture is in flight discards the late capture and opens nothing", async () => {
  const { fake, region, host, unmount } = await startSnip();
  let finish: (value: SnipCapture) => void = () => undefined;
  fake.respond(SURFACE_METHOD.snipCapture, () => new Promise<SnipCapture>((resolve) => { finish = resolve; }));
  await dragArea(region());
  assertFrameAtSelection(region());
  await act(async () => getByRole(region(), "button", "Pick element").click());
  assert.equal(snipFrame(region()), null, "switching to Pick clears the pending frame");
  await act(async () => finish(capture));
  await flushAsync();
  assert.equal(queryByRole(host, "dialog"), null, "the late capture opens no composer");
  assert.equal(snipFrame(region()), null);
  assert.deepEqual(fake.callsTo(SURFACE_METHOD.snipCancel).map((call) => call.args), [{ id: "s1" }], "the late capture is discarded");
  assert.deepEqual(fake.callsTo(SURFACE_METHOD.snipSend), []);
  await unmount();
});

suite.test("a click without a drag selects nothing and keeps the selection open", async () => {
  const { fake, region, unmount } = await startSnip();
  const overlay = snipOverlay(region())!;
  await act(async () => { overlay.dispatchEvent(pointer("pointerdown", 50, 50)); });
  await act(async () => { overlay.dispatchEvent(pointer("pointerup", 51, 50)); });
  await flushAsync();
  assert.equal(fake.callsTo(SURFACE_METHOD.snipCapture).length, 0);
  assert.ok(snipOverlay(region()));
  await unmount();
});

suite.test("Open in browser opens exactly the current URL once and is off for about:blank", async () => {
  const opened: string[] = [];
  const { fake, region, unmount } = await mount({ opened });
  await resizeStages(640, 480);
  await act(async () => fake.emitState(state));
  const open = getByRole(region(), "button", "Open in browser") as HTMLButtonElement;
  assert.ok(!open.disabled, "usable without Take control");
  await act(async () => open.click());
  assert.deepEqual(opened, ["https://a.test/"]);
  await act(async () => fake.emitState({ ...state, url: "about:blank" }));
  assert.ok(open.disabled);
  await act(async () => open.click());
  assert.deepEqual(opened, ["https://a.test/"], "a disabled button opens nothing");
  assert.equal(fake.calls.filter((call) => call.method !== SURFACE_METHOD.resize).length, 0, "opening never touches the agent's page");
  await unmount();
});

suite.test("point and ask works beside the agent: selects, sends the annotation and closes", async () => {
  const selection: GrabSelection = {
    id: "g1",
    label: "button \"Sign in\"",
    target: { tagName: "button", selector: "form > button", accessibility: { role: "button", name: "Sign in" } },
  };
  const { fake, region, host, unmount } = await mount({ surfaceTabId: SURFACE_TAB });
  fake.respond(SURFACE_METHOD.grabSelect, () => selection);
  await resizeStages(400, 300);
  await act(async () => fake.emitState(state));
  await act(async () => fake.emitFrame({ data: "", metadata: { deviceWidth: 400, deviceHeight: 300 } }));
  await flushAsync();
  const control = watchControl(fake);
  await act(async () => getByRole(region(), "button", "Pick element").click());
  await act(async () => getByRole(region(), "img").dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 200, clientY: 150 })));
  await flushAsync();
  assert.equal(fake.callsTo(SURFACE_METHOD.grabSelect).length, 1);
  const dialog = getByRole(host, "dialog", "Ask about Button «Sign in»");
  const editor = getByRole(dialog, "textbox", "Your question") as HTMLTextAreaElement;
  await changeValue(editor as unknown as HTMLInputElement, "rename this", "input");
  await act(async () => { editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  await flushAsync();
  assert.deepEqual(fake.callsTo(SURFACE_METHOD.grabSend).map((call) => call.args), [{ id: "g1", comment: "rename this", intent: "question" }]);
  assert.deepEqual(grabSendArgs(selection, "rename this"), { id: "g1", comment: "rename this", intent: "question" });
  assert.equal(fake.callsTo(SURFACE_METHOD.grabCancel).length, 1, "sending ends the pick on the host");
  assert.equal(queryByRole(host, "dialog"), null);
  control.assertUntouched(region());
  await unmount();
});

suite.test("+ New profile opens a dialog whose name switches the profile", async () => {
  const { fake, region, unmount } = await mount();
  fake.respond("profiles.use", (args) => ({ current: args.name, profiles: [args.name] }));
  fake.respond("profiles.create", () => ({ current: "clean", profiles: ["Work"] }));
  await resizeStages(640, 480);
  await act(async () => fake.emitState(state));
  const profile = getByRole(region(), "combobox", "Browser profile") as HTMLSelectElement;
  await changeValue(profile, NEW_PROFILE_OPTION, "change");
  assert.equal(fake.callsTo("profiles.use").length, 0, "choosing + New asks for a name first");
  const dialog = getByRole(document.body, "dialog", "New profile");
  await changeValue(getByRole(dialog, "textbox", "Profile name") as HTMLInputElement, "Work", "input");
  await act(async () => getByRole(dialog, "button", "Create").click());
  await flushAsync();
  assert.deepEqual(fake.callsTo("profiles.use").map((call) => call.args), [{ name: "Work" }]);
  assert.deepEqual(fake.callsTo("profiles.create").map((call) => call.args), [{ name: "Work" }]);
  assert.equal(queryByRole(document.body, "dialog", "New profile"), null, "the dialog closes on submit");
  assert.ok(raisedNotices.some((notice) => notice.body === profileSwitchedNotice("Work")));
  await unmount();
});

suite.test("profile deletion requires an existing inactive profile and explicit submission", async () => {
  const { fake, region, unmount } = await mount();
  fake.respond("profiles.delete", () => ({ current: "clean", profiles: [] }));
  await resizeStages(640, 480);
  await act(async () => fake.emitState({ ...state, profiles: ["Work"] }));
  await changeValue(getByRole(region(), "combobox", "Browser profile") as HTMLSelectElement, DELETE_PROFILE_OPTION, "change");
  assert.equal(fake.callsTo("profiles.delete").length, 0);
  const dialog = getByRole(document.body, "dialog", "Delete profile");
  const input = getByRole(dialog, "textbox", "Profile name") as HTMLInputElement;
  await changeValue(input, "Missing", "input");
  assert.equal((getByRole(dialog, "button", "Delete") as HTMLButtonElement).disabled, true);
  await changeValue(input, "Work", "input");
  await act(async () => getByRole(dialog, "button", "Delete").click());
  await flushAsync();
  assert.deepEqual(fake.callsTo("profiles.delete").map((call) => call.args), [{ name: "Work" }]);
  await unmount();
});

suite.test("cancelling the new-profile dialog switches nothing; Clean sends the empty name", async () => {
  const { fake, region, unmount } = await mount();
  fake.respond("profiles.use", () => ({ current: "clean", profiles: [] }));
  await resizeStages(640, 480);
  await act(async () => fake.emitState({ ...state, profile: "Work", profiles: ["Work"] }));
  const profile = getByRole(region(), "combobox", "Browser profile") as HTMLSelectElement;
  await changeValue(profile, NEW_PROFILE_OPTION, "change");
  await act(async () => getByRole(getByRole(document.body, "dialog", "New profile"), "button", "Cancel").click());
  assert.equal(queryByRole(document.body, "dialog", "New profile"), null);
  await changeValue(profile, "clean", "change");
  await flushAsync();
  assert.deepEqual(fake.callsTo("profiles.use").map((call) => call.args), [{ name: "" }]);
  await unmount();
});

suite.test("needs-human transitions publish once and do not create a surface overlay", async () => {
  const { fake, region, unmount } = await mount();
  await resizeStages(640, 480);
  await act(async () => fake.emitState({ ...state, needsHuman: "consent" }));
  assert.equal(raisedNotices[raisedNotices.length - 1]?.body, needsHumanNotice({ ...state, needsHuman: "consent" }));
  const count = raisedNotices.length;
  await act(async () => fake.emitState({ ...state, needsHuman: "consent" }));
  assert.equal(raisedNotices.length, count);
  await act(async () => fake.emitState({ ...state, needsHuman: "captcha" }));
  assert.equal(raisedNotices[raisedNotices.length - 1]?.body, needsHumanNotice({ ...state, needsHuman: "captcha" }));
  assert.equal(byTestId(region(), "surface-notice"), null);
  await unmount();
});

suite.test("hiding and re-showing the stage reconnects at the same size", async () => {
  const { fake, unmount } = await mount();
  await resizeStages(640, 480);
  await act(async () => fake.emitOpen());
  await resizeStages(0, 0);
  await resizeStages(640, 480);
  assert.deepEqual(fake.callsTo(SURFACE_METHOD.resize).map(({ args: { viewer, ...args } }) => { assert.equal(viewer, fake.viewer()); return args; }), []);
  assert.equal(fake.connections.length, 2, "show explicitly reconnects the stream");
  assert.equal(fake.disconnects(), 1);
  await unmount();
});

suite.test("explicit tab show resumes once and keeps the current canvas without a new frame", async () => {
  const fake = createFakeStreamTransport();
  const props = { transport: fake.transport, chrome: BROWSER_SURFACE_CHROME, surfaceTitle: BROWSER_SURFACE_TITLE, initialState: state, decode };
  const { host, root, unmount } = await render(<StreamSurfaceView {...props} visible />);
  await resizeStages(640, 480);
  await act(async () => fake.emitFrame({ data: "", metadata: { deviceWidth: 640, deviceHeight: 480 } }));
  const canvas = getByRole(host, "img");
  for (let cycle = 0; cycle < 10; cycle += 1) {
    await act(async () => root.render(<StreamSurfaceView {...props} visible={false} />));
    await act(async () => root.render(<StreamSurfaceView {...props} visible />));
    assert.equal(getByRole(host, "img"), canvas, "the drawn canvas survives show");
  }
  assert.equal(fake.connections.length, 11);
  assert.equal(fake.disconnects(), 10);
  await unmount();
});

suite.test("tab return waits for fresh visible layout instead of reconnecting at the previous size", async () => {
  const fake = createFakeStreamTransport();
  const props = { transport: fake.transport, chrome: BROWSER_SURFACE_CHROME, surfaceTitle: BROWSER_SURFACE_TITLE, initialState: state, decode };
  const { host, root, unmount } = await render(<StreamSurfaceView {...props} visible />);
  await resizeStages(640, 480);
  await act(async () => root.render(<StreamSurfaceView {...props} visible={false} />));
  const stage = host.querySelector("canvas")!.parentElement!;
  stage.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
  await act(async () => root.render(<StreamSurfaceView {...props} visible />));
  assert.equal(fake.connections.length, 1, "no reconnect using the hidden tab's cached geometry");
  await resizeStages(800, 600);
  assert.deepEqual(fake.connections[1], { w: 800, h: 600, dpr: window.devicePixelRatio });
  assert.equal(fake.disconnects(), 1);
  await unmount();
});

suite.test("focus and document visibility flaps preserve the connection and viewport owner", async () => {
  const { fake, unmount } = await mount();
  await resizeStages(640, 480);
  await act(async () => fake.emitState({ ...state, viewportOwner: fake.viewer() }));
  await act(async () => fake.emitOpen());
  const resizes = fake.callsTo(SURFACE_METHOD.resize).length;
  for (let cycle = 0; cycle < 3; cycle += 1) {
    await withDocument({ visibilityState: "hidden", focused: false }, async () => {
      await act(async () => {
        window.dispatchEvent(new Event("blur"));
        document.dispatchEvent(new Event("visibilitychange"));
      });
    });
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("focus"));
    });
  }
  assert.equal(fake.callsTo(SURFACE_METHOD.resize).length, resizes);
  assert.equal(fake.callsTo("viewport.claim").length, 0);
  assert.equal(fake.disconnects(), 0);
  assert.equal(fake.connections.length, 1);
  await resizeStages(800, 600);
  assert.equal(fake.callsTo(SURFACE_METHOD.resize).length, resizes, "layout changes only scale the stream");
  await unmount();
});

const frameAt = (deviceWidth: number, deviceHeight: number): StreamFrame => ({ data: "", metadata: { deviceWidth, deviceHeight } });

suite.test("frames of alternating sizes never resize the shared page", async () => {
  const { fake, unmount } = await mount();
  await resizeStages(640, 480);
  await act(async () => fake.emitState({ ...state, viewportOwner: fake.viewer() }));
  for (let i = 0; i < 20; i += 1) {
    await act(async () => fake.emitFrame(frameAt(i % 2 ? 474 : 1034, i % 2 ? 240 : 1150)));
  }
  assert.equal(fake.callsTo(SURFACE_METHOD.resize).length, 0);
  await unmount();
});

suite.test("a secondary viewer letterboxes frames and never sends resize requests", async () => {
  const { fake, host, unmount } = await mount();
  await resizeStages(640, 480);
  await act(async () => fake.emitState({ ...state, viewportOwner: "another-viewer" }));
  await resizeStages(474, 240);
  await act(async () => fake.emitFrame(frameAt(1034, 1150)));
  assert.equal(fake.callsTo(SURFACE_METHOD.resize).length, 0);
  assert.ok(queryByRole(host, "img"));
  await act(async () => getByRole(host, "button", "Take control").click());
  assert.equal(fake.callsTo("viewport.claim").slice(-1)[0]?.args.viewer, fake.viewer());
  await unmount();
});

suite.test("two differently sized viewers send no automatic resize or ownership claims", async () => {
  const desktop = await mount();
  const desktopObserver = [...FakeResizeObserver.instances][0];
  assert.ok(desktopObserver);
  await act(async () => desktopObserver.emit(1200, 800));
  const phone = await mount();
  const phoneObserver = [...FakeResizeObserver.instances].find(observer => observer !== desktopObserver);
  assert.ok(phoneObserver);
  await act(async () => phoneObserver.emit(390, 844));
  for (const view of [desktop, phone]) {
    await act(async () => view.fake.emitState({ ...state, viewportOwner: desktop.fake.viewer() }));
  }
  for (let cycle = 0; cycle < 10; cycle += 1) {
    await act(async () => {
      desktopObserver.emit(1200 - cycle, 800);
      phoneObserver.emit(390, 844 - cycle);
      for (const view of [desktop, phone]) {
        view.fake.emitOpen();
        view.host.querySelector("section")!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
        view.host.querySelector("section")!.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "a" }));
      }
    });
  }
  assert.deepEqual(desktop.fake.calls, [], "desktop scales locally");
  assert.deepEqual(phone.fake.calls, [], "phone scales locally");
  await act(async () => getByRole(phone.host, "button", "Take control").click());
  assert.deepEqual(phone.fake.callsTo("viewport.claim").map(call => call.args), [
    { viewer: phone.fake.viewer(), width: 390, height: 835, dpr: window.devicePixelRatio },
  ]);
  await desktop.unmount();
  await phone.unmount();
});

suite.test("only Take control claims size; while in control the page follows the pane size", async () => {
  const { host, fake, unmount } = await mount();
  await resizeStages(640, 480);
  await act(async () => fake.emitState({ ...state, viewportOwner: fake.viewer() }));
  await act(async () => {
    host.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    host.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "a" }));
  });
  assert.deepEqual(fake.callsTo("viewport.claim"), [], "ordinary interaction cannot claim size");
  await resizeStages(390, 844);
  await act(async () => getByRole(host, "button", "Take control").click());
  assert.deepEqual(fake.callsTo("viewport.claim").map(call => call.args), [
    { ...resizeArgs({ w: 390, h: 844, dpr: window.devicePixelRatio }), viewer: fake.viewer() },
  ]);
  await resizeStages(900, 650);
  await act(async () => fake.emitOpen());
  assert.equal(fake.callsTo("viewport.claim").length, 1);
  assert.deepEqual(fake.callsTo(SURFACE_METHOD.resize).map(call => call.args), [
    { ...resizeArgs({ w: 900, h: 650, dpr: window.devicePixelRatio }), viewer: fake.viewer() },
  ]);
  await act(async () => getByRole(host, "button", "Take control").click());
  assert.deepEqual(fake.callsTo("control.release").map(call => call.args), [{ viewer: fake.viewer() }]);
  await resizeStages(500, 400);
  assert.equal(fake.callsTo(SURFACE_METHOD.resize).length, 1, "released viewer keeps the shared size");
  await unmount();
});

suite.test("remounting an interactive viewer does not claim size", async () => {
  surfaceControlStore.set(SURFACE_TAB, true);
  const { fake, unmount } = await mount({ surfaceTabId: SURFACE_TAB });
  await resizeStages(640, 480);
  await act(async () => fake.emitOpen());
  assert.deepEqual(fake.callsTo("viewport.claim"), []);
  assert.deepEqual(fake.interactiveConnections, [true]);
  assert.deepEqual(fake.callsTo("control.claim").map(call => call.args), [{ viewer: fake.viewer() }]);
  await unmount();
  surfaceControlStore.set(SURFACE_TAB, false);
});

suite.test("stream reconnect and tab return re-assert Take control without claiming size", async () => {
  const fake = createFakeStreamTransport();
  const props = { transport: fake.transport, chrome: BROWSER_SURFACE_CHROME, surfaceTitle: BROWSER_SURFACE_TITLE, initialState: state, surfaceTabId: SURFACE_TAB, decode };
  const { host, root, unmount } = await render(<StreamSurfaceView {...props} visible />);
  await resizeStages(640, 480);
  await act(async () => fake.emitOpen());
  assert.deepEqual(fake.callsTo("control.claim"), []);

  await act(async () => getByRole(host, "button", "Take control").click());
  assert.equal(fake.callsTo("viewport.claim").length, 1);

  // Stream blip reconnects and fires open again while interactive.
  await act(async () => fake.emitOpen());
  assert.equal(fake.callsTo("viewport.claim").length, 1);
  assert.deepEqual(fake.callsTo("control.claim").map(call => call.args), [{ viewer: fake.viewer() }]);

  // Hiding and re-showing reconnects with interactive=true and re-asserts control.claim on open.
  await act(async () => root.render(<StreamSurfaceView {...props} visible={false} />));
  await act(async () => root.render(<StreamSurfaceView {...props} visible />));
  await resizeStages(640, 480);
  await act(async () => fake.emitOpen());
  assert.equal(fake.callsTo("viewport.claim").length, 1);
  assert.deepEqual(fake.interactiveConnections, [false, true]);
  assert.equal(fake.callsTo("control.claim").length, 2);

  await unmount();
  surfaceControlStore.set(SURFACE_TAB, false);
});

async function withDocument(overrides: { visibilityState?: DocumentVisibilityState; focused?: boolean }, run: () => Promise<void>) {
  const target = document as unknown as Record<string, unknown>;
  if (overrides.visibilityState) Object.defineProperty(document, "visibilityState", { value: overrides.visibilityState, configurable: true });
  if (overrides.focused !== undefined) Object.defineProperty(document, "hasFocus", { value: () => overrides.focused, configurable: true });
  try {
    await run();
  } finally {
    delete target.visibilityState;
    delete target.hasFocus;
  }
}

for (const [name, overrides] of [
  ["a hidden document", { visibilityState: "hidden" }],
  ["an unfocused window", { focused: false }],
] as const) {
  suite.test(`${name} keeps viewport ownership without frame-driven resizing`, async () => {
    const { fake, unmount } = await mount();
    await resizeStages(640, 480);
    await act(async () => fake.emitState({ ...state, viewportOwner: fake.viewer() }));
    await withDocument(overrides, async () => {
      window.dispatchEvent(new Event("blur"));
      document.dispatchEvent(new Event("visibilitychange"));
      await act(async () => fake.emitFrame(frameAt(1280, 960)));
      assert.equal(fake.callsTo(SURFACE_METHOD.resize).length, 0);
      await resizeStages(800, 600);
    });
    assert.equal(fake.callsTo(SURFACE_METHOD.resize).length, 0, "focus and visibility cannot resize the fixed browser");
    assert.equal(fake.callsTo("viewport.claim").length, 0);
    assert.equal(fake.connections.length, 1);
    await flushAsync();
    await unmount();
  });
}

const pausedNotice = { text: PREVIEW_PAUSED_TEXT, kind: "preview_paused", detail: "no frame: window not rendering (timeout)" } as const;

suite.test("a paused preview shows a quiet inline state, never the notice bar, and clears on the next frame", async () => {
  const { fake, region, unmount } = await mount();
  await resizeStages(640, 480);
  await act(async () => fake.emitNotice(pausedNotice));
  const paused = byTestId(region(), "surface-preview-paused");
  assert.ok(paused, "the canvas shows the paused state");
  assert.equal(paused.textContent?.startsWith(PREVIEW_PAUSED_TEXT), true);
  assert.equal(byTestId(region(), "surface-notice"), null, "a recurring condition is not a notice bar");
  await act(async () => fake.emitNotice({ text: "boom", tone: "error" }));
  assert.ok(raisedNotices.some((notice) => notice.body?.includes("boom")), "other notices reach the toast publisher");
  assert.ok(byTestId(region(), "surface-preview-paused"), "and do not clear the paused state");
  await act(async () => fake.emitFrame(frameAt(640, 480)));
  assert.equal(byTestId(region(), "surface-preview-paused"), null, "the next frame clears it");
  await flushAsync();
  await unmount();
});

suite.test("the paused state hides its technical text behind Details", async () => {
  const { fake, region, unmount } = await mount();
  await resizeStages(640, 480);
  await act(async () => fake.emitNotice(pausedNotice));
  const toggle = getByRole(region(), "button", "Details");
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.ok(!region().textContent?.includes(pausedNotice.detail), "the detail starts hidden");
  await act(async () => toggle.click());
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.equal(document.getElementById(toggle.getAttribute("aria-controls")!)?.textContent, pausedNotice.detail);
  await act(async () => toggle.click());
  assert.ok(!region().textContent?.includes(pausedNotice.detail), "Details collapses again");
  await unmount();
});

suite.test("the owner tab's name labels the surface over the pushed owner", async () => {
  const { fake, host, unmount } = await mount({ ownerName: "Mira" });
  await resizeStages(640, 480);
  await act(async () => fake.emitState(state));
  assert.ok(getByRole(host, "region", surfaceLabel("Mira", BROWSER_SURFACE_TITLE)));
  await unmount();
});

// The composer mic keeps a 30s warm-stream timer that would hold the process open.
void suite.run().then(resetCaptureOwnershipForTest);
