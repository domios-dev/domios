import { DOCK_DIVIDER_SIZE, type DockLayoutSolution } from "./dockZoneModel";

export interface WorkspaceAppDockSlotsProps {
  dockLayout: DockLayoutSolution;
  sidebarWidth: number;
}

const WORKSPACE_ZONE_SLOTS = [
  { zone: "right", testId: "workspace-app-docked-slot", className: "dock-zone-slot is-right" },
  { zone: "bottom", testId: "dock-zone-slot-bottom", className: "dock-zone-slot is-bottom" },
  { zone: "bottom-right", testId: "dock-zone-slot-bottom-right", className: "dock-zone-slot is-corner" },
] as const;

export function WorkspaceAppDockSlots({ dockLayout, sidebarWidth }: WorkspaceAppDockSlotsProps) {
  const topOffset = dockLayout.zoneRects.top
    ? dockLayout.zoneRects.top.height + DOCK_DIVIDER_SIZE
    : 0;

  return (
    <>
      {WORKSPACE_ZONE_SLOTS.map(({ zone, testId, className }) => {
        const rect = dockLayout.zoneRects[zone];
        if (!rect) return null;
        return (
          <div
            key={zone}
            data-testid={testId}
            data-dock-zone-slot={zone}
            data-docked-count={String(dockLayout.visibleKeysByZone[zone].length)}
            className={className}
            style={{
              left: `${rect.left - sidebarWidth}px`,
              top: `${rect.top - topOffset}px`,
              width: `${rect.width}px`,
              height: `${rect.height}px`,
            }}
          />
        );
      })}
    </>
  );
}
