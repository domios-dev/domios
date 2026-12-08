import type {
  DropWorkspaceAppFilesResult,
  WorkspaceAppDropProgressEvent,
  WorkspaceAppDroppedFile,
} from "../../lib/workspaceApps";
import { DOMIOS_APP_PROTOCOL } from "./workspaceAppBridgeModel";
import type { WorkspaceAppWindowMode } from "./workspaceAppWindowModel";

export interface DropTargetRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface AppDropCandidate {
  appId: string;
  rect: DropTargetRect;
  zIndex: number;
  visible: boolean;
  mode: WorkspaceAppWindowMode;
  occluded?: boolean;
}

export interface AppDropHit {
  appId: string;
  x: number;
  y: number;
}

export interface DragPayloadMeta {
  count: number;
  kinds: string[];
}

export interface DomiosDragMessage {
  protocol: typeof DOMIOS_APP_PROTOCOL;
  type: "domios:drag";
  phase: "enter" | "over" | "leave";
  x?: number;
  y?: number;
  count: number;
  kinds: string[];
}

export type DomiosFilesMessage =
  | {
      protocol: typeof DOMIOS_APP_PROTOCOL;
      type: "domios:files";
      ok: true;
      source: "host-inbox";
      dropId: string;
      files: WorkspaceAppDroppedFile[];
    }
  | {
      protocol: typeof DOMIOS_APP_PROTOCOL;
      type: "domios:files";
      ok: false;
      source: "host-inbox";
      dropId?: string;
      files: [];
      error: string;
      message: string;
      totalBytes?: number;
      maxBytes?: number;
    };

export interface DomiosFilesProgressMessage {
  protocol: typeof DOMIOS_APP_PROTOCOL;
  type: "domios:files-progress";
  dropId: string;
  phase: string;
  fileIndex: number;
  fileCount: number;
  fileName: string;
  bytesCopied: number;
  totalBytes: number;
  fileBytesCopied: number;
  fileTotalBytes: number;
}

const MODE_PRIORITY: Record<WorkspaceAppWindowMode, number> = {
  floating: 3,
  detached: 2,
  docked: 1,
  full: 0,
};

/**
 * Extracts sanitized lowercase file extensions only (never paths or basenames)
 * for drag-over preview metadata sent to an untrusted app iframe.
 */
export function extractDragKinds(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const kinds: string[] = [];
  for (const raw of paths) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const base = trimmed.split(/[\\/]/).pop() ?? "";
    const dot = base.lastIndexOf(".");
    if (dot <= 0 || dot === base.length - 1) continue;
    const ext = base
      .slice(dot + 1)
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "");
    if (!ext || ext.length > 24 || seen.has(ext)) continue;
    seen.add(ext);
    kinds.push(ext);
  }
  return kinds;
}

export function dragMetaFromPaths(paths: readonly string[]): DragPayloadMeta {
  return {
    count: paths.length,
    kinds: extractDragKinds(paths),
  };
}

export function physicalToClientPoint(
  position: { x: number; y: number },
  devicePixelRatio: number,
): { x: number; y: number } {
  const dpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  return {
    x: position.x / dpr,
    y: position.y / dpr,
  };
}

/**
 * Pure hit-test deciding whether a native OS drag/drop point belongs to a
 * mounted Workspace App frame (winning over terminal/chat underneath) and
 * computing frame-relative CSS coordinates.
 */
export function hitTestAppDropTarget(
  clientPoint: { x: number; y: number },
  candidates: readonly AppDropCandidate[],
): AppDropHit | null {
  let winner: AppDropCandidate | null = null;
  for (const candidate of candidates) {
    if (!candidate.visible || candidate.occluded) continue;
    const { rect } = candidate;
    if (rect.right <= rect.left || rect.bottom <= rect.top) continue;
    if (
      clientPoint.x < rect.left ||
      clientPoint.x > rect.right ||
      clientPoint.y < rect.top ||
      clientPoint.y > rect.bottom
    ) {
      continue;
    }
    if (!winner) {
      winner = candidate;
      continue;
    }
    const modeDiff = MODE_PRIORITY[candidate.mode] - MODE_PRIORITY[winner.mode];
    if (modeDiff > 0 || (modeDiff === 0 && candidate.zIndex >= winner.zIndex)) {
      winner = candidate;
    }
  }
  if (!winner) return null;
  const width = winner.rect.right - winner.rect.left;
  const height = winner.rect.bottom - winner.rect.top;
  return {
    appId: winner.appId,
    x: Math.max(0, Math.min(Math.round(width), Math.round(clientPoint.x - winner.rect.left))),
    y: Math.max(0, Math.min(Math.round(height), Math.round(clientPoint.y - winner.rect.top))),
  };
}

export function buildDomiosDragMessage(
  phase: "enter" | "over" | "leave",
  meta: DragPayloadMeta,
  point?: { x: number; y: number },
): DomiosDragMessage {
  if (phase === "leave") {
    return {
      protocol: DOMIOS_APP_PROTOCOL,
      type: "domios:drag",
      phase: "leave",
      count: 0,
      kinds: [],
    };
  }
  return {
    protocol: DOMIOS_APP_PROTOCOL,
    type: "domios:drag",
    phase,
    x: point?.x ?? 0,
    y: point?.y ?? 0,
    count: meta.count,
    kinds: [...meta.kinds],
  };
}

export function buildDomiosFilesMessage(result: DropWorkspaceAppFilesResult): DomiosFilesMessage {
  if (result.ok) {
    return {
      protocol: DOMIOS_APP_PROTOCOL,
      type: "domios:files",
      ok: true,
      source: "host-inbox",
      dropId: result.drop_id,
      files: result.files,
    };
  }
  return {
    protocol: DOMIOS_APP_PROTOCOL,
    type: "domios:files",
    ok: false,
    source: "host-inbox",
    dropId: result.drop_id,
    files: [],
    error: result.error,
    message: result.message,
    ...(typeof result.total_bytes === "number" ? { totalBytes: result.total_bytes } : {}),
    ...(typeof result.max_bytes === "number" ? { maxBytes: result.max_bytes } : {}),
  };
}

export function buildDomiosFilesProgressMessage(
  event: WorkspaceAppDropProgressEvent,
): DomiosFilesProgressMessage {
  return {
    protocol: DOMIOS_APP_PROTOCOL,
    type: "domios:files-progress",
    dropId: event.drop_id,
    phase: event.phase,
    fileIndex: event.file_index,
    fileCount: event.file_count,
    fileName: event.file_name,
    bytesCopied: event.bytes_copied,
    totalBytes: event.total_bytes,
    fileBytesCopied: event.file_bytes_copied,
    fileTotalBytes: event.file_total_bytes,
  };
}
