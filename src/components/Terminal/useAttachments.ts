import { useCallback, useEffect, useRef, useState } from "react";
import { invoke, IS_WEB } from "../../lib/bridge";
import { useTauriFileDrop, materializeDroppedPaths } from "../../hooks/terminal";
import { useTabUnloadPin } from "../../hooks/terminal/tabUnloadPins";
import { classifyAttachmentPaths, useWebFileDrop } from "./composerFiles";
import type { InlineAttachment, InlineAttachmentSink } from "./useComposerCapsules";
import { useAttachmentUploads } from "./useAttachmentUploads";
import { needsAsyncClipboardImageRead } from "./composerAttachmentPlan";
import { clipboardFileName, extractTransferFiles, unreadablePaste } from "./composerTransferModel";

const IMAGE_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/bmp": "bmp",
  "image/svg+xml": "svg",
};

const handledPastes = new WeakSet<ClipboardEvent>();

function imageExt(mime: string): string {
  return IMAGE_EXT[mime] ?? (mime.split("/")[1]?.split(";")[0] || "png");
}

// Native WebViews can omit screenshot data from the paste event.
async function readClipboardImage(syncFile: File | null): Promise<{ blob: Blob; ext: string } | null> {
  if (syncFile) return { blob: syncFile, ext: imageExt(syncFile.type) };
  try {
    if (navigator.clipboard && "read" in navigator.clipboard) {
      const items = await navigator.clipboard.read();
      for (const item of items) {
        const type = item.types.find((t) => t.startsWith("image/"));
        if (type) return { blob: await item.getType(type), ext: imageExt(type) };
      }
    }
  } catch {
    // Unsupported native clipboard readers leave the draft untouched.
  }
  return null;
}

export function useAttachments({
  tabId,
  chatRootRef,
  enabled,
  onError,
}: {
  tabId?: string;
  chatRootRef: React.RefObject<HTMLDivElement | null>;
  enabled: boolean;
  onError: (message: string) => void;
}) {
  const [attachments, setAttachments] = useState<string[]>([]);

  const addAttachments = useCallback((paths: string[]) => {
    const cleanPaths = paths
      .map((p) => p.trim())
      .filter((p, i, all) => p.length > 0 && all.indexOf(p) === i);
    if (cleanPaths.length === 0) return;
    setAttachments((prev) => {
      const seen = new Set(prev);
      const next = [...prev];
      for (const p of cleanPaths) {
        if (!seen.has(p)) {
          seen.add(p);
          next.push(p);
        }
      }
      return next;
    });
  }, []);

  const removeAttachment = useCallback((path: string) => {
    setAttachments((prev) => prev.filter((x) => x !== path));
  }, []);

  const clearAttachments = useCallback(() => setAttachments([]), []);

  const inlineSinkRef = useRef<InlineAttachmentSink | null>(null);
  const deliver = useCallback((items: InlineAttachment[]) => {
    if (items.length === 0) return;
    const sink = inlineSinkRef.current;
    if (sink) sink(items);
    else addAttachments(items.map((item) => item.path));
  }, [addAttachments]);
  const deliverPaths = useCallback(async (paths: string[], originalPaths?: string[]) => {
    const clean = paths.map((p) => p.trim()).filter((p, i, all) => p.length > 0 && all.indexOf(p) === i);
    if (clean.length) deliver(await classifyAttachmentPaths(clean, originalPaths ? clean.map(path => originalPaths[paths.indexOf(path)]) : undefined));
  }, [deliver]);

  const uploads = useAttachmentUploads(deliverPaths);
  useTabUnloadPin(tabId ?? "", "upload", Boolean(tabId) && uploads.busy);

  const upload = useCallback((blob: Blob, name: string) => inlineSinkRef.current?.upload
    ? inlineSinkRef.current.upload(blob, name) : uploads.add(blob, name), [uploads.add]);
  const uploadFiles = useCallback(async (files: Iterable<File>) => { await Promise.all(Array.from(files, (file) => upload(file, file.name || "file.bin"))); }, [upload]);

  const handlePasteEvent = useCallback(async (e: ClipboardEvent) => {
    if (!enabled || handledPastes.has(e)) return;
    handledPastes.add(e);
    const cd = e.clipboardData;
    const files = cd ? extractTransferFiles(cd) : [];
    const transferTypes = files.length === 1
      ? [...Array.from(cd?.types ?? []), ...Array.from(cd?.items ?? [], item => item.type)]
      : [];
    const names = files.map(file => clipboardFileName(file, transferTypes));
    if (files.length) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }

    if (!IS_WEB && (files.length === 0 || files.some((file, index) => file.name !== names[index]))) {
      try {
        const paths = await invoke<string[]>("read_clipboard_files");
        if (paths && paths.length > 0) {
          e.preventDefault();
          try {
            await deliverPaths(await materializeDroppedPaths(paths), paths);
          } catch (error) {
            onError(error instanceof Error ? error.message : String(error));
          }
          return;
        }
      } catch {
        // Continue with the event payload when the native pasteboard is unavailable.
      }
    }

    if (files.length) {
      await Promise.all(files.map((file, index) => upload(file, names[index])));
      return;
    }
    if (IS_WEB) {
      const refusal = cd ? unreadablePaste(cd) : null;
      if (refusal) onError(refusal);
      return;
    }

    const image = needsAsyncClipboardImageRead(Array.from(cd?.types ?? []), false)
      ? await readClipboardImage(null)
      : null;
    if (image) {
      e.preventDefault();
      try {
        await upload(image.blob, `pasted-image-${Date.now()}.${image.ext}`);
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
      }
    }
  }, [deliverPaths, onError, upload, enabled]);

  useEffect(() => {
    const onWindowPaste = (e: ClipboardEvent) => {
      if (
        e.defaultPrevented ||
        (chatRootRef.current &&
        !chatRootRef.current.contains(document.activeElement))
      ) {
        return;
      }
      void handlePasteEvent(e);
    };
    window.addEventListener("paste", onWindowPaste);
    return () => window.removeEventListener("paste", onWindowPaste);
  }, [chatRootRef, handlePasteEvent]);

  const nativeDrop = useTauriFileDrop({
    containerRef: chatRootRef as React.RefObject<HTMLElement | null>,
    enabled,
    onError,
    onPaths: (paths, originalPaths) => void deliverPaths(paths, originalPaths),
  });

  const { dragOver: webDragOver, handlers: webDropHandlers } = useWebFileDrop(
    (paths) => void deliverPaths(paths),
    onError,
    uploadFiles,
  );

  return {
    uploadStatus: uploads.status,
    attachments,
    addAttachments,
    removeAttachment,
    clearAttachments,
    handlePasteEvent,
    inlineSinkRef,
    webDragOver: webDragOver || nativeDrop.isDragOver,
    webDropHandlers,
  };
}
