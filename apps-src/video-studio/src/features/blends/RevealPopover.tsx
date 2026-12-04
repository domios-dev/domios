import React, { useEffect, useRef, useState } from 'react';
import { IconX } from '@tabler/icons-react';
import type { ClayReveal, RevealDirection } from '../../shared/schema';
import './blends.css';

export interface RevealPopoverProps {
  open: boolean;
  anchorRect: { left: number; top: number; bottom: number; right: number } | null;
  reveal: ClayReveal | null | undefined;
  defaultStartFrame: number;
  fps: number;
  onApply: (reveal: ClayReveal | null) => Promise<void> | void;
  onClose: () => void;
}

export const RevealPopover: React.FC<RevealPopoverProps> = ({
  open,
  anchorRect,
  reveal,
  defaultStartFrame,
  fps,
  onApply,
  onClose,
}) => {
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const inFlightRef = useRef(false);
  const pendingCommitRef = useRef<{ hasPending: boolean; value: ClayReveal | null }>({
    hasPending: false,
    value: null,
  });
  const [enabled, setEnabled] = useState<boolean>(Boolean(reveal?.enabled ?? false));
  const [startFrame, setStartFrame] = useState<number>(reveal?.startFrame ?? defaultStartFrame);
  const [lengthFrames, setLengthFrames] = useState<number>(
    reveal?.lengthFrames ??
      (reveal?.endFrame !== undefined && reveal?.startFrame !== undefined
        ? Math.max(1, reveal.endFrame - reveal.startFrame)
        : Math.max(12, Math.round(fps * 1.0))),
  );
  const [direction, setDirection] = useState<RevealDirection>(reveal?.direction ?? 'se');

  useEffect(() => {
    if (!open) return;
    setEnabled(Boolean(reveal?.enabled));
    setStartFrame(reveal?.startFrame ?? defaultStartFrame);
    setLengthFrames(
      reveal?.lengthFrames ??
        (reveal?.endFrame !== undefined && reveal?.startFrame !== undefined
          ? Math.max(1, reveal.endFrame - reveal.startFrame)
          : Math.max(12, Math.round(fps * 1.0))),
    );
    setDirection(reveal?.direction ?? 'se');
  }, [open, reveal, defaultStartFrame, fps]);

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
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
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

  if (!open) return null;

  const vw = typeof window !== 'undefined' ? window.innerWidth : 1440;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 900;
  const popW = 240;
  const popH = 186;
  const left = anchorRect
    ? Math.max(12, Math.min(vw - popW - 12, anchorRect.right - popW))
    : Math.max(12, vw - popW - 24);
  const top = anchorRect
    ? anchorRect.bottom + 8 + popH <= vh
      ? anchorRect.bottom + 8
      : Math.max(12, anchorRect.top - popH - 8)
    : 84;

  const flushCommitQueue = async (initialValue: ClayReveal | null) => {
    if (inFlightRef.current) {
      pendingCommitRef.current = { hasPending: true, value: initialValue };
      return;
    }
    inFlightRef.current = true;
    let current: ClayReveal | null = initialValue;
    try {
      while (true) {
        await onApply(current);
        if (!pendingCommitRef.current.hasPending) break;
        current = pendingCommitRef.current.value;
        pendingCommitRef.current = { hasPending: false, value: null };
      }
    } finally {
      inFlightRef.current = false;
    }
  };

  const commitImmediate = (
    nextEnabled: boolean,
    nextStart: number,
    nextLen: number,
    nextDir: RevealDirection,
  ) => {
    if (!nextEnabled) {
      void flushCommitQueue(null);
      return;
    }
    const safeStart = Math.max(0, Math.round(Number(nextStart) || 0));
    const safeLen = Math.max(1, Math.round(Number(nextLen) || 24));
    void flushCommitQueue({
      enabled: true,
      startFrame: safeStart,
      endFrame: safeStart + safeLen,
      lengthFrames: safeLen,
      direction: nextDir,
      ...(reveal?.bandWidth !== undefined ? { bandWidth: reveal.bandWidth } : {}),
      ...(reveal?.clayMediaId ? { clayMediaId: reveal.clayMediaId } : {}),
    });
  };

  return (
    <div
      ref={popoverRef}
      role="dialog"
      aria-label="Diagonal reveal"
      data-testid="reveal-popover"
      data-agent-id="reveal-popover"
      className="vs-reveal-popover"
      style={{ left: `${Math.round(left)}px`, top: `${Math.round(top)}px` }}
    >
      <div className="vs-reveal-popover-head">
        <span className="vs-reveal-popover-title">Diagonal reveal</span>
        <button
          type="button"
          className="vs-btn vs-btn-ghost vs-btn-icon"
          style={{ width: '22px', height: '22px', minWidth: '22px' }}
          aria-label="Close reveal popover"
          onClick={onClose}
        >
          <IconX size={13} stroke={1.75} />
        </button>
      </div>

      <div className="flex flex-col gap-2.5">
        <label className="flex cursor-pointer items-center justify-between gap-2 text-[12px]">
          <span className="vs-field-label">Enabled</span>
          <input
            type="checkbox"
            data-testid="reveal-enabled-checkbox"
            checked={enabled}
            onChange={(e) => {
              const nextEnabled = e.target.checked;
              setEnabled(nextEnabled);
              commitImmediate(nextEnabled, startFrame, lengthFrames, direction);
            }}
          />
        </label>

        <div className="vs-reveal-field-grid">
          <label className="flex flex-col gap-1">
            <span className="vs-field-label">Start frame</span>
            <input
              type="number"
              min={0}
              step={1}
              data-testid="reveal-start-frame-input"
              className="vs-input vs-mono"
              value={startFrame}
              onChange={(e) => {
                const nextStart = Math.max(0, Math.round(Number(e.target.value) || 0));
                setStartFrame(nextStart);
                setEnabled(true);
                commitImmediate(true, nextStart, lengthFrames, direction);
              }}
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="vs-field-label">Length frames</span>
            <input
              type="number"
              min={1}
              step={1}
              data-testid="reveal-length-frames-input"
              className="vs-input vs-mono"
              value={lengthFrames}
              onChange={(e) => {
                const nextLen = Math.max(1, Math.round(Number(e.target.value) || 1));
                setLengthFrames(nextLen);
                setEnabled(true);
                commitImmediate(true, startFrame, nextLen, direction);
              }}
            />
          </label>
        </div>

        <div className="flex flex-col gap-1">
          <span className="vs-field-label">Direction</span>
          <div
            className="vs-segmented w-full"
            role="radiogroup"
            aria-label="Reveal direction"
            style={{ height: '26px', padding: '1px' }}
          >
            <button
              type="button"
              role="radio"
              aria-checked={direction === 'se'}
              data-testid="reveal-dir-se"
              className={`vs-segmented-btn flex-1 ${direction === 'se' ? 'is-selected' : ''}`}
              style={{ height: '22px' }}
              onClick={() => {
                setDirection('se');
                setEnabled(true);
                commitImmediate(true, startFrame, lengthFrames, 'se');
              }}
            >
              SE
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={direction === 'sw'}
              data-testid="reveal-dir-sw"
              className={`vs-segmented-btn flex-1 ${direction === 'sw' ? 'is-selected' : ''}`}
              style={{ height: '22px' }}
              onClick={() => {
                setDirection('sw');
                setEnabled(true);
                commitImmediate(true, startFrame, lengthFrames, 'sw');
              }}
            >
              SW
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default RevealPopover;
