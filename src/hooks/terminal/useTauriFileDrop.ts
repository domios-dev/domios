import { useEffect, useRef, useState } from "react";
import { isPointOverWorkspaceAppFrame } from "../../components/Apps/workspaceAppDropRegistry";
import { nativeBridge } from "../../lib/nativeBridge";

export interface UseTauriFileDropOptions {
  containerRef: React.RefObject<HTMLElement | null>;
  onPaths: (paths: string[], originalPaths: string[]) => void;
  enabled?: boolean;
  onError?: (message: string) => void;
}

export interface UseTauriFileDropReturn {
  /** True while the OS is dragging a file over THIS container. Drives the
   *  drop-here visual overlay. Resets on leave or drop. */
  isDragOver: boolean;
}

/** Subscribe to Tauri v2 native drag-drop. Invokes `onPaths` when a drop
 *  lands inside `containerRef`. Reports a live `isDragOver` flag while the
 *  dragged file's cursor is hovering this container so the UI can show
 *  a drop-target overlay. */
export function useTauriFileDrop({
  containerRef,
  onPaths,
  enabled = true,
  onError,
}: UseTauriFileDropOptions): UseTauriFileDropReturn {
  const onPathsRef = useRef(onPaths);
  onPathsRef.current = onPaths;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const [isDragOver, setIsDragOver] = useState(false);

  useEffect(() => {
    if (!enabled) return;
    // Native drag-drop is a Tauri webview feature — no-op in web mode.
    if (!nativeBridge.fileDrop) return;
    let unlisten: (() => void) | null = null;
    let cancelled = false;

    nativeBridge.fileDrop.subscribe((payload) => {
      const el = containerRef.current;
      if (!el) return;

      if (payload.type === "drop") {
        setIsDragOver(false);
        if (!isDropInside(payload.position, el)) return;
        const paths = payload.paths || [];
        if (paths.length > 0) {
          void materializeDroppedPaths(paths).then((materialized) => {
            onPathsRef.current(materialized, paths);
          }).catch((error: unknown) => onErrorRef.current?.(error instanceof Error ? error.message : String(error)));
        }
        return;
      }
      if (payload.type === "leave") {
        setIsDragOver(false);
        return;
      }
      // per-container check, every tab would highlight at once when one file is dragged into the window.
      if (payload.type === "enter" || payload.type === "over") {
        setIsDragOver(isDropInside(payload.position, el));
      }
    }).then((fn) => {
      if (cancelled) fn(); else unlisten = fn;
    });

    return () => {
      cancelled = true;
      unlisten?.();
      setIsDragOver(false);
    };
  }, [enabled, containerRef]);

  return { isDragOver };
}

export async function materializeDroppedPaths(paths: string[]): Promise<string[]> {
  if (paths.length === 0) return [];
  return nativeBridge.materializeDroppedFiles(paths);
}

function isDropInside(
  position: { x: number; y: number },
  el: HTMLElement,
): boolean {
  if (isPointOverWorkspaceAppFrame(position)) return false;
  const dpr = window.devicePixelRatio || 1;
  const target = document.elementFromPoint(position.x / dpr, position.y / dpr);
  if (target && (target === el || el.contains(target))) return true;
  const composer = el.querySelector<HTMLElement>('[data-testid="chat-composer-shell"]');
  if (!composer || (target && !target.contains(composer))) return false;
  const rect = composer.getBoundingClientRect();
  const x = position.x / dpr, y = position.y / dpr;
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}
