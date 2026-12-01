import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { DsCanvas, DsCanvasEdit } from "@codeterm/chat-core";
import { CanvasBoardSurface } from "./CanvasBoardSurface";
import type { CanvasEditor } from "./canvasEditing";
import { configureLocalArtifactLoader } from "../localArtifactLoader";
import { configureHtmlFileLoader } from "../htmlFileLoader";
import { clearMediaLeaseCache, configureMediaLeaseLoader } from "./mediaLease";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ALL_NINE_KINDS_BOARD: DsCanvas = {
  title: "All Nine Kinds",
  revision: 2,
  regions: [
    { id: "r-ui", name: "UI", owner_tab_id: "tab_1", owner_label: "Milo", x: 0, y: 0, w: 1100, h: 720, color: "#38bdf8" },
  ],
  items: [
    { id: "i-img", kind: "image", src: "/work/a.png", x: 0, y: 0, w: 320, h: 200, region: "r-ui", author: { tab_id: "tab_1", label: "Milo" } },
    { id: "i-html", kind: "html", html: "<p>Hello HTML</p>", x: 360, y: 0, w: 320, h: 200 },
    { id: "i-page", kind: "page", src: "/work/page.html", x: 720, y: 0, w: 320, h: 200 },
    { id: "i-doc", kind: "document", src: "/work/readme.md", x: 0, y: 240, w: 320, h: 200 },
    { id: "i-note", kind: "note", markdown: "Note body", x: 360, y: 240, w: 320, h: 200, author: { label: "Owner" } },
    { id: "i-audio", kind: "audio", src: "/work/clip.mp3", label: "Voice clip", x: 720, y: 240, w: 320, h: 110 },
    { id: "i-video", kind: "video", src: "/work/clip.mp4", label: "Turntable", x: 0, y: 480, w: 320, h: 200 },
    { id: "i-model", kind: "model3d", src: "/work/mesh.glb", label: "Crystal", x: 360, y: 480, w: 320, h: 200 },
    { id: "i-compare", kind: "compare", before: "/work/before.png", after: "/work/after.png", label: "Before/After", x: 720, y: 480, w: 320, h: 200 },
  ],
  views: [],
};

const settle = () =>
  act(async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  });

describe("CanvasBoardSurface", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    configureLocalArtifactLoader(async (path, kind) => {
      if (kind === "image") return { data: "data:image/png;base64,AA==", media_type: "image/png" };
      return { data: `# Document ${path}`, media_type: "text/markdown" };
    });
    configureHtmlFileLoader(async () => "<div>Page preview</div>");
    configureMediaLeaseLoader(async (_tabId, path) => `./api/boards/b1/media?path=${encodeURIComponent(path)}`);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    configureLocalArtifactLoader(null);
    configureHtmlFileLoader(null);
    configureMediaLeaseLoader(null);
    clearMediaLeaseCache();
  });

  it("renders all 9 item kinds in app hosting mode without a modal close button and with custom header slots", async () => {
    await act(async () => {
      root.render(
        <CanvasBoardSurface
          canvas={ALL_NINE_KINDS_BOARD}
          mode="app"
          headerLeading={<select aria-label="Board selector"><option>All Nine Kinds</option></select>}
          headerActions={<button type="button" aria-label="Canvas help">?</button>}
        />,
      );
    });
    await settle();

    const surface = host.querySelector("[data-testid='canvas-board-surface']");
    expect(surface).not.toBeNull();
    expect(surface?.getAttribute("data-canvas-mode")).toBe("app");
    expect(host.querySelector("button[aria-label='Close canvas']")).toBeNull();
    expect(host.querySelector("select[aria-label='Board selector']")).not.toBeNull();
    expect(host.querySelector("button[aria-label='Canvas help']")).not.toBeNull();

    for (const item of ALL_NINE_KINDS_BOARD.items) {
      expect(host.querySelector(`[data-canvas-item='${item.id}']`), `item ${item.id} (${item.kind})`).not.toBeNull();
    }
    expect(host.querySelector("[data-canvas-item='i-img'] img")?.getAttribute("src")).toBe("data:image/png;base64,AA==");
    expect(host.querySelector("[data-canvas-item='i-note']")?.textContent).toContain("Note body");
    expect(host.querySelector("[data-canvas-item='i-doc']")?.textContent).toContain("Document /work/readme.md");
  });

  it("renders modal close control in modal mode and forwards editor ops when an editor is supplied", async () => {
    const onClose = vi.fn();
    const commits: DsCanvasEdit[] = [];
    const editor: CanvasEditor = {
      commit: (edit) => {
        commits.push(edit);
        return true;
      },
      undo: () => true,
      redo: () => true,
      hold: () => () => {},
      retry: () => {},
      failure: null,
    };

    const board: DsCanvas = {
      title: "Editable",
      revision: 1,
      regions: [
        { id: "r1", name: "Backend", owner_label: "Sora", x: 0, y: 0, w: 480, h: 320 },
        { id: "r2", name: "Frontend", owner_label: "Milo", x: 560, y: 0, w: 480, h: 320 },
      ],
      items: [{ id: "n1", kind: "note", markdown: "First", x: 24, y: 48, w: 320, h: 180, region: "r1", author: { label: "Sora" } }],
      views: [],
    };

    await act(async () => {
      root.render(<CanvasBoardSurface canvas={board} mode="modal" onClose={onClose} editor={editor} />);
    });
    await settle();

    // Regions layer, owner labels, item author attribution, and region pager render identically.
    expect(host.querySelector("[data-canvas-regions-layer]")).not.toBeNull();
    expect(host.querySelector("[data-canvas-region='r1']")?.textContent).toContain("Backend");
    expect(host.querySelector("[data-canvas-region='r1']")?.textContent).toContain("Sora");
    expect(host.querySelector("[data-canvas-region='r2']")?.textContent).toContain("Frontend");
    expect(host.querySelector("[data-canvas-item='n1'] [data-canvas-item-author='Sora']")?.textContent).toBe("Sora");
    const nextRegion = host.querySelector<HTMLButtonElement>("button[aria-label='Next region']");
    expect(nextRegion).not.toBeNull();
    await act(async () => {
      nextRegion?.click();
    });
    expect(host.querySelector("nav[aria-label='Canvas regions']")?.textContent).toContain("Backend · Sora");

    const closeBtn = host.querySelector<HTMLButtonElement>("button[aria-label='Close canvas']");
    expect(closeBtn).not.toBeNull();
    await act(async () => {
      closeBtn?.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    const addNoteBtn = host.querySelector<HTMLButtonElement>("button[aria-label='Add note']");
    expect(addNoteBtn).not.toBeNull();
    await act(async () => {
      addNoteBtn?.click();
    });
    expect(commits.length).toBe(1);
    expect(commits[0]?.kind).toBe("insert");
  });
});
