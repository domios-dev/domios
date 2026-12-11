import { useRef, type RefObject } from "react";
import { Film, FolderOpen, Link2, X } from "lucide-react";
import { ChatCardMenu, copyPlainText } from "./ChatCardMenu";
import { FullscreenOverlay } from "./FullscreenOverlay";
import { localArtifactOpeningAvailable } from "./localArtifactLoader";
import { revealLocalFile, REVEAL_UNAVAILABLE } from "./ImageFullscreen";
import { useLocalVideo } from "./localVideo";
import type { ChatCardMenuItem } from "./blocks/ChatBlockHost";

export function VideoFullscreen({ label, path, anchorRef, onClose }: {
  label: string;
  path: string;
  anchorRef: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const video = useLocalVideo(path, true);
  const canReveal = localArtifactOpeningAvailable();
  const menuItems: ChatCardMenuItem[] = [
    {
      label: "Reveal in file manager",
      ariaLabel: `Reveal ${label}`,
      icon: <FolderOpen size={14} aria-hidden />,
      disabled: !canReveal,
      title: canReveal ? "Reveal in file manager" : REVEAL_UNAVAILABLE,
      onSelect: () => revealLocalFile(path),
    },
    {
      label: "Copy path",
      icon: <Link2 size={14} aria-hidden />,
      onSelect: () => copyPlainText(path),
    },
  ];
  return (
    <FullscreenOverlay panelRef={panelRef} variant="lightbox" closeButton={false} label={`Video ${label}`} onClose={onClose} returnFocusRef={anchorRef}>
      <header className="ct-lightbox-header shrink-0">
        <div className="ct-glass-pill ct-glass-pill--title">
          <Film size={14} aria-hidden className="shrink-0 opacity-75" />
          <span className="min-w-0 truncate font-medium" title={path}>{label}</span>
        </div>
        <div className="ct-lightbox-cluster">
          <div className="ct-glass-menu-circle">
            <ChatCardMenu label={`Actions for ${label}`} items={menuItems} fallback />
          </div>
          <button type="button" className="ct-glass-circle" onClick={onClose} aria-label="Close video" title="Close">
            <X size={16} aria-hidden />
          </button>
        </div>
      </header>
      <div className="ct-lightbox-stage" onClick={onClose}>
        {video.src ? (
          <video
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
            {video.failed ? "Video unavailable (over 48 MB or unreadable); reveal the file to play it" : "Loading video…"}
          </span>
        )}
      </div>
    </FullscreenOverlay>
  );
}
