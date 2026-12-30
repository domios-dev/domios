import { omittedImageBytes } from "@codeterm/chat-core";
import { OmittedImage } from "./OmittedImage";
import { useCallback, useRef, useState } from "react";
import { Film, FileText, Image as ImageIcon } from "lucide-react";
import { attachmentFileName, inlineAttachmentSrc, type AttachmentMarker, type ChatAttachment, t } from "@codeterm/chat-core";
import { VideoFullscreen } from "./VideoFullscreen";
import { isImageEditorAvailable, openChatImageEditor } from "./imageEditor";
import { ImageFullscreen, REVEAL_UNAVAILABLE, revealLocalFile, type FullscreenImage } from "./ImageFullscreen";
import { localArtifactOpeningAvailable } from "./localArtifactLoader";
import { useLocalArtifactTabId } from "./LocalArtifactScope";
import { OverpaintGlyph, OverpaintTileActions } from "./OverpaintTileActions";
import { useLocalImage } from "./localImage";
import { MediaLoading } from "./media/MediaPlaceholder";

const TILE_BORDER = "color-mix(in srgb, var(--ct-accent, #58a6ff) 38%, transparent)";

function ImageTile(props: { attachment: ChatAttachment; onOpen: (image: FullscreenImage) => void }) {
  const omitted = omittedImageBytes(props.attachment.data) ?? omittedImageBytes(props.attachment.url);
  return omitted != null ? <OmittedImage bytes={omitted} /> : <AvailableImageTile {...props} />;
}

function AvailableImageTile({ attachment, onOpen }: { attachment: ChatAttachment; onOpen: (image: FullscreenImage) => void }) {
  const tabId = useLocalArtifactTabId();
  const inline = inlineAttachmentSrc(attachment);
  const local = useLocalImage(inline ? undefined : attachment.path);
  const src = inline ?? local.src;
  const name = attachmentFileName(attachment);
  const canOverpaint = isImageEditorAvailable() && Boolean(src);
  const triggerOverpaint = canOverpaint
    ? () => { openChatImageEditor({ path: attachment.path, src, label: name, tabId }); }
    : undefined;
  return (
    <div className="group relative inline-flex shrink-0">
      <button
        type="button"
        data-testid="chat-image-attachment-button"
        aria-label={t("Open image {name}", { name })}
        title={src ? name : t("{name} (not available)", { name })}
        disabled={!src}
        onClick={() => { if (src) onOpen({ name, src, path: attachment.path }); }}
        className={`ct-liquid-interactive relative inline-flex h-36 w-36 shrink-0 items-center justify-center overflow-hidden rounded-xl border disabled:cursor-default focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ct-accent)]`}
        style={{
          borderColor: TILE_BORDER,
          background: "color-mix(in srgb, var(--ct-bg, #0d1117) 70%, transparent)",
          boxShadow: "0 1px 0 color-mix(in srgb, var(--ct-fg, #e6edf3) 8%, transparent) inset",
        }}
      >
        {src ? (
          <img
            src={src}
            alt=""
            onError={local.markFailed}
            className="block h-full w-full object-contain"
            draggable={false}
          />
        ) : local.failed || !attachment.path ? (
          <span className="inline-flex h-full w-16 flex-col items-center justify-center gap-1 text-[10px]" style={{ color: "var(--ct-muted-fg)" }}>
            <ImageIcon size={16} strokeWidth={1.75} aria-hidden />
            {attachment.mimeType.replace("image/", "").split("+")[0].toUpperCase()}
          </span>
        ) : (
          <MediaLoading />
        )}
      </button>
      {triggerOverpaint && (
        <OverpaintTileActions
          label={name}
          iconOnly
          onOverpaint={triggerOverpaint}
          menuItems={[
            {
              label: t("Overpaint"),
              ariaLabel: t("Overpaint {name}", { name }),
              icon: <OverpaintGlyph size={14} />,
              onSelect: triggerOverpaint,
            },
          ]}
        />
      )}
    </div>
  );
}

function FileChip({ file, onPlay }: { file: AttachmentMarker; onPlay: (file: AttachmentMarker) => void }) {
  const isVideo = file.kind === "video";
  const name = file.label ?? file.path.split(/[\\/]/).filter(Boolean).pop() ?? file.path;
  const canReveal = localArtifactOpeningAvailable();
  const Icon = isVideo ? Film : FileText;
  return (
    <button
      type="button"
      data-testid={isVideo ? "chat-video-attachment" : "chat-file-attachment"}
      aria-label={isVideo ? t("Play video {name}", { name }) : t("Reveal file {name}", { name })}
      title={isVideo || canReveal ? file.path : `${file.path} (${t(REVEAL_UNAVAILABLE)})`}
      disabled={!isVideo && !canReveal}
      onClick={() => (isVideo ? onPlay(file) : revealLocalFile(file.path))}
      className="ct-liquid-interactive ct-bubble-chip disabled:cursor-default border font-mono text-xs focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ct-accent)]"
      style={{
        background: "color-mix(in srgb, var(--ct-accent, #58a6ff) 12%, transparent)",
        borderColor: TILE_BORDER,
        color: "var(--ct-fg)",
      }}
    >
      <Icon size={12} aria-hidden className="shrink-0 opacity-70" />
      <span className="min-w-0 max-w-[14rem] truncate">{name}</span>
    </button>
  );
}

/** Attachments of a user message: image thumbnails open fullscreen, file chips reveal the file. */
export function AttachmentStrip({ images, files, captioned }: { images: ChatAttachment[]; files: AttachmentMarker[]; captioned: boolean }) {
  const [open, setOpen] = useState<FullscreenImage | null>(null);
  const close = useCallback(() => setOpen(null), []);
  const [playing, setPlaying] = useState<AttachmentMarker | null>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  return (
    <>
      <div
        ref={stripRef}
        role="group"
        aria-label="Attachments"
        data-testid="chat-attachment-strip"
        className={`ct-bubble-attachments${captioned ? " ct-bubble-attachments--captioned" : ""}`}
      >
        {images.map((attachment) => (
          <ImageTile key={attachment.id} attachment={attachment} onOpen={setOpen} />
        ))}
        {files.map((file) => <FileChip key={file.path} file={file} onPlay={setPlaying} />)}
      </div>
      {open && <ImageFullscreen image={open} anchorRef={stripRef} onClose={close} />}
      {playing && <VideoFullscreen label={playing.label ?? playing.path} path={playing.path} anchorRef={stripRef} onClose={() => setPlaying(null)} />}
    </>
  );
}
