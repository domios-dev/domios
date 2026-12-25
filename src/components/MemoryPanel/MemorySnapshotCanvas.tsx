import { MemoryProvenance } from "./MemoryProvenance";
import { useProvenanceRings } from "./useProvenanceRings";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CanvasToolbar } from "@codeterm/chat-ui/CanvasToolbar";
import Sigma from "sigma";
import Graph from "graphology";
import { pathCurved } from "sigma/rendering";
import type { ApiConfig } from "../../lib/types";
import { MemoryNodeDetail } from "./MemoryNodeDetail";
import { colorForKind, KIND_COLORS, memoryKindLabel } from "./nodeKind";
import { clearPinnedPosition, fetchGraphEdges, fetchLabels, setPinnedPosition } from "./memoryApi";
import {
  readMemoryGraphPalette,
  type MemoryGraphPalette,
} from "./memoryGraphTheme";
import type { MemEdge, MemNode } from "./types";
import type { Pulse } from "./useActivityPulses";
import type { NodeIndex } from "./snapshotLogic";
import {
  EDGE_DETAIL_RATIO,
  edgeCandidates,
  inViewport,
  isZoomedOut,
  labelCandidates,
  overviewNodes,
  SMALL_GRAPH_THRESHOLD,
  type Bounds,
} from "./snapshotLogic";
import type { SnapshotEdge, SnapshotNode } from "./snapshotTypes";
import { fitFramedNodes, hasDragged } from "./memoryGraphInteraction";
import { SettledEdgeUpdates } from "./memoryEdgePolicy";
import { applyRealEdges, applyEgoEdges, settleMemoryEdges, synchronizeMemoryEgo } from "./memoryGraphEdges";
import { t } from "../../i18n";

interface Props {
  api: ApiConfig;
  index: NodeIndex;
  metadataNodes?: Map<string, MemNode>;
  pulses: Map<string, Pulse>;
  registerFit: (fn: () => void) => void;
  registerRecenter: (fn: () => void) => void;
  epoch?: number;
  onRefresh?: () => void;
  toolbarView?: ReactNode;
  selectedIdOverride?: string | null;
  onSelectedIdChange?: (id: string | null) => void;
  visible?: boolean;
}

const SELECTION_COLOR = "#c9d1d9";
const CLUSTER_COLOR = "#5b6472";
const GHOST_COLOR = "rgba(91,100,114,0.08)";
const LOD_DEBOUNCE_MS = 120;

function nodeSize(importance: number): number {
  return Math.max(3, Math.min(8, 2.5 + importance * 0.6));
}

function clusterSize(size: number): number {
  return Math.max(6, Math.min(40, 6 + Math.sqrt(size) * 2));
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

function clusterNodeKey(id: number): string {
  return `__cluster_${id}`;
}

export function MemorySnapshotCanvas({
  api,
  index,
  metadataNodes,
  pulses,
  registerFit,
  registerRecenter,
  epoch,
  onRefresh,
  toolbarView,
  selectedIdOverride,
  onSelectedIdChange,
  visible = true,
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const sigmaRef = useRef<Sigma | null>(null);
  const graphRef = useRef<Graph | null>(null);
  const savedCameraRef = useRef<{ x: number; y: number; ratio: number; angle: number } | null>(null);
  const [sigmaEpoch, setSigmaEpoch] = useState(0);
  const draggingRef = useRef<{ id: string; start: { x: number; y: number }; moved: boolean } | null>(null);
  const indexRef = useRef<NodeIndex>(index);
  indexRef.current = index;

  // Lazy caches: titles, real edges per node, and which nodes we already asked for.
  const labelsRef = useRef<Map<string, string>>(new Map());
  const fetchedLabelsRef = useRef<Set<string>>(new Set());
  const edgesByNodeRef = useRef<Map<string, SnapshotEdge[]>>(new Map());
  const fetchedEdgesRef = useRef<Set<string>>(new Set());
  const edgeUpdatesRef = useRef(new SettledEdgeUpdates());
  const extraEgoNodesRef = useRef(new Set<string>());
  const paletteRef = useRef<MemoryGraphPalette | null>(null);
  const [labelTick, setLabelTick] = useState(0);
  const [egoEdges, setEgoEdges] = useState<SnapshotEdge[]>([]);
  // Selected node + its 1-hop neighborhood; everything else renders ghosted.
  const egoSetRef = useRef<Set<string> | null>(null);

  const [selectedIdInternal, setSelectedIdInternal] = useState<string | null>(null);
  const selectedId =
    selectedIdOverride !== undefined ? selectedIdOverride : selectedIdInternal;
  const setSelectedId = useCallback(
    (id: string | null) => {
      setSelectedIdInternal(id);
      onSelectedIdChange?.(id);
    },
    [onSelectedIdChange],
  );
  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selectedId ?? null;
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const hoveredIdRef = useRef<string | null>(null);
  hoveredIdRef.current = hoveredId;

  const handlersRef = useRef({ setSelectedId });
  handlersRef.current = { setSelectedId };

  const [pinOverrides, setPinOverrides] = useState<Map<string, boolean>>(new Map());
  const [chipStyle, setChipStyle] = useState<{
    x: number;
    y: number;
    label: string;
    sub: string;
  } | null>(null);

  const synchronizeEdges = useCallback(() => {
    edgeUpdatesRef.current.update(() => {
      const graph = graphRef.current, sigma = sigmaRef.current, palette = paletteRef.current;
      if (!graph || !sigma || !palette) return;
      const active = selectedIdRef.current ?? hoveredIdRef.current;
      const needed = new Set((active ? edgesByNodeRef.current.get(active) ?? [] : []).flatMap(edge => [edge.from, edge.to]));
      for (const id of extraEgoNodesRef.current) {
        if (needed.has(id)) continue;
        if (graph.hasNode(id)) graph.dropNode(id);
        extraEgoNodesRef.current.delete(id);
      }
      for (const id of needed) {
        const node = indexRef.current.byId.get(id);
        if (!node || graph.hasNode(id)) continue;
        if (graph.order && !sigma.getCustomBBox()) sigma.setCustomBBox(sigma.getBBox());
        addItemNode(graph, node, labelsRef.current.get(id) ?? "");
        extraEgoNodesRef.current.add(id);
      }
      synchronizeMemoryEgo(graph, edgesByNodeRef.current, palette, selectedIdRef.current, hoveredIdRef.current);
      sigma.refresh();
    });
  }, []);

  useEffect(() => { synchronizeEdges(); }, [selectedId, hoveredId, synchronizeEdges]);

  // Sigma init — same options as the legacy canvas.
  useEffect(() => {
    if (!visible || !containerRef.current) return;
    edgeUpdatesRef.current = new SettledEdgeUpdates();
    paletteRef.current = readMemoryGraphPalette();
    const graph = new Graph({ multi: true });
    graphRef.current = graph;
    const palette = paletteRef.current;

    const sigma = new Sigma(graph, containerRef.current, {
      settings: {
        enableNodeDrag: false,
        minEdgeThickness: 0.6,
        renderLabels: true,
        renderEdgeLabels: false,
        labelDensity: 0.6,
        labelGridCellSize: 80,
        labelRenderedSizeThreshold: 5,
        minCameraRatio: 0.05,
        maxCameraRatio: 20,
      },
      primitives: { edges: { paths: [{ ...pathCurved(), spread: undefined }], variables: { curvature: { type: "number", default: 0.15 } } } },
      styles: {
        nodes: {
          x: { attribute: "x" },
          y: { attribute: "y" },
          size: { attribute: "size" },
          color: { attribute: "color" },
          label: { attribute: "label" },
          labelColor: palette.labelColor,
          labelSize: 11,
        },
        edges: {
          path: "curved",
          curvature: { attribute: "curvature", defaultValue: 0.15 },
          size: { attribute: "size" },
          color: { attribute: "color" },
          visibility: { attribute: "visibility", defaultValue: "visible" },
          zIndex: { attribute: "zIndex", defaultValue: 0 },
        },
      },
      nodeReducer: (node, data, attrs) => {
        const isActive =
          selectedIdRef.current === node || hoveredIdRef.current === node;
        if (isActive) {
          return {
            ...data,
            color: SELECTION_COLOR,
            size: (data.size as number) + 1,
            label: "",
            zIndex: 1,
          };
        }
        const ego = egoSetRef.current;
        if (ego && !ego.has(node)) {
          return { ...data, color: GHOST_COLOR, label: "", zIndex: 0 };
        }
        const label = (data.label as string) ?? "";
        if (ego) {
          // 1-hop neighbor: full color, show its title when we have it.
          return { ...data, label: labelsRef.current.get(node) ?? label, zIndex: 1 };
        }
        // Cluster aggregates keep their label; item labels appear only when fetched.
        return { ...data, label: attrs.isCluster ? label : "" };
      },
    });
    sigmaRef.current = sigma;
    if (savedCameraRef.current) {
      sigma.getCamera().setState(savedCameraRef.current);
    }
    setSigmaEpoch((value) => value + 1);

    sigma.on("clickNode", ({ node }) => {
      if (node.startsWith("__cluster_")) {
        // Zoom into the cluster centroid.
        const position = sigma.getNodeDisplayData(node);
        if (!position) return;
        sigma.getCamera().animate(
          { x: position.x, y: position.y, ratio: 0.4 },
          { duration: 350 },
        );
        return;
      }
      handlersRef.current.setSelectedId(node);
    });
    sigma.on("clickStage", () => handlersRef.current.setSelectedId(null));
    sigma.on("enterNode", ({ node }) => {
      if (!node.startsWith("__cluster_")) setHoveredId(node);
    });
    sigma.on("leaveNode", () => setHoveredId(null));

    sigma.on("downNode", ({ node, event }) => {
      if (node.startsWith("__cluster_")) return;
      draggingRef.current = { id: node, start: { x: event.x, y: event.y }, moved: false };
      event.preventSigmaDefault();
    });

    sigma.on("moveBody", ({ event }) => {
      const drag = draggingRef.current;
      if (!drag) return;
      event.preventSigmaDefault();
      event.original.preventDefault();
      event.original.stopPropagation();
      if (!drag.moved && !hasDragged(drag.start, event)) return;
      drag.moved = true;
      if (!sigma.getCustomBBox()) sigma.setCustomBBox(sigma.getBBox());
      const pos = sigma.viewportToGraph(event);
      graph.setNodeAttribute(drag.id, "x", pos.x);
      graph.setNodeAttribute(drag.id, "y", pos.y);
    });

    const handleUp = () => {
      const drag = draggingRef.current;
      draggingRef.current = null;
      if (!drag?.moved) return;
      const id = drag.id;
      const attrs = graph.getNodeAttributes(id);
      // Persist drag as a pin (graph y is screen-down; store math-up).
      setPinnedPosition(api, id, attrs.x as number, -(attrs.y as number))
        .then(() => setPinOverrides(previous => new Map(previous).set(id, true)))
        .catch(() => {});
    };
    sigma.on("upNode", handleUp);
    sigma.on("upStage", handleUp);

    return () => {
      savedCameraRef.current = sigma.getCamera().getState();
      sigma.kill();
      sigmaRef.current = null;
      graphRef.current = null;
      setSigmaEpoch((value) => value + 1);
    };
  }, [api.host, api.port, api.token, visible]);

  const provenanceCanvasRef = useProvenanceRings(sigmaRef, metadataNodes, sigmaEpoch);

  const adapterNodes = useMemo(() => buildAdapterMap(index, labelsRef.current, metadataNodes, pinOverrides), [index, labelTick, metadataNodes, pinOverrides]);

  const settleEdges = useCallback((cluster: boolean) => {
    const graph = graphRef.current, sigma = sigmaRef.current, palette = paletteRef.current;
    if (!graph || !sigma || !palette) return;
    sigma.refresh();
    settleMemoryEdges(graph, edgesByNodeRef.current, palette, {
      ratio: sigma.getCamera().ratio,
      ...sigma.getDimensions(),
      project: point => sigma.graphToViewport(point),
    }, cluster);
    synchronizeEdges();
  }, [synchronizeEdges]);

  const rebuildGraph = useCallback(() => {
    edgeUpdatesRef.current.update(() => {
      const graph = graphRef.current;
      const sigma = sigmaRef.current;
      if (!graph || !sigma) return;
      paletteRef.current = readMemoryGraphPalette();
      const palette = paletteRef.current;
      const idx = indexRef.current;
      const ratio = sigma.getCamera().ratio;
      const zoomedOut = isZoomedOut(ratio, idx.byId.size);
      const hadExtent = graph.order > 0;

      graph.clear();
      extraEgoNodesRef.current.clear();

      if (zoomedOut) {
        buildClusterView(graph, idx, palette);
        settleEdges(true);
        return;
      }
      // and on the first build, when viewportToGraph has nothing to map against.
      const small = idx.byId.size <= SMALL_GRAPH_THRESHOLD;
      const bounds = small || !hadExtent ? null : viewportBounds(sigma);
      buildDetailView(graph, idx, bounds, labelsRef.current);
      // Mass edges only when zoomed in deep — the overview stays a clean map;
      // the selected node's ego edges are always visible.
      const showEdges = ratio <= EDGE_DETAIL_RATIO;
      settleEdges(false);
      void fetchViewportData(api, idx, bounds ?? viewportBounds(sigma), showEdges);
    });
  }, [api.host, api.port, api.token, settleEdges]);

  // Lazy fetch for the viewport: labels + edges, dedupe, cache, max 500/req.
  const fetchViewportData = useCallback(
    async (a: ApiConfig, idx: NodeIndex, bounds: Bounds, wantEdges: boolean) => {
      const nodes = [...idx.byId.values()];
      const labelIds = labelCandidates(nodes, bounds, fetchedLabelsRef.current);
      const edgeIds = wantEdges ? edgeCandidates(nodes, bounds, fetchedEdgesRef.current) : [];
      if (labelIds.length) {
        for (const id of labelIds) fetchedLabelsRef.current.add(id);
        try {
          const rows = await fetchLabels(a, labelIds);
          for (const r of rows) labelsRef.current.set(r.id, r.title);
          if (rows.length) {
            setLabelTick((t) => t + 1);
            applyLabels(graphRef.current, rows);
            sigmaRef.current?.refresh({ skipIndexation: true });
          }
        } catch {
          /* retry on next LOD pass */
        }
      }
      if (edgeIds.length) {
        for (const id of edgeIds) fetchedEdgesRef.current.add(id);
        try {
          const rows = await fetchGraphEdges(a, edgeIds);
          mergeEdges(edgesByNodeRef.current, rows);
          edgeUpdatesRef.current.update(() => {
            const sigma = sigmaRef.current;
            if (sigma) settleEdges(isZoomedOut(sigma.getCamera().ratio, idx.byId.size));
          });
        } catch {
          /* retry on next LOD pass */
        }
      }
    },
    [settleEdges],
  );

  // A full snapshot can change any node's edges or title; drop the lazy caches before rebuilding.
  const cacheEpochRef = useRef(epoch);
  useEffect(() => {
    if (cacheEpochRef.current !== epoch) {
      cacheEpochRef.current = epoch;
      labelsRef.current.clear();
      fetchedLabelsRef.current.clear();
      edgesByNodeRef.current.clear();
      fetchedEdgesRef.current.clear();
    }
    rebuildGraph();
  }, [index, epoch, rebuildGraph, sigmaEpoch]);

  // Rebuild on camera move (LOD swap), debounced.
  useEffect(() => {
    const sigma = sigmaRef.current;
    if (!sigma) return;
    let timer: number | null = null;
    const onMove = () => {
      edgeUpdatesRef.current.beginGesture();
      if (timer != null) window.clearTimeout(timer);
      timer = window.setTimeout(() => edgeUpdatesRef.current.settle(rebuildGraph), LOD_DEBOUNCE_MS);
    };
    sigma.getCamera().on("updated", onMove);
    return () => {
      sigma.getCamera().off("updated", onMove);
      if (timer != null) window.clearTimeout(timer);
    };
  }, [rebuildGraph, sigmaEpoch]);

  useEffect(() => {
    if (!visible) return;
    const observer = new MutationObserver(rebuildGraph);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["style", "data-ct-theme"] });
    return () => observer.disconnect();
  }, [rebuildGraph, visible]);

  // Selection + its 1-hop neighborhood; everything outside renders ghosted.
  useEffect(() => {
    if (!selectedId) {
      egoSetRef.current = null;
    } else {
      const set = new Set<string>([selectedId]);
      for (const e of egoEdges) {
        set.add(e.from);
        set.add(e.to);
      }
      egoSetRef.current = set;
    }
    sigmaRef.current?.refresh({ skipIndexation: true });
  }, [selectedId, egoEdges]);

  // Selected node → always fetch + show its ego edges.
  useEffect(() => {
    if (!selectedId) {
      setEgoEdges([]);
      return;
    }
    let active = true;
    fetchGraphEdges(api, [selectedId])
      .then((rows) => {
        if (!active) return;
        setEgoEdges(rows);
        mergeEdges(edgesByNodeRef.current, rows);
        synchronizeEdges();
      })
      .catch(() => {});
    // Fetch the selected node's own label if missing.
    if (!labelsRef.current.has(selectedId)) {
      fetchLabels(api, [selectedId])
        .then((rows) => {
          if (!active || !rows.length) return;
          for (const r of rows) labelsRef.current.set(r.id, r.title);
          setLabelTick((t) => t + 1);
        })
        .catch(() => {});
    }
    return () => { active = false; };
  }, [selectedId, api.host, api.port, api.token, synchronizeEdges]);

  useEffect(() => {
    if (selectedId || !hoveredId || fetchedEdgesRef.current.has(hoveredId)) return;
    let active = true;
    fetchGraphEdges(api, [hoveredId]).then(rows => {
      if (!active) return;
      fetchedEdgesRef.current.add(hoveredId);
      mergeEdges(edgesByNodeRef.current, rows);
      synchronizeEdges();
    }).catch(() => {});
    return () => { active = false; };
  }, [selectedId, hoveredId, api.host, api.port, api.token, synchronizeEdges]);

  // Pulse animation — same as legacy canvas.
  useEffect(() => {
    const graph = graphRef.current;
    if (!graph) return;
    const timers: number[] = [];
    for (const [id, pulse] of pulses) {
      if (!graph.hasNode(id)) continue;
      const n = indexRef.current.byId.get(id);
      if (!n) continue;
      const base = nodeSize(n.importance);
      graph.mergeNodeAttributes(id, { color: pulse.color, size: base + 1.5 });
      timers.push(
        window.setTimeout(() => {
          const g = graphRef.current;
          if (!g?.hasNode(id)) return;
          g.mergeNodeAttributes(id, { color: colorForKind(n.kind), size: base });
        }, 500),
      );
    }
    return () => {
      for (const t of timers) window.clearTimeout(t);
    };
  }, [pulses]);

  // Active-node chip overlay.
  useEffect(() => {
    const sigma = sigmaRef.current;
    if (!sigma) return;
    const onAfter = () => {
      const activeId = selectedIdRef.current ?? hoveredIdRef.current;
      if (!activeId) {
        setChipStyle((prev) => (prev == null ? prev : null));
        return;
      }
      const n = indexRef.current.byId.get(activeId);
      const graph = graphRef.current;
      if (!n || !graph?.hasNode(activeId)) return;
      const attrs = graph.getNodeAttributes(activeId);
      const viewport = sigma.graphToViewport({ x: attrs.x as number, y: attrs.y as number });
      const title = metadataNodes?.get(activeId)?.title ?? labelsRef.current.get(activeId) ?? activeId;
      setChipStyle((prev) => {
        const next = {
          x: viewport.x,
          y: viewport.y,
          label: truncate(title, 60),
          sub: [memoryKindLabel(n.kind), (pinOverrides.get(activeId) ?? n.pinned) ? t("Position fixed") : null].filter(Boolean).join(" · "),
        };
        if (
          prev &&
          Math.abs(prev.x - next.x) < 0.5 &&
          Math.abs(prev.y - next.y) < 0.5 &&
          prev.label === next.label &&
          prev.sub === next.sub
        ) {
          return prev;
        }
        return next;
      });
    };
    sigma.on("afterRender", onAfter);
    onAfter();
    return () => { sigma.off("afterRender", onAfter); };
  }, [selectedId, hoveredId, labelTick, metadataNodes, pinOverrides, sigmaEpoch]);

  const doFit = useCallback(() => {
    const sigma = sigmaRef.current;
    const graph = graphRef.current;
    if (!sigma || !graph || !indexRef.current.byId.size) return;
    graph.clear();
    buildDetailView(graph, indexRef.current, null, labelsRef.current);
    const palette = paletteRef.current ?? readMemoryGraphPalette();
    if (sigma.getCamera().ratio <= EDGE_DETAIL_RATIO) applyRealEdges(graph, edgesByNodeRef.current, palette);
    applyEgoEdges(graph, selectedIdRef.current, edgesByNodeRef.current, palette);
    sigma.setCustomBBox(null);
    sigma.refresh();
    const points: { x: number; y: number }[] = [];
    graph.forEachNode(id => {
      const data = sigma.getNodeDisplayData(id);
      if (data) points.push(data);
    });
    const { width, height } = sigma.getDimensions();
    const padding = Math.min(sigma.getStagePadding(), Math.min(width, height) / 4);
    const neutral = { cameraState: { x: 0.5, y: 0.5, ratio: 1, angle: 0 } };
    const frame = fitFramedNodes(points,
      sigma.viewportToFramedGraph({ x: padding, y: padding }, neutral),
      sigma.viewportToFramedGraph({ x: width - padding, y: height - padding }, neutral));
    if (frame) void sigma.getCamera().animate(frame, { duration: 300 });
  }, []);
  useEffect(() => {
    registerFit(doFit);
    registerRecenter(doFit);
  }, [registerFit, registerRecenter, doFit]);

  const activeAuthor = metadataNodes?.get(selectedId ?? hoveredId ?? "")?.author;
  const selectedNode = selectedId ? adapterNodes.get(selectedId) ?? null : null;
  const detailEdges: MemEdge[] = useMemo(
    () =>
      egoEdges.map((e) => ({
        from: e.from,
        to: e.to,
        rel: e.rel,
        confidence: e.confidence,
        valid_from: null,
        valid_to: null,
      })),
    [egoEdges],
  );

  const handleUnpinPosition = useCallback(async (id: string) => {
    await clearPinnedPosition(api, id);
    setPinOverrides(previous => new Map(previous).set(id, false));
    onRefresh?.();
  }, [api.host, api.port, api.token, onRefresh]);

  const handleDelete = useCallback(
    (id: string) => {
      graphRef.current?.dropNode(id);
      setSelectedId(null);
    },
    [setSelectedId],
  );

  return (
    <div className="absolute inset-0 overflow-hidden bg-[var(--ct-bg)]">
      <div ref={containerRef} className="absolute inset-0" />
      <canvas ref={provenanceCanvasRef} aria-hidden="true" className="absolute inset-0 w-full h-full pointer-events-none" />
      <CanvasToolbar label={t("Memory graph controls")} view={toolbarView} onFit={doFit} onZoomOut={() => { void sigmaRef.current?.getCamera().zoomOut(); }} onZoomIn={() => { void sigmaRef.current?.getCamera().zoomIn(); }} onRefresh={onRefresh} refreshTestId="memory-graph-refresh" />

      {chipStyle && (
        <div
          className="absolute pointer-events-none select-none px-2 py-1 rounded-md max-w-[280px]"
          style={{
            left: chipStyle.x,
            top: chipStyle.y,
            transform: "translate(12px, -50%)",
            background: "var(--ct-surface)",
            color: "var(--ct-fg)",
            border: "1px solid var(--ct-border)",
            boxShadow: "0 1px 2px rgba(0,0,0,0.3)",
          }}
        >
          <div className="text-[11px] font-medium leading-tight break-words">
            {chipStyle.label}
          </div>
          <div className="text-xs opacity-70 leading-tight mt-0.5">{chipStyle.sub}</div>
          <MemoryProvenance author={activeAuthor} compact />
        </div>
      )}

      {selectedNode && (
        <MemoryNodeDetail
          api={api}
          node={selectedNode}
          onUpdate={() => {}}
          onDelete={handleDelete}
          edges={detailEdges}
          nodes={adapterNodes}
          onSelectNode={setSelectedId}
          onUnpinPosition={handleUnpinPosition}
        />
      )}

      <div className="absolute bottom-3 left-3 right-3 max-w-[520px] flex flex-wrap gap-x-3 gap-y-1 text-[10px] text-[var(--ct-muted-fg)] pointer-events-none opacity-55 leading-[1.4]">
        {Object.entries(KIND_COLORS).map(([kind, color]) => (
          <span key={kind} className="flex items-center gap-1 whitespace-nowrap">
            <span
              className="w-1.5 h-1.5 rounded-full inline-block shrink-0"
              style={{ background: color }}
            />
            {memoryKindLabel(kind)}
          </span>
        ))}
      </div>
    </div>
  );
}

function buildAdapterMap(index: NodeIndex, labels: Map<string, string>, metadataNodes?: Map<string, MemNode>, pinOverrides = new Map<string, boolean>()): Map<string, MemNode> {
  const out = new Map<string, MemNode>();
  for (const [id, n] of index.byId) {
    out.set(id, {
      id,
      kind: n.kind,
      title: labels.get(id) ?? id,
      summary: null,
      area: null,
      importance: n.importance,
      tags: null,
      has_vector: n.has_vector,
      has_body: true,
      ...metadataNodes?.get(id),
      pinned: pinOverrides.get(id) ?? n.pinned,
    });
  }
  return out;
}

function viewportBounds(sigma: Sigma): Bounds {
  const { width, height } = sigma.getDimensions();
  const tl = sigma.viewportToGraph({ x: 0, y: 0 });
  const br = sigma.viewportToGraph({ x: width, y: height });
  return {
    minX: Math.min(tl.x, br.x),
    maxX: Math.max(tl.x, br.x),
    minY: Math.min(-tl.y, -br.y),
    maxY: Math.max(-tl.y, -br.y),
  };
}

function addItemNode(graph: Graph, n: SnapshotNode, label: string) {
  graph.addNode(n.id, {
    x: n.x,
    y: -n.y,
    size: nodeSize(n.importance),
    color: colorForKind(n.kind),
    label,
    isCluster: false,
  });
}

function buildClusterView(graph: Graph, idx: NodeIndex, palette: MemoryGraphPalette) {
  for (const c of idx.clusters) {
    graph.addNode(clusterNodeKey(c.id), {
      x: c.x,
      y: -c.y,
      size: clusterSize(c.size),
      color: CLUSTER_COLOR,
      label: `${c.size}`,
      isCluster: true,
    });
  }
  for (const n of overviewNodes([...idx.byId.values()])) {
    if (!graph.hasNode(n.id)) addItemNode(graph, n, "");
  }
  for (const e of idx.clusterEdges) {
    const from = clusterNodeKey(e.from);
    const to = clusterNodeKey(e.to);
    if (!graph.hasNode(from) || !graph.hasNode(to)) continue;
    const key = `c${e.from}-${e.to}`;
    if (graph.hasEdge(key)) continue;
    try {
      graph.addEdgeWithKey(key, from, to, {
        size: 0.6,
        curvature: 0.15,
        color: palette.edgeColor(0.08),
      });
    } catch {
      /* dup */
    }
  }
}

function buildDetailView(
  graph: Graph,
  idx: NodeIndex,
  bounds: Bounds | null,
  labels: Map<string, string>,
) {
  for (const n of idx.byId.values()) {
    if (!inViewport(n, bounds)) continue;
    addItemNode(graph, n, labels.get(n.id) ?? "");
  }
}

function applyLabels(graph: Graph | null, rows: { id: string; title: string }[]) {
  if (!graph) return;
  for (const r of rows) {
    if (graph.hasNode(r.id)) graph.setNodeAttribute(r.id, "label", r.title);
  }
}

function mergeEdges(store: Map<string, SnapshotEdge[]>, rows: SnapshotEdge[]) {
  for (const e of rows) {
    for (const end of [e.from, e.to]) {
      const list = store.get(end) ?? [];
      if (!list.some((x) => x.from === e.from && x.to === e.to && x.rel === e.rel)) {
        list.push(e);
        store.set(end, list);
      }
    }
  }
}
