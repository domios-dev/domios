import { useCallback, useEffect, useRef, useState, type DragEvent } from "react";
import { DRAG_IDLE_LIMIT_MS, dragSessionActive, type DragSignal } from "./composerDragSession";
import { attachmentKindForPath } from "@codeterm/chat-core";
import { invoke } from "../../lib/bridge";
import { IS_WEB } from "../../lib/webApi";
import type { InlineAttachment } from "./useComposerCapsules";
import { storeBlob } from "./voice/audio";
import { acceptsFileDropPreview, advertisesImage, fileNeedsImageType, identifyOpaqueImage, isFileTransfer, partlyUnreadableDrop, planFileDrop, resolveDroppedEntries, unreadableFileDrop } from "./composerTransferModel";

export async function storeBrowserFiles(
  files: Iterable<File>,
  onAttach: (paths: string[]) => void,
  onError: (msg: string) => void,
): Promise<void> {
  const paths: string[] = [];
  for (const f of files) {
    try {
      const path = await storeBlob(f, f.name || "file.bin");
      if (path.trim()) paths.push(path);
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    }
  }
  if (paths.length > 0) onAttach(paths);
}

/** Folders become folder capsules; the host answers where it can stat the path, the extension decides elsewhere. */
export async function classifyAttachmentPaths(paths: string[], originalPaths?: string[]): Promise<InlineAttachment[]> {
  let kinds: string[] = [];
  try {
    kinds = await invoke<string[]>("attachment_path_kinds", { paths });
  } catch {
    kinds = [];
  }
  return paths.map((path, index) => ({ path, kind: kinds[index] === "folder" ? "folder" : attachmentKindForPath(path),
    ...(originalPaths?.[index] ? { displayName: originalPaths[index].split(/[\\/]/).pop() } : {}) }));
}

/** An external drag never sends `dragend` here and iOS may skip `dragleave`, so the document ends the session too. */
function useDragSession() {
  const [dragOver, setDragOver] = useState(false);
  const active = useRef(false);
  const surface = useRef<Element | null>(null);
  const signal = useCallback((next: DragSignal) => {
    active.current = dragSessionActive(active.current, next);
    setDragOver(active.current);
  }, []);
  useEffect(() => {
    if (!dragOver) return;
    let idle: ReturnType<typeof setTimeout>;
    const arm = () => { clearTimeout(idle); idle = setTimeout(() => signal({ type: "idle" }), DRAG_IDLE_LIMIT_MS); };
    const over = (event: Event) => {
      arm();
      signal({ type: "over", files: false, inside: !!surface.current?.contains(event.target as Node) });
    };
    const drop = () => signal({ type: "drop" });
    const dragend = () => signal({ type: "dragend" });
    const interrupted = () => signal({ type: "interrupted" });
    const hidden = () => { if (document.visibilityState === "hidden") interrupted(); };
    const listeners: Array<[EventTarget, string, (event: Event) => void]> = [
      [window, "dragover", over], [window, "drop", drop], [window, "dragend", dragend],
      [window, "pointerdown", interrupted], [window, "pagehide", interrupted], [document, "visibilitychange", hidden],
    ];
    for (const [target, type, listener] of listeners) target.addEventListener(type, listener, true);
    arm();
    return () => {
      clearTimeout(idle);
      for (const [target, type, listener] of listeners) target.removeEventListener(type, listener, true);
    };
  }, [dragOver, signal]);
  return { dragOver, signal, watch: (element: Element) => { surface.current = element; } };
}

export function useWebFileDrop(
  onAttach: (paths: string[]) => void,
  onError: (msg: string) => void,
  uploadFiles?: (files: File[]) => Promise<void>,
) {
  const { dragOver, signal, watch } = useDragSession();
  const handlers = {
    onDragOverCapture: (e: DragEvent) => {
      const files = isFileTransfer(e.dataTransfer);
      if (files || (IS_WEB && acceptsFileDropPreview(e.dataTransfer))) e.preventDefault();
      watch(e.currentTarget);
      signal({ type: "over", files, inside: true });
    },
    onDragLeaveCapture: (e: DragEvent) => {
      signal({ type: "leave", leftSurface: e.currentTarget === e.target || !e.currentTarget.contains(e.relatedTarget as Node) });
    },
    onDropCapture: (e: DragEvent) => {
      signal({ type: "drop" });
      if (!IS_WEB) {
        if (isFileTransfer(e.dataTransfer)) e.preventDefault();
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      const { files, pendingEntries, imageTypes, offeredCount, error } = planFileDrop(e.dataTransfer);
      if (error) onError(error);
      if (!files.length && !pendingEntries.length) return;
      const attach = async () => {
        const resolved = pendingEntries.length ? await resolveDroppedEntries(pendingEntries, imageTypes) : [];
        const combined = [...files, ...resolved];
        const ready: File[] = [];
        for (const file of combined) {
          if (fileNeedsImageType(file, imageTypes)) {
            const image = await identifyOpaqueImage(file);
            if (image) ready.push(image);
            else if (combined.length > 1 && !advertisesImage(file.type)) ready.push(file);
          } else {
            ready.push(file);
          }
        }
        if (!ready.length) {
          if (!error) onError(unreadableFileDrop());
          return;
        }
        if (!error && ready.length < offeredCount) onError(partlyUnreadableDrop());
        await (uploadFiles ? uploadFiles(ready) : storeBrowserFiles(ready, onAttach, onError));
      };
      void attach().catch(err => onError(err instanceof Error ? err.message : String(err)));
    },
  };
  return { dragOver: dragOver && IS_WEB, handlers };
}
