import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { browser, configureLocalArtifactLoader, LocalArtifactScope, mount, RichMarkdown } from "../dsBlocks.testdata";

browser.HTMLElement.prototype.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, right: 800, bottom: 320, width: 800, height: 320, toJSON() {} }) as DOMRect;
globalThis.requestAnimationFrame = () => 0;
globalThis.cancelAnimationFrame = () => undefined;

const SRC = "/work/board.canvas.json";
const board = (note: string) => JSON.stringify({ format: "domios.canvas/2", title: "Board", revision: 1, regions: [
  { id: "ui", name: "UI", owner_label: "Milo", x: 0, y: 0, w: 720, h: 620 },
], items: [
  { id: "shot", kind: "image", src: "/work/shot.png", x: 0, y: 0, w: 640, h: 400, region: "ui", author: { label: "Milo" } },
  { id: "n", kind: "note", markdown: note, x: 0, y: 440, w: 320, h: 120, region: "ui", author: { label: "Owner" } },
], views: [{ name: "notes", x: 0, y: 440, w: 320, h: 120 }] });
const settle = () => act(async () => { for (let index = 0; index < 6; index++) await Promise.resolve(); });
const click = (element: Element | null | undefined) => act(async () => { (element as HTMLElement).click(); });
const viewer = () => document.querySelector<HTMLElement>("[data-testid='chat-canvas-viewer']");

function host(text = board("first")) {
  const files = { text, reads: [] as { path: string; kind: string; canvas?: string }[] };
  configureLocalArtifactLoader(async (path, kind, _tabId, canvas) => {
    files.reads.push({ path, kind, ...(canvas ? { canvas } : {}) });
    if (path === SRC) return { data: files.text, media_type: "application/json" };
    return { data: "data:image/png;base64,AA==", media_type: "image/png" };
  });
  return files;
}
const reset = () => { configureLocalArtifactLoader(null); };

test("a canvas file renders read-only through the preview loader, authorizes items through it, and opens in CanvasViewer", async () => {
  const view = await mount();
  const files = host();
  try {
    await view.render(<LocalArtifactScope tabId="owner"><RichMarkdown text={`<ds-canvas src="${SRC}" view="notes" />`} /></LocalArtifactScope>);
    await settle();
    assert.deepEqual(files.reads.find((read) => read.path === SRC), { path: SRC, kind: "canvas" });
    assert.deepEqual(files.reads.find((read) => read.path === "/work/shot.png"), { path: "/work/shot.png", kind: "image", canvas: SRC }, "items are authorized through their canvas file");
    assert.ok(view.host.querySelector("[aria-label^='Open canvas Board']"));
    assert.ok(view.host.querySelector("[data-canvas-view-clip]"), "a card on a named view clips to that view");
    await click(view.host.querySelector("[aria-label^='Open canvas']"));
    const stage = viewer()!;
    assert.equal(stage.getAttribute("data-canvas-mode"), "modal");
    assert.ok(stage.querySelector("button[aria-label='Close canvas']"));
    assert.equal(stage.querySelector("[aria-label='Add note']"), null, "a chat canvas viewer is read-only");
    await click(stage.querySelector("[data-canvas-item='n'] [data-canvas-select]"));
    assert.equal(stage.querySelector("[data-canvas-resize]"), null);
  } finally { await view.close(); reset(); }
});

test("the opened viewer retries a failing item and recovers the same item", async () => {
  const view = await mount();
  const files = host();
  let available = false;
  let reads = 0;
  configureLocalArtifactLoader(async (path) => {
    if (path === SRC) return { data: files.text, media_type: "application/json" };
    reads++;
    if (!available) throw new Error("Fixture file access denied");
    return { data: "data:image/png;base64,AA==", media_type: "image/png" };
  });
  try {
    await view.render(<LocalArtifactScope tabId="owner"><RichMarkdown text={`<ds-canvas src="${SRC}" />`} /></LocalArtifactScope>);
    await settle();
    await click(view.host.querySelector("[aria-label^='Open canvas']"));
    await settle();
    const stage = viewer()!;
    const item = stage.querySelector("[data-canvas-item='shot']")!;
    const retry = () => item.querySelector<HTMLButtonElement>("button[aria-label='Retry shot.png']");
    assert.ok(retry(), "the interactive viewer exposes Retry");
    assert.equal(reads, 2, "preview and viewer each own their item read");
    await act(async () => { const button = retry()!; button.click(); button.click(); });
    await settle();
    assert.equal(reads, 3, "repeated clicks share the active read");
    assert.match(item.textContent ?? "", /Fixture file access denied/);
    assert.ok(retry(), "continuing denial remains actionable");
    available = true;
    await click(retry());
    await settle();
    assert.ok(stage.querySelector("[data-canvas-item='shot']") === item, "Retry preserves the mounted item");
    assert.equal(item.querySelector("img")?.getAttribute("src"), "data:image/png;base64,AA==");
    assert.equal(reads, 4);
  } finally { await view.close(); reset(); }
});

test("a retry from an old tab cannot overwrite or read through the new tab", async () => {
  const view = await mount();
  const files = host();
  const reads: string[] = [];
  let finish: (() => void) | undefined;
  configureLocalArtifactLoader(async (path, _kind, tabId, canvas) => {
    if (path === SRC) return { data: files.text, media_type: "application/json" };
    assert.equal(canvas, SRC);
    reads.push(tabId!);
    if (tabId === "owner") {
      if (reads.length <= 2) throw new Error("Not ready");
      await new Promise<void>((resolve) => { finish = resolve; });
    }
    return { data: `data:image/png;base64,${tabId === "owner" ? "AA==" : "BB=="}`, media_type: "image/png" };
  });
  try {
    const render = (tabId: string) => view.render(<LocalArtifactScope tabId={tabId}><RichMarkdown text={`<ds-canvas src="${SRC}" />`} /></LocalArtifactScope>);
    await render("owner");
    await settle();
    await click(view.host.querySelector("[aria-label^='Open canvas']"));
    await settle();
    const item = viewer()!.querySelector("[data-canvas-item='shot']")!;
    const retry = item.querySelector<HTMLButtonElement>("button[aria-label='Retry shot.png']")!;
    assert.ok(retry);
    await act(async () => { retry.click(); retry.click(); });
    assert.deepEqual(reads, ["owner", "owner", "owner"], "repeated clicks share the in-flight read");
    await render("other");
    await settle();
    const current = view.host.querySelector("[data-canvas-item='shot']")!;
    assert.equal(current.querySelector("img")?.getAttribute("src"), "data:image/png;base64,BB==");
    await act(async () => { finish!(); retry.click(); });
    await settle();
    assert.equal(current.querySelector("img")?.getAttribute("src"), "data:image/png;base64,BB==", "stale completion cannot replace the current tab's content");
    assert.deepEqual(reads, ["owner", "owner", "owner", "other"], "a detached retry cannot issue an old-tab read");
  } finally { await view.close(); reset(); }
});

test("legacy domios.canvas/1, unknown versions, missing format headers, and malformed JSON render the calm old-format notice without crashing", async () => {
  const cases = [
    ["/work/old-v1.canvas.json", JSON.stringify({ format: "domios.canvas/1", title: "Legacy", items: [{ kind: "note", markdown: "old" }] })],
    ["/work/future-v99.canvas.json", JSON.stringify({ format: "domios.canvas/99", items: [{ kind: "note", markdown: "future" }] })],
    ["/work/no-format.canvas.json", JSON.stringify({ title: "No header", items: [{ kind: "note", markdown: "missing" }] })],
    ["/work/malformed.canvas.json", "{"],
  ] as const;
  for (const [src, payload] of cases) {
    const view = await mount();
    configureLocalArtifactLoader(async (path) => {
      assert.equal(path, src);
      return { data: payload, media_type: "application/json" };
    });
    try {
      await view.render(<LocalArtifactScope tabId="owner"><RichMarkdown text={`<ds-canvas src="${src}" />`} /></LocalArtifactScope>);
      await settle();
      assert.equal(
        view.host.querySelector("[data-canvas-invalid] p")?.textContent,
        "This board uses an old format and cannot be shown.",
        src,
      );
      assert.equal(view.host.querySelector("[data-testid='chat-canvas-viewer']"), null, src);
    } finally {
      await view.close();
      reset();
    }
  }
});
