import type { ComponentType } from "react";
import { MemoryPanelSkeleton, MeshPanelSkeleton, NeighborsSkeleton } from "../../../../src/components/shared/PanelSkeletons";
import { defineSpecimen } from "../types";

const PANELS: Record<string, ComponentType> = { memory: MemoryPanelSkeleton, mesh: MeshPanelSkeleton, neighbors: NeighborsSkeleton };

function PanelSkeleton({ panel }: { panel: keyof typeof PANELS }) {
  const Panel = PANELS[panel]!;
  return <div className="relative overflow-hidden rounded-lg border border-[var(--ct-border)]" style={{ width: "min(900px, 100%)", height: 460 }}><Panel /></div>;
}

export default defineSpecimen({
  id: "panel-skeletons",
  title: "Panel skeletons",
  category: "Chrome",
  where: "src/components/shared/PanelSkeletons.tsx",
  stage: "wide",
  Component: PanelSkeleton,
  states: [
    { id: "memory", label: "Memory while it loads", props: { panel: "memory" } },
    { id: "mesh", label: "Mesh while it loads", props: { panel: "mesh" } },
    { id: "neighbors", label: "Neighborhood while it loads", props: { panel: "neighbors" } },
  ],
});
