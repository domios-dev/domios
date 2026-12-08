import React, { useEffect, useId, useRef, useState } from 'react';
import { IconX } from '@tabler/icons-react';
import type { StudioConfigResponse } from './api';

export interface SettingsSheetProps {
  open: boolean;
  config: StudioConfigResponse | null;
  loading?: boolean;
  saving?: boolean;
  error?: string | null;
  onClose: () => void;
  onCommitProjectsRoot: (projectsRoot: string) => Promise<void> | void;
  onClearError?: () => void;
}

/**
 * Right-side Settings sheet with live Projects folder configuration
 * (Video Studio ProjectsFolderField parity).
 */
export function SettingsSheet({
  open,
  config,
  loading = false,
  saving = false,
  error = null,
  onClose,
  onCommitProjectsRoot,
  onClearError,
}: SettingsSheetProps): React.ReactElement | null {
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const savedValue = config?.projectsRoot ?? './projects';
  const pinned = config?.projectsDirPinned === true;
  const [draft, setDraft] = useState(savedValue);
  const committingRef = useRef(false);

  useEffect(() => {
    setDraft(savedValue);
  }, [savedValue, open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && e.target !== inputRef.current) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const commit = () => {
    if (pinned || loading || saving || committingRef.current || !config) return;
    const next = draft.trim() || './projects';
    if (next === savedValue) {
      setDraft(savedValue);
      return;
    }
    committingRef.current = true;
    void Promise.resolve(onCommitProjectsRoot(next))
      .catch(() => {
        // Error state is managed by the caller and shown inline.
      })
      .finally(() => {
        committingRef.current = false;
      });
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Settings"
      data-agent-id="settings-sheet"
      data-testid="settings-sheet"
      className="aus-sheet-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="aus-sheet">
        <div className="aus-panel-header" style={{ height: '40px', padding: '0 12px' }}>
          <span className="text-[13px] font-semibold">Settings</span>
          <button
            type="button"
            className="aus-btn aus-btn-ghost aus-btn-icon"
            aria-label="Close settings"
            onClick={onClose}
          >
            <IconX size={14} stroke={1.75} aria-hidden="true" />
          </button>
        </div>

        <div className="flex flex-1 flex-col gap-4 overflow-y-auto p-4 text-xs">
          <div className="aus-settings-field" data-testid="settings-projects-folder">
            <label className="text-[12px] font-medium" htmlFor={inputId}>
              Projects folder
            </label>
            <input
              ref={inputRef}
              id={inputId}
              type="text"
              className="aus-settings-input aus-mono"
              value={pinned && config ? config.projectsDir : draft}
              disabled={pinned || loading || saving || !config}
              spellCheck={false}
              placeholder="./projects"
              onChange={(e) => {
                setDraft(e.target.value);
                onClearError?.();
              }}
              onBlur={commit}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commit();
                  e.currentTarget.blur();
                } else if (e.key === 'Escape') {
                  // Escape reverts typing and must not also close Settings.
                  e.preventDefault();
                  e.stopPropagation();
                  setDraft(savedValue);
                  onClearError?.();
                }
              }}
            />
            <span className="aus-muted text-[11px] leading-relaxed">
              {pinned
                ? 'This folder was set when the studio started, so it can’t be changed here.'
                : 'A relative path starts in the studio’s data folder. Changing it doesn’t move existing projects; the project list shows what’s in the new folder.'}
            </span>
            {config && !pinned && (
              <span className="aus-muted text-[11px] leading-relaxed" data-testid="settings-projects-in-use">
                In use: <span className="aus-mono break-all">{config.projectsDir}</span>
              </span>
            )}
            {error && (
              <p role="alert" className="text-[11px]" style={{ color: 'var(--ct-err)' }} data-testid="settings-projects-error">
                {error}
              </p>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
