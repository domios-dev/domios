import {
  Eye,
  EyeOff,
  LayoutGrid,
  Maximize2,
  PictureInPicture2,
  X,
} from "lucide-react";
import type { DropdownMenuEntry } from "../shared/DropdownMenu";
import {
  DOCK_ZONES,
  ZONE_LABELS,
  ZONE_MAX_SURFACES,
  type DockZone,
  type DockZonesMap,
} from "./surfaceWindowModel";

export interface DockAppMenuInput {
  appId: string;
  currentZone: DockZone;
  hidden: boolean;
  zones: DockZonesMap;
  onToggleHidden: () => void;
  onMoveToZone: (zone: DockZone) => void;
  onFloat: () => void;
  onOpenAsTab: () => void;
  onClose: () => void;
}

export function buildDockAppMenuItems({
  appId,
  currentZone,
  hidden,
  zones,
  onToggleHidden,
  onMoveToZone,
  onFloat,
  onOpenAsTab,
  onClose,
}: DockAppMenuInput): DropdownMenuEntry[] {
  const moveItems: DropdownMenuEntry[] = DOCK_ZONES.map((zone) => {
    const isCurrent = zone === currentZone;
    const cap = ZONE_MAX_SURFACES[zone];
    const isFull = !isCurrent && zones[zone].order.length >= cap;
    return {
      label: ZONE_LABELS[zone],
      selected: isCurrent,
      disabled: isCurrent || isFull,
      description: isFull ? `Holds ${cap} apps` : undefined,
      title: isFull ? `Holds ${cap} apps` : undefined,
      "data-testid": `dock-menu-move-${zone}-${appId}`,
      onClick: isCurrent || isFull ? undefined : () => onMoveToZone(zone),
    };
  });

  return [
    {
      label: hidden ? "Show" : "Hide",
      icon: hidden ? <Eye size={14} aria-hidden="true" /> : <EyeOff size={14} aria-hidden="true" />,
      "data-testid": `dock-menu-toggle-${appId}`,
      onClick: onToggleHidden,
    },
    { separator: true, key: "sep-move" },
    {
      label: "Move to",
      icon: <LayoutGrid size={14} aria-hidden="true" />,
      "data-testid": `dock-menu-move-trigger-${appId}`,
      submenu: {
        label: "Move to",
        items: moveItems,
      },
    },
    {
      label: "Float",
      icon: <PictureInPicture2 size={14} aria-hidden="true" />,
      "data-testid": `dock-menu-float-${appId}`,
      onClick: onFloat,
    },
    {
      label: "Open as tab",
      icon: <Maximize2 size={14} aria-hidden="true" />,
      "data-testid": `dock-menu-tab-${appId}`,
      onClick: onOpenAsTab,
    },
    { separator: true, key: "sep-close" },
    {
      label: "Close",
      icon: <X size={14} aria-hidden="true" />,
      danger: false,
      "data-testid": `dock-menu-close-${appId}`,
      onClick: onClose,
    },
  ];
}
