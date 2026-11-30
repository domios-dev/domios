import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { reduceToolEvents, type ChatMsg, type NormalizedChatMessage } from "@codeterm/chat-core";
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
import { focusWorkspaceAppWindow } from "../Apps/workspaceAppNativeWindows";
import { DEFAULT_VIEWPORT } from "../Apps/workspaceAppWindowModel";
import { workspaceAppWindowStore } from "../Apps/workspaceAppWindowStore";
import { isSidebarTabVisible } from "../Sidebar/workspaceTabs";
import {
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
      toolPairing: toolPairing === "exact" || toolPairing === "unavailable" ? toolPairing : undefined,
    }];
  });
  return reduceToolEvents(normalized).map((item) => {
    const msg = item.kind === "message" ? item.message : item.event.message;
    const label = msg.type === "thinking"
      ? "Thinking"
      : msg.toolTitle || msg.toolSummary || msg.toolName || "Tool";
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

export function LiveTranscriptHost({ children }: { children: ReactNode }) {
  const store = useMuxStateStore();
  const tabs = useMuxSelector((state) => state.tabs);
  const identity = useMuxSelector(webRequestContext);
  const allApps = useAllApps(true);
  const allAppsRef = useRef(allApps.active);
  allAppsRef.current = allApps.active;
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

  const boundSessions = useMemo(() => {
    if (!directTranscriptAvailable()) return [];
    const seenTabs = new Set<string>();
    const list: Array<{ app: ActiveAppInstance; tab: Tab }> = [];
    for (const app of allApps.active) {
      if (!isLiveTranscriptApp(app)) continue;
      const scope = resolveAppScope(app);
      if (scope.kind !== "tab") continue;
      if (seenTabs.has(scope.tab_id)) continue;
      const tab = tabs[scope.tab_id];
      if (!tab || !usableTab(tab)) continue;
      seenTabs.add(scope.tab_id);
      list.push({ app, tab });
    }
    return list;
  }, [allApps.active, tabs]);

  const sessionTabIds = useMemo(
    () => new Set(boundSessions.map((entry) => entry.tab.id)),
    [boundSessions],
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
        if (options?.autostart) {
          setAutoStartByTab((prev) => ({ ...prev, [tabId]: (prev[tabId] ?? 0) + 1 }));
        }
        const existing = allAppsRef.current.find((app) => {
          if (!isLiveTranscriptApp(app)) return false;
          const scope = resolveAppScope(app);
          return scope.kind === "tab" && scope.tab_id === tabId;
        });
        if (existing) {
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
  const api = useMemo<LiveTranscriptApi>(() => createLiveTranscriptApi(tab.id), [tab.id]);
  const [autoResume, setAutoResume] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [manualRoute, setManualRoute] = useState<{ range: TranscriptRange; bindingRevision: number }>();
  const [pendingAutoStart, setPendingAutoStart] = useState(false);
  const lastAutoAttach = useRef(0);
  const thoughtsAbortRef = useRef<AbortController | null>(null);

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
  const canTrigger = Boolean(conciergeReady && !view.busy && !reviewing && (hasUnread || active));
  const hasEarlier = (view.history?.from ?? 1) > 1;
  const hasLater = page?.nextFromSeq != null;
  const routeError = status?.lastRouteError ?? null;
  const captureError = capture.error || (view.error !== routeError ? view.error ?? null : null);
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
    setPendingAutoStart(false);
    if (capture.phase === "idle" || capture.phase === "paused") {
      void capture.start(canResume);
    }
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

  useEffect(() => {
    return api.subscribeTrigger(() => {
      setFeedback("Mic trigger · Sending…");
      view.refreshReadiness();
    });
  }, [api, view.refreshReadiness]);

  const triggerSend = useCallback(() => {
    if (!canTrigger) return;
    setFeedback(null);
    void view.mutate(async (signal) => {
      const outcome = await api.trigger(signal);
      if (outcome.forwarded) setFeedback("Sent.");
      else if (outcome.reason === "no_unread_speech") setFeedback("Nothing new to send.");
      else setFeedback("Nothing actionable in latest speech.");
    });
  }, [api, canTrigger, view]);

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.code !== "Enter" || !event.shiftKey || event.altKey) return;
      const mod = IS_MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (!mod || !canTrigger) return;
      event.preventDefault();
      event.stopPropagation();
      triggerSend();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [canTrigger, triggerSend]);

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
      retryRange,
    }),
    [
      active,
      attachTrigger,
      autoResume,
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
      retryRange,
      reviewing,
      routeError,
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
  const snapshotVersionRef = useRef(0);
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
      const version = ++snapshotVersionRef.current;
      const envelope: LiveTranscriptSnapshot = {
        ...snapshotRef.current,
        snapshotVersion: version,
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
        void api
          .epoch(mapped.epoch, mapped.offset, controller.signal)
          .then((response) => {
            if (controller.signal.aborted) return;
            const out: LiveTranscriptThoughtsPayload = {
              kind: "thoughts",
              epoch: mapped.epoch,
              offset: mapped.offset,
              nextOffset: response.nextOffset,
              items: scopedThoughtItems(response.rows.slice(0, THOUGHTS_PAGE_SIZE), mapped.epoch),
              error: null,
            };
            void postWorkspaceAppMessage(app.app_id, out, LIVE_TRANSCRIPT_HANDLE).catch(() => {});
          })
          .catch((failure) => {
            if (controller.signal.aborted) return;
            const out: LiveTranscriptThoughtsPayload = {
              kind: "thoughts",
              epoch: mapped.epoch,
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
