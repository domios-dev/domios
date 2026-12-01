import {
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type TouchEvent as ReactTouchEvent,
} from "react";
import { flushSync } from "react-dom";
import { useDraggable, type DraggableAttributes } from "@dnd-kit/core";
import { markAppCardArrival } from "./useAppCardDropAnimation";
import {
  bindWorkspaceApp,
  installWorkspaceApp,
  launchWorkspaceApp,
  parseAppAlreadyRunningError,
  refreshAllApps,
  uninstallWorkspaceApp,
  workspaceAppsSelectionStore,
  type AppScope,
} from "../../lib/workspaceApps";
import { normalizeAppPeerId } from "../../lib/workspaceAppsClient";
import { appCardDropError, resolveAppCardDrop, type AppCardSource, type AppCardDragData } from "./appCardDropModel";
import "./appCardDrag.css";

const INTERACTIVE_CHILD_SELECTOR = "button, input, textarea, select, [contenteditable]";

export interface AppCardDragOptions {
  dragId: string;
  source: AppCardSource | null;
  workspaceId: string;
  peerId?: string | null;
  onError: (message: string | null) => void;
}

export interface AppCardDragBinding {
  ref: (node: HTMLElement | null) => void;
  id: string;
  className: string;
  isDragging: boolean;
  attributes: DraggableAttributes;
  onMouseDown: (event: ReactMouseEvent<HTMLElement>) => void;
  onTouchStart: (event: ReactTouchEvent<HTMLElement>) => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
  consumeSuppressedClick: () => boolean;
}

interface AppDragCardProps {
  source: AppCardSource;
  workspaceId: string;
  peerId?: string | null;
  testId: string;
  dragId?: string;
  className?: string;
  onError: (message: string | null) => void;
  children: ReactNode;
}

export function useAppCardDrag({ dragId, source, workspaceId, peerId, onError }: AppCardDragOptions): AppCardDragBinding | null {
  const explicitPeerId = normalizeAppPeerId(peerId);
  const pending = useRef(false);
  const pointerDown = useRef(false);
  const wasDragging = useRef(false);
  const suppressClick = useRef(false);
  const onDrop = async (scope: AppScope, targetWorkspaceId?: string, onSuccess?: () => void, targetPeerId?: string | null) => {
    if (!source || pending.current) return;
    const action = resolveAppCardDrop(source, scope);
    if (action.kind === "noop") return;
    const effectivePeerId = normalizeAppPeerId(targetPeerId ?? explicitPeerId);
    pending.current = true;
    onError(null);
    let installed = false;
    try {
      if (action.kind === "install-launch") {
        await installWorkspaceApp(action.slug, scope, effectivePeerId);
        installed = true;
      }
      const app = action.kind === "bind"
        ? await bindWorkspaceApp(action.appId, scope.kind === "tab" ? scope.tab_id : null, scope, effectivePeerId)
        : await launchWorkspaceApp(action.slug, scope, targetWorkspaceId || workspaceId, effectivePeerId);
      flushSync(() => {
        onSuccess?.();
        workspaceAppsSelectionStore.openApp(app.workspace_id || targetWorkspaceId || workspaceId, app.app_id, effectivePeerId);
      });
      markAppCardArrival(app.app_id);
    } catch (error) {
      const conflict = parseAppAlreadyRunningError(error);
      if (installed && action.kind === "install-launch") {
        try {
          await uninstallWorkspaceApp(action.slug, scope, effectivePeerId);
        } catch {
          if (!conflict) {
            onError(appCardDropError(source, true));
            return;
          }
        }
      }
      if (conflict) {
        await refreshAllApps(effectivePeerId);
        flushSync(() => {
          onSuccess?.();
          workspaceAppsSelectionStore.openApp(targetWorkspaceId || workspaceId, conflict.app_id, effectivePeerId);
        });
        return;
      }
      onError(appCardDropError(source));
    } finally {
      pending.current = false;
    }
  };
  const data: AppCardDragData | undefined = source
    ? { group: "app-card", source, ...(explicitPeerId ? { peerId: explicitPeerId } : {}), onDrop }
    : undefined;
  const id = `app-card:${dragId}`;
  const { setNodeRef, listeners, attributes, isDragging } = useDraggable({ id, data, disabled: !source });

  // A pointer drag that ends back over the source card must not trigger click-selection.
  if (isDragging) {
    if (pointerDown.current) suppressClick.current = true;
    wasDragging.current = true;
  } else if (wasDragging.current) {
    wasDragging.current = false;
    pointerDown.current = false;
  }

  if (!source) return null;

  return {
    ref: setNodeRef,
    id,
    className: "workspace-app-drag-card",
    isDragging,
    attributes,
    onMouseDown: (event) => {
      suppressClick.current = false;
      if (event.target instanceof Element && event.target.closest(INTERACTIVE_CHILD_SELECTOR)) return;
      pointerDown.current = true;
      listeners?.onMouseDown?.(event);
    },
    onTouchStart: (event) => {
      suppressClick.current = false;
      if (event.target instanceof Element && event.target.closest(INTERACTIVE_CHILD_SELECTOR)) return;
      pointerDown.current = true;
      listeners?.onTouchStart?.(event);
    },
    onKeyDown: (event) => {
      pointerDown.current = false;
      if (event.target === event.currentTarget) listeners?.onKeyDown?.(event);
    },
    consumeSuppressedClick: () => {
      pointerDown.current = false;
      if (!suppressClick.current) return false;
      suppressClick.current = false;
      return true;
    },
  };
}

export function AppDragCard({ children, testId, dragId, className, source, workspaceId, peerId, onError }: AppDragCardProps) {
  const drag = useAppCardDrag({ dragId: dragId ?? testId, source, workspaceId, peerId, onError });
  if (!drag) return <>{children}</>;
  return <article ref={drag.ref} data-testid={testId} data-dnd-id={drag.id} data-card-dragging={drag.isDragging || undefined}
    className={className ? `${className} ${drag.className}` : drag.className} {...drag.attributes}
    onMouseDown={drag.onMouseDown}
    onTouchStart={drag.onTouchStart}
    onKeyDown={drag.onKeyDown}>
    {children}
  </article>;
}
