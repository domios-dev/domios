import { useCallback, useRef, useState } from "react";
import { Check, Copy, FolderOpen, Maximize2 } from "lucide-react";
import { ImageFullscreen, REVEAL_UNAVAILABLE, revealLocalFile } from "../ImageFullscreen";
import { localArtifactOpeningAvailable } from "../localArtifactLoader";
import { MediaLoading, MediaUnavailable, useMediaReveal } from "../media/MediaPlaceholder";
import { resultImageBox } from "../media/mediaSizeModel";
import { rememberMediaSize, useShownSize, type useMediaSize } from "../media/mediaSizeStore";
import { useLocalArtifactTabId } from "../LocalArtifactScope";
import { t } from "@codeterm/chat-core";

const FOOTER_ACTION = "ct-liquid-interactive inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] hover:bg-[var(--ct-surface)] focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--ct-accent)]";

function CopyPathButton({ path }: { path: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className={FOOTER_ACTION}
      style={{ color: copied ? "var(--ct-green)" : "var(--ct-muted-fg)" }}
      aria-label="Copy image path"
      onClick={() => { void navigator.clipboard?.writeText(path).then(() => setCopied(true), () => undefined); }}
      onMouseLeave={() => setCopied(false)}
      onBlur={() => setCopied(false)}
    >
      {copied ? <Check size={12} aria-hidden /> : <Copy size={12} aria-hidden />}
      {copied ? t("Copied") : t("Copy")}
    </button>
  );
}

/** An agent-viewed or generated image at reading size; click opens the shared fullscreen viewer. */
export function ImageResultBody({ src, failed, sized, onBroken, path, localPath, name, alt }: {
  src: string | undefined;
  failed: boolean;
  /** Measured by the card, so the box is usually known before the result is expanded. */
  sized: ReturnType<typeof useMediaSize>;
  onBroken: () => void;
  path: string;
  localPath: string;
  name: string;
  alt: string;
}) {
  const [fullscreen, setFullscreen] = useState(false);
  const close = useCallback(() => setFullscreen(false), []);
  const figureRef = useRef<HTMLElement>(null);
  const canReveal = localArtifactOpeningAvailable();
  const tabId = useLocalArtifactTabId();
  const shown = useMediaReveal(src);
  const box = resultImageBox(useShownSize(sized.size, shown.revealed));
  return (
    <figure ref={figureRef} data-testid="chat-rich-result-figure" className="m-0 mb-1.5 overflow-hidden rounded-lg border" style={{ borderColor: "var(--ct-border)" }}>
      <button
        type="button"
        aria-label={t("Open {alt} fullscreen", { alt })}
        disabled={!src}
        onClick={() => setFullscreen(true)}
        className={`group relative flex w-full cursor-zoom-in justify-center disabled:cursor-default focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--ct-accent)]${sized.unsized && !failed && !shown.revealed ? " ct-media-frame--unsized" : ""}`}
        style={{ background: "color-mix(in srgb, var(--ct-bg) 82%, black)" }}
      >
        <span className="relative block max-w-full" style={{ width: box.width, aspectRatio: box.ratio ?? undefined }}>
          {failed ? (
            <MediaUnavailable name={name} />
          ) : (
            <>
              {shown.covered && <MediaLoading label={name} leaving={shown.fading} onShown={shown.onWaited} />}
              {src && (
                <img
                  data-testid="chat-rich-result-image"
                  src={src}
                  alt={alt}
                  draggable={false}
                  className={`absolute inset-0 h-full w-full object-contain ${shown.className}`}
                  onLoad={(event) => {
                    // The decode is the truth: it corrects an overwritten file or an unanswered probe.
                    const { naturalWidth: width, naturalHeight: height } = event.currentTarget;
                    rememberMediaSize("preview", tabId, localPath, { width, height });
                    shown.onDecoded();
                  }}
                  onError={onBroken}
                  onAnimationEnd={shown.onFaded}
                />
              )}
            </>
          )}
        </span>
        <span
          aria-hidden
          className="absolute right-2 top-2 inline-flex h-6 w-6 items-center justify-center rounded-md opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 motion-safe:transition-opacity"
          style={{ background: "color-mix(in srgb, var(--ct-bg) 72%, transparent)", color: "var(--ct-fg)" }}
        >
          <Maximize2 size={12} />
        </span>
      </button>
      <figcaption className="flex min-w-0 items-center gap-1 border-t py-1 pl-2.5 pr-1" style={{ borderColor: "var(--ct-border)", background: "var(--ct-surface)" }}>
        <span data-field="path" className="min-w-0 flex-1 truncate font-mono text-[11px]" style={{ color: "var(--ct-muted-fg)" }} title={path}>{path}</span>
        <CopyPathButton path={path} />
        <button type="button" className={FOOTER_ACTION} style={{ color: "var(--ct-muted-fg)" }} aria-label={t("Reveal {name}", { name })} title={canReveal ? t("Reveal in file manager") : t(REVEAL_UNAVAILABLE)} disabled={!canReveal} onClick={() => revealLocalFile(localPath)}>
          <FolderOpen size={12} aria-hidden />
          Reveal
        </button>
      </figcaption>
      {fullscreen && src && <ImageFullscreen image={{ name, src, path: localPath }} anchorRef={figureRef} onClose={close} />}
    </figure>
  );
}
