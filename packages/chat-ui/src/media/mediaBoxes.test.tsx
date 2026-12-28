import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { VideoBlock } from "../blocks/VideoBlock";
import { clearMediaLeaseCache, configureMediaLeaseLoader } from "../blocks/mediaLease";
import { LocalArtifactBlock } from "../LocalArtifactBlock";
import { LocalArtifactScope } from "../LocalArtifactScope";
import { configureLocalArtifactLoader, type LocalPreviewFile } from "../localArtifactLoader";
import type { ProbedMedia } from "./mediaSizeModel";
import { configureMediaSizeProbe } from "./mediaSizeStore";
import { ChatRowUiScopeProvider } from "../chatRowUiState";

const window = new Window();
for (const key of ["window", "document", "HTMLElement", "Element", "Node", "localStorage"] as const) {
  Object.defineProperty(globalThis, key, { value: key === "window" ? window : (window as unknown as Record<string, unknown>)[key], configurable: true });
}
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const file: LocalPreviewFile = { data: "data:image/png;base64,AA==", media_type: "image/png" };
const PORTRAIT = { width: 1170, height: 2532 };
/** 148 by 320: the box of that portrait picture. */
const PORTRAIT_RATIO = "aspect-ratio: 0.4625";
const sizesOf = (size: { width: number; height: number }) => async (_tab: string, paths: string[]): Promise<ProbedMedia[]> =>
  paths.map((path) => ({ path, ...size }));
const settle = () => act(() => new Promise<void>((resolve) => setImmediate(resolve)));

async function mount(node: React.ReactNode, rowKey: string | null = null) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<LocalArtifactScope tabId="media-tab"><ChatRowUiScopeProvider rowKey={rowKey}>{node}</ChatRowUiScopeProvider></LocalArtifactScope>));
  return { host, unmount: async () => { await act(async () => root.unmount()); host.remove(); } };
}

const picture = (path: string, paths?: string[]) => (
  <LocalArtifactBlock directive={{ kind: "image", path, paths }} renderMarkdown={() => null} />
);
const frame = (host: HTMLElement) => host.querySelector("button[aria-label^=Fullscreen]")!.getAttribute("style")!;
const loading = (host: HTMLElement, name: string) => host.querySelector(`[role="status"][aria-label="Loading ${name}"]`);
const decode = (host: HTMLElement) =>
  act(async () => { host.querySelector("img")!.dispatchEvent(new window.Event("load") as unknown as Event); });

afterEach(() => {
  configureLocalArtifactLoader(null);
  configureMediaLeaseLoader(null);
  clearMediaLeaseCache();
  localStorage.clear();
  // Also forgets this session's sizes and answers.
  configureMediaSizeProbe(null);
});

test("the first-paint box stays unchanged when the size answer and picture arrive", async () => {
  let deliver!: (value: LocalPreviewFile) => void;
  configureLocalArtifactLoader(() => new Promise((resolve) => { deliver = resolve; }));
  configureMediaSizeProbe(sizesOf(PORTRAIT));
  const view = await mount(picture("/work/shot.png"));
  const reserved = frame(view.host);
  await settle();
  assert(loading(view.host, "shot.png"));
  assert.equal(frame(view.host), reserved);
  await act(async () => deliver(file));
  await decode(view.host);
  assert.equal(frame(view.host), reserved);
  assert.equal(loading(view.host, "shot.png"), null);
  await view.unmount();
});

test("the same transcript row keeps its initial frame after late dimensions and page remount", async () => {
  configureLocalArtifactLoader(async () => file);
  configureMediaSizeProbe(sizesOf(PORTRAIT));
  const first = await mount(picture("/work/row-sized.png"), "same-message");
  const before = frame(first.host);
  const width = first.host.querySelector("figure")!.style.width;
  await settle();
  await decode(first.host);
  await first.unmount();
  const again = await mount(picture("/work/row-sized.png"), "same-message");
  assert.equal(frame(again.host), before);
  assert.equal(again.host.querySelector("figure")!.style.width, width);
  await again.unmount();
});

test("a picture seen before has its box at first paint, without waiting for an answer", async () => {
  configureLocalArtifactLoader(async () => file);
  configureMediaSizeProbe(sizesOf(PORTRAIT));
  const first = await mount(picture("/work/shot.png"));
  await settle();
  await first.unmount();
  configureLocalArtifactLoader(() => new Promise(() => {}));
  // A new session: only the stored size can answer, and nothing needs asking.
  let asks = 0;
  configureMediaSizeProbe(async () => { asks += 1; return []; });
  const again = await mount(picture("/work/shot.png"));
  assert(frame(again.host).includes(PORTRAIT_RATIO), frame(again.host));
  await settle();
  assert.equal(asks, 0);
  await again.unmount();
});

test("a picture that beats the size answer is shown at once and keeps its box", async () => {
  let answer!: (media: ProbedMedia[]) => void;
  configureLocalArtifactLoader(async () => file);
  configureMediaSizeProbe(() => new Promise((resolve) => { answer = resolve; }));
  const view = await mount(picture("/work/shot.png"));
  await settle();
  const reserved = frame(view.host);
  await decode(view.host);
  assert.equal(loading(view.host, "shot.png"), null);
  await act(async () => answer([{ path: "/work/shot.png", ...PORTRAIT }]));
  await settle();
  assert.equal(frame(view.host), reserved);
  await view.unmount();
});

test("a file is asked about once per session, even when the answer is empty", async () => {
  let asks = 0;
  configureLocalArtifactLoader(async () => file);
  configureMediaSizeProbe(async () => { asks += 1; return []; });
  for (let shown = 0; shown < 3; shown += 1) {
    const view = await mount(picture("/work/unmeasured.png"));
    await settle();
    await view.unmount();
  }
  assert.equal(asks, 1);
});

test("pictures mounted together ask for their sizes once", async () => {
  const asked: string[][] = [];
  configureLocalArtifactLoader(async () => file);
  configureMediaSizeProbe(async (_tab, paths) => { asked.push(paths); return []; });
  const paths = ["/work/a.png", "/work/b.png"];
  const view = await mount(picture(paths[0], paths));
  await settle();
  assert.deepEqual(asked, [paths]);
  await view.unmount();
});

test("an unavailable picture stays still and says why", async () => {
  let refuse!: (error: Error) => void;
  configureLocalArtifactLoader(() => new Promise((_resolve, reject) => { refuse = reject; }));
  configureMediaSizeProbe(async () => []);
  const view = await mount(picture("/work/gone.png"));
  const reserved = frame(view.host);
  const width = view.host.querySelector("figure")!.style.width;
  await act(async () => refuse(new Error("opaque reason")));
  await settle();
  assert(view.host.querySelector('[role="status"][aria-label="gone.png not available"]'));
  assert.equal(view.host.querySelector('[role="alert"]')!.textContent, "opaque reason");
  assert.equal(view.host.querySelector("img"), null);
  assert.equal(loading(view.host, "gone.png"), null);
  assert.equal(frame(view.host), reserved);
  assert.equal(view.host.querySelector("figure")!.style.width, width);
  await view.unmount();
});

test("a video keeps its first-paint shape for the view and takes its own shape next time", async () => {
  configureMediaLeaseLoader(async () => "blob:video");
  configureMediaSizeProbe(sizesOf({ width: 1080, height: 1920 }));
  const stage = (host: HTMLElement) => host.querySelector("video")!.parentElement!.getAttribute("style") ?? "";
  const first = await mount(<VideoBlock src="/work/clip.mp4" />);
  await settle();
  assert(!stage(first.host).includes("1080 / 1920"), stage(first.host));
  await first.unmount();
  const again = await mount(<VideoBlock src="/work/clip.mp4" />);
  await settle();
  assert(stage(again.host).includes("1080 / 1920"), stage(again.host));
  await again.unmount();
});
