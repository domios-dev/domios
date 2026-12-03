import { DOCK_DIVIDER_SIZE, type DockZone, type LayoutRect } from "./workspaceAppWindowModel";

interface DockZoneBackdropSlotsProps {
  zoneRects: Record<DockZone, LayoutRect | null>;
  visibleKeysByZone: Record<DockZone, readonly string[]>;
  sidebarWidth: number;
}

export function DockZoneBackdropSlots({
  zoneRects,
  visibleKeysByZone,
  sidebarWidth,
}: DockZoneBackdropSlotsProps) {
  const topOffset = zoneRects.top ? zoneRects.top.height + DOCK_DIVIDER_SIZE : 0;
  return (
    <>
      {zoneRects.right && (
        <div
          data-testid="workspace-app-docked-slot"
          data-dock-zone-slot="right"
          data-docked-count={String(visibleKeysByZone.right.length)}
          className="dock-zone-slot is-right"
          style={{
            left: `${zoneRects.right.left - sidebarWidth}px`,
            top: `${zoneRects.right.top - topOffset}px`,
            width: `${zoneRects.right.width}px`,
            height: `${zoneRects.right.height}px`,
          }}
        />
      )}

      {zoneRects.bottom && (
        <div
          data-testid="dock-zone-slot-bottom"
          data-dock-zone-slot="bottom"
          data-docked-count={String(visibleKeysByZone.bottom.length)}
          className="dock-zone-slot is-bottom"
          style={{
            left: `${zoneRects.bottom.left - sidebarWidth}px`,
            top: `${zoneRects.bottom.top - topOffset}px`,
            width: `${zoneRects.bottom.width}px`,
            height: `${zoneRects.bottom.height}px`,
          }}
        />
      )}

      {zoneRects["bottom-right"] && (
        <div
          data-testid="dock-zone-slot-bottom-right"
          data-dock-zone-slot="bottom-right"
          data-docked-count={String(visibleKeysByZone["bottom-right"].length)}
          className="dock-zone-slot is-corner"
          style={{
            left: `${zoneRects["bottom-right"].left - sidebarWidth}px`,
            top: `${zoneRects["bottom-right"].top - topOffset}px`,
            width: `${zoneRects["bottom-right"].width}px`,
            height: `${zoneRects["bottom-right"].height}px`,
          }}
        />
      )}
    </>
  );
}
