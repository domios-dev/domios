import { useEffect, useLayoutEffect, useRef } from "react";
import { scheduleAfterPaint } from "./chatProjectionDiagnostics";
import { scheduleIdleWork } from "./chatViewportEnrichment";
import { flushTranscriptWindow } from "./transcriptStore";

/** Keeps at most one pending idle callback per active key: repeated updates while an idle
 *  callback is already queued refresh the work ref instead of canceling and rescheduling. */
export function useCoalescedIdleWork(
  active: boolean,
  resetKey: string,
  work: () => void,
  version: unknown,
  extraVersion?: unknown,
): void {
  const workRef = useRef(work);
  workRef.current = work;
  const cancelRef = useRef<(() => void) | null>(null);
  const keyRef = useRef(resetKey);

  useEffect(() => {
    if (!active) {
      cancelRef.current?.();
      cancelRef.current = null;
      return;
    }
    if (keyRef.current !== resetKey) {
      cancelRef.current?.();
      cancelRef.current = null;
      keyRef.current = resetKey;
    }
    if (cancelRef.current !== null) return;
    cancelRef.current = scheduleIdleWork(() => {
      cancelRef.current = null;
      workRef.current();
    });
  }, [active, resetKey, version, extraVersion]);

  useEffect(() => () => {
    cancelRef.current?.();
    cancelRef.current = null;
  }, []);
}

/** Keeps at most one pending after-paint probe per tab: streamed updates while a probe is
 *  in flight update the tail ref instead of canceling and re-requesting double rAF frames. */
export function useCoalescedAfterPaint(
  tabId: string,
  tail: string | null,
  record: (tabId: string, tail: string | null) => void,
): void {
  const latestRef = useRef({ tabId, tail, record });
  latestRef.current = { tabId, tail, record };
  const cancelRef = useRef<(() => void) | null>(null);
  const lastRecordedRef = useRef<{ tabId: string; tail: string | null } | null>(null);
  const boundTabRef = useRef(tabId);

  useEffect(() => {
    if (boundTabRef.current !== tabId) {
      cancelRef.current?.();
      cancelRef.current = null;
      lastRecordedRef.current = null;
      boundTabRef.current = tabId;
    }
    const last = lastRecordedRef.current;
    if (cancelRef.current !== null) return;
    if (last && last.tabId === tabId && last.tail === tail) return;
    cancelRef.current = scheduleAfterPaint(() => {
      cancelRef.current = null;
      const current = latestRef.current;
      lastRecordedRef.current = { tabId: current.tabId, tail: current.tail };
      current.record(current.tabId, current.tail);
    });
  }, [tabId, tail]);

  useEffect(() => () => {
    cancelRef.current?.();
    cancelRef.current = null;
  }, []);
}

export function reuseEqualMap<K, V>(prev: ReadonlyMap<K, V> | null, next: ReadonlyMap<K, V>): ReadonlyMap<K, V> {
  if (!prev || prev.size !== next.size) return next;
  for (const [key, value] of next) {
    if (!prev.has(key) || prev.get(key) !== value) return next;
  }
  return prev;
}

export function reuseEqualSet<T>(prev: ReadonlySet<T> | null, next: ReadonlySet<T>): ReadonlySet<T> {
  if (!prev || prev.size !== next.size) return next;
  for (const value of next) {
    if (!prev.has(value)) return next;
  }
  return prev;
}

export function useStableEqualMap<K, V>(next: ReadonlyMap<K, V>): ReadonlyMap<K, V> {
  const ref = useRef<ReadonlyMap<K, V> | null>(null);
  return (ref.current = reuseEqualMap(ref.current, next));
}

export function useStableEqualSet<T>(next: ReadonlySet<T>): ReadonlySet<T> {
  const ref = useRef<ReadonlySet<T> | null>(null);
  return (ref.current = reuseEqualSet(ref.current, next));
}

/** Flushes any paced streamed prose immediately when a turn ends or a question, approval,
 *  or runtime/API error arrives so all preceding text paints before/with the urgent state. */
export function useFlushStreamOnUrgentState(windowKey: string, streamingActive: boolean, urgentKey: string): void {
  const prevRef = useRef({ windowKey, streamingActive, urgentKey });
  useLayoutEffect(() => {
    const prev = prevRef.current;
    prevRef.current = { windowKey, streamingActive, urgentKey };
    if (prev.windowKey !== windowKey) {
      if (urgentKey) flushTranscriptWindow(windowKey);
      return;
    }
    const turnEnded = prev.streamingActive && !streamingActive;
    const urgentChanged = urgentKey !== "" && urgentKey !== prev.urgentKey;
    if (turnEnded || urgentChanged) flushTranscriptWindow(windowKey);
  }, [windowKey, streamingActive, urgentKey]);
}
