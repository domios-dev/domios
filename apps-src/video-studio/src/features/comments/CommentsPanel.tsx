import React, { useMemo, useState } from 'react';
import { API_ROUTES } from '../../shared/api-contract';
import {
  formatCommentTimeRange,
  getCommentDisplayLabel,
  getCommentDisplayState,
  getCommentTimeRange,
  truncateReplyBubble,
  useStudioStore,
  type CommentDisplayState,
} from '../../state/studio-store';
import './comments.css';

type CommentsFilter = 'open' | 'resolved';

function renderStateIndicator(state: CommentDisplayState) {
  const label = getCommentDisplayLabel(state);
  if (state === 'resolved') {
    return (
      <span className="vs-status" data-comment-state="resolved">
        <span>{label}</span>
      </span>
    );
  }
  const dotClass =
    state === 'working'
      ? 'vs-status-dot-accent ct-run-breathe'
      : state === 'replied'
        ? 'vs-status-dot-ok'
        : state === 'sent'
          ? 'vs-status-dot-accent'
          : 'vs-status-dot-muted';

  return (
    <span className="vs-status" data-comment-state={state}>
      <span className={`vs-status-dot ${dotClass}`} aria-hidden="true" />
      <span>{label}</span>
    </span>
  );
}

export const CommentsPanel: React.FC = () => {
  const activeProject = useStudioStore((s) => s.activeProject);
  const comments = useStudioStore((s) => s.comments);
  const commentMetaById = useStudioStore((s) => s.commentMetaById);
  const sentCommentIds = useStudioStore((s) => s.sentCommentIds);
  const selectedCommentId = useStudioStore((s) => s.selectedCommentId);
  const controllerTabId = useStudioStore((s) => s.controllerTabId);
  const controllerTabTitle = useStudioStore((s) => s.controllerTabTitle);

  const jumpToComment = useStudioStore((s) => s.jumpToComment);
  const setHoveredCommentId = useStudioStore((s) => s.setHoveredCommentId);
  const resolveComment = useStudioStore((s) => s.resolveComment);
  const reopenComment = useStudioStore((s) => s.reopenComment);
  const showChangeForComment = useStudioStore((s) => s.showChangeForComment);

  const [filter, setFilter] = useState<CommentsFilter>('open');
  const [failedStillIds, setFailedStillIds] = useState<Record<string, boolean>>({});

  const clips = activeProject?.timeline.clips ?? [];
  const projectSlug = activeProject?.metadata.slug ?? '';

  const filteredComments = useMemo(() => {
    return comments.filter((c) =>
      filter === 'open' ? c.status !== 'resolved' : c.status === 'resolved',
    );
  }, [comments, filter]);

  const isConnected = Boolean(controllerTabId);
  const controllerName = controllerTabTitle || 'agent';

  return (
    <div
      data-testid="comments-panel"
      data-agent-id="comments"
      className="vs-comments-panel"
    >
      {/* Connection Status Header */}
      <div
        data-testid="comments-connection-header"
        className="vs-comments-connection"
      >
        <span
          className={`vs-status-dot ${
            isConnected ? 'vs-status-dot-ok' : 'vs-status-dot-muted'
          }`}
          aria-hidden="true"
        />
        <span className="vs-comments-connection-text">
          {isConnected
            ? `Questions go to ${controllerName}`
            : 'Not connected, saved for later'}
        </span>
      </div>

      {/* Open / Resolved Segmented Filter */}
      <div
        className="vs-segmented w-full"
        role="tablist"
        aria-label="Filter questions"
      >
        <button
          type="button"
          role="tab"
          aria-selected={filter === 'open'}
          data-testid="comments-filter-open"
          className={`vs-segmented-btn flex-1 ${filter === 'open' ? 'is-selected' : ''}`}
          onClick={() => setFilter('open')}
        >
          Open
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={filter === 'resolved'}
          data-testid="comments-filter-resolved"
          className={`vs-segmented-btn flex-1 ${filter === 'resolved' ? 'is-selected' : ''}`}
          onClick={() => setFilter('resolved')}
        >
          Resolved
        </button>
      </div>

      {/* Question List */}
      {filteredComments.length === 0 ? (
        <div className="vs-muted p-5 text-center text-[12px]">
          {filter === 'open'
            ? 'No open questions yet. Press Ctrl+Shift+A to ask about the frame or timeline.'
            : 'No resolved questions yet.'}
        </div>
      ) : (
        <div className="vs-comments-list">
          {filteredComments.map((comment) => {
            const displayState = getCommentDisplayState(comment, sentCommentIds);
            const range = getCommentTimeRange(
              comment,
              commentMetaById[comment.id],
              clips,
            );
            const timeLabel = formatCommentTimeRange(range.tIn, range.tOut);
            const lastReply =
              comment.replies.length > 0
                ? comment.replies[comment.replies.length - 1]
                : null;
            const isSelected = selectedCommentId === comment.id;
            const hasStill = Boolean(
              projectSlug &&
                !failedStillIds[comment.id] &&
                (comment.cropPath || comment.framePath || comment.bbox),
            );
            const stillUrl = hasStill
              ? API_ROUTES.projectCommentStill(
                  projectSlug,
                  comment.id,
                  comment.cropPath || comment.bbox ? 'crop' : 'frame',
                )
              : null;

            return (
              <div
                key={comment.id}
                role="button"
                tabIndex={0}
                aria-label={`Ask (${getCommentDisplayLabel(displayState)}) at ${timeLabel}: ${truncateReplyBubble(comment.text, 80)}`}
                data-testid={`comment-row-${comment.id}`}
                data-agent-id={`comment:${comment.id}`}
                data-comment-state={displayState}
                className={`vs-comment-row ${isSelected ? 'is-selected' : ''}`}
                onMouseEnter={() => setHoveredCommentId(comment.id)}
                onMouseLeave={() => {
                  if (useStudioStore.getState().hoveredCommentId === comment.id) {
                    setHoveredCommentId(null);
                  }
                }}
                onClick={() => jumpToComment(comment.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    jumpToComment(comment.id);
                  }
                }}
              >
                <div className="vs-comment-row-top">
                  {renderStateIndicator(displayState)}
                  <span className="vs-mono vs-muted text-[11px]">{timeLabel}</span>
                </div>

                <div className="vs-comment-row-body">
                  {stillUrl && (
                    <img
                      src={stillUrl}
                      alt="Comment region crop"
                      data-testid={`comment-row-thumb-${comment.id}`}
                      className="vs-comment-row-thumb"
                      loading="eager"
                      onError={() =>
                        setFailedStillIds((prev) =>
                          prev[comment.id] ? prev : { ...prev, [comment.id]: true },
                        )
                      }
                    />
                  )}
                  <div className="vs-comment-row-content">
                    <div className="vs-comment-row-excerpt">{comment.text}</div>
                    {lastReply && (
                      <div className="vs-comment-row-reply">
                        {truncateReplyBubble(lastReply.shortReply || lastReply.text, 140)}
                      </div>
                    )}
                  </div>
                </div>

                {isSelected && (
                  <div
                    className="vs-comment-row-actions"
                    onClick={(e) => e.stopPropagation()}
                  >
                    {(comment.resolvedRevision !== undefined || comment.clipId) && (
                      <button
                        type="button"
                        className="vs-btn vs-btn-ghost"
                        style={{ height: '24px', padding: '0 8px' }}
                        onClick={() => showChangeForComment(comment.id)}
                      >
                        Show change
                      </button>
                    )}
                    {comment.status === 'resolved' ? (
                      <button
                        type="button"
                        className="vs-btn"
                        style={{ height: '24px', padding: '0 8px' }}
                        onClick={() => void reopenComment(comment.id)}
                      >
                        Reopen
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="vs-btn"
                        style={{ height: '24px', padding: '0 8px' }}
                        onClick={() => void resolveComment(comment.id)}
                      >
                        Resolve
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default CommentsPanel;
