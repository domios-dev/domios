import assert from "node:assert/strict";
import { Window } from "happy-dom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ToolEvent } from "@codeterm/chat-core";
import { MessageBubble } from "./MessageBubble";
import { AttachmentStrip } from "./AttachmentStrip";
import { ToolImageResult } from "./toolcard/ToolImageResult";
import { ToolOutputContent } from "./ToolOutputContent";
import { ImageFullscreen } from "./ImageFullscreen";
import { configureLocalArtifactLoader } from "./localArtifactLoader";

const browser = new Window({ url: "http://localhost/omitted-image" });
Object.defineProperties(globalThis, {
  window: { configurable: true, value: browser }, document: { configurable: true, value: browser.document },
  navigator: { configurable: true, value: browser.navigator }, HTMLElement: { configurable: true, value: browser.HTMLElement },
  Element: { configurable: true, value: browser.Element },
  Node: { configurable: true, value: browser.Node }, IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
});

async function run() {
  const marker = "[image omitted: 20971520 bytes]";
  const attachment = { id: "omitted", mimeType: "image/png", data: marker, path: "/own/image.png" };
  let loads = 0;
  configureLocalArtifactLoader(async () => { loads++; throw new Error("An omitted body must not trigger a fallback fetch"); });
  const host = document.createElement("main"); document.body.append(host);
  const root = createRoot(host);
  const tool = { id: "tool", kind: "image", phase: "result", status: "success", message: {
    id: "tool", type: "image", content: "", imageMimeType: "image/png", imageData: marker,
  } } as ToolEvent;
  try {
    for (const width of [768, 366]) {
      host.style.width = `${width}px`;
      await act(async () => root.render(<>
        <MessageBubble message={{ id: "native", type: "image", content: "", imageMimeType: "image/png", imageData: marker }} />
        <MessageBubble message={{ id: "user", type: "user", content: "Attached", attachments: [attachment] }} />
        <AttachmentStrip images={[attachment]} files={[]} captioned={false} />
        <ToolImageResult events={[tool]} />
        <ToolOutputContent text={JSON.stringify({ type: "image", source: { media_type: "image/png", data: marker } })} />
        <ImageFullscreen image={{ name: "omitted", src: `data:image/png;base64,${marker}` }} anchorRef={{ current: host }} onClose={() => { throw new Error("No viewer opens"); }} />
      </>));
      const cards = host.querySelectorAll<HTMLElement>('[data-testid="chat-omitted-image"]');
      assert.equal(cards.length, 5);
      for (const card of cards) {
        assert.match(card.textContent ?? "", /20\.0 MB/);
        assert.equal(card.style.height, "56px");
        assert.equal(card.querySelector("img,button,a"), null);
        await act(async () => card.click());
      }
      assert.equal(host.querySelector("img,[download]"), null);
      assert.equal(document.querySelector('[role="dialog"]'), null);
      assert.equal(host.textContent?.includes(marker), false);
      assert.equal(loads, 0);
    }
    // A mixed viewed run keeps one capacity/fetch/navigation owner for all available images.
    let galleryWidth = 800;
    const widthDescriptor = Object.getOwnPropertyDescriptor(browser.HTMLElement.prototype, "clientWidth");
    Object.defineProperty(browser.HTMLElement.prototype, "clientWidth", { configurable: true, get: () => galleryWidth });
    const paths = Array.from({ length: 31 }, (_, index) => `/available-${index + 1}.png`);
    const series: ToolEvent[] = [
      { ...tool, richResult: { kind: "image", origin: "viewed", path: "/omitted.png" } },
      ...paths.map((path, index) => ({ ...tool, id: `available-${index}`, richResult: { kind: "image" as const, origin: "viewed" as const, path },
        message: { ...tool.message, id: `available-${index}`, imageData: undefined } })),
    ];
    try {
      for (const width of [800, 366]) {
        galleryWidth = width;
        const reads: string[] = [];
        configureLocalArtifactLoader(async path => { reads.push(path); return { data: "data:image/png;base64,AA==", media_type: "image/png" }; });
        await act(async () => root.render(<ToolImageResult key={width} events={series} />));
        const visible = width <= 480 ? 3 : Math.floor((width + 8) / 200) - 1;
        assert.deepEqual(reads, paths.slice(0, visible), "only shared-gallery visible slots are fetched before opening");
        assert.equal(host.querySelectorAll('[data-testid="chat-ds-image"]').length, 1);
        assert.equal(host.querySelectorAll('[data-testid="chat-omitted-image"]').length, 1);
        assert.equal(host.querySelector('.ct-viewed-more')?.textContent, `+${paths.length - visible}`);
        await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Fullscreen available-1.png"]')!.click());
        const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
        assert(dialog.querySelector('[aria-label="Image gallery"]'));
        assert.match(dialog.textContent ?? "", /1 \/ 31/);
        await act(async () => dialog.querySelector<HTMLButtonElement>('[aria-label="Next image"]')!.click());
        assert(dialog.querySelector('[aria-label="Image available-2.png"]'), "the same viewer navigates between available members");
        assert.match(dialog.textContent ?? "", /2 \/ 31/);
        await act(async () => dialog.querySelector<HTMLButtonElement>('[aria-label="Previous image"]')!.click());
        assert.match(dialog.textContent ?? "", /1 \/ 31/);
        assert.equal(reads.includes("/omitted.png"), false);
        assert.equal(dialog.textContent?.includes("omitted.png"), false);
        assert.equal(dialog.querySelector(`img[src*="image omitted"]`), null);
        await act(async () => dialog.querySelector<HTMLButtonElement>('[aria-label="Close image"]')!.click());
      }
    } finally {
      if (widthDescriptor) Object.defineProperty(browser.HTMLElement.prototype, "clientWidth", widthDescriptor);
      else Reflect.deleteProperty(browser.HTMLElement.prototype, "clientWidth");
    }
  } finally { await act(async () => root.unmount()); host.remove(); configureLocalArtifactLoader(null); await browser.happyDOM.abort(); }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
