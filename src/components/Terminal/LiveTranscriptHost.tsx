import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { reduceToolEvents, type ChatMsg, type NormalizedChatMessage, t } from "@codeterm/chat-core";
import { askGeneralAgent, focusTab, workspaceOfTab } from "../../lib/generalAgent";
import { nativeBridge } from "../../lib/nativeBridge";
import {
  createLiveTranscriptApi,
  directTranscriptAvailable,
  THOUGHTS_PAGE_SIZE,
  TRANSCRIPT_PAGE_SIZE,
  type LiveTranscriptApi,
  type TranscriptForward,
  type TranscriptRange,
  type Trigger,
} from "../../lib/transport/liveTranscript";
import type { Tab } from "../../lib/types";
import { webRequestContext } from "../../lib/webApi";
import {
  launchWorkspaceApp,
  postWorkspaceAppMessage,
  resolveAppScope,
  useAllApps,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
} from "../../lib/workspaceApps";
import { useMuxSelector, useMuxStateStore } from "../../store/multiplexer/selectorStore";
import { displayTitleForTab } from "../../store/multiplexer/tree";
import { markAppCardArrival } from "../Apps/useAppCardDropAnimation";
import { focusWorkspaceAppWindow } from "../Apps/workspaceAppNativeWindows";
import { DEFAULT_VIEWPORT } from "../Apps/workspaceAppWindowModel";
import { workspaceAppWindowStore } from "../Apps/workspaceAppWindowStore";
import { isSidebarTabVisible } from "../Sidebar/workspaceTabs";
import {
  classifyLiveTranscriptError,
  formatTriggerFailure,
  isLiveTranscriptApp,
  LIVE_TRANSCRIPT_HANDLE,
  LIVE_TRANSCRIPT_SLUG,
  mapAttachBridgePayload,
  mapFeedbackBridgePayload,
  mapFocusTabBridgePayload,
  mapLoadThoughtsBridgePayload,
  mapMoveHistoryBridgePayload,
  mapRouteBridgePayload,
  mapSaveBridgePayload,
  mapSetAutoResumeBridgePayload,
  mapStartBridgePayload,
  registerLiveTranscriptController,
  subscribeDetachedLiveTranscriptEvents,
  trainingLogToThoughtItems,
  triggerBlockedReason,
  type LiveTranscriptSnapshot,
  type LiveTranscriptThoughtItem,
  type LiveTranscriptThoughtsPayload,
} from "./liveTranscriptBridge";
import { groupPassages } from "./liveTranscriptPassages";
import {
  computeComposerAnchoredFloatingRect,
  readRememberedLiveTranscriptRect,
  readShellBoundsForAnchor,
} from "./liveTranscriptWindowModel";
import {
  errorText,
  LiveTranscriptContext,
  useLiveTranscriptPanel,
  type LiveTranscriptIndicatorState,
  type LiveTranscriptOpenOptions,
} from "./useLiveTranscriptPanel";
import { useLiveTranscriptCapture } from "./voice/useLiveTranscriptCapture";

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
let nextGlobalSnapshotVersion = 0;
let nextSnapshotEpochSeq = 0;
const EMPTY_BOUND_SESSIONS: ReadonlyArray<{ app: ActiveAppInstance; tab: Tab }> = [];
const EMPTY_TAB_ID_SET: ReadonlySet<string> = new Set();
const EMPTY_LIVE_TRANSCRIPT_APPS: ReadonlyArray<ActiveAppInstance> = [];

function boundSessionsEqual(
  left: ReadonlyArray<{ app: ActiveAppInstance; tab: Tab }>,
  right: ReadonlyArray<{ app: ActiveAppInstance; tab: Tab }>,
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    if (left[index].app !== right[index].app || left[index].tab !== right[index].tab) return false;
  }
  return true;
}

const GENERAL_SETUP_PROMPT =
  "Set up Live Transcript for me (clicking Set up with General is my consent to install what dictation needs). Keep it fast: skip `mem search`, `domios docs`, `--help`, `channel list/diff`, `plugin get`, and `domios live-transcript status` (live-transcript status is owner-only); plugin verbs take no `--json`.\n" +
  "1. Speech: `domios plugin channel refresh codeterm-plugins`, then `domios plugin update transcriber` (if it is missing or local, `domios plugin install transcriber --channel codeterm-plugins`). Transcriber must be 0.5.1 or newer. Then `domios plugin transcriber dictation-status`; if it is not ready, run `domios plugin transcriber dictation-install parakeet-tdt-0.6b-v3-int8 --consent`, follow `domios plugin transcriber dictation-progress` until it completes, then `domios plugin transcriber dictation-select parakeet-tdt-0.6b-v3-int8` and `domios plugin transcriber dictation-test parakeet-tdt-0.6b-v3-int8`.\n" +
  "2. Routing: after checking ASR with dictation-test, install or update `rotterdom` from the codeterm-plugins channel, inspect `domios capabilities` for its setup verbs, and configure and verify its local Concierge model. Prefer provider `local` when ready; otherwise offer an eligible cloud Concierge. Use `direct_batch` (Auto) by default. Explain the model size for local routing and any costs for cloud routing. Save my chosen `live_transcript.trigger`, `live_transcript.provider`, and `live_transcript.model` if customized. Once ASR and the chosen routing are ready, run `domios config set live_transcript.configured true`.\n" +
  "3. Reply concisely in my language: confirm Live Mode is ready (or give the exact error if a step failed), then explain in a few sentences what Live Transcript is and how to use it: open Live Transcript and click Start (or swipe up on the mic); it listens locally, ignores chatter and routes only actionable requests; it floats, docks right, or tears off into its own window; a local Concierge model is private but needs disk space, a cloud one costs more. Never touch voice-note settings or existing drafts.";

function usableTab(tab: Tab): boolean {
  return isSidebarTabVisible(tab) && !tab.remote_peer_id && !tab.ownership && !tab.neighbor_authority && !tab.locked;
}

function currentViewport() {
  if (typeof window === "undefined") return DEFAULT_VIEWPORT;
  return {
    width: window.innerWidth || DEFAULT_VIEWPORT.width,
    height: window.innerHeight || DEFAULT_VIEWPORT.height,
  };
}

function scopedThoughtItems(rows: ChatMsg[], epoch: string): LiveTranscriptThoughtItem[] {
  const normalized: NormalizedChatMessage[] = rows.flatMap((row) => {
    const kind = row.type;
    if (kind !== "thinking" && kind !== "tool" && kind !== "tool_call" && kind !== "tool_result") return [];
    const {
      id, content, seq, timestamp, toolId, toolName, toolArgs, toolDescription, toolTitle, toolSummary, toolDetail,
      toolResult, toolError, toolExitCode, toolDurationMs, toolCallSourceId, toolPairing,
    } = row;
    return [{
      id, content, seq, timestamp, type: kind === "tool" ? "tool_call" : kind, sourceSessionId: epoch,
      toolId, toolName, toolArgs, toolDescription, toolTitle, toolSummary, toolDetail, toolResult,
      toolError, toolExitCode, toolDurationMs, toolCallSourceId,
      toolPairing: toolPairing === "exact" || toolPairing === "unavailable" || toolPairing === "paired" ? toolPairing : undefined,
    }];
  });
  return reduceToolEvents(normalized).map((item) => {
    const msg = item.kind === "message" ? item.message : item.event.message;
    const label = msg.type === "thinking"
      ? t("Thinking")
      : msg.toolTitle || msg.toolSummary || msg.toolName || t("Tool");
    const summary = msg.toolSummary || msg.toolDescription;
    const content = msg.type === "thinking"
      ? msg.content
      : [msg.toolResult, msg.toolError, msg.content].filter(Boolean).join("\n");
    return { id: msg.id, type: msg.type, label, summary, content };
  });
}

function revealLiveTranscriptApp(
  app: ActiveAppInstance,
  options?: LiveTranscriptOpenOptions,
): void {
  workspaceAppWindowStore.setAppWorkspace(app.app_id, app.workspace_id);
  const existingMode = workspaceAppWindowStore.get().entries[app.app_id]?.mode;
  if (existingMode === "detached") {
    void focusWorkspaceAppWindow(app.app_id).catch(() => {});
    return;
  }
  if (existingMode === "floating") {
    workspaceAppWindowStore.bringToFront(app.app_id);
    workspaceAppsSelectionStore.closeApp(app.app_id);
    return;
  }
  if (existingMode === "docked") {
    workspaceAppsSelectionStore.openApp(app.workspace_id, app.app_id);
    return;
  }
  const viewport = currentViewport();
  const shellBounds = readShellBoundsForAnchor(viewport);
  const remembered = readRememberedLiveTranscriptRect();
  const defaultRect = remembered ?? computeComposerAnchoredFloatingRect(options?.anchorRect, shellBounds);
  workspaceAppWindowStore.openFloatingWithDefaultRect(
    app.app_id,
    app.workspace_id,
    defaultRect,
    viewport,
    shellBounds,
  );
  workspaceAppsSelectionStore.closeApp(app.app_id);
}

function scheduleArrivalMarker(appId: string): void {
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => markAppCardArrival(appId));
  } else {
    markAppCardArrival(appId);
  }
}

export function LiveTranscriptHost({ children }: { children: ReactNode }) {
  const store = useMuxStateStore();
  const identity = useMuxSelector(webRequestContext);
  const allApps = useAllApps(true);
  const allAppsRef = useRef(allApps.active);
  allAppsRef.current = allApps.active;
  const liveTranscriptApps = useMemo(() => {
    const filtered = allApps.active.filter((app) => isLiveTranscriptApp(app));
    return filtered.length === 0 ? EMPTY_LIVE_TRANSCRIPT_APPS : filtered;
  }, [allApps.active]);
  const [autoStartByTab, setAutoStartByTab] = useState<Record<string, number>>({});
  const [activeCaptureByTab, setActiveCaptureByTab] = useState<Record<string, boolean>>({});
  const [indicatorByTab, setIndicatorByTab] = useState<Record<string, LiveTranscriptIndicatorState>>({});
  const [lastOpenedTabId, setLastOpenedTabId] = useState<string | null>(null);
  const pendingOpenRef = useRef<Map<string, Promise<ActiveAppInstance | null>>>(new Map());

  useEffect(() => {
    let alive = true;
    let unsub: (() => void) | undefined;
    void subscribeDetachedLiveTranscriptEvents().then((release) => {
      if (alive) unsub = release;
      else release();
    });
    return () => {
      alive = false;
      unsub?.();
    };
  }, []);

  const activeCaptureByTabRef = useRef(activeCaptureByTab);
  activeCaptureByTabRef.current = activeCaptureByTab;

  // Live Transcript is a single global instance; select only its bound tab so unrelated mux tab updates do not re-render consumers.
  const selectBoundSessions = useCallback(
    (state: { tabs: Record<string, Tab> }): ReadonlyArray<{ app: ActiveAppInstance; tab: Tab }> => {
      if (!directTranscriptAvailable() || liveTranscriptApps.length === 0) return EMPTY_BOUND_SESSIONS;
      let chosen: { app: ActiveAppInstance; tab: Tab } | null = null;
      for (const app of liveTranscriptApps) {
        const scope = resolveAppScope(app);
        if (scope.kind !== "tab") continue;
        const tab = state.tabs[scope.tab_id];
        if (!tab || !usableTab(tab)) continue;
        if (!chosen) {
          chosen = { app, tab };
        } else if (activeCaptureByTab[tab.id] && !activeCaptureByTab[chosen.tab.id]) {
          chosen = { app, tab };
        }
      }
      return chosen ? [chosen] : EMPTY_BOUND_SESSIONS;
    },
    [activeCaptureByTab, liveTranscriptApps],
  );
  const boundSessions = useMuxSelector(selectBoundSessions, boundSessionsEqual);
  const boundTabId = boundSessions[0]?.tab.id ?? null;

  const sessionTabIds = useMemo(
    () => (boundTabId ? new Set([boundTabId]) : EMPTY_TAB_ID_SET),
    [boundTabId],
  );

  const reportCaptureState = useCallback(
    (tabId: string, active: boolean, indicator: LiveTranscriptIndicatorState) => {
      setActiveCaptureByTab((prev) => {
        if (Boolean(prev[tabId]) === active) return prev;
        const next = { ...prev };
        if (active) next[tabId] = true;
        else delete next[tabId];
        return next;
      });
      setIndicatorByTab((prev) => {
        if ((prev[tabId] ?? "off") === indicator) return prev;
        const next = { ...prev };
        if (indicator === "off") delete next[tabId];
        else next[tabId] = indicator;
        return next;
      });
    },
    [],
  );

  const lockedOwnerId = useMemo(() => {
    for (const entry of boundSessions) {
      if (activeCaptureByTab[entry.tab.id]) return entry.tab.id;
    }
    return null;
  }, [activeCaptureByTab, boundSessions]);

  const ownerId =
    lockedOwnerId ??
    (lastOpenedTabId && sessionTabIds.has(lastOpenedTabId) ? lastOpenedTabId : boundSessions[0]?.tab.id ?? null);

  const context = useMemo(() => {
    function canOpen(tabId: string) {
      const target = store.getState().tabs[tabId];
      return Boolean(target && usableTab(target) && directTranscriptAvailable());
    }
    return {
      ownerId,
      locked: Boolean(lockedOwnerId),
      hasSession: (tabId: string) => sessionTabIds.has(tabId),
      indicatorState: (tabId: string): LiveTranscriptIndicatorState => indicatorByTab[tabId] ?? "off",
      canOpen,
      open(tabId: string, options?: LiveTranscriptOpenOptions) {
        if (!canOpen(tabId)) return;
        setLastOpenedTabId(tabId);
        const existing = allAppsRef.current.find((app) => isLiveTranscriptApp(app));
        const existingScope = existing ? resolveAppScope(existing) : null;
        const existingTabId = existingScope?.kind === "tab" ? existingScope.tab_id : null;
        const movingFromAnotherTab = Boolean(existing && existingTabId && existingTabId !== tabId);
        const handoverActive = Boolean(
          movingFromAnotherTab && existingTabId && activeCaptureByTabRef.current[existingTabId],
        );
        if (options?.autostart || handoverActive) {
          setAutoStartByTab((prev) => ({ ...prev, [tabId]: (prev[tabId] ?? 0) + 1 }));
        }
        if (existing && existingTabId === tabId) {
          revealLiveTranscriptApp(existing, options);
          return;
        }
        const inFlight = pendingOpenRef.current.get(tabId);
        if (inFlight) {
          void inFlight.then((inst) => {
            if (inst) revealLiveTranscriptApp(inst, options);
          });
          return;
        }
        const wsId = workspaceOfTab(store.getState(), tabId) ?? undefined;
        const launching = launchWorkspaceApp(
          LIVE_TRANSCRIPT_SLUG,
          { kind: "tab", tab_id: tabId },
          wsId,
        )
          .then((inst) => {
            revealLiveTranscriptApp(inst, options);
            if (movingFromAnotherTab) {
              scheduleArrivalMarker(inst.app_id);
            }
            return inst;
          })
          .catch(() => null)
          .finally(() => {
            if (pendingOpenRef.current.get(tabId) === launching) {
              pendingOpenRef.current.delete(tabId);
            }
          });
        pendingOpenRef.current.set(tabId, launching);
      },
    };
  }, [indicatorByTab, lockedOwnerId, ownerId, sessionTabIds, store]);

  return (
    <LiveTranscriptContext.Provider value={context}>
      {children}
      {boundSessions.map(({ app, tab }) => (
        <LiveTranscriptAppController
          key={`${identity}:${app.app_id}`}
          app={app}
          tab={tab}
          identity={String(identity)}
          autoStartCount={autoStartByTab[tab.id] ?? 0}
          onCaptureState={reportCaptureState}
        />
      ))}
    </LiveTranscriptContext.Provider>
  );
}

function LiveTranscriptAppController({
  app,
  tab,
  identity,
  autoStartCount,
  onCaptureState,
}: {
  app: ActiveAppInstance;
  tab: Tab;
  identity: string;
  autoStartCount: number;
  onCaptureState: (tabId: string, active: boolean, indicator: LiveTranscriptIndicatorState) => void;
}) {
  const store = useMuxStateStore();
  const tabs = useMuxSelector((state) => state.tabs);
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const api = useMemo<LiveTranscriptApi>(() => createLiveTranscriptApi(tab.id), [tab.id]);
  const [autoResume, setAutoResume] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [manualRoute, setManualRoute] = useState<{ range: TranscriptRange; bindingRevision: number }>();
  const [pendingAutoStart, setPendingAutoStart] = useState(false);
  const lastAutoAttach = useRef(0);
  const thoughtsAbortRef = useRef<AbortController | null>(null);
  const snapshotEpochRef = useRef(`ep-${++nextSnapshotEpochSeq}`);

  useEffect(() => {
    setFeedback(null);
    setManualRoute(undefined);
    thoughtsAbortRef.current?.abort();
  }, [tab.id]);

  const capture = useLiveTranscriptCapture({
    tabId: tab.id,
    identity,
    enabled: true,
    autoResume,
    suppressBlurPause: () => workspaceAppWindowStore.isDetached(app.app_id),
  });

  const active = capture.phase === "recording" || capture.phase === "starting" || capture.phase === "pausing";
  const indicator: LiveTranscriptIndicatorState =
    capture.phase === "recording" || capture.phase === "starting"
      ? "listening"
      : capture.phase === "paused" || capture.phase === "pausing"
        ? "paused"
        : "off";

  useLayoutEffect(() => {
    onCaptureState(tab.id, active, indicator);
    return () => onCaptureState(tab.id, false, "off");
  }, [active, indicator, onCaptureState, tab.id]);

  const view = useLiveTranscriptPanel({
    api,
    show: true,
    captureRevision: capture.revision,
    capturePhase: capture.phase,
  });

  const status = view.overview?.status ?? null;
  const acked = view.overview?.cursor?.ackedSeq;
  const page = view.history?.page;
  const canResume = capture.phase === "paused" || (status?.committedSeq ?? 0) > 0;
  const isConfigured = view.readiness?.configured ?? status?.configured ?? true;
  const defaultTrigger: Trigger = view.readiness?.defaultTrigger ?? "direct_batch";
  const defaultMicTap = status?.defaultMicTap ?? view.readiness?.defaultMicTap ?? false;
  const needsSetup =
    capture.phase === "setup" ||
    view.readiness?.asr.state === "unavailable" ||
    (view.readiness?.concierge ?? status?.concierge) === "unavailable";
  const conciergeAttached = Boolean(status && status.binding.target.kind !== "detached");
  const conciergeReady = Boolean(
    view.loaded && isConfigured && !needsSetup && conciergeAttached && status?.concierge === "ready",
  );
  const needsConcierge = Boolean(view.loaded && !active && (!isConfigured || !conciergeReady));
  const conciergeNeedsAttachment = Boolean(
    view.loaded && status?.concierge === "needs_attachment" && !needsSetup,
  );
  const attachTrigger: Trigger = status?.trigger ?? defaultTrigger;
  const reviewing = status?.router?.activity === "reviewing" || Boolean(status?.awaitingDelivery);
  const hasUnread = Boolean((status && status.committedSeq > (acked ?? 0)) || capture.provisional);
  const blockedReason = triggerBlockedReason({
    loaded: view.loaded,
    needsSetup,
    isConfigured,
    conciergeAttached,
    conciergeStatus: status?.concierge,
    reviewing,
    busy: view.busy,
    hasUnread,
    active,
  });
  const canTrigger = blockedReason === null;
  const hasEarlier = (view.history?.from ?? 1) > 1;
  const hasLater = page?.nextFromSeq != null;
  const rawRouteError = status?.lastRouteError ?? null;
  const classifiedRouteError = rawRouteError ? classifyLiveTranscriptError(rawRouteError) : null;
  const routeError = classifiedRouteError?.summary ?? null;
  const routeErrorDetail = classifiedRouteError?.detail ?? null;
  const viewError = view.error && view.error !== rawRouteError ? classifyLiveTranscriptError(view.error).summary : null;
  const captureError = capture.error || (viewError && viewError !== feedback ? viewError : null);
  const retryRange =
    status?.trigger === "manual" &&
    status.concierge === "ready" &&
    !reviewing &&
    manualRoute?.bindingRevision === status.binding.revision &&
    manualRoute.range.fromSeq > (acked ?? 0) &&
    !view.overview?.forwards?.some(
      ({ range }) =>
        range.fromSeq <= manualRoute.range.toSeq && range.toSeq >= manualRoute.range.fromSeq,
    )
      ? manualRoute.range
      : null;

  useEffect(() => {
    if (autoStartCount > 0) setPendingAutoStart(true);
  }, [autoStartCount]);

  useEffect(() => {
    if (!pendingAutoStart || !conciergeReady) return;
    if (capture.phase !== "idle" && capture.phase !== "paused") return;
    setPendingAutoStart(false);
    void capture.start(canResume);
  }, [pendingAutoStart, conciergeReady, capture.phase, capture.start, canResume]);

  const autoAttach =
    view.loaded &&
    !needsSetup &&
    isConfigured &&
    defaultMicTap &&
    status?.binding.target.kind === "detached";

  useEffect(() => {
    if (!autoAttach || view.busy || !autoStartCount || lastAutoAttach.current === autoStartCount || !pendingAutoStart) {
      return;
    }
    lastAutoAttach.current = autoStartCount;
    void view.mutate((signal) => api.attach({ trigger: defaultTrigger }, signal));
  }, [api, autoAttach, autoStartCount, defaultTrigger, pendingAutoStart, view]);

  const sentStatusText = useCallback((targetTabId?: string, targetTitle?: string) => {
    const targetTab = targetTabId ? tabsRef.current[targetTabId] : undefined;
    const resolved =
      (targetTab && isSidebarTabVisible(targetTab) ? displayTitleForTab(targetTab) : null) ||
      targetTitle?.trim() ||
      null;
    return resolved ? `Sent to ${resolved}.` : "Sent.";
  }, []);

  useEffect(() => {
    return api.subscribeTrigger((detail) => {
      if (detail.phase === "done") {
        if (detail.forwarded) {
          setFeedback(sentStatusText(detail.targetTabId, detail.targetTitle));
        } else if (detail.reason === "no_unread_speech") {
          setFeedback("Nothing new to send.");
        } else {
          setFeedback("Nothing actionable in latest speech.");
        }
      } else if (detail.phase === "error") {
        setFeedback(
          detail.error ? classifyLiveTranscriptError(detail.error).summary : "Couldn't send speech.",
        );
      } else {
        setFeedback("Mic trigger · Sending…");
      }
      view.refreshReadiness();
    });
  }, [api, sentStatusText, view.refreshReadiness]);

  const triggerSend = useCallback(() => {
    if (blockedReason) {
      setFeedback(blockedReason);
      return;
    }
    setFeedback("Sending\u2026");
    let executed = false;
    void view
      .mutate(async (signal) => {
        executed = true;
        try {
          const outcome = await api.trigger(signal);
          if (outcome.forwarded) setFeedback(sentStatusText(outcome.targetTabId, outcome.targetTitle));
          else if (outcome.reason === "no_unread_speech") setFeedback("Nothing new to send.");
          else setFeedback("Nothing actionable in latest speech.");
        } catch (failure) {
          if (!signal.aborted) {
            setFeedback(formatTriggerFailure(failure));
            view.refreshReadiness();
          }
          throw failure;
        }
      })
      .then((ok) => {
        if (!ok && !executed) {
          setFeedback("Wait for the current request to finish.");
        }
      });
  }, [api, blockedReason, sentStatusText, view]);

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.code !== "Enter" || !event.shiftKey || event.altKey) return;
      const mod = IS_MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (!mod) return;
      event.preventDefault();
      event.stopPropagation();
      triggerSend();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [triggerSend]);

  useEffect(() => () => thoughtsAbortRef.current?.abort(), []);

  const resolvedForwards = useMemo<TranscriptForward[] | undefined>(() => {
    if (!view.overview?.forwards) return undefined;
    return view.overview.forwards.map((forward) => {
      const targetTab = tabs[forward.targetTabId];
      const title = targetTab && isSidebarTabVisible(targetTab)
        ? displayTitleForTab(targetTab)
        : forward.targetTitle;
      return title === forward.targetTitle ? forward : { ...forward, targetTitle: title };
    });
  }, [tabs, view.overview?.forwards]);

  const items = useMemo(
    () =>
      groupPassages(page?.rows ?? [], resolvedForwards, acked, {
        reviewingThroughSeq: status?.reviewingThroughSeq,
        provisional: hasLater ? undefined : capture.provisional,
      }),
    [acked, capture.provisional, hasLater, page?.rows, resolvedForwards, status?.reviewingThroughSeq],
  );

  const externalTabs = useMemo(
    () =>
      Object.values(tabs)
        .filter((candidate) => candidate.id !== tab.id && usableTab(candidate) && candidate.agent_type)
        .map((candidate) => ({ id: candidate.id, title: displayTitleForTab(candidate) })),
    [tab.id, tabs],
  );

  const externalTargetTitle = useMemo(() => {
    const target = status?.binding.target;
    if (target?.kind !== "external") return null;
    const ext = tabs[target.tabId];
    return ext && isSidebarTabVisible(ext) ? displayTitleForTab(ext) : "External tab";
  }, [status?.binding.target, tabs]);

  const snapshot = useMemo<LiveTranscriptSnapshot>(
    () => ({
      kind: "snapshot",
      ownerTabId: tab.id,
      ownerName: displayTitleForTab(tab),
      loaded: view.loaded,
      busy: view.busy,
      capturePhase: capture.phase,
      captureError,
      provisional: hasLater ? "" : capture.provisional,
      feedback,
      status,
      readiness: view.readiness ?? null,
      isConfigured,
      needsSetup,
      defaultTrigger,
      defaultMicTap,
      conciergeAttached,
      conciergeReady,
      needsConcierge,
      conciergeNeedsAttachment,
      attachTrigger,
      canResume,
      reviewing,
      hasUnread,
      canTrigger,
      triggerBlockedReason: blockedReason,
      ackedSeq: acked ?? 0,
      forwardCount: resolvedForwards?.length ?? 0,
      autoResume,
      externalTargetTitle,
      externalTabs,
      rows: page?.rows ?? [],
      items,
      hasGaps: Boolean(page?.gaps.length),
      hasEarlier,
      hasLater,
      historyFrom: view.history?.from ?? 1,
      nextFromSeq: page?.nextFromSeq ?? null,
      pageSize: TRANSCRIPT_PAGE_SIZE,
      thoughtsPageSize: THOUGHTS_PAGE_SIZE,
      flow: hasLater ? null : reviewing ? "Reviewing" : active ? "Listening" : null,
      routeError: hasLater ? null : routeError,
      routeErrorDetail: hasLater ? null : routeErrorDetail,
      retryRange,
    }),
    [
      active,
      acked,
      attachTrigger,
      autoResume,
      blockedReason,
      canResume,
      canTrigger,
      capture.phase,
      capture.provisional,
      captureError,
      conciergeAttached,
      conciergeNeedsAttachment,
      conciergeReady,
      defaultMicTap,
      defaultTrigger,
      externalTabs,
      externalTargetTitle,
      feedback,
      hasEarlier,
      hasLater,
      hasUnread,
      isConfigured,
      items,
      needsConcierge,
      needsSetup,
      page?.gaps.length,
      page?.nextFromSeq,
      page?.rows,
      resolvedForwards?.length,
      retryRange,
      reviewing,
      routeError,
      routeErrorDetail,
      status,
      tab,
      view.busy,
      view.history?.from,
      view.loaded,
      view.readiness,
    ],
  );

  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const pushInFlightRef = useRef(false);
  const pushPendingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const pushSnapshot = useCallback(() => {
    if (pushInFlightRef.current) {
      pushPendingRef.current = true;
      return;
    }
    pushInFlightRef.current = true;
    const drain = () => {
      const version = ++nextGlobalSnapshotVersion;
      const envelope: LiveTranscriptSnapshot = {
        ...snapshotRef.current,
        snapshotVersion: version,
        snapshotEpoch: snapshotEpochRef.current,
      };
      void postWorkspaceAppMessage(app.app_id, envelope, LIVE_TRANSCRIPT_HANDLE)
        .catch(() => {})
        .finally(() => {
          if (pushPendingRef.current && mountedRef.current) {
            pushPendingRef.current = false;
            drain();
          } else {
            pushInFlightRef.current = false;
          }
        });
    };
    drain();
  }, [app.app_id]);

  useEffect(() => {
    pushSnapshot();
  }, [snapshot, pushSnapshot]);

  const handleActionRef = useRef<(action: string, payload: unknown) => void>(() => {});
  handleActionRef.current = (action: string, rawPayload: unknown) => {
    switch (action) {
      case "start": {
        const mapped = mapStartBridgePayload(rawPayload);
        const resume = mapped.resume ?? canResume;
        void capture.start(resume);
        return;
      }
      case "pause": {
        void capture.pause("manual");
        return;
      }
      case "trigger": {
        triggerSend();
        return;
      }
      case "refresh": {
        view.refreshReadiness();
        return;
      }
      case "set_auto_resume": {
        setAutoResume(mapSetAutoResumeBridgePayload(rawPayload).enabled);
        return;
      }
      case "focus_owner": {
        focusTab(tab.id, workspaceOfTab(store.getState(), tab.id));
        void nativeBridge.window?.focus().catch(() => {});
        return;
      }
      case "focus_tab": {
        const mapped = mapFocusTabBridgePayload(rawPayload);
        if (mapped) {
          focusTab(mapped.tabId, workspaceOfTab(store.getState(), mapped.tabId));
          void nativeBridge.window?.focus().catch(() => {});
        }
        return;
      }
      case "move_history": {
        view.moveHistory(mapMoveHistoryBridgePayload(rawPayload).from);
        return;
      }
      case "attach": {
        const mapped = mapAttachBridgePayload(rawPayload);
        if (!mapped) return;
        void view.mutate((signal) => api.attach(mapped.body, signal)).then((ok) => {
          if (ok && mapped.autostart) {
            setFeedback(null);
            setPendingAutoStart(true);
          }
        });
        return;
      }
      case "route": {
        const range = mapRouteBridgePayload(rawPayload);
        if (!range || status?.trigger !== "manual") return;
        setManualRoute({ range, bindingRevision: status.binding.revision });
        void view.mutate((signal) => api.route(range, signal));
        return;
      }
      case "save": {
        const mapped = mapSaveBridgePayload(rawPayload);
        if (!mapped) return;
        void view.mutate((signal) => api.save(mapped.title, mapped.text, signal)).then((ok) => {
          if (ok) setFeedback("Selection saved to Memory.");
        });
        return;
      }
      case "feedback": {
        const mapped = mapFeedbackBridgePayload(rawPayload);
        if (!mapped) return;
        void view.mutate((signal) => api.feedback(mapped.forwardId, mapped.verdict, signal));
        return;
      }
      case "setup_with_general": {
        const state = store.getState();
        void view.mutate(() => askGeneralAgent(state, GENERAL_SETUP_PROMPT));
        return;
      }
      case "load_thoughts": {
        const mapped = mapLoadThoughtsBridgePayload(rawPayload);
        if (!mapped) return;
        thoughtsAbortRef.current?.abort();
        const controller = new AbortController();
        thoughtsAbortRef.current = controller;
        const tabTitles: Record<string, string> = {};
        for (const candidate of Object.values(tabs)) {
          tabTitles[candidate.id] = displayTitleForTab(candidate);
        }
        const requestPromise: Promise<LiveTranscriptThoughtsPayload> =
          mapped.epoch === "local"
            ? api.trainingLog(40, controller.signal).then((summary) => ({
                kind: "thoughts",
                epoch: mapped.epoch,
                forwardId: mapped.forwardId ?? null,
                offset: 0,
                nextOffset: null,
                items: trainingLogToThoughtItems(
                  summary.recentSamples ?? [],
                  tabTitles,
                  mapped.forwardId,
                ),
                error: null,
              }))
            : api.epoch(mapped.epoch, mapped.offset, controller.signal).then((response) => ({
                kind: "thoughts",
                epoch: mapped.epoch,
                forwardId: mapped.forwardId ?? null,
                offset: mapped.offset,
                nextOffset: response.nextOffset,
                items: scopedThoughtItems(response.rows.slice(0, THOUGHTS_PAGE_SIZE), mapped.epoch),
                error: null,
              }));
        void requestPromise
          .then((out) => {
            if (controller.signal.aborted) return;
            void postWorkspaceAppMessage(app.app_id, out, LIVE_TRANSCRIPT_HANDLE).catch(() => {});
          })
          .catch((failure) => {
            if (controller.signal.aborted) return;
            const out: LiveTranscriptThoughtsPayload = {
              kind: "thoughts",
              epoch: mapped.epoch,
              forwardId: mapped.forwardId ?? null,
              offset: mapped.offset,
              nextOffset: null,
              items: [],
              error: errorText(failure),
            };
            void postWorkspaceAppMessage(app.app_id, out, LIVE_TRANSCRIPT_HANDLE).catch(() => {});
          });
      }
    }
  };

  useEffect(() => {
    return registerLiveTranscriptController(app.app_id, {
      onReady: pushSnapshot,
      onAction: (action, payload) => handleActionRef.current(action, payload),
    });
  }, [app.app_id, pushSnapshot]);

  return null;
}
