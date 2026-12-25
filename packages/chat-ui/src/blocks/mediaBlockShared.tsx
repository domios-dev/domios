import { useRef, type ReactNode, type RefObject } from "react";
import { attachmentPathName, t, type DsKind } from "@codeterm/chat-core";
import { FolderOpen, Link2, Maximize2, PanelRightOpen, RefreshCw, X } from "lucide-react";
import { ChatCardMenu, copyPlainText } from "../ChatCardMenu";
import { FullscreenOverlay } from "../FullscreenOverlay";
import { revealLocalFile, REVEAL_UNAVAILABLE } from "../ImageFullscreen";
import { localArtifactOpeningAvailable } from "../localArtifactLoader";
import { observeBlockInteraction, useChatBlockHost, type ChatCardMenuItem } from "./ChatBlockHost";
import { isMediaInspectorAvailable, openMediaInspector, type MediaInspectorTarget } from "./mediaInspector";

export function formatMediaTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const paddedSecs = String(secs).padStart(2, "0");
  return hours > 0 ? `${hours}:${String(mins).padStart(2, "0")}:${paddedSecs}` : `${mins}:${paddedSecs}`;
}

export function mediaTitle(label: string | undefined, path: string): string {
  return label?.trim() || attachmentPathName(path);
}

export function useMediaInspectAction(kind: DsKind) {
  const host = useChatBlockHost();
  const canInspect = Boolean(host.inspectMedia) || isMediaInspectorAvailable();

  const inspect = (target: MediaInspectorTarget) => {
    if (host.inspectMedia) {
      host.inspectMedia(target);
      observeBlockInteraction(host, kind, "open");
      return;
    }
    if (openMediaInspector(target)) {
      observeBlockInteraction(host, kind, "open");
    }
  };

  return { canInspect, inspect };
}

export function buildMediaMenuItems({
  label,
  path,
  tabId,
  onRefresh,
}: {
  label: string;
  path?: string;
  tabId?: string;
  onRefresh?: () => void;
}): ChatCardMenuItem[] {
  const canReveal = localArtifactOpeningAvailable(tabId);
  const items: ChatCardMenuItem[] = [];
  if (path) {
    items.push({
      label: t("Reveal in file manager"),
      ariaLabel: t("Reveal {label}", { label }),
      icon: <FolderOpen size={14} aria-hidden />,
      disabled: !canReveal,
      title: canReveal ? t("Reveal in file manager") : t(REVEAL_UNAVAILABLE),
      onSelect: () => revealLocalFile(path),
    });
  }
  if (onRefresh) {
    items.push({
      label: t("Refresh"),
      ariaLabel: t("Reload {label}", { label }),
      icon: <RefreshCw size={14} aria-hidden />,
      onSelect: onRefresh,
    });
  }
  if (path) {
    items.push({
      label: t("Copy path"),
      icon: <Link2 size={14} aria-hidden />,
      onSelect: () => copyPlainText(path),
    });
  }
  return items;
}

export function MediaHeaderActions({
  label,
  path,
  tabId,
  onInspect,
  showInspect = false,
  onFullscreen,
  showFullscreen = false,
  onRefresh,
}: {
  label: string;
  path?: string;
  tabId?: string;
  onInspect?: () => void;
  showInspect?: boolean;
  onFullscreen?: () => void;
  showFullscreen?: boolean;
  onRefresh?: () => void;
}) {
  const menuItems = buildMediaMenuItems({ label, path, tabId, onRefresh });
  return (
    <div className="ct-media-card__actions">
      {showInspect && onInspect && (
        <button
          type="button"
          className="ct-media-btn"
          aria-label={t("Inspect {label}", { label })}
          title="Open in side inspector"
          onClick={onInspect}
        >
          <PanelRightOpen size={12} aria-hidden />
          <span>Inspect</span>
        </button>
      )}
      {showFullscreen && onFullscreen && (
        <button
          type="button"
          className="ct-media-icon-btn"
          aria-label={t("Fullscreen {label}", { label })}
          title="Fullscreen"
          onClick={onFullscreen}
        >
          <Maximize2 size={13} aria-hidden />
        </button>
      )}
      {menuItems.length > 0 && (
        <ChatCardMenu label={t("Actions for {label}", { label })} items={menuItems} fallback />
      )}
    </div>
  );
}

export function MediaFullscreenLightbox({
  open,
  onClose,
  returnFocusRef,
  icon,
  label,
  meta,
  path,
  tabId,
  onRefresh,
  children,
}: {
  open: boolean;
  onClose: () => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
  icon: ReactNode;
  label: string;
  meta?: string;
  path?: string;
  tabId?: string;
  onRefresh?: () => void;
  children: ReactNode;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const menuItems = buildMediaMenuItems({ label, path, tabId, onRefresh });
  return (
    <FullscreenOverlay
      panelRef={panelRef}
      variant="lightbox"
      closeButton={false}
      open={open}
      label={t("Fullscreen {label}", { label })}
      onClose={onClose}
      returnFocusRef={returnFocusRef}
      header={open && (
        <header className="ct-lightbox-header">
          <div className="ct-glass-pill ct-glass-pill--title">
            <span className="shrink-0 opacity-75" aria-hidden>{icon}</span>
            <span className="min-w-0 truncate font-medium" title={path}>{label}</span>
            {meta && <span className="hidden shrink-0 text-[11px] text-[var(--ct-muted-fg)] sm:inline">{meta}</span>}
          </div>
          <div className="ct-lightbox-cluster">
            {menuItems.length > 0 && (
              <div className="ct-glass-menu-circle">
                <ChatCardMenu label={t("Actions for {label}", { label })} items={menuItems} fallback />
              </div>
            )}
            <button
              type="button"
              className="ct-glass-circle"
              aria-label="Close fullscreen viewer"
              data-fullscreen-autofocus
              title="Close"
              onClick={onClose}
            >
              <X size={16} aria-hidden />
            </button>
          </div>
        </header>
      )}
    >
      <div className={open ? "ct-lightbox-stage ct-lightbox-stage--media" : undefined}>
        {children}
      </div>
    </FullscreenOverlay>
  );
}

export function MediaErrorNotice({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div role="alert" className="ct-media-alert">
      <span className="min-w-0 flex-1 break-words">{message}</span>
      {onRetry && (
        <button type="button" className="ct-media-btn" onClick={onRetry} aria-label="Retry loading media">
          <RefreshCw size={12} aria-hidden />
          <span>Retry</span>
        </button>
      )}
    </div>
  );
}
