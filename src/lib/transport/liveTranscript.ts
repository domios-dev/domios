import type { ChatMsg } from "@codeterm/chat-core";
import { listen } from "../bridge";
import { IS_WEB, relayTarget, webJson } from "../webApi";

export const TRANSCRIPT_PAGE_SIZE = 24;
export const THOUGHTS_PAGE_SIZE = 16;

export type Trigger = "wake_word" | "direct_batch" | "manual";
export type TranscriptTarget =
  | { kind: "detached" }
  | { kind: "attached"; epochId: string }
  | { kind: "local" }
  | { kind: "external"; tabId: string };
export type TranscriptRange = { fromSeq: number; toSeq: number };
type Binding = { ownerTabId: string; revision: number; target: TranscriptTarget };
type Asr = { state: "ready" | "loading" | "unloaded" | "unavailable"; reason?: string };
type Concierge = "ready" | "needs_attachment" | "unavailable";

export interface TranscriptRouterProviderOption {
  id: string;
  displayName: string;
  defaultModel?: string | null;
  models: string[];
}

export interface TranscriptReadiness {
  asr: Asr;
  concierge: Concierge;
  configured?: boolean;
  defaultMicTap?: boolean;
  defaultTrigger?: Trigger;
  router?: {
    provider?: string;
    model?: string | null;
    cap?: number;
    providers?: TranscriptRouterProviderOption[];
  } | null;
}

export type RouterActivity = "idle" | "reviewing" | "stuck" | "unavailable";

export interface TranscriptForward {
  forwardId: string;
  epochId?: string | null;
  range: TranscriptRange;
  sourceRange: TranscriptRange;
  atMs: number;
  targetTabId: string;
  targetTitle: string;
  sentText: string;
  sentExcerpt: string;
  rationale?: string | null;
  feedback?: "wrong_send" | "good_send" | null;
}

export interface TranscriptOverview {
  status: {
    committedSeq: number;
    binding: Binding;
    trigger: Trigger;
    awaitingDelivery?: boolean;
    reviewingThroughSeq?: number | null;
    concierge: Concierge;
    configured?: boolean;
    defaultMicTap?: boolean;
    router?: {
      provider?: string;
      model?: string | null;
      cap?: number;
      activity?: RouterActivity;
      activeTurnMs?: number | null;
    } | null;
    lastRouteError?: string | null;
  };
  cursor: { ackedSeq: number; seenSeq: number } | null;
  forwards?: TranscriptForward[];
}

export interface TranscriptRow {
  seq: number;
  atMs: number;
  content: { kind: "speech"; text: string } | { kind: "paused"; reason: string } | { kind: "resumed" };
}

export interface TranscriptHistory {
  rows: TranscriptRow[];
  gaps: TranscriptRange[];
  nextFromSeq: number | null;
}

export interface RoutedRecord {
  actionSeq: number;
  binding: Binding;
  action: {
    actionId: string;
    range: TranscriptRange;
    atMs: number;
    destination: string;
    rationale: string;
  };
}

export interface RoutedPage {
  actions: RoutedRecord[];
  nextAfterSeq: number | null;
}

export interface TriggerOutcome {
  triggered: boolean;
  forwarded: boolean;
  reason?: string;
  targetTabId?: string;
  targetTitle?: string;
}

export interface TranscriptRoutingDecision {
  rationale: string;
  action: string;
  targetTabId?: string | null;
  message?: string | null;
  sourceRange?: TranscriptRange | null;
}

export interface TranscriptRoutingSample {
  sampleId: string;
  ts: number;
  source: string;
  provider: string;
  model?: string | null;
  ownerTab?: { id: string; title: string; recentContext?: string | null };
  contextRows?: Array<{ seq: number; dtMs: number; text: string; sentTo?: string | null }>;
  unreadRows?: Array<{ seq: number; dtMs: number; text: string }>;
  range: TranscriptRange;
  decision: TranscriptRoutingDecision;
  overridden?: boolean;
  originalDecision?: TranscriptRoutingDecision | null;
  forwardId?: string | null;
  latencyMs?: number | null;
  error?: string | null;
}

export interface TranscriptTrainingLogSummary {
  totalSamples: number;
  sendCount: number;
  ignoreCount: number;
  waitCount: number;
  errorCount?: number;
  recentSamples: TranscriptRoutingSample[];
}

export interface TranscriptTriggerEvent {
  ownerTabId?: string;
  source?: string;
  pluginId?: string;
  phase?: "started" | "done" | "error";
  forwarded?: boolean;
  reason?: string;
  targetTabId?: string;
  targetTitle?: string;
  error?: string;
}

export type TranscriptAttach =
  | { modeOnly: true; trigger?: Trigger; defaultMicTap?: boolean }
  | { trigger: Trigger; externalTab?: string; provider?: string; model?: string; configure?: boolean; defaultMicTap?: boolean };

export function directTranscriptAvailable(): boolean {
  return !relayTarget() && (!IS_WEB || window.isSecureContext);
}

export function createLiveTranscriptApi(owner: string) {
  function request<T>(method: "GET" | "POST", path: string, signal: AbortSignal, body?: unknown) {
    if (!directTranscriptAvailable()) throw new Error("Live Transcript needs a direct secure Domios connection.");
    return webJson<T>(method, path, body, { signal });
  }

  const base = `/api/live-transcript/${encodeURIComponent(owner)}`;
  return {
    subscribeChanges(refresh: () => void) {
      let disposed = false;
      let unlisten: (() => void) | undefined;
      void listen<{ ownerTabId?: string }>("live-transcript-changed", event => {
        if (!disposed && (!event.payload?.ownerTabId || event.payload.ownerTabId === owner)) refresh();
      }).then(cleanup => {
        if (disposed) cleanup();
        else unlisten = cleanup;
      }).catch(() => undefined);
      return () => {
        disposed = true;
        unlisten?.();
      };
    },
    subscribeTrigger(onTrigger: (detail: TranscriptTriggerEvent) => void) {
      let disposed = false;
      let unlisten: (() => void) | undefined;
      void listen<TranscriptTriggerEvent>("live-transcript-trigger", event => {
        if (!disposed && (!event.payload?.ownerTabId || event.payload.ownerTabId === owner)) {
          onTrigger(event.payload ?? {});
        }
      }).then(cleanup => {
        if (disposed) cleanup();
        else unlisten = cleanup;
      }).catch(() => undefined);
      return () => {
        disposed = true;
        unlisten?.();
      };
    },
    readiness: (signal: AbortSignal) => request<TranscriptReadiness>("GET", "/api/live-transcript/readiness", signal),
    overview: (signal: AbortSignal) => request<TranscriptOverview>("GET", `${base}/overview`, signal),
    history: (from: number, limit: number, signal: AbortSignal) =>
      request<TranscriptHistory>("GET", `${base}/history?fromSeq=${from}&limit=${limit}`, signal),
    events: (after: number, signal: AbortSignal) =>
      request<RoutedPage>("GET", `${base}/events?fromSeq=${after}&limit=${TRANSCRIPT_PAGE_SIZE}`, signal),
    epoch: (id: string, offset: number, signal: AbortSignal) =>
      request<{ rows: ChatMsg[]; nextOffset: number | null }>(
        "GET", `${base}/epochs/${encodeURIComponent(id)}?offset=${offset}&limit=${THOUGHTS_PAGE_SIZE}`, signal,
      ),
    trainingLog: (limit: number, signal: AbortSignal) =>
      request<TranscriptTrainingLogSummary>(
        "GET", `${base}/training-log?limit=${limit}`, signal,
      ),
    attach: (binding: TranscriptAttach, signal: AbortSignal) => request("POST", `${base}/attach`, signal, binding),
    route: (range: TranscriptRange, signal: AbortSignal) => request("POST", `${base}/route`, signal, range),
    trigger: (signal: AbortSignal) => request<TriggerOutcome>("POST", `${base}/trigger`, signal),
    feedback: (forwardId: string, verdict: "wrong_send" | "good_send", signal: AbortSignal) =>
      request<{ ok: boolean; forward: TranscriptForward }>("POST", `${base}/feedback`, signal, { forwardId, verdict }),
    save: (title: string, body: string, signal: AbortSignal) => request("POST", "/api/mem/items", signal, {
      kind: "fact", title, body, tags: ["live-transcript"], skip_extract: true,
    }),
  };
}

export type LiveTranscriptApi = ReturnType<typeof createLiveTranscriptApi>;
