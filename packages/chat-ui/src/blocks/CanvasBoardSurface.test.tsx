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

  it("renders floating bottom board tools without Ask, supports multi-select, batch move/nudge, and owner-only Ctrl+Z undo", async () => {
    const batches: (readonly DsCanvasEdit[])[] = [];
    let holdCalls = 0;
    let releaseCalls = 0;
    const editor: CanvasEditor = {
      commit: (edit) => {
        batches.push([edit]);
        return true;
      },
      commitBatch: (edits) => {
        batches.push(edits);
        return true;
      },
      undo: () => false,
      redo: () => false,
      hold: () => {
        holdCalls += 1;
        return () => {
          releaseCalls += 1;
        };
      },
      retry: () => {},
      failure: null,
    };

    const board: DsCanvas = {
      title: "Tools Test",
      revision: 1,
      regions: [],
      items: [
        { id: "n1", kind: "note", markdown: "One", x: 10, y: 20, w: 200, h: 120 },
        { id: "n2", kind: "note", markdown: "Two", x: 260, y: 20, w: 200, h: 120 },
        { id: "n3", kind: "note", markdown: "Three", x: 520, y: 20, w: 200, h: 120 },
      ],
      views: [],
    };

    localStorage.removeItem("domios.canvas.tool");
    await act(async () => {
      root.render(<CanvasBoardSurface canvas={board} mode="app" editor={editor} mac={false} />);
    });
    await settle();

    // Header has no zoom controls or Add note; bottom bar has board-tools id and no Ask button.
    const header = host.querySelector("header");
    expect(header?.querySelector("[data-testid='canvas-zoom-fit']")).toBeNull();
    expect(header?.querySelector("button[aria-label='Add note']")).toBeNull();

    const toolbar = host.querySelector<HTMLElement>("[role='toolbar'][aria-label='Board tools']");
    expect(toolbar).not.toBeNull();
    expect(toolbar?.getAttribute("data-agent-id")).toBe("board-tools");
    expect(toolbar?.querySelector("button[aria-label*='Ask']")).toBeNull();
    expect(host.querySelector("[data-canvas-item='n1']")?.getAttribute("data-agent-id")).toBe("item:n1");

    // Default tool is Select; H switches to Hand, V back to Select; Space temporarily shows Hand pressed.
    const selectBtn = host.querySelector<HTMLButtonElement>("[data-testid='canvas-tool-select']")!;
    const handBtn = host.querySelector<HTMLButtonElement>("[data-testid='canvas-tool-hand']")!;
    expect(selectBtn.getAttribute("aria-pressed")).toBe("true");
    expect(handBtn.getAttribute("aria-pressed")).toBe("false");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyH", key: "h", bubbles: true }));
    });
    expect(handBtn.getAttribute("aria-pressed")).toBe("true");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyV", key: "v", bubbles: true }));
    });
    expect(selectBtn.getAttribute("aria-pressed")).toBe("true");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", key: " ", bubbles: true }));
    });
    expect(handBtn.getAttribute("aria-pressed")).toBe("true");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keyup", { code: "Space", key: " ", bubbles: true }));
    });
    expect(selectBtn.getAttribute("aria-pressed")).toBe("true");

    // Ctrl+A selects all 3 items, announces via aria-live, and hides resize handles on multi-selection.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyA", key: "a", ctrlKey: true, bubbles: true }));
    });
    expect(host.querySelectorAll("[data-canvas-item][data-selected='true']")).toHaveLength(3);
    expect(host.querySelector("[data-testid='canvas-selection-live']")?.textContent).toBe("3 items selected");
    expect(host.querySelectorAll("[data-canvas-resize]")).toHaveLength(0);

    // Shift+ArrowRight nudges all 3 items by 10 board units as ONE ops batch, and Ctrl+Z undoes that batch.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { code: "ArrowRight", key: "ArrowRight", shiftKey: true, bubbles: true }));
    });
    expect(batches).toHaveLength(1);
    expect(batches[0]).toEqual([
      { kind: "frame", id: "n1", frame: { x: 20, y: 20 } },
      { kind: "frame", id: "n2", frame: { x: 270, y: 20 } },
      { kind: "frame", id: "n3", frame: { x: 530, y: 20 } },
    ]);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyZ", key: "z", ctrlKey: true, bubbles: true }));
    });
    expect(batches).toHaveLength(2);
    expect(batches[1]).toEqual([
      { kind: "frame", id: "n1", frame: { x: 10, y: 20 } },
      { kind: "frame", id: "n2", frame: { x: 260, y: 20 } },
      { kind: "frame", id: "n3", frame: { x: 520, y: 20 } },
    ]);

    // Roving tabindex: ArrowRight moves focus to Hand button.
    selectBtn.focus();
    await act(async () => {
      selectBtn.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(document.activeElement).toBe(handBtn);
    expect(handBtn.tabIndex).toBe(0);
    expect(selectBtn.tabIndex).toBe(-1);

    // Escape clears selection; clicking single item shows resize handle.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { code: "Escape", key: "Escape", bubbles: true }));
    });
    expect(host.querySelectorAll("[data-canvas-item][data-selected='true']")).toHaveLength(0);
    expect(holdCalls).toBe(releaseCalls);
  });

  it("hugs rounded note cards with a 2px selection ring, drops host-frame header icons, and seats/dedupes region claim chips", async () => {
    const board: DsCanvas = {
      title: "Polish Check",
      revision: 1,
      regions: [
        { id: "r-named", name: "Iris review", owner_label: "Iris", x: 0, y: 0, w: 480, h: 320 },
        { id: "r-separate", name: "Backend", owner_label: "Sora", x: 520, y: 0, w: 480, h: 320, color: "#38bdf8" },
      ],
      items: [
        { id: "n1", kind: "note", markdown: "Rounded card", x: 24, y: 48, w: 320, h: 160, region: "r-named" },
        { id: "h1", kind: "html", html: "<p>Square</p>", x: 544, y: 48, w: 320, h: 160, region: "r-separate" },
      ],
      views: [],
    };

    await act(async () => {
      root.render(<CanvasBoardSurface canvas={board} mode="app" />);
    });
    await settle();

    // App mode inside host frame drops the inner header icon; modal/standalone keeps CanvasGlyph.
    expect(host.querySelector("header [data-canvas-header-icon]")).toBeNull();

    // Region without explicit color uses muted border token; region with explicit hue keeps it.
    const namedRegion = host.querySelector<HTMLElement>("[data-canvas-region='r-named']")!;
    const separateRegion = host.querySelector<HTMLElement>("[data-canvas-region='r-separate']")!;
    expect(namedRegion.style.borderColor).toBe("var(--ct-border)");
    expect(separateRegion.style.borderColor).toMatch(/#38bdf8|rgb\(56,\s*189,\s*248\)/i);

    // Region claim chip drops when the label already names the agent, and seats inside top-left padding when shown.
    expect(namedRegion.querySelector("[data-canvas-region-claim-chip]")).toBeNull();
    expect(separateRegion.querySelector("[data-canvas-region-claim-chip='Sora']")?.textContent).toBe("Sora");
    expect(separateRegion.className).toContain("px-2.5");
    expect(separateRegion.className).toContain("pt-2");

    // Selecting a rounded note carries the card's border-radius and 2px outline offset so the ring hugs corners.
    const noteEl = host.querySelector<HTMLElement>("[data-canvas-item='n1']")!;
    const htmlEl = host.querySelector<HTMLElement>("[data-canvas-item='h1']")!;
    await act(async () => {
      noteEl.click();
    });
    expect(noteEl.getAttribute("data-selected")).toBe("true");
    expect(noteEl.style.borderRadius).toBe("var(--radius-md, 6px)");
    expect(noteEl.style.outlineOffset).toBe("2px");

    await act(async () => {
      htmlEl.click();
    });
    expect(htmlEl.getAttribute("data-selected")).toBe("true");
    expect(htmlEl.style.borderRadius).toBe("");
    expect(htmlEl.style.outlineOffset).toBe("2px");

    // Standalone modal view and explicit inline embed view show the Canvas glyph.
    await act(async () => {
      root.render(<CanvasBoardSurface canvas={board} mode="modal" onClose={() => {}} />);
    });
    await settle();
    expect(host.querySelector("header [data-canvas-header-icon]")).not.toBeNull();

    await act(async () => {
      root.render(<CanvasBoardSurface canvas={board} mode="app" showHeaderIcon />);
    });
    await settle();
    expect(host.querySelector("header [data-canvas-header-icon]")).not.toBeNull();
  });
});
