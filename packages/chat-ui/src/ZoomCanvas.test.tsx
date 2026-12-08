import { measureCanvas, checkStageGestures } from "./canvasStage.testdata";
import assert from "node:assert/strict";
import { test } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { ZoomCanvas } from "./ZoomCanvas";
import { snapFitTransform } from "./useZoomCanvas";
import { ImageFullscreen } from "./ImageFullscreen";
import { computeFitTransform, formatLayerTransform, useCanvasViewport, type UseCanvasViewportResult } from "@codeterm/canvas-camera";
import { layoutGallery } from "./galleryModel";

const window = new Window();
for (const key of ["window", "document", "HTMLElement", "Element", "Node", "MouseEvent", "ResizeObserver"] as const) {
  Object.defineProperty(globalThis, key, { value: key === "window" ? window : (window as unknown as Record<string, unknown>)[key], configurable: true });
}
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.HTMLElement.prototype.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600, toJSON() {} });
const frames = new Map<number, FrameRequestCallback>();
let frameId = 0;
globalThis.requestAnimationFrame = callback => { frames.set(++frameId, callback); return frameId; };
globalThis.cancelAnimationFrame = id => { frames.delete(id); };
function runFrame(time: number) {
  const next = frames.entries().next().value;
  assert(next, "an animation frame is pending");
  frames.delete(next[0]); next[1](time);
}

function loadImage(layer: HTMLElement, index: number, width = 800, height = 600) {
  const image = layer.querySelectorAll("img")[index];
  Object.defineProperties(image, { naturalWidth: { value: width, configurable: true }, naturalHeight: { value: height, configurable: true } });
  image.dispatchEvent(new window.Event("load"));
}

test("canvas wheel, pan, touch and fit controls manipulate the camera and prevent scrolling", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<ZoomCanvas bounds={{ x: 0, y: 0, width: 400, height: 300 }}><span>World</span></ZoomCanvas>));
  const region = host.querySelector<HTMLElement>('[aria-label="Zoomable canvas"]')!;
  const layer = region.firstElementChild as HTMLElement;
  const fitted = layer.style.transform;
  const wheel = new window.WheelEvent("wheel", { deltaY: -60, clientX: 200, clientY: 150, ctrlKey: true, cancelable: true, bubbles: true });
  await act(async () => region.dispatchEvent(wheel));
  assert(wheel.defaultPrevented);
  assert.notEqual(layer.style.transform, fitted);
  await act(async () => region.dispatchEvent(new window.MouseEvent("dblclick", { bubbles: true })));
  assert.equal(layer.style.transform, fitted);
  const touch = (type: string, points: { clientX: number; clientY: number }[]) => {
    const event = new window.Event(type, { bubbles: true, cancelable: true });
    Object.defineProperties(event, { touches: { value: points }, changedTouches: { value: points } });
    region.dispatchEvent(event);
    assert(event.defaultPrevented);
  };
  await act(async () => {
    touch("touchstart", [{ clientX: 100, clientY: 100 }, { clientX: 200, clientY: 100 }]);
    touch("touchmove", [{ clientX: 50, clientY: 100 }, { clientX: 250, clientY: 100 }]);
  });
  assert.notEqual(layer.style.transform, fitted);
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Fit all"]')!.click());
  assert.equal(layer.style.transform, fitted);
  await act(async () => {
    region.dispatchEvent(new window.MouseEvent("mousedown", { button: 0, clientX: 10, clientY: 10, bubbles: true }));
  });
  await act(async () => window.dispatchEvent(new window.MouseEvent("mousemove", { clientX: 70, clientY: 50 })));
  assert.notEqual(layer.style.transform, fitted);
  await act(async () => window.dispatchEvent(new window.MouseEvent("mouseup")));
  await act(async () => root.unmount()); host.remove();
});

test("image selection and navigation preserve the camera, and reopening restores it", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const images = [{ name: "a", src: "data:image/png;base64,AA" }, { name: "b", src: "data:image/png;base64,BB" }];
  await act(async () => root.render(<ImageFullscreen image={images[1]} images={images} anchorRef={{ current: host }} onClose={() => {}} />));
  assert.equal(document.querySelectorAll('[aria-label="Zoomable canvas"] img').length, 2);
  const layer = document.querySelector('[aria-label="Zoomable canvas"]')!.firstElementChild as HTMLElement;
  const pending = layer.style.transform;
  await act(async () => loadImage(layer, 0, 1600, 1000));
  assert.equal(layer.style.transform, pending, "wait for the other image instead of fitting a partial layout");
  await act(async () => loadImage(layer, 1, 1200, 700));
  const measuredBounds = layoutGallery([{ width: 1600, height: 1000 }, { width: 1200, height: 700 }]).bounds;
  assert.equal(layer.style.transform, formatLayerTransform(computeFitTransform(measuredBounds, 800, 600)!));
  const fitted = layer.style.transform;
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Previous image"]')!.click());
  assert.equal(layer.style.transform, fitted);
  assert(document.querySelector('[aria-label="Actions for a"]'));
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Fit all"]')!.click());
  assert.equal(layer.style.transform, fitted);
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="View b"]')!.click());
  assert.equal(layer.style.transform, fitted);
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Zoom in"]')!.click());
  const custom = layer.style.transform;
  await act(async () => root.render(null));
  await act(async () => root.render(<ImageFullscreen image={images[1]} images={images} anchorRef={{ current: host }} onClose={() => {}} />));
  const restored = document.querySelector('[aria-label="Zoomable canvas"]')!.firstElementChild as HTMLElement;
  assert.equal(restored.style.transform, custom);
  await act(async () => { loadImage(restored, 0, 1600, 1000); loadImage(restored, 1, 1200, 700); });
  assert.equal(restored.style.transform, custom, "late measurements cannot change the restored camera");
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Next image"]')!.click());
  assert.equal(restored.style.transform, custom);
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Fit all"]')!.click());
  assert.equal(restored.style.transform, fitted);
  await act(async () => root.unmount()); host.remove();
});

test("camera fly paints every frame without committing React until arrival", async () => {
  frames.clear();
  let renders = 0;
  let paints = 0;
  let api: UseCanvasViewportResult;
  function Harness() {
    renders++;
    api = useCanvasViewport({ width: 800, height: 600, onPaint: () => { paints++; } });
    return <div ref={api.containerRef} {...api.handlers}><div ref={api.layerRef} /></div>;
  }
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<Harness />));
  const initialRenders = renders;
  await act(async () => api.animateTo({ x: 80, y: -40, scale: 3 }, 100));
  await act(async () => { runFrame(0); runFrame(50); });
  assert.equal(renders, initialRenders);
  assert.equal(paints, 2);
  assert.deepEqual(api!.transformRef.current, { x: 70, y: -35, scale: 2.75 });
  await act(async () => runFrame(100));
  assert.equal(renders, initialRenders + 1);
  assert.deepEqual(api!.transform, { x: 80, y: -40, scale: 3 });
  await act(async () => root.unmount()); host.remove();
});

test("selection and zoom before images finish loading cancel the deferred first fit", async () => {
  for (const action of ["Next image", "Zoom in"]) {
    const host = document.createElement("div"); document.body.append(host);
    const root = createRoot(host);
    const images = [{ name: "a", src: `${action}-pending-a.png` }, { name: "b", src: `${action}-pending-b.png` }];
    try {
      await act(async () => root.render(<ImageFullscreen image={images[0]} images={images} anchorRef={{ current: host }} onClose={() => {}} />));
      const layer = document.querySelector('[aria-label="Zoomable canvas"]')!.firstElementChild as HTMLElement;
      await act(async () => document.querySelector<HTMLButtonElement>(`[aria-label="${action}"]`)!.click());
      const controlled = layer.style.transform;
      await act(async () => { loadImage(layer, 0, 1600, 1000); loadImage(layer, 1, 1200, 700); });
      assert.equal(layer.style.transform, controlled, action);
    } finally { await act(async () => root.unmount()); host.remove(); }
  }
});

test("failed image loads settle the first-fit measurement gate", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const images = [{ name: "failed", src: "failed-first-fit.png", pending: true }];
  try {
    await act(async () => root.render(<ImageFullscreen image={images[0]} images={images} anchorRef={{ current: host }} onClose={() => {}} />));
    const layer = document.querySelector('[aria-label="Zoomable canvas"]')!.firstElementChild as HTMLElement;
    const pending = layer.style.transform;
    assert.equal(layer.querySelector("img"), null);
    const resolved = [{ ...images[0], pending: false }];
    await act(async () => root.render(<ImageFullscreen image={resolved[0]} images={resolved} anchorRef={{ current: host }} onClose={() => {}} />));
    await act(async () => layer.querySelector("img")!.dispatchEvent(new window.Event("error")));
    assert.notEqual(layer.style.transform, pending);
    assert.equal(layer.style.transform, formatLayerTransform(computeFitTransform({ x: 0, y: 0, width: 800, height: 600 }, 800, 600)!));
  } finally { await act(async () => root.unmount()); host.remove(); }
});

test("fullscreen retains denied gallery slots without loading or offering their bytes", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const images = [{ name: "allowed", src: "data:image/png;base64,AA" }, { name: "denied", src: "", error: "private" }];
  await act(async () => root.render(<ImageFullscreen image={images[1]} images={images} anchorRef={{ current: host }} onClose={() => {}} />));
  assert.equal(document.querySelectorAll('[aria-label="Zoomable canvas"] img').length, 1);
  assert(document.querySelector('[aria-label="denied not available"]'));
  assert.equal(document.querySelector('[aria-label="Actions for denied"]'), null);
  assert.equal(document.querySelector('[aria-label="Save denied"]'), null);
  await act(async () => root.unmount()); host.remove();
});

test("late image dimensions and resize preserve the first camera and a custom camera", async () => {
  frames.clear();
  const originalRect = window.HTMLElement.prototype.getBoundingClientRect;
  const originalObserver = globalThis.ResizeObserver;
  let width = 800, height = 600;
  let resize = () => {};
  window.HTMLElement.prototype.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, right: width, bottom: height, width, height, toJSON() {} });
  Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: class {
    constructor(callback: () => void) { resize = callback; }
    observe() {} disconnect() {}
  } });
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const images = [{ name: "a", src: "data:image/png;base64,AA" }, { name: "b", src: "data:image/png;base64,BB" }];
  try {
    await act(async () => root.render(<ImageFullscreen image={images[0]} images={images} anchorRef={{ current: host }} onClose={() => {}} />));
    const layer = document.querySelector('[aria-label="Zoomable canvas"]')!.firstElementChild as HTMLElement;
    const load = (index: number, naturalWidth: number, naturalHeight: number) => {
      const image = layer.querySelectorAll("img")[index];
      Object.defineProperties(image, { naturalWidth: { value: naturalWidth, configurable: true }, naturalHeight: { value: naturalHeight, configurable: true } });
      image.dispatchEvent(new window.Event("load"));
    };
    const initial = layer.style.transform;
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Next image"]')!.click());
    await act(async () => load(0, 1600, 300));
    assert.equal(layer.querySelector<HTMLButtonElement>('[aria-label="View a"]')!.style.width, "1600px", "the load handler must run before asserting camera preservation");
    assert.equal(layer.style.transform, initial);
    width = 900;
    await act(async () => resize());
    assert.equal(layer.style.transform, initial);
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Zoom in"]')!.click());
    const custom = layer.style.transform;
    const updated = [images[0], { ...images[1], src: "late-image.png" }];
    await act(async () => root.render(<ImageFullscreen image={updated[0]} images={updated} anchorRef={{ current: host }} onClose={() => {}} />));
    assert.equal(layer.querySelectorAll("img")[1].getAttribute("src"), "late-image.png");
    await act(async () => load(1, 400, 200));
    assert.equal(layer.querySelector<HTMLButtonElement>('[aria-label="View b"]')!.style.width, "400px");
    assert.equal(layer.style.transform, custom);
    width = 1000; height = 700;
    await act(async () => resize());
    assert.equal(layer.style.transform, custom);
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Fit all"]')!.click());
    assert.notEqual(layer.style.transform, custom);
    assert.equal(document.querySelector('[aria-label="Fit all"]')?.getAttribute("aria-pressed"), "true");
    const fitted = layer.style.transform;
    width = 1100;
    await act(async () => resize());
    assert.equal(layer.style.transform, fitted);
    assert.equal(document.querySelector('[aria-label="Fit all"]')?.getAttribute("aria-pressed"), "false", "a preserved camera after resize no longer claims to fit");
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Reset to 100%"]')!.click());
    const natural = layer.style.transform;
    width = 1200;
    await act(async () => resize());
    assert.equal(layer.style.transform, natural);
    assert.equal(document.querySelector('[aria-label="Reset to 100%"]')?.getAttribute("aria-pressed"), "true", "a preserved 100% camera still reports natural size");
  } finally {
    await act(async () => root.unmount()); host.remove();
    window.HTMLElement.prototype.getBoundingClientRect = originalRect;
    Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: originalObserver });
  }
});

test("phone fullscreen frames the clicked image once at readable scale and keeps the camera on navigation", async () => {
  frames.clear();
  const originalMatchMedia = window.matchMedia;
  const originalRect = window.HTMLElement.prototype.getBoundingClientRect;
  window.matchMedia = ((query: string) => ({ matches: query === "(max-width: 600px)" })) as typeof window.matchMedia;
  window.HTMLElement.prototype.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, right: 390, bottom: 600, width: 390, height: 600, toJSON() {} });
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const images = Array.from({ length: 32 }, (_, index) => ({ name: String(index), src: `image-${index}.png` }));
  try {
    await act(async () => root.render(<ImageFullscreen image={images[17]} images={images} anchorRef={{ current: host }} onClose={() => {}} />));
    const layer = document.querySelector('[aria-label="Zoomable canvas"]')!.firstElementChild as HTMLElement;
    await act(async () => { images.forEach((_, index) => loadImage(layer, index)); });
    assert(document.querySelector('[aria-label="Actions for 17"]'));
    assert.equal(document.querySelector('[aria-label="Fit all"]')?.getAttribute("aria-pressed"), "false");
    assert(Number(/scale\(([^)]+)\)/.exec(layer.style.transform)![1]) > 0.3);
    const initial = layer.style.transform;
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Next image"]')!.click());
    assert.equal(layer.style.transform, initial);
  } finally {
    await act(async () => root.unmount()); host.remove();
    window.matchMedia = originalMatchMedia;
    window.HTMLElement.prototype.getBoundingClientRect = originalRect;
  }
});

test("plain Mermaid wheel pans, modified wheel zooms, and natural reset updates the live readout", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<ZoomCanvas wheelBehavior="pan" bounds={{ x: 0, y: 0, width: 400, height: 300 }}><span>World</span></ZoomCanvas>));
    const region = host.querySelector('[aria-label="Zoomable canvas"]')!;
    const layer = region.firstElementChild as HTMLElement;
    const scale = /scale\(([^)]+)\)/.exec(layer.style.transform)![1];
    const before = layer.style.transform;
    await act(async () => region.dispatchEvent(new window.WheelEvent("wheel", { bubbles: true, cancelable: true, deltaX: 30, deltaY: 20 })));
    assert.notEqual(layer.style.transform, before);
    assert.equal(/scale\(([^)]+)\)/.exec(layer.style.transform)![1], scale);
    const modified = new window.WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -100, clientX: 200, clientY: 200 });
    Object.defineProperty(modified, "ctrlKey", { value: true });
    await act(async () => region.dispatchEvent(modified));
    assert.notEqual(/scale\(([^)]+)\)/.exec(layer.style.transform)![1], scale);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Reset to 100%"]')!.click());
    assert.equal(host.querySelector('[aria-label="Zoom level"]')!.textContent, "100%");
    assert.equal(host.querySelector('[aria-label="Reset to 100%"]')!.getAttribute("aria-pressed"), "true");
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Zoom out"]')!.click());
    assert.equal(host.querySelector('[aria-label="Zoom level"]')!.textContent, "75%");
  } finally { await act(async () => root.unmount()); host.remove(); }
});

test("canvas keyboard controls navigate and zoom with accessible focus", async () => {
  frames.clear();
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const images = [{ name: "a", src: "data:image/png;base64,AA" }, { name: "b", src: "data:image/png;base64,BB" }];
  try {
    await act(async () => root.render(<ImageFullscreen image={images[0]} images={images} anchorRef={{ current: host }} onClose={() => {}} />));
    const region = document.querySelector<HTMLElement>('[aria-label="Zoomable canvas"]')!;
    region.focus(); assert.equal(document.activeElement, region);
    const key = (code: string) => region.dispatchEvent(new window.KeyboardEvent("keydown", { code, bubbles: true, cancelable: true }));
    await act(async () => key("ArrowRight"));
    assert(document.querySelector('[aria-label="Actions for b"]'));
    await act(async () => key("Equal"));
    await act(async () => key("Digit0"));
    assert.equal(document.querySelector('[aria-label="Zoom level"]')!.textContent, "100%");
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Fit all"]')!.click());
    assert.equal(document.querySelector('[aria-label="Fit all"]')!.getAttribute("aria-pressed"), "true");
  } finally { await act(async () => root.unmount()); host.remove(); }
});

test("zoom keys work as soon as the image preview opens, without clicking the canvas", async () => {
  frames.clear();
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const images = [{ name: "a", src: "data:image/png;base64,AA" }];
  try {
    await act(async () => root.render(<ImageFullscreen image={images[0]} images={images} anchorRef={{ current: host }} onClose={() => {}} />));
    const region = document.querySelector<HTMLElement>('[aria-label="Zoomable canvas"]')!;
    assert.equal(document.activeElement, region);
    const key = (code: string) => (document.activeElement as HTMLElement).dispatchEvent(new window.KeyboardEvent("keydown", { code, bubbles: true, cancelable: true }));
    await act(async () => key("Digit0"));
    assert.equal(document.querySelector('[aria-label="Zoom level"]')!.textContent, "100%");
    await act(async () => key("Minus"));
    assert.equal(document.querySelector('[aria-label="Zoom level"]')!.textContent, "75%");
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Fit all"]')!.click());
    assert.equal(document.querySelector('[aria-label="Fit all"]')!.getAttribute("aria-pressed"), "true");
  } finally { await act(async () => root.unmount()); host.remove(); }
});

test("touch selection invokes its callback directly and suppresses a subsequent native click", async () => {
  const selections: number[] = [];
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<ZoomCanvas bounds={{ x: 0, y: 0, width: 400, height: 300 }} onSelect={index => selections.push(index)}>
      <button type="button" data-zoom-target="0" onClick={() => selections.push(0)}>Select image</button>
    </ZoomCanvas>));
    const target = host.querySelector<HTMLButtonElement>('[data-zoom-target="0"]')!;
    const point = { clientX: 100, clientY: 100 };
    const touch = (type: string, time: number, ended: boolean) => {
      const event = new window.Event(type, { bubbles: true, cancelable: true });
      Object.defineProperties(event, { touches: { value: ended ? [] : [point] }, changedTouches: { value: [point] }, timeStamp: { value: time } });
      target.dispatchEvent(event);
    };
    await act(async () => { touch("touchstart", 1000, false); touch("touchend", 1050, true); });
    assert.deepEqual(selections, [0]);
    const click = new window.MouseEvent("click", { bubbles: true, cancelable: true, detail: 1, clientX: 100, clientY: 100 });
    Object.defineProperty(click, "timeStamp", { value: 1060 });
    await act(async () => target.dispatchEvent(click));
    assert.deepEqual(selections, [0]);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

test("image preview fit, 100% and zoom controls are the shared canvas toolbar", async () => {
  frames.clear();
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const images = [{ name: "a", src: "data:image/png;base64,AA" }];
  try {
    await act(async () => root.render(<ImageFullscreen image={images[0]} images={images} anchorRef={{ current: host }} onClose={() => {}} />));
    const toolbar = document.querySelector('[role="toolbar"][data-testid="canvas-toolbar"]')!;
    assert(toolbar, "zoom controls render as the shared canvas toolbar");
    for (const name of ["Fit all", "Reset to 100%", "Zoom out", "Zoom in"]) {
      assert(toolbar.querySelector(`button[aria-label="${name}"]`), `${name} lives in the shared toolbar`);
    }
    assert.equal(document.querySelectorAll('[role="toolbar"] button').length, 4, "no extra bespoke zoom buttons");
    const click = async (name: string) => act(async () => toolbar.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!.click());
    const level = () => document.querySelector('[aria-label="Zoom level"]')!.textContent;
    await click("Reset to 100%");
    assert.equal(level(), "100%");
    assert.equal(toolbar.querySelector('[aria-label="Reset to 100%"]')!.getAttribute("aria-pressed"), "true");
    await click("Zoom in");
    assert.equal(level(), "125%");
    await click("Zoom out");
    assert.equal(level(), "94%");
    await click("Zoom out");
    assert.equal(level(), "70%");
    await click("Fit all");
    assert.equal(toolbar.querySelector('[aria-label="Fit all"]')!.getAttribute("aria-pressed"), "true");
  } finally { await act(async () => root.unmount()); host.remove(); }
});

test("image header keeps actions in reading order, exposes only a path tooltip, and Escape restores focus", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const anchor = document.createElement("button"); host.append(anchor); anchor.focus();
  const root = createRoot(host.appendChild(document.createElement("div")));
  const images = [{ name: "header-first.png", path: "C:/images/header-first.png", src: "header-first.png" }, { name: "second.png", src: "header-second.png" }];
  let closed = false;
  try {
    await act(async () => root.render(<ImageFullscreen image={images[0]} images={images} anchorRef={{ current: anchor }} onClose={() => { closed = true; root.render(null); }} />));
    const header = document.querySelector("header")!;
    assert.equal(header.querySelector('[title="C:/images/header-first.png"]')?.getAttribute("aria-label"), "Image header-first.png");
    assert(!header.textContent?.includes("C:/images/"));
    assert.deepEqual(Array.from(header.querySelectorAll("button, a")).map(node => node.getAttribute("aria-label")), [
      "Previous image", "Next image", "Fit all", "Zoom out", "Reset to 100%", "Zoom in", "Actions for header-first.png", "Close image",
    ]);
    await act(async () => header.querySelector<HTMLButtonElement>('[aria-label="Actions for header-first.png"]')!.click());
    assert(document.querySelector('[aria-label="Save header-first.png"]'));
    await act(async () => document.dispatchEvent(new window.KeyboardEvent("keydown", { code: "Escape", bubbles: true })));
    assert.equal(document.querySelector('[aria-label="Save header-first.png"]'), null);
    assert.equal(closed, false, "Escape closes the open menu before closing the fullscreen lightbox");
    assert.equal(header.querySelectorAll('[title="Reset to 100%"]').length, 1);
    const region = document.querySelector('[aria-label="Zoomable canvas"]')!;
    await act(async () => region.dispatchEvent(new window.KeyboardEvent("keydown", { code: "ArrowRight", bubbles: true })));
    assert.equal(header.querySelector('[aria-live="polite"]')?.textContent, "2 / 2");
    await act(async () => region.dispatchEvent(new window.KeyboardEvent("keydown", { code: "Digit0", bubbles: true })));
    assert.equal(header.querySelector('[aria-label="Reset to 100%"]')?.getAttribute("aria-pressed"), "true");
    await act(async () => window.dispatchEvent(new window.KeyboardEvent("keydown", { code: "Escape", bubbles: true })));
    assert(closed);
    assert.equal(document.activeElement, anchor);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

test("ZoomCanvas stage fits, handles zoom keys and touch, and keeps the camera after resize", async () => {
  const measurement = measureCanvas();
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<ZoomCanvas bounds={{ x: 0, y: 0, width: 400, height: 300 }}><span>World</span></ZoomCanvas>));
    const region = host.querySelector<HTMLElement>('[aria-label="Zoomable canvas"]')!;
    await checkStageGestures(region, region.firstElementChild as HTMLElement, measurement.resize);
  } finally { await act(async () => root.unmount()); host.remove(); measurement.restore(); }
});

test("fit within ±2% of 100% snaps to crisp 100% while wider scales remain untouched", async () => {
  const box = { x: 20, y: 10, width: 744, height: 480 };
  for (const scale of [0.98, 0.99, 1.0, 1.01, 1.02]) {
    const snapped = snapFitTransform({ x: 0, y: 0, scale }, box, 800, 600);
    assert.equal(snapped.scale, 1, `scale ${scale} snaps to 100%`);
    assert.equal(snapped.x, 800 / 2 - (box.x + box.width / 2));
    assert.equal(snapped.y, 600 / 2 - (box.y + box.height / 2));
  }
  for (const scale of [0.97, 1.03]) {
    const kept = snapFitTransform({ x: 12, y: 34, scale }, box, 800, 600);
    assert.equal(kept.scale, scale, `scale ${scale} stays outside ±2% snap band`);
    assert.equal(kept.x, 12);
    assert.equal(kept.y, 34);
  }

  // Live ZoomCanvas (800x600 viewport, 28px fit padding -> inner 744x544): width=755 -> raw scale 0.9854 (within -2%).
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<ZoomCanvas bounds={{ x: 0, y: 0, width: 755, height: 400 }}><span>Near 100</span></ZoomCanvas>));
    const layer = host.querySelector<HTMLElement>('[aria-label="Zoomable canvas"]')!.firstElementChild as HTMLElement;
    assert.equal(host.querySelector('[aria-label="Zoom level"]')!.textContent, "100%");
    assert.match(layer.style.transform, /scale\(1\)$/);
  } finally { await act(async () => root.unmount()); host.remove(); }
});
