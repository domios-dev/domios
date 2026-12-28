import { useState, type CSSProperties, type ReactNode } from "react";
import { t } from "@codeterm/chat-core";
import { FolderOpen, Link2, RefreshCw } from "lucide-react";
import { copyPlainText } from "./ChatCardMenu";
import { isImageEditorAvailable, openChatImageEditor } from "./imageEditor";
import { revealLocalFile, REVEAL_UNAVAILABLE, type FullscreenImage } from "./ImageFullscreen";
import { OverpaintGlyph, OverpaintTileActions } from "./OverpaintTileActions";
import { useLocalArtifactTabId } from "./LocalArtifactScope";
import type { ChatCardMenuItem } from "./blocks/ChatBlockHost";
import { MediaLoading, MediaUnavailable, useMediaReveal } from "./media/MediaPlaceholder";
import { rowImageBox, singleImageBox, viewedImageBox } from "./media/mediaSizeModel";
import { rememberMediaSize, useMediaSize, useShownSize } from "./media/mediaSizeStore";
import "./chatImageFrame.css";

const FRAME_STYLE: CSSProperties = { borderColor: "var(--ct-border)", background: "color-mix(in srgb, var(--ct-fg) 4%, transparent)", color: "var(--ct-muted-fg)" };
// A caption never widens its tile: it takes the picture's width and truncates.
const FIT_TILE = "w-0 min-w-full";

/**
 * One gallery picture in its final box: loading, unavailable and loaded share the size the
 * preview check reported, so nothing around the tile moves.
 */
export function LocalImageGalleryTile({ image, readPath, single, reveal, onOpen, onRetry, renderError, viewed = false }: {
  image: FullscreenImage;
  readPath: string | undefined;
  single: boolean;
  viewed?: boolean;
  /** Whether this machine can reveal the file. */
  reveal: boolean;
  onOpen: () => void;
  onRetry: () => void;
  renderError?: (error: string) => ReactNode;
}) {
  const tabId = useLocalArtifactTabId();
  const sized = useMediaSize(readPath, "preview");
  const shown = useMediaReveal(image.pending || image.error ? undefined : image.src);
  const size = useShownSize(sized.size, shown.revealed);
  const [broken, setBroken] = useState<string | null>(null);
  const undecodable = Boolean(image.src) && broken === image.src;
  const error = image.error ?? (undecodable ? t("This image could not be shown. It may be damaged or in an unsupported format.") : undefined);
  const box = viewed ? viewedImageBox(size, single) : single ? singleImageBox(size) : rowImageBox(size);

  const canOverpaint = isImageEditorAvailable() && !error && Boolean(image.path || image.src);
  const triggerOverpaint = canOverpaint
    ? () => { openChatImageEditor({ path: image.path, src: image.src, label: image.name, tabId }); }
    : undefined;
  const menuItems: ChatCardMenuItem[] = [];
  if (triggerOverpaint) {
    menuItems.push({
      label: t("Overpaint"),
      ariaLabel: t("Overpaint {name}", { name: image.name }),
      icon: <OverpaintGlyph size={14} />,
      onSelect: triggerOverpaint,
    });
  }
  menuItems.push(
    {
      label: t("Reveal in file manager"),
      ariaLabel: t("Reveal {name}", { name: image.name }),
      icon: <FolderOpen size={14} aria-hidden />,
      disabled: !reveal || Boolean(error),
      title: reveal ? t("Reveal in file manager") : t(REVEAL_UNAVAILABLE),
      onSelect: () => {
        if (image.path) revealLocalFile(image.path);
      },
    },
    {
      label: error ? t("Try again") : t("Refresh"),
      ariaLabel: t("Reload {name}", { name: image.name }),
      icon: <RefreshCw size={14} aria-hidden />,
      onSelect: () => { setBroken(null); onRetry(); },
    },
  );
  if (image.path) {
    const path = image.path;
    menuItems.push({
      label: t("Copy path"),
      icon: <Link2 size={14} aria-hidden />,
      onSelect: () => copyPlainText(path),
    });
  }

  return (
    // A px width under `max-w-full`, not `min(100%, …)`, still sizes a content-sized bubble. 2px: borders.
    <figure className={`group m-0 flex max-w-full flex-col gap-1${viewed ? " ct-viewed-image-tile" : ""}`} style={{ width: box.width + (viewed ? 0 : 2) }}>
      <div className={`relative overflow-hidden rounded-lg${viewed ? " ct-chat-image-edge" : " border"}${sized.unsized && !error && !shown.revealed ? " ct-media-frame--unsized" : ""}`} style={viewed ? undefined : FRAME_STYLE}>
        <button
          type="button"
          aria-label={t("Fullscreen {label}", { label: image.name })}
          title={viewed ? image.path ?? image.name : undefined}
          onClick={onOpen}
          className="relative block w-full cursor-zoom-in focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--ct-accent)]"
          style={{ aspectRatio: box.ratio ?? undefined, height: box.height ?? undefined, minHeight: box.minHeight ?? (viewed && single ? 0 : 44) }}
        >
          {error ? (
            <MediaUnavailable name={image.name} title={error} reason={renderError ? undefined : error} />
          ) : (
            <>
              {shown.covered && <MediaLoading label={image.name} leaving={shown.fading} onShown={shown.onWaited} />}
              {!image.pending && (
                <img
                  src={image.src}
                  alt={image.name}
                  loading="lazy"
                  decoding="async"
                  className={`absolute inset-0 h-full w-full object-contain ${shown.className}`}
                  onLoad={(event) => {
                    const { naturalWidth: width, naturalHeight: height } = event.currentTarget;
                    if (readPath) rememberMediaSize("preview", tabId, readPath, { width, height });
                    shown.onDecoded();
                  }}
                  onError={() => setBroken(image.src)}
                  onAnimationEnd={shown.onFaded}
                />
              )}
            </>
          )}
        </button>
        {!image.pending && (
          <OverpaintTileActions
            label={image.name}
            menuItems={menuItems}
            onOverpaint={triggerOverpaint}
            iconOnly={!single}
          />
        )}
      </div>
      {!viewed && <figcaption className={`${FIT_TILE} truncate px-0.5 text-[11px] leading-4`} style={{ color: "var(--ct-muted-fg)" }} title={image.path}>
        {image.name}
      </figcaption>}
      {error && renderError && <div className={FIT_TILE}>{renderError(error)}</div>}
    </figure>
  );
}
