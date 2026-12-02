import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import type { ActiveAppInstance } from "../../lib/workspaceApps";
import { DropdownMenu } from "../shared/DropdownMenu";
import { FloatingTooltip } from "../shared/FloatingTooltip";
import { AppIcon } from "./appIcons";
import { buildDockAppMenuItems } from "./dockZoneMenu";
import {
  ACTIVITY_BAR_ZONE_ORDER,
  ZONE_LABELS,
  type DockZone,
  type DockZonesMap,
} from "./surfaceWindowModel";

const TILE_DRAG_THRESHOLD_PX = 8;

export interface DockActivityBarProps {
  zones: DockZonesMap;
  activeAppsById: ReadonlyMap<string, ActiveAppInstance>;
  autoHiddenZones: ReadonlySet<DockZone>;
  focusedAppId: string | null;
  onToggleHidden: (appId: string) => void;
  onMoveToZone: (app: ActiveAppInstance, zone: DockZone) => void;
  onReorderInZone: (zone: DockZone, appId: string, targetIndex: number) => void;
  onFloat: (app: ActiveAppInstance) => void;
  onOpenAsTab: (app: ActiveAppInstance) => void;
  onClose: (appId: string) => void;
  onTileDragPreview?: (info: { appId: string; zone: DockZone } | null) => void;
}

interface ActivityBarItem {
  app: ActiveAppInstance;
  zone: DockZone;
  userHidden: boolean;
  autoHidden: boolean;
  visible: boolean;
}

interface ActivityBarGroup {
  zone: DockZone;
  items: ActivityBarItem[];
}

function ActivityBarTile({
  item,
  zones,
  isFocused,
  isDragging,
  registerTileButton,
  onPointerDown,
  onClick,
  onToggleHidden,
  onMoveToZone,
  onFloat,
  onOpenAsTab,
  onClose,
}: {
  item: ActivityBarItem;
  zones: DockZonesMap;
  isFocused: boolean;
  isDragging: boolean;
  registerTileButton: (appId: string, el: HTMLButtonElement | null) => void;
  onPointerDown: (app: ActiveAppInstance, zone: DockZone, e: ReactPointerEvent<HTMLButtonElement>) => void;
  onClick: (appId: string) => void;
  onToggleHidden: (appId: string) => void;
  onMoveToZone: (app: ActiveAppInstance, zone: DockZone) => void;
  onFloat: (app: ActiveAppInstance) => void;
  onOpenAsTab: (app: ActiveAppInstance) => void;
  onClose: (appId: string) => void;
}) {
  const { app, zone, userHidden, autoHidden, visible } = item;
  const tileRef = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);

  const tooltipText = autoHidden
    ? "Hidden: not enough room"
    : `${app.title} · ${ZONE_LABELS[zone]}`;

  const menuItems = useMemo(
    () =>
      buildDockAppMenuItems({
        appId: app.app_id,
        currentZone: zone,
        hidden: !visible,
        zones,
        onToggleHidden: () => onToggleHidden(app.app_id),
        onMoveToZone: (targetZone) => onMoveToZone(app, targetZone),
        onFloat: () => onFloat(app),
        onOpenAsTab: () => onOpenAsTab(app),
        onClose: () => onClose(app.app_id),
      }),
    [app, onClose, onFloat, onMoveToZone, onOpenAsTab, onToggleHidden, visible, zone, zones],
  );

  return (
    <div className="dock-activity-bar-tile-wrap">
      <span
        className={`dock-activity-bar-edge-bar${visible ? " is-visible" : ""}`}
        aria-hidden="true"
      />
      <FloatingTooltip
        content={tooltipText}
        placement="left-center"
        tooltipStyle={{ width: "max-content", maxWidth: "18rem" }}
        focusable={false}
        disabled={menuOpen}
      >
        <button
          ref={(el) => {
            tileRef.current = el;
            registerTileButton(app.app_id, el);
          }}
          type="button"
          data-testid={`dock-activity-tile-${app.app_id}`}
          data-dock-zone={zone}
          data-visible={visible ? "true" : "false"}
          data-hidden-reason={autoHidden ? "no-room" : userHidden ? "user" : undefined}
          data-focused={isFocused ? "true" : undefined}
          data-dragging={isDragging ? "true" : undefined}
          aria-label={tooltipText}
          aria-pressed={visible}
          className={`dock-activity-bar-tile${visible ? " is-visible" : " is-hidden"}${isFocused ? " is-focused" : ""}`}
          onPointerDown={(e) => onPointerDown(app, zone, e)}
          onClick={() => onClick(app.app_id)}
        >
          <AppIcon icon={app.icon} size={16} />
        </button>
      </FloatingTooltip>
      <DropdownMenu
        items={menuItems}
        disabled
        contextMenuTargetRef={tileRef}
        onOpenChange={setMenuOpen}
        placement="bottom-end"
        menuLabel={`${app.title} dock actions`}
        menuTestId={`dock-activity-menu-${app.app_id}`}
        trigger={<span className="dock-activity-menu-anchor" aria-hidden="true" />}
      />
    </div>
  );
}

export function DockActivityBar({
  zones,
  activeAppsById,
  autoHiddenZones,
  focusedAppId,
  onToggleHidden,
  onMoveToZone,
  onReorderInZone,
  onFloat,
  onOpenAsTab,
  onClose,
  onTileDragPreview,
}: DockActivityBarProps) {
  const [draggingAppId, setDraggingAppId] = useState<string | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const suppressNextClickRef = useRef<string | null>(null);
  const tileButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const groupNodeRefs = useRef<Map<DockZone, HTMLDivElement>>(new Map());

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

  const registerTileButton = useCallback((appId: string, el: HTMLButtonElement | null) => {
    if (el) tileButtonRefs.current.set(appId, el);
    else tileButtonRefs.current.delete(appId);
  }, []);

  const groups = useMemo<ActivityBarGroup[]>(() => {
    const result: ActivityBarGroup[] = [];
    for (const zone of ACTIVITY_BAR_ZONE_ORDER) {
      const z = zones[zone];
      const hiddenSet = new Set(z.hidden);
      const isAutoHidden = autoHiddenZones.has(zone);
      const items: ActivityBarItem[] = [];
      for (const key of z.order) {
        if (key.startsWith("tab:")) continue;
        const app = activeAppsById.get(key);
        if (!app) continue;
        const userHidden = hiddenSet.has(key);
        items.push({
          app,
          zone,
          userHidden,
          autoHidden: isAutoHidden,
          visible: !userHidden && !isAutoHidden,
        });
      }
      if (items.length > 0) {
        result.push({ zone, items });
      }
    }
    return result;
  }, [activeAppsById, autoHiddenZones, zones]);

  const resolveHoveredGroupZone = useCallback((clientY: number): DockZone | null => {
    for (const [zone, el] of groupNodeRefs.current.entries()) {
      const rect = el.getBoundingClientRect();
      if (clientY >= rect.top - 6 && clientY <= rect.bottom + 6) {
        return zone;
      }
    }
    return null;
  }, []);

  const resolveTargetIndexInGroup = useCallback(
    (zone: DockZone, clientY: number): number => {
      const group = groups.find((g) => g.zone === zone);
      if (!group) return 0;
      for (let i = 0; i < group.items.length; i += 1) {
        const el = tileButtonRefs.current.get(group.items[i].app.app_id);
        if (!el) continue;
        const rect = el.getBoundingClientRect();
        if (clientY < rect.top + rect.height / 2) return i;
      }
      return group.items.length - 1;
    },
    [groups],
  );

  const handleTilePointerDown = useCallback(
    (app: ActiveAppInstance, sourceZone: DockZone, event: ReactPointerEvent<HTMLButtonElement>) => {
      if (event.button !== 0) return;
      dragCleanupRef.current?.();
      const startX = event.clientX;
      const startY = event.clientY;
      const pointerId = event.pointerId;
      let started = false;
      let lastPreviewZone: DockZone | null = null;

      const onMove = (moveEvent: PointerEvent) => {
        if (pointerId !== undefined && moveEvent.pointerId !== undefined && moveEvent.pointerId !== pointerId) {
          return;
        }
        const dist = Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY);
        if (!started && dist < TILE_DRAG_THRESHOLD_PX) return;
        if (!started) {
          started = true;
          setDraggingAppId(app.app_id);
        }
        const hoverZone = resolveHoveredGroupZone(moveEvent.clientY);
        if (hoverZone && hoverZone !== sourceZone) {
          if (lastPreviewZone !== hoverZone) {
            lastPreviewZone = hoverZone;
            onTileDragPreview?.({ appId: app.app_id, zone: hoverZone });
          }
        } else if (lastPreviewZone !== null) {
          lastPreviewZone = null;
          onTileDragPreview?.(null);
        }
      };

      const onKeyDown = (keyEvent: KeyboardEvent) => {
        if (keyEvent.key === "Escape") {
          finish(null, true);
        }
      };

      const finish = (endEvent: PointerEvent | null, cancelled: boolean) => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        window.removeEventListener("keydown", onKeyDown);
        dragCleanupRef.current = null;

        if (started) {
          suppressNextClickRef.current = app.app_id;
          setDraggingAppId(null);
          onTileDragPreview?.(null);
          if (!cancelled && endEvent) {
            const targetZone = resolveHoveredGroupZone(endEvent.clientY);
            if (targetZone && targetZone !== sourceZone) {
              onMoveToZone(app, targetZone);
            } else if (targetZone === sourceZone) {
              const targetIdx = resolveTargetIndexInGroup(sourceZone, endEvent.clientY);
              onReorderInZone(sourceZone, app.app_id, targetIdx);
            }
          }
        }
      };

      const onUp = (upEvent: PointerEvent) => finish(upEvent, false);
      const onCancel = () => finish(null, true);

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
      window.addEventListener("keydown", onKeyDown);
      dragCleanupRef.current = () => finish(null, true);
    },
    [
      onMoveToZone,
      onReorderInZone,
      onTileDragPreview,
      resolveHoveredGroupZone,
      resolveTargetIndexInGroup,
    ],
  );

  const handleTileClick = useCallback(
    (appId: string) => {
      if (suppressNextClickRef.current === appId) {
        suppressNextClickRef.current = null;
        return;
      }
      onToggleHidden(appId);
    },
    [onToggleHidden],
  );

  if (groups.length === 0) return null;

  return (
    <aside
      aria-label="Docked apps"
      data-testid="dock-activity-bar"
      className="dock-activity-bar"
    >
      {groups.map((group, groupIndex) => (
        <Fragment key={group.zone}>
          {groupIndex > 0 && (
            <div
              role="separator"
              aria-orientation="horizontal"
              className="dock-activity-bar-divider"
            />
          )}
          <div
            ref={(el) => {
              if (el) groupNodeRefs.current.set(group.zone, el);
              else groupNodeRefs.current.delete(group.zone);
            }}
            data-testid={`dock-activity-group-${group.zone}`}
            data-dock-activity-zone={group.zone}
            className="dock-activity-bar-group"
          >
            {group.items.map((item) => (
              <ActivityBarTile
                key={item.app.app_id}
                item={item}
                zones={zones}
                isFocused={focusedAppId === item.app.app_id}
                isDragging={draggingAppId === item.app.app_id}
                registerTileButton={registerTileButton}
                onPointerDown={handleTilePointerDown}
                onClick={handleTileClick}
                onToggleHidden={onToggleHidden}
                onMoveToZone={onMoveToZone}
                onFloat={onFloat}
                onOpenAsTab={onOpenAsTab}
                onClose={onClose}
              />
            ))}
          </div>
        </Fragment>
      ))}
    </aside>
  );
}
