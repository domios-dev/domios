import { createContext, useContext, useEffect, useRef, useState } from "react";
import { useLatestCallback } from "../../hooks/useLatestCallback";
import { linkAbortSignals } from "../../lib/abortLink";
import {
  TRANSCRIPT_PAGE_SIZE,
  type LiveTranscriptApi,
  type TranscriptHistory,
  type TranscriptOverview,
  type TranscriptReadiness,
} from "../../lib/transport/liveTranscript";
import { extractRawLiveTranscriptError } from "./liveTranscriptBridge";
import type { RectLike } from "./liveTranscriptWindowModel";
import type { InlineAttachment } from "./useComposerCapsules";

export interface LiveTranscriptOpenOptions {
  autostart?: boolean;
  anchorRect?: RectLike | null;
}

export type LiveTranscriptIndicatorState = "listening" | "paused" | "off";

export interface LiveTranscriptHostState {
  ownerId: string | null;
  locked: boolean;
  hasSession?: (tabId: string) => boolean;
  indicatorState?: (tabId: string) => LiveTranscriptIndicatorState;
  canOpen: (tabId: string) => boolean;
  open: (tabId: string, options?: LiveTranscriptOpenOptions) => void;
}

export const LiveTranscriptContext = createContext<LiveTranscriptHostState | null>(null);
export const useLiveTranscriptHost = () => useContext(LiveTranscriptContext);
export const LIVE_TRANSCRIPT_FILES = "domios:live-transcript-files";
export type LiveTranscriptFiles =
  | { ownerId: string; items: InlineAttachment[]; accepted?: boolean }
  | { ownerId: string; blob: Blob; name: string; upload?: Promise<string | null | undefined> };

type HistoryView = { from: number; through: number; page: TranscriptHistory };
type PanelOptions = {
  api: LiveTranscriptApi;
  show: boolean;
  captureRevision: number;
  capturePhase: string;
};

export function useLiveTranscriptPanel({
  api,
  show,
  captureRevision,
  capturePhase,
}: PanelOptions) {
  const { subscribeChanges } = api;
  const [overview, setOverview] = useState<TranscriptOverview>();
  const [readiness, setReadiness] = useState<TranscriptReadiness>();
  const [history, setHistory] = useState<HistoryView>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const historyPosition = useRef<number | null>(null);
  const historyLoaded = useRef<HistoryView | undefined>(undefined);
  const session = useRef<AbortController | null>(null);
  const pending = useRef(false);
  const readinessPending = useRef(true);
  const refreshing = useRef<AbortController | null>(null);
  const mutation = useRef<AbortController | null>(null);

  const refresh = useLatestCallback(async () => {
    const lifetime = session.current;
    if (!show || !lifetime || lifetime.signal.aborted) return;
    if (refreshing.current) {
      pending.current = true;
      return;
    }
    const request = new AbortController();
    refreshing.current = request;
    const link = linkAbortSignals([request.signal, lifetime.signal]);
    const signal = link.signal;
    const readReadiness = readinessPending.current;
    readinessPending.current = false;
    try {
      const [overviewResult, readinessResult] = await Promise.allSettled([
        api.overview(signal),
        readReadiness ? api.readiness(signal) : undefined,
      ]);
      if (signal.aborted) return;
      if (readinessResult.status === "fulfilled" && readinessResult.value) {
        setReadiness(readinessResult.value);
      }
      if (overviewResult.status === "rejected") throw overviewResult.reason;
      const next = overviewResult.value;
      setOverview(next);
      setLoaded(true);
      const through = next.status.committedSeq;
      const from = historyPosition.current ?? Math.max(1, through - TRANSCRIPT_PAGE_SIZE + 1);
      const cached = historyLoaded.current;
      const readHistory =
        !cached ||
        cached.from !== from ||
        (cached.through !== through && cached.through < from + TRANSCRIPT_PAGE_SIZE - 1);
      const page = readHistory ? await api.history(from, TRANSCRIPT_PAGE_SIZE, signal) : undefined;
      if (signal.aborted) return;
      if (page) {
        const view = { from, through, page };
        historyLoaded.current = view;
        setHistory(view);
      }
      setError(readinessResult.status === "rejected" ? errorText(readinessResult.reason) : undefined);
    } catch (failure) {
      if (!signal.aborted) setError(errorText(failure));
    } finally {
      link.release();
      if (refreshing.current === request) {
        refreshing.current = null;
        if (readReadiness && request.signal.aborted) readinessPending.current = true;
        if (!signal.aborted) setLoaded(true);
        if (pending.current) {
          pending.current = false;
          void refresh();
        }
      }
    }
  }, [api, show]);

  const refreshReadiness = useLatestCallback(() => {
    readinessPending.current = true;
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!show) return;
    const lifetime = new AbortController();
    session.current = lifetime;
    readinessPending.current = true;
    const unsubscribe = subscribeChanges(refreshReadiness);
    return () => {
      lifetime.abort();
      unsubscribe();
      refreshing.current = null;
      pending.current = false;
      session.current = null;
    };
  }, [show, refreshReadiness, subscribeChanges]);

  useEffect(() => {
    void refresh();
  }, [refresh, captureRevision, capturePhase]);

  useEffect(() => () => mutation.current?.abort(), []);

  function moveHistory(from: number | null) {
    historyPosition.current = from;
    refreshing.current?.abort();
    void refresh();
  }

  const mutate = useLatestCallback(
    async (action: (signal: AbortSignal) => Promise<unknown>) => {
      if (mutation.current) return false;
      const request = new AbortController();
      mutation.current = request;
      setBusy(true);
      try {
        await action(request.signal);
        if (request.signal.aborted) return false;
        refreshReadiness();
        return true;
      } catch (failure) {
        if (!request.signal.aborted) setError(errorText(failure));
        return false;
      } finally {
        mutation.current = null;
        if (!request.signal.aborted) setBusy(false);
      }
    },
    [refreshReadiness],
  );

  return {
    overview,
    readiness,
    history,
    error,
    loaded,
    busy,
    refresh,
    refreshReadiness,
    mutate,
    moveHistory,
  };
}

export function errorText(failure: unknown): string {
  return extractRawLiveTranscriptError(failure);
}
