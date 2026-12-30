import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { msg, omittedImageBytes, t } from "@codeterm/chat-core";
import { ChevronLeft, ChevronRight, Download, FolderOpen, Image as ImageIcon, Link2, X } from "lucide-react";
import { ZoomCanvas } from "./ZoomCanvas";
import { useImageCanvasGallery } from "./useImageCanvasGallery";
import { ChatCardMenu, copyPlainText } from "./ChatCardMenu";
import { DeferredLoader } from "./DeferredLoader";
import { FullscreenOverlay } from "./FullscreenOverlay";
import { isImageEditorAvailable, openChatImageEditor } from "./imageEditor";
import { loadLocalArtifact, localArtifactOpeningAvailable, openLocalArtifact } from "./localArtifactLoader";
import { useLocalArtifactTabId } from "./LocalArtifactScope";
import { OverpaintGlyph } from "./OverpaintTileActions";
import type { ChatCardMenuItem } from "./blocks/ChatBlockHost";

export interface FullscreenImage {
  name: string;
  src: string;
  path?: string;
  error?: string;
  pending?: boolean;
}

export function revealLocalFile(path: string) {
  void openLocalArtifact(path).catch(() => undefined);
}

export const REVEAL_UNAVAILABLE = msg("Revealing files is available only in the desktop app");

function triggerDownload(href: string, name: string) {
  if (omittedImageBytes(href) != null) return;
  const link = document.createElement("a");
  link.href = href;
  link.download = name;
  link.click();
}

interface ImageFullscreenProps {
  images?: FullscreenImage[];
  image: FullscreenImage;
  anchorRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  onImageError?: () => void;
}

export function ImageFullscreen(props: ImageFullscreenProps) {
  const images = useMemo(() => props.images?.filter(image => omittedImageBytes(image.src) == null), [props.images]);
  if (omittedImageBytes(props.image.src) != null) return null;
  return <AvailableImageFullscreen {...props} images={images} />;
}

function AvailableImageFullscreen({ image, images, anchorRef, onClose, onImageError }: ImageFullscreenProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const tabId = useLocalArtifactTabId();
  const { gallery, active, selected, layout, cameraKey, initialFit, focus, select, measure, navigate } = useImageCanvasGallery(image, images);
  const path = selected.path;
  const [saveAttempts, setSaveAttempts] = useState<ReadonlyMap<string, "saving" | "failed">>(() => new Map());
  const saveStatus = path ? saveAttempts.get(path) : undefined;
  const canReveal = localArtifactOpeningAvailable(tabId);

  async function save(sourcePath: string, name: string) {
    setSaveAttempts(current => new Map(current).set(sourcePath, "saving"));
    try {
      const file = await loadLocalArtifact(sourcePath, "image-original", tabId);
      if (omittedImageBytes(file.data) != null) throw new Error("Original image unavailable");
      if (!file.data.startsWith(`data:${file.media_type};base64,`)) throw new Error("Original image unavailable");
      triggerDownload(file.data, name);
      setSaveAttempts(current => {
        const next = new Map(current);
        next.delete(sourcePath);
        return next;
      });
    } catch {
      setSaveAttempts(current => new Map(current).set(sourcePath, "failed"));
    }
  }

  const canOverpaint = isImageEditorAvailable() && !selected.error && !selected.pending && Boolean(path || selected.src);
  const triggerOverpaint = useCallback(() => {
    if (!canOverpaint) return;
    onClose();
    openChatImageEditor({ path, src: selected.src, label: selected.name, tabId });
  }, [canOverpaint, onClose, path, selected.name, selected.src, tabId]);

  useEffect(() => {
    if (!canOverpaint) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code !== "KeyD" || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;
      event.preventDefault();
      triggerOverpaint();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [canOverpaint, triggerOverpaint]);

  const menuItems: ChatCardMenuItem[] = [];
  if (canOverpaint) {
    menuItems.push({
      label: t("Overpaint"),
      ariaLabel: t("Overpaint {name}", { name: selected.name }),
      icon: <OverpaintGlyph size={14} />,
      onSelect: triggerOverpaint,
    });
  }
  if (path && !selected.error) {
    menuItems.push({
      label: t("Reveal in file manager"),
      ariaLabel: t("Reveal {name}", { name: selected.name }),
      icon: <FolderOpen size={14} aria-hidden />,
      disabled: !canReveal,
      title: canReveal ? t("Reveal in file manager") : t(REVEAL_UNAVAILABLE),
      onSelect: () => revealLocalFile(path),
    });
  }
  if (selected.src && !selected.error) {
    menuItems.push({
      label: saveStatus === "saving" ? t("Saving…") : t("Save"),
      ariaLabel: t("Save {name}", { name: selected.name }),
      icon: <Download size={14} aria-hidden />,
      disabled: saveStatus === "saving",
      title: t("Save {name}", { name: selected.name }),
      onSelect: () => {
        if (path) void save(path, selected.name);
        else triggerDownload(selected.src, selected.name);
      },
    });
  }
  if (path) {
    menuItems.push({
      label: t("Copy path"),
      icon: <Link2 size={14} aria-hidden />,
      onSelect: () => copyPlainText(path),
    });
  }

  return (
    <FullscreenOverlay panelRef={panelRef} variant="lightbox" closeButton={false} label={t("Image {name}", { name: selected.name })} onClose={onClose} returnFocusRef={anchorRef}>
      <div className="flex min-h-0 flex-1 flex-col">
        <ZoomCanvas
          bounds={layout.bounds}
          cameraKey={cameraKey}
          initialFit={initialFit}
          focus={focus}
          onNavigate={navigate}
          onSelect={select}
          toolbar="header"
          transparentStage
          floatingHeader
          renderHeader={controls => (
            <div className="ct-lightbox-header--floating pointer-events-none flex flex-col items-stretch gap-2">
              <header className="ct-lightbox-header">
                <div className="ct-lightbox-cluster">
                  <div className="ct-glass-pill ct-glass-pill--title">
                    <ImageIcon size={14} aria-hidden className="shrink-0 opacity-75" />
                    <span title={path} aria-label={t("Image {name}", { name: selected.name })} className="min-w-0 truncate font-medium">
                      {selected.name}
                    </span>
                  </div>
                  {gallery.length > 1 && (
                    <nav aria-label="Image gallery" className="ct-glass-pill">
                      <button type="button" className="ct-glass-btn" aria-label="Previous image" onClick={() => navigate(-1)}>
                        <ChevronLeft size={14} aria-hidden />
                      </button>
                      <span
                        aria-live="polite"
                        className="px-1 text-center text-xs font-medium tabular-nums text-[var(--ct-fg)]"
                        style={{ minWidth: `${String(gallery.length).length * 2 + 3}ch` }}
                      >
                        {active + 1} / {gallery.length}
                      </span>
                      <button type="button" className="ct-glass-btn" aria-label="Next image" onClick={() => navigate(1)}>
                        <ChevronRight size={14} aria-hidden />
                      </button>
                    </nav>
                  )}
                </div>

                <div className="ct-lightbox-cluster">
                  {canOverpaint && (
                    <button
                      type="button"
                      className="ct-glass-pill ct-overpaint-fullscreen-btn"
                      aria-label={t("Overpaint {name}", { name: selected.name })}
                      title="Overpaint (D)"
                      onClick={triggerOverpaint}
                    >
                      <OverpaintGlyph size={14} />
                      <span>Overpaint</span>
                    </button>
                  )}
                  <div className="ct-glass-pill ct-glass-toolbar">{controls}</div>
                  {menuItems.length > 0 && (
                    <div className="ct-glass-menu-circle">
                      <ChatCardMenu label={t("Actions for {name}", { name: selected.name })} items={menuItems} fallback />
                    </div>
                  )}
                  <button type="button" className="ct-glass-circle" onClick={onClose} aria-label="Close image" title="Close">
                    <X size={16} aria-hidden />
                  </button>
                </div>
              </header>
              {saveStatus === "failed" && (
                <div className="flex justify-center px-4">
                  <p role="alert" className="ct-glass-pill ct-glass-pill--alert m-0 text-xs">
                    Couldn't save the original image.
                  </p>
                </div>
              )}
            </div>
          )}
        >
          {gallery.map((item, index) => (
            <button
              key={index}
              type="button"
              data-zoom-target={index}
              aria-label={t("View {name}", { name: item.name })}
              className="focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--ct-accent)]"
              style={{
                position: "absolute",
                left: layout.items[index].x,
                top: layout.items[index].y,
                width: layout.items[index].width,
                height: layout.items[index].height,
                padding: 0,
                border: 0,
                background: "transparent",
              }}
              onClick={() => select(index)}
            >
              {item.pending ? (
                <DeferredLoader state="present" role="status" aria-label={t("Loading {name}", { name: item.name })}>Loading…</DeferredLoader>
              ) : item.error ? (
                <span role="status" aria-label={t("{name} not available", { name: item.name })} className="flex h-full w-full flex-col items-center justify-center gap-2 rounded-xl border border-[var(--ct-border)] bg-[var(--ct-surface)] p-4 text-center text-lg">
                  {t("Image not available")}
                  <span className="text-sm text-[var(--ct-muted-fg)]" style={{ overflowWrap: "anywhere" }}>{item.error}</span>
                </span>
              ) : (
                <img
                  src={item.src}
                  alt={item.name}
                  draggable={false}
                  style={{ width: "100%", height: "100%", objectFit: "contain" }}
                  onError={() => { measure(index, 800, 600); onImageError?.(); }}
                  onLoad={event => {
                    const { naturalWidth: width, naturalHeight: height } = event.currentTarget;
                    measure(index, width, height);
                  }}
                />
              )}
            </button>
          ))}
        </ZoomCanvas>
      </div>
    </FullscreenOverlay>
  );
}
