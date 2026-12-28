import assert from "node:assert/strict";
import test from "node:test";
import { act } from "react";
import { RichMarkdown, LocalArtifactScope, configureLocalArtifactLoader, mount } from "../dsBlocks.testdata";
import { configureLocalArtifactOpener } from "../localArtifactLoader";
import { configureMarkdownLocalFileOpener } from "../MarkdownLink";
import { LocalArtifactBlock } from "../LocalArtifactBlock";
import type { LocalPreviewFile } from "../localArtifactLoader";

const card = (tabId = "owner") => <LocalArtifactScope tabId={tabId}><RichMarkdown text={'<ds-document src="/work/report.pdf" />'} /></LocalArtifactScope>;

// A real Response body streams over several tasks, longer than one act() waits.
const pdfResponse = async () => ({ blob: async () => new Blob(["%PDF-1.7\n"], { type: "application/pdf" }) }) as Response;

test("either expand entry remembers the request while PDF metadata is still loading", async () => {
  const originalFetch = globalThis.fetch;
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  const originalViewer = Object.getOwnPropertyDescriptor(navigator, "pdfViewerEnabled");
  Object.defineProperty(navigator, "pdfViewerEnabled", { configurable: true, value: true });
  URL.createObjectURL = () => "blob:expanded-pdf";
  URL.revokeObjectURL = () => {};
  globalThis.fetch = pdfResponse;
  try {
    for (const external of [false, true]) {
      const view = await mount();
      const reads: string[] = [];
      let resolveInfo!: (file: LocalPreviewFile) => void;
      configureLocalArtifactLoader(async (_path, kind) => {
        reads.push(kind);
        if (kind === "pdf-info") return new Promise<LocalPreviewFile>(resolve => { resolveInfo = resolve; });
        return { data: "data:application/pdf;base64,JVBERi0xLjcK", media_type: "application/pdf" };
      });
      const render = (request = 0) => <LocalArtifactScope tabId="owner"><LocalArtifactBlock directive={{ kind: "document", path: "/work/report.pdf" }} fullscreenRequest={request} renderMarkdown={text => text} /></LocalArtifactScope>;
      try {
        await view.render(render());
        assert.deepEqual(reads, ["pdf-info"]);
        if (external) await view.render(render(1));
        else await act(async () => view.host.querySelector<HTMLButtonElement>('[aria-label="Fullscreen report.pdf"]')!.click());
        assert.deepEqual(reads, ["pdf-info"]);
        await act(async () => resolveInfo({ data: JSON.stringify({ size: 12, limit: 32 * 1024 * 1024 }), media_type: "application/json" }));
        assert.deepEqual(reads, ["pdf-info", "document"]);
        assert.equal(document.querySelector('[aria-modal="true"] iframe')?.getAttribute("src"), "blob:expanded-pdf");
      } finally { await view.close(); }
    }
  } finally {
    configureLocalArtifactLoader(null);
    globalThis.fetch = originalFetch;
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
    if (originalViewer) Object.defineProperty(navigator, "pdfViewerEnabled", originalViewer);
    else Reflect.deleteProperty(navigator, "pdfViewerEnabled");
  }
});

test("PDF card reads only metadata until Show, leaves wheel input to chat, and releases its blob", async () => {
  const view = await mount();
  const reads: string[] = [];
  const revoked: string[] = [];
  const originalFetch = globalThis.fetch;
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  const originalViewer = Object.getOwnPropertyDescriptor(navigator, "pdfViewerEnabled");
  Object.defineProperty(navigator, "pdfViewerEnabled", { configurable: true, value: true });
  URL.createObjectURL = () => "blob:pdf-fixture";
  URL.revokeObjectURL = url => { revoked.push(url); };
  globalThis.fetch = pdfResponse;
  configureLocalArtifactLoader(async (_path, kind) => {
    reads.push(kind);
    return kind === "pdf-info"
      ? { data: JSON.stringify({ size: 12, limit: 32 * 1024 * 1024 }), media_type: "application/json" }
      : { data: "data:application/pdf;base64,JVBERi0xLjcK", media_type: "application/pdf" };
  });
  try {
    await view.render(card());
    assert.deepEqual(reads, ["pdf-info"]);
    assert.ok(view.host.textContent?.includes("report.pdf"));
    assert.ok(view.host.textContent?.includes("12 bytes"));
    assert.equal(view.host.querySelector("iframe"), null);
    const region = view.host.querySelector<HTMLElement>('[role="region"][aria-label="report.pdf"]')!;
    const reserved = region.getAttribute("style");
    assert.equal(region.style.height, "320px");
    const wheel = new Event("wheel", { bubbles: true, cancelable: true });
    let chatWheel = 0;
    view.host.addEventListener("wheel", () => { chatWheel++; });
    view.host.querySelector("section")!.dispatchEvent(wheel);
    assert.equal(chatWheel, 1);
    assert.equal(wheel.defaultPrevented, false);
    const show = Array.from(view.host.querySelectorAll("button")).find(button => button.textContent === "Show")!;
    assert.ok(show);
    await act(async () => show.click());
    assert.deepEqual(reads, ["pdf-info", "document"]);
    assert.equal(view.host.querySelector("iframe")?.getAttribute("src"), "blob:pdf-fixture");
    assert.equal(region.getAttribute("style"), reserved, "Show swaps the content inside its already reserved destination");
    await view.render(card("other"));
    assert.equal(view.host.querySelector("iframe"), null);
    assert.deepEqual(reads, ["pdf-info", "document", "pdf-info"]);
    assert.deepEqual(revoked, ["blob:pdf-fixture"]);
    await view.render(null);
    assert.deepEqual(revoked, ["blob:pdf-fixture"]);
  } finally {
    await view.close();
    configureLocalArtifactLoader(null);
    globalThis.fetch = originalFetch;
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
    if (originalViewer) Object.defineProperty(navigator, "pdfViewerEnabled", originalViewer);
    else Reflect.deleteProperty(navigator, "pdfViewerEnabled");
  }
});

test("PDF cards without a viewer or above the limit retain metadata and existing file actions without an error", async () => {
  const view = await mount();
  const originalViewer = Object.getOwnPropertyDescriptor(navigator, "pdfViewerEnabled");
  const reads: string[] = [];
  configureLocalArtifactOpener(async () => {}, () => true);
  try {
    for (const [available, size] of [[false, 12], [true, 33 * 1024 * 1024]] as const) {
      Object.defineProperty(navigator, "pdfViewerEnabled", { configurable: true, value: available });
      configureLocalArtifactLoader(async (_path, kind) => {
        reads.push(kind);
        return { data: JSON.stringify({ size, limit: 32 * 1024 * 1024 }), media_type: "application/json" };
      });
      await view.render(card());
      assert.equal(view.host.querySelector("iframe"), null);
      assert.equal(view.host.querySelector('[role="alert"]'), null);
      assert.ok(view.host.textContent?.includes("report.pdf"));
      assert.ok(view.host.textContent?.includes(available ? "34.6 MB" : "12 bytes"));
      assert.ok(Array.from(view.host.querySelectorAll("a")).some(link => link.textContent === "Open"));
      assert.equal(Array.from(view.host.querySelectorAll("button")).some(button => button.textContent === "Show"), false);
      const actions = view.host.querySelector<HTMLButtonElement>('[aria-label="Actions for report.pdf"]')!;
      await act(async () => actions.click());
      const reveal = document.querySelector<HTMLButtonElement>('[aria-label="Reveal report.pdf"]');
      assert.ok(reveal);
      assert.equal(reveal.disabled, false);
      await view.render(null);
    }
    assert.deepEqual(reads, ["pdf-info", "pdf-info"]);
  } finally {
    await view.close();
    configureLocalArtifactLoader(null);
    configureLocalArtifactOpener(null);
    if (originalViewer) Object.defineProperty(navigator, "pdfViewerEnabled", originalViewer);
    else Reflect.deleteProperty(navigator, "pdfViewerEnabled");
  }
});

test("a PDF on another computer uses the existing scoped file opener and cannot reveal locally", async () => {
  const view = await mount();
  const opened: Array<[string, string | undefined]> = [];
  const path = "/work/a #1%.pdf";
  configureLocalArtifactLoader(async () => ({ data: JSON.stringify({ size: 12, limit: 32 * 1024 * 1024 }), media_type: "application/json" }));
  configureMarkdownLocalFileOpener((target, tabId) => { opened.push([target, tabId]); return true; });
  configureLocalArtifactOpener(async () => { throw new Error("must not reveal remote files locally"); }, () => false);
  try {
    await view.render(<LocalArtifactScope tabId="peer:owner"><RichMarkdown text={`<ds-document src="${path}" />`} /></LocalArtifactScope>);
    const open = Array.from(view.host.querySelectorAll("a")).find(link => link.textContent === "Open")!;
    await act(async () => open.click());
    assert.deepEqual(opened, [[path, "peer:owner"]]);
    const actions = view.host.querySelector<HTMLButtonElement>('[aria-label="Actions for a #1%.pdf"]')!;
    await act(async () => actions.click());
    assert.equal(document.querySelector<HTMLButtonElement>('[aria-label="Reveal a #1%.pdf"]')?.disabled, true);
  } finally {
    await view.close();
    configureLocalArtifactLoader(null);
    configureLocalArtifactOpener(null);
    configureMarkdownLocalFileOpener(null);
  }
});
