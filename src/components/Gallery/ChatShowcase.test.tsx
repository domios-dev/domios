import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatShowcase, isChatShowcaseRoute } from "./ChatShowcase";
import { buildCrystalGlbBytes, buildWavAudioBytes } from "./showcaseMediaFixtures";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;
const originalMermaid = (window as unknown as { mermaid?: unknown }).mermaid;

beforeEach(() => {
  (window as unknown as { mermaid?: unknown }).mermaid = {
    initialize: () => {},
    render: async (_id: string, code: string) => ({
      svg: `<svg data-testid="mock-mermaid"><title>${code.slice(0, 24)}</title></svg>`,
    }),
  };
});

async function flush(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function mountShowcase(): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<ChatShowcase />);
  });
  await flush(6);
  return host;
}

afterEach(async () => {
  if (root) {
    await act(async () => root!.unmount());
    root = null;
  }
  host?.remove();
  host = null;
  (window as unknown as { mermaid?: unknown }).mermaid = originalMermaid;
  vi.restoreAllMocks();
});

describe("ChatShowcase offline fixtures", () => {
  it("detects ?prototype=chat-showcase route cleanly", () => {
    expect(isChatShowcaseRoute("?prototype=chat-showcase")).toBe(true);
    expect(isChatShowcaseRoute("?foo=1&prototype=chat-showcase")).toBe(true);
    expect(isChatShowcaseRoute("?prototype=gallery")).toBe(false);
    expect(isChatShowcaseRoute("")).toBe(false);
  });

  it("builds valid PCM WAV audio and binary glTF 2.0 crystal with 2 NLA clips", () => {
    const wav = buildWavAudioBytes("warm-chord", 0.5);
    const wavHeader = String.fromCharCode(...wav.slice(0, 4), ...wav.slice(8, 12));
    expect(wavHeader).toBe("RIFFWAVE");
    expect(wav.byteLength).toBeGreaterThan(44);

    const glb = buildCrystalGlbBytes();
    const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
    expect(view.getUint32(0, true)).toBe(0x46546c67); // "glTF"
    expect(view.getUint32(4, true)).toBe(2);
    expect(view.getUint32(8, true)).toBe(glb.byteLength);

    const jsonLen = view.getUint32(12, true);
    expect(view.getUint32(16, true)).toBe(0x4e4f534a); // "JSON"
    const parsed = JSON.parse(new TextDecoder().decode(glb.slice(20, 20 + jsonLen))) as {
      animations: { name: string }[];
      accessors: { min?: number[]; max?: number[] }[];
    };
    expect(parsed.animations.map((a) => a.name)).toEqual(["Spin_Idle", "Bounce_Pulse"]);
    expect(parsed.accessors[0].min).toHaveLength(3);
    expect(parsed.accessors[0].max).toHaveLength(3);
  });
});

describe("ChatShowcase component", () => {
  it("mounts cleanly, renders all major categories, and revokes blob URLs on unmount", async () => {
    const created: string[] = [];
    const revoked: string[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      const url = `blob:showcase-${created.length + 1}`;
      created.push(url);
      return url;
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
      revoked.push(url);
    });

    const el = await mountShowcase();

    expect(el.querySelector('[data-testid="chat-showcase"]')).not.toBeNull();
    for (const secId of ["sec-user", "sec-inbound", "sec-text", "sec-tools", "sec-code", "sec-blocks"]) {
      expect(el.querySelector(`[data-testid="showcase-section-${secId}"]`)).not.toBeNull();
    }

    // Delivery states, grouped tool run, and rich blocks all present
    expect(el.querySelector('[data-state="uncertain"]')).not.toBeNull();
    expect(el.textContent).toContain("Read × 5");
    expect(el.querySelectorAll('[data-testid="chat-ds-image"]').length).toBeGreaterThanOrEqual(2);
    expect(el.querySelectorAll('[data-testid="chat-ds-audio"]').length).toBeGreaterThanOrEqual(2);
    expect(el.querySelector('[data-testid="chat-ds-video"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="chat-ds-model3d"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="chat-ds-compare"]')).not.toBeNull();
    expect(el.querySelectorAll('[data-testid="chat-ds-document"]').length).toBeGreaterThanOrEqual(2);
    expect(el.querySelector('[data-testid="table-document-view"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="chat-ds-guide"]')).not.toBeNull();
    expect(el.querySelectorAll('button[aria-label^="Pick "]')).toHaveLength(0);
    const mount3d = el.querySelector<HTMLButtonElement>('button[aria-label^="Load 3D viewer for "]');
    expect(mount3d).not.toBeNull();
    expect(mount3d?.textContent?.trim()).toBe("3D");
    expect(el.querySelectorAll('button[aria-label^="Reveal "]')).toHaveLength(0);
    expect(el.querySelectorAll('button[aria-label^="Reload "]')).toHaveLength(0);
    expect(el.querySelectorAll('button[aria-label^="Actions for "]').length).toBeGreaterThanOrEqual(6);
    expect(created.length).toBeGreaterThanOrEqual(10);

    await act(async () => root!.unmount());
    root = null;
    expect(revoked).toEqual(created);
  });

  it("toggles theme, wallpaper, streaming mode, choice actions, inspector drawer, and fullscreen", async () => {
    const el = await mountShowcase();
    const container = el.querySelector<HTMLElement>('[data-testid="chat-showcase"]')!;

    // Theme & wallpaper toggles
    expect(container.dataset.theme).toBe("dark");
    expect(container.dataset.wallpaper).toBe("off");
    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="showcase-theme-light"]')!.click();
      el.querySelector<HTMLButtonElement>('[data-testid="showcase-wallpaper-toggle"]')!.click();
    });
    expect(container.dataset.theme).toBe("light");
    expect(container.dataset.wallpaper).toBe("on");
    expect(el.querySelector(".ct-chat-wallpaper")).not.toBeNull();

    // Streaming toggle
    const streamBtn = el.querySelector<HTMLButtonElement>('[data-testid="showcase-streaming-toggle"]')!;
    expect(streamBtn.getAttribute("aria-pressed")).toBe("false");
    await act(async () => streamBtn.click());
    expect(streamBtn.getAttribute("aria-pressed")).toBe("true");
    await act(async () => streamBtn.click());
    expect(streamBtn.getAttribute("aria-pressed")).toBe("false");

    // Interactive <ds-choice> click + action toast + reset
    const approveBtn = el.querySelector<HTMLButtonElement>('button[data-choice-option="Approve v3"]')!;
    expect(approveBtn).not.toBeNull();
    await act(async () => approveBtn.click());
    await flush(3);
    expect(el.querySelector('[data-testid="showcase-action-toast"]')?.textContent).toContain('choice -> "Approve v3"');

    // Media blocks render zero Pick buttons and expose ⋮ card menus
    expect(el.querySelector('button[aria-label^="Pick "]')).toBeNull();
    const audioMenuBtn = el.querySelector<HTMLButtonElement>('button[aria-label="Actions for Voice Audition A — Warm Chord"]');
    expect(audioMenuBtn).not.toBeNull();

    // Open glass Fullscreen lightbox on <ds-video> and close cleanly without duplicate controls
    const fullscreenVideo = el.querySelector<HTMLButtonElement>('button[aria-label="Fullscreen Shader Wave Turntable"]')!;
    expect(fullscreenVideo).not.toBeNull();
    await act(async () => fullscreenVideo.click());
    await flush(2);
    const videoDialog = document.querySelector('[role="dialog"][aria-label="Fullscreen Shader Wave Turntable"]');
    expect(videoDialog).not.toBeNull();
    expect(videoDialog?.querySelectorAll('button[aria-label="Close fullscreen viewer"]')).toHaveLength(1);
    expect(videoDialog?.querySelectorAll('button[aria-label^="Inspect "]')).toHaveLength(0);
    await act(async () => videoDialog!.querySelector<HTMLButtonElement>('button[aria-label="Close fullscreen viewer"]')!.click());
    await flush(2);

    // Open right-side MediaInspectorView from <ds-compare> and dismiss it
    const inspectCompare = el.querySelector<HTMLButtonElement>('button[aria-label="Inspect Wireframe Pass vs ACES PBR"]')!;
    expect(inspectCompare).not.toBeNull();
    await act(async () => inspectCompare.click());
    await flush(3);
    const inspector = el.querySelector('[data-testid="media-inspector-view"]');
    expect(inspector).not.toBeNull();
    expect(inspector?.getAttribute("data-inspector-kind")).toBe("compare");

    const closeInspector = el.querySelector<HTMLButtonElement>('[data-testid="plan-side-panel-close"]')!;
    await act(async () => closeInspector.click());
    expect(el.querySelector('[data-testid="media-inspector-view"]')).toBeNull();

    // Trigger Fullscreen on <ds-document> and close it cleanly
    const fullscreenDoc = el.querySelector<HTMLButtonElement>('button[aria-label="Fullscreen release-notes.md"]')!;
    expect(fullscreenDoc).not.toBeNull();
    await act(async () => fullscreenDoc.click());
    await flush(2);
    const closeFullscreen = document.querySelector<HTMLButtonElement>('button[aria-label="Close fullscreen viewer"]');
    expect(closeFullscreen).not.toBeNull();
    await act(async () => closeFullscreen!.click());
  });

  it("exercises Perf HUD, +100 stress messages, 30ms stream burst, agent flood jump-to-bottom, and 0/1/8 queue stack", async () => {
    vi.useFakeTimers();
    try {
      const el = await mountShowcase();

      // Live Perf HUD renders FPS, ms, and baseline message count
      const hud = el.querySelector('[data-testid="showcase-perf-hud"]');
      expect(hud).not.toBeNull();
      const msgsNode = el.querySelector('[data-testid="showcase-perf-msgs"]')!;
      const initialCount = Number.parseInt(msgsNode.textContent ?? "0", 10);
      expect(initialCount).toBeGreaterThan(20);

      // +100 msgs appends 100 mixed messages
      await act(async () => {
        el.querySelector<HTMLButtonElement>('[data-testid="showcase-stress-add"]')!.click();
      });
      expect(Number.parseInt(msgsNode.textContent ?? "0", 10)).toBe(initialCount + 100);
      expect(el.querySelector('[data-testid="showcase-stress-stream"]')).not.toBeNull();

      // Stream burst streams tokens every 30ms into the >1100px assistant message
      const burstBtn = el.querySelector<HTMLButtonElement>('[data-testid="showcase-stream-burst-toggle"]')!;
      await act(async () => burstBtn.click());
      expect(burstBtn.getAttribute("aria-pressed")).toBe("true");
      await act(async () => {
        vi.advanceTimersByTime(150);
      });
      expect(el.textContent).toContain("Live 30ms Token Burst Telemetry");
      await act(async () => burstBtn.click());
      expect(burstBtn.getAttribute("aria-pressed")).toBe("false");

      // Agent flood (+10) while scrolled up surfaces jump-to-bottom indicator
      const surface = el.querySelector<HTMLElement>('[data-testid="tab-session-chat-messages"]')!;
      Object.defineProperty(surface, "scrollHeight", { configurable: true, value: 4000 });
      Object.defineProperty(surface, "clientHeight", { configurable: true, value: 600 });
      surface.scrollTop = 100;
      await act(async () => {
        surface.dispatchEvent(new Event("scroll"));
      });
      await act(async () => {
        el.querySelector<HTMLButtonElement>('[data-testid="showcase-agent-flood"]')!.click();
      });
      await act(async () => {
        vi.advanceTimersByTime(1200);
      });
      const jumpBtn = el.querySelector<HTMLButtonElement>('[data-testid="showcase-jump-bottom"]');
      expect(jumpBtn).not.toBeNull();
      expect(jumpBtn?.textContent).toContain("10 new messages");
      expect(surface.scrollTop).toBe(100);

      await act(async () => jumpBtn!.click());
      expect(el.querySelector('[data-testid="showcase-jump-bottom"]')).toBeNull();

      // Queue stack (0 / 1 / 8) with collapsible summary for 8
      expect(el.querySelector('[data-testid="showcase-queue-stack"]')).toBeNull();
      await act(async () => {
        el.querySelector<HTMLButtonElement>('[data-testid="showcase-queue-1"]')!.click();
      });
      expect(el.querySelector('[data-testid="showcase-queue-stack"]')?.getAttribute("data-queue-count")).toBe("1");

      await act(async () => {
        el.querySelector<HTMLButtonElement>('[data-testid="showcase-queue-8"]')!.click();
      });
      const stack = el.querySelector('[data-testid="showcase-queue-stack"]')!;
      expect(stack.getAttribute("data-queue-count")).toBe("8");
      expect(stack.textContent).toContain("8 messages queued");
      expect(stack.textContent).toContain("Latest (You):");
      expect(el.querySelector('[data-testid="showcase-queue-list"]')).toBeNull();

      await act(async () => {
        el.querySelector<HTMLButtonElement>('[data-testid="showcase-queue-toggle"]')!.click();
      });
      expect(el.querySelectorAll('[data-testid="showcase-queue-list"] li')).toHaveLength(8);

      // Reset clears stress messages, flood, and queue stack
      await act(async () => {
        el.querySelector<HTMLButtonElement>('[data-testid="showcase-stress-reset"]')!.click();
      });
      expect(Number.parseInt(msgsNode.textContent ?? "0", 10)).toBe(initialCount);
      expect(el.querySelector('[data-testid="showcase-queue-stack"]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
