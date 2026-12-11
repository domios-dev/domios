import { isDockZone, type DockZone } from "./dockZoneModel";
import { isStickyEdgeAnchor, type FloatingSurfaceRect, type StickyEdgeAnchor } from "./surfaceWindowGeometry";
import type { SplitEdge } from "./splitTreeModel";

export const MAX_PLACEMENTS_PER_WORKSPACE = 32;

/** Where a closed surface sat. Anchors are surface identities, which survive new instance ids. */
export type LastPlacement =
  | { kind: "split"; anchors: string[]; edge: SplitEdge; share: number }
  | { kind: "dock"; zone: DockZone; index: number }
  | { kind: "floating"; rect: FloatingSurfaceRect; edgeAnchor: StickyEdgeAnchor | null };

export interface PlacementMemory {
  /** Surface key to stable identity, for surfaces that currently have a window entry. */
  identities: Record<string, string>;
  /** Workspace slot to identity to last placement. */
  records: Record<string, Record<string, LastPlacement>>;
}

export function emptyPlacementMemory(): PlacementMemory {
  return { identities: {}, records: {} };
}

export function hasPlacementMemory(memory: PlacementMemory | undefined): memory is PlacementMemory {
  return Boolean(memory && (Object.keys(memory.identities).length > 0 || Object.keys(memory.records).length > 0));
}

const EDGES = new Set<string>(["left", "right", "top", "bottom"]);
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function parsePlacement(raw: unknown): LastPlacement | null {
  const item = asObject(raw);
  if (item.kind === "split") {
    const anchors = Array.isArray(item.anchors)
      ? item.anchors.filter((a): a is string => typeof a === "string" && a.length > 0)
      : [];
    if (typeof item.edge !== "string" || !EDGES.has(item.edge) || !finite(item.share)) return null;
    return { kind: "split", anchors, edge: item.edge as SplitEdge, share: item.share };
  }
  if (item.kind === "dock") {
    return isDockZone(item.zone) && finite(item.index) ? { kind: "dock", zone: item.zone, index: item.index } : null;
  }
  if (item.kind !== "floating") return null;
  const { x, y, width, height } = asObject(item.rect);
  if (!finite(x) || !finite(y) || !finite(width) || !finite(height)) return null;
  const edgeAnchor = isStickyEdgeAnchor(item.edgeAnchor) ? item.edgeAnchor : null;
  return { kind: "floating", rect: { x, y, width, height }, edgeAnchor };
}

export function parsePlacementMemory(raw: unknown): PlacementMemory {
  const source = asObject(raw);
  const memory = emptyPlacementMemory();
  for (const [key, identity] of Object.entries(asObject(source.identities))) {
    if (typeof identity === "string" && identity) memory.identities[key] = identity;
  }
  for (const [wsId, wsRaw] of Object.entries(asObject(source.records))) {
    const parsed = Object.entries(asObject(wsRaw))
      .map(([identity, value]) => [identity, parsePlacement(value)] as const)
      .filter((pair): pair is readonly [string, LastPlacement] => pair[1] !== null)
      .slice(-MAX_PLACEMENTS_PER_WORKSPACE);
    if (parsed.length > 0) memory.records[wsId] = Object.fromEntries(parsed);
  }
  return memory;
}
