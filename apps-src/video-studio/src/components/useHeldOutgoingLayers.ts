import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

/** The longest a cut may keep showing the outgoing picture while the incoming video decodes its first frame. */
export const HOLD_OUTGOING_MAX_MS = 600;

type Layer = { clip: { id: string } };

/**
 * The layers to draw: the current ones, plus, while an incoming video has no decoded frame yet, the layers it
 * replaced. Held layers keep their place among their siblings, so React never moves their DOM nodes: an
 * outgoing HTML or 3D scene keeps its iframe and canvas, and nothing remounts. Incoming layers sit above
 * them and stay transparent until their first frame, so the cut lands on a real picture, never the stage.
 */
export function mergeHeldLayers<L extends Layer>(previous: readonly L[], current: readonly L[]): L[] {
  const currentIds = new Set(current.map((layer) => layer.clip.id));
  const merged: L[] = [];
  let next = 0;
  for (const layer of previous) {
    if (currentIds.has(layer.clip.id)) {
      const at = current.findIndex((item) => item.clip.id === layer.clip.id);
      while (next <= at) merged.push(current[next++]);
    } else {
      merged.push(layer);
    }
  }
  while (next < current.length) merged.push(current[next++]);
  return merged;
}

/** Which video clips have a decoded frame on screen. A video layer reports true once `readyState >= 2` with a
 *  real width after its seek, and false when it unmounts. */
export function useVideoFrameReadiness(): {
  ready: ReadonlySet<string>;
  report: (clipId: string, ready: boolean) => void;
} {
  const [ready, setReady] = useState<ReadonlySet<string>>(() => new Set());
  const report = useCallback((clipId: string, isReady: boolean) => {
    setReady((current) => {
      if (current.has(clipId) === isReady) return current;
      const next = new Set(current);
      if (isReady) next.add(clipId);
      else next.delete(clipId);
      return next;
    });
  }, []);
  return { ready, report };
}

/**
 * Holds the outgoing layers while `waiting` (an incoming video has no frame yet), for at most `maxMs`.
 * `waiting` is derived during render from the incoming layers, so the hold starts on the cut's own frame.
 */
export function useHeldOutgoingLayers<L extends Layer>(
  current: readonly L[],
  waiting: boolean,
  maxMs = HOLD_OUTGOING_MAX_MS,
): { layers: readonly L[]; heldIds: ReadonlySet<string> } {
  const settled = useRef<readonly L[]>(current);
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    setExpired(false);
    if (!waiting) return;
    const timer = setTimeout(() => setExpired(true), maxMs);
    return () => clearTimeout(timer);
  }, [waiting, maxMs]);
  const hold = waiting && !expired;
  useLayoutEffect(() => {
    if (!hold) settled.current = current;
  });
  return heldStack(settled.current, current, hold);
}

/** The stack to draw for one render: `current`, or while holding, `current` with the settled layers it replaced. */
export function heldStack<L extends Layer>(
  settled: readonly L[],
  current: readonly L[],
  hold: boolean,
): { layers: readonly L[]; heldIds: ReadonlySet<string> } {
  if (!hold) return { layers: current, heldIds: EMPTY };
  const currentIds = new Set(current.map((layer) => layer.clip.id));
  const held = settled.filter((layer) => !currentIds.has(layer.clip.id));
  if (held.length === 0) return { layers: current, heldIds: EMPTY };
  return { layers: mergeHeldLayers(settled, current), heldIds: new Set(held.map((layer) => layer.clip.id)) };
}

const EMPTY: ReadonlySet<string> = new Set();
