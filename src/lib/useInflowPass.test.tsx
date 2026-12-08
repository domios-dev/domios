import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appActivityKey, createSurfaceActivityStore, recordAppActivity, SURFACE_PULSE_MS, type SurfaceActivityStore } from "./surfaceActivity";
import { useInflowPass } from "./useInflowPass";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("app activity", () => {
  it("records an agent's call under the app's key and ignores payloads without an app", () => {
    const store = createSurfaceActivityStore();
    recordAppActivity({ app_id: "audio-studio", verb: "render", actor: "Lumiere" }, store);
    expect(store.pulse(appActivityKey("audio-studio"))).toEqual({ nonce: 1, verb: "render" });
    expect(store.actor(appActivityKey("audio-studio"))).toBe("Lumiere");
    recordAppActivity({ verb: "render" }, store);
    recordAppActivity(null, store);
    expect(store.pulse(appActivityKey(""))).toBeNull();
  });
});

describe("useInflowPass", () => {
  function mount(store: SurfaceActivityStore) {
    const seen: Array<string | undefined> = [];
    function Probe() {
      const pass = useInflowPass(appActivityKey("audio-studio"), store);
      seen.push(pass);
      return <span data-pass={pass ?? ""} />;
    }
    const host = document.createElement("div");
    const root = createRoot(host);
    act(() => root.render(<Probe />));
    return { current: () => host.querySelector("span")?.getAttribute("data-pass") ?? "", unmount: () => act(() => root.unmount()) };
  }

  it("plays one pass per call and rests afterwards", () => {
    const store = createSurfaceActivityStore();
    const probe = mount(store);
    expect(probe.current()).toBe("");
    act(() => recordAppActivity({ app_id: "audio-studio", verb: "render" }, store));
    expect(probe.current()).toBe("a");
    act(() => { vi.advanceTimersByTime(SURFACE_PULSE_MS); });
    expect(probe.current()).toBe("");
    probe.unmount();
  });

  it("chains calls that land mid-pass instead of restarting the pass", () => {
    const store = createSurfaceActivityStore();
    const probe = mount(store);
    act(() => recordAppActivity({ app_id: "audio-studio", verb: "a" }, store));
    act(() => { vi.advanceTimersByTime(200); });
    act(() => recordAppActivity({ app_id: "audio-studio", verb: "b" }, store));
    act(() => { vi.advanceTimersByTime(100); });
    act(() => recordAppActivity({ app_id: "audio-studio", verb: "c" }, store));
    // Still the first pass: the later calls did not restart it.
    expect(probe.current()).toBe("a");
    act(() => { vi.advanceTimersByTime(SURFACE_PULSE_MS - 300); });
    // The queued calls collapse into exactly one more pass, under the other name so the CSS restarts.
    expect(probe.current()).toBe("b");
    act(() => { vi.advanceTimersByTime(SURFACE_PULSE_MS); });
    expect(probe.current()).toBe("");
    probe.unmount();
  });
});
