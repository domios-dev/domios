import type { ReactNode } from "react";
import { attachmentPathName, t, tp, type LocalArtifactDirective } from "@codeterm/chat-core";
import { ImageFullscreen } from "./ImageFullscreen";
import { localArtifactOpeningAvailable, type LocalPreviewFile } from "./localArtifactLoader";
import { useLocalArtifactTabId } from "./LocalArtifactScope";
import { LocalImageGalleryTile } from "./LocalImageGalleryTile";
import { useLocalImageGallery } from "./useLocalImageGallery";

export function LocalImageGallery({ directive, fullscreenRequest = 0, bare = false, onLoaded, renderError, onOpen }: {
  directive: LocalArtifactDirective;
  fullscreenRequest?: number;
  onOpen?: () => void;
  bare?: boolean;
  onLoaded?: (file: LocalPreviewFile | null) => void;
  renderError?: (error: string) => ReactNode;
}) {
  const { images, open, setOpen, retry, anchor, omitted } = useLocalImageGallery(directive, fullscreenRequest, onLoaded);
  const tabId = useLocalArtifactTabId();
  const single = !directive.paths || directive.paths.length === 1;
  const reveal = localArtifactOpeningAvailable(tabId);
  return (
    <section
      ref={anchor}
      data-testid="chat-ds-image"
      aria-label={single ? t("image preview: {name}", { name: attachmentPathName(directive.path) }) : t("Image gallery preview")}
      className={bare ? "" : "my-2"}
    >
      {omitted > 0 && (
        <p role="alert" className="mb-1.5 text-[11px]" style={{ color: "var(--ct-muted-fg)" }}>
          {tp("Showing the first 32 images. {count} additional image was omitted.", "Showing the first 32 images. {count} additional images were omitted.", omitted)}
        </p>
      )}
      <div className="flex flex-wrap items-start gap-2">
        {images.map((image, index) => (
          <LocalImageGalleryTile
            key={index}
            image={image}
            readPath={directive.previewPath ?? image.path}
            single={single}
            reveal={reveal}
            onOpen={() => { setOpen(index); onOpen?.(); }}
            onRetry={() => retry(index)}
            renderError={renderError}
          />
        ))}
      </div>
      {open !== null && images[open] && <ImageFullscreen image={images[open]} images={images} anchorRef={anchor} onClose={() => setOpen(null)} />}
    </section>
  );
}
