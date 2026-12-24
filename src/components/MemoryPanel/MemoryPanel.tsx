import { MemoryFriendsProvider } from "./MemoryProvenance";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { listen } from "../../lib/bridge";
import { memoryListControlsVisible } from "./memoryDetailModel";
import { useCallback, useEffect, useRef, useState } from "react";
import { List, Network } from "lucide-react";
import { CanvasToolbar } from "@codeterm/chat-ui/CanvasToolbar";
import { MemorySnapshotCanvas } from "./MemorySnapshotCanvas";
import { MemoryListTab } from "./MemoryListTab";
import { MemoryActivityTab } from "./MemoryActivityTab";
import { MemoryDreamsTab } from "./MemoryDreamsTab";
import { MemorySettingsTab } from "./MemorySettingsTab";
import { useGraphData } from "./useGraphData";
import { useSnapshotGraph } from "./useSnapshotGraph";
import { useActivityPulses } from "./useActivityPulses";
import { fetchStats, type MemStats } from "./memoryApi";
import { useTouchOptimizedUi } from "../../hooks/useTouchOptimizedUi";
import type { ApiConfig, AppConfig } from "../../lib/types";
import { UI_TEXT } from "../shared/design";
import { Loader } from "../shared/Loader";
import { BusyState } from "../shared/BusyState";
import { DeferredLoader } from "@codeterm/chat-ui/DeferredLoader";
import { Segmented, type SegmentedOption } from "../shared/Segmented";
import "./memoryPanelChrome.css";
import { memoryStatsSummary } from "./memoryStatsSummary";
import { msg, t } from "../../i18n";

export type MemoryTab = "dreams" | "inspect" | "activity" | "settings";

function normalizeTab(t: MemoryTab | string | undefined): MemoryTab {
  if (t === "graph" || t === "list") return "inspect";
  if (t === "dreams" || t === "inspect" || t === "activity" || t === "settings") return t;
  return "dreams";
}

export interface MemoryInitialState {
  selectedId: string | null;
  feedVisible: boolean;
  workerPanelVisible: boolean;
  activeTab?: MemoryTab;
  inspectView?: "graph" | "list";
}

const TABS: readonly SegmentedOption<MemoryTab>[] = [
  { value: "dreams", label: msg("Dreams"), testId: "memory-tab-dreams" },
  { value: "inspect", label: msg("Inspect"), testId: "memory-tab-inspect" },
  { value: "activity", label: msg("Activity"), testId: "memory-tab-activity" },
  { value: "settings", label: msg("Settings"), testId: "memory-tab-settings" },
];
const INSPECT_VIEWS = [{ value: "list", label: msg("List"), Icon: List }, { value: "graph", label: msg("Graph"), Icon: Network }] as const;

function InspectViewToggle({ view, onChange }: { view: "list" | "graph"; onChange: (view: "list" | "graph") => void }) {
  return <Segmented value={view} onChange={onChange} height={32} aria-label={t("Inspect view")}
    options={INSPECT_VIEWS.map(({ value, label, Icon }) => ({
      value, label: t(label), icon: <Icon size={14} aria-hidden="true" />,
      testId: value !== view ? "memory-inspect-view-toggle" : undefined,
      data: value !== view ? { "data-memory-inspect-view": view } : undefined,
    }))} />;
}

interface Props {
  api: ApiConfig;
  onClose: () => void;
  initialState?: MemoryInitialState;
  onFocusTab?: (tabId: string) => void;
  config?: AppConfig;
  onConfigUpdate?: (config: AppConfig) => Promise<void>;
  onOpenAgentsSettings: () => void;
  visible?: boolean;
}

function MemoryPanelContent({ api, onClose, initialState, config, onConfigUpdate, onOpenAgentsSettings, visible = true }: Props) {
  const [detailOpen, setDetailOpen] = useState(false);
  const touchUi = useTouchOptimizedUi();
  const [activeTab, setActiveTab] = useState<MemoryTab>(normalizeTab(initialState?.activeTab));
  const [inspectView, setInspectView] = useState<"graph" | "list">("graph");
  const {
    nodes,
    updateNode,
    removeNode,
  } = useGraphData(api, visible);
  const snapshot = useSnapshotGraph(api, visible);
  const graphVisible = visible && activeTab === "inspect" && inspectView === "graph";
  const refreshSnapshot = snapshot.refresh;
  const graphWasVisible = useRef(graphVisible);
  useEffect(() => {
    // Mount already fetches fresh; only a return to the graph needs another pull.
    if (graphVisible && !graphWasVisible.current) void refreshSnapshot();
    graphWasVisible.current = graphVisible;
  }, [graphVisible, refreshSnapshot]);
  const { pulses } = useActivityPulses(api, graphVisible);
  const [selectedId, setSelectedId] = useState<string | null>(
    initialState?.selectedId ?? null,
  );

  useEffect(() => {
    if (!initialState) return;
    setSelectedId(initialState.selectedId ?? null);
    if (initialState.activeTab) setActiveTab(normalizeTab(initialState.activeTab));
    if (initialState.inspectView) setInspectView(initialState.inspectView);
  }, [initialState]);

  const configPropRef = useRef(config);
  configPropRef.current = config;
  const latestConfigRef = useRef(config);
  const inFlightConfigWritesRef = useRef(0);
  useEffect(() => {
    if (inFlightConfigWritesRef.current === 0) {
      latestConfigRef.current = config;
    }
  }, [config]);

  const handleMemoryConfigUpdate = useCallback(
    <K extends keyof AppConfig>(section: K, patch: Partial<AppConfig[K]>) => {
      if (!onConfigUpdate) return;
      const base = latestConfigRef.current ?? configPropRef.current;
      if (!base) return;
      const next = { ...base, [section]: Object.assign({}, base[section], patch) };
      latestConfigRef.current = next;
      inFlightConfigWritesRef.current += 1;
      onConfigUpdate(next)
        .catch(() => {
          if (inFlightConfigWritesRef.current === 1) {
            latestConfigRef.current = configPropRef.current;
          }
        })
        .finally(() => {
          inFlightConfigWritesRef.current = Math.max(0, inFlightConfigWritesRef.current - 1);
        });
    },
    [onConfigUpdate],
  );

  const [memStats, setMemStats] = useState<MemStats | null>(null);
  const [statsFailed, setStatsFailed] = useState(false);

  useEffect(() => {
    if (!visible) return;
    let active = true;
    setStatsFailed(false);
    const load = () => fetchStats(api).then((s) => { if (active) setMemStats(s); }).catch(() => { if (active) setStatsFailed(true); });
    load();
    let unlisten: (() => void) | null = null;
    listen<{ op: string }>("mem-activity", (ev) => {
      if (!active) return;
      if (ev.payload?.op === "write" || ev.payload?.op === "delete") load();
    }).then((fn) => {
      if (!active) { fn(); return; }
      unlisten = fn;
    }).catch(() => {});
    return () => { active = false; if (unlisten) unlisten(); };
  }, [api.host, api.port, api.token, visible]);

  const fitRef = useRef<() => void>(() => {});
  const recenterRef = useRef<() => void>(() => {});
  const registerFit = useCallback((fn: () => void) => { fitRef.current = fn; }, []);
  const registerRecenter = useCallback((fn: () => void) => { recenterRef.current = fn; }, []);

  const handleNavigateToItem = useCallback((id: string) => {
    setActiveTab("inspect");
    setInspectView("list");
    setSelectedId(id);
  }, []);

  const handleViewInGraph = useCallback((id: string) => {
    setActiveTab("inspect");
    setInspectView("graph");
    setSelectedId(id);
  }, []);

  useEffect(() => {
    if (!visible) return;
    const handler = (e: KeyboardEvent) => {
      const inField =
        e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
      if (detailOpen) return;
      if (e.key === "Escape") {
        if (inField) return;
        e.preventDefault();
        onClose();
        return;
      }
      if (inField) return;
      if (e.key === "1") { e.preventDefault(); setActiveTab("dreams"); }
      else if (e.key === "2") { e.preventDefault(); setActiveTab("inspect"); }
      else if (e.key === "3") { e.preventDefault(); setActiveTab("activity"); }
      else if (e.key === "4") { e.preventDefault(); setActiveTab("settings"); }
      else if (e.key === "f" || e.key === "F") { if (activeTab === "inspect" && inspectView === "graph") { e.preventDefault(); fitRef.current(); } }
      else if (e.key === "0") { if (activeTab === "inspect" && inspectView === "graph") { e.preventDefault(); recenterRef.current(); } }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [visible, onClose, activeTab, inspectView, detailOpen]);

  const snapshotError =
    snapshot.error ??
    (snapshot.status === "unavailable" ? t("Memory snapshot is unavailable.") : null);
  const showSnapshotEmpty =
    snapshot.status === "ready" && snapshot.index != null && snapshot.index.byId.size === 0;
  const graphViewToggle = <InspectViewToggle view="graph" onChange={setInspectView} />;

  return (
    <div
      className="absolute inset-0 flex flex-col bg-[var(--ct-bg)] pt-[var(--ct-safe-top,0px)] pb-[var(--ct-safe-bottom,0px)]"
      data-testid="memory-panel"
      data-memory-active-tab={activeTab}
    >
        <div
          className={`memory-panel-header ${detailOpen ? "max-sm:!hidden" : ""}`}
        >
          <h1>Memory</h1>
          <span className="memory-panel-stats" data-testid="memory-stats-summary">
            {memStats
              ? memoryStatsSummary(memStats.total_entities + memStats.total_items, memStats.total_relations, memStats.total_vectors)
              : statsFailed ? t("Stats unavailable")
              : <DeferredLoader state="present" aria-busy="true"><BusyState inline label={t("Loading memory stats")} phase="work" /></DeferredLoader>}
          </span>

          <div className="memory-panel-tabs" inert={detailOpen || undefined}>
            <Segmented value={activeTab} options={TABS.map((item) => ({ ...item, label: item.value === "dreams" ? t(item.label, undefined, "tab") : t(item.label) }))} onChange={setActiveTab}
              height={touchUi ? 36 : 32} className="max-sm:w-full" aria-label={t("Memory sections")} />
          </div>
        </div>
      {/* Tab content */}
      <div className="@container/memory relative flex-1 min-h-0">
        {activeTab === "dreams" && <MemoryDreamsTab api={api} onViewInGraph={handleViewInGraph} />}
        {activeTab === "inspect" && inspectView === "list" && (
          <MemoryListTab
            api={api}
            nodes={nodes}
            selectedId={selectedId}
            onSelectItem={setSelectedId}
            onDetailOpenChange={setDetailOpen}
            onViewInGraph={handleViewInGraph}
            viewToggle={<InspectViewToggle view="list" onChange={setInspectView} />}
            updateNode={updateNode}
            removeNode={removeNode}
          />
        )}
        {activeTab === "inspect" && inspectView === "graph" &&
          snapshot.status === "loading" && !snapshot.index && (
          <Loader variant="overlay" data-testid="memory-graph-loading" label={t("Loading memory graph")} />
        )}
        {activeTab === "inspect" && inspectView === "graph" && snapshotError && (
          <div data-testid="memory-graph-error"><InlineErrorNotice error={snapshotError} operation={t("loading memory")} blocking /></div>
        )}
        {activeTab === "inspect" && inspectView === "graph" && showSnapshotEmpty && (
          <div className="absolute inset-0 flex items-center justify-center">
            <span className={UI_TEXT.meta} data-testid="memory-graph-empty">No memory graph data yet.</span>
          </div>
        )}
        {snapshot.index && !showSnapshotEmpty && (
          <div
            className={
              activeTab === "inspect" && inspectView === "graph"
                ? "absolute inset-0"
                : "absolute inset-0 invisible pointer-events-none"
            }
            aria-hidden={!(activeTab === "inspect" && inspectView === "graph")}
            data-testid="memory-graph-view"
          >
            <MemorySnapshotCanvas
              api={api}
              index={snapshot.index}
              metadataNodes={nodes}
              epoch={snapshot.epoch}
              pulses={pulses}
              visible={graphVisible}
              onRefresh={() => void snapshot.refresh()}
              toolbarView={memoryListControlsVisible(detailOpen) ? graphViewToggle : undefined}
              registerFit={registerFit}
              registerRecenter={registerRecenter}
              selectedIdOverride={selectedId}
              onSelectedIdChange={setSelectedId}
            />
          </div>
        )}
        {activeTab === "inspect" && inspectView === "graph" && (!snapshot.index || showSnapshotEmpty) && memoryListControlsVisible(detailOpen) && <CanvasToolbar label={t("Memory graph controls")} onRefresh={() => void snapshot.refresh()} refreshTestId="memory-graph-refresh" view={graphViewToggle} />}
        {activeTab === "activity" && (
          <MemoryActivityTab
            api={api}
            config={config}
            nodes={nodes}
            onNavigateToItem={handleNavigateToItem}
            visible={visible}
          />
        )}
        {activeTab === "settings" && config && onConfigUpdate && (
          <div className="absolute inset-0 overflow-y-auto px-4 py-4 sm:p-6">
            <MemorySettingsTab
              config={config}
              onOpenAgentsSettings={onOpenAgentsSettings}
              onUpdate={handleMemoryConfigUpdate}
            />
          </div>
        )}
      </div>
    </div>
  );
}

export function MemoryPanel(props: Props) {
  return <MemoryFriendsProvider><MemoryPanelContent {...props} /></MemoryFriendsProvider>;
}
