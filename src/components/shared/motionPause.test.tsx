import fs from "node:fs";
import path from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MotionSpinner } from "@codeterm/chat-ui/MotionSpinner";
import { ThoughtLine } from "../../../packages/chat-ui/src/toolcard/ThoughtLine";
import { ChatLiveTail } from "../Terminal/ChatLiveTail";
import { ActivityDots } from "./ActivityDots";
import { BusyBrand } from "./BusyBrand";
import { SidebarDrawer } from "../Sidebar/SidebarDrawer";
import { useDocumentPerfState } from "../../hooks/useDocumentPerfState";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface FakeObserver {
  callback: IntersectionObserverCallback;
  observed: Set<Element>;
  disconnected: boolean;
}

describe("motion pauses off-screen, covered, and minimized without freezing on blur", () => {
  const originalIO = globalThis.IntersectionObserver;
  const observers: FakeObserver[] = [];

  beforeEach(() => {
    observers.length = 0;
    class TrackingIO {
      private record: FakeObserver;
      constructor(callback: IntersectionObserverCallback) {
        this.record = { callback, observed: new Set(), disconnected: false };
        observers.push(this.record);
      }
      observe(el: Element) { this.record.observed.add(el); }
      unobserve(el: Element) { this.record.observed.delete(el); }
      disconnect() { this.record.observed.clear(); this.record.disconnected = true; }
      takeRecords() { return []; }
      root = null;
      rootMargin = "";
      thresholds = [];
    }
    globalThis.IntersectionObserver = TrackingIO as unknown as typeof IntersectionObserver;
  });

  afterEach(() => {
    globalThis.IntersectionObserver = originalIO;
    document.body.innerHTML = "";
    delete document.documentElement.dataset.motion;
  });

  it("shares one IntersectionObserver across 10 active dots, pauses only scrolled-out dots, and disconnects when idle", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root: Root = createRoot(host);

    const renderDots = (active: boolean) => {
      act(() => {
        root.render(
          <div>
            {Array.from({ length: 10 }, (_, i) => (
              <ActivityDots key={i} active={active} data-testid={`dot-${i}`} />
            ))}
          </div>,
        );
      });
    };

    renderDots(true);
    expect(observers).toHaveLength(1);
    expect(observers[0].observed.size).toBe(10);

    const nodes = Array.from({ length: 10 }, (_, i) =>
      host.querySelector<HTMLElement>(`[data-testid="dot-${i}"]`)!,
    );

    // 7 scrolled out, 3 visible
    act(() => {
      observers[0].callback(
        nodes.map((target, index) => ({
          target,
          isIntersecting: index < 3,
        })) as unknown as IntersectionObserverEntry[],
        observers[0] as unknown as IntersectionObserver,
      );
    });

    const pausedCount = nodes.filter((el) => el.dataset.motion === "paused").length;
    expect(pausedCount).toBe(7);
    expect(nodes[0].dataset.motion).toBeUndefined();
    expect(nodes[9].dataset.motion).toBe("paused");

    // Scroll dot-9 back into view -> resumes immediately
    act(() => {
      observers[0].callback(
        [{ target: nodes[9], isIntersecting: true }] as unknown as IntersectionObserverEntry[],
        observers[0] as unknown as IntersectionObserver,
      );
    });
    expect(nodes[9].dataset.motion).toBeUndefined();

    // Unmount releases the single shared observer completely
    act(() => { root.unmount(); });
    expect(observers[0].disconnected).toBe(true);
    expect(observers[0].observed.size).toBe(0);
  });

  it("pauses a closed SidebarDrawer and resumes it when opened", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root: Root = createRoot(host);

    act(() => {
      root.render(
        <SidebarDrawer phone={true} shown={false}>
          <ActivityDots active data-testid="drawer-dot" />
        </SidebarDrawer>,
      );
    });
    const drawer = host.querySelector<HTMLElement>('[data-testid="sidebar-drawer"]')!;
    expect(drawer.dataset.motion).toBe("paused");
    expect(drawer.dataset.layerHidden).toBe("true");

    act(() => {
      root.render(
        <SidebarDrawer phone={true} shown={true}>
          <ActivityDots active data-testid="drawer-dot" />
        </SidebarDrawer>,
      );
    });
    expect(drawer.dataset.motion).toBeUndefined();
    expect(drawer.dataset.layerHidden).toBeUndefined();

    act(() => { root.unmount(); });
  });

  it("never freezes document motion on window blur, only when minimized/hidden", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root: Root = createRoot(host);

    function Probe() {
      useDocumentPerfState();
      return null;
    }

    act(() => { root.render(<Probe />); });
    act(() => { window.dispatchEvent(new Event("blur")); });
    expect(document.documentElement.dataset.motion).toBeUndefined();

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(document.documentElement.dataset.motion).toBe("paused");

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(document.documentElement.dataset.motion).toBeUndefined();

    act(() => { root.unmount(); });
  });

  it("pauses BusyBrand when scrolled out of view and disconnects when inactive", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root: Root = createRoot(host);

    act(() => { root.render(<BusyBrand size={14} active />); });
    expect(observers).toHaveLength(1);
    const brand = host.querySelector<HTMLElement>(".ct-busy-brand")!;
    expect(brand.dataset.active).toBe("true");
    expect(brand.dataset.motion).toBeUndefined();

    act(() => {
      observers[0].callback(
        [{ target: brand, isIntersecting: false }] as unknown as IntersectionObserverEntry[],
        observers[0] as unknown as IntersectionObserver,
      );
    });
    expect(brand.dataset.motion).toBe("paused");

    act(() => { root.render(<BusyBrand size={14} active={false} />); });
    expect(brand.dataset.active).toBeUndefined();
    expect(observers[0].disconnected).toBe(true);

    act(() => { root.unmount(); });
  });

  it("shares the viewport observer with MotionSpinner and ChatLiveTail shimmer, and removes streaming dots from ThoughtLine", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root: Root = createRoot(host);

    act(() => {
      root.render(
        <div>
          <ActivityDots active data-testid="shared-dots" />
          <MotionSpinner size={12} data-testid="shared-spinner" />
          <ThoughtLine text="Checking files" streaming />
          <ChatLiveTail
            view={{
              kind: "thinking",
              text: "Thinking",
              fullText: "Thinking",
              shimmer: true,
              tone: "muted",
              startedAtMs: null,
              revealMessageId: null,
              srText: "Thinking",
            }}
          />
        </div>,
      );
    });

    expect(observers).toHaveLength(1);
    expect(observers[0].observed.size).toBe(3);

    const spinner = host.querySelector<HTMLElement>('[data-testid="shared-spinner"]')!;
    const thoughtLabel = host.querySelector<HTMLElement>(".ct-thought-label")!;
    const shimmerText = host.querySelector<HTMLElement>(".ct-chat-live-tail__text")!;
    expect(spinner.classList.contains("ct-motion-spinner")).toBe(true);
    expect(spinner.dataset.motion).toBeUndefined();
    expect(thoughtLabel.textContent).toBe("Thoughts");
    expect(host.querySelector(".ct-thought-caption .activity-dots")).toBeNull();
    expect(shimmerText.dataset.shimmer).toBe("active");

    act(() => {
      observers[0].callback(
        [
          { target: spinner, isIntersecting: false },
          { target: shimmerText, isIntersecting: false },
        ] as unknown as IntersectionObserverEntry[],
        observers[0] as unknown as IntersectionObserver,
      );
    });
    expect(spinner.dataset.motion).toBe("paused");
    expect(shimmerText.dataset.shimmer).toBe("paused");

    act(() => { root.unmount(); });
    expect(observers[0].disconnected).toBe(true);
  });

  it("locks all shared APNG sprites to the 83ms tick with static still-frame companions and zero infinite CSS animations in Part 1 sheets", () => {
    const assetsDir = path.resolve(process.cwd(), "packages/chat-ui/src/motion/assets");
    for (const base of ["dots-3", "dots-2", "dots-1", "spinner", "brand-breathe", "shimmer-dark", "shimmer-light"]) {
      const anim = fs.readFileSync(path.join(assetsDir, `${base}.png`));
      const still = fs.readFileSync(path.join(assetsDir, `${base}-still.png`));
      expect(anim.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      expect(still.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      expect(still.includes(Buffer.from("acTL"))).toBe(false);

      // Parse fcTL chunks and confirm every frame delay is an integer multiple of 83ms.
      let offset = 8;
      let fctlCount = 0;
      while (offset + 8 <= anim.length) {
        const len = anim.readUInt32BE(offset);
        const type = anim.subarray(offset + 4, offset + 8).toString("ascii");
        if (type === "fcTL") {
          fctlCount++;
          const delayNum = anim.readUInt16BE(offset + 8 + 20);
          const delayDen = anim.readUInt16BE(offset + 8 + 22);
          expect(delayDen).toBe(1000);
          expect(delayNum % 83).toBe(0);
          expect(delayNum).toBeGreaterThanOrEqual(83);
        }
        offset += 12 + len;
      }
      expect(fctlCount).toBeGreaterThan(1);
    }

    for (const rel of [
      "src/styles/agent-state.css",
      "src/components/Sidebar/sidebarPanel.css",
      "src/components/Terminal/chatLiveTail.css",
      "packages/chat-ui/src/toolcard/thoughtLine.css",
      "packages/chat-ui/src/motion/motionSprites.css",
    ]) {
      const css = fs.readFileSync(path.resolve(process.cwd(), rel), "utf8");
      expect(css, `${rel} must not contain CSS infinite animations`).not.toMatch(/\binfinite\b/);
    }
  });
});
