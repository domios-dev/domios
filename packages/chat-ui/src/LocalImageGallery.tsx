import { useRef, type CSSProperties, type ReactNode } from "react";
import { attachmentPathName, t, tp, type LocalArtifactDirective } from "@codeterm/chat-core";
import { ImageOff } from "lucide-react";
import { ImageFullscreen } from "./ImageFullscreen";
import { localArtifactOpeningAvailable, type LocalPreviewFile } from "./localArtifactLoader";
import { useLocalArtifactTabId } from "./LocalArtifactScope";
import { LocalImageGalleryTile } from "./LocalImageGalleryTile";
import { useLocalImageGallery, type GalleryImageState } from "./useLocalImageGallery";
import { useViewedImageLayout, useViewedImageReveal } from "./useViewedImageLayout";
import "./viewedImages.css";

export function LocalImageGallery({ directive, fullscreenRequest = 0, bare = false, onLoaded, renderError, onOpen, viewed = false, imageStates }: {
  directive: LocalArtifactDirective;
  fullscreenRequest?: number;
  onOpen?: () => void;
  bare?: boolean;
  viewed?: boolean;
  imageStates?: readonly GalleryImageState[];
  onLoaded?: (file: LocalPreviewFile | null) => void;
  renderError?: (error: string) => ReactNode;
}) {
  const anchor = useRef<HTMLElement>(null);
  const { narrow, capacity } = useViewedImageLayout(anchor, viewed);
  const single = !directive.paths || directive.paths.length === 1;
  const count = directive.paths?.length ?? 1;
  const visibleCount = viewed && !single ? Math.max(0, capacity - (count > capacity ? 1 : 0)) : count;
  const { images, open, setOpen, retry, omitted } = useLocalImageGallery(directive, fullscreenRequest, onLoaded,
    { anchor, states: imageStates, visibleCount });
  const tabId = useLocalArtifactTabId();
  const reveal = localArtifactOpeningAvailable(tabId);
  useViewedImageReveal(anchor, viewed, setOpen);
  return (
    <section
      ref={anchor}
      data-testid="chat-ds-image"
      aria-label={single ? t("image preview: {name}", { name: attachmentPathName(directive.path) }) : t("Image gallery preview")}
      className={`${bare ? "" : "my-2"}${viewed ? " ct-viewed-gallery" : ""}`}
      data-series={viewed && !single || undefined}
      data-narrow={viewed && narrow || undefined}
      style={viewed ? { "--ct-viewed-columns": capacity } as CSSProperties : undefined}
    >
      {omitted > 0 && (
        <p role="alert" className="mb-1.5 text-[11px]" style={{ color: "var(--ct-muted-fg)" }}>
          {tp("Showing the first 32 images. {count} additional image was omitted.", "Showing the first 32 images. {count} additional images were omitted.", omitted)}
        </p>
      )}
      <div className="ct-gallery-tiles flex flex-wrap items-start gap-2">
        {images.slice(0, visibleCount).map((image, index) => imageStates && single && image.error && !viewed ? null : (
          <div className="min-w-0 max-w-full" key={imageStates?.[index]?.id ?? index} data-message-id={imageStates?.[index]?.id} data-source-message-id={imageStates?.[index]?.sourceMessageId} data-chat-image-index={viewed ? index : undefined}>
          <LocalImageGalleryTile
            image={image}
            readPath={directive.previewPath ?? image.path}
            single={single}
            viewed={viewed}
            reveal={reveal}
            onOpen={() => { setOpen(index); onOpen?.(); }}
            onRetry={() => retry(index)}
            renderError={renderError}
          />
          </div>
        ))}
        {viewed && images.length > visibleCount && <button type="button" className="ct-viewed-more" aria-label={tp("Show {count} more image", "Show {count} more images", images.length - visibleCount)}
          onClick={() => setOpen(visibleCount)}>+{images.length - visibleCount}{images.slice(visibleCount).some(image => image.error) && <ImageOff size={14} aria-hidden className="ml-1.5 inline opacity-70" />}</button>}
      </div>
      {viewed && images.slice(visibleCount).map((image, offset) => {
        const index = visibleCount + offset;
        return <span key={imageStates?.[index]?.id ?? index} data-message-id={imageStates?.[index]?.id} data-source-message-id={imageStates?.[index]?.sourceMessageId} data-chat-image-index={index} className="sr-only">{image.error ? t("Could not view {path}: {reason}", { path: image.path ?? image.name, reason: image.error }) : image.name}</span>;
      })}
      {/* A tile says itself that its picture is missing; only a failure without a tile needs a line. */}
      {!viewed && imageStates && single && images.map((image, index) => image.error ? <button key={index} type="button" className="ct-viewed-image-error" onClick={() => setOpen(index)}>
        {t("Could not view {path}: {reason}", { path: image.path ?? image.name, reason: image.error })}
      </button> : null)}
      {open !== null && images[open] && <ImageFullscreen image={images[open]} images={images} anchorRef={anchor} onClose={() => setOpen(null)} />}
    </section>
  );
}
