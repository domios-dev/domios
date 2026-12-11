import { formatGenerationStatus } from './inspector-format';
import React, {
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  IconCheck,
  IconCopy,
  IconFile,
  IconLock,
  IconMovie,
  IconMusic,
  IconPhoto,
  IconRefresh,
  IconRoute,
} from '@tabler/icons-react';
import { normalizeGateVerdictLabel } from '../features/slots/SlotInspectorSection';
import {
  buildCalmGenerationFailureSentence,
  buildGenerationBoxDisplay,
  buildGenerationSettingsJson,
  formatRecipeShortName,
  hasOriginalRefHashMismatch,
  resolveActiveRecipe,
  resolveClipReferences,
  resolveEngineLabel,
  resolveGenerationParameters,
  resolveGenerationPromptBlocks,
  type GenerationEngineManifest,
  type ResolvedClipRefItem,
  type ResolvedShotCardDisplay,
} from '../features/generation/generation-adapter';
import type { LintIssue } from '../shared/api-contract';
import type {
  ClipRef,
  FrameIndexing,
  Generation,
  MediaAsset,
  RenderNodeConfig,
  ShotCard,
  TimelineClip,
} from '../shared/schema';

function copyTextSafe(text: string): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text).catch(() => {});
  }
  return Promise.resolve();
}

// ============================================================================
// Exported Pure M5 Inspector Subcomponents (also exercised directly in unit tests)
// ============================================================================

export interface AdapterReferencesSectionProps {
  projectSlug: string;
  clip: TimelineClip | null;
  refs: readonly ClipRef[];
  adapter?: GenerationEngineManifest | null;
  mediaBin?: readonly MediaAsset[];
  frameIndexing?: Partial<FrameIndexing> | null;
  lintIssues?: readonly LintIssue[];
  onPreviewRef?: (item: ResolvedClipRefItem) => void;
  onAskRestoreOriginalRef?: () => void;
}

export const AdapterReferencesSection: React.FC<AdapterReferencesSectionProps> = ({
  projectSlug,
  clip,
  refs,
  adapter = null,
  mediaBin = [],
  frameIndexing = null,
  lintIssues = [],
  onPreviewRef,
  onAskRestoreOriginalRef,
}) => {
  const resolvedRefs = useMemo(
    () =>
      resolveClipReferences({
        projectSlug,
        clip,
        refs,
        adapter,
        mediaBin,
        frameIndexing,
        lintIssues,
      }),
    [projectSlug, clip, refs, adapter, mediaBin, frameIndexing, lintIssues],
  );

  const hashMismatch = useMemo(
    () => hasOriginalRefHashMismatch(clip, refs, lintIssues),
    [clip, refs, lintIssues],
  );

  const keyframeItems = useMemo(
    () => resolvedRefs.filter((r) => Boolean(r.sourceFrameMapping || r.offByOneWarning)),
    [resolvedRefs],
  );

  if (resolvedRefs.length === 0) return null;

  return (
    <div data-testid="inspector-references-section" className="flex flex-col gap-2">
      {/* Clean flat rows in manifest order (32px thumbnails, full role labels, strictly read-only) */}
      <div className="vs-ref-grid" role="list" aria-label="Clip references">
        {resolvedRefs.map((item) => (
          <button
            key={item.ref.id}
            type="button"
            role="listitem"
            data-testid={`ref-card-${item.ref.id}`}
            data-ref-role={item.ref.role}
            className="vs-ref-card"
            title={`${item.roleLabel}: ${item.displayName}${item.cameraSummary ? ` (${item.cameraSummary})` : ''}`}
            onClick={() => onPreviewRef?.(item)}
          >
            <div className="vs-ref-thumb">
              {item.kind === 'camera' ? (
                <IconRoute size={16} stroke={1.6} aria-hidden="true" />
              ) : item.thumbUrl ? (
                <img src={item.thumbUrl} alt={item.displayName} />
              ) : item.kind === 'video' ? (
                <IconMovie size={16} stroke={1.6} aria-hidden="true" />
              ) : item.kind === 'audio' ? (
                <IconMusic size={16} stroke={1.6} aria-hidden="true" />
              ) : item.kind === 'image' ? (
                <IconPhoto size={16} stroke={1.6} aria-hidden="true" />
              ) : (
                <IconFile size={16} stroke={1.6} aria-hidden="true" />
              )}

              {item.isPinnedOriginal && (
                <span
                  className="vs-ref-pin-glyph"
                  title="Original reference · pinned"
                  aria-label="Original reference pinned"
                >
                  <IconLock size={10} stroke={2} aria-hidden="true" />
                </span>
              )}
            </div>

            <div className="vs-ref-row-main">
              <span className="vs-ref-role">
                {item.isPinnedOriginal ? `${item.roleLabel} · pinned` : item.roleLabel}
              </span>

              {item.cameraSummary ? (
                <span className="vs-ref-meta-line" data-testid={`ref-camera-meta-${item.ref.id}`}>
                  {item.cameraSummary}
                </span>
              ) : item.sourceFrameMapping ? (
                <span className="vs-ref-meta-line" data-testid={`ref-kf-map-${item.ref.id}`}>
                  {item.sourceFrameMapping}
                </span>
              ) : (
                <span className="vs-ref-meta-line">{item.displayName}</span>
              )}
            </div>
          </button>
        ))}
      </div>

      {/* Pinned original reference hash mismatch error (blocks export) */}
      {hashMismatch && (
        <div
          className="vs-gen-err-block"
          data-testid="original-ref-hash-warning"
          role="alert"
        >
          <div className="vs-gen-err-line">
            <span className="vs-status-dot vs-status-dot-err" aria-hidden="true" />
            <span>Original reference hash changed</span>
          </div>
          <span className="vs-gen-err-sub">
            Exports are blocked until the original reference is restored.
          </span>
          {onAskRestoreOriginalRef && (
            <div className="pt-1 pl-3">
              <button
                type="button"
                className="vs-btn"
                style={{ height: '24px', padding: '0 8px', fontSize: '11px' }}
                data-testid="original-ref-ask-restore"
                onClick={onAskRestoreOriginalRef}
              >
                Ask to restore
              </button>
            </div>
          )}
        </div>
      )}

      {/* Keyframe sourceFrame mappings & Sobel/sequence off-by-one warnings */}
      {keyframeItems.length > 0 && (
        <div className="flex flex-col gap-1">
          {keyframeItems.map((item) => (
            <div key={`kf-${item.ref.id}`} className="flex flex-col gap-0.5">
              {item.sourceFrameMapping && (
                <div className="vs-ro-kv-row">
                  <span className="vs-ro-kv-key">{item.roleLabel}</span>
                  <span
                    className="vs-ro-kv-val vs-mono"
                    data-testid={`ref-source-frame-${item.ref.id}`}
                  >
                    {item.sourceFrameMapping}
                  </span>
                </div>
              )}
              {item.offByOneWarning && (
                <div
                  className="vs-gen-warn-line"
                  data-testid={`ref-lint-warning-${item.ref.id}`}
                  role="alert"
                >
                  <span className="vs-status-dot vs-status-dot-warn" aria-hidden="true" />
                  <span>{item.offByOneWarning}</span>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export interface AdapterGenerationSectionProps {
  clip: TimelineClip | null;
  generation: Generation | null;
  adapter?: GenerationEngineManifest | null;
  renderNodes?: readonly RenderNodeConfig[];
  refs?: readonly ClipRef[];
  fallbackPrompt?: string | null;
  provenance?: MediaAsset['provenance'] | null;
  actor?: TimelineClip['createdBy'] | null;
  shotCard?: ShotCard | null;
  addedAt?: string;
  onRegenerate?: () => void;
  onRetry?: () => void;
}

export const AdapterGenerationSection: React.FC<AdapterGenerationSectionProps> = ({
  clip,
  generation,
  adapter = null,
  renderNodes = [],
  refs = [],
  fallbackPrompt = null,
  provenance = null,
  actor = null,
  shotCard = null,
  onRegenerate,
  onRetry,
}) => {
  const [expandedBlocks, setExpandedBlocks] = useState<Record<string, boolean>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const boxDisplay = useMemo(
    () => (clip && generation ? buildGenerationBoxDisplay(clip, adapter ? [adapter] : [], renderNodes) : null),
    [clip, generation, adapter, renderNodes],
  );
  const promptBlocks = useMemo(
    () => resolveGenerationPromptBlocks(generation, adapter, fallbackPrompt),
    [generation, adapter, fallbackPrompt],
  );
  const params = useMemo(
    () => resolveGenerationParameters(generation, adapter),
    [generation, adapter],
  );
  const activeRecipe = useMemo(
    () => resolveActiveRecipe(generation, adapter),
    [generation, adapter],
  );
  const engineLabel = useMemo(() => {
    const raw =
      resolveEngineLabel(generation, adapter) ||
      provenance?.modelName ||
      provenance?.tool ||
      null;
    if (!raw) return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.toLowerCase() === 'engine') return null;
    return trimmed;
  }, [generation, adapter, provenance]);

  const triggerCopy = (id: string, value: string) => {
    void copyTextSafe(value);
    setCopiedId(id);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedId((cur) => (cur === id ? null : cur));
    }, 1500);
  };

  const genStatus = generation?.status;
  const isFailed = genStatus === 'failed';
  const taskLabel =
    generation?.taskRef || actor?.task || shotCard?.taskKey || shotCard?.task || null;
  const agentLabel = actor?.name || shotCard?.ownerAgent || null;
  const fromLine =
    taskLabel || agentLabel
      ? `From ${[taskLabel, agentLabel].filter(Boolean).join(' · ')}`
      : null;

  const statusDisplay = formatGenerationStatus(genStatus);
  const recipeNameRaw =
    activeRecipe?.name ||
    formatRecipeShortName(generation?.recipe) ||
    generation?.workflow ||
    provenance?.workflowRelPath ||
    null;
  const recipeName = recipeNameRaw?.trim() || null;
  const engineRecipeCombined = [engineLabel, recipeName].filter(Boolean).join(' · ');
  const hasNodeGpu = Boolean(
    generation?.nodeName ||
      generation?.gpuLabel ||
      generation?.machine ||
      generation?.gpu,
  );
  const showStateRow = Boolean(statusDisplay && genStatus !== 'done');
  const showSummaryKvList = showStateRow || Boolean(engineRecipeCombined) || hasNodeGpu;

  return (
    <div data-testid="inspector-generation-section" className="flex flex-col gap-2">
      {/* Failed State: one calm cause sentence + Retry button + raw error in collapsed Details */}
      {isFailed && (
        <div
          className="vs-error-block"
          data-testid="inspector-generation-failed"
          role="alert"
        >
          <p className="m-0 text-[12px]">
            {buildCalmGenerationFailureSentence(generation?.reason)}
          </p>
          <div className="flex items-center gap-2">
            {onRetry && (
              <button
                type="button"
                className="vs-btn"
                data-testid="inspector-retry-btn"
                onClick={onRetry}
              >
                <IconRefresh size={13} stroke={1.75} />
                <span>Retry</span>
              </button>
            )}
          </div>
          {generation?.reason && (
            <details className="vs-error-details">
              <summary>Details</summary>
              <pre>{generation.reason}</pre>
            </details>
          )}
        </div>
      )}

      {/* Adapter-driven Prompt Blocks (clamped to 6 lines + Show all + Copy) */}
      {promptBlocks.map((block) => {
        if (!block.text) return null;
        const isExpanded = Boolean(expandedBlocks[block.id]);
        const isLong = block.text.length > 220 || block.text.split('\n').length > 5;
        return (
          <div
            key={block.id}
            className="vs-gen-prompt-block"
            data-testid={`gen-prompt-block-${block.id}`}
          >
            <div className="vs-gen-prompt-head">
              <span className="vs-field-label">{block.label}</span>
              <button
                type="button"
                className="vs-btn vs-btn-ghost vs-btn-icon"
                style={{ width: '22px', height: '22px', minWidth: '22px' }}
                aria-label={`Copy ${block.label}`}
                title={copiedId === `prompt:${block.id}` ? 'Copied' : `Copy ${block.label}`}
                onClick={() => triggerCopy(`prompt:${block.id}`, block.text)}
              >
                {copiedId === `prompt:${block.id}` ? (
                  <IconCheck size={12} stroke={1.75} />
                ) : (
                  <IconCopy size={12} stroke={1.75} />
                )}
              </button>
            </div>
            <div className={`vs-gen-prompt-text${isExpanded ? '' : ' is-clamped'}`}>
              {block.text}
            </div>
            {isLong && (
              <button
                type="button"
                className="vs-btn vs-btn-ghost self-start px-1 text-[11px]"
                style={{ height: '22px' }}
                onClick={() =>
                  setExpandedBlocks((prev) => ({ ...prev, [block.id]: !prev[block.id] }))
                }
              >
                {isExpanded ? 'Show less' : 'Show all'}
              </button>
            )}
          </div>
        );
      })}

      {/* Engine / Recipe / Node Summary (hide Engine row completely when no real engine/recipe metadata exists) */}
      {showSummaryKvList && (
        <div className="vs-ro-kv-list">
          {showStateRow && statusDisplay && (
            <div className="vs-ro-kv-row">
              <span className="vs-ro-kv-key">State</span>
              <span className="vs-status">
                <span
                  className={`vs-status-dot ${statusDisplay.dotClass}${
                    statusDisplay.breathing ? ' vs-status-dot-breathing' : ''
                  }`}
                  aria-hidden="true"
                />
                <span>
                  {boxDisplay ? boxDisplay.statusWord : statusDisplay.label}
                </span>
              </span>
            </div>
          )}

          {engineRecipeCombined && (
            <div className="vs-ro-kv-row" data-testid="inspector-generation-engine-row">
              <span className="vs-ro-kv-key">
                {engineLabel && recipeName
                  ? 'Engine / recipe'
                  : engineLabel
                    ? 'Engine'
                    : 'Recipe'}
              </span>
              <span className="vs-ro-kv-val" title={engineRecipeCombined}>
                {engineRecipeCombined}
              </span>
            </div>
          )}

          {hasNodeGpu && (
            <div className="vs-ro-kv-row">
              <span className="vs-ro-kv-key">Node / GPU</span>
              <span className="vs-ro-kv-val">
                {[
                  generation?.nodeName || generation?.machine,
                  generation?.gpuLabel || generation?.gpu,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            </div>
          )}
        </div>
      )}

      {/* Adapter-driven Parameters 2-column grid with hover Copy & "· changed" recipe diff */}
      {params.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="vs-field-label">Parameters</span>
            <button
              type="button"
              data-testid="inspector-copy-settings-btn"
              className="vs-btn vs-btn-ghost px-1.5 text-[11px]"
              style={{ height: '22px' }}
              onClick={() => {
                const json = buildGenerationSettingsJson(clip, generation, adapter, refs);
                triggerCopy('settings-json', JSON.stringify(json, null, 2));
              }}
            >
              {copiedId === 'settings-json' ? (
                <IconCheck size={12} stroke={1.75} />
              ) : (
                <IconCopy size={12} stroke={1.75} />
              )}
              <span>{copiedId === 'settings-json' ? 'Copied' : 'Copy settings'}</span>
            </button>
          </div>

          <div
            className="vs-gen-params-grid"
            data-testid="inspector-generation-params"
          >
            {params.map((param) => (
              <div
                key={param.id}
                data-testid={`gen-param-${param.id}`}
                data-param-changed={param.changed ? 'true' : 'false'}
                className="vs-gen-param-cell"
              >
                <div className="vs-gen-param-label-row">
                  <span className="vs-gen-param-label" title={param.label}>
                    {param.label}
                  </span>
                  {param.changed && (
                    <span
                      className="vs-gen-param-changed"
                      data-testid={`gen-param-changed-${param.id}`}
                    >
                      · changed
                    </span>
                  )}
                </div>
                <div className="vs-gen-param-value-row">
                  <span
                    className={`vs-gen-param-value${
                      param.type === 'boolean' || param.type === 'enum' || param.type === 'string'
                        ? ' is-text'
                        : ''
                    }`}
                    title={param.formattedValue}
                  >
                    {param.formattedValue}
                  </span>
                  <button
                    type="button"
                    className="vs-btn vs-btn-ghost vs-btn-icon vs-gen-param-copy"
                    aria-label={`Copy ${param.label}`}
                    title={copiedId === `param:${param.id}` ? 'Copied' : `Copy ${param.label}`}
                    onClick={() => triggerCopy(`param:${param.id}`, param.formattedValue)}
                  >
                    {copiedId === `param:${param.id}` ? (
                      <IconCheck size={11} stroke={1.75} />
                    ) : (
                      <IconCopy size={11} stroke={1.75} />
                    )}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Actions: Regenerate outline button + Copy settings fallback if no params */}
      <div className="flex flex-wrap items-center gap-2 pt-0.5">
        {onRegenerate && (
          <button
            type="button"
            data-testid="inspector-regenerate-btn"
            className="vs-btn"
            onClick={onRegenerate}
          >
            <IconRefresh size={13} stroke={1.75} />
            <span>Regenerate</span>
          </button>
        )}
        {params.length === 0 && (
          <button
            type="button"
            data-testid="inspector-copy-settings-btn"
            className="vs-btn vs-btn-ghost"
            onClick={() => {
              const json = buildGenerationSettingsJson(clip, generation, adapter, refs);
              triggerCopy('settings-json', JSON.stringify(json, null, 2));
            }}
          >
            {copiedId === 'settings-json' ? (
              <IconCheck size={13} stroke={1.75} />
            ) : (
              <IconCopy size={13} stroke={1.75} />
            )}
            <span>{copiedId === 'settings-json' ? 'Copied' : 'Copy settings'}</span>
          </button>
        )}
      </div>

      {/* Plain "From <task> · <agent>" line when taskRef / actor present */}
      {fromLine && (
        <div
          className="vs-muted text-[11px]"
          data-testid="inspector-from-task-line"
        >
          {fromLine}
        </div>
      )}
    </div>
  );
};

export interface ShotCardInspectorSectionProps {
  shotDisplay: ResolvedShotCardDisplay;
}

export const ShotCardInspectorSection: React.FC<ShotCardInspectorSectionProps> = ({
  shotDisplay,
}) => {
  const verdictDot =
    shotDisplay.verdictTone === 'ok'
      ? 'vs-status-dot-ok'
      : shotDisplay.verdictTone === 'err'
        ? 'vs-status-dot-err'
        : shotDisplay.verdictTone === 'warn'
          ? 'vs-status-dot-warn'
          : 'vs-status-dot-muted';

  return (
    <div data-testid="inspector-shot-section" className="flex flex-col gap-2">
      {shotDisplay.summary && (
        <p className="m-0 text-[12px] leading-snug" style={{ color: 'var(--vs-fg)' }}>
          {shotDisplay.summary}
        </p>
      )}

      <div className="vs-ro-kv-list">
        {shotDisplay.stage && (
          <div className="vs-ro-kv-row">
            <span className="vs-ro-kv-key">Stage</span>
            <span className="vs-ro-kv-val">{shotDisplay.stage}</span>
          </div>
        )}
        {shotDisplay.taskKey && (
          <div className="vs-ro-kv-row">
            <span className="vs-ro-kv-key">Task</span>
            <span className="vs-ro-kv-val vs-mono">{shotDisplay.taskKey}</span>
          </div>
        )}
        {shotDisplay.version && (
          <div className="vs-ro-kv-row">
            <span className="vs-ro-kv-key">Version</span>
            <span className="vs-ro-kv-val vs-mono">{shotDisplay.version}</span>
          </div>
        )}
        {shotDisplay.verdict && (
          <div className="vs-ro-kv-row">
            <span className="vs-ro-kv-key">Verdict</span>
            <span className="vs-status">
              <span className={`vs-status-dot ${verdictDot}`} aria-hidden="true" />
              <span>{normalizeGateVerdictLabel(shotDisplay.verdict)}</span>
            </span>
          </div>
        )}
      </div>

      {shotDisplay.gates.length > 0 && (
        <div
          className="flex flex-col gap-1.5 pt-1"
          style={{ borderTop: '1px solid var(--vs-border-subtle)' }}
          data-testid="inspector-shot-gates"
        >
          {shotDisplay.gates.map((g) => (
            <div key={g.key} className="vs-ro-kv-row">
              <span className="vs-ro-kv-key truncate" title={g.name}>
                {g.name}
              </span>
              <span className="vs-status shrink-0">
                <span
                  className={`vs-status-dot ${
                    g.tone === 'ok'
                      ? 'vs-status-dot-ok'
                      : g.tone === 'err'
                        ? 'vs-status-dot-err'
                        : g.tone === 'warn'
                          ? 'vs-status-dot-warn'
                          : 'vs-status-dot-muted'
                  }`}
                  aria-hidden="true"
                />
                <span>{normalizeGateVerdictLabel(g.verdict)}</span>
              </span>
            </div>
          ))}
        </div>
      )}

      {shotDisplay.notes && (
        <p className="vs-muted m-0 text-[11px] leading-snug">{shotDisplay.notes}</p>
      )}
    </div>
  );
};
