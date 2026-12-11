import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { IconX } from '@tabler/icons-react';
import type { RegionComment } from '../../shared/schema';
import {
  buildCommentContextLine,
  getCommentDisplayLabel,
  getCommentDisplayState,
  getCommentTimeRange,
  useStudioStore,
} from '../../state/studio-store';
import './comments.css';

export interface CommentThreadPopoverProps {
  comment: RegionComment;
  anchorRect?: {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  } | null;
  onClose: () => void;
}

const POPOVER_WIDTH = 320;
const VIEWPORT_MARGIN = 12;
const GAP = 12;

function formatReplyTimestamp(iso: string): string {
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return new Intl.DateTimeFormat('en-US', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(d);
  } catch {
    return '';
  }
}

export const CommentThreadPopover: React.FC<CommentThreadPopoverProps> = ({
  comment,
  anchorRect,
  onClose,
}) => {
  const activeProject = useStudioStore((s) => s.activeProject);
  const commentMetaById = useStudioStore((s) => s.commentMetaById);
  const sentCommentIds = useStudioStore((s) => s.sentCommentIds);
  const resolveComment = useStudioStore((s) => s.resolveComment);
  const reopenComment = useStudioStore((s) => s.reopenComment);
  const showChangeForComment = useStudioStore((s) => s.showChangeForComment);

  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<{ left: number; top: number }>({
    left: VIEWPORT_MARGIN,
    top: VIEWPORT_MARGIN,
  });

  const displayState = getCommentDisplayState(comment, sentCommentIds);
  const stateLabel = getCommentDisplayLabel(displayState);

  const contextLine = useMemo(() => {
    const clips = activeProject?.timeline.clips ?? [];
    const range = getCommentTimeRange(comment, commentMetaById[comment.id], clips);
    return buildCommentContextLine(activeProject, {
      tIn: range.tIn,
      tOut: range.tOut,
      trackId: range.trackId,
      clipId: range.clipId,
    });
  }, [activeProject, comment, commentMetaById]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  useLayoutEffect(() => {
    const computePosition = () => {
      const vw = window.innerWidth || 1440;
      const vh = window.innerHeight || 900;
      const el = popoverRef.current;
      const popW = el ? el.offsetWidth || POPOVER_WIDTH : POPOVER_WIDTH;
      const popH = el ? el.offsetHeight || 220 : 220;

      // Resolve anchor element dynamically from frame pin or ruler pin if anchorRect wasn't passed
      let rect = anchorRect ?? null;
      if (!rect && typeof document !== 'undefined') {
        const pinEl =
          document.querySelector<HTMLElement>(`[data-testid="frame-pin-${comment.id}"]`) ??
          document.querySelector<HTMLElement>(`[data-testid="ruler-pin-${comment.id}"]`);
        if (pinEl) {
          const r = pinEl.getBoundingClientRect();
          rect = {
            left: r.left,
            top: r.top,
            right: r.right,
            bottom: r.bottom,
            width: r.width,
            height: r.height,
          };
        }
      }

      let left: number;
      let top: number;

      if (rect) {
        if (rect.right + GAP + popW <= vw - VIEWPORT_MARGIN) {
          left = rect.right + GAP;
        } else if (rect.left - GAP - popW >= VIEWPORT_MARGIN) {
          left = rect.left - GAP - popW;
        } else {
          left = Math.max(VIEWPORT_MARGIN, Math.min(vw - popW - VIEWPORT_MARGIN, rect.left));
        }

        if (rect.top + popH <= vh - VIEWPORT_MARGIN) {
          top = Math.max(VIEWPORT_MARGIN, rect.top);
        } else if (rect.top - GAP - popH >= VIEWPORT_MARGIN) {
          top = rect.top - GAP - popH;
        } else {
          top = Math.max(VIEWPORT_MARGIN, vh - popH - VIEWPORT_MARGIN);
        }
      } else {
        left = Math.max(VIEWPORT_MARGIN, vw - popW - 310);
        top = 56;
      }

      setCoords({
        left: Math.round(Math.max(VIEWPORT_MARGIN, Math.min(vw - popW - VIEWPORT_MARGIN, left))),
        top: Math.round(Math.max(VIEWPORT_MARGIN, Math.min(vh - popH - VIEWPORT_MARGIN, top))),
      });
    };

    computePosition();
    window.addEventListener('resize', computePosition);
    return () => window.removeEventListener('resize', computePosition);
  }, [anchorRect, comment.id, comment.replies.length]);

  const canShowChange = Boolean(
    comment.resolvedRevision !== undefined || comment.clipId,
  );

  return (
    <div
      ref={popoverRef}
      role="dialog"
      aria-label="Ask thread"
      data-testid={`comment-thread-${comment.id}`}
      data-agent-id={`comment:${comment.id}`}
      className="vs-comment-popover"
      style={{
        left: `${coords.left}px`,
        top: `${coords.top}px`,
      }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="vs-comment-thread-header">
        <div className="flex min-w-0 items-center gap-2">
          <span className="vs-status shrink-0">
            {displayState !== 'resolved' && (
              <span
                className={`vs-status-dot ${
                  displayState === 'working'
                    ? 'vs-status-dot-accent ct-run-breathe'
                    : displayState === 'replied'
                      ? 'vs-status-dot-ok'
                      : displayState === 'sent'
                        ? 'vs-status-dot-accent'
                        : 'vs-status-dot-muted'
                }`}
                aria-hidden="true"
              />
            )}
            <span>{stateLabel}</span>
          </span>
          <span
            className="vs-mono vs-muted truncate text-[11px]"
            title={contextLine}
          >
            {contextLine}
          </span>
        </div>
        <button
          type="button"
          className="vs-btn vs-btn-ghost vs-btn-icon shrink-0"
          style={{ width: '24px', height: '24px', minWidth: '24px' }}
          aria-label="Close comment thread"
          onClick={onClose}
        >
          <IconX size={14} stroke={1.75} />
        </button>
      </div>

      <div className="vs-comment-thread-body">
        <p className="vs-comment-thread-text">{comment.text}</p>

        {comment.replies.length > 0 && (
          <div className="vs-comment-thread-replies">
            {comment.replies.map((reply) => (
              <div key={reply.id} className="vs-comment-thread-reply">
                <div className="vs-comment-thread-reply-meta">
                  <span>
                    {reply.author?.name ||
                      (reply.author?.kind === 'owner' ? 'Owner' : 'Agent')}
                  </span>
                  <span className="vs-mono">{formatReplyTimestamp(reply.at)}</span>
                </div>
                <p className="vs-comment-thread-text">{reply.text}</p>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="vs-comment-thread-footer">
        <div>
          {canShowChange && (
            <button
              type="button"
              data-testid="comment-show-change"
              className="vs-btn vs-btn-ghost"
              onClick={() => {
                showChangeForComment(comment.id);
                onClose();
              }}
            >
              Show change
            </button>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {comment.status === 'resolved' ? (
            <button
              type="button"
              data-testid="comment-reopen-btn"
              className="vs-btn"
              onClick={() => void reopenComment(comment.id)}
            >
              Reopen
            </button>
          ) : (
            <button
              type="button"
              data-testid="comment-resolve-btn"
              className="vs-btn"
              onClick={() => void resolveComment(comment.id)}
            >
              Resolve
            </button>
          )}
        </div>
      </div>
    </div>
  );
};

export default CommentThreadPopover;
