import { invoke } from "@tauri-apps/api/core";

/**
 * DEV-only measurement for comparing app surface backends on one machine (native child webviews vs
 * iframes): input-to-frame latency of real host keystrokes and host frame intervals, written to the
 * shell log every few seconds together with the shell's placement counters.
 */
const REPORT_EVERY_MS = 5_000;
const SLOW_FRAME_MS = 34;

interface SampleSummary {
  n: number;
  p50: number;
  p95: number;
  max: number;
}

function summarize(samples: number[]): SampleSummary {
  if (samples.length === 0) return { n: 0, p50: 0, p95: 0, max: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q: number) => Math.round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]);
  return { n: sorted.length, p50: at(0.5), p95: at(0.95), max: Math.round(sorted[sorted.length - 1]) };
}

let started = false;

export function startSurfaceProbe(): void {
  if (started) return;
  started = true;
  const keyLatencies: number[] = [];
  const frameIntervals: number[] = [];
  let lastFrame = 0;

  document.addEventListener(
    "keydown",
    (event) => {
      const at = event.timeStamp;
      requestAnimationFrame(() => requestAnimationFrame(() => keyLatencies.push(performance.now() - at)));
    },
    { capture: true, passive: true },
  );
  const onFrame = (now: number) => {
    if (lastFrame > 0) frameIntervals.push(now - lastFrame);
    lastFrame = now;
    requestAnimationFrame(onFrame);
  };
  requestAnimationFrame(onFrame);
  document.addEventListener("visibilitychange", () => {
    lastFrame = 0;
  });

  setInterval(() => {
    const frames = frameIntervals.splice(0);
    const report = {
      keys: summarize(keyLatencies.splice(0)),
      frames: { ...summarize(frames), slow: frames.filter((interval) => interval > SLOW_FRAME_MS).length },
    };
    void invoke("app_surface_probe_report", { report }).catch(() => undefined);
  }, REPORT_EVERY_MS);
}
