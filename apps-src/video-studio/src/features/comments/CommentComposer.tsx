import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  buildCommentContextLine,
  useStudioStore,
  type CommentDraftSelection,
} from '../../state/studio-store';
import { captureActiveStageStill } from './CommentOverlay';
import './comments.css';

export interface CommentComposerProps {
  draft: CommentDraftSelection;
  onCancel: () => void;
}

const POPOVER_WIDTH = 320;
const VIEWPORT_MARGIN = 12;
const GAP = 12;

export const CommentComposer: React.FC<CommentComposerProps> = ({
  draft,
  onCancel,
}) => {
  const activeProject = useStudioStore((s) => s.activeProject);
  const backendConnected = useStudioStore((s) => s.backendConnected);
  const engines = useStudioStore((s) => s.engines);
  const createComment = useStudioStore((s) => s.createComment);

  const isRegenMode = draft.mode === 'regenerate' || draft.mode === 'retry';
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [text, setText] = useState(draft.initialText ?? '');
  const [newSeed, setNewSeed] = useState<boolean>(
    draft.regenerateMeta?.newSeed ?? draft.mode !== 'retry',
  );
  const [selectedEngineId, setSelectedEngineId] = useState<string>(
    draft.regenerateMeta?.engineId ?? engines[0]?.id ?? '',
  );
  const [selectedRecipeId, setSelectedRecipeId] = useState<string>(
    draft.regenerateMeta?.recipeId ?? '',
  );
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (draft.initialText !== undefined) {
      setText(draft.initialText);
    }
    if (draft.regenerateMeta) {
      setNewSeed(draft.regenerateMeta.newSeed);
      setSelectedEngineId(draft.regenerateMeta.engineId);
      setSelectedRecipeId(draft.regenerateMeta.recipeId);
    }
  }, [draft.initialText, draft.regenerateMeta]);

  const activeEngine = useMemo(
    () => engines.find((e) => e.id === selectedEngineId) ?? null,
    [engines, selectedEngineId],
  );
  const availableRecipes = activeEngine?.recipes ?? [];
  const [coords, setCoords] = useState<{ left: number; top: number }>({
    left: VIEWPORT_MARGIN,
    top: VIEWPORT_MARGIN,
  });

  const contextLine = useMemo(
    () =>
      buildCommentContextLine(activeProject, {
        tIn: draft.tIn,
        tOut: draft.tOut,
        trackId: draft.trackId,
        clipId: draft.clipId,
      }),
    [activeProject, draft.tIn, draft.tOut, draft.trackId, draft.clipId],
  );

  // Autofocus textarea whenever composer mounts or selection changes
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
    return () => cancelAnimationFrame(id);
  }, [draft.tIn, draft.tOut, draft.rect]);

  // Smart horizontal & vertical flipping so 320px popover stays strictly inside viewport
  useLayoutEffect(() => {
    const computePosition = () => {
      const vw = window.innerWidth || 1440;
      const vh = window.innerHeight || 900;
      const el = popoverRef.current;
      const popW = el ? el.offsetWidth || POPOVER_WIDTH : POPOVER_WIDTH;
      const popH = el ? el.offsetHeight || 156 : 156;

      const sel = draft.selectionClientRect;
      const anchor = draft.anchorClient;

      let left: number;
      let top: number;

      if (sel) {
        // Horizontal: prefer right of selection, flip left if overflowing viewport right
        if (sel.right + GAP + popW <= vw - VIEWPORT_MARGIN) {
          left = sel.right + GAP;
        } else if (sel.left - GAP - popW >= VIEWPORT_MARGIN) {
          left = sel.left - GAP - popW;
        } else {
          left = Math.max(
            VIEWPORT_MARGIN,
            Math.min(vw - popW - VIEWPORT_MARGIN, sel.left),
          );
        }

        // Vertical: align top with selection, flip upward if overflowing bottom
        if (sel.top + popH <= vh - VIEWPORT_MARGIN) {
          top = Math.max(VIEWPORT_MARGIN, sel.top);
        } else if (sel.bottom - popH >= VIEWPORT_MARGIN) {
          top = sel.bottom - popH;
        } else if (sel.top - GAP - popH >= VIEWPORT_MARGIN) {
          top = sel.top - GAP - popH;
        } else {
          top = Math.max(VIEWPORT_MARGIN, vh - popH - VIEWPORT_MARGIN);
        }
      } else if (anchor) {
        left =
          anchor.x + GAP + popW <= vw - VIEWPORT_MARGIN
            ? anchor.x + GAP
            : Math.max(VIEWPORT_MARGIN, anchor.x - GAP - popW);
        top =
          anchor.y + GAP + popH <= vh - VIEWPORT_MARGIN
            ? anchor.y + GAP
            : Math.max(VIEWPORT_MARGIN, anchor.y - GAP - popH);
      } else {
        left = Math.max(VIEWPORT_MARGIN, Math.round((vw - popW) / 2));
        top = Math.max(VIEWPORT_MARGIN, Math.round((vh - popH) / 2));
      }

      setCoords({
        left: Math.round(Math.max(VIEWPORT_MARGIN, Math.min(vw - popW - VIEWPORT_MARGIN, left))),
        top: Math.round(Math.max(VIEWPORT_MARGIN, Math.min(vh - popH - VIEWPORT_MARGIN, top))),
      });
    };

    computePosition();
    window.addEventListener('resize', computePosition);
    return () => window.removeEventListener('resize', computePosition);
  }, [draft.selectionClientRect, draft.anchorClient, text.length]);

  const handleSubmit = async () => {
    const trimmed = text.trim();
    if ((!trimmed && !isRegenMode) || submitting) return;
    setSubmitting(true);
    try {
      const still = await captureActiveStageStill(
        draft,
        activeProject,
        backendConnected,
      );
      const effectiveText =
        trimmed ||
        (draft.mode === 'retry'
          ? 'Retry generation with identical settings.'
          : newSeed
            ? 'Regenerate with a new seed.'
            : 'Regenerate with current settings.');
      const extraPayload = isRegenMode
        ? {
            intent: draft.mode,
            newSeed,
            engineId: selectedEngineId || null,
            recipeId: selectedRecipeId || null,
            generationSettings: draft.regenerateMeta?.settingsPayload ?? null,
          }
        : undefined;
      await createComment({
        text: effectiveText,
        frameBase64: still.frameBase64,
        cropBase64: still.cropBase64,
        draft,
        extraPayload,
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onCancel();
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      void handleSubmit();
    }
  };

  return (
    <div
      ref={popoverRef}
      role="dialog"
      aria-label="New ask"
      data-testid="comment-composer"
      data-agent-id="comment-composer"
      className="vs-comment-popover"
      style={{
        left: `${coords.left}px`,
        top: `${coords.top}px`,
      }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="vs-comment-composer-body">
        <div
          data-testid="comment-composer-context"
          className="vs-comment-context-line vs-mono"
          title={contextLine}
        >
          {contextLine}
        </div>
        <textarea
          ref={textareaRef}
          aria-label="Ask text"
          data-testid="comment-composer-input"
          className="vs-textarea vs-comment-composer-textarea"
          placeholder={
            isRegenMode ? 'What should be different? (optional)' : 'What should change here?'
          }
          rows={3}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={handleKeyDown}
        />

        {isRegenMode && (
          <div
            data-testid="comment-composer-regenerate-options"
            className="flex flex-col gap-2 pt-1 text-[12px]"
          >
            <label className="flex cursor-pointer items-center gap-2 select-none">
              <input
                type="checkbox"
                data-testid="regenerate-new-seed-checkbox"
                checked={newSeed}
                onChange={(e) => setNewSeed(e.target.checked)}
              />
              <span>New seed</span>
            </label>

            {engines.length > 0 && (
              <div className="grid grid-cols-2 gap-1.5">
                <label className="flex flex-col gap-0.5">
                  <span className="vs-field-label" style={{ fontSize: '11px' }}>
                    Engine
                  </span>
                  <select
                    aria-label="Generation engine"
                    data-testid="regenerate-engine-select"
                    className="vs-select"
                    value={selectedEngineId}
                    onChange={(e) => {
                      const nextId = e.target.value;
                      setSelectedEngineId(nextId);
                      const nextEng = engines.find((eng) => eng.id === nextId);
                      setSelectedRecipeId(nextEng?.recipes?.[0]?.id ?? '');
                    }}
                  >
                    {engines.map((eng) => (
                      <option key={eng.id} value={eng.id}>
                        {eng.name}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="flex flex-col gap-0.5">
                  <span className="vs-field-label" style={{ fontSize: '11px' }}>
                    Recipe
                  </span>
                  <select
                    aria-label="Generation recipe"
                    data-testid="regenerate-recipe-select"
                    className="vs-select"
                    value={selectedRecipeId}
                    disabled={availableRecipes.length === 0}
                    onChange={(e) => setSelectedRecipeId(e.target.value)}
                  >
                    {availableRecipes.length === 0 ? (
                      <option value="">Default</option>
                    ) : (
                      availableRecipes.map((rec) => (
                        <option key={rec.id} value={rec.id}>
                          {rec.name}
                        </option>
                      ))
                    )}
                  </select>
                </label>
              </div>
            )}
          </div>
        )}

        <div className="vs-comment-composer-actions">
          <button
            type="button"
            className="vs-btn vs-btn-ghost"
            onClick={onCancel}
            disabled={submitting}
          >
            Cancel
          </button>
          <button
            type="button"
            data-testid="comment-composer-send"
            className="vs-btn vs-btn-primary"
            disabled={(!text.trim() && !isRegenMode) || submitting}
            onClick={() => void handleSubmit()}
          >
            {draft.mode === 'retry'
              ? 'Retry'
              : draft.mode === 'regenerate'
                ? 'Regenerate'
                : 'Send'}
          </button>
        </div>
      </div>
    </div>
  );
};

export default CommentComposer;
