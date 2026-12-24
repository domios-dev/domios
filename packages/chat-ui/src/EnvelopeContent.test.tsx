import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatAttachment, MessageSegment } from "@codeterm/chat-core";
import { EnvelopeContent } from "./EnvelopeContent";
import { LocalArtifactScope } from "./LocalArtifactScope";
import { configureLocalArtifactLoader } from "./localArtifactLoader";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const IMAGE_PATH = String.raw`C:\opaque\temp\42db73f0-sample.png`;
const IMAGE_PATH_TWO = String.raw`C:\opaque\temp\99ac12d0-second.png`;
const PNG_DATA = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const mounted: { root: Root; host: HTMLElement }[] = [];

beforeEach(() => {
  configureLocalArtifactLoader(vi.fn(async () => ({
    data: PNG_DATA,
    media_type: "image/png",
  })));
});

afterEach(async () => {
  configureLocalArtifactLoader(null);
  while (mounted.length > 0) {
    const entry = mounted.pop()!;
    await act(async () => entry.root.unmount());
    entry.host.remove();
  }
});

async function renderEnvelope(segments: readonly MessageSegment[], attachments: ChatAttachment[] = []): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  mounted.push({ root, host });
  await act(async () => {
    root.render(
      <LocalArtifactScope tabId="tab-1">
        <EnvelopeContent
          segments={segments}
          attachments={attachments}
          renderText={(text) => <span>{text}</span>}
          renderInlineText={(text) => <span>{text}</span>}
        />
      </LocalArtifactScope>,
    );
  });
  return host;
}

describe("EnvelopeContent attachment pairing", () => {
  it("pairs a pathless stored image attachment with its image segment without rendering an empty image button", async () => {
    const segments: MessageSegment[] = [
      { type: "text", text: "See attached " },
      { type: "attachment", kind: "image", path: IMAGE_PATH, label: "image1", reference: null, excerpt: null, status: null, body: "" },
    ];
    const attachments: ChatAttachment[] = [
      { id: "stored:img:1", mimeType: "image/png" },
    ];
    const host = await renderEnvelope(segments, attachments);
    const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-testid="chat-inline-attachment"]'));
    expect(buttons.map((button) => ({
      label: button.getAttribute("aria-label"),
      title: button.title,
    }))).toEqual([
      { label: "Open image 42db73f0-sample.png", title: IMAGE_PATH },
    ]);
  });

  it("pairs multiple pathless stored attachments in order in both plain and mixed-special segment flows", async () => {
    const segments: MessageSegment[] = [
      { type: "attachment", kind: "quote", path: "", label: "Quote", reference: "msg-1", excerpt: "earlier", status: null, body: "" },
      { type: "text", text: "Two images " },
      { type: "attachment", kind: "image", path: IMAGE_PATH, label: "image1", reference: null, excerpt: null, status: null, body: "" },
      { type: "text", text: " and " },
      { type: "attachment", kind: "image", path: IMAGE_PATH_TWO, label: "image2", reference: null, excerpt: null, status: null, body: "" },
    ];
    const attachments: ChatAttachment[] = [
      { id: "stored:img:1", mimeType: "image/png" },
      { id: "stored:img:2", mimeType: "image/png" },
    ];
    const host = await renderEnvelope(segments, attachments);
    const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-testid="chat-inline-attachment"]'));
    expect(buttons.map((button) => ({
      label: button.getAttribute("aria-label"),
      title: button.title,
    }))).toEqual([
      { label: "Open image 42db73f0-sample.png", title: IMAGE_PATH },
      { label: "Open image 99ac12d0-second.png", title: IMAGE_PATH_TWO },
    ]);
  });

  it("still renders a pathless image attachment when no image segment is present", async () => {
    const segments: MessageSegment[] = [{ type: "text", text: "Caption only" }];
    const attachments: ChatAttachment[] = [
      { id: "stored:img:1", mimeType: "image/png", data: PNG_DATA },
    ];
    const host = await renderEnvelope(segments, attachments);
    const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-testid="chat-inline-attachment"]'));
    expect(buttons).toHaveLength(1);
    expect(buttons[0].getAttribute("data-kind")).toBe("image");
  });

  it("renders path-only image tags without provider attachment blocks via the local loader", async () => {
    const segments: MessageSegment[] = [
      { type: "attachment", kind: "image", path: IMAGE_PATH, label: "shot1.png", reference: null, excerpt: null, status: null, body: "" },
      { type: "attachment", kind: "image", path: IMAGE_PATH_TWO, label: "shot2.png", reference: null, excerpt: null, status: null, body: "" },
      { type: "text", text: "Compare these" },
    ];
    const host = await renderEnvelope(segments, []);
    const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-testid="chat-inline-attachment"]'));
    expect(buttons.map((button) => ({
      kind: button.getAttribute("data-kind"),
      title: button.title,
    }))).toEqual([
      { kind: "image", title: IMAGE_PATH },
      { kind: "image", title: IMAGE_PATH_TWO },
    ]);
  });

  it("pairs a domios image tag with Codex path-only localImage or legacy history image without rendering two pictures", async () => {
    const segments: MessageSegment[] = [
      { type: "text", text: "Inspect " },
      { type: "attachment", kind: "image", path: IMAGE_PATH, label: "image1", reference: null, excerpt: null, status: null, body: "" },
    ];
    for (const attachment of [
      { id: "item-1-image-1", mimeType: "image/png", path: IMAGE_PATH },
      { id: "item-1-image-1", mimeType: "image/png", path: IMAGE_PATH, data: PNG_DATA },
    ] satisfies ChatAttachment[]) {
      const host = await renderEnvelope(segments, [attachment]);
      const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-testid="chat-inline-attachment"]'));
      expect(buttons.map((button) => ({
        kind: button.getAttribute("data-kind"),
        title: button.title,
      }))).toEqual([
        { kind: "image", title: IMAGE_PATH },
      ]);
    }
  });
});
