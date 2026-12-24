import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { t } from "@codeterm/chat-core";
import { Film, FolderOpen, Link2, X } from "lucide-react";
import { ChatCardMenu, copyPlainText } from "./ChatCardMenu";
import { FullscreenOverlay } from "./FullscreenOverlay";
import { isImageEditorAvailable, openChatImageEditor } from "./imageEditor";
import { localArtifactOpeningAvailable } from "./localArtifactLoader";
import { useLocalArtifactTabId } from "./LocalArtifactScope";
import { revealLocalFile, REVEAL_UNAVAILABLE } from "./ImageFullscreen";
import { useLocalVideo } from "./localVideo";
import { OverpaintGlyph } from "./OverpaintTileActions";
import { captureVideoFrame } from "./videoFrame";
import type { ChatCardMenuItem } from "./blocks/ChatBlockHost";

export function VideoFullscreen({ label, path, anchorRef, onClose }: {
  label: string;
  path: string;
  anchorRef: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const tabId = useLocalArtifactTabId();
  const video = useLocalVideo(path, true);
  const [frameFailed, setFrameFailed] = useState(false);
  const canReveal = localArtifactOpeningAvailable();
  const canDraw = isImageEditorAvailable() && Boolean(video.src);

  const drawOnFrame = useCallback(() => {
    const player = videoRef.current;
    if (!player) return;
    player.pause();
    setFrameFailed(false);
    const name = t("{label} frame {seconds}s", { label, seconds: Math.floor(player.currentTime) });
    void captureVideoFrame(player).then(
      (src) => {
        onClose();
        openChatImageEditor({ src, label: name, tabId });
      },
      () => setFrameFailed(true),
    );
  }, [label, onClose, tabId]);

  useEffect(() => {
    if (!canDraw) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code !== "KeyD" || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      event.preventDefault();
      drawOnFrame();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [canDraw, drawOnFrame]);

  const menuItems: ChatCardMenuItem[] = [
    {
      label: t("Reveal in file manager"),
      ariaLabel: t("Reveal {label}", { label }),
      icon: <FolderOpen size={14} aria-hidden />,
      disabled: !canReveal,
      title: canReveal ? t("Reveal in file manager") : t(REVEAL_UNAVAILABLE),
      onSelect: () => revealLocalFile(path),
    },
    {
      label: t("Copy path"),
      icon: <Link2 size={14} aria-hidden />,
      onSelect: () => copyPlainText(path),
    },
  ];
  return (
    <FullscreenOverlay panelRef={panelRef} variant="lightbox" closeButton={false} label={t("Video {label}", { label })} onClose={onClose} returnFocusRef={anchorRef}>
      <header className="ct-lightbox-header shrink-0">
        <div className="ct-glass-pill ct-glass-pill--title">
          <Film size={14} aria-hidden className="shrink-0 opacity-75" />
          <span className="min-w-0 truncate font-medium" title={path}>{label}</span>
        </div>
        <div className="ct-lightbox-cluster">
          {canDraw && (
            <button
              type="button"
              className="ct-glass-pill ct-overpaint-fullscreen-btn"
              aria-label={t("Overpaint this frame of {label}", { label })}
              title="Pause and draw on this frame (D)"
              onClick={drawOnFrame}
            >
              <OverpaintGlyph size={14} />
              <span>Overpaint frame</span>
            </button>
          )}
          <div className="ct-glass-menu-circle">
            <ChatCardMenu label={t("Actions for {label}", { label })} items={menuItems} fallback />
          </div>
          <button type="button" className="ct-glass-circle" onClick={onClose} aria-label="Close video" title="Close">
            <X size={16} aria-hidden />
          </button>
        </div>
      </header>
      {frameFailed && <p role="alert" className="ct-glass-pill ct-glass-pill--alert mx-auto my-0 text-xs">Couldn't read this frame.</p>}
      <div className="ct-lightbox-stage" onClick={onClose}>
        {video.src ? (
          <video
            ref={videoRef}
            src={video.src}
            controls
            autoPlay
            playsInline
            aria-label={label}
            className="max-h-full max-w-full rounded-xl shadow-2xl"
            onClick={(event) => event.stopPropagation()}
          />
        ) : (
          <span role={video.failed ? "alert" : "status"} className="ct-glass-pill px-4 py-2 text-xs text-[var(--ct-muted-fg)]">
            {video.failed ? t("Video unavailable (over 48 MB or unreadable); reveal the file to play it") : t("Loading video…")}
          </span>
        )}
      </div>
    </FullscreenOverlay>
  );
}
