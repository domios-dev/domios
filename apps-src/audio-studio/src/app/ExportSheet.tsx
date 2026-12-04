import React, { useEffect, useRef, useState } from 'react';
import { IconCheck, IconCopy, IconDownload, IconFolder, IconX } from '@tabler/icons-react';
import type { ProjectDoc, RenderManifest } from '../shared/contract';
import { canRevealPath, copyTextToClipboard, revealPathInFolder } from './domios';
import { formatBpm, formatDbfs, formatLoudness, formatLufs, formatSampleRate, plural } from './format';

export interface RevealPathButtonProps {
  filePath: string;
  testId?: string;
  compact?: boolean;
}

/**
 * Owner-gesture button to reveal a produced file in the OS file manager,
 * falling back to "Copy path" whenever revealPath is missing, remote, or refused.
 */
export function RevealPathButton({
  filePath,
  testId = 'reveal-path-btn',
  compact = false,
}: RevealPathButtonProps): React.ReactElement {
  const [fallbackToCopy, setFallbackToCopy] = useState<boolean>(() => !canRevealPath());
  const [busy, setBusy] = useState<boolean>(false);
  const [copied, setCopied] = useState<boolean>(false);
  const [fallbackNote, setFallbackNote] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setFallbackToCopy(!canRevealPath());
    setCopied(false);
    setFallbackNote(null);
  }, [filePath]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const handleRevealClick = async () => {
    if (busy) return;
    setBusy(true);
    setFallbackNote(null);
    try {
      const res = await revealPathInFolder(filePath);
      if (!res.ok) {
        setFallbackToCopy(true);
        setFallbackNote(
          `Could not open this folder: ${[res.error, res.message].filter(Boolean).join(' — ') || 'unknown host error'}. Copy the path instead.`,
        );
      }
    } finally {
      setBusy(false);
    }
  };

  const handleCopyClick = async () => {
    const copiedPath = await copyTextToClipboard(filePath);
    if (!copiedPath) {
      setCopied(false);
      setFallbackNote('Could not copy the path.');
      return;
    }
    setFallbackNote(null);
    setCopied(true);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => {
      setCopied(false);
    }, 1500);
  };

  const btnStyle = compact ? { height: '24px', padding: '0 8px', fontSize: '11px' } : undefined;

  return (
    <div className="flex flex-col items-start gap-1">
      {fallbackToCopy ? (
        <button
          type="button"
          className="aus-btn aus-btn-quiet shrink-0"
          style={btnStyle}
          data-testid={testId}
          data-mode="copy"
          title={filePath}
          onClick={() => void handleCopyClick()}
        >
          {copied ? (
            <IconCheck size={12} stroke={2} aria-hidden="true" />
          ) : (
            <IconCopy size={12} stroke={1.75} aria-hidden="true" />
          )}
          <span>{copied ? 'Copied' : 'Copy path'}</span>
        </button>
      ) : (
        <button
          type="button"
          className="aus-btn aus-btn-quiet shrink-0"
          style={btnStyle}
          data-testid={testId}
          data-mode="reveal"
          disabled={busy}
          title={filePath}
          onClick={() => void handleRevealClick()}
        >
          <IconFolder size={12} stroke={1.75} aria-hidden="true" />
          <span>Show in folder</span>
        </button>
      )}
      {fallbackNote && (
        <p className="aus-muted text-[11px]" data-testid={`${testId}-note`}>
          {fallbackNote}
        </p>
      )}
    </div>
  );
}

export function defaultExportPath(title: string, slug: string): string {
  const safe = title.normalize('NFC').replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/[. ]+$/g, '').slice(0, 120).replace(/[. ]+$/g, '');
  const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
  const name = safe && !reserved.test(safe) ? safe : slug && !reserved.test(slug) ? slug : 'audio-export';
  return `exports/${name}.wav`;
}

export interface ExportResult {
  ok: boolean;
  message: string;
  absolutePath?: string;
  downloadUrl?: string;
}

export interface ExportSheetProps {
  open: boolean;
  doc: ProjectDoc | null;
  latestRender?: Pick<RenderManifest, 'loudnessLufs' | 'peakDbfs'> | null;
  onClose: () => void;
  onExport: (opts: { out: string; bits: 16 | 24 | 32; stems: boolean }) => Promise<ExportResult>;
}

/**
 * Video Studio-style right-side Export sheet.
 */
export function ExportSheet({
  open,
  doc,
  latestRender,
  onClose,
  onExport,
}: ExportSheetProps): React.ReactElement | null {
  const [bits, setBits] = useState<16 | 24 | 32>(24);
  const [stems, setStems] = useState<boolean>(false);
  const [outPath, setOutPath] = useState<string>('');
  const [busy, setBusy] = useState<boolean>(false);
  const [status, setStatus] = useState<ExportResult | null>(null);

  useEffect(() => {
    if (open && doc) {
      setOutPath(defaultExportPath(doc.title, doc.slug));
      setStatus(null);
    }
  }, [open, doc?.slug, doc?.title]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open || !doc) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const trimmed = outPath.trim() || defaultExportPath(doc.title, doc.slug);
    setBusy(true);
    setStatus(null);
    try {
      const res = await onExport({ out: trimmed, bits, stems });
      setStatus(res);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Export audio"
      data-agent-id="export-sheet"
      data-testid="export-sheet"
      className="aus-sheet-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <form onSubmit={(e) => void handleSubmit(e)} className="aus-sheet">
        <div className="aus-panel-header" style={{ height: '40px', padding: '0 12px' }}>
          <span className="text-[13px] font-semibold">Export</span>
          <button
            type="button"
            className="aus-btn aus-btn-ghost aus-btn-icon"
            aria-label="Close export sheet"
            onClick={onClose}
          >
            <IconX size={14} stroke={1.75} aria-hidden="true" />
          </button>
        </div>

        <div className="flex flex-1 flex-col gap-4 overflow-y-auto p-4 text-xs">
          <div className="flex flex-col gap-1 border-b pb-3 aus-border">
            <div className="text-[13px] font-semibold">{doc.title}</div>
            <div className="aus-muted aus-mono">
              {formatSampleRate(doc.sampleRate)} · {formatBpm(doc.tempo.bpm)} · {plural(doc.bars, 'bar')}
            </div>
            {(() => {
              let loudnessText: string | null = null;
              if (
                latestRender &&
                Number.isFinite(latestRender.loudnessLufs) &&
                Number.isFinite(latestRender.peakDbfs)
              ) {
                loudnessText = formatLoudness(latestRender.loudnessLufs, latestRender.peakDbfs);
              } else if (doc.master?.targetLufs !== undefined && doc.master?.limit?.ceilingDb !== undefined) {
                loudnessText = formatLoudness(doc.master.targetLufs, doc.master.limit.ceilingDb);
              } else if (doc.master?.targetLufs !== undefined) {
                loudnessText = formatLufs(doc.master.targetLufs);
              } else if (doc.master?.limit?.ceilingDb !== undefined) {
                loudnessText = formatDbfs(doc.master.limit.ceilingDb);
              }
              if (!loudnessText) return null;
              return (
                <div className="mt-1 flex items-baseline justify-between gap-2 text-xs" data-testid="export-loudness">
                  <span className="aus-muted">Loudness</span>
                  <span className="aus-mono" style={{ color: 'var(--ct-fg)' }}>
                    {loudnessText}
                  </span>
                </div>
              );
            })()}
          </div>

          {latestRender && latestRender.peakDbfs > 0 && (
            <div role="status" className="flex flex-col gap-1 text-xs">
              <span>Peaks go above 0 dBFS, so this export will clip. Press Ctrl+Shift+A to ask about it.</span>
            </div>
          )}
          <div className="flex flex-col gap-1.5">
            <span className="aus-muted">Bit depth</span>
            <div className="aus-segmented w-full" role="radiogroup" aria-label="Bit depth">
              {([16, 24, 32] as const).map((b) => (
                <button
                  key={b}
                  type="button"
                  role="radio"
                  aria-checked={bits === b}
                  className={`aus-segmented-btn aus-mono flex-1${bits === b ? ' is-selected' : ''}`}
                  onClick={() => setBits(b)}
                >
                  {b}-bit WAV
                </button>
              ))}
            </div>
          </div>

          <label className="flex flex-col gap-1">
            <span className="aus-muted">Output file</span>
            <input
              type="text"
              aria-label="Output file"
              value={outPath}
              onChange={(e) => setOutPath(e.target.value)}
              className="aus-mono rounded border px-2.5 py-1.5 text-xs aus-border"
              style={{
                background: 'var(--ct-surface)',
                color: 'var(--ct-fg)',
              }}
            />
          </label>

          <label className="flex items-center gap-2 select-none">
            <input
              type="checkbox"
              checked={stems}
              onChange={(e) => setStems(e.target.checked)}
              style={{ accentColor: 'var(--ct-accent)' }}
            />
            <span>Include per-track stems ({plural(doc.lanes.length, 'track')})</span>
          </label>

          {status && (
            <div
              role="status"
              data-testid="export-status"
              className="flex flex-col gap-2 rounded border px-3 py-2 text-xs aus-border"
              style={{ background: 'var(--ct-surface)' }}
            >
              <div className="flex items-center gap-2">
                <span
                  className={`aus-dot ${status.ok ? 'aus-dot-ok' : 'aus-dot-failed'}`}
                  aria-hidden="true"
                />
                <span className="min-w-0 break-words">{status.message}</span>
              </div>
              {status.ok && status.downloadUrl && <a className="aus-btn aus-btn-quiet" href={status.downloadUrl} download>Download WAV</a>}
              {status.ok && status.absolutePath && (
                <RevealPathButton filePath={status.absolutePath} testId="export-reveal-btn" compact />
              )}
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2 border-t px-4 py-3 aus-border">
          <button type="submit" className="aus-btn aus-btn-primary" disabled={busy}>
            <IconDownload size={13} stroke={1.75} aria-hidden="true" />
            <span>{busy ? 'Exporting…' : 'Export WAV'}</span>
          </button>
        </div>
      </form>
    </div>
  );
}
