import fs from "node:fs";
import path from "node:path";
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useSwarmCanvas } from "../components/Swarm/useSwarmCanvas";
import type { SwarmState } from "../components/Swarm/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ROOT = process.cwd();
const SCAN_ROOTS = ["src", "packages"];

/** Any continuous 60/120 Hz CSS animation keeps WebView2's swapchain committing
 *  every screen refresh (~14-18% GPU CPU). New always-visible indicators MUST use
 *  the shared 12 fps APNG masks in packages/chat-ui/src/motion/motionSprites.css.
 *  This short allowlist covers only occasional panels, modals, voice recording,
 *  and brief transient loading states explicitly deferred from the APNG family. */
const ALLOWED_CSS_INFINITE: Record<string, { max: number; reason: string }> = {
  "src/components/Apps/appFrameSwap.css": { max: 1, reason: "transient app frame swap hairline during reload" },
  "src/components/Canvas/missionControl/missionControl.css": { max: 7, reason: "Mission Control panel (open only on demand)" },
  "src/components/Canvas/missionControl/underway.css": { max: 1, reason: "Mission Control underway bar (open only on demand)" },
  "src/components/MemoryPanel/dreams.css": { max: 1, reason: "MemoryPanel dream progress bar (unmounted when hidden)" },
  "src/components/MeshPanel/cloudMachines.css": { max: 2, reason: "Mesh panel cloud cards (suspended when hidden)" },
  "src/components/shared/areaAsk/areaAsk.css": { max: 1, reason: "transient surface area-ask capture overlay" },
  "src/components/Sidebar/spinalCord.css": { max: 2, reason: "Spinal Cord popover graphic (open only on click)" },
  "src/components/Snake/SnakeGame.css": { max: 1, reason: "Snake easter-egg modal (open only while playing)" },
  "src/components/Terminal/composerDock.css": { max: 3, reason: "active voice dictation recording indicators" },
  "src/components/Terminal/RestoreStatePanel.css": { max: 1, reason: "transient full-pane restore progress bar" },
  "src/components/Terminal/statusLinePicker.css": { max: 1, reason: "transient status-line apply highlight" },
  "src/components/Usage/styles.css": { max: 3, reason: "Usage popover/modal refresh and overshoot pulse" },
  "src/styles/globals.css": { max: 4, reason: "active voice pulse, transient skeleton/progress/terminal-loading" },
  "packages/chat-ui/src/media/mediaPlaceholder.css": { max: 3, reason: "transient media loading placeholder (removed on load or failure)" },
};

const ALLOWED_TAILWIND_ANIMATE: Record<string, { max: number; reason: string }> = {
  "src/components/AgentPicker/ProviderCard.tsx": { max: 1, reason: "transient provider status loading text" },
  "src/components/MemoryPanel/MemoryActivityTab.tsx": { max: 1, reason: "MemoryPanel live dot (panel suspended when hidden)" },
  "src/components/Terminal/ComposerAttachButton.tsx": { max: 1, reason: "transient file upload pulse on attach icon" },
  "src/components/Titlebar/MeshPresenceTray.tsx": { max: 1, reason: "transient peer connecting pulse" },
  "packages/chat-ui/src/codeterm/AppAreaQuestionCard.tsx": { max: 1, reason: "transient screenshot placeholder while loading" },
  "packages/chat-ui/src/LocalImageGallery.tsx": { max: 1, reason: "transient image gallery loading placeholder" },
};

function walkFiles(dir: string, exts: Set<string>, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, exts, out);
    } else if (exts.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

function stripCssComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "");
}

describe("endless animation guard", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("refuses any new CSS infinite animation outside the documented allowlist", () => {
    const cssFiles = SCAN_ROOTS.flatMap((root) => walkFiles(path.join(ROOT, root), new Set([".css"])));
    const violations: string[] = [];

    for (const file of cssFiles) {
      const rel = path.relative(ROOT, file).replace(/\\/g, "/");
      const text = stripCssComments(fs.readFileSync(file, "utf8"));
      const matches = text.match(/\binfinite\b/g) ?? [];
      if (matches.length === 0) continue;
      const allowed = ALLOWED_CSS_INFINITE[rel];
      if (!allowed) {
        violations.push(`${rel}: found ${matches.length} 'infinite' CSS animation(s); use shared APNG sprites in packages/chat-ui/src/motion/motionSprites.css`);
      } else if (matches.length > allowed.max) {
        violations.push(`${rel}: found ${matches.length} 'infinite' CSS animation(s), allowlist max is ${allowed.max} (${allowed.reason})`);
      }
    }

    expect(violations).toEqual([]);
  });

  it("refuses Tailwind animate-spin/bounce/ping everywhere and any new animate-pulse outside the allowlist", () => {
    const tsFiles = SCAN_ROOTS.flatMap((root) => walkFiles(path.join(ROOT, root), new Set([".ts", ".tsx"])));
    const violations: string[] = [];

    for (const file of tsFiles) {
      const rel = path.relative(ROOT, file).replace(/\\/g, "/");
      if (/\.test\.[jt]sx?$/.test(rel)) continue;
      const text = fs.readFileSync(file, "utf8");
      const forbidden = text.match(/\banimate-(?:spin|bounce|ping)\b/g) ?? [];
      if (forbidden.length > 0) {
        violations.push(`${rel}: forbidden Tailwind utility ${forbidden.join(", ")}; use MotionSpinner / shared APNG sprites`);
      }
      const pulses = text.match(/\banimate-pulse\b/g) ?? [];
      if (pulses.length > 0) {
        const allowed = ALLOWED_TAILWIND_ANIMATE[rel];
        if (!allowed) {
          violations.push(`${rel}: unapproved animate-pulse (${pulses.length}); use shared APNG sprites`);
        } else if (pulses.length > allowed.max) {
          violations.push(`${rel}: animate-pulse count ${pulses.length} exceeds allowlist max ${allowed.max} (${allowed.reason})`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("stops scheduling requestAnimationFrame in useSwarmCanvas once nodes settle and wakes on demand", () => {
    const queued: FrameRequestCallback[] = [];
    let nextId = 1;
    vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
      queued.push(cb);
      return nextId++;
    });
    vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation(() => {});

    const fakeCtx = {
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      fillRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      translate: vi.fn(),
      scale: vi.fn(),
      beginPath: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      arcTo: vi.fn(),
      closePath: vi.fn(),
      bezierCurveTo: vi.fn(),
      fillText: vi.fn(),
      createRadialGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
    } as unknown as CanvasRenderingContext2D;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(fakeCtx);

    const state: SwarmState = {
      nodes: new Map([
        ["n1", {
          id: "n1",
          title: "Worker",
          role: "Worker",
          status: "Working",
          parentId: null,
          x: 100,
          y: 100,
          targetX: 100,
          targetY: 100,
          spawnTime: -10_000,
          deadTime: null,
          flashColor: null,
          flashStart: 0,
        }],
      ]),
      edges: new Map(),
      viewport: { x: 0, y: 0, zoom: 1 },
    };

    const wakeRef: { current: (() => void) | null } = { current: null };
    function Probe() {
      const ref = useRef<HTMLCanvasElement | null>(null);
      wakeRef.current = useSwarmCanvas(ref, state, true);
      return <canvas ref={ref} />;
    }

    const host = document.createElement("div");
    document.body.append(host);
    const root: Root = createRoot(host);
    try {
      act(() => { root.render(<Probe />); });
      expect(queued).toHaveLength(1);

      // Running the initial draw for a settled working node must NOT schedule another rAF.
      const first = queued.shift()!;
      first(performance.now());
      expect(queued).toHaveLength(0);

      // Explicit wake schedules one on-demand frame and stops again when settled.
      wakeRef.current?.();
      expect(queued).toHaveLength(1);
      queued.shift()!(performance.now());
      expect(queued).toHaveLength(0);

      // Particle arrival triggers a 300ms parent flash: must keep drawing until flash clears, then stop.
      const parent = state.nodes.get("n1")!;
      state.nodes.set("n2", {
        ...parent,
        id: "n2",
        parentId: "n1",
        y: 260,
        targetY: 260,
      });
      let clockNow = 20_000;
      vi.spyOn(performance, "now").mockImplementation(() => clockNow);
      state.edges.set("n1->n2", {
        from: "n1",
        to: "n2",
        particles: [{ id: "p1", progress: 0, startTime: clockNow - 700 }],
      });
      wakeRef.current?.();
      expect(queued).toHaveLength(1);
      // Frame 1: last particle finishes, sets parent.flashColor + flashStart = 20_000 -> must schedule next frame.
      queued.shift()!(clockNow);
      expect(parent.flashColor).not.toBeNull();
      expect(queued).toHaveLength(1);
      // Frame 2 (350ms later): flash clears and stops scheduling rAF.
      clockNow += 350;
      queued.shift()!(clockNow);
      expect(parent.flashColor).toBeNull();
      expect(queued).toHaveLength(0);
    } finally {
      act(() => { root.unmount(); });
    }
  });
});
