import { DEV_BUILD } from "../../lib/devBuild";
import { recordClientHealth } from "../../lib/clientJournal";

type Timing = { id: string; tabId: string; adopted: boolean; received: boolean; started: number; responseAt?: number; adoptedAt?: number; cancelPaint?: () => void };
const pending = new Map<string, Timing>();
const EDGES = ["request", "response", "adopted", "painted"] as const;
const MEASURE_NAMES = ["chat_start:response", "chat_start:adopted", "chat_start:painted", "chat_start:total"] as const;
const MAX_CHAT_START_MEASURES = 64;
let sequence = 0;
let measureCount = 0;

function clearTimingMarks(id: string): void {
  if (!DEV_BUILD) return;
  for (const edge of EDGES) performance.clearMarks(`chat_start:${id}:${edge}`);
}

function recordMeasure(name: string, options: PerformanceMeasureOptions): void {
  if (measureCount >= MAX_CHAT_START_MEASURES) {
    for (const measureName of MEASURE_NAMES) performance.clearMeasures(measureName);
    measureCount = 0;
  }
  performance.measure(name, options);
  measureCount++;
}

export function beginChatStartTiming(tabId: string): Timing | undefined {
  const prev = pending.get(tabId);
  if (prev) {
    prev.cancelPaint?.();
    clearTimingMarks(prev.id);
  }
  const timing: Timing = { id: `${tabId}:${++sequence}`, tabId, adopted: false, received: false, started: performance.now() };
  pending.set(tabId, timing);
  if (DEV_BUILD) performance.mark(`chat_start:${timing.id}:request`);
  return timing;
}

export function chatStartTimingEdge(timing: Timing | undefined, edge: "response" | "adopted", response?: unknown): void {
  if (!timing) return;
  if (edge === "response") timing.responseAt = performance.now();
  else timing.adoptedAt = performance.now();
  const elapsedMs = Math.round(performance.now() - timing.started);
  if (edge === "response" && elapsedMs >= 2_000) {
    recordClientHealth({ event: "chat-connect-slow", tabId: timing.tabId, elapsedMs, responseMs: elapsedMs });
  }
  if (DEV_BUILD) {
    performance.mark(`chat_start:${timing.id}:${edge}`);
    const previous = edge === "response" ? "request" : "response";
    const rowCount = edge === "response" && response && typeof response === "object" && "messages" in response && Array.isArray((response as { messages?: unknown[] }).messages)
      ? (response as { messages: unknown[] }).messages.length
      : undefined;
    recordMeasure(`chat_start:${edge}`, {
      start: `chat_start:${timing.id}:${previous}`,
      end: `chat_start:${timing.id}:${edge}`,
      detail: { tabId: timing.tabId, requestId: timing.id, ...(rowCount !== undefined ? { rowCount } : {}) },
    });
  }
  if (edge === "adopted") timing.adopted = true;
  else timing.received = true;
}

export function adoptChatStartTiming(tabId: string): void {
  const timing = pending.get(tabId);
  if (timing?.received && !timing.adopted) chatStartTimingEdge(timing, "adopted");
}

export function paintChatStartTiming(tabId: string): void {
  if (typeof requestAnimationFrame !== "function") return;
  const timing = pending.get(tabId);
  if (!timing?.adopted || timing.cancelPaint) return;
  let second = 0;
  const first = requestAnimationFrame(() => {
    second = requestAnimationFrame(() => {
      if (pending.get(tabId) !== timing) return;
      const elapsedMs = Math.round(performance.now() - timing.started);
      if (elapsedMs >= 2_000) recordClientHealth({ event: "chat-connect-slow", tabId, elapsedMs,
        responseMs: Math.round((timing.responseAt ?? timing.started) - timing.started),
        adoptionMs: Math.round((timing.adoptedAt ?? timing.responseAt ?? timing.started) - (timing.responseAt ?? timing.started)),
        paintMs: Math.round(performance.now() - (timing.adoptedAt ?? timing.started)) });
      if (DEV_BUILD) {
        performance.mark(`chat_start:${timing.id}:painted`);
        for (const [name, start] of [["painted", "adopted"], ["total", "request"]]) {
          recordMeasure(`chat_start:${name}`, {
            start: `chat_start:${timing.id}:${start}`, end: `chat_start:${timing.id}:painted`,
            detail: { tabId, requestId: timing.id },
          });
        }
        clearTimingMarks(timing.id);
      }
      pending.delete(tabId);
    });
  });
  timing.cancelPaint = () => {
    cancelAnimationFrame(first);
    cancelAnimationFrame(second);
    timing.cancelPaint = undefined;
  };
}

export function cancelChatStartPaintTiming(tabId: string): void {
  const timing = pending.get(tabId);
  if (!timing) return;
  timing.cancelPaint?.();
  clearTimingMarks(timing.id);
  pending.delete(tabId);
}
