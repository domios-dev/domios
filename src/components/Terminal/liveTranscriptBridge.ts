import { emitTo } from "@tauri-apps/api/event";
import { listen, type UnlistenFn } from "../../lib/bridge";
import type {
  ActiveAppInstance,
  SavedWorkspaceApp,
} from "../../lib/workspaceAppsTypes";
import type {
  TranscriptAttach,
  TranscriptOverview,
  TranscriptRange,
  TranscriptReadiness,
  TranscriptRow,
  Trigger,
} from "../../lib/transport/liveTranscript";
import type { ThreadItem } from "./liveTranscriptPassages";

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

const controllers = new Map<string, LiveTranscriptControllerHandlers>();

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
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
    void emitTo("main", EVENT_LIVE_TRANSCRIPT_READY, payload).catch(() => {});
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
    void emitTo("main", EVENT_LIVE_TRANSCRIPT_ACTION, envelope).catch(() => {});
  }
}

export async function subscribeDetachedLiveTranscriptEvents(): Promise<() => void> {
  const unsubs: UnlistenFn[] = [];
  try {
    unsubs.push(
      await listen<LiveTranscriptReadyEnvelope>(EVENT_LIVE_TRANSCRIPT_READY, (event) => {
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
      await listen<LiveTranscriptActionEnvelope>(EVENT_LIVE_TRANSCRIPT_ACTION, (event) => {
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
  const title = nonEmptyString(payload.title) ?? "Live Transcript selection";
  return { title, text };
}

export function mapLoadThoughtsBridgePayload(
  rawPayload: unknown,
): { epoch: string; offset: number } | null {
  const payload = asPayloadObject(rawPayload);
  const epoch = nonEmptyString(payload.epoch);
  if (!epoch) return null;
  const rawOffset = payload.offset;
  const offset =
    typeof rawOffset === "number" && Number.isSafeInteger(rawOffset) && rawOffset >= 0
      ? rawOffset
      : 0;
  return { epoch, offset };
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
