import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { attachmentPathName, type LocalArtifactDirective } from "@codeterm/chat-core";
import type { FullscreenImage } from "./ImageFullscreen";
import { loadLocalArtifact, type LocalPreviewFile } from "./localArtifactLoader";
import { useLocalArtifactTabId } from "./LocalArtifactScope";
import { galleryPathPlan, loadGallerySlots } from "./galleryLoading";

type Slot = FullscreenImage & { path: string };
const pendingSlot = (path: string): Slot => ({ path, name: attachmentPathName(path), src: "", pending: true });
const settled = (slot: Slot, result: { file: LocalPreviewFile } | { error: string }): Slot =>
  ({ ...slot, pending: false, src: "file" in result ? result.file.data : "", error: "error" in result ? result.error : undefined });

export interface GalleryImageState { error?: string; pending?: boolean; id?: string; sourceMessageId?: string }

export function useLocalImageGallery(directive: LocalArtifactDirective, fullscreenRequest: number, onLoaded?: (file: LocalPreviewFile | null) => void,
  options?: { visibleCount?: number; states?: readonly GalleryImageState[]; anchor?: RefObject<HTMLElement | null> }) {
  const tabId = useLocalArtifactTabId();
  const { name, previewPath } = directive;
  const plan = galleryPathPlan(directive.paths ?? [directive.path]);
  const key = JSON.stringify(plan.paths);
  const [images, setImages] = useState<Slot[]>(() => plan.paths.map(pendingSlot));
  const [open, setOpen] = useState<number | null>(null);
  const [reload, setReload] = useState(0);
  const ownAnchor = useRef<HTMLElement>(null);
  const anchor = options?.anchor ?? ownAnchor;
  const loaded = useRef(onLoaded);
  loaded.current = onLoaded;
  const current = useRef(images);
  current.current = images;
  const generation = JSON.stringify([reload, tabId, previewPath, name]);
  const reloaded = useRef(generation);
  const statesKey = JSON.stringify(options?.states ?? []);
  const visibleCount = open !== null ? plan.paths.length : options?.visibleCount ?? plan.paths.length;
  // Every new path set, scope or reload starts a generation; a retry that finishes in an older one is dropped.
  const scope = useRef(0);
  useEffect(() => {
    const controller = new AbortController();
    scope.current += 1;
    const paths = JSON.parse(key) as string[];
    const states = JSON.parse(statesKey) as GalleryImageState[];
    // A gallery that grows while a message streams keeps the images it already shows; only Reload reads them again.
    const keep = reloaded.current === generation ? current.current : [];
    reloaded.current = generation;
    const slots = paths.map((path, index) => {
      if (states[index]?.error) return { ...pendingSlot(path), pending: false, error: states[index].error };
      if (states[index]?.pending) return pendingSlot(path);
      if (keep[index]?.path === path && !keep[index].pending) return keep[index];
      const slot = pendingSlot(path);
      return paths.length === 1 && name ? { ...slot, name } : slot;
    });
    const missing = slots.flatMap((slot, index) => slot.pending && !states[index]?.pending && index < visibleCount ? [index] : []);
    let delivered = slots.some(slot => !slot.pending);
    setImages(slots);
    if (!delivered) loaded.current?.(null);
    void loadGallerySlots(missing.map(index => paths[index]), path => loadLocalArtifact(previewPath ?? path, "image", tabId, undefined, controller.signal), (position, result) => {
      const index = missing[position];
      setImages(previous => previous.map((slot, at) => at === index ? settled(slot, result) : slot));
      if (!delivered && "file" in result) { delivered = true; loaded.current?.(result.file); }
    }, () => controller.signal.aborted);
    return () => { controller.abort(); };
  }, [key, tabId, generation, name, previewPath, statesKey, visibleCount]);
  useEffect(() => { if (fullscreenRequest) setOpen(0); }, [fullscreenRequest]);
  // Retrying one unavailable tile reads only that file, so its neighbours never blink.
  const retry = useCallback((index: number) => {
    const slot = current.current[index];
    if (!slot) return;
    const generation = scope.current;
    setImages(previous => previous.map((entry, at) => at === index ? { ...entry, pending: true, src: "", error: undefined } : entry));
    void loadLocalArtifact(previewPath ?? slot.path, "image", tabId).then(file => ({ file }), (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }))
      .then(result => {
        if (scope.current !== generation) return;
        setImages(previous => previous.map((entry, at) => at === index && entry.path === slot.path ? settled(entry, result) : entry));
      });
  }, [previewPath, tabId]);
  return { images, open, setOpen, reload: () => setReload(value => value + 1), retry, anchor, omitted: plan.omitted, loading: images.some(image => image.pending) };
}
