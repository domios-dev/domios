import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostTranscriptChange } from "@codeterm/chat-core";
import { useVisibleSecondClock } from "@codeterm/chat-ui";
import { __setInvokeForTest, __setListenForTest } from "../lib/bridge";
import { setEventStreamId } from "../lib/eventStreamReady";
import { useDocumentPerfState } from "./useDocumentPerfState";
import { usePlanSettingsClock } from "../components/Canvas/missionControl/usePlanSettingsClock";
import { clearHostChatPictures, hostChatScope, readHostChatPicture } from "../components/Terminal/hostChatPictures";
import { useHostChatReader } from "../components/Terminal/useHostChatReader";
import { hostChange, hostChatEvent, hostPage, hostRow, hostStartPage } from "../components/Terminal/hostTranscript.testSupport";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let activeRoot: Root | null = null;
let activeHost: HTMLDivElement | null = null;

function setVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
  document.dispatchEvent(new Event("visibilitychange"));
}

function useDocumentVisible(): boolean {
  return useSyncExternalStore(
    (onStoreChange) => {
      document.addEventListener("visibilitychange", onStoreChange);
      return () => document.removeEventListener("visibilitychange", onStoreChange);
    },
    () => document.visibilityState !== "hidden",
    () => true,
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  setVisibility("visible");
  clearHostChatPictures();
  setEventStreamId("fixture-stream");
});

afterEach(() => {
  if (activeRoot) {
    act(() => { activeRoot!.unmount(); });
    activeRoot = null;
  }
  activeHost?.remove();
  activeHost = null;
  delete document.documentElement.dataset.motion;
  delete document.documentElement.dataset.layerHidden;
  delete document.documentElement.dataset.windowResizing;
  setVisibility("visible");
  clearHostChatPictures();
  setEventStreamId(null);
  __setInvokeForTest(null);
  __setListenForTest(null);
  vi.useRealTimers();
});

describe("hidden/minimized window idle behavior (visible-but-unfocused stays live)", () => {
  it("shares 1 timer across 10 live clocks when visible, runs 0 timers & 0 transcript commits while hidden, catches up on return, and stays live on blur", async () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    let clockRenders = 0;
    let planRenders = 0;
    let chatRenders = 0;
    const tabId = "hidden-test";
    const scope = hostChatScope(tabId, "s1", "n1");
    let emit: ((change: HostTranscriptChange) => void) | undefined;
    __setListenForTest((async (name: string, handler: (event: { payload: unknown }) => void) => {
      if (name === `tab-chat-msg-${tabId}`) emit = (change) => handler({ payload: hostChatEvent(tabId, change) });
      return () => {};
    }) as Parameters<typeof __setListenForTest>[0]);
    __setInvokeForTest((async (command: string, args?: Record<string, unknown>) => {
      if (command === "chat_start") return hostStartPage(args?.subscriptionId, hostPage([hostRow("m1", 0, "seed")], { revision: 1 }));
      return {};
    }) as Parameters<typeof __setInvokeForTest>[0]);

    function ToolTimer() {
      clockRenders += 1;
      return <span>{useVisibleSecondClock(true)}</span>;
    }
    function PlanClock() {
      planRenders += 1;
      return <span>{usePlanSettingsClock()}</span>;
    }
    function ChatView() {
      chatRenders += 1;
      const visible = useDocumentVisible();
      const { state } = useHostChatReader({ tabId, sessionId: "s1", nonce: "n1", active: true, live: visible });
      return <output data-testid="chat-out">{state.rows.map((r) => r.content).join("")}</output>;
    }
    function Harness() {
      useDocumentPerfState();
      return (
        <div>
          {Array.from({ length: 10 }, (_, i) => <ToolTimer key={i} />)}
          <PlanClock />
          <ChatView />
        </div>
      );
    }

    activeHost = document.createElement("div");
    document.body.appendChild(activeHost);
    activeRoot = createRoot(activeHost);

    await act(async () => { activeRoot!.render(<Harness />); });
    // 10 live tool timers share ONE 1s interval (+ 1 plan clock 30s interval = 2 total, NOT 11).
    expect(setIntervalSpy).toHaveBeenCalledTimes(2);

    // Window blur while still visible: motion, layers, timers, and streaming MUST stay live.
    act(() => { window.dispatchEvent(new Event("blur")); });
    expect(document.documentElement.dataset.motion).toBeUndefined();
    expect(document.documentElement.dataset.layerHidden).toBeUndefined();
    const clockBeforeBlurTick = clockRenders;
    act(() => { vi.advanceTimersByTime(1000); });
    expect(clockRenders).toBeGreaterThan(clockBeforeBlurTick);

    // Minimize / hide window: pause motion & backdrop layers, clear timers, hold transcript commits.
    act(() => { setVisibility("hidden"); });
    expect(document.documentElement.dataset.motion).toBe("paused");
    expect(document.documentElement.dataset.layerHidden).toBe("true");

    const clockAtHide = clockRenders;
    const planAtHide = planRenders;
    const chatAtHide = chatRenders;

    act(() => {
      for (let i = 0; i < 50; i++) {
        emit?.(hostChange(2 + i, { upserts: [hostRow("m1", 0, `chunk-${i}`)] }));
      }
      vi.advanceTimersByTime(60_000);
    });

    // Zero timer ticks and zero React transcript commits while minimized.
    expect(clockRenders).toBe(clockAtHide);
    expect(planRenders).toBe(planAtHide);
    expect(chatRenders).toBe(chatAtHide);
    // Underlying host picture stays synchronously up-to-date in memory.
    expect(readHostChatPicture(scope).rows[0]?.content).toBe("chunk-49");

    // Return to visible: immediate catch-up in 1 commit showing the exact latest state.
    act(() => { setVisibility("visible"); });
    expect(document.documentElement.dataset.motion).toBeUndefined();
    expect(document.documentElement.dataset.layerHidden).toBeUndefined();
    expect(chatRenders).toBe(chatAtHide + 1);
    expect(activeHost.querySelector('[data-testid="chat-out"]')?.textContent).toBe("chunk-49");
    expect(clockRenders).toBeGreaterThan(clockAtHide);
    expect(planRenders).toBeGreaterThan(planAtHide);
  });

  it("keeps useVisibleSecondClock(false) snapshot cached across renders without starting an interval", () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const values: number[] = [];
    function CompletedCard({ rev }: { rev: number }) {
      const stamp = useVisibleSecondClock(false);
      values.push(stamp);
      return <span data-rev={rev}>{stamp}</span>;
    }

    activeHost = document.createElement("div");
    document.body.appendChild(activeHost);
    activeRoot = createRoot(activeHost);

    act(() => { activeRoot!.render(<CompletedCard rev={1} />); });
    expect(setIntervalSpy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(5_000);
    act(() => { activeRoot!.render(<CompletedCard rev={2} />); });
    expect(values.length).toBe(2);
    expect(values[1]).toBe(values[0]);
  });
});
