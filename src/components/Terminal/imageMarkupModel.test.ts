import { describe, expect, it, vi } from "vitest";
import {
  brushDabMetrics,
  canRedo,
  canUndo,
  clampMarkupSize,
  clearHistory,
  clientToImagePoint,
  constrainShapePoint,
  contrastEdgeColor,
  createHistory,
  createPalmGuard,
  createStrokeSampler,
  DEFAULT_MARKUP_COLOR,
  DEFAULT_TOOL_SIZES,
  eraserRadius,
  finishStrokeSampler,
  fitImageTransform,
  hasUnsavedMarks,
  hexToHsv,
  hsvToHex,
  isLightColor,
  isPenEraserEvent,
  markedCopyName,
  markedCopyType,
  MARKER_CHISEL_ANGLE,
  MARKER_OPACITY,
  markerWidth,
  MARKUP_PALETTE,
  markupScale,
  naturalImageTransform,
  normalizeHexColor,
  notePenActivity,
  PEN_PALM_GRACE_MS,
  penRadius,
  penTaperFactor,
  pushMark,
  pushStrokeSample,
  QUICK_MARKUP_PALETTE,
  recordRecentColor,
  redoHistory,
  rgbToHex,
  shouldIgnorePalmTouch,
  startMark,
  stepMarkupSize,
  toolBaseWidth,
  undoHistory,
  velocitySimulatedPressure,
  visibleMarks,
  zoomTransformAtPoint,
  type MarkupMark,
} from "./imageMarkupModel";
import {
  DEFAULT_MARKUP_PREFS,
  loadImageMarkupPrefs,
  saveImageMarkupPrefs,
  withRecentColor,
  withToolSize,
} from "./imageMarkupPrefs";
import { MarkupCanvasEngine, renderMarkedCopy } from "./imageMarkupRenderer";

function sampleMark(id: number): MarkupMark {
  return {
    tool: "pen",
    color: DEFAULT_MARKUP_COLOR,
    size: DEFAULT_TOOL_SIZES.pen,
    points: [{ x: id, y: id, pressure: 0.5, t: id * 10 }],
  };
}

describe("pressure, velocity fallback, and smoothing", () => {
  it("tracks real pen pressure and ignores zero-pressure lift glitches", () => {
    const sampler = createStrokeSampler(1);
    const first = pushStrokeSample(sampler, { x: 10, y: 10, pressure: 0.2, pointerType: "pen", t: 0 });
    expect(first?.pressure).toBeCloseTo(0.2, 4);

    let last = first!;
    for (let i = 1; i <= 6; i += 1) {
      const next = pushStrokeSample(sampler, { x: 10 + i * 10, y: 10, pressure: 0.9, pointerType: "pen", t: i * 16 });
      if (next) last = next;
    }
    expect(last.pressure).toBeGreaterThan(0.75);

    const lifted = pushStrokeSample(sampler, { x: 90, y: 10, pressure: 0, pointerType: "pen", t: 112 });
    expect(lifted?.pressure).toBeGreaterThan(0.75);
  });

  it("modulates width gently from speed for mouse and touch input", () => {
    expect(velocitySimulatedPressure(0.05)).toBeGreaterThan(velocitySimulatedPressure(1.5));
    expect(velocitySimulatedPressure(1.5)).toBeGreaterThan(velocitySimulatedPressure(4));

    const slow = createStrokeSampler(1);
    const fast = createStrokeSampler(1);
    pushStrokeSample(slow, { x: 0, y: 0, pressure: 0.5, pointerType: "mouse", t: 0 });
    pushStrokeSample(fast, { x: 0, y: 0, pressure: 0.5, pointerType: "mouse", t: 0 });

    let slowP = 0.5;
    let fastP = 0.5;
    for (let i = 1; i <= 8; i += 1) {
      const s = pushStrokeSample(slow, { x: i * 2, y: 0, pressure: 0.5, pointerType: "mouse", t: i * 20 });
      const f = pushStrokeSample(fast, { x: i * 60, y: 0, pressure: 0.5, pointerType: "mouse", t: i * 16 });
      if (s) slowP = s.pressure;
      if (f) fastP = f.pressure;
    }
    expect(slowP).toBeGreaterThan(fastP + 0.15);
  });

  it("smooths jitter while preserving exact start and end coordinates", () => {
    const sampler = createStrokeSampler(1);
    const first = pushStrokeSample(sampler, { x: 100, y: 100, pressure: 0.5, pointerType: "mouse", t: 0 });
    expect(first).toMatchObject({ x: 100, y: 100 });

    const tiny = pushStrokeSample(sampler, { x: 100.1, y: 100.1, pressure: 0.5, pointerType: "mouse", t: 8 });
    expect(tiny).toBeNull();

    const jagged = pushStrokeSample(sampler, { x: 110, y: 120, pressure: 0.5, pointerType: "mouse", t: 24 });
    expect(jagged).not.toBeNull();
    expect(jagged!.y).toBeGreaterThan(100);
    expect(jagged!.y).toBeLessThan(120);

    const tail = finishStrokeSampler(sampler);
    expect(tail).toMatchObject({ x: 110, y: 120 });
  });
});

describe("three brushes, taper, eraser end, and palm rejection", () => {
  it("gives pen, marker, and brush clearly distinct pressure and taper behaviors", () => {
    const scale = markupScale(1920, 1080);
    const penW = toolBaseWidth("pen", DEFAULT_TOOL_SIZES.pen, scale);
    const markerW = toolBaseWidth("marker", DEFAULT_TOOL_SIZES.marker, scale);
    const brushW = toolBaseWidth("brush", DEFAULT_TOOL_SIZES.brush, scale);
    expect(markerW).toBeGreaterThan(penW * 3);

    expect(penTaperFactor(0, 200, 200, penW)).toBeLessThan(0.25);
    expect(penTaperFactor(100, 100, 200, penW)).toBe(1);
    expect(penTaperFactor(200, 0, 200, penW)).toBeLessThan(0.15);

    const penLight = penRadius(penW, 0.15);
    const penHeavy = penRadius(penW, 0.95);
    expect(penHeavy / penLight).toBeGreaterThan(2.5);
    expect(penRadius(penW, 0.5, 0.2)).toBeLessThan(penRadius(penW, 0.5, 1) * 0.3);

    const markerLight = markerWidth(markerW, 0.15);
    const markerHeavy = markerWidth(markerW, 0.95);
    expect(markerHeavy / markerLight).toBeLessThan(1.25);
    expect(MARKER_OPACITY).toBeGreaterThan(0.25);
    expect(MARKER_OPACITY).toBeLessThan(0.55);

    const brushLight = brushDabMetrics(brushW, 0.15);
    const brushHeavy = brushDabMetrics(brushW, 0.95);
    expect(brushHeavy.radius / brushLight.radius).toBeGreaterThan(2.4);
    expect(brushHeavy.opacity).toBeGreaterThan(brushLight.opacity * 3.5);
    expect(eraserRadius(toolBaseWidth("eraser", 18, scale), 1)).toBeGreaterThan(
      eraserRadius(toolBaseWidth("eraser", 18, scale), 0.1),
    );
  });

  it("detects stylus eraser end only on pen pointers", () => {
    expect(isPenEraserEvent({ pointerType: "pen", buttons: 32, button: 0 })).toBe(true);
    expect(isPenEraserEvent({ pointerType: "pen", buttons: 0, button: 5 })).toBe(true);
    expect(isPenEraserEvent({ pointerType: "pen", buttons: 1, button: 0 })).toBe(false);
    expect(isPenEraserEvent({ pointerType: "mouse", buttons: 32, button: 5 })).toBe(false);
    expect(isPenEraserEvent({ pointerType: "touch", buttons: 32, button: 5 })).toBe(false);
  });

  it("ignores palm touches while a pen is active and during the grace window", () => {
    let guard = createPalmGuard();
    expect(shouldIgnorePalmTouch(guard, "touch", 1000)).toBe(false);

    guard = notePenActivity(guard, 7, "down", 1000);
    expect(shouldIgnorePalmTouch(guard, "touch", 1005)).toBe(true);
    expect(shouldIgnorePalmTouch(guard, "pen", 1005)).toBe(false);
    expect(shouldIgnorePalmTouch(guard, "mouse", 1005)).toBe(false);

    guard = notePenActivity(guard, 7, "up", 1200);
    expect(shouldIgnorePalmTouch(guard, "touch", 1200 + PEN_PALM_GRACE_MS - 1)).toBe(true);
    expect(shouldIgnorePalmTouch(guard, "touch", 1200 + PEN_PALM_GRACE_MS + 1)).toBe(false);
  });
});

describe("undo, redo, clear, and unsaved state", () => {
  it("supports undo, redo, branch truncation, and undoable clear", () => {
    let h = createHistory();
    expect(canUndo(h)).toBe(false);
    expect(canRedo(h)).toBe(false);
    expect(hasUnsavedMarks(h)).toBe(false);
    expect(clearHistory(h)).toBe(h);

    const a = sampleMark(1);
    const b = sampleMark(2);
    const c = sampleMark(3);
    h = pushMark(pushMark(h, a), b);
    expect(visibleMarks(h)).toEqual([a, b]);
    expect(canUndo(h)).toBe(true);
    expect(hasUnsavedMarks(h)).toBe(true);

    h = undoHistory(h);
    expect(visibleMarks(h)).toEqual([a]);
    expect(canRedo(h)).toBe(true);

    h = redoHistory(h);
    expect(visibleMarks(h)).toEqual([a, b]);
    expect(canRedo(h)).toBe(false);

    h = clearHistory(h);
    expect(visibleMarks(h)).toEqual([]);
    expect(hasUnsavedMarks(h)).toBe(false);
    expect(canUndo(h)).toBe(true);

    h = undoHistory(h);
    expect(visibleMarks(h)).toEqual([a, b]);
    expect(hasUnsavedMarks(h)).toBe(true);

    h = undoHistory(h);
    h = pushMark(h, c);
    expect(visibleMarks(h)).toEqual([a, c]);
    expect(canRedo(h)).toBe(false);
  });
});

describe("colours, size steps, viewport, and prefs", () => {
  it("normalizes colors, roundtrips HSV, tracks recent colors, and picks contrast edge", () => {
    expect(QUICK_MARKUP_PALETTE).toHaveLength(5);
    expect(MARKUP_PALETTE).toHaveLength(8);
    expect(normalizeHexColor("#AbC")).toBe("#aabbcc");
    expect(normalizeHexColor("not-a-color")).toBeNull();
    expect(rgbToHex(255, 0, 15)).toBe("#ff000f");
    expect(isLightColor("#ffffff")).toBe(true);
    expect(isLightColor("#111418")).toBe(false);
    expect(contrastEdgeColor("#ffffff")).toContain("13, 17, 23");
    expect(contrastEdgeColor("#0a84ff")).toContain("255, 255, 255");

    for (const hex of ["#ff3b30", "#30d158", "#0a84ff", "#ffd60a", "#ffffff", "#111418"]) {
      const { h, s, v } = hexToHsv(hex);
      expect(hsvToHex(h, s, v)).toBe(hex);
    }

    expect(recordRecentColor([], MARKUP_PALETTE[0])).toEqual([]);
    let recent = recordRecentColor([], "#123456");
    recent = recordRecentColor(recent, "#654321");
    recent = recordRecentColor(recent, "#123456");
    expect(recent).toEqual(["#123456", "#654321"]);
  });

  it("steps markup size cleanly with bracket and Shift+bracket shortcuts", () => {
    expect(clampMarkupSize(0)).toBe(1);
    expect(clampMarkupSize(999)).toBe(64);
    const up = stepMarkupSize(8, 1);
    expect(up).toBeGreaterThan(8);
    expect(stepMarkupSize(up, -1)).toBe(8);
    expect(stepMarkupSize(4, 1, true)).toBeGreaterThan(stepMarkupSize(4, 1, false));
    expect(stepMarkupSize(1, -1)).toBe(1);
    expect(stepMarkupSize(64, 1)).toBe(64);
  });

  it("maps client coordinates, maximizes Fit inside safe insets, and keeps zoom focal point fixed", () => {
    const fit = fitImageTransform(
      { width: 2000, height: 1000 },
      { width: 1000, height: 800 },
      { top: 50, right: 20, bottom: 70, left: 20 },
    );
    expect(fit.scale).toBeCloseTo(0.48, 4);

    const natural = naturalImageTransform({ width: 400, height: 200 }, { width: 1000, height: 800 });
    expect(natural).toEqual({ x: 300, y: 300, scale: 1 });

    const focal = { x: 420, y: 350 };
    const before = clientToImagePoint(focal, { left: 0, top: 0 }, fit, { width: 2000, height: 1000 }, false);
    const zoomed = zoomTransformAtPoint(fit, focal, 2);
    const after = clientToImagePoint(focal, { left: 0, top: 0 }, zoomed, { width: 2000, height: 1000 }, false);
    expect(after.x).toBeCloseTo(before.x, 4);
    expect(after.y).toBeCloseTo(before.y, 4);

    expect(constrainShapePoint({ x: 10, y: 10 }, { x: 50, y: 25 }, "rectangle")).toEqual({ x: 50, y: 50 });
    expect(markedCopyType("data:image/jpeg;base64,AA==")).toBe("image/jpeg");
    expect(markedCopyType("data:image/png;base64,AA==")).toBe("image/png");
    expect(markedCopyName("/tmp/shot-marked.png", "image/png")).toBe("shot-marked.png");
    expect(markedCopyName("", "image/png")).toBe("image-marked.png");
  });

  it("persists and restores remembered brush, color, per-tool sizes, and recent colors", () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
    };
    expect(loadImageMarkupPrefs(storage)).toEqual(DEFAULT_MARKUP_PREFS);

    const updated = withRecentColor(
      withToolSize({ ...DEFAULT_MARKUP_PREFS, tool: "marker" }, "marker", 28),
      "#12ab34",
    );
    saveImageMarkupPrefs(updated, storage);
    const loaded = loadImageMarkupPrefs(storage);
    expect(loaded.tool).toBe("marker");
    expect(loaded.color).toBe("#12ab34");
    expect(loaded.sizes.marker).toBe(28);
    expect(loaded.sizes.pen).toBe(DEFAULT_TOOL_SIZES.pen);
    expect(loaded.recentColors).toEqual(["#12ab34"]);

    store.set("domios:image-markup-prefs", "{broken");
    expect(loadImageMarkupPrefs(storage)).toEqual(DEFAULT_MARKUP_PREFS);
  });
});

describe("incremental canvas renderer", () => {
  function mockCanvas(width = 400, height = 200) {
    const ctx = {
      save: vi.fn(),
      restore: vi.fn(),
      clearRect: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      closePath: vi.fn(),
      arc: vi.fn(),
      ellipse: vi.fn(),
      rect: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      fillRect: vi.fn(),
      strokeText: vi.fn(),
      fillText: vi.fn(),
      drawImage: vi.fn(),
      getImageData: vi.fn(() => ({ data: new Uint8ClampedArray([16, 128, 240, 255]) })),
      globalAlpha: 1,
      globalCompositeOperation: "source-over",
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      lineCap: "butt",
      lineJoin: "miter",
      font: "",
      textBaseline: "alphabetic",
    };
    const canvas = {
      width,
      height,
      getContext: vi.fn(() => ctx),
      toBlob: vi.fn((cb: (blob: Blob | null) => void) => cb(new Blob(["png"], { type: "image/png" }))),
    };
    return { canvas: canvas as unknown as HTMLCanvasElement, ctx };
  }

  it("draws only incremental segments per move and composites marker once at marker opacity", () => {
    const engine = new MarkupCanvasEngine();
    const committed = mockCanvas();
    const active = mockCanvas();
    const scale = markupScale(400, 200);
    const mark = startMark("marker", { x: 10, y: 10, pressure: 0.5, t: 0 }, "#ffd60a", 22);
    if (mark.tool !== "marker") throw new Error("expected marker");

    engine.beginFreehand(committed.canvas, active.canvas, mark, scale);
    expect(active.ctx.clearRect).toHaveBeenCalledTimes(1);
    expect(committed.ctx.drawImage).not.toHaveBeenCalled();

    mark.points.push({ x: 30, y: 10, pressure: 0.5, t: 16 });
    engine.stepFreehand(committed.canvas, active.canvas, scale);
    expect(active.ctx.clearRect).toHaveBeenCalledTimes(1);
    expect(committed.ctx.drawImage).not.toHaveBeenCalled();

    const alphasAtDrawImage: number[] = [];
    committed.ctx.drawImage.mockImplementation(() => {
      alphasAtDrawImage.push(committed.ctx.globalAlpha);
    });
    engine.finishFreehand(committed.canvas, active.canvas, scale);
    expect(committed.ctx.drawImage).toHaveBeenCalledTimes(1);
    expect(alphasAtDrawImage).toEqual([MARKER_OPACITY]);
    expect(active.ctx.clearRect).toHaveBeenCalledTimes(3);
    engine.dispose();
  });

  it("fills a smooth marker stroke as a single unified ribbon pass with no per-step quad seams", () => {
    const engine = new MarkupCanvasEngine();
    const committed = mockCanvas(800, 300);
    const active = mockCanvas(800, 300);
    const scale = markupScale(800, 300);
    const mark = startMark("marker", { x: 40, y: 150, pressure: 0.5, t: 0 }, "#ffd60a", 22);
    if (mark.tool !== "marker") throw new Error("expected marker");
    for (let i = 1; i <= 18; i += 1) {
      const t = i / 18;
      mark.points.push({ x: 40 + 680 * t, y: 150 + Math.cos(t * Math.PI * 2) * 18, pressure: 0.5, t: i * 16 });
    }
    engine.beginFreehand(committed.canvas, active.canvas, mark, scale);
    active.ctx.fill.mockClear();
    engine.finishFreehand(committed.canvas, active.canvas, scale);
    // One chisel-width polygon + at most a few perpendicular thickness runs (never 100+ per-step sub-quads).
    expect(active.ctx.fill.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(active.ctx.fill.mock.calls.length).toBeLessThanOrEqual(6);
    engine.dispose();
  });

  it("closes the final half-segment on finishFreehand for marker and eraser when no extra sample arrives", () => {
    const engine = new MarkupCanvasEngine();
    const scale = markupScale(400, 200);
    for (const tool of ["marker", "eraser"] as const) {
      const committed = mockCanvas();
      const active = mockCanvas();
      const targetCtx = tool === "eraser" ? committed.ctx : active.ctx;
      const mark = startMark(tool, { x: 10, y: 10, pressure: 0.5, t: 0 }, "#ffd60a", 20);
      if (!("points" in mark)) throw new Error("expected freehand mark");
      engine.beginFreehand(committed.canvas, active.canvas, mark, scale);
      mark.points.push({ x: 110, y: 10, pressure: 0.5, t: 16 });
      engine.stepFreehand(committed.canvas, active.canvas, scale);
      const fillsBeforeFinish = targetCtx.fill.mock.calls.length;
      const maxXBeforeFinish = Math.max(
        ...targetCtx.lineTo.mock.calls.map((call) => Number(call[0])),
        ...targetCtx.arc.mock.calls.map((call) => Number(call[0])),
      );
      expect(maxXBeforeFinish).toBeLessThan(95);

      engine.finishFreehand(committed.canvas, active.canvas, scale);
      expect(targetCtx.fill.mock.calls.length).toBeGreaterThan(fillsBeforeFinish);
      const maxXAfterFinish = Math.max(
        ...targetCtx.lineTo.mock.calls.map((call) => Number(call[0])),
        ...targetCtx.arc.mock.calls.map((call) => Number(call[0])),
      );
      expect(maxXAfterFinish).toBeGreaterThanOrEqual(105);
    }
    engine.dispose();
  });

  it("keeps marker strokes visible when dragged parallel to the chisel angle", () => {
    const engine = new MarkupCanvasEngine();
    const committed = mockCanvas();
    const active = mockCanvas();
    const scale = markupScale(400, 200);
    const cos = Math.cos(MARKER_CHISEL_ANGLE);
    const sin = Math.sin(MARKER_CHISEL_ANGLE);
    const mark = startMark("marker", { x: 100, y: 100, pressure: 0.5, t: 0 }, "#ffd60a", 22);
    if (mark.tool !== "marker") throw new Error("expected marker");
    engine.beginFreehand(committed.canvas, active.canvas, mark, scale);
    const fillsAtStart = active.ctx.fill.mock.calls.length;
    mark.points.push({ x: 100 + cos * 80, y: 100 + sin * 80, pressure: 0.5, t: 16 });
    engine.stepFreehand(committed.canvas, active.canvas, scale);
    expect(active.ctx.fill.mock.calls.length).toBeGreaterThan(fillsAtStart);
    engine.dispose();
  });

  it("applies destination-out for eraser without touching active canvas and picks 1x1 pixel color", () => {
    const engine = new MarkupCanvasEngine();
    const committed = mockCanvas();
    const active = mockCanvas();
    const scale = markupScale(400, 200);
    const mark = startMark("eraser", { x: 50, y: 50, pressure: 0.6, t: 0 }, "#000000", 18);
    if (mark.tool !== "eraser") throw new Error("expected eraser");

    const ops: string[] = [];
    committed.ctx.fill.mockImplementation(() => ops.push(committed.ctx.globalCompositeOperation));
    engine.beginFreehand(committed.canvas, active.canvas, mark, scale);
    expect(ops).toContain("destination-out");
    expect(active.ctx.fill).not.toHaveBeenCalled();

    const pickMock = mockCanvas(1, 1);
    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation((tag: string) =>
      tag === "canvas" ? (pickMock.canvas as unknown as HTMLElement) : origCreate(tag),
    );
    const img = { naturalWidth: 400, naturalHeight: 200 } as HTMLImageElement;
    expect(engine.pickColorAt(img, committed.canvas, 100.9, 50.2)).toBe("#1080f0");
    expect(engine.pickColorAt(img, committed.canvas, Number.NaN, 50)).toBeNull();
    expect(pickMock.ctx.drawImage).toHaveBeenCalledWith(img, 100, 50, 1, 1, 0, 0, 1, 1);
    engine.dispose();
    vi.restoreAllMocks();
  });

  it("isolates eraser strokes from the base image during full-resolution export", async () => {
    const created: Array<ReturnType<typeof mockCanvas>> = [];
    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation((tag: string) => {
      if (tag === "canvas") {
        const next = mockCanvas(400, 200);
        created.push(next);
        return next.canvas as unknown as HTMLElement;
      }
      return origCreate(tag);
    });
    const img = { naturalWidth: 400, naturalHeight: 200 } as HTMLImageElement;
    const blob = await renderMarkedCopy(
      img,
      [
        { tool: "pen", color: "#ff3b30", size: 4, points: [{ x: 10, y: 10, pressure: 0.5, t: 0 }] },
        { tool: "eraser", color: "#000000", size: 18, points: [{ x: 10, y: 10, pressure: 0.5, t: 10 }] },
      ],
      "image/png",
      markupScale(400, 200),
    );
    expect(blob.type).toBe("image/png");
    expect(created.length).toBeGreaterThanOrEqual(2);
    expect(created[0].ctx.drawImage).toHaveBeenCalledTimes(2);
    expect(created[0].canvas.width).toBe(0);
    expect(created[0].canvas.height).toBe(0);
    vi.restoreAllMocks();
  });
});
