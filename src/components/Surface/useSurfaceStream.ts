import { useCallback, useEffect, useRef, useState } from "react";
import { browserViewerTarget } from "./viewportOwnerModel";
import { publishNotice } from "../../lib/notices";
import { createFrameFeed, type FrameFeed } from "./frameFeed";
import { type StreamInput, type StreamViewport } from "./streamModel";
import { streamLifecycleAction } from "./streamLifecycle";
import type { SurfaceState } from "./surfaceChromeModel";
import { isPreviewPaused, NOTICE_KIND, resizeArgs, SURFACE_METHOD, type Disconnect, type StreamFrame, type SurfaceNotice, type SurfaceStreamTransport } from "./surfaceStreamTransport";

export interface SurfaceStream {
  state: SurfaceState;
  recentActivity: readonly { actor: string; text: string }[];
  notice: SurfaceNotice | null;
  /** Set by a preview_paused notice and cleared by the next frame. */
  paused: SurfaceNotice | null;
  unavailable: SurfaceNotice | null;
  frames: FrameFeed;
  subscribeCursor(listener: (cursor: string) => void): () => void;
  setNotice(notice: SurfaceNotice | null): void;
  onViewport(viewport: StreamViewport): void;
  onHidden(): void;
  takeControl(): Promise<boolean>;
  releaseControl(): void;
  viewer: string;
  prepareInput(input: StreamInput): StreamInput;
  invokeInput(input: StreamInput, method?: string, args?: Record<string, unknown>): Promise<unknown>;
  isCurrentInput(input: StreamInput): boolean;
}

interface Connection {
  disconnect: Disconnect | null;
  sent: StreamViewport | null;
  latest: StreamViewport | null;
}

const WAITING_VIEWPORT: StreamViewport = { w: 320, h: 240, dpr: 1 };

function agentActivity(state: SurfaceState) {
  const text = state.activity?.trim();
  return text && text !== "idle" && !state.viewportOwner ? { actor: state.actor || state.owner, text } : null;
}

export function useSurfaceStream(transport: SurfaceStreamTransport, initialState: SurfaceState, visible = true, interactive = false, onControlLost?: () => void): SurfaceStream {
  const [{ state, recentActivity }, setSnapshot] = useState(() => {
    const activity = agentActivity(initialState);
    return { state: initialState, recentActivity: activity ? [activity] : [] };
  });
  const [notice, setNotice] = useState<SurfaceNotice | null>(null);
  const [paused, setPaused] = useState<SurfaceNotice | null>(null);
  const [unavailable, setUnavailable] = useState<SurfaceNotice | null>(null);
  const unavailableRef = useRef(false);
  const pausedRef = useRef(false);
  const interactiveRef = useRef(interactive);
  interactiveRef.current = interactive;
  const connection = useRef<Connection>({ disconnect: null, sent: null, latest: null });
  const needsBrowserRef = useRef(Boolean(state.needsBrowser));
  needsBrowserRef.current = Boolean(state.needsBrowser);
  const [viewer] = useState(() => `${/Mobi|Android/i.test(navigator.userAgent) ? "Phone" : "Desktop"} · ${crypto.randomUUID()}`);
  const lease = useRef<number | null>(null);
  const nextLease = useRef(0);
  const streamEpoch = useRef(0);
  const generation = useRef<Promise<number | null>>(Promise.resolve(null));
  const onControlLostRef = useRef(onControlLost);
  onControlLostRef.current = onControlLost;
  const [feed] = useState(() => createFrameFeed());
  const cursorState = useRef<{ value: string; listeners: Set<(cursor: string) => void> }>({ value: "default", listeners: new Set() });

  const subscribeCursor = useCallback((listener: (cursor: string) => void) => {
    const store = cursorState.current;
    store.listeners.add(listener);
    listener(store.value);
    return () => { store.listeners.delete(listener); };
  }, []);

  const connect = useCallback((viewport: StreamViewport) => {
    const current = connection.current;
    current.sent = viewport;
    current.disconnect = transport.connect(viewport, {
      frame: (frame: StreamFrame) => {
        feed.publish(frame);
        if (unavailableRef.current) {
          unavailableRef.current = false;
          setUnavailable(null);
        }
        if (pausedRef.current) {
          pausedRef.current = false;
          setPaused(null);
        }
      },
      state: (next) => setSnapshot((previous) => {
        const activity = agentActivity(next);
        const prior = agentActivity(previous.state);
        return {
          state: next,
          recentActivity: activity && (activity.text !== prior?.text || activity.actor !== prior?.actor)
            ? [activity, ...previous.recentActivity].slice(0, 3) : previous.recentActivity,
        };
      }),
      cursor: (next: string) => {
        const store = cursorState.current;
        if (store.value === next) return;
        store.value = next;
        for (const listener of store.listeners) listener(next);
      },
      notice: (next: SurfaceNotice) => {
        if (next.kind === NOTICE_KIND.unavailable) {
          unavailableRef.current = true;
          setUnavailable(next);
        }
        if (!isPreviewPaused(next)) {
          setNotice(next);
          return;
        }
        pausedRef.current = true;
        setPaused(next);
      },
      open: () => {
        const epoch = ++streamEpoch.current;
        generation.current = transport.invoke<{ generation: number }>("viewer.info", { viewer })
          .then((result) => streamEpoch.current === epoch ? result.generation : null)
          .catch(() => null);
      },
      closed: () => {
        streamEpoch.current += 1;
        generation.current = Promise.resolve(null);
        lease.current = null;
        onControlLostRef.current?.();
      },
    }, viewer, browserViewerTarget(), interactiveRef.current);
  }, [transport, feed, viewer]);

  useEffect(() => {
    const current = connection.current;
    return () => {
      current.disconnect?.();
      current.disconnect = null;
      current.sent = null;
      streamEpoch.current += 1;
      generation.current = Promise.resolve(null);
      lease.current = null;
    };
  }, [connect]);

  useEffect(() => {
    const current = connection.current;
    if (!visible) {
      current.disconnect?.();
      current.disconnect = null;
      current.sent = null;
      current.latest = null;
      streamEpoch.current += 1;
      generation.current = Promise.resolve(null);
      lease.current = null;
    } else if (document.visibilityState !== "hidden" && current.latest && !current.disconnect) {
      connect(current.latest);
    }
  }, [connect, visible]);

  useEffect(() => {
    const onVisibilityChange = () => {
      const current = connection.current;
      if (document.visibilityState === "hidden") {
        current.disconnect?.();
        current.disconnect = null;
        current.sent = null;
        streamEpoch.current += 1;
        generation.current = Promise.resolve(null);
        lease.current = null;
        onControlLostRef.current?.();
      } else if (visible && !current.disconnect && (current.latest || needsBrowserRef.current)) {
        connect(current.latest ?? WAITING_VIEWPORT);
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [connect, visible]);

  useEffect(() => {
    const current = connection.current;
    if (state.needsBrowser && visible && document.visibilityState !== "hidden" && !current.disconnect) {
      connect(current.latest ?? WAITING_VIEWPORT);
    }
  }, [state.needsBrowser, visible, connect]);

  // While this viewer holds control, the page follows the pane size: one resize in flight, the latest size queued.
  const resizing = useRef<{ inFlight: boolean; pending: { viewport: StreamViewport; lease: number } | null }>({ inFlight: false, pending: null });
  const sendResize = useCallback(function send(viewport: StreamViewport, token: number) {
    const queue = resizing.current;
    if (lease.current !== token) return;
    if (queue.inFlight) {
      queue.pending = { viewport, lease: token };
      return;
    }
    queue.inFlight = true;
    connection.current.sent = viewport;
    const stream = generation.current;
    void stream.then((value) => {
      if (value === null || lease.current !== token) return;
      return transport.invoke(SURFACE_METHOD.resize, { ...resizeArgs(viewport), viewer, lease: token, stream: value });
    })
      .catch((error: unknown) => publishNotice({ kind: "debug", severity: "Warning", title: "Surface resize failed", detail: String(error) }))
      .finally(() => {
        queue.inFlight = false;
        const next = queue.pending;
        queue.pending = null;
        if (next && interactiveRef.current && connection.current.disconnect) send(next.viewport, next.lease);
      });
  }, [transport, viewer]);

  useEffect(() => {
    const current = connection.current;
    if (state.viewportOwner === viewer && current.latest && lease.current) sendResize(current.latest, lease.current);
  }, [state.viewportOwner, viewer, sendResize]);

  const onViewport = useCallback((viewport: StreamViewport) => {
    const current = connection.current;
    current.latest = viewport;
    const action = streamLifecycleAction(visible && document.visibilityState !== "hidden", current.disconnect !== null, current.sent, viewport);
    if (action === "connect") connect(viewport);
    else if (action === "resize" && interactiveRef.current && state.viewportOwner === viewer && lease.current) sendResize(viewport, lease.current);
    else if (action === "disconnect") {
      current.disconnect?.();
      current.disconnect = null;
      current.sent = null;
      streamEpoch.current += 1;
      generation.current = Promise.resolve(null);
      lease.current = null;
    }
  }, [connect, sendResize, state.viewportOwner, viewer, visible]);

  const onHidden = useCallback(() => {
    const current = connection.current;
    current.disconnect?.();
    current.disconnect = null;
    current.sent = null;
    streamEpoch.current += 1;
    generation.current = Promise.resolve(null);
    lease.current = null;
  }, []);

  const releaseControl = useCallback(() => {
    const currentLease = lease.current;
    const stream = generation.current;
    lease.current = null;
    if (!currentLease || !connection.current.disconnect) return;
    void stream.then((value) =>
      value === null ? undefined : transport.invoke("control.release", { viewer, lease: currentLease, stream: value }),
    ).catch(() => undefined);
  }, [transport, viewer]);

  const prepareAuthority = useCallback(() => {
    const takeover = lease.current === null;
    if (takeover) lease.current = ++nextLease.current;
    const viewport = connection.current.latest;
    return { viewer, lease: lease.current, takeover, width: viewport?.w ?? 0, height: viewport?.h ?? 0, dpr: viewport?.dpr ?? 1, _generation: generation.current };
  }, [viewer]);

  const prepareInput = useCallback((input: StreamInput): StreamInput => Object.assign({}, input, prepareAuthority()), [prepareAuthority]);

  const takeControl = useCallback(async () => {
    if (unavailableRef.current || lease.current !== null) return false;
    if (!connection.current.disconnect || !connection.current.latest) throw new Error("Browser stream is not connected");
    const { _generation, ...authority } = prepareAuthority();
    try {
      const stream = await _generation;
      if (stream === null || generation.current !== _generation || lease.current !== authority.lease) {
        throw new Error("Browser stream is not connected");
      }
      await transport.invoke("control.take", { ...authority, stream });
      return generation.current === _generation && lease.current === authority.lease;
    } catch (error) {
      if (generation.current !== _generation || lease.current !== authority.lease) return false;
      lease.current = null;
      // Older daemons acquire the lease with the viewer's first real input.
      if (String(error).includes('unknown view method "control.take"')) return true;
      throw error;
    }
  }, [prepareAuthority, transport]);

  const invokeInput = useCallback((input: StreamInput, method: string = SURFACE_METHOD.input, args: Record<string, unknown> = {}) => {
    const { _generation, ...payload } = input as StreamInput & { _generation: Promise<number | null> };
    const operation = _generation.then((stream) => {
      if (stream === null) throw new Error("Browser stream is not connected");
      const authority = payload as StreamInput & { takeover?: boolean; lease?: number };
      if (authority.takeover && lease.current !== authority.lease) throw new Error("control_lost");
      return transport.invoke(method, { ...payload, ...args, stream });
    });
    return operation;
  }, [transport]);

  const isCurrentInput = useCallback((input: StreamInput) => {
    const authority = input as StreamInput & { lease?: number; _generation?: Promise<number | null> };
    return authority.lease === lease.current && authority._generation === generation.current;
  }, []);

  return { state, recentActivity, notice, paused, unavailable, frames: feed, subscribeCursor, setNotice, onViewport, onHidden, takeControl, releaseControl, viewer, prepareInput, invokeInput, isCurrentInput };
}
