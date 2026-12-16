import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import {
  configureImageEditor,
  configureLocalArtifactLoader,
  ImageFullscreen,
  LocalArtifactBlock,
  LocalArtifactScope,
} from "@codeterm/chat-ui";
import { AttachmentStrip } from "../../../packages/chat-ui/src/AttachmentStrip";
import { parseAttachmentMarkers } from "@codeterm/chat-core";
import { configureDaemonFixture } from "../../test/daemonTransport.testdata";
import { DraftStorageFixture } from "../../test/draftStorage.testdata";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { MuxStateStoreContext } from "../../store/multiplexer/context";
import { createMuxStateStore } from "../../store/multiplexer/selectorStore";
import type { ExtendedState } from "../../store/multiplexer/tree";
import { deliverScreenshotToComposer } from "../../lib/screenshot/screenshotCapability";
import { capsuleSpans } from "./composerCapsules";
import { ChatComposer } from "./ChatComposer";
import { closeImageEditor, getImageEditorRequest, openImageEditor } from "./imageEditorStore";

const storage = vi.hoisted(() => ({ files: new Map<string, Blob>(), gate: undefined as Promise<void> | undefined }));
vi.mock("./voice/audio", async (original) => ({
  ...await original<typeof import("./voice/audio")>(),
  storeBlob: async (blob: Blob, name: string) => {
    await storage.gate;
    const path = `/uploads/${storage.files.size}-${name}`;
    storage.files.set(path, blob);
    return path;
  },
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  __setInvokeForTest(null);
  __setListenForTest(null);
  configureLocalArtifactLoader(null);
  configureImageEditor(null);
  closeImageEditor();
  storage.files.clear();
  storage.gate = undefined;
  window.localStorage?.clear?.();
  vi.restoreAllMocks();
});

async function mount(tabId: string, options?: { isActive?: boolean }) {
  configureDaemonFixture();
  const sent: string[] = [];
  __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
    if (command === "chat_send_text") {
      sent.push(String(args?.text));
      return { send_id: "sent", tab_id: tabId, state: "delivered", ledger_id: "ledger", sequence: 1, retained_from: 0 } as T;
    }
    if (command === "attachment_path_kinds") {
      return ((args?.paths as string[] | undefined) ?? []).map(() => "file") as T;
    }
    if (["chat_send_status", "chat_send_dismissals", "delayed_send_list", "cron_list", "list_agent_providers"].includes(command)) return [] as T;
    return { items: [], receiverTargets: {} } as T;
  });
  __setListenForTest(async () => () => {});
  const state = { workspaces: [], tabs: { [tabId]: { id: tabId, pty_id: null, tab_type: "Terminal", title: "Markup", cwd: null } },
    teams: [], notifications: [], tabStatuses: {}, toasts: [], activeTabIds: {}, generation: 1, pendingCloses: [],
    active_workspace_id: null, focused_tab_id: null } as ExtendedState;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const store = createMuxStateStore(() => state);
  const renderComposer = (isActive = true) => (
    <DraftStorageFixture><MuxStateStoreContext.Provider value={store}>
      <ChatComposer tabId={tabId} isActive={isActive} tabProvider={null} pendingPrompt={null} attachments={[]} addAttachments={() => {}} removeAttachment={() => {}}
        clearAttachments={() => {}} handlePasteEvent={() => {}} onWillSendMessage={() => {}} addOptimistic={() => "sent"} updateOptimistic={() => {}}
        observeChatSendStatus={() => {}} showComposerError={(error) => { throw new Error(error); }} />
    </MuxStateStoreContext.Provider></DraftStorageFixture>
  );
  await act(async () => root.render(renderComposer(options?.isActive ?? true)));
  const editor = host.querySelector<HTMLTextAreaElement>('[data-testid="chat-composer"]')!;
  return {
    host, sent, editor,
    async setActive(isActive: boolean) {
      await act(async () => root.render(renderComposer(isActive)));
    },
    async pick(file: File) {
      const picker = host.querySelector<HTMLInputElement>('[data-testid="composer-attach-input"]')!;
      Object.defineProperty(picker, "files", { configurable: true, value: [file] });
      await act(async () => picker.dispatchEvent(new Event("change", { bubbles: true })));
    },
    async paste(text: string) {
      editor.focus();
      const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true,
        clipboardData: { items: [], files: [], types: ["text/plain"], getData: (type: string) => type === "text/plain" ? text : "" } as unknown as DataTransfer });
      await act(async () => editor.dispatchEvent(event));
      return event;
    },
    async send() { await act(async () => editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true }))); },
    async dispose() { await act(async () => root.unmount()); host.remove(); },
  };
}

const control = (name: string) => document.querySelector<HTMLElement>(`[aria-label="${name}"]`)!;
const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === text)!;
const click = (target: HTMLElement) => act(async () => target.click());

/** Opens the drawing editor on a 400x200 image shown at half size, with a recording 2d context. */
async function openMarkup(view: Awaited<ReturnType<typeof mount>>) {
  await import("./ImageMarkupEditor");
  const ctx = {
    save: vi.fn(), restore: vi.fn(), clearRect: vi.fn(), drawImage: vi.fn(),
    beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), closePath: vi.fn(),
    arc: vi.fn(), rect: vi.fn(), fill: vi.fn(), stroke: vi.fn(), strokeText: vi.fn(), fillText: vi.fn(),
  };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx as never);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done) => done(new Blob(["marked"], { type: "image/png" })));
  vi.spyOn(HTMLCanvasElement.prototype, "getBoundingClientRect").mockReturnValue({ left: 10, top: 20, width: 200, height: 100 } as DOMRect);
  vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(400);
  vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockReturnValue(200);
  const reads: Array<[string, string]> = [];
  configureLocalArtifactLoader(async (path, kind) => {
    reads.push([path, kind]);
    return { path, name: "shot.png", media_type: "image/png", data: "data:image/png;base64,AA==" } as never;
  });
  const capsule = view.host.querySelector<HTMLElement>("[data-capsule-start]")!;
  capsule.getClientRects = () => [{ left: 50, right: 90, top: 50, bottom: 70 }] as unknown as DOMRectList;
  await act(async () => view.editor.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse", clientX: 60, clientY: 60 })));
  await click(control("Draw on image1"));
  for (let i = 0; i < 15 && !document.querySelector('[aria-label="Drawing area for image1"]'); i += 1) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    const img = document.querySelector<HTMLImageElement>('[data-testid="image-markup"] img');
    if (img && !document.querySelector('[aria-label="Drawing area for image1"]')) {
      await act(async () => img.dispatchEvent(new Event("load")));
    }
  }
  const canvas = control("Drawing area for image1");
  const pointer = (type: string, x: number, y: number) =>
    act(async () => canvas.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerId: 1, pointerType: "mouse", clientX: x, clientY: y })));
  return { ctx, reads, canvas,
    async drag(from: [number, number], to: [number, number]) { await pointer("pointerdown", ...from); await pointer("pointermove", ...to); await pointer("pointerup", ...to); } };
}

it("sends the marked copy of a screenshot and leaves the original file alone", async () => {
  const view = await mount("markup-send");
  try {
    const original = new File(["original"], "shot.png", { type: "image/png" });
    await view.pick(original);
    const markup = await openMarkup(view);
    expect(markup.reads).toContainEqual(["/uploads/0-shot.png", "image-original"]);
    await click(control("Rectangle"));
    await markup.drag([20, 30], [110, 70]);
    await click(control("Arrow"));
    await markup.drag([20, 30], [60, 60]);
    await click(control("Undo"));
    await click(control("Text"));
    await act(async () => markup.canvas.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 60, clientY: 45 })));
    const text = control("Text on image") as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(text, "look here");
      text.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => text.dispatchEvent(new KeyboardEvent("keydown", { code: "Enter", key: "Enter", bubbles: true, cancelable: true })));
    expect(document.querySelector('[data-testid="image-markup"]')).not.toBeNull();

    for (const call of [markup.ctx.drawImage, markup.ctx.rect, markup.ctx.fillText, markup.ctx.lineTo]) call.mockClear();
    await click(button("Attach"));
    expect(markup.ctx.drawImage).toHaveBeenCalledTimes(1);
    expect(markup.ctx.rect.mock.calls).toEqual([[20, 20, 180, 80], [20, 20, 180, 80]]);
    expect(markup.ctx.fillText.mock.calls).toEqual([["look here", 100, 50]]);
    expect(markup.ctx.lineTo).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="image-markup"]')).toBeNull();
    expect(document.querySelector('[data-testid="composer-draw-bubble"]')).toBeNull();

    await view.send();
    expect(view.sent).toHaveLength(1);
    const [attachment] = parseAttachmentMarkers(view.sent[0]).attachments;
    expect(attachment).toMatchObject({ kind: "image", path: "/uploads/1-0-shot-marked.png" });
    expect(await storage.files.get(attachment.path)!.text()).toBe("marked");
    expect(await storage.files.get("/uploads/0-shot.png")!.text()).toBe("original");
  } finally { await view.dispose(); }
});

it("asks once before discarding unsaved strokes and keeps the original attachment on cancel while saving", async () => {
  const view = await mount("markup-cancel");
  try {
    await view.pick(new File(["original"], "shot.png", { type: "image/png" }));
    const markup = await openMarkup(view);
    await markup.drag([20, 30], [110, 70]);

    await click(button("Cancel"));
    expect(button("Discard")).not.toBeUndefined();
    await click(button("Keep drawing"));
    expect(document.querySelector('[data-testid="image-markup"]')).not.toBeNull();

    let finish!: () => void;
    storage.gate = new Promise<void>((resolve) => { finish = resolve; });
    await click(button("Attach"));
    await click(button("Cancel"));
    await act(async () => finish());
    await view.send();
    expect(parseAttachmentMarkers(view.sent[0]).attachments.map(({ path }) => path)).toEqual(["/uploads/0-shot.png"]);
  } finally { await view.dispose(); }
});

it("cleans hidden characters from pasted text and says so until the draft is sent", async () => {
  const view = await mount("hidden-paste");
  const family = "\u{1F468}‍\u{1F469}‍\u{1F467}";
  const notice = () => [...view.host.querySelectorAll('[role="status"]')].map((item) => item.textContent).find((text) => text?.startsWith("Removed"));
  try {
    expect((await view.paste(`clean ${family}`)).defaultPrevented).toBe(false);
    expect(notice()).toBeUndefined();
    await view.paste(`run​ this‮\r\n${family}\u{E0041}\u{E0042}`);
    expect(view.editor.value).toBe(`run this\n${family}`);
    expect(notice()).toContain("4");
    await view.send();
    expect(view.sent).toEqual([`run this\n${family}`]);
    expect(notice()).toBeUndefined();

    await view.paste(`${"long line\n".repeat(60)}\u{E0041}`);
    expect(capsuleSpans(view.editor.value)).toHaveLength(1);
    expect(await [...storage.files.values()][0].text()).toBe("long line\n".repeat(60));
    expect(notice()).toContain("1");
  } finally { await view.dispose(); }
});

it("shows a fresh Draw bubble above a newly attached image and dismisses on typing", async () => {
  const view = await mount("fresh-bubble");
  try {
    configureLocalArtifactLoader(async (path) => ({
      path, name: "shot.png", media_type: "image/png", data: "data:image/png;base64,AA==",
    }) as never);
    await view.pick(new File(["original"], "shot.png", { type: "image/png" }));
    const bubble = document.querySelector('[data-testid="composer-draw-bubble"]');
    expect(bubble).not.toBeNull();
    expect(bubble?.querySelector('[aria-label="Draw on image1"]')).not.toBeNull();
    expect(bubble?.querySelector('[aria-label="Dismiss draw offer"]')).not.toBeNull();

    // Typing in the composer dismisses the bubble immediately.
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(view.editor, `${view.editor.value}hi`);
      view.editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(document.querySelector('[data-testid="composer-draw-bubble"]')).toBeNull();
  } finally { await view.dispose(); }
});

it("suppresses the portaled Draw bubble on inactive tabs and shows capsule + bubble once active", async () => {
  const hiddenTab = await mount("hidden-tab", { isActive: false });
  const visibleTab = await mount("visible-tab", { isActive: true });
  try {
    configureLocalArtifactLoader(async (path) => ({
      path, name: "shot.png", media_type: "image/png", data: "data:image/png;base64,AA==",
    }) as never);

    // An image landing in a hidden background tab must never portal a Draw bubble over the visible empty composer.
    await hiddenTab.pick(new File(["bg"], "bg.png", { type: "image/png" }));
    expect(visibleTab.editor.value).toBe("");
    expect(document.querySelector('[data-testid="composer-draw-bubble"]')).toBeNull();

    // Once that tab becomes active, its capsule and Draw bubble appear together.
    await visibleTab.setActive(false);
    await hiddenTab.setActive(true);
    expect(hiddenTab.editor.value.length).toBeGreaterThan(0);
    expect(hiddenTab.host.querySelector('[data-testid="composer-capsule-mirror"] [data-capsule-start]')).not.toBeNull();
    expect(document.querySelector('[data-testid="composer-draw-bubble"]')).not.toBeNull();
  } finally {
    await hiddenTab.dispose();
    await visibleTab.dispose();
  }
});

it("shows the Draw bubble after screenshot delivery (path or blob) even after sending a previous image", async () => {
  const view = await mount("screenshot-bubble");
  try {
    configureLocalArtifactLoader(async (path) => ({
      path, name: "shot.png", media_type: "image/png", data: "data:image/png;base64,AA==",
    }) as never);

    // 1. First pasted/picked image gets label image1 and shows the Draw bubble.
    await view.pick(new File(["first"], "first.png", { type: "image/png" }));
    expect(document.querySelector('[data-testid="composer-draw-bubble"]')).not.toBeNull();

    // 2. Sending empties the composer (capsulesActive becomes false).
    await view.send();
    expect(view.editor.value).toBe("");
    expect(document.querySelector('[data-testid="composer-draw-bubble"]')).toBeNull();

    // 3. Native screenshot arrives by path and reuses label image1: Draw bubble must appear.
    await act(async () => {
      deliverScreenshotToComposer({ tabId: "screenshot-bubble", path: "/tmp/screenshot-1.png" });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(capsuleSpans(view.editor.value).map((span) => span.label)).toEqual(["image1"]);
    expect(document.querySelector('[data-testid="composer-draw-bubble"] [aria-label="Draw on image1"]')).not.toBeNull();

    // 4. Send again, then web screenshot arrives by blob: Draw bubble must appear again.
    await view.send();
    expect(document.querySelector('[data-testid="composer-draw-bubble"]')).toBeNull();
    await act(async () => {
      deliverScreenshotToComposer({
        tabId: "screenshot-bubble",
        blob: new Blob(["shot2"], { type: "image/png" }),
        filename: "screenshot-2.png",
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(capsuleSpans(view.editor.value).map((span) => span.label)).toEqual(["image1"]);
    expect(document.querySelector('[data-testid="composer-draw-bubble"] [aria-label="Draw on image1"]')).not.toBeNull();
  } finally { await view.dispose(); }
});

it("opens the shared image editor from Overpaint on gallery, user strip, and fullscreen viewer", async () => {
  configureImageEditor((target) => openImageEditor(target));
  configureLocalArtifactLoader(async (path) => ({
    path, name: "render.png", media_type: "image/png", data: "data:image/png;base64,AA==",
  }) as never);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const anchorRef = { current: host };
  try {
    await act(async () => root.render(
      <LocalArtifactScope tabId="tab-overpaint">
        <LocalArtifactBlock directive={{ kind: "image", path: "/tmp/render.png" }} renderMarkdown={(s) => s} />
        <AttachmentStrip
          captioned={false}
          files={[]}
          images={[{ id: "att-1", path: "/tmp/user.png", mimeType: "image/png", data: "AA==" }]}
        />
        <ImageFullscreen
          image={{ name: "viewer.png", src: "data:image/png;base64,AA==", path: "/tmp/viewer.png" }}
          anchorRef={anchorRef}
          onClose={() => {}}
        />
      </LocalArtifactScope>,
    ));

    await click(control("Overpaint render.png"));
    expect(getImageEditorRequest()).toMatchObject({ path: "/tmp/render.png", label: "render.png", tabId: "tab-overpaint" });

    await click(control("Overpaint user.png"));
    expect(getImageEditorRequest()).toMatchObject({ path: "/tmp/user.png", label: "user.png", tabId: "tab-overpaint" });

    await click(control("Overpaint viewer.png"));
    expect(getImageEditorRequest()).toMatchObject({ path: "/tmp/viewer.png", label: "viewer.png", tabId: "tab-overpaint" });
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
