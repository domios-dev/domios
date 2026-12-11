import { type MutableRefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { reducedMotion } from "../../lib/appearanceMotion";
import { settleLeave } from "./leaveSettlement";

export const DEFAULT_HAIRLINE_DELAY_MS = 400;
export const DEFAULT_SWAP_TIMEOUT_MS = 8_000;

export interface AppFrameDescriptor {
  identityKey: string;
  frameKey: string;
  src: string;
}

export type SeamlessFrameRole = "active" | "pending" | "exiting";

export interface RenderedAppFrame {
  key: string;
  src: string;
  role: SeamlessFrameRole;
}

export type HairlineState = "hidden" | "visible" | "leaving";

export interface ReloadFailure {
  frameKey: string;
  detail: string;
}

export interface UseSeamlessAppFrameOptions {
  target: AppFrameDescriptor | null;
  activeIframeRef: MutableRefObject<HTMLIFrameElement | null>;
  pendingIframeRef: MutableRefObject<HTMLIFrameElement | null>;
  onFrameReady: () => void;
  hairlineDelayMs?: number;
  loadTimeoutMs?: number;
}

interface FrameSlot {
  key: string;
  src: string;
}

interface ActiveSlot extends FrameSlot {
  loaded: boolean;
}

interface SeamlessState {
  identityKey: string | null;
  active: ActiveSlot | null;
  pending: FrameSlot | null;
  exiting: FrameSlot | null;
  hairline: HairlineState;
  failedReload: ReloadFailure | null;
}

function initialState(target: AppFrameDescriptor | null): SeamlessState {
  if (!target) {
    return {
      identityKey: null,
      active: null,
      pending: null,
      exiting: null,
      hairline: "hidden",
      failedReload: null,
    };
  }
  return {
    identityKey: target.identityKey,
    active: { key: target.frameKey, src: target.src, loaded: false },
    pending: null,
    exiting: null,
    hairline: "hidden",
    failedReload: null,
  };
}

export function useSeamlessAppFrame({
  target,
  activeIframeRef,
  pendingIframeRef,
  onFrameReady,
  hairlineDelayMs = DEFAULT_HAIRLINE_DELAY_MS,
  loadTimeoutMs = DEFAULT_SWAP_TIMEOUT_MS,
}: UseSeamlessAppFrameOptions) {
  const [state, setState] = useState<SeamlessState>(() => initialState(target));
  const stateRef = useRef(state);
  stateRef.current = state;

  const onFrameReadyRef = useRef(onFrameReady);
  onFrameReadyRef.current = onFrameReady;
  const readyDispatchedKeyRef = useRef<string | null>(null);
  const hairlineTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const timeoutTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearHairlineTimer = useCallback(() => {
    if (hairlineTimerRef.current !== null) {
      clearTimeout(hairlineTimerRef.current);
      hairlineTimerRef.current = null;
    }
  }, []);

  const clearTimeoutTimer = useCallback(() => {
    if (timeoutTimerRef.current !== null) {
      clearTimeout(timeoutTimerRef.current);
      timeoutTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    setState((prev) => {
      if (!target) {
        if (prev.identityKey === null && prev.active === null) return prev;
        return initialState(null);
      }
      if (prev.identityKey !== target.identityKey || !prev.active) {
        readyDispatchedKeyRef.current = null;
        return initialState(target);
      }
      if (!prev.active.loaded) {
        if (prev.active.key === target.frameKey && prev.active.src === target.src) {
          return prev;
        }
        readyDispatchedKeyRef.current = null;
        return {
          ...prev,
          active: { key: target.frameKey, src: target.src, loaded: false },
          pending: null,
          exiting: null,
          hairline: "hidden",
          failedReload: null,
        };
      }
      if (prev.active.key === target.frameKey) {
        return prev;
      }
      if (prev.failedReload?.frameKey === target.frameKey) {
        return prev;
      }
      if (prev.pending?.key === target.frameKey && prev.pending.src === target.src) {
        return prev;
      }
      return {
        ...prev,
        pending: { key: target.frameKey, src: target.src },
      };
    });
  }, [target]);

  const failPending = useCallback(
    (frameKey: string, detail: string) => {
      const current = stateRef.current;
      if (!current.pending || current.pending.key !== frameKey) return;
      clearHairlineTimer();
      clearTimeoutTimer();
      pendingIframeRef.current = null;
      const instant = reducedMotion();
      setState((prev) => {
        if (!prev.pending || prev.pending.key !== frameKey) return prev;
        return {
          ...prev,
          pending: null,
          hairline: prev.hairline === "visible" ? (instant ? "hidden" : "leaving") : "hidden",
          failedReload: { frameKey, detail },
        };
      });
    },
    [clearHairlineTimer, clearTimeoutTimer, pendingIframeRef],
  );

  const hasPending = state.pending !== null;
  const pendingKey = state.pending?.key ?? null;

  useEffect(() => {
    if (!hasPending) {
      clearHairlineTimer();
      return;
    }
    if (stateRef.current.hairline === "visible" || hairlineTimerRef.current !== null) {
      return;
    }
    hairlineTimerRef.current = setTimeout(() => {
      hairlineTimerRef.current = null;
      setState((prev) => (prev.pending ? { ...prev, hairline: "visible" } : prev));
    }, hairlineDelayMs);
  }, [hasPending, hairlineDelayMs, clearHairlineTimer]);

  useEffect(() => {
    clearTimeoutTimer();
    if (!pendingKey) return;
    const targetKey = pendingKey;
    timeoutTimerRef.current = setTimeout(() => {
      timeoutTimerRef.current = null;
      failPending(
        targetKey,
        `Timed out after ${Math.round(loadTimeoutMs / 1000)}s waiting for the updated app to load.`,
      );
    }, loadTimeoutMs);
    return clearTimeoutTimer;
  }, [pendingKey, loadTimeoutMs, clearTimeoutTimer, failPending]);

  useEffect(() => {
    return () => {
      clearHairlineTimer();
      clearTimeoutTimer();
    };
  }, [clearHairlineTimer, clearTimeoutTimer]);

  const commitPending = useCallback(
    (frameKey: string) => {
      const current = stateRef.current;
      if (!current.pending || current.pending.key !== frameKey || !current.active) return;
      clearHairlineTimer();
      clearTimeoutTimer();

      const oldEl = activeIframeRef.current;
      const newEl = pendingIframeRef.current;
      const hadFocus = Boolean(oldEl && document.activeElement === oldEl);
      if (newEl) {
        activeIframeRef.current = newEl;
      }
      pendingIframeRef.current = null;
      readyDispatchedKeyRef.current = frameKey;
      onFrameReadyRef.current();
      if (hadFocus && newEl) {
        try {
          newEl.focus({ preventScroll: true });
        } catch {
          newEl.focus();
        }
      }

      const instant = reducedMotion();
      setState((prev) => {
        if (!prev.pending || prev.pending.key !== frameKey || !prev.active) return prev;
        return {
          ...prev,
          exiting: instant ? null : { key: prev.active.key, src: prev.active.src },
          active: { key: prev.pending.key, src: prev.pending.src, loaded: true },
          pending: null,
          hairline: prev.hairline === "visible" ? (instant ? "hidden" : "leaving") : "hidden",
          failedReload: null,
        };
      });
    },
    [activeIframeRef, pendingIframeRef, clearHairlineTimer, clearTimeoutTimer],
  );

  const handlePendingReady = useCallback(() => {
    const key = stateRef.current.pending?.key;
    if (key) {
      commitPending(key);
    }
  }, [commitPending]);

  const handleActiveReady = useCallback(() => {
    setState((prev) => {
      if (!prev.active || prev.active.loaded) return prev;
      return { ...prev, active: { ...prev.active, loaded: true } };
    });
  }, []);

  const handleFrameLoad = useCallback(
    (role: SeamlessFrameRole, frameKey: string) => {
      if (role === "pending") {
        commitPending(frameKey);
        return;
      }
      if (role === "active") {
        setState((prev) => {
          if (!prev.active || prev.active.key !== frameKey || prev.active.loaded) return prev;
          return { ...prev, active: { ...prev.active, loaded: true } };
        });
        if (readyDispatchedKeyRef.current !== frameKey) {
          readyDispatchedKeyRef.current = frameKey;
          onFrameReadyRef.current();
        }
      }
    },
    [commitPending],
  );

  const handleFrameError = useCallback(
    (role: SeamlessFrameRole, frameKey: string) => {
      if (role === "pending") {
        failPending(frameKey, "The updated app frame reported a load error.");
      }
    },
    [failPending],
  );

  const handleExitingTransitionEnd = useCallback((frameKey: string, propertyName: string) => {
    if (propertyName !== "opacity") return;
    setState((prev) => (prev.exiting?.key === frameKey ? { ...prev, exiting: null } : prev));
  }, []);

  const handleHairlineTransitionEnd = useCallback((propertyName: string) => {
    if (propertyName !== "opacity") return;
    setState((prev) => (prev.hairline === "leaving" ? { ...prev, hairline: "hidden" } : prev));
  }, []);

  // A leave whose fade never ran (hidden surface, skipped style change) gets no transitionend.
  const hairlineElRef = useRef<HTMLElement | null>(null);
  const exitingElRef = useRef<HTMLIFrameElement | null>(null);
  const bindHairlineRef = useCallback((el: HTMLElement | null) => { hairlineElRef.current = el; }, []);
  useLayoutEffect(() => {
    if (state.hairline !== "leaving") return;
    return settleLeave(hairlineElRef.current, "opacity", () => handleHairlineTransitionEnd("opacity"));
  }, [state.hairline, handleHairlineTransitionEnd]);
  const exitingKey = state.exiting?.key ?? null;
  useLayoutEffect(() => {
    if (!exitingKey) return;
    const dispose = settleLeave(exitingElRef.current, "opacity", () => handleExitingTransitionEnd(exitingKey, "opacity"));
    return () => { dispose(); exitingElRef.current = null; };
  }, [exitingKey, handleExitingTransitionEnd]);

  const bindFrameRef = useCallback(
    (role: SeamlessFrameRole, frameKey: string) => (el: HTMLIFrameElement | null) => {
      if (role === "active") {
        if (el) {
          activeIframeRef.current = el;
        } else if (stateRef.current.active?.key === frameKey) {
          activeIframeRef.current = null;
        }
      } else if (role === "pending") {
        if (el) {
          pendingIframeRef.current = el;
        } else if (stateRef.current.pending?.key === frameKey) {
          pendingIframeRef.current = null;
        }
      } else if (el) {
        exitingElRef.current = el;
      }
    },
    [activeIframeRef, pendingIframeRef],
  );

  const frames = useMemo<RenderedAppFrame[]>(() => {
    const list: RenderedAppFrame[] = [];
    if (state.exiting) {
      list.push({ key: state.exiting.key, src: state.exiting.src, role: "exiting" });
    }
    if (state.active) {
      list.push({ key: state.active.key, src: state.active.src, role: "active" });
    }
    if (state.pending) {
      list.push({ key: state.pending.key, src: state.pending.src, role: "pending" });
    }
    return list;
  }, [state.exiting, state.active, state.pending]);

  return {
    frames,
    hairline: state.hairline,
    failedReload: state.failedReload,
    reducedMotionActive: reducedMotion(),
    bindFrameRef,
    handleFrameLoad,
    handleFrameError,
    handlePendingReady,
    handleActiveReady,
    handleExitingTransitionEnd,
    handleHairlineTransitionEnd,
    bindHairlineRef,
  };
}
