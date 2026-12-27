import { emitTo, listen as tauriListen } from "@tauri-apps/api/event";
import type { UnlistenFn } from "../../lib/bridge";
import type {
  ActiveAppInstance,
  SavedWorkspaceApp,
} from "../../lib/workspaceAppsTypes";
import type {
  TranscriptAttach,
  TranscriptOverview,
  TranscriptRange,
  TranscriptReadiness,
  TranscriptRoutingSample,
  TranscriptRow,
  Trigger,
} from "../../lib/transport/liveTranscript";
import type { ThreadItem } from "./liveTranscriptPassages";
import { t } from "../../i18n";

export const LIVE_TRANSCRIPT_SLUG = "live-transcript";
export const LIVE_TRANSCRIPT_HANDLE = "live_transcript";
export const EVENT_LIVE_TRANSCRIPT_READY = "live-transcript-app-ready";
export const EVENT_LIVE_TRANSCRIPT_ACTION = "live-transcript-app-action";

export function isLiveTranscriptApp(
  app:
    | Pick<ActiveAppInstance, "slug" | "source">
    | Pick<SavedWorkspaceApp, "slug" | "source">
    | null
    | undefined,
): boolean {
  if (!app) return false;
  if (app.source?.kind === "builtin" && app.source.id === LIVE_TRANSCRIPT_SLUG) {
    return true;
  }
  return app.slug === LIVE_TRANSCRIPT_SLUG;
}

export interface LiveTranscriptExternalTabOption {
  id: string;
  title: string;
}

export interface LiveTranscriptSnapshot {
  kind: "snapshot";
  snapshotVersion?: number;
  snapshotEpoch?: string;
  ownerTabId: string;
  ownerName: string;
  loaded: boolean;
  busy: boolean;
  capturePhase: string;
  captureError: string | null;
  provisional: string;
  feedback: string | null;
  status: TranscriptOverview["status"] | null;
  readiness: TranscriptReadiness | null;
  isConfigured: boolean;
  needsSetup: boolean;
  defaultTrigger: Trigger;
  defaultMicTap: boolean;
  conciergeAttached: boolean;
  conciergeReady: boolean;
  needsConcierge: boolean;
  conciergeNeedsAttachment: boolean;
  attachTrigger: Trigger;
  canResume: boolean;
  reviewing: boolean;
  hasUnread: boolean;
  canTrigger: boolean;
  triggerBlockedReason?: string | null;
  ackedSeq?: number;
  forwardCount?: number;
  autoResume: boolean;
  externalTargetTitle: string | null;
  externalTabs: LiveTranscriptExternalTabOption[];
  rows: TranscriptRow[];
  items: ThreadItem[];
  hasGaps: boolean;
  hasEarlier: boolean;
  hasLater: boolean;
  historyFrom: number;
  nextFromSeq: number | null;
  pageSize: number;
  thoughtsPageSize: number;
  flow: "Listening" | "Reviewing" | null;
  routeError: string | null;
  routeErrorDetail?: string | null;
  retryRange: TranscriptRange | null;
}

export interface LiveTranscriptThoughtItem {
  id: string;
  type: string;
  label: string;
  summary?: string;
  content: string;
}

export interface LiveTranscriptThoughtsPayload {
  kind: "thoughts";
  epoch: string;
  forwardId?: string | null;
  offset: number;
  nextOffset: number | null;
  items: LiveTranscriptThoughtItem[];
  error: string | null;
}

export interface LiveTranscriptActionEnvelope {
  app_id: string;
  action: string;
  payload: unknown;
}

export interface LiveTranscriptReadyEnvelope {
  app_id: string;
}

export interface LiveTranscriptControllerHandlers {
  onReady: () => void;
  onAction: (action: string, payload: unknown) => void;
}

export interface LiveTranscriptDetachedBus {
  emitTo: (target: string, event: string, payload: unknown) => Promise<void>;
  listen: <T>(event: string, handler: (event: { payload: T }) => void) => Promise<UnlistenFn>;
}

const controllers = new Map<string, LiveTranscriptControllerHandlers>();
let detachedBusOverride: LiveTranscriptDetachedBus | null = null;

export function __setLiveTranscriptDetachedBusForTest(
  bus: LiveTranscriptDetachedBus | null,
): void {
  detachedBusOverride = bus;
}

function isTauriRuntime(): boolean {
  return Boolean(detachedBusOverride) || (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window);
}

function detachedBus(): LiveTranscriptDetachedBus {
  return detachedBusOverride ?? { emitTo, listen: tauriListen };
}

export function registerLiveTranscriptController(
  appId: string,
  handlers: LiveTranscriptControllerHandlers,
): () => void {
  controllers.set(appId, handlers);
  return () => {
    if (controllers.get(appId) === handlers) {
      controllers.delete(appId);
    }
  };
}

export function notifyLiveTranscriptReady(appId: string): void {
  const local = controllers.get(appId);
  if (local) {
    local.onReady();
    return;
  }
  if (isTauriRuntime()) {
    const payload: LiveTranscriptReadyEnvelope = { app_id: appId };
    void detachedBus().emitTo("main", EVENT_LIVE_TRANSCRIPT_READY, payload).catch(() => {});
  }
}

export function dispatchLiveTranscriptAction(
  appId: string,
  action: string,
  payload: unknown,
): void {
  const normalized = action.startsWith("live_transcript:")
    ? action.slice("live_transcript:".length)
    : action;
  const local = controllers.get(appId);
  if (local) {
    local.onAction(normalized, payload);
    return;
  }
  if (isTauriRuntime()) {
    const envelope: LiveTranscriptActionEnvelope = {
      app_id: appId,
      action: normalized,
      payload,
    };
    void detachedBus().emitTo("main", EVENT_LIVE_TRANSCRIPT_ACTION, envelope).catch(() => {});
  }
}

export async function subscribeDetachedLiveTranscriptEvents(): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  const bus = detachedBus();
  const unsubs: UnlistenFn[] = [];
  try {
    unsubs.push(
      await bus.listen<LiveTranscriptReadyEnvelope>(EVENT_LIVE_TRANSCRIPT_READY, (event) => {
        const appId = event.payload?.app_id;
        if (typeof appId === "string") {
          controllers.get(appId)?.onReady();
        }
      }),
    );
  } catch {
    // Non-Tauri environments handle events in-process.
  }
  try {
    unsubs.push(
      await bus.listen<LiveTranscriptActionEnvelope>(EVENT_LIVE_TRANSCRIPT_ACTION, (event) => {
        const appId = event.payload?.app_id;
        const action = event.payload?.action;
        if (typeof appId === "string" && typeof action === "string") {
          controllers.get(appId)?.onAction(action, event.payload?.payload);
        }
      }),
    );
  } catch {
    // Non-Tauri environments handle events in-process.
  }
  return () => {
    for (const unsub of unsubs) unsub();
  };
}

export interface TriggerReadinessInput {
  loaded: boolean;
  needsSetup: boolean;
  isConfigured: boolean;
  conciergeAttached: boolean;
  conciergeStatus?: string | null;
  reviewing: boolean;
  busy: boolean;
  hasUnread: boolean;
  active: boolean;
}

export function triggerBlockedReason(input: TriggerReadinessInput): string | null {
  if (!input.loaded) return t("Still loading transcript.");
  if (input.needsSetup) return t("Finish Live Transcript setup before sending.");
  if (!input.isConfigured) return t("Connect a Concierge before sending.");
  if (!input.conciergeAttached || input.conciergeStatus !== "ready") {
    return t("Concierge is not ready yet.");
  }
  if (input.reviewing) return t("Concierge is already reviewing.");
  if (input.busy) return t("Wait for the current request to finish.");
  if (!input.hasUnread && !input.active) return t("Nothing new to send.");
  return null;
}

export interface ClassifiedLiveTranscriptError {
  summary: string;
  detail: string | null;
}

function stripApiPathPrefix(text: string): string {
  return text
    .replace(/^\/api\/[^\s→:]+(?:\s*(?:→|->|:)\s*(?:HTTP\s+\d+\s*:?\s*)?)?/i, "")
    .replace(/\b(?:GET|POST|PUT|PATCH|DELETE)\s+\/api\/[^\s:]+(?:\s*:?\s*)?/gi, "")
    .replace(/\/api\/[^\s,;:)]+/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractRawLiveTranscriptError(failure: unknown): string {
  if (failure && typeof failure === "object") {
    const candidate = failure as { body?: unknown; status?: unknown; path?: unknown; message?: unknown };
    if (typeof candidate.body === "string") {
      const trimmed = candidate.body.trim();
      if (trimmed) {
        try {
          const parsed = JSON.parse(trimmed) as { error?: unknown; message?: unknown };
          if (typeof parsed?.error === "string" && parsed.error.trim()) {
            return stripApiPathPrefix(parsed.error);
          }
          if (typeof parsed?.message === "string" && parsed.message.trim()) {
            return stripApiPathPrefix(parsed.message);
          }
        } catch {
          // Plain-text error body from Axum routes.
        }
        return stripApiPathPrefix(trimmed);
      }
      if (typeof candidate.status === "number") {
        return `Request failed (HTTP ${candidate.status})`;
      }
    }
    if (typeof candidate.message === "string") {
      return stripApiPathPrefix(candidate.message);
    }
  }
  return stripApiPathPrefix(String(failure ?? ""));
}

export function classifyLiveTranscriptError(raw: string): ClassifiedLiveTranscriptError {
  const clean = stripApiPathPrefix(raw);
  if (!clean) {
    return { summary: t("Could not reach Domios to send speech."), detail: null };
  }
  if (/^failed to fetch$/i.test(clean) || /networkerror|load failed/i.test(clean)) {
    return { summary: t("Could not reach Domios to send speech."), detail: null };
  }
  if (/the operation timed out|timeoutError/i.test(clean)) {
    return { summary: t("Request timed out before Concierge responded."), detail: clean };
  }
  if (
    /local concierge request failed|managed runtime wake failed|local concierge endpoint is unavailable|managed runtime startup timed out|managed runtime returned no http endpoint|managed runtime returned a non-http endpoint|managed runtime wake was interrupted|plugin i\/o may have started|runtime_command_busy|runtime_start_busy/i.test(
      clean,
    )
  ) {
    return {
      summary: t("Couldn't reach the local Concierge model."),
      detail: clean,
    };
  }
  if (/local concierge has no chat model/i.test(clean)) {
    return {
      summary: t("No local Concierge model is selected."),
      detail: clean,
    };
  }
  if (
    /local concierge returned an invalid|local concierge returned no completion|unclosed local concierge/i.test(
      clean,
    )
  ) {
    return {
      summary: t("Local Concierge returned an unreadable response."),
      detail: clean,
    };
  }
  if (/transcript dispatch is in progress|transcript delivery is awaiting confirmation/i.test(clean)) {
    return {
      summary: t("Concierge is still finishing the previous request."),
      detail: clean,
    };
  }
  if (
    /selected speech has already been forwarded|transcript range precedes the active cursor|transcript cursor advanced during local review/i.test(
      clean,
    )
  ) {
    return {
      summary: t("That speech was already handled."),
      detail: clean,
    };
  }
  if (/selected transcript range has no speech/i.test(clean)) {
    return {
      summary: t("Nothing new to send."),
      detail: null,
    };
  }
  if (clean.length > 100 || /HTTP \d{3}|;\s|error sending request|connection refused|ECONNREFUSED/i.test(clean)) {
    return {
      summary: t("Couldn't deliver speech to Concierge."),
      detail: clean,
    };
  }
  const sentence = /[.!?]$/.test(clean) ? clean : `${clean}.`;
  return { summary: sentence, detail: null };
}

export function formatTriggerFailure(failure: unknown): string {
  return classifyLiveTranscriptError(extractRawLiveTranscriptError(failure)).summary;
}

export function trainingLogToThoughtItems(
  samples: readonly TranscriptRoutingSample[],
  tabTitles: Readonly<Record<string, string>>,
  forwardId?: string | null,
): LiveTranscriptThoughtItem[] {
  const filtered = forwardId
    ? samples.filter((sample) => sample.forwardId === forwardId)
    : samples;
  const list = filtered.length > 0 ? filtered : forwardId ? [] : samples;
  return list.map((sample) => {
    const isError = sample.decision.action === "error" || Boolean(sample.error);
    const baseAction = isError ? "FAILED" : (sample.decision.action || "ignore").toUpperCase();
    const action = !isError && sample.overridden ? `${baseAction} (OVERRIDDEN)` : baseAction;
    const model =
      sample.source === "explicit_send"
        ? "Direct send"
        : sample.model || sample.provider || "local";
    const latency =
      typeof sample.latencyMs === "number"
        ? ` · ${sample.latencyMs >= 1000 ? `${(sample.latencyMs / 1000).toFixed(1)}s` : `${sample.latencyMs}ms`}`
        : "";
    const label = `${action} · ${model}${latency}`;
    const rangeLabel = t("Rows {from}–{to}", { from: sample.range.fromSeq, to: sample.range.toSeq });
    const targetTitle = sample.decision.targetTabId
      ? (tabTitles[sample.decision.targetTabId] ?? sample.decision.targetTabId)
      : null;
    const summary = targetTitle
      ? `${rangeLabel} → ${targetTitle}`
      : rangeLabel;

    const lines: string[] = [];
    const unread = sample.unreadRows ?? [];
    const context = (sample.contextRows ?? []).filter((row) => !row.sentTo);
    if (unread.length > 0 || context.length > 0) {
      lines.push("Sent to router:");
      for (const row of context) {
        lines.push(`[${row.seq}] (earlier) ${row.text}`);
      }
      for (const row of unread) {
        lines.push(`[${row.seq}] ${row.text}`);
      }
    }
    if (sample.decision.action !== "error") {
      const decisionDetail = targetTitle
        ? `${sample.decision.action} → ${targetTitle}`
        : sample.decision.action;
      const rationale =
        sample.decision.rationale ||
        (sample.overridden ? "Model wanted to ignore; sent anyway because you pressed Send" : "");
      lines.push(`Decision: ${decisionDetail}${rationale ? ` — ${rationale}` : ""}`);
      if (sample.overridden && sample.originalDecision) {
        const orig = sample.originalDecision;
        const origRange = orig.sourceRange
          ? ` (rows ${orig.sourceRange.fromSeq}–${orig.sourceRange.toSeq})`
          : "";
        lines.push(
          `Model originally returned: ${orig.action}${origRange}${orig.rationale ? ` — ${orig.rationale}` : ""}`,
        );
      }
      if (sample.decision.message) {
        lines.push(`Message: ${sample.decision.message}`);
      }
    }
    const rawError = sample.error || (sample.decision.action === "error" ? sample.decision.rationale : null);
    if (rawError) {
      const classified = classifyLiveTranscriptError(rawError);
      lines.push(`Failed: ${classified.summary}`);
      if (classified.detail && classified.detail !== classified.summary) {
        lines.push(`Details: ${classified.detail}`);
      }
    }
    return {
      id: sample.sampleId,
      type: "decision",
      label,
      summary,
      content: lines.join("\n"),
    };
  });
}

const VALID_TRIGGERS: ReadonlySet<string> = new Set(["wake_word", "direct_batch", "manual"]);

function asPayloadObject(rawPayload: unknown): Record<string, unknown> {
  return rawPayload && typeof rawPayload === "object" && !Array.isArray(rawPayload)
    ? (rawPayload as Record<string, unknown>)
    : {};
}

function parseTrigger(value: unknown): Trigger | undefined {
  return typeof value === "string" && VALID_TRIGGERS.has(value) ? (value as Trigger) : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export interface MappedAttachBridgeAction {
  body: TranscriptAttach;
  autostart: boolean;
}

export function mapAttachBridgePayload(rawPayload: unknown): MappedAttachBridgeAction | null {
  const payload = asPayloadObject(rawPayload);
  const autostart = payload.autostart === true;
  const trigger = parseTrigger(payload.trigger);
  const defaultMicTap =
    typeof payload.defaultMicTap === "boolean" ? payload.defaultMicTap : undefined;

  if (payload.modeOnly === true) {
    if (trigger === undefined && defaultMicTap === undefined) return null;
    const body: Extract<TranscriptAttach, { modeOnly: true }> = { modeOnly: true };
    if (trigger !== undefined) body.trigger = trigger;
    if (defaultMicTap !== undefined) body.defaultMicTap = defaultMicTap;
    return { body, autostart };
  }

  if (trigger === undefined) return null;
  const body: Extract<TranscriptAttach, { trigger: Trigger }> = { trigger };
  const externalTab = nonEmptyString(payload.externalTab);
  const provider = nonEmptyString(payload.provider);
  const model = nonEmptyString(payload.model);
  if (externalTab !== undefined) body.externalTab = externalTab;
  if (provider !== undefined) body.provider = provider;
  if (model !== undefined) body.model = model;
  if (typeof payload.configure === "boolean") body.configure = payload.configure;
  if (defaultMicTap !== undefined) body.defaultMicTap = defaultMicTap;
  return { body, autostart };
}

export function mapRouteBridgePayload(rawPayload: unknown): TranscriptRange | null {
  const payload = asPayloadObject(rawPayload);
  const range = asPayloadObject(payload.range);
  const fromSeq = positiveInt(range.fromSeq);
  const toSeq = positiveInt(range.toSeq);
  if (fromSeq === undefined || toSeq === undefined || fromSeq > toSeq) return null;
  return { fromSeq, toSeq };
}

export function mapFeedbackBridgePayload(
  rawPayload: unknown,
): { forwardId: string; verdict: "wrong_send" | "good_send" } | null {
  const payload = asPayloadObject(rawPayload);
  const forwardId = nonEmptyString(payload.forwardId);
  if (!forwardId) return null;
  if (payload.verdict !== "wrong_send" && payload.verdict !== "good_send") return null;
  return { forwardId, verdict: payload.verdict };
}

export function mapSaveBridgePayload(
  rawPayload: unknown,
): { title: string; text: string } | null {
  const payload = asPayloadObject(rawPayload);
  const text = typeof payload.text === "string" ? payload.text : "";
  if (!text) return null;
  // i18n-ignore: fallback Memory title read by agents
  const title = nonEmptyString(payload.title) ?? "Live Transcript selection";
  return { title, text };
}

export function mapLoadThoughtsBridgePayload(
  rawPayload: unknown,
): { epoch: string; offset: number; forwardId?: string } | null {
  const payload = asPayloadObject(rawPayload);
  const epoch = nonEmptyString(payload.epoch);
  if (!epoch) return null;
  const rawOffset = payload.offset;
  const offset =
    typeof rawOffset === "number" && Number.isSafeInteger(rawOffset) && rawOffset >= 0
      ? rawOffset
      : 0;
  const forwardId = nonEmptyString(payload.forwardId);
  return forwardId ? { epoch, offset, forwardId } : { epoch, offset };
}

export function mapStartBridgePayload(rawPayload: unknown): { resume?: boolean } {
  const payload = asPayloadObject(rawPayload);
  return typeof payload.resume === "boolean" ? { resume: payload.resume } : {};
}

export function mapMoveHistoryBridgePayload(rawPayload: unknown): { from: number | null } {
  const payload = asPayloadObject(rawPayload);
  const from = positiveInt(payload.from);
  return { from: from ?? null };
}

export function mapFocusTabBridgePayload(rawPayload: unknown): { tabId: string } | null {
  const payload = asPayloadObject(rawPayload);
  const tabId = nonEmptyString(payload.tabId);
  return tabId ? { tabId } : null;
}

export function mapSetAutoResumeBridgePayload(rawPayload: unknown): { enabled: boolean } {
  const payload = asPayloadObject(rawPayload);
  return { enabled: Boolean(payload.enabled) };
}
