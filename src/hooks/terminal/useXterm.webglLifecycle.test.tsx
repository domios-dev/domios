import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Terminal } from "@xterm/xterm";
import { __setInvokeForTest } from "../../lib/bridge";
import { useXterm } from "./useXterm";
import { setXtermFrameScheduler } from "./xtermInitScheduler";

const mockState = vi.hoisted(() => ({
  terminalCreates: 0,
  webglCreates: 0,
  webglDisposes: 0,
  loseContextCalls: 0,
  refreshCalls: 0,
  activeWebglCanvases: [] as HTMLCanvasElement[],
  onContextLossCallbacks: [] as Array<() => void>,
  viewportObservers: 0,
}));

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class { activate() {} dispose() {} fit() {} },
}));

vi.mock("@xterm/addon-search", () => ({
  SearchAddon: class { activate() {} dispose() {} },
}));

vi.mock("@xterm/addon-unicode11", () => ({
  Unicode11Addon: class { activate() {} dispose() {} },
}));

vi.mock("@xterm/addon-webgl", () => ({
  WebglAddon: class {
    private canvas: HTMLCanvasElement | null = null;
    private lossHandler: (() => void) | null = null;
    constructor() {
      mockState.webglCreates += 1;
    }
    onContextLoss(cb: () => void) {
      this.lossHandler = cb;
      mockState.onContextLossCallbacks.push(cb);
      return { dispose: () => { this.lossHandler = null; } };
    }
    activate(term: { element?: HTMLElement | null }) {
      const screen = term.element?.querySelector(".xterm-screen");
      if (screen) {
        const canvas = document.createElement("canvas");
        canvas.width = 640;
        canvas.height = 400;
        screen.appendChild(canvas);
        this.canvas = canvas;
        mockState.activeWebglCanvases.push(canvas);
      }
    }
    dispose() {
      mockState.webglDisposes += 1;
      // Triggering loss inside dispose proves our guard ignores intentional teardown.
      this.lossHandler?.();
      this.canvas?.remove();
      this.canvas = null;
    }
  },
}));

vi.mock("@xterm/xterm", () => ({
  Terminal: class MockTerminal {
    options: Record<string, unknown>;
    element: HTMLDivElement | null = null;
    textarea: HTMLTextAreaElement | null = null;
    rows = 24;
    cols = 80;
    buffer = { active: { viewportY: 0, baseY: 200 } };
    private selection = "";
    parser = {
      registerDcsHandler: () => ({ dispose() {} }),
      registerCsiHandler: () => ({ dispose() {} }),
    };
    unicode = { activeVersion: "6" };
    constructor(opts: Record<string, unknown>) {
      mockState.terminalCreates += 1;
      this.options = { ...opts };
    }
    loadAddon(addon: { activate: (term: unknown) => void }) {
      addon.activate(this);
    }
    registerLinkProvider() { return { dispose() {} }; }
    open(container: HTMLElement) {
      const root = document.createElement("div");
      const screen = document.createElement("div");
      screen.className = "xterm-screen";
      root.appendChild(screen);
      container.appendChild(root);
      this.element = root;
      this.textarea = document.createElement("textarea");
      root.appendChild(this.textarea);
    }
    onBell() { return { dispose() {} }; }
    focus() {}
    refresh() { mockState.refreshCalls += 1; }
    scrollToLine(line: number) { this.buffer.active.viewportY = line; }
    select(text: string) { this.selection = text; }
    getSelection() { return this.selection; }
    dispose() { this.element?.remove(); }
  },
}));

describe("useXterm WebGL release on hide and lazy chat-only init", () => {
  const reports: Array<Record<string, unknown>> = [];

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    mockState.terminalCreates = 0;
    mockState.webglCreates = 0;
    mockState.webglDisposes = 0;
    mockState.loseContextCalls = 0;
    mockState.refreshCalls = 0;
    mockState.activeWebglCanvases.length = 0;
    mockState.onContextLossCallbacks.length = 0;
    mockState.viewportObservers = 0;
    reports.length = 0;

    setXtermFrameScheduler((cb) => cb());
    vi.stubGlobal("ResizeObserver", class {
      observe() { mockState.viewportObservers += 1; }
      disconnect() { mockState.viewportObservers = Math.max(0, mockState.viewportObservers - 1); }
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation((kind: string) => {
      if (kind === "webgl2") {
        return {
          VIEWPORT: 0x0ba2,
          drawingBufferWidth: 640,
          drawingBufferHeight: 400,
          isContextLost: () => false,
          getParameter: () => [0, 0, 640, 400],
          viewport: vi.fn(),
          getExtension: (name: string) =>
            name === "WEBGL_lose_context"
              ? { loseContext: () => { mockState.loseContextCalls += 1; } }
              : null,
        } as unknown as WebGL2RenderingContext;
      }
      return null;
    });
    __setInvokeForTest(async <T,>(cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "report_webgl_status" && args) reports.push(args);
      return undefined as T;
    });
  });

  afterEach(() => {
    __setInvokeForTest(null);
    setXtermFrameScheduler(null);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("defers Terminal construction while chat-only, releases WebGL + cursorBlink on hide, and restores on show keeping scroll and selection", async () => {
    const host = document.createElement("div");
    const reactHost = document.createElement("div");
    document.body.append(host, reactHost);

    let exposedTerm: (Terminal & { scrollToLine?: (line: number) => void; select?: (text: string) => void }) | null = null;
    function Harness({ initEnabled, renderEnabled }: { initEnabled: boolean; renderEnabled: boolean }) {
      const containerRef = useRef<HTMLDivElement | null>(host);
      const { termRef } = useXterm({ containerRef, initEnabled, renderEnabled });
      exposedTerm = termRef.current as typeof exposedTerm;
      return null;
    }

    const root = createRoot(reactHost);

    // 1. Agent tab viewed only in Chat mode constructs ZERO Terminal / WebGL instances.
    await act(async () => { root.render(<Harness initEnabled={false} renderEnabled={false} />); });
    expect(mockState.terminalCreates).toBe(0);
    expect(mockState.webglCreates).toBe(0);
    expect(exposedTerm).toBeNull();

    // 2. Switching to Terminal view constructs 1 Terminal + 1 WebGL context and paints synchronously.
    await act(async () => { root.render(<Harness initEnabled={true} renderEnabled={true} />); });
    expect(mockState.terminalCreates).toBe(1);
    expect(mockState.webglCreates).toBe(1);
    expect(mockState.webglDisposes).toBe(0);
    expect(mockState.viewportObservers).toBe(1);
    expect(mockState.refreshCalls).toBeGreaterThanOrEqual(1);
    expect(exposedTerm).not.toBeNull();
    expect(exposedTerm!.options.cursorBlink).toBe(true);

    // Establish user scrollback position + text selection before hiding.
    exposedTerm!.scrollToLine?.(42);
    exposedTerm!.select?.("selected output");
    const firstCanvas = mockState.activeWebglCanvases[0];

    // 3. Hiding the terminal disposes WebGL, loses the GPU context, zeroes canvas, pauses blink, and reports no spurious context_lost.
    await act(async () => { root.render(<Harness initEnabled={false} renderEnabled={false} />); });
    expect(mockState.webglDisposes).toBe(1);
    expect(mockState.loseContextCalls).toBe(1);
    expect(mockState.viewportObservers).toBe(0);
    expect(firstCanvas.width).toBe(0);
    expect(firstCanvas.height).toBe(0);
    expect(exposedTerm!.options.cursorBlink).toBe(false);
    expect(reports.filter((entry) => entry.state === "context_lost")).toHaveLength(0);

    // 4. Showing again restores WebGL synchronously on the SAME Terminal instance without losing scroll or selection.
    const refreshesBeforeShow = mockState.refreshCalls;
    await act(async () => { root.render(<Harness initEnabled={true} renderEnabled={true} />); });
    expect(mockState.terminalCreates).toBe(1);
    expect(mockState.webglCreates).toBe(2);
    expect(mockState.viewportObservers).toBe(1);
    expect(mockState.refreshCalls).toBeGreaterThan(refreshesBeforeShow);
    expect(exposedTerm!.options.cursorBlink).toBe(true);
    expect(exposedTerm!.buffer.active.viewportY).toBe(42);
    expect(exposedTerm!.getSelection()).toBe("selected output");

    await act(async () => { root.unmount(); });
    host.remove();
    reactHost.remove();
  });
});
