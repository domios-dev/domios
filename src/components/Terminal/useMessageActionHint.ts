import { useEffect, useRef, useState, type RefObject } from "react";
import { createStillHoverHint, messageHintBudget } from "./messageActionHint";

type MotionListener = () => void;

const motionListeners = new Set<MotionListener>();
let sharedMotionObserver: MutationObserver | null = null;
let sharedReducedMedia: MediaQueryList | null = null;

function notifyMotionListeners(): void {
  for (const listener of motionListeners) listener();
}

function subscribeMotionStop(listener: MotionListener): () => void {
  if (motionListeners.size === 0 && typeof window !== "undefined") {
    sharedReducedMedia = typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)")
      : null;
    sharedReducedMedia?.addEventListener("change", notifyMotionListeners);
    if (typeof MutationObserver !== "undefined" && document.documentElement) {
      sharedMotionObserver = new MutationObserver(notifyMotionListeners);
      sharedMotionObserver.observe(document.documentElement, {
        attributes: true,
        subtree: true,
        attributeFilter: ["data-motion"],
      });
    }
  }
  motionListeners.add(listener);
  return () => {
    motionListeners.delete(listener);
    if (motionListeners.size === 0) {
      sharedMotionObserver?.disconnect();
      sharedMotionObserver = null;
      sharedReducedMedia?.removeEventListener("change", notifyMotionListeners);
      sharedReducedMedia = null;
    }
  };
}

export function useMessageActionHint(row: RefObject<HTMLElement | null>, disabled: boolean) {
  const [hint, setHint] = useState(false);
  const live = useRef(disabled);
  live.current = disabled;
  const unsubscribeRef = useRef<(() => void) | null>(null);
  const detachMotionWatch = () => {
    unsubscribeRef.current?.();
    unsubscribeRef.current = null;
  };
  const controller = useRef<ReturnType<typeof createStillHoverHint> | null>(null);
  if (!controller.current) controller.current = createStillHoverHint({
    schedule: (callback, delay) => window.setTimeout(callback, delay),
    cancel: (handle) => window.clearTimeout(handle as number),
    allowed: () => !live.current && !window.matchMedia("(pointer: coarse)").matches && !window.matchMedia("(prefers-reduced-motion: reduce)").matches && !row.current?.closest('[data-motion="paused"]'),
    claim: () => messageHintBudget.claim(),
    show: () => setHint(true),
  });
  const attachMotionWatch = () => {
    if (unsubscribeRef.current) return;
    unsubscribeRef.current = subscribeMotionStop(() => {
      if (window.matchMedia("(prefers-reduced-motion: reduce)").matches || row.current?.closest('[data-motion="paused"]')) {
        controller.current?.stop();
        setHint(false);
        detachMotionWatch();
      }
    });
  };
  useEffect(() => {
    if (disabled) {
      controller.current?.stop();
      detachMotionWatch();
      setHint(false);
    }
  }, [disabled]);
  useEffect(() => () => {
    detachMotionWatch();
    controller.current?.leave();
  }, [row]);
  return {
    hint,
    enter: () => { attachMotionWatch(); controller.current?.enter(); },
    move: () => { attachMotionWatch(); controller.current?.move(); },
    leave: () => { detachMotionWatch(); controller.current?.leave(); setHint(false); },
    finish: () => { detachMotionWatch(); setHint(false); },
    opened: () => { detachMotionWatch(); messageHintBudget.opened(); controller.current?.stop(); setHint(false); },
  };
}
