import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AudioLines, ChevronDown, ChevronRight, ChevronUp, ChevronsDown, CornerDownRight, Download, GripVertical, Mic, Minus, Pause, RefreshCw, Send, X } from "lucide-react";
import { DropdownSelect, type DropdownSelectOption } from "../shared/DropdownMenu";
import { LiquidToggle } from "../shared/LiquidToggle";
import { Segmented, type SegmentedOption } from "../shared/Segmented";
import { focusTab, askGeneralAgent, generalAgentTab, workspaceOfTab } from "../../lib/generalAgent";
import type { Tab } from "../../lib/types";
import { useMuxSelector, useMuxStateStore } from "../../store/multiplexer/selectorStore";
import { displayTitleForTab } from "../../store/multiplexer/tree";
import { isSidebarTabVisible } from "../Sidebar/workspaceTabs";
import { BusyState } from "../shared/BusyState";
import { createLiveTranscriptApi, directTranscriptAvailable, TRANSCRIPT_PAGE_SIZE, type LiveTranscriptApi, type RoutedRecord, type RouterActivity, type TranscriptForward, type TranscriptOverview, type TranscriptRange, type TranscriptReadiness, type TranscriptRow, type Trigger } from "../../lib/transport/liveTranscript";
import { webRequestContext } from "../../lib/webApi";
import { useLiveTranscriptCapture } from "./voice/useLiveTranscriptCapture";
import { LiveTranscriptThoughts } from "./LiveTranscriptThoughts";
import { groupPassages, type TranscriptPassage } from "./liveTranscriptPassages";
import { LiveTranscriptContext, useLiveTranscriptAttachments, useLiveTranscriptGeometry, useLiveTranscriptPanel, type LiveTranscriptOpenOptions } from "./useLiveTranscriptPanel";
import "./LiveTranscriptPanel.css";

const MODES: Record<Trigger, string> = {
  wake_word: "Wake word",
  direct_batch: "Auto",
  manual: "Manual (Trigger)",
};

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
const TRIGGER_HOTKEY_LABEL = IS_MAC ? "⌘⇧↵" : "Ctrl+Shift+↵";

type PanelView = "text" | "log" | "settings";
const VIEW_OPTIONS: SegmentedOption<PanelView>[] = [
  { value: "text", label: "Text" },
  { value: "log", label: "Log" },
  { value: "settings", label: "Settings" },
];

function modeOptions(): DropdownSelectOption[] {
  return (Object.keys(MODES) as Trigger[]).map(id => ({
    value: id,
    label: MODES[id],
  }));
}

function usableTab(tab: Tab) {
  return isSidebarTabVisible(tab) && !tab.remote_peer_id && !tab.ownership && !tab.neighbor_authority && !tab.locked;
}

export function LiveTranscriptHost({ children }: { children: ReactNode }) {
  const store = useMuxStateStore();
  const [session, setSession] = useState<{ ownerId: string; identity: number }>();
  const [locked, setLocked] = useState(false);
  const [{ openCount, autoStartCount }, setOpening] = useState({ openCount: 0, autoStartCount: 0 });
  const tab = useMuxSelector(state => session ? state.tabs[session.ownerId] : undefined);
  const identity = useMuxSelector(webRequestContext);
  const active = tab && usableTab(tab) && session?.identity === identity && directTranscriptAvailable() ? session : undefined;
  const context = useMemo(() => {
    function canOpen(tabId: string) {
      const target = store.getState().tabs[tabId];
      return Boolean(target && usableTab(target) && directTranscriptAvailable());
    }
    return {
      ownerId: active?.ownerId ?? null,
      locked: Boolean(active && locked),
      canOpen,
      open(tabId: string, options?: LiveTranscriptOpenOptions) {
        if (!canOpen(tabId)) return;
        if (!active || active.ownerId !== tabId && !locked) setSession({ ownerId: tabId, identity: webRequestContext() });
        setOpening(({ openCount }) => {
          const next = openCount + 1;
          return { openCount: next, autoStartCount: options?.autostart ? next : 0 };
        });
      },
    };
  }, [active, locked, store]);
  return <LiveTranscriptContext.Provider value={context}>
    {children}
    {active && tab && <LiveTranscriptSession key={`${active.identity}:${active.ownerId}`} tab={tab}
      identity={String(active.identity)} openCount={openCount} autoStartCount={autoStartCount} onLock={setLocked}
      onClose={() => { setLocked(false); setSession(undefined); }} />}
  </LiveTranscriptContext.Provider>;
}

function LiveTranscriptSession({ tab, identity, openCount, autoStartCount, onLock, onClose }: {
  tab: Tab; identity: string; openCount: number; autoStartCount: number; onLock: (active: boolean) => void; onClose: () => void;
}) {
  const api = useMemo(() => createLiveTranscriptApi(tab.id), [tab.id]);
  const [autoResume, setAutoResume] = useState(false);
  const capture = useLiveTranscriptCapture({ tabId: tab.id, identity, enabled: true, autoResume });
  const active = capture.phase === "recording" || capture.phase === "starting" || capture.phase === "pausing";
  useLayoutEffect(() => {
    onLock(active);
    return () => onLock(false);
  }, [active, onLock]);
  return createPortal(<LiveTranscriptPanel api={api} owner={tab} openCount={openCount} autoStartCount={autoStartCount}
    capture={capture} autoResume={autoResume} onAutoResume={setAutoResume} onClose={onClose} />, document.body);
}

type PanelProps = {
  api: LiveTranscriptApi;
  owner: Tab;
  openCount: number;
  autoStartCount?: number;
  capture: ReturnType<typeof useLiveTranscriptCapture>;
  autoResume: boolean;
  onAutoResume: (enabled: boolean) => void;
  onClose: () => void;
};

export function LiveTranscriptPanel({ api, owner, openCount, autoStartCount = 0, capture, autoResume, onAutoResume, onClose }: PanelProps) {
  const store = useMuxStateStore();
  const geometry = useLiveTranscriptGeometry();
  const [collapsedAt, setCollapsedAt] = useState<number>();
  const collapsed = collapsedAt === openCount;
  const [panelView, setPanelView] = useState<PanelView>("text");
  const log = panelView === "log";
  const settings = panelView === "settings";
  const [thoughts, setThoughts] = useState<{ epoch: string; rationale?: string }>();
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set());
  const [manualRoute, setManualRoute] = useState<{ range: TranscriptRange; bindingRevision: number }>();
  const [feedback, setFeedback] = useState<string>();
  const [pendingAutoStart, setPendingAutoStart] = useState(false);
  const attachments = useLiveTranscriptAttachments(owner.id, setFeedback);
  const view = useLiveTranscriptPanel({ api, show: !collapsed, log, captureRevision: capture.revision, capturePhase: capture.phase });
  const ownerName = displayTitleForTab(owner);
  const phase = capture.phase;
  const active = phase === "recording" || phase === "starting" || phase === "pausing";
  const status = view.overview?.status;
  const acked = view.overview?.cursor?.ackedSeq;
  const focusOwner = () => focusTab(owner.id, workspaceOfTab(store.getState(), owner.id));
  const page = view.history?.page;
  const canResume = phase === "paused" || (status?.committedSeq ?? 0) > 0;
  const chosen = page?.rows.filter(row => row.content.kind === "speech" && selected.has(row.seq)) ?? [];
  const selectedText = chosen.flatMap(row => row.content.kind === "speech" ? [row.content.text] : []).join("\n\n");
  const ownEpoch = status?.binding.target.kind === "attached" ? status.binding.target.epochId : undefined;
  const isConfigured = view.readiness?.configured ?? status?.configured ?? true;
  const defaultTrigger = view.readiness?.defaultTrigger ?? "direct_batch";
  const defaultMicTap = status?.defaultMicTap ?? view.readiness?.defaultMicTap ?? false;
  const needsSetup = phase === "setup" || view.readiness?.asr.state === "unavailable" ||
    (view.readiness?.concierge ?? status?.concierge) === "unavailable";
  const conciergeAttached = Boolean(status && status.binding.target.kind !== "detached");
  const conciergeReady = Boolean(view.loaded && isConfigured && !needsSetup && conciergeAttached && status?.concierge === "ready");
  const needsConcierge = Boolean(view.loaded && !active && (!isConfigured || !conciergeReady));
  const conciergeNeedsAttachment = Boolean(view.loaded && status?.concierge === "needs_attachment" && !needsSetup);
  const attachTrigger = status?.trigger ?? defaultTrigger;
  const routeRange = contiguousSpeechRange(chosen);

  function switchView(next: PanelView) {
    setPanelView(next);
    setThoughts(undefined);
    setFeedback(undefined);
    if (next === "settings") view.refreshReadiness();
  }

  function toggleSettings() {
    switchView(settings ? "text" : "settings");
  }

  function closePanel() {
    if (active) void capture.pause("manual");
    onClose();
  }

  function setUpWithGeneral() {
    const state = store.getState();
    // Live Mode on General itself would cover the conversation that does the setup, so it closes first.
    if (generalAgentTab(state)?.tabId === owner.id && !active) {
      onClose();
      void askGeneralAgent(state, GENERAL_SETUP_PROMPT).catch(() => undefined);
      return;
    }
    void view.mutate(() => askGeneralAgent(state, GENERAL_SETUP_PROMPT));
  }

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

  const lastAutoAttach = useRef(0);
  const autoAttach = view.loaded && !needsSetup && isConfigured && defaultMicTap && status?.binding.target.kind === "detached";
  const { busy, mutate } = view;
  useEffect(() => {
    if (!autoAttach || busy || !autoStartCount || lastAutoAttach.current === autoStartCount || !pendingAutoStart) return;
    lastAutoAttach.current = autoStartCount;
    void mutate(signal => api.attach({ trigger: defaultTrigger }, signal));
  }, [api, autoAttach, autoStartCount, busy, defaultTrigger, mutate, pendingAutoStart]);

  function togglePassage(segments: TranscriptPassage["segments"]) {
    setSelected(previous => {
      const next = new Set(previous);
      const checked = segments.every(segment => previous.has(segment.seq));
      for (const { seq } of segments) {
        if (checked) next.delete(seq);
        else next.add(seq);
      }
      return next;
    });
    setFeedback(undefined);
  }

  function exportSelected() {
    if (!selectedText) return;
    const url = URL.createObjectURL(new Blob([selectedText], { type: "text/plain;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "live-transcript.txt";
    document.body.append(link);
    try {
      link.click();
    } finally {
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    }
  }

  function routeSelection(range: TranscriptRange) {
    if (status?.trigger !== "manual") return;
    setManualRoute({ range, bindingRevision: status.binding.revision });
    void view.mutate(signal => api.route(range, signal));
  }

  const reviewing = status?.router?.activity === "reviewing" || status?.awaitingDelivery;
  const hasUnread = Boolean((status && status.committedSeq > (acked ?? 0)) || capture.provisional);
  const canTrigger = Boolean(conciergeReady && !view.busy && !reviewing && (hasUnread || active));

  function triggerSend() {
    if (!canTrigger) return;
    setFeedback(undefined);
    void view.mutate(async signal => {
      const outcome = await api.trigger(signal);
      if (outcome.forwarded) setFeedback("Sent.");
      else if (outcome.reason === "no_unread_speech") setFeedback("Nothing new to send.");
      else setFeedback("Nothing actionable in latest speech.");
    });
  }

  useEffect(() => {
    return api.subscribeTrigger(() => {
      setFeedback("Mic trigger · Sending…");
      view.refreshReadiness();
    });
  }, [api, view.refreshReadiness]);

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
  }, [canTrigger, api, view]);

  if (collapsed) return <aside ref={attachments.container} className="ct-live-orb" aria-label="Collapsed Live Transcript"
    data-drag-over={attachments.webDragOver} data-live={active} style={{ left: geometry.bounds.left, top: geometry.bounds.top }}
    {...attachments.webDropHandlers} {...geometry.drag({ ignore: ".ct-live-orb-send" })} onPaste={event => void attachments.handlePasteEvent(event.nativeEvent)}>
    <button type="button" className="ct-live-circle" aria-label="Expand Live Transcript" data-live={active}
      onClick={() => setCollapsedAt(undefined)}><AudioLines size={17} aria-hidden /></button>
    <button type="button" className="ct-live-orb-label" onClick={focusOwner}>{active ? "Live" : "Transcript"} · {ownerName}</button>
    {(active || hasUnread) && conciergeReady && <button type="button" className="ct-live-orb-send"
      aria-label={`Send latest thought (${TRIGGER_HOTKEY_LABEL})`}
      title={`Send latest thought (${TRIGGER_HOTKEY_LABEL})`}
      disabled={!canTrigger} onClick={triggerSend}>
      <Send size={13} aria-hidden /><span>{reviewing ? "…" : "Send"}</span>
    </button>}
  </aside>;

  const hasEarlier = (view.history?.from ?? 1) > 1;
  const hasLater = page?.nextFromSeq != null;
  const routeError = status?.lastRouteError;
  const captureError = capture.error || (view.error !== routeError ? view.error : undefined);
  const retryRange = status?.trigger === "manual" && status.concierge === "ready" && !reviewing &&
    manualRoute?.bindingRevision === status.binding.revision && manualRoute.range.fromSeq > (acked ?? 0) &&
    !view.overview?.forwards?.some(({ range }) => range.fromSeq <= manualRoute.range.toSeq && range.toSeq >= manualRoute.range.fromSeq)
    ? manualRoute.range : undefined;

  return <aside ref={attachments.container} className="ct-live-panel" style={geometry.bounds} aria-label={`Live Transcript for ${ownerName}`}
    data-drag-over={attachments.webDragOver} {...attachments.webDropHandlers}
    onPaste={event => void attachments.handlePasteEvent(event.nativeEvent)}>
    <header className="ct-live-header" {...geometry.drag({ ignore: "button:not(.ct-live-owner):not(.ct-live-handle), [role='group']" })}>
      <button type="button" className="ct-live-handle ct-live-icon" aria-label="Move Live Transcript" title="Move with the arrow keys or drag"
        onKeyDown={geometry.handle("move").onKeyDown}><GripVertical size={14} aria-hidden /></button>
      <button type="button" className="ct-live-owner" onClick={focusOwner} title={`Go to ${ownerName}`}>
        <span className="ct-live-dot" data-live={active} />
        <span className="ct-live-owner-state">{active ? "Live" : "Transcript"}</span>
        <span className="ct-live-owner-sep" aria-hidden> · </span>
        <span className="ct-live-owner-name">{ownerName}</span>
      </button>
      <Segmented className="ct-live-switch" aria-label="Transcript view" height={26} value={panelView}
        options={VIEW_OPTIONS} onChange={switchView} />
      <button type="button" className="ct-live-icon" aria-label="Collapse Live Transcript" onClick={() => { setThoughts(undefined); setCollapsedAt(openCount); }}><Minus size={15} aria-hidden /></button>
      <button type="button" className="ct-live-icon" aria-label="Close Live Transcript" onClick={closePanel}><X size={15} aria-hidden /></button>
    </header>
    {(conciergeAttached || active) && status && <ConciergeStatusBar status={status} settings={settings} onSettings={toggleSettings}
      thoughtsOpen={Boolean(log && thoughts?.epoch === ownEpoch && ownEpoch)}
      onThoughts={ownEpoch ? () => {
        switchView("log");
        if (!log || thoughts?.epoch !== ownEpoch) setThoughts({ epoch: ownEpoch });
      } : undefined} />}
    {((!settings && (needsConcierge || conciergeNeedsAttachment)) || captureError) && <div className="ct-live-controls">
      {needsConcierge && !settings && <ConciergeSetupGate view={view} api={api} needsSetup={needsSetup}
        isConfigured={isConfigured} defaultTrigger={defaultTrigger}
        onSetup={setUpWithGeneral} onConnected={() => { setPendingAutoStart(true); setFeedback(undefined); }} />}
      {conciergeNeedsAttachment && !needsConcierge && !settings && <div className="ct-live-callout" role="status" data-testid="live-transcript-needs-attachment">
        Concierge needs attachment before speech can be routed.
        <button type="button" disabled={view.busy} onClick={() => {
          void view.mutate(signal => api.attach({ trigger: attachTrigger }, signal));
        }}>Attach Concierge</button>
      </div>}
      {captureError && <p role="alert" className="ct-live-callout">{captureError}</p>}
    </div>}
    <div ref={view.scrollRef} className="ct-live-document" onScroll={view.onScroll} tabIndex={0}
      data-selecting={chosen.length > 0} aria-label={settings ? "Transcript settings" : log ? "Routing timeline" : "Transcript text"}>
      {settings ? <RoutingSettings owner={owner.id} view={view} api={api} autoResume={autoResume}
        onAutoResume={onAutoResume}
        defaultTrigger={defaultTrigger} defaultMicTap={defaultMicTap} isConfigured={isConfigured} needsSetup={needsSetup}
        onApplied={() => switchView("text")} /> : <>
        {!view.loaded && !view.error && <BusyState inline label="Reading transcript…" phase="work" />}
        {log ? <>
          {view.events?.page.actions.length === 0 && <p className="ct-live-muted">No routed actions on this page.</p>}
          {view.events?.page.actions.map(record => <RouteCard key={record.action.actionId} record={record} />)}
        </> : <>
          {page?.gaps.length ? <p className="ct-live-muted">Some earlier speech has been compacted.</p> : null}
          {page?.rows.length === 0 && !capture.provisional && <p className="ct-live-muted">Committed speech will appear here.</p>}
          <TranscriptThread api={api} rows={page?.rows} forwards={view.overview?.forwards} acked={acked}
            reviewingThroughSeq={status?.reviewingThroughSeq} provisional={hasLater ? undefined : capture.provisional}
            selected={selected} onSelect={togglePassage}
            flow={hasLater ? undefined : reviewing ? "Reviewing" : active ? "Listening" : undefined}
            routeError={hasLater ? undefined : routeError}
            retry={retryRange ? () => routeSelection(retryRange) : undefined} busy={view.busy} />
        </>}
      </>}
    </div>
    {log && <div className="ct-live-toolbar ct-live-paging">
      <button type="button" disabled={!view.events?.after} onClick={() => {
        setThoughts(undefined);
        view.moveLog(Math.max(0, (view.events?.after ?? 0) - TRANSCRIPT_PAGE_SIZE));
      }}>Previous actions</button>
      <button type="button" disabled={view.events?.page.nextAfterSeq == null}
        onClick={() => { if (view.events?.page.nextAfterSeq != null) { setThoughts(undefined); view.moveLog(view.events.page.nextAfterSeq); } }}>Next actions</button>
      <LogEpochPicker key={view.events?.after ?? 0} current={ownEpoch} records={view.events?.page.actions ?? []}
        open={thoughts} onOpen={setThoughts} />
    </div>}
    {log && thoughts && <LiveTranscriptThoughts key={thoughts.epoch} api={api} epoch={thoughts.epoch}
      rationale={thoughts.rationale} onClose={() => setThoughts(undefined)} />}
    {panelView === "text" && (hasEarlier || hasLater) && <nav className="ct-live-toolbar ct-live-paging" aria-label="Transcript pages">
      <button type="button" className="ct-live-ghost" aria-label="Earlier speech" disabled={!hasEarlier}
        onClick={() => { setSelected(new Set()); view.moveHistory(Math.max(1, (view.history?.from ?? 1) - TRANSCRIPT_PAGE_SIZE)); }}>
        <ChevronUp size={13} aria-hidden />Earlier</button>
      <button type="button" className="ct-live-ghost" aria-label="Later speech" disabled={!hasLater} onClick={() => {
        if (page?.nextFromSeq != null) { setSelected(new Set()); view.moveHistory(page.nextFromSeq); }
      }}><ChevronDown size={13} aria-hidden />Later</button>
      {hasLater && <button type="button" className="ct-live-ghost ct-live-paging-end" aria-label="Latest speech"
        onClick={() => { setSelected(new Set()); view.moveHistory(null); }}><ChevronsDown size={13} aria-hidden />Latest</button>}
    </nav>}
    {panelView === "text" && selectedText && <div className="ct-live-toolbar ct-live-selection" role="toolbar" aria-label="Selected speech">
      <span className="ct-live-selection-count">{chosen.length} selected</span>
      <button type="button" className="ct-live-ghost" onClick={exportSelected}><Download size={13} aria-hidden />Export</button>
      <button type="button" className="ct-live-ghost" disabled={view.busy} onClick={async () => {
        if (await view.mutate(signal => api.save("Live Transcript selection", selectedText, signal))) setFeedback("Selection saved to Memory.");
      }}>Save to Memory</button>
      {status?.trigger === "manual" && <button type="button" className="ct-live-ghost" disabled={view.busy || !routeRange}
        onClick={() => { if (routeRange) routeSelection(routeRange); }}>Route selection</button>}
      <button type="button" className="ct-live-icon ct-live-selection-clear" aria-label="Clear selection"
        onClick={() => setSelected(new Set())}><X size={13} aria-hidden /></button>
    </div>}
    <footer className="ct-live-footer">
      <span role="status" className="ct-live-status"><span className="ct-live-dot" data-live={active} />
        {feedback ?? (needsConcierge && !active ? "Connect a Concierge to start" : captureLabel(phase))}</span>
      <button type="button" className="ct-live-icon" aria-label="Refresh transcript" title="Refresh transcript" onClick={view.refreshReadiness}>
        <RefreshCw size={13} aria-hidden />
      </button>
      {conciergeReady && <button type="button" className="ct-live-cta ct-live-send"
        data-ready={hasUnread || undefined}
        disabled={!canTrigger}
        title={`Send latest thought (${TRIGGER_HOTKEY_LABEL})`}
        onClick={triggerSend}>
        <Send size={13} aria-hidden />
        <span>{reviewing ? "Sending…" : "Send"}</span>
        <kbd className="ct-live-kbd">{TRIGGER_HOTKEY_LABEL}</kbd>
      </button>}
      {active ? <button type="button" className="ct-live-cta" data-variant="pause" disabled={phase === "pausing"} onClick={() => void capture.pause()}>
        <Pause size={13} aria-hidden />Pause</button> :
        <button type="button" className="ct-live-cta" disabled={!conciergeReady || view.busy} title={!conciergeReady ? "Connect a Concierge before starting live capture" : undefined} onClick={() => void capture.start(canResume)}>
          <Mic size={13} aria-hidden />{canResume ? "Resume" : "Start"}
        </button>}
      <button type="button" className="ct-live-resize" aria-label="Resize Live Transcript" title="Resize with the arrow keys or drag"
        {...geometry.handle("size")}><svg viewBox="0 0 10 10" width="10" height="10" aria-hidden><path d="M9 3 3 9M9 6.5 6.5 9" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" fill="none" /></svg></button>
    </footer>
  </aside>;
}

function captureLabel(phase: PanelProps["capture"]["phase"]): string {
  switch (phase) {
    case "recording": return "Microphone active";
    case "starting": return "Opening microphone";
    case "pausing": return "Flushing speech";
    case "paused": return "Paused";
    default: return "Microphone off";
  }
}

function clock(milliseconds: number) {
  return new Date(milliseconds).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
}

function threadTime(milliseconds: number, seconds = false) {
  return new Date(milliseconds).toLocaleTimeString([], {
    hour: "2-digit", minute: "2-digit", second: seconds ? "2-digit" : undefined, hourCycle: "h23",
  });
}

function TranscriptThread({ api, rows, forwards, acked, reviewingThroughSeq, provisional, selected, onSelect, flow, routeError, retry, busy }: {
  api: LiveTranscriptApi;
  rows?: TranscriptRow[];
  forwards?: TranscriptForward[];
  acked?: number;
  reviewingThroughSeq?: number | null;
  provisional?: string;
  selected: ReadonlySet<number>;
  onSelect: (segments: TranscriptPassage["segments"]) => void;
  flow?: "Listening" | "Reviewing";
  routeError?: string | null;
  retry?: () => void;
  busy: boolean;
}) {
  const [openDetails, setOpenDetails] = useState<string>();
  const [openThoughts, setOpenThoughts] = useState<string>();
  const items = useMemo(() => groupPassages(rows ?? [], forwards, acked, { reviewingThroughSeq, provisional }),
    [rows, forwards, acked, reviewingThroughSeq, provisional]);
  let latestPending: TranscriptPassage | undefined;
  for (const item of items) {
    if (item.kind === "passage" && item.state === "pending") latestPending = item;
  }
  const statusLine = routeError ? <RouteError error={routeError} retry={retry} busy={busy} /> :
    flow && <div className="ct-live-flow" role="status"><span aria-hidden>●</span> {flow}</div>;

  function renderPassage(passage: TranscriptPassage) {
    const receipts = passage.forwards ?? (passage.forward ? [passage.forward] : []);
    return <Passage key={passage.id} passage={passage} selected={selected} onSelect={() => onSelect(passage.segments)}>
      {receipts.length > 0 && <div className="ct-live-receipts">
        {receipts.map(forward => <ForwardReceipt key={forward.forwardId} api={api} forward={forward}
          expanded={openDetails === forward.forwardId}
          onExpanded={open => {
            setOpenDetails(open ? forward.forwardId : undefined);
            if (!open && openThoughts === forward.forwardId) setOpenThoughts(undefined);
            if (open && openThoughts && openThoughts !== forward.forwardId) setOpenThoughts(undefined);
          }}
          thoughtsOpen={openThoughts === forward.forwardId}
          onThoughts={open => setOpenThoughts(open ? forward.forwardId : undefined)} />)}
      </div>}
      {latestPending === passage && statusLine}
    </Passage>;
  }

  return <div className="ct-live-thread">
    {items.map(item => {
      if (item.kind === "passage") return renderPassage(item);
      if (item.kind === "collapsed_not_sent") return <CollapsedRemarks key={item.id} passages={item.passages} renderPassage={renderPassage} />;
      return <div key={item.id} className="ct-live-marker">
        <span>{item.kind === "paused" && item.resumedAtMs != null
          ? `Paused ${threadTime(item.atMs)}–${threadTime(item.resumedAtMs)}`
          : `${item.kind === "paused" ? "Paused" : "Resumed"} · ${threadTime(item.atMs)}`}</span>
      </div>;
    })}
    {!latestPending && routeError && statusLine}
  </div>;
}

function CollapsedRemarks({ passages, renderPassage }: {
  passages: TranscriptPassage[];
  renderPassage: (passage: TranscriptPassage) => ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  return <>
    <button type="button" className="ct-live-remarks" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
      {passages.length} remarks not sent {expanded ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
    </button>
    {expanded && passages.map(renderPassage)}
  </>;
}

function Passage({ passage, selected, onSelect, children }: {
  passage: TranscriptPassage;
  selected: ReadonlySet<number>;
  onSelect: () => void;
  children: ReactNode;
}) {
  const { segments, state, provisional } = passage;
  const first = segments[0];
  const last = segments[segments.length - 1];
  const anySelected = segments.some(({ seq }) => selected.has(seq));
  const checked = anySelected && segments.every(({ seq }) => selected.has(seq));
  const time = first && threadTime(first.atMs, true);
  const label = first && `Select passage at ${time} (${first === last ? `segment ${first.seq}` : `segments ${first.seq}–${last.seq}`})`;
  return <article className="ct-live-passage" data-state={state} data-selected={anySelected}>
    {first && <input type="checkbox" checked={checked} onChange={onSelect} aria-label={label}
      ref={node => { if (node) node.indeterminate = anySelected && !checked; }} />}
    <div className="ct-live-passage-content">
      <div className="ct-live-passage-body">
        {first && <>
          <time className="ct-live-passage-time" dateTime={new Date(first.atMs).toISOString()}>{time}</time>
          <button type="button" className="ct-live-passage-time-button" onClick={onSelect}
            aria-label={label} aria-pressed={checked}>{time}</button>
        </>}
        {state === "not_sent" && <span className="sr-only">Not sent</span>}
        <p className="ct-live-passage-text">
          {segments.map(({ seq, text }, index) => <Fragment key={seq}>
            {index > 0 && " "}<span data-seq={seq}>{text}</span>
          </Fragment>)}
          {provisional && <>{first && " "}<span className="ct-live-draft"><span className="sr-only">Live draft </span>{provisional}</span></>}
        </p>
      </div>
      {children}
    </div>
  </article>;
}

function RouteError({ error, retry, busy }: { error: string; retry?: () => void; busy: boolean }) {
  const [expanded, setExpanded] = useState(false);
  return <div className="ct-live-delivery">
    <div className="ct-live-receipt">
      <span className="ct-live-not-delivered" role="status"><span aria-hidden>●</span> Not delivered</span>
      <button type="button" onClick={retry} disabled={busy || !retry}
        title={!retry ? "Retry is unavailable for this route" : undefined}>Retry</button>
      <button type="button" className="ct-live-disclosure" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
        Details {expanded ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
      </button>
    </div>
    {expanded && <p className="ct-live-receipt-details" role="alert">{error}</p>}
  </div>;
}

function useClippedReceipt(text: string, expanded: boolean) {
  const ref = useRef<HTMLParagraphElement>(null);
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || expanded) return;
    const measure = () => setClipped(element.scrollHeight > element.clientHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [text, expanded]);
  return { ref, clipped };
}

function SentText({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const { ref, clipped } = useClippedReceipt(text, expanded);
  return <>
    <strong>What was sent</strong>
    <p ref={ref} className="ct-live-sent-text" data-expanded={expanded}>{text}</p>
    {(clipped || expanded) && <button type="button" onClick={() => setExpanded(value => !value)} aria-expanded={expanded}>
      {expanded ? "Show less" : "Show all"}
    </button>}
  </>;
}

function useWrongSendFeedback(api: LiveTranscriptApi, forward: TranscriptForward) {
  const request = useRef<AbortController | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [override, setOverride] = useState<"wrong_send" | "good_send" | null>(null);
  const markedWrong = (override ?? forward.feedback) === "wrong_send";

  useEffect(() => () => request.current?.abort(), []);

  async function toggleWrongSend() {
    if (request.current) return;
    const verdict = markedWrong ? "good_send" : "wrong_send";
    const controller = new AbortController();
    request.current = controller;
    setSubmitting(true);
    try {
      const result = await api.feedback(forward.forwardId, verdict, controller.signal);
      if (!controller.signal.aborted && result.ok) setOverride(verdict);
    } catch {
      // Keep the action available to retry.
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setSubmitting(false);
    }
  }

  return { markedWrong, submitting, toggleWrongSend };
}

function ForwardReceipt({ api, forward, expanded, onExpanded, thoughtsOpen, onThoughts }: {
  api: LiveTranscriptApi;
  forward: TranscriptForward;
  expanded: boolean;
  onExpanded: (open: boolean) => void;
  thoughtsOpen: boolean;
  onThoughts: (open: boolean) => void;
}) {
  const store = useMuxStateStore();
  const tab = useMuxSelector(state => state.tabs[forward.targetTabId]);
  const title = tab && isSidebarTabVisible(tab) ? displayTitleForTab(tab) : forward.targetTitle;
  const { markedWrong, submitting, toggleWrongSend } = useWrongSendFeedback(api, forward);
  return <div className="ct-live-receipt-item">
    <span className="sr-only">Sent to {title}</span>
    <div className="ct-live-receipt">
      <CornerDownRight size={13} aria-hidden />
      <span>Sent to <button type="button" className="ct-live-receipt-target"
        onClick={() => focusTab(forward.targetTabId, workspaceOfTab(store.getState(), forward.targetTabId))}>{title}</button></span>
      <span aria-hidden>·</span>
      <time dateTime={new Date(forward.atMs).toISOString()}>{threadTime(forward.atMs)}</time>
      {markedWrong && <>
        <span aria-hidden>·</span>
        <span className="ct-live-feedback-marked" role="status">● Marked wrong</span>
      </>}
      <span aria-hidden>·</span>
      <button type="button" className="ct-live-disclosure" aria-expanded={expanded} onClick={() => onExpanded(!expanded)}>
        Details {expanded ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
      </button>
    </div>
    {expanded && <div className="ct-live-receipt-details">
      <SentText text={forward.sentText} />
      {forward.rationale && <p className="ct-live-receipt-rationale">{forward.rationale}</p>}
      <div className="ct-live-receipt-footer">
        {forward.epochId && <button type="button" className="ct-live-disclosure" aria-expanded={thoughtsOpen} onClick={() => onThoughts(!thoughtsOpen)}>
          Thoughts {thoughtsOpen ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
        </button>}
        <button type="button" className="ct-live-disclosure ct-live-feedback-btn" disabled={submitting} onClick={toggleWrongSend}>
          {markedWrong ? "Undo" : "Mark as wrong send"}
        </button>
      </div>
      {forward.epochId && thoughtsOpen && <LiveTranscriptThoughts key={forward.epochId} api={api} epoch={forward.epochId} onClose={() => onThoughts(false)} />}
    </div>}
  </div>;
}

function contiguousSpeechRange(rows: TranscriptRow[]) {
  const first = rows[0]?.seq;
  if (first === undefined || rows.some((row, index) => row.seq !== first + index)) return null;
  return { fromSeq: first, toSeq: first + rows.length - 1 };
}

function RouteCard({ record }: { record: RoutedRecord }) {
  const { action, binding } = record;
  const { fromSeq, toSeq } = action.range;
  const target = useMuxSelector(state => binding.target.kind === "external" ? state.tabs[binding.target.tabId] : undefined);
  const destination = binding.target.kind === "attached" || binding.target.kind === "local" ? "Transcript Concierge"
    : target && isSidebarTabVisible(target) ? displayTitleForTab(target) : binding.target.kind === "external" ? "External tab" : action.destination;
  return <article className="ct-live-route" aria-label={`Routed speech to ${destination}`}>
    <div><strong>{fromSeq === toSeq ? `Speech ${fromSeq}` : `Speech ${fromSeq}–${toSeq}`}</strong>
      <time dateTime={new Date(action.atMs).toISOString()}>{clock(action.atMs)}</time></div>
    <p>{destination}</p>
    <p className="ct-live-rationale">{action.rationale}</p>
  </article>;
}

function LogEpochPicker({ current, records, open, onOpen }: {
  current?: string;
  records: RoutedRecord[];
  open?: { epoch: string; rationale?: string };
  onOpen: (value: { epoch: string; rationale?: string } | undefined) => void;
}) {
  const [receipt, setReceipt] = useState("");
  const record = records.find(item => item.action.actionId === receipt);
  const epoch = record ? record.binding.target.kind === "attached" ? record.binding.target.epochId : undefined : current;
  const options: DropdownSelectOption[] = [{ value: "", label: "Current epoch" }, ...records.map(item => ({
    value: item.action.actionId,
    label: `${clock(item.action.atMs)} · Speech ${item.action.range.fromSeq}${item.binding.target.kind === "external" ? " · External" : ""}`,
  }))];
  return <>
    <span className="ct-live-select ct-live-select--inline">
      <DropdownSelect aria-label="Thoughts for" data-testid="live-transcript-thoughts-for" selectionIndicator="highlight"
        options={options} value={record ? receipt : ""} menuMaxHeight={260}
        onChange={value => { setReceipt(value); onOpen(undefined); }} />
    </span>
    <button type="button" className="ct-live-ghost" aria-expanded={Boolean(open)} disabled={!epoch}
      onClick={() => onOpen(open ? undefined : epoch ? { epoch, rationale: record?.action.rationale } : undefined)}>
      Thoughts <ChevronDown size={13} aria-hidden />
    </button>
    {!epoch && <span className="ct-live-muted">Reasoning unavailable</span>}
  </>;
}

function conciergeSummary(router: TranscriptReadiness["router"], trigger: Trigger) {
  const provider = router?.provider === "local" ? "Local" : router?.provider;
  const identity = [provider, router?.model].filter(Boolean).join(" / ");
  return [identity, MODES[trigger]].filter(Boolean).join(" · ");
}

const ACTIVITY: Record<RouterActivity | "needs_attachment", string> = {
  idle: "Watching",
  reviewing: "Reviewing…",
  stuck: "Stalled",
  unavailable: "Unavailable",
  needs_attachment: "Needs attachment",
};

function ConciergeStatusBar({ status, settings, onSettings, thoughtsOpen, onThoughts }: {
  status: TranscriptOverview["status"];
  settings: boolean;
  onSettings: () => void;
  thoughtsOpen: boolean;
  onThoughts?: () => void;
}) {
  const target = status.binding.target;
  const external = useMuxSelector(state => target.kind === "external" ? state.tabs[target.tabId] : undefined);
  const identity = target.kind === "external"
    ? `${external && isSidebarTabVisible(external) ? displayTitleForTab(external) : "External tab"} · ${MODES[status.trigger]}`
    : `Concierge · ${conciergeSummary(status.router, status.trigger)}`;
  const activity = status.concierge === "needs_attachment"
    ? "needs_attachment"
    : status.router?.activity ?? (status.concierge === "unavailable" ? "unavailable" : "idle");
  const visibleActivity = status.awaitingDelivery && activity === "idle" ? "reviewing" : activity;
  return <div className="ct-live-concierge-bar" data-testid="live-transcript-concierge-bar" data-activity={visibleActivity}>
    <button type="button" className="ct-live-concierge-identity" title={identity} aria-expanded={settings} onClick={onSettings}>
      <span className="ct-live-dot" aria-hidden /><span>{identity}</span>
    </button>
    <span role="status" className="ct-live-concierge-activity">{ACTIVITY[visibleActivity]}</span>
    {onThoughts && <button type="button" className="ct-live-ghost" aria-label="Open current Concierge thoughts"
      aria-expanded={thoughtsOpen} onClick={onThoughts}>Thoughts</button>}
  </div>;
}

function ConciergeSetupGate({ view, api, needsSetup, isConfigured, defaultTrigger, onSetup, onConnected }: {
  view: ReturnType<typeof useLiveTranscriptPanel>;
  api: LiveTranscriptApi;
  needsSetup: boolean;
  isConfigured: boolean;
  defaultTrigger: Trigger;
  onSetup: () => void;
  onConnected: () => void;
}) {
  const [manual, setManual] = useState(false);
  const [mode, setMode] = useState<Trigger>();
  const trigger = mode ?? defaultTrigger;
  const router = view.readiness?.router ?? view.overview?.status.router;
  const [choice, setChoice] = useState<ConciergeChoice>({});
  const selection = conciergeSelection(view.readiness, router, choice);
  const needsGeneral = needsSetup || !isConfigured;
  const needsAttachment = view.overview?.status.concierge === "needs_attachment";
  return <section className="ct-live-gate" aria-label="Live Transcript setup" data-testid="live-transcript-concierge-gate">
    <span className="ct-live-gate-mark" aria-hidden><AudioLines size={20} /></span>
    <h2 className="ct-live-gate-title">{needsGeneral ? "Set up Live Transcript" : needsAttachment ? "Attach Concierge" : "Concierge ready"}</h2>
    <p className="ct-live-gate-lead">
      {needsSetup
        ? "General helps install Parakeet speech recognition and connect the local Concierge."
        : !isConfigured
          ? "General sets up your lightweight Concierge (local rotterdom or cloud) so it filters chatter and routes only real requests."
          : conciergeSummary(router, defaultTrigger)}
    </p>
    {needsGeneral
      ? <button type="button" className="ct-live-primary" disabled={view.busy} onClick={onSetup}>Set up with General</button>
      : <button type="button" className="ct-live-primary" disabled={view.busy} onClick={async () => {
        if (await view.mutate(signal => api.attach({ trigger: defaultTrigger }, signal))) onConnected();
      }}><Mic size={14} aria-hidden />{view.busy ? "Starting…" : "Start Live Mode"}</button>}
    {!needsSetup && !isConfigured && <>
      <button type="button" className="ct-live-ghost" aria-expanded={manual} onClick={() => setManual(value => !value)}>
        Or connect manually <ChevronDown size={13} aria-hidden />
      </button>
      {manual && <div className="ct-live-manual">
        <div className="ct-live-fields">
          <ConciergePickers selection={selection} onChange={setChoice} />
          <RoutingModePicker trigger={trigger} onChange={setMode} />
        </div>
        <button type="button" className="ct-live-ghost" disabled={view.busy || !selection.provider}
          onClick={async () => {
            if (await view.mutate(signal => api.attach({
              trigger, provider: selection.provider, model: selection.model || undefined, configure: true,
            }, signal))) onConnected();
          }}>Connect Concierge &amp; Start</button>
      </div>}
    </>}
  </section>;
}

const GENERAL_SETUP_PROMPT = "Set up Live Transcript for me (clicking Set up with General is my consent to install what dictation needs). Keep it fast: skip `mem search`, `domios docs`, `--help`, `channel list/diff`, `plugin get`, and `domios live-transcript status` (live-transcript status is owner-only); plugin verbs take no `--json`.\n" +
  "1. Speech: `domios plugin channel refresh codeterm-plugins`, then `domios plugin update transcriber` (if it is missing or local, `domios plugin install transcriber --channel codeterm-plugins`). Transcriber must be 0.5.1 or newer. Then `domios plugin transcriber dictation-status`; if it is not ready, run `domios plugin transcriber dictation-install parakeet-tdt-0.6b-v3-int8 --consent`, follow `domios plugin transcriber dictation-progress` until it completes, then `domios plugin transcriber dictation-select parakeet-tdt-0.6b-v3-int8` and `domios plugin transcriber dictation-test parakeet-tdt-0.6b-v3-int8`.\n" +
  "2. Routing: after checking ASR with dictation-test, install or update `rotterdom` from the codeterm-plugins channel, inspect `domios capabilities` for its setup verbs, and configure and verify its local Concierge model. Prefer provider `local` when ready; otherwise offer an eligible cloud Concierge. Use `direct_batch` (Auto) by default. Explain the model size for local routing and any costs for cloud routing. Save my chosen `live_transcript.trigger`, `live_transcript.provider`, and `live_transcript.model` if customized. Once ASR and the chosen routing are ready, run `domios config set live_transcript.configured true`.\n" +
  "3. Reply concisely in my language: confirm Live Mode is ready (or give the exact error if a step failed), then explain in a few sentences what Live Transcript is and how to use it: open Transcript and click Start Live Mode (or swipe up on the mic); it listens locally, ignores chatter and routes only actionable requests; a floating Orb shows its state; a local Concierge model is private but needs disk space, a cloud one costs more. Never touch voice-note settings or existing drafts.";

type ConciergeChoice = { provider?: string; model?: string };

function conciergeSelection(readiness: TranscriptReadiness | undefined, router: TranscriptReadiness["router"], choice: ConciergeChoice) {
  const providers = readiness?.router?.providers ?? [];
  const provider = choice.provider ?? router?.provider ?? providers[0]?.id ?? "";
  const catalog = providers.find(option => option.id === provider);
  const model = choice.model ?? (provider === router?.provider ? router.model : undefined) ?? catalog?.defaultModel ?? "";
  const providerOptions = providers.map(option => ({ value: option.id, label: option.displayName }));
  if (provider && !catalog) providerOptions.unshift({ value: provider, label: provider });
  const models = new Set(catalog?.models);
  if (catalog?.defaultModel) models.add(catalog.defaultModel);
  if (model) models.add(model);
  const modelOptions = [{ value: "", label: "Provider default" }, ...Array.from(models, value => ({ value, label: value }))];
  return { provider, model, providerOptions, modelOptions };
}

function ConciergePickers({ selection, onChange }: {
  selection: ReturnType<typeof conciergeSelection>;
  onChange: (choice: ConciergeChoice) => void;
}) {
  return <>
    <div className="ct-live-field"><span aria-hidden>Concierge provider</span>
      <DropdownSelect aria-label="Concierge provider" data-testid="live-transcript-concierge-provider" selectionIndicator="highlight"
        options={selection.providerOptions} value={selection.provider} placeholder="No providers available"
        disabled={!selection.providerOptions.length} onChange={provider => onChange({ provider })} />
    </div>
    <div className="ct-live-field"><span aria-hidden>Concierge model</span>
      <DropdownSelect aria-label="Concierge model" data-testid="live-transcript-concierge-model" selectionIndicator="highlight"
        options={selection.modelOptions} value={selection.model} disabled={!selection.provider}
        onChange={model => onChange({ provider: selection.provider, model })} />
    </div>
  </>;
}

function RoutingModePicker({ trigger, onChange }: {
  trigger: Trigger;
  onChange: (trigger: Trigger) => void;
}) {
  return <div className="ct-live-field"><span aria-hidden>Routing mode</span>
    <DropdownSelect aria-label="Routing mode" data-testid="live-transcript-routing-mode" selectionIndicator="highlight"
      options={modeOptions()} value={trigger} onChange={value => onChange(value as Trigger)} />
  </div>;
}

function RoutingSettings({ owner, view, api, autoResume, onAutoResume, defaultTrigger, defaultMicTap, isConfigured, needsSetup, onApplied }: {
  owner: string;
  view: ReturnType<typeof useLiveTranscriptPanel>;
  api: LiveTranscriptApi;
  autoResume: boolean;
  onAutoResume: (value: boolean) => void;
  defaultTrigger: Trigger;
  defaultMicTap: boolean;
  isConfigured: boolean;
  needsSetup: boolean;
  onApplied: () => void;
}) {
  const tabs = useMuxSelector(state => state.tabs);
  const status = view.overview?.status;
  const target = status?.binding.target;
  const configuredTab = target?.kind === "external" ? target.tabId : "";
  const [choice, setChoice] = useState<{ trigger?: Trigger; externalTab?: string }>({});
  const [conciergeChoice, setConciergeChoice] = useState<ConciergeChoice>({});
  const micHint = useId();
  const trigger = choice.trigger ?? (target?.kind !== "detached" ? status?.trigger : undefined) ?? defaultTrigger;
  const externalTab = choice.externalTab ?? configuredTab;
  const externalTabs = Object.values(tabs).filter(tab => tab.id !== owner && usableTab(tab) && tab.agent_type);
  const router = (!configuredTab ? status?.router : null) ?? view.readiness?.router;
  const concierge = conciergeSelection(view.readiness, router, conciergeChoice);
  const savedConcierge = conciergeSelection(view.readiness, router, {});
  const conciergeChanged = !externalTab && (concierge.provider !== savedConcierge.provider || concierge.model !== savedConcierge.model);
  const reconnect = status?.concierge !== "ready" || Boolean(status?.lastRouteError);
  const canApply = !needsSetup && status &&
    (!isConfigured || reconnect || target?.kind === "detached" || externalTab !== configuredTab || trigger !== status.trigger || conciergeChanged) &&
    (!externalTab || externalTabs.some(tab => tab.id === externalTab));
  const routeOptions: DropdownSelectOption[] = [
    { value: "", label: "Transcript Concierge", badge: "Built-in" },
    ...(externalTab && !externalTabs.some(tab => tab.id === externalTab)
      ? [{ value: externalTab, label: "Unavailable external tab", unavailable: true }] : []),
    ...externalTabs.map(tab => ({ value: tab.id, label: displayTitleForTab(tab) })),
  ];
  return <section className="ct-live-settings" aria-label="Routing settings">
    <div className="ct-live-fields">
      <RoutingModePicker trigger={trigger}
        onChange={value => setChoice(choice => ({ ...choice, trigger: value }))} />
      <div className="ct-live-field"><span aria-hidden>Route to</span>
        <DropdownSelect aria-label="Route to" data-testid="live-transcript-route-to" selectionIndicator="highlight"
          options={routeOptions} value={externalTab} menuMaxHeight={260}
          onChange={value => setChoice(choice => ({ ...choice, externalTab: value }))} />
      </div>
      {!externalTab && <ConciergePickers selection={concierge} onChange={setConciergeChoice} />}
    </div>
    {isConfigured && <div className="ct-live-toggle-row">
      <div><span>Tap mic starts Live Transcript</span>
        <small id={micHint}>Hold mic still records a regular voice note. Slide up locks Live Transcript.</small>
      </div>
      <LiquidToggle aria-label="Tap mic starts Live Transcript" aria-describedby={micHint} checked={defaultMicTap}
        disabled={!status || view.busy} onCheckedChange={next => {
          if (status) void view.mutate(signal => api.attach({ modeOnly: true, trigger: status.trigger, defaultMicTap: next }, signal));
        }} />
    </div>}
    <div className="ct-live-toggle-row">
      <span>Pause when this window loses focus, resume on return</span>
      <LiquidToggle aria-label="Pause when this window loses focus and resume on return" checked={autoResume} onCheckedChange={onAutoResume} />
    </div>
    <div className="ct-live-settings-actions">
      <button type="button" className="ct-live-primary ct-live-primary--compact" disabled={!canApply || view.busy} onClick={async () => {
        if (await view.mutate(signal => api.attach(externalTab
          ? externalTab === configuredTab && !reconnect ? { modeOnly: true, trigger } : { trigger, externalTab }
          : { trigger, provider: concierge.provider || undefined, model: concierge.model || undefined, configure: true }, signal))) {
          onApplied();
        }
      }}>Apply routing</button>
    </div>
  </section>;
}
