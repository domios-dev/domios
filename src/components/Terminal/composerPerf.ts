declare global {
  interface Window {
    __composerPerf?: {
      inputMarks: Array<{ id: number; at: number; inputType: string }>;
      paintLatencies: number[];
      renderCounts: Record<string, number>;
      compositionEvents: string[];
      ignoredKeys: string[];
    };
  }
}

let composerInputMarkId = 0;

export function recordComposerRender(tabId: string): void {
  if (typeof window === "undefined") return;
  const perf = window.__composerPerf;
  if (!perf) return;
  perf.renderCounts[tabId] = (perf.renderCounts[tabId] ?? 0) + 1;
}

export function recordComposerBeforeInput(inputType: string): void {
  if (typeof window === "undefined") return;
  const perf = window.__composerPerf;
  if (!perf) return;
  perf.inputMarks.push({
    id: composerInputMarkId += 1,
    at: performance.now(),
    inputType,
  });
}

export function recordComposerPaint(): void {
  if (typeof window === "undefined") return;
  const perf = window.__composerPerf;
  const mark = perf?.inputMarks.shift();
  if (!perf || !mark) return;
  requestAnimationFrame(() => {
    perf.paintLatencies.push(performance.now() - mark.at);
  });
}

export function recordComposerIgnoredKey(key: string): void {
  if (typeof window === "undefined") return;
  window.__composerPerf?.ignoredKeys.push(key);
}
