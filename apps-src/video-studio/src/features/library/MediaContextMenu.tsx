import React, { useEffect, useRef, useState } from 'react';
import {
  IconCopy,
  IconExternalLink,
  IconFolderOpen,
  IconLibraryPhoto,
  IconMessagePlus,
} from '@tabler/icons-react';
import {
  canRevealInFolder,
  formatLinkedAppName,
  openLinkedApp,
  revealPathViaHost,
  subscribeRevealCapability,
} from '../../bridge/domios-bridge';
import type { AppLink } from '../../shared/schema';

export interface MediaContextTarget {
  id: string;
  name: string;
  source: 'library' | 'timeline' | 'preview';
  absPath?: string | null;
  relPath?: string | null;
  libraryDisplayPath?: string | null;
  libraryItemId?: string | null;
  rendersDirAbsPath?: string | null;
  appLink?: AppLink | null;
}

export interface MediaContextMenuProps {
  open: boolean;
  clientX: number;
  clientY: number;
  target: MediaContextTarget | null;
  onClose: () => void;
  onOpenInLibrary?: (itemId: string) => void;
  onOpenLinkedApp?: (target: MediaContextTarget) => void;
  onUseOnTimeline?: (target: MediaContextTarget) => void;
  onExportRoughCut?: () => void | Promise<unknown>;
  exportRoughCutBusy?: boolean;
  onNotify?: (message: string) => void;
}

async function copyClipboardSafe(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

export const MediaContextMenu: React.FC<MediaContextMenuProps> = ({
  open,
  clientX,
  clientY,
  target,
  onClose,
  onOpenInLibrary,
  onOpenLinkedApp,
  onUseOnTimeline,
  onExportRoughCut,
  exportRoughCutBusy = false,
  onNotify,
}) => {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [revealSupported, setRevealSupported] = useState(() => canRevealInFolder());

  useEffect(() => {
    setRevealSupported(canRevealInFolder());
    return subscribeRevealCapability(() => {
      setRevealSupported(canRevealInFolder());
    });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    const onMouseDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('mousedown', onMouseDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('mousedown', onMouseDown);
    };
  }, [open, onClose]);

  if (!open || !target) return null;

  const revealPath = target.absPath || target.rendersDirAbsPath || null;
  const showReveal = Boolean(revealSupported && revealPath);
  const copyFullPath = target.absPath || target.relPath || null;

  const vw = typeof window !== 'undefined' ? window.innerWidth : 1440;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 900;
  const linkedAppLabel = target.appLink
    ? target.appLink.app.trim()
      ? `Open in ${formatLinkedAppName(target.appLink.app)}`
      : 'Open linked audio'
    : null;
  const menuW = 216;
  const menuH = 140 + (target.appLink ? 34 : 0);
  const left = Math.max(8, Math.min(vw - menuW - 8, clientX));
  const top = Math.max(8, Math.min(vh - menuH - 8, clientY));

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label={`Media actions for ${target.name}`}
      data-testid="media-context-menu"
      data-agent-id={`${target.id}:menu`}
      className="vs-media-ctx-menu"
      style={{ left: `${Math.round(left)}px`, top: `${Math.round(top)}px` }}
      onClick={(e) => e.stopPropagation()}
    >
      {target.appLink && linkedAppLabel && (
        <button
          type="button"
          role="menuitem"
          data-testid="media-ctx-open-linked-app"
          className="vs-media-ctx-item"
          onClick={async () => {
            onClose();
            if (onOpenLinkedApp) {
              onOpenLinkedApp(target);
              return;
            }
            const res = await openLinkedApp(target.appLink!.app, target.appLink!.project);
            if (!res.opened && res.fallbackComment) {
              onNotify?.(res.fallbackComment);
            }
          }}
        >
          <IconExternalLink size={14} stroke={1.75} />
          <span>{linkedAppLabel}</span>
        </button>
      )}
      {showReveal && revealPath && (
        <button
          type="button"
          role="menuitem"
          data-testid="media-ctx-show-in-folder"
          className="vs-media-ctx-item"
          onClick={async () => {
            onClose();
            const res = await revealPathViaHost(revealPath);
            if (!res.ok) {
              if (res.localOnly) {
                onNotify?.('Show in folder is only available locally. Use Copy path instead.');
              } else {
                onNotify?.('Could not open folder.');
              }
            }
          }}
        >
          <IconFolderOpen size={14} stroke={1.75} />
          <span>Show in folder</span>
        </button>
      )}

      {copyFullPath && (
        <button
          type="button"
          role="menuitem"
          data-testid="media-ctx-copy-path"
          className="vs-media-ctx-item"
          onClick={async () => {
            onClose();
            await copyClipboardSafe(copyFullPath);
            onNotify?.('Copied path');
          }}
        >
          <IconCopy size={14} stroke={1.75} />
          <span>Copy path</span>
        </button>
      )}

      {target.source !== 'library' && target.libraryItemId && onOpenInLibrary && (
        <button
          type="button"
          role="menuitem"
          data-testid="media-ctx-open-in-library"
          className="vs-media-ctx-item"
          onClick={() => {
            onClose();
            onOpenInLibrary(target.libraryItemId!);
          }}
        >
          <IconLibraryPhoto size={14} stroke={1.75} />
          <span>Open in Library</span>
        </button>
      )}

      {target.source === 'library' && onUseOnTimeline && (
        <button
          type="button"
          role="menuitem"
          data-testid="media-ctx-use-on-timeline"
          className="vs-media-ctx-item"
          onClick={() => {
            onClose();
            onUseOnTimeline(target);
          }}
        >
          <IconMessagePlus size={14} stroke={1.75} />
          <span>Ask to place on timeline</span>
        </button>
      )}
    </div>
  );
};

export default MediaContextMenu;
