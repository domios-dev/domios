import type { RefObject } from "react";
import {
  BookmarkPlus,
  Bot,
  Check,
  ChevronRight,
  Code2,
  Columns2,
  Copy,
  ExternalLink,
  LayoutGrid,
  Link2,
  Maximize2,
  PanelRight,
  PictureInPicture2,
  RotateCw,
  Rows2,
  Square,
  X,
} from "lucide-react";
import { AnchoredPopover } from "../shared/AnchoredPopover";
import { Button } from "../shared/Button";
import type { DropdownMenuEntry } from "../shared/DropdownMenu";
import {
  DOCK_ZONES,
  ZONE_LABELS,
  ZONE_MAX_SURFACES,
  type DockZone,
  type DockZonesMap,
} from "./surfaceWindowModel";
import type { SplitMenuState } from "./splitDropActions";
import type { WorkspaceAppAgentTab } from "./WorkspaceAppView";
import type {
  FrameHealthIndicator,
  WorkspaceAppMoreMenuModel,
} from "./workspaceAppChromeModel";
import { t } from "../../i18n";

export interface BuildMoreMenuEntriesInput {
  model: WorkspaceAppMoreMenuModel;
  appId: string;
  /** Null for a split pane, which is in no dock zone. */
  dockZone: DockZone | null;
  zones: DockZonesMap;
  /** Live-only zone capacity; defaults to counting every key in the zone. */
  zoneHasRoom?: (zone: DockZone) => boolean;
  split?: SplitMenuState;
  onSplit: (edge: "right" | "bottom") => void;
  agentTabs: readonly WorkspaceAppAgentTab[];
  controllerTabId: string | null;
  busyAction: string | null;
  onMoveToZone: (zone: DockZone) => void;
  onFloat: () => void;
  onOpenAsTab: () => void;
  onPopOut: () => void;
  onClose: () => void;
  onDockRightInDomios: () => void;
  onBind: (tabId: string | null) => void;
  onReload: () => void;
  onCopyLink: () => void;
  onOpenSave: () => void;
  onOpenHandles: () => void;
  onStop: () => void;
}

export function buildMoreMenuEntries({
  model,
  appId,
  dockZone,
  zones,
  zoneHasRoom,
  split,
  onSplit,
  agentTabs,
  controllerTabId,
  busyAction,
  onMoveToZone,
  onFloat,
  onOpenAsTab,
  onPopOut,
  onClose,
  onDockRightInDomios,
  onBind,
  onReload,
  onCopyLink,
  onOpenSave,
  onOpenHandles,
  onStop,
}: BuildMoreMenuEntriesInput): DropdownMenuEntry[] {
  const entries: DropdownMenuEntry[] = [];
  // Close sits last, apart from layout actions, so it is never hit by accident.
  let closeEntry: DropdownMenuEntry | null = null;

  for (const item of model.windowGroup) {
    switch (item.id) {
      case "move-to": {
        const moveItems: DropdownMenuEntry[] = DOCK_ZONES.map((zone) => {
          const isCurrent = zone === dockZone;
          const cap = ZONE_MAX_SURFACES[zone];
          const hasRoom = zoneHasRoom ? zoneHasRoom(zone) : zones[zone].order.length < cap;
          const isFull = !isCurrent && !hasRoom;
          return {
            label: ZONE_LABELS[zone],
            selected: isCurrent,
            disabled: isCurrent || isFull,
            description: isFull ? t("Holds {cap} apps", { cap }) : undefined,
            title: isFull ? t("Holds {cap} apps", { cap }) : undefined,
            "data-testid": `dock-menu-move-${zone}-${appId}`,
            onClick: isCurrent || isFull ? undefined : () => onMoveToZone(zone),
          };
        });
        entries.push({
          label: item.label,
          icon: <LayoutGrid size={14} aria-hidden="true" />,
          "data-testid": `dock-menu-move-trigger-${appId}`,
          submenu: { label: item.label, items: moveItems },
        });
        break;
      }
      case "float":
        entries.push({
          label: item.label,
          icon: <PictureInPicture2 size={14} aria-hidden="true" />,
          "data-testid": `dock-menu-float-${appId}`,
          onClick: onFloat,
        });
        break;
      case "open-as-tab":
        entries.push({
          label: item.label,
          icon: <Maximize2 size={14} aria-hidden="true" />,
          "data-testid": `dock-menu-tab-${appId}`,
          onClick: onOpenAsTab,
        });
        break;
      case "pop-out":
        entries.push({
          label: item.label,
          icon: <ExternalLink size={14} aria-hidden="true" />,
          "data-testid": "workspace-app-popout-item",
          onClick: onPopOut,
        });
        break;
      case "close":
        closeEntry = {
          label: item.label,
          title: item.title,
          icon: <X size={14} aria-hidden="true" />,
          "data-testid": `dock-menu-close-${appId}`,
          onClick: onClose,
        };
        break;
      case "dock-right-in-domios":
        entries.push({
          label: item.label,
          icon: <PanelRight size={14} aria-hidden="true" />,
          "data-testid": "workspace-app-redock-right-item",
          onClick: onDockRightInDomios,
        });
        break;
    }
  }

  if (split) {
    for (const edge of ["right", "bottom"] as const) {
      const reason = split[edge];
      entries.push({
        label: edge === "right" ? t("Split right") : t("Split down"),
        icon: edge === "right" ? <Columns2 size={14} aria-hidden="true" /> : <Rows2 size={14} aria-hidden="true" />,
        disabled: reason !== null,
        description: reason ?? undefined,
        title: reason ?? undefined,
        "data-testid": `app-menu-split-${edge}-${appId}`,
        onClick: reason === null ? () => onSplit(edge) : undefined,
      });
    }
  }

  if (entries.length > 0) {
    entries.push({ separator: true, key: "sep-app" });
  }

  for (const item of model.appGroup) {
    switch (item.id) {
      case "agent": {
        const agentItems: DropdownMenuEntry[] = agentTabs.map((tab) => {
          const selected = controllerTabId === tab.id;
          return {
            label: tab.title,
            icon: selected ? <Check size={14} aria-hidden="true" /> : <span className="w-3.5 h-3.5" />,
            selected,
            disabled: busyAction === "bind",
            "data-testid": `workspace-app-agent-option-${tab.id}`,
            onClick: () => onBind(tab.id),
          };
        });
        if (agentItems.length === 0 && !item.canDisconnect) {
          agentItems.push({ label: t("No agents available"), disabled: true });
        }
        if (item.canDisconnect) {
          if (agentItems.length > 0) {
            agentItems.push({ separator: true, key: "sep-disconnect" });
          }
          agentItems.push({
            label: t("Disconnect agent"),
            disabled: busyAction === "bind",
            "data-testid": "workspace-app-disconnect-agent-item",
            onClick: () => onBind(null),
          });
        }
        entries.push({
          label: item.label,
          icon: <Bot size={14} aria-hidden="true" />,
          "data-testid": "workspace-app-agent-menu-item",
          submenu: { label: item.submenuLabel, items: agentItems },
        });
        break;
      }
      case "reload":
        entries.push({
          label: item.label,
          icon: <RotateCw size={14} aria-hidden="true" />,
          disabled: busyAction === "reload",
          "data-testid": "workspace-app-reload-item",
          onClick: onReload,
        });
        break;
      case "copy-link":
        entries.push({
          label: item.label,
          icon: <Copy size={14} aria-hidden="true" />,
          "data-testid": "workspace-app-copy-link-item",
          onClick: onCopyLink,
        });
        break;
      case "save":
        entries.push({
          label: item.label,
          icon: <BookmarkPlus size={14} aria-hidden="true" />,
          "data-testid": "workspace-app-save-item",
          onClick: onOpenSave,
        });
        break;
      case "developer": {
        const [handles] = item.items;
        entries.push({
          label: item.label,
          icon: <Code2 size={14} aria-hidden="true" />,
          "data-testid": "workspace-app-developer-item",
          submenu: {
            label: item.label,
            items: [
              {
                label: handles.label,
                icon: <Link2 size={14} aria-hidden="true" />,
                badge: handles.count > 0 ? String(handles.count) : undefined,
                "data-testid": "workspace-app-open-handles-item",
                onClick: onOpenHandles,
              },
            ],
          },
        });
        break;
      }
      case "stop":
        entries.push({
          label: item.label,
          icon: <Square size={14} aria-hidden="true" />,
          danger: true,
          disabled: busyAction === "stop",
          "data-testid": "workspace-app-stop-item",
          onClick: onStop,
        });
        break;
    }
  }

  if (closeEntry) {
    entries.push({ separator: true, key: "sep-close" }, closeEntry);
  }

  return entries;
}

export interface WorkspaceAppHealthControlProps {
  indicator: FrameHealthIndicator;
  open: boolean;
  anchor: RefObject<HTMLDivElement | null>;
  reloading: boolean;
  onToggle: () => void;
  onClose: () => void;
  onReload: () => void;
}

export function WorkspaceAppHealthControl({
  indicator,
  open,
  anchor,
  reloading,
  onToggle,
  onClose,
  onReload,
}: WorkspaceAppHealthControlProps) {
  return (
    <div ref={anchor} className="workspace-app-popover-anchor">
      <button
        type="button"
        data-testid={indicator.testId}
        className="app-frame-stale-btn"
        aria-haspopup="dialog"
        aria-expanded={open}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={onToggle}
      >
        <span className="app-frame-stale-dot" aria-hidden="true" />
        <span>{indicator.triggerLabel}</span>
      </button>
      <AnchoredPopover
        open={open}
        anchor={anchor}
        placement="bottom-start"
        gap={6}
        onClose={onClose}
      >
        <div
          role="dialog"
          data-testid={indicator.popoverTestId}
          aria-label={indicator.dialogLabel}
          className="workspace-app-popover app-frame-stale-popover"
          onPointerDown={(event) => event.stopPropagation()}
        >
          <p className="app-frame-stale-message">{indicator.message}</p>
          <Button
            variant="outline"
            className="app-frame-reload-btn"
            disabled={reloading}
            onClick={() => {
              onClose();
              onReload();
            }}
          >
            Reload
          </Button>
          <details className="app-frame-stale-details">
            <summary className="app-frame-stale-summary">
              <ChevronRight size={12} aria-hidden="true" className="app-frame-stale-chevron" />
              <span>Details</span>
            </summary>
            <pre className="app-frame-stale-pre">{indicator.detail}</pre>
          </details>
        </div>
      </AnchoredPopover>
    </div>
  );
}
