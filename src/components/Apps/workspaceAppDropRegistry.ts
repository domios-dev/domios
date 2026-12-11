import { nativeBridge, type FileDropEvent } from "../../lib/nativeBridge";
import {
  buildDomiosDragMessage,
  dragMetaFromPaths,
  hitTestAppDropTarget,
  physicalToClientPoint,
  type AppDropCandidate,
  type AppDropHit,
  type DomiosDragMessage,
  type DragPayloadMeta,
} from "./workspaceAppFileDropModel";
import type { WorkspaceAppWindowMode } from "./workspaceAppWindowModel";

export interface RegisteredAppDropTarget {
  appId: string;
  getIframe: () => HTMLIFrameElement | null;
  getMode: () => WorkspaceAppWindowMode;
  getZIndex: () => number;
  isVisible: () => boolean;
  onDrag: (message: DomiosDragMessage) => void;
  onDrop: (paths: string[]) => void;
}

const targets = new Map<string, RegisteredAppDropTarget>();
let unlisten: (() => void) | null = null;
let subscribing = false;
let hoveredAppId: string | null = null;
let activeMeta: DragPayloadMeta = { count: 0, kinds: [] };

const EMPTY_META: DragPayloadMeta = { count: 0, kinds: [] };

function isElementOccludedByForeignOverlay(
  iframe: HTMLIFrameElement,
  clientPoint: { x: number; y: number },
): boolean {
  if (typeof document === "undefined" || typeof document.elementFromPoint !== "function") {
    return false;
  }
  const hit = document.elementFromPoint(clientPoint.x, clientPoint.y);
  if (!hit) return false;
  if (hit === iframe || iframe.contains(hit)) return false;
  const surface = iframe.closest('[data-testid="workspace-app-view"]');
  if (surface && surface.contains(hit)) return false;
  return true;
}

function collectCandidates(clientPoint: { x: number; y: number }): AppDropCandidate[] {
  const list: AppDropCandidate[] = [];
  for (const target of targets.values()) {
    if (!target.isVisible()) continue;
    const iframe = target.getIframe();
    if (!iframe || !iframe.isConnected) continue;
    const rect = iframe.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    list.push({
      appId: target.appId,
      rect: {
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
      },
      zIndex: target.getZIndex(),
      visible: true,
      mode: target.getMode(),
      occluded: isElementOccludedByForeignOverlay(iframe, clientPoint),
    });
  }
  return list;
}

function hitTestPhysicalPosition(position: { x: number; y: number }): AppDropHit | null {
  if (targets.size === 0) return null;
  const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
  const clientPoint = physicalToClientPoint(position, dpr);
  return hitTestAppDropTarget(clientPoint, collectCandidates(clientPoint));
}

function sendLeaveIfHovered(): void {
  if (!hoveredAppId) return;
  const prev = targets.get(hoveredAppId);
  hoveredAppId = null;
  prev?.onDrag(buildDomiosDragMessage("leave", EMPTY_META));
}

function handleFileDropEvent(payload: FileDropEvent): void {
  if (payload.type === "leave") {
    sendLeaveIfHovered();
    activeMeta = EMPTY_META;
    return;
  }

  if (payload.type === "enter") {
    activeMeta = dragMetaFromPaths(payload.paths || []);
  }

  const hit = hitTestPhysicalPosition(payload.position);

  if (payload.type === "drop") {
    const paths = payload.paths || [];
    sendLeaveIfHovered();
    activeMeta = EMPTY_META;
    if (!hit || paths.length === 0) return;
    targets.get(hit.appId)?.onDrop(paths);
    return;
  }

  if (!hit) {
    sendLeaveIfHovered();
    return;
  }

  if (hoveredAppId && hoveredAppId !== hit.appId) {
    sendLeaveIfHovered();
  }
  const phase: "enter" | "over" = hoveredAppId === hit.appId ? "over" : "enter";
  hoveredAppId = hit.appId;
  targets.get(hit.appId)?.onDrag(buildDomiosDragMessage(phase, activeMeta, { x: hit.x, y: hit.y }));
}

function ensureSubscribed(): void {
  if (unlisten || subscribing || !nativeBridge.fileDrop) return;
  subscribing = true;
  void nativeBridge.fileDrop
    .subscribe(handleFileDropEvent)
    .then((fn) => {
      subscribing = false;
      if (targets.size === 0) {
        fn();
      } else {
        unlisten = fn;
      }
    })
    .catch(() => {
      subscribing = false;
    });
}

function teardownIfEmpty(): void {
  if (targets.size > 0) return;
  hoveredAppId = null;
  activeMeta = EMPTY_META;
  if (unlisten) {
    unlisten();
    unlisten = null;
  }
}

export function registerAppDropTarget(target: RegisteredAppDropTarget): () => void {
  targets.set(target.appId, target);
  ensureSubscribed();
  return () => {
    if (targets.get(target.appId) === target) {
      if (hoveredAppId === target.appId) {
        hoveredAppId = null;
      }
      targets.delete(target.appId);
    }
    teardownIfEmpty();
  };
}

/**
 * Returns true when the native Tauri drag/drop point lands on a visible
 * Workspace App iframe, so terminal/chat drop hooks ignore it.
 */
export function isPointOverWorkspaceAppFrame(position: { x: number; y: number }): boolean {
  return hitTestPhysicalPosition(position) !== null;
}

export function __resetAppDropRegistryForTest(): void {
  targets.clear();
  hoveredAppId = null;
  activeMeta = EMPTY_META;
  if (unlisten) {
    unlisten();
    unlisten = null;
  }
  subscribing = false;
}
