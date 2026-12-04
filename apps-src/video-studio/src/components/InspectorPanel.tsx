import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  IconArrowBackUp,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconCopy,
  IconExternalLink,
  IconFile,
  IconLayoutColumns,
  IconLock,
  IconMessagePlus,
  IconMovie,
  IconMusic,
  IconPhoto,
  IconPin,
  IconRefresh,
  IconRoute,
  IconX,
} from '@tabler/icons-react';
import { formatLinkedAppName } from '../bridge/domios-bridge';
import { CompositingInspectorSection } from '../features/compositing/CompositingInspectorSection';
import { clipHasCompositing } from '../features/compositing/CompositingPreviewCanvas';
import { OverlayParamsPanel } from '../features/overlays/OverlayParamsPanel';
import {
  formatShotSlotStatus,
  normalizeGateVerdictLabel,
  SlotInspectorSection,
} from '../features/slots/SlotInspectorSection';
import {
  buildCalmGenerationFailureSentence,
  buildGenerationBoxDisplay,
  buildGenerationSettingsJson,
  findAdapterForGeneration,
  formatRecipeShortName,
  hasOriginalRefHashMismatch,
  resolveActiveRecipe,
  resolveClipReferences,
  resolveEngineLabel,
  resolveGenerationParameters,
  resolveGenerationPromptBlocks,
  resolveShotCardDisplay,
  type GenerationEngineManifest,
  type ResolvedClipRefItem,
  type ResolvedShotCardDisplay,
} from '../features/generation/generation-adapter';
import { RefPreviewPopover } from '../features/generation/RefPreviewPopover';
import '../features/generation/generation.css';
import {
  formatLibraryDuration,
  type LibraryItemKind,
  type LibraryViewItem,
} from '../features/library/LibraryView';
import type { LibraryItemUsage, LintIssue } from '../shared/api-contract';
import {
  formatSourceTransportLine,
  type BlendAlign,
  type BlendMode,
  type BlendRegion,
  type ChangeLogEntry,
  type ClipRef,
  type ClipStatus,
  type EffectRegion,
  type ExportJob,
  type FrameIndexing,
  type GateConfig,
  type Generation,
  type KeyframeEasing,
  type MediaAsset,
  type ProjectState,
  type RenderNodeConfig,
  type ShotCard,
  type SourceTransport,
  type TimelineClip,
} from '../shared/schema';
import { useStudioStore } from '../state/studio-store';

export interface InspectorPanelProps {
  onClose?: () => void;
}

const KIND_DISPLAY: Record<LibraryItemKind, string> = {
  image: 'Image',
  video: 'Video',
  audio: 'Audio',
  scene: 'Scene',
  generated: 'Generated',
  reference: 'Reference',
  render: 'Render',
};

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

function formatFileSize(bytes?: number): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatRelativeTime(iso?: string): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'Just now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(
    new Date(ts),
  );
}

function formatDisplayLibraryPath(
  relPath: string | null | undefined,
  absPath: string | null | undefined,
  libraries: ReadonlyArray<{ name: string; root: string }> = [],
): string | null {
  const cleanRel = (relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const cleanAbs = (absPath || '').replace(/\\/g, '/');

  for (const lib of libraries) {
    const libRoot = (lib.root || '').replace(/\\/g, '/').replace(/\/+$/, '');
    if (libRoot && cleanAbs.toLowerCase().startsWith(`${libRoot.toLowerCase()}/`)) {
      const sub = cleanAbs.slice(libRoot.length + 1);
      return `${lib.name || 'Library'}/${sub}`;
    }
  }

  if (cleanRel) {
    return `Project library/${cleanRel}`;
  }
  if (cleanAbs) {
    const tail = cleanAbs.split('/').slice(-2).join('/');
    return `Project library/${tail}`;
  }
  return null;
}

function formatChangeEntryPlainEnglish(
  entry: ChangeLogEntry,
  project: ProjectState | null,
  actorLabel: string,
): string {
  const clipById = new Map((project?.timeline.clips ?? []).map((c) => [c.id, c]));
  const resolveClipName = (id?: string | null): string | null => {
    if (!id) return null;
    const found = clipById.get(id);
    return found?.name || null;
  };
  const firstClipName =
    entry.changedClipIds.length > 0 ? resolveClipName(entry.changedClipIds[0]) : null;

  // Inspect structured ops if present for clearest plain English
  const ops = Array.isArray(entry.ops) ? entry.ops : [];
  if (ops.length === 1 && ops[0] && typeof ops[0] === 'object') {
    const op = ops[0] as Record<string, unknown>;
    const opName = typeof op.op === 'string' ? op.op : '';
    const targetName =
      (typeof op.name === 'string' && op.name) ||
      resolveClipName(typeof op.clipId === 'string' ? op.clipId : null) ||
      firstClipName;

    switch (opName) {
      case 'set_transition': {
        const trans = (op.transition && typeof op.transition === 'object'
          ? (op.transition as Record<string, unknown>)
          : null);
        const type = trans && typeof trans.type === 'string' ? trans.type : 'cut';
        const dur = trans && typeof trans.durationSec === 'number' ? trans.durationSec : 0;
        const typeLabel =
          type === 'crossfade'
            ? 'Crossfade'
            : type === 'fade_black'
              ? 'Fade to black'
              : type === 'slide'
                ? 'Slide'
                : type === 'wipe'
                  ? 'Wipe'
                  : 'Cut';
        if (type === 'cut' || dur <= 0) {
          return targetName ? `Cleared transition on ${targetName}` : 'Cleared transition';
        }
        return targetName
          ? `${typeLabel} ${dur.toFixed(1)}s on ${targetName}`
          : `${typeLabel} ${dur.toFixed(1)}s`;
      }
      case 'add_clip':
        return targetName ? `Added clip ${targetName}` : 'Added a clip to the timeline';
      case 'remove_clip':
        return targetName ? `Removed clip ${targetName}` : 'Removed a clip from the timeline';
      case 'move_clip':
        return targetName ? `Moved ${targetName}` : 'Moved a clip on the timeline';
      case 'trim_clip':
        return targetName ? `Trimmed ${targetName}` : 'Trimmed a clip';
      case 'split_clip':
        return targetName ? `Split ${targetName}` : 'Split a clip';
      case 'set_volume':
        return targetName ? `Adjusted audio level on ${targetName}` : 'Adjusted audio level';
      case 'set_duck':
        return targetName ? `Updated audio ducking on ${targetName}` : 'Updated audio ducking';
      case 'set_pip':
        return targetName ? `Updated picture-in-picture on ${targetName}` : 'Updated picture-in-picture';
      case 'set_reveal':
        return op.reveal ? 'Updated diagonal reveal' : 'Cleared diagonal reveal';
      case 'set_drop':
        return 'Updated music drop marker';
      case 'set_blend_region':
        return 'Updated cross-track blend';
      case 'set_blend_mode':
        return targetName ? `Changed blend mode on ${targetName}` : 'Changed blend mode';
      case 'set_active_take':
        return targetName ? `Switched active take on ${targetName}` : 'Switched active take';
      case 'set_music_lock':
        return 'Updated music lock';
      case 'set_overlay_param': {
        const key = typeof op.key === 'string' ? op.key : 'parameter';
        const cid = typeof op.clipId === 'string' ? op.clipId : null;
        const clip = cid ? clipById.get(cid) : null;
        const paramDef = clip?.overlay?.manifest.params.find((p) => p.key === key);
        const paramLabel = paramDef?.label || key;
        const unit = paramDef?.unit || '';
        const valStr =
          typeof op.value === 'boolean'
            ? op.value
              ? 'Yes'
              : 'No'
            : typeof op.value === 'object' && op.value !== null
              ? JSON.stringify(op.value)
              : `${String(op.value ?? '')}${unit}`;
        return targetName
          ? `Set ${paramLabel} to ${valStr} on ${targetName}`
          : `Set ${paramLabel} to ${valStr}`;
      }
      case 'set_effect_param': {
        const key = typeof op.key === 'string' ? op.key : 'parameter';
        const eid = typeof op.effectId === 'string' ? op.effectId : null;
        const region = eid
          ? (project?.timeline.effectRegions ?? []).find((r) => r.id === eid)
          : null;
        const paramDef = region?.declaredParams?.find((p) => p.key === key);
        const paramLabel = paramDef?.label || key;
        const unit = paramDef?.unit || '';
        const valStr =
          typeof op.value === 'boolean'
            ? op.value
              ? 'Yes'
              : 'No'
            : `${String(op.value ?? '')}${unit}`;
        return region
          ? `Set ${paramLabel} to ${valStr} on ${region.label}`
          : `Set ${paramLabel} to ${valStr}`;
      }
      case 'add_overlay':
        return targetName ? `Added overlay ${targetName}` : 'Added HTML overlay';
      case 'slot_hold': {
        const reason = typeof op.reason === 'string' ? op.reason : '';
        return targetName
          ? `Placed ${targetName} on HOLD${reason ? `: ${reason}` : ''}`
          : `Placed shot on HOLD${reason ? `: ${reason}` : ''}`;
      }
      case 'slot_release':
        return targetName ? `Released HOLD on ${targetName}` : 'Released HOLD on shot';
      case 'slot_set':
        return targetName ? `Updated slot details on ${targetName}` : 'Updated shot slot';
      case 'slot_take_select':
        return targetName ? `Selected take on ${targetName}` : 'Selected slot take';
      case 'add_effect_region':
        return typeof op.label === 'string' ? `Added effect ${op.label}` : 'Added between-tracks effect';
      case 'update_effect_region':
        return typeof op.label === 'string' ? `Updated effect ${op.label}` : 'Updated between-tracks effect';
      case 'remove_effect_region':
        return 'Removed between-tracks effect';
      case 'media_import': {
        const fname = typeof op.filename === 'string' ? op.filename : null;
        return fname ? `Added ${fname} to Library` : 'Added file to Library';
      }
      case 'add_generation':
        return targetName ? `Started generation for ${targetName}` : 'Started generation';
      case 'complete_generation':
        return targetName ? `Completed generation for ${targetName}` : 'Completed generation';
      case 'relink_audio': {
        const rawSummary = (entry.summary || '').trim();
        if (rawSummary && !/^(relink_audio|\d+\s+ops?\b)/i.test(rawSummary)) {
          const legacyMatch = /^Audio '([^']+)' updated to rev (\d+)$/i.exec(rawSummary);
          if (legacyMatch) {
            return `${legacyMatch[1]} audio updated to rev ${legacyMatch[2]}`;
          }
          return rawSummary;
        }
        const cid =
          typeof op.clipId === 'string'
            ? op.clipId
            : entry.changedClipIds[0] ?? null;
        const clip = cid ? clipById.get(cid) : null;
        if (clip?.appLink) {
          const title = clip.appLink.title || clip.name || clip.appLink.project;
          return `${title} audio updated to rev ${clip.appLink.revision}`;
        }
        return targetName ? `Updated linked audio ${targetName}` : 'Updated linked audio';
      }
      case 'link_audio': {
        const rawSummary = (entry.summary || '').trim();
        if (rawSummary && !/^(link_audio|\d+\s+ops?\b)/i.test(rawSummary)) {
          const legacyLink = /^Linked audio '([^']+)' \(([^,]+), rev (\d+)\)$/i.exec(rawSummary);
          if (legacyLink) {
            const targetFmt =
              legacyLink[2] === 'mix'
                ? 'Mix'
                : legacyLink[2].startsWith('stem:')
                  ? `${formatLinkedAppName(legacyLink[2].slice(5))} stem`
                  : legacyLink[2];
            return `Linked ${legacyLink[1]} audio (${targetFmt}, rev ${legacyLink[3]})`;
          }
          return rawSummary;
        }
        const title =
          (typeof op.title === 'string' && op.title) ||
          (typeof op.name === 'string' && op.name) ||
          (typeof op.project === 'string' && op.project) ||
          targetName;
        return title ? `Linked ${title} audio` : 'Linked audio';
      }
      case 'set_audio_follow': {
        const rawSummary = (entry.summary || '').trim();
        if (rawSummary && !/^(set_audio_follow|\d+\s+ops?\b)/i.test(rawSummary)) {
          return rawSummary.replace(/'([^']+)'/g, '$1');
        }
        const follow = typeof op.follow === 'string' ? op.follow : null;
        const title = targetName || 'audio';
        return follow === 'pinned'
          ? `Pinned ${title} audio`
          : `Set ${title} audio to follow latest`;
      }
      default:
        break;
    }
  }

  let text = (entry.summary || '').trim();
  if (!text) return 'Updated timeline';

  // Strip repeated leading actor name ("Director: ..." or "Owner ...")
  if (actorLabel) {
    const escapedActor = actorLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text.replace(new RegExp(`^${escapedActor}\\s*[:·—–-]\\s*`, 'i'), '');
  }

  // Translate multi-op batch summaries like "13 ops (add_clip, set_transition, set_blend_mode, ...)"
  const batchMatch = text.match(/^(\d+)\s+ops?\s*\(([^)]+)\)/i);
  if (batchMatch) {
    const count = Number(batchMatch[1]);
    const rawOps = batchMatch[2]
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s && s !== '...');
    const friendlyMap: Record<string, string> = {
      add_clip: 'clips',
      remove_clip: 'clips',
      move_clip: 'clip timing',
      trim_clip: 'clip timing',
      split_clip: 'clips',
      set_transition: 'transitions',
      set_blend_mode: 'blend modes',
      set_blend_region: 'cross-track blends',
      set_active_take: 'active takes',
      set_reveal: 'diagonal reveal',
      set_drop: 'music drop',
      set_music_lock: 'music lock',
      set_volume: 'audio levels',
      set_duck: 'audio ducking',
      set_pip: 'picture-in-picture',
      set_beat_grid: 'beat grid',
      add_generation: 'generations',
      update_generation: 'generations',
      complete_generation: 'generations',
      link_audio: 'linked audio',
      relink_audio: 'linked audio',
      set_audio_follow: 'audio follow mode',
    };
    const labels = Array.from(
      new Set(
        rawOps.map((op) => friendlyMap[op] || op.replace(/_/g, ' ')),
      ),
    ).slice(0, 3);
    if (labels.length > 0) {
      const joined =
        labels.length === 1
          ? labels[0]
          : labels.length === 2
            ? `${labels[0]} and ${labels[1]}`
            : `${labels[0]}, ${labels[1]}, and ${labels[2]}`;
      return `Updated ${joined} (${count} edits)`;
    }
    return `Updated timeline (${count} edits)`;
  }

  // Translate raw op patterns in freeform summaries
  if (/^undo\s+/i.test(text)) {
    return 'Undid previous edit';
  }
  const transitionMatch = text.match(
    /^set_transition\s+(?:\S+\s+)?(crossfade|fade_black|slide|wipe|cut)(?:\s+([\d.]+)s?)?/i,
  );
  if (transitionMatch) {
    const tType = transitionMatch[1].toLowerCase();
    const tLabel =
      tType === 'crossfade'
        ? 'Crossfade'
        : tType === 'fade_black'
          ? 'Fade to black'
          : tType === 'slide'
            ? 'Slide'
            : tType === 'wipe'
              ? 'Wipe'
              : 'Cut';
    const dur = transitionMatch[2] ? ` ${transitionMatch[2]}s` : '';
    return firstClipName ? `${tLabel}${dur} on ${firstClipName}` : `${tLabel}${dur}`;
  }

  // Replace raw snake_case op prefixes with natural verbs
  const opPrefixMap: Array<[RegExp, string]> = [
    [/^add_clip\b/i, 'Added clip'],
    [/^remove_clip\b/i, 'Removed clip'],
    [/^move_clip\b/i, 'Moved clip'],
    [/^trim_clip\b/i, 'Trimmed clip'],
    [/^split_clip\b/i, 'Split clip'],
    [/^set_transition\b/i, 'Updated transition'],
    [/^set_blend_region\b/i, 'Updated cross-track blend'],
    [/^set_blend_mode\b/i, 'Updated blend mode'],
    [/^set_active_take\b/i, 'Switched active take'],
    [/^set_reveal\b/i, 'Updated diagonal reveal'],
    [/^set_drop\b/i, 'Updated music drop'],
    [/^set_duck\b/i, 'Updated audio ducking'],
    [/^set_pip\b/i, 'Updated picture-in-picture'],
    [/^set_volume\b/i, 'Updated audio volume'],
    [/^set_music_lock\b/i, 'Updated music lock'],
    [/^add_generation\b/i, 'Started generation'],
    [/^complete_generation\b/i, 'Completed generation'],
    [/^link_audio\b/i, 'Linked audio'],
    [/^relink_audio\b/i, 'Updated linked audio'],
    [/^set_audio_follow\b/i, 'Updated audio follow mode'],
  ];
  for (const [re, replacement] of opPrefixMap) {
    if (re.test(text)) {
      text = text.replace(re, replacement);
      break;
    }
  }

  // Replace any raw clip IDs with human clip names
  for (const [cid, c] of clipById.entries()) {
    if (text.includes(cid)) {
      text = text.split(cid).join(c.name);
    }
  }

  // Capitalize first letter cleanly
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function formatDateTime(iso?: string): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  return new Date(ts).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function formatClipStatus(status?: ClipStatus | null): {
  label: string;
  dotClass: string;
} | null {
  if (!status) return null;
  switch (status) {
    case 'in_progress':
      return { label: 'In progress', dotClass: 'vs-status-dot-accent' };
    case 'in_review':
      return { label: 'In review', dotClass: 'vs-status-dot-warn' };
    case 'done':
      return { label: 'Done', dotClass: 'vs-status-dot-ok' };
  }
}

function formatGenerationStatus(status?: Generation['status']): {
  label: string;
  dotClass: string;
  breathing: boolean;
} | null {
  if (!status) return null;
  switch (status) {
    case 'queued':
      return { label: 'Queued', dotClass: 'vs-status-dot-muted', breathing: false };
    case 'waiting_for_node':
      return { label: 'Waiting for node', dotClass: 'vs-status-dot-warn', breathing: true };
    case 'running':
      return { label: 'Generating', dotClass: 'vs-status-dot-accent', breathing: true };
    case 'done':
      return { label: 'Ready', dotClass: 'vs-status-dot-ok', breathing: false };
    case 'failed':
      return { label: 'Failed', dotClass: 'vs-status-dot-err', breathing: false };
  }
}

function formatRecipeValue(recipe: Generation['recipe']): string | null {
  if (!recipe) return null;
  if (typeof recipe === 'string') return recipe;
  if (typeof recipe === 'object') {
    const rec = recipe as Record<string, unknown>;
    if (typeof rec.name === 'string' && rec.name) return rec.name;
    if (typeof rec.id === 'string' && rec.id) return rec.id;
    return JSON.stringify(recipe);
  }
  return null;
}

function formatPresetName(preset?: string): string {
  if (!preset) return 'Custom export';
  switch (preset) {
    case 'hero_16x9_master':
      return '16:9 Master (1080p)';
    case 'youtube_16x9_4k':
      return '16:9 Master (4K)';
    case 'hero_16x9_share':
      return '16:9 Share';
    case 'short_9x16_cut':
      return '9:16 Vertical';
    case 'instagram_4x5_feed':
      return 'Instagram Feed (4:5)';
    case 'square_1x1':
      return 'Square (1:1)';
    case 'threads_9x16':
      return 'Threads (9:16)';
    case 'silent_gif_loop':
      return 'Silent GIF Loop';
    case 'poster_png':
      return 'Poster PNG';
    case 'contact_sheet_png':
      return 'Contact Sheet PNG';
    case 'preview_540p':
      return 'Preview 540p';
    default:
      return preset;
  }
}

function inferRenderPresetFromFilename(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.includes('4x5') || lower.includes('instagram')) return 'Instagram Feed (4:5)';
  if (lower.includes('9x16') || lower.includes('vertical')) return '9:16 Vertical';
  if (lower.includes('1x1') || lower.includes('square')) return 'Square (1:1)';
  if (lower.includes('4k')) return '16:9 Master (4K)';
  if (lower.includes('share')) return '16:9 Share';
  if (lower.includes('preview')) return 'Preview 540p';
  if (lower.includes('master') || lower.includes('16x9')) return '16:9 Master (1080p)';
  return 'Render output';
}

interface DisclosureSectionProps {
  title: string;
  right?: React.ReactNode;
  defaultOpen?: boolean;
  children: React.ReactNode;
}

const DisclosureSection: React.FC<DisclosureSectionProps> = ({
  title,
  right,
  defaultOpen = true,
  children,
}) => {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section
      className="flex flex-col"
      style={{ borderBottom: '1px solid var(--vs-border-subtle)', paddingBottom: '8px' }}
    >
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          className="vs-disclosure-btn"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <span className="flex items-center gap-1.5">
            {open ? (
              <IconChevronDown size={14} stroke={1.75} className="vs-muted shrink-0" />
            ) : (
              <IconChevronRight size={14} stroke={1.75} className="vs-muted shrink-0" />
            )}
            <span>{title}</span>
          </span>
        </button>
        {right}
      </div>
      {open && <div className="mt-1.5 flex flex-col gap-1.5">{children}</div>}
    </section>
  );
};

function formatBlendModeLabel(mode?: BlendMode | null): string {
  switch (mode) {
    case 'screen':
      return 'Screen';
    case 'multiply':
      return 'Multiply';
    case 'overlay':
      return 'Overlay';
    case 'add':
      return 'Add';
    case 'lighten':
      return 'Lighten';
    case 'darken':
      return 'Darken';
    case 'difference':
      return 'Difference';
    case 'normal':
    default:
      return 'Crossfade';
  }
}

function formatCurveLabel(curve?: KeyframeEasing | null): string {
  switch (curve) {
    case 'linear':
      return 'Linear';
    case 'easeIn':
      return 'Ease in';
    case 'easeOut':
      return 'Ease out';
    case 'cubicBezier':
      return 'Cubic bezier';
    case 'easeInOut':
    default:
      return 'Ease in-out';
  }
}

function formatAlignLabel(align?: BlendAlign | null): string {
  switch (align) {
    case 'end':
      return 'End';
    case 'center':
      return 'Center';
    case 'start':
    default:
      return 'Start';
  }
}

function resolveSourceTransportForClip(
  clip: TimelineClip | null | undefined,
  asset: MediaAsset | null | undefined,
  renderNodes: readonly RenderNodeConfig[],
): SourceTransport | null {
  if (clip) {
    const activeTake = clip.activeTakeId
      ? clip.takes?.find((t) => t.id === clip.activeTakeId)
      : clip.takes?.[clip.takes.length - 1];
    if (activeTake?.sourceTransport) return activeTake.sourceTransport;
    if (clip.generation?.sourceTransport) return clip.generation.sourceTransport;
  }
  if (asset?.sourceTransport) return asset.sourceTransport;
  if (clip?.generation) {
    const matchedNode = renderNodes.find(
      (n) =>
        (clip.generation?.nodeId && n.id === clip.generation.nodeId) ||
        (clip.generation?.nodeName && n.name === clip.generation.nodeName),
    );
    const nodeLabel = matchedNode?.name || clip.generation.nodeName || clip.generation.machine;
    if (nodeLabel) {
      const kind = matchedNode?.transportKind ?? 'http';
      return {
        kind,
        label: nodeLabel,
        ...(kind === 'http' ? { nodeName: nodeLabel } : {}),
        ...(kind === 'mesh' ? { peer: nodeLabel } : {}),
        ...(kind === 'handle' ? { agentTab: nodeLabel } : {}),
      };
    }
  }
  return null;
}

export const InspectorPanel: React.FC<InspectorPanelProps> = ({ onClose }) => {
  const activeProject = useStudioStore((s) => s.activeProject);
  const selectedClipId = useStudioStore((s) => s.selectedClipId);
  const selectedBlendRegionId = useStudioStore((s) => s.selectedBlendRegionId);
  const selectedEffectRegionId = useStudioStore((s) => s.selectedEffectRegionId);
  const selectedLibraryItemIds = useStudioStore((s) => s.selectedLibraryItemIds);
  const libraryItems = useStudioStore((s) => s.libraryItems);
  const exportJobs = useStudioStore((s) => s.exportJobs);
  const changeLog = useStudioStore((s) => s.changeLog);
  const followChanges = useStudioStore((s) => s.followChanges);
  const engines = useStudioStore((s) => s.engines);
  const studioConfig = useStudioStore((s) => s.studioConfig);
  const lintIssues = useStudioStore((s) => s.lintIssues);
  const playheadSec = useStudioStore((s) => {
    if (s.inspectorTab === 'captions') return Math.floor(s.playheadSec * 5) / 5;
    if (s.inspectorTab === 'clip' && s.selectedClipId) {
      return s.isPlaying ? Math.round(s.playheadSec * 15) / 15 : s.playheadSec;
    }
    return -1;
  });
  const tab = useStudioStore((s) => s.inspectorTab);

  const setTab = useStudioStore((s) => s.setInspectorTab);
  const setPlayheadSec = useStudioStore((s) => s.setPlayheadSec);
  const setSelectedClipId = useStudioStore((s) => s.setSelectedClipId);
  const setTakesCompareClipId = useStudioStore((s) => s.setTakesCompareClipId);
  const setViewportMode = useStudioStore((s) => s.setViewportMode);
  const setFollowChanges = useStudioStore((s) => s.setFollowChanges);
  const undoOwnerOp = useStudioStore((s) => s.undoOwnerOp);
  const askToRevertAgentOp = useStudioStore((s) => s.askToRevertAgentOp);
  const askToRestoreOriginalRef = useStudioStore((s) => s.askToRestoreOriginalRef);
  const askToGenerate = useStudioStore((s) => s.askToGenerate);
  const askToUseTake = useStudioStore((s) => s.askToUseTake);
  const askAboutClip = useStudioStore((s) => s.askAboutClip);
  const askAboutTransition = useStudioStore((s) => s.askAboutTransition);
  const openLinkedAudioClip = useStudioStore((s) => s.openLinkedAudioClip);
  const openRegenerateComment = useStudioStore((s) => s.openRegenerateComment);
  const setCommentDraft = useStudioStore((s) => s.setCommentDraft);

  const [copiedPath, setCopiedPath] = useState(false);
  const [previewRefItem, setPreviewRefItem] = useState<ResolvedClipRefItem | null>(null);
  const copiedPathTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copiedPathTimerRef.current) {
        clearTimeout(copiedPathTimerRef.current);
        copiedPathTimerRef.current = null;
      }
    };
  }, []);

  const selectedLibraryItemId =
    selectedLibraryItemIds.length > 0
      ? selectedLibraryItemIds[selectedLibraryItemIds.length - 1]
      : null;

  const activeRegionId = selectedEffectRegionId ?? selectedBlendRegionId;

  const selectedEffectRegion: EffectRegion | null = useMemo(() => {
    if (!activeProject || !activeRegionId) return null;
    return (
      (activeProject.timeline.effectRegions ?? []).find((r) => r.id === activeRegionId) ??
      null
    );
  }, [activeProject, activeRegionId]);

  const selectedBlendRegion: BlendRegion | null = useMemo(() => {
    if (!activeProject || !activeRegionId || selectedEffectRegion) return null;
    const fromProject = (activeProject.blendRegions ?? []).find(
      (r) => r.id === activeRegionId,
    );
    if (fromProject) return fromProject;
    for (const c of activeProject.timeline.clips) {
      if (c.blendRegion && c.blendRegion.id === activeRegionId) {
        return c.blendRegion;
      }
    }
    return null;
  }, [activeProject, activeRegionId, selectedEffectRegion]);

  const selectedLibraryItem: LibraryViewItem | null = useMemo(
    () =>
      !selectedEffectRegion && !selectedBlendRegion && selectedLibraryItemId
        ? libraryItems.find((item) => item.id === selectedLibraryItemId) ?? null
        : null,
    [libraryItems, selectedLibraryItemId, selectedBlendRegion, selectedEffectRegion],
  );

  const selectedClip: TimelineClip | null = useMemo(
    () =>
      !selectedEffectRegion && !selectedBlendRegion && !selectedLibraryItem && selectedClipId
        ? activeProject?.timeline.clips.find((c) => c.id === selectedClipId) ?? null
        : null,
    [activeProject, selectedClipId, selectedLibraryItem, selectedBlendRegion, selectedEffectRegion],
  );

  const selectedClipTrack = useMemo(
    () =>
      selectedClip
        ? activeProject?.timeline.tracks.find((t) => t.id === selectedClip.trackId) ?? null
        : null,
    [activeProject, selectedClip],
  );

  // Resolve underlying MediaAsset & linked clip(s) for either Library item or Timeline clip
  const inspectedContext = useMemo(() => {
    if (!activeProject) return null;
    const tracksById = new Map(activeProject.timeline.tracks.map((t) => [t.id, t]));

    if (selectedLibraryItem) {
      const asset: MediaAsset | null =
        activeProject.mediaBin.find((m) => m.id === selectedLibraryItem.id) ?? null;

      // Clips using this Library item (from API usages or live project state)
      const directClips = activeProject.timeline.clips.filter(
        (c) =>
          c.mediaId === selectedLibraryItem.id ||
          selectedLibraryItem.usages.some((u) => u.clipId === c.id),
      );

      const usages: LibraryItemUsage[] =
        selectedLibraryItem.usages.length > 0
          ? selectedLibraryItem.usages
          : directClips.map((c) => ({
              clipId: c.id,
              clipName: c.name,
              trackId: c.trackId,
              trackName: tracksById.get(c.trackId)?.name ?? c.trackId,
              startSec: c.startSec,
              endSec: Number((c.startSec + c.durationSec).toFixed(3)),
            }));

      const primaryClip = directClips.find((c) => c.generation) ?? directClips[0] ?? null;
      const refs: ClipRef[] = [];
      const seenRef = new Set<string>();
      for (const c of directClips) {
        for (const r of [...(c.refs ?? []), ...(c.generation?.refs ?? [])]) {
          if (seenRef.has(r.id)) continue;
          seenRef.add(r.id);
          refs.push(r);
        }
      }

      const matchedRenderJob: ExportJob | null =
        selectedLibraryItem.kind === 'render'
          ? exportJobs.find((job) =>
              job.outputs.some(
                (o) =>
                  o.filename === selectedLibraryItem.name ||
                  o.relPath === selectedLibraryItem.relPath,
              ),
            ) ?? null
          : null;

      const librarySourceTransport =
        (selectedLibraryItem as LibraryViewItem & { sourceTransport?: SourceTransport })
          .sourceTransport ??
        resolveSourceTransportForClip(primaryClip, asset, studioConfig?.renderNodes ?? []);

      const isRoughCutItem =
        selectedLibraryItem.preset === 'rough_cut' ||
        selectedLibraryItem.destinationId === 'rough_cut' ||
        /rough[-_\s]?cut/i.test(`${selectedLibraryItem.name || ''} ${selectedLibraryItem.relPath || ''}`);
      const durationVal = selectedLibraryItem.durationSec ?? asset?.durationSec;
      const roughCutTitle =
        typeof durationVal === 'number' && Number.isFinite(durationVal)
          ? `Rough cut · ${formatLibraryDuration(durationVal)}`
          : 'Rough cut';

      return {
        mode: 'library' as const,
        clip: primaryClip,
        title: isRoughCutItem ? roughCutTitle : selectedLibraryItem.name,
        subtitle: isRoughCutItem
          ? 'Rough cut'
          : KIND_DISPLAY[selectedLibraryItem.kind] ?? selectedLibraryItem.kind,
        kindLabel: isRoughCutItem
          ? 'Rough cut'
          : KIND_DISPLAY[selectedLibraryItem.kind] ?? selectedLibraryItem.kind,
        isRoughCut: isRoughCutItem,
        isRender: selectedLibraryItem.kind === 'render',
        isGenerated:
          selectedLibraryItem.kind === 'generated' ||
          Boolean(primaryClip?.generation) ||
          Boolean(asset?.provenance),
        width: selectedLibraryItem.width ?? asset?.width,
        height: selectedLibraryItem.height ?? asset?.height,
        durationSec: durationVal,
        fps: asset?.fps ?? activeProject.metadata.fps,
        sizeBytes: selectedLibraryItem.sizeBytes ?? asset?.sizeBytes,
        filePath: selectedLibraryItem.absPath || selectedLibraryItem.relPath,
        relPath: selectedLibraryItem.relPath,
        addedAt: selectedLibraryItem.addedAt,
        status: primaryClip?.status ?? null,
        clipRange: null as { startSec: number; endSec: number } | null,
        generation: primaryClip?.generation ?? null,
        provenance: asset?.provenance ?? null,
        sourceTransport: isRoughCutItem ? null : librarySourceTransport,
        customSourceNote: isRoughCutItem ? 'Made with Export rough cut' : null,
        fallbackPrompt: selectedLibraryItem.prompt ?? selectedLibraryItem.generation?.prompt ?? null,
        actor: primaryClip?.createdBy ?? primaryClip?.updatedBy ?? null,
        shotCard: primaryClip?.shotCard ?? null,
        refs,
        usages,
        renderJob: matchedRenderJob,
      };
    }

    if (selectedClip) {
      const asset: MediaAsset | null = selectedClip.mediaId
        ? activeProject.mediaBin.find((m) => m.id === selectedClip.mediaId) ?? null
        : null;
      const libMatch = selectedClip.mediaId
        ? libraryItems.find((i) => i.id === selectedClip.mediaId) ?? null
        : null;
      const usages: LibraryItemUsage[] = selectedClip.mediaId
        ? activeProject.timeline.clips
            .filter((c) => c.mediaId === selectedClip.mediaId)
            .map((c) => ({
              clipId: c.id,
              clipName: c.name,
              trackId: c.trackId,
              trackName: tracksById.get(c.trackId)?.name ?? c.trackId,
              startSec: c.startSec,
              endSec: Number((c.startSec + c.durationSec).toFixed(3)),
            }))
        : [
            {
              clipId: selectedClip.id,
              clipName: selectedClip.name,
              trackId: selectedClip.trackId,
              trackName: selectedClipTrack?.name ?? selectedClip.trackId,
              startSec: selectedClip.startSec,
              endSec: Number((selectedClip.startSec + selectedClip.durationSec).toFixed(3)),
            },
          ];

      const refsMap = new Map<string, ClipRef>();
      for (const r of [...(selectedClip.refs ?? []), ...(selectedClip.generation?.refs ?? [])]) {
        refsMap.set(r.id, r);
      }

      const kindLabel = asset
        ? KIND_DISPLAY[asset.kind === 'html_scene' ? 'scene' : asset.kind]
        : selectedClipTrack?.name ?? 'Clip';

      const clipSourceTransport = resolveSourceTransportForClip(
        selectedClip,
        asset,
        studioConfig?.renderNodes ?? [],
      );

      return {
        mode: 'clip' as const,
        clip: selectedClip,
        title: selectedClip.name,
        subtitle: selectedClipTrack?.name ?? 'Timeline clip',
        kindLabel,
        isRender: false,
        isGenerated:
          asset?.kind === 'generated' ||
          Boolean(selectedClip.generation) ||
          Boolean(asset?.provenance),
        width: asset?.width ?? libMatch?.width,
        height: asset?.height ?? libMatch?.height,
        durationSec: selectedClip.durationSec,
        fps: asset?.fps ?? activeProject.metadata.fps,
        sizeBytes: asset?.sizeBytes ?? libMatch?.sizeBytes,
        filePath: libMatch?.absPath || asset?.relPath || null,
        relPath: asset?.relPath || null,
        addedAt: asset?.addedAt ?? activeProject.metadata.updatedAt,
        status: selectedClip.status ?? null,
        clipRange: {
          startSec: selectedClip.startSec,
          endSec: Number((selectedClip.startSec + selectedClip.durationSec).toFixed(3)),
        },
        generation: selectedClip.generation ?? null,
        provenance: asset?.provenance ?? null,
        sourceTransport: clipSourceTransport,
        fallbackPrompt: selectedClip.generation?.prompt ?? null,
        actor: selectedClip.createdBy ?? selectedClip.updatedBy ?? null,
        shotCard: selectedClip.shotCard ?? null,
        refs: Array.from(refsMap.values()),
        usages,
        renderJob: null as ExportJob | null,
      };
    }

    return null;
  }, [
    activeProject,
    selectedLibraryItem,
    selectedClip,
    selectedClipTrack,
    libraryItems,
    exportJobs,
    studioConfig?.renderNodes,
  ]);

  const activeCaptionTrack = useMemo(() => {
    if (!activeProject) return null;
    const id = activeProject.captions.activeTrackId;
    return (
      activeProject.captions.tracks.find((t) => t.id === id) ??
      activeProject.captions.tracks[0] ??
      null
    );
  }, [activeProject]);

  const handleCopyPath = async (pathText: string) => {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(pathText);
      }
      setCopiedPath(true);
      if (copiedPathTimerRef.current) clearTimeout(copiedPathTimerRef.current);
      copiedPathTimerRef.current = setTimeout(() => {
        copiedPathTimerRef.current = null;
        setCopiedPath(false);
      }, 1600);
    } catch {
      // ignore clipboard restrictions
    }
  };

  const handleJumpToUsage = (usage: LibraryItemUsage) => {
    setViewportMode('preview');
    setPlayheadSec(usage.startSec);
    setSelectedClipId(usage.clipId);
  };

  const handleJumpToChangeClip = (entry: ChangeLogEntry) => {
    if (!activeProject || entry.changedClipIds.length === 0) return;
    const clip = activeProject.timeline.clips.find((c) =>
      entry.changedClipIds.includes(c.id),
    );
    if (!clip) return;
    setViewportMode('preview');
    setPlayheadSec(clip.startSec);
    setSelectedClipId(clip.id);
  };

  const statusDisplay = useMemo(() => {
    if (inspectedContext?.clip?.slot) {
      const slotStatus = formatShotSlotStatus(
        inspectedContext.clip.slot.status,
        inspectedContext.clip.generation?.progress,
      );
      return {
        label: slotStatus.label,
        dotClass: slotStatus.dotClass,
        rawStatus: inspectedContext.clip.slot.status,
      };
    }
    const base = formatClipStatus(inspectedContext?.status);
    if (base) {
      return {
        ...base,
        rawStatus: inspectedContext?.status ?? 'none',
      };
    }
    if (inspectedContext?.clip?.generation?.status === 'running') {
      const rawPct = inspectedContext.clip.generation.progress;
      const pct =
        typeof rawPct === 'number' && Number.isFinite(rawPct) && rawPct > 0
          ? Math.max(0, Math.min(100, Math.round(rawPct)))
          : null;
      return {
        label: pct !== null ? `Generating ${pct}%` : 'Generating',
        dotClass: 'vs-status-dot-accent vs-status-dot-breathing',
        rawStatus: 'generating',
      };
    }
    return null;
  }, [inspectedContext]);
  const matchedAdapter = useMemo(
    () => findAdapterForGeneration(inspectedContext?.generation, engines),
    [inspectedContext?.generation, engines],
  );
  const shotDisplay = useMemo(
    () =>
      resolveShotCardDisplay(
        inspectedContext?.shotCard,
        inspectedContext?.generation,
        studioConfig?.gates ?? [],
      ),
    [inspectedContext?.shotCard, inspectedContext?.generation, studioConfig?.gates],
  );
  const frameIndexing =
    activeProject?.metadata.frameIndexing ?? studioConfig?.project ?? null;

  const effectInspectorData = useMemo(() => {
    if (!selectedEffectRegion || !activeProject) return null;
    const upperClip =
      activeProject.timeline.clips.find((c) => c.id === selectedEffectRegion.upperClipId) ?? null;
    const lowerClip =
      activeProject.timeline.clips.find((c) => c.id === selectedEffectRegion.lowerClipId) ?? null;
    const durationSec = Math.max(0, selectedEffectRegion.endSec - selectedEffectRegion.startSec);
    const kindLabel =
      selectedEffectRegion.kind === 'reveal'
        ? 'Diagonal reveal'
        : selectedEffectRegion.kind === 'pip'
          ? 'Picture-in-picture'
          : 'Blend';
    return {
      region: selectedEffectRegion,
      upperClip,
      lowerClip,
      durationSec,
      kindLabel,
    };
  }, [selectedEffectRegion, activeProject]);

  const blendInspectorData = useMemo(() => {
    if (!selectedBlendRegion || !activeProject) return null;
    const upperClip =
      activeProject.timeline.clips.find((c) => c.id === selectedBlendRegion.upperClipId) ?? null;
    const lowerClip =
      activeProject.timeline.clips.find((c) => c.id === selectedBlendRegion.lowerClipId) ?? null;
    const upperAsset = upperClip?.mediaId
      ? activeProject.mediaBin.find((m) => m.id === upperClip.mediaId) ?? null
      : null;
    const upperSourceTransport = resolveSourceTransportForClip(
      upperClip,
      upperAsset,
      studioConfig?.renderNodes ?? [],
    );
    const modeLabel = formatBlendModeLabel(upperClip?.blendMode);
    return {
      region: selectedBlendRegion,
      upperClip,
      lowerClip,
      modeLabel,
      title: `${modeLabel} · ${selectedBlendRegion.duration.toFixed(1)}s`,
      sourceLine: formatSourceTransportLine(upperSourceTransport),
    };
  }, [selectedBlendRegion, activeProject, studioConfig?.renderNodes]);

  const sourceTransportLine = formatSourceTransportLine(inspectedContext?.sourceTransport);

  return (
    <aside
      aria-label="Inspector"
      data-agent-id="inspector"
      className="vs-panel flex h-full flex-col overflow-hidden"
    >
      {/* 32px Panel Header: Inspector | Captions | Changes */}
      <div className="vs-panel-header" style={{ padding: '0 8px' }}>
        <div
          className="vs-segmented flex-1"
          role="tablist"
          aria-label="Inspector sections"
          data-agent-id="inspector-tabs"
          style={{ height: '24px', padding: '1px' }}
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'clip' || tab === 'comments'}
            data-testid="inspector-tab-clip"
            className={`vs-segmented-btn flex-1 ${tab === 'clip' || tab === 'comments' ? 'is-selected' : ''}`}
            style={{ height: '20px', padding: '0 5px', fontSize: '11px' }}
            onClick={() => setTab('clip')}
          >
            <span>Inspector</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'captions'}
            data-testid="inspector-tab-captions"
            className={`vs-segmented-btn flex-1 ${tab === 'captions' ? 'is-selected' : ''}`}
            style={{ height: '20px', padding: '0 5px', fontSize: '11px' }}
            onClick={() => setTab('captions')}
          >
            <span>Captions</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'changes'}
            data-testid="inspector-tab-changes"
            className={`vs-segmented-btn flex-1 ${tab === 'changes' ? 'is-selected' : ''}`}
            style={{ height: '20px', padding: '0 5px', fontSize: '11px' }}
            onClick={() => setTab('changes')}
          >
            <span>Changes</span>
          </button>
        </div>

        {onClose && (
          <button
            type="button"
            className="vs-btn vs-btn-ghost vs-btn-icon"
            style={{ height: '24px', width: '24px', minWidth: '24px' }}
            aria-label="Close inspector"
            title="Close inspector"
            onClick={onClose}
          >
            <IconX size={14} stroke={1.75} />
          </button>
        )}
      </div>

      {/* Tab Body */}
      <div data-agent-id="inspector-body" className="flex-1 overflow-y-auto p-3">
        {/* Read-Only Inspector Tab */}
        {(tab === 'clip' || tab === 'comments') && (
          <>
            {effectInspectorData ? (
              <div
                data-testid="inspector-effect-region-section"
                data-agent-id={`effect:${effectInspectorData.region.id}`}
                data-inspect-mode="effect"
                className="flex flex-col gap-3 text-[12px]"
              >
                <div
                  className="flex flex-col gap-1 pb-3"
                  style={{ borderBottom: '1px solid var(--vs-border-subtle)' }}
                >
                  <span className="vs-muted text-[11px]">Between-tracks effect</span>
                  <div
                    className="truncate text-[13px] font-semibold"
                    title={effectInspectorData.region.label}
                  >
                    {effectInspectorData.region.label}
                  </div>
                </div>

                <DisclosureSection title="Details" defaultOpen>
                  <div className="vs-ro-kv-list">
                    <div className="vs-ro-kv-row">
                      <span className="vs-ro-kv-key">Kind</span>
                      <span className="vs-ro-kv-val">{effectInspectorData.kindLabel}</span>
                    </div>
                    <div className="vs-ro-kv-row">
                      <span className="vs-ro-kv-key">Range</span>
                      <span className="vs-ro-kv-val vs-mono">
                        {formatLibraryDuration(effectInspectorData.region.startSec)}–
                        {formatLibraryDuration(effectInspectorData.region.endSec)}
                      </span>
                    </div>
                    <div className="vs-ro-kv-row">
                      <span className="vs-ro-kv-key">Duration</span>
                      <span className="vs-ro-kv-val vs-mono">
                        {effectInspectorData.durationSec.toFixed(1)}s
                      </span>
                    </div>
                    <div className="vs-ro-kv-row">
                      <span className="vs-ro-kv-key">Upper clip</span>
                      {effectInspectorData.upperClip ? (
                        <button
                          type="button"
                          className="vs-btn vs-btn-ghost text-[12px]"
                          style={{ height: '20px', padding: 0, justifyContent: 'flex-end', border: 'none' }}
                          onClick={() => {
                            setPlayheadSec(effectInspectorData.upperClip!.startSec);
                            setSelectedClipId(effectInspectorData.upperClip!.id);
                          }}
                        >
                          {effectInspectorData.upperClip.name}
                        </button>
                      ) : (
                        <span className="vs-ro-kv-val vs-mono">
                          {effectInspectorData.region.upperClipId}
                        </span>
                      )}
                    </div>
                    <div className="vs-ro-kv-row">
                      <span className="vs-ro-kv-key">Lower clip</span>
                      {effectInspectorData.lowerClip ? (
                        <button
                          type="button"
                          className="vs-btn vs-btn-ghost text-[12px]"
                          style={{ height: '20px', padding: 0, justifyContent: 'flex-end', border: 'none' }}
                          onClick={() => {
                            setPlayheadSec(effectInspectorData.lowerClip!.startSec);
                            setSelectedClipId(effectInspectorData.lowerClip!.id);
                          }}
                        >
                          {effectInspectorData.lowerClip.name}
                        </button>
                      ) : (
                        <span className="vs-ro-kv-val vs-mono">
                          {effectInspectorData.region.lowerClipId}
                        </span>
                      )}
                    </div>
                  </div>
                </DisclosureSection>

                {effectInspectorData.region.declaredParams &&
                effectInspectorData.region.declaredParams.length > 0 ? (
                  <DisclosureSection title="Parameters" defaultOpen>
                    <OverlayParamsPanel
                      targetId={effectInspectorData.region.id}
                      params={effectInspectorData.region.declaredParams}
                      values={effectInspectorData.region.params ?? {}}
                      readOnly
                      onAskToChange={() => {
                        setViewportMode('preview');
                        setPlayheadSec(effectInspectorData.region.startSec);
                        setCommentDraft({
                          tIn: effectInspectorData.region.startSec,
                          tOut: effectInspectorData.region.endSec,
                          trackId: effectInspectorData.upperClip?.trackId ?? null,
                          clipId: effectInspectorData.upperClip?.id ?? null,
                          rect: null,
                          isPoint: false,
                          anchorClient: null,
                          selectionClientRect: null,
                          initialText: `Change ${effectInspectorData.region.label}: `,
                          composerOpen: true,
                        });
                      }}
                    />
                  </DisclosureSection>
                ) : (
                  <DisclosureSection title="Parameters" defaultOpen>
                    {Object.keys(effectInspectorData.region.params ?? {}).length === 0 ? (
                      <span className="vs-muted text-[12px]">Read-only effect region.</span>
                    ) : (
                      <div className="vs-ro-kv-list">
                        {Object.entries(effectInspectorData.region.params ?? {}).map(([k, v]) => (
                          <div key={k} className="vs-ro-kv-row">
                            <span className="vs-ro-kv-key">{k}</span>
                            <span className="vs-ro-kv-val vs-mono">
                              {typeof v === 'boolean' ? (v ? 'Yes' : 'No') : String(v ?? '')}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                    <div className="pt-1">
                      <button
                        type="button"
                        className="vs-btn"
                        onClick={() => {
                          setViewportMode('preview');
                          setPlayheadSec(effectInspectorData.region.startSec);
                          setCommentDraft({
                            tIn: effectInspectorData.region.startSec,
                            tOut: effectInspectorData.region.endSec,
                            trackId: effectInspectorData.upperClip?.trackId ?? null,
                            clipId: effectInspectorData.upperClip?.id ?? null,
                            rect: null,
                            isPoint: false,
                            anchorClient: null,
                            selectionClientRect: null,
                            initialText: `Change ${effectInspectorData.region.label}: `,
                            composerOpen: true,
                          });
                        }}
                      >
                        <IconMessagePlus size={13} stroke={1.75} />
                        <span>Ask to change</span>
                      </button>
                    </div>
                  </DisclosureSection>
                )}
              </div>
            ) : blendInspectorData ? (
              <div
                data-testid="inspector-blend-section"
                data-agent-id={`effect:${blendInspectorData.region.id}`}
                data-inspect-mode="blend"
                className="flex flex-col gap-3 text-[12px]"
              >
                {/* Read-only Blend Identity Header */}
                <div
                  className="flex flex-col gap-1 pb-3"
                  style={{ borderBottom: '1px solid var(--vs-border-subtle)' }}
                >
                  <span className="vs-muted text-[11px]">Cross-track blend</span>
                  <div className="truncate text-[13px] font-semibold" title={blendInspectorData.title}>
                    {blendInspectorData.title}
                  </div>
                </div>

                {/* Strictly Read-Only Blend Section (no manual blend edit controls) */}
                <DisclosureSection title="Blend" defaultOpen>
                  <div className="vs-ro-kv-list">
                    <div className="vs-ro-kv-row">
                      <span className="vs-ro-kv-key">Mode</span>
                      <span className="vs-ro-kv-val" data-testid="blend-inspector-mode">
                        {blendInspectorData.modeLabel}
                      </span>
                    </div>
                    <div className="vs-ro-kv-row">
                      <span className="vs-ro-kv-key">Duration</span>
                      <span className="vs-ro-kv-val vs-mono" data-testid="blend-inspector-duration">
                        {blendInspectorData.region.duration.toFixed(1)}s
                      </span>
                    </div>
                    <div className="vs-ro-kv-row">
                      <span className="vs-ro-kv-key">Curve</span>
                      <span className="vs-ro-kv-val" data-testid="blend-inspector-curve">
                        {formatCurveLabel(blendInspectorData.region.curve)}
                      </span>
                    </div>
                    <div className="vs-ro-kv-row">
                      <span className="vs-ro-kv-key">Align</span>
                      <span className="vs-ro-kv-val" data-testid="blend-inspector-align">
                        {formatAlignLabel(blendInspectorData.region.align)}
                      </span>
                    </div>
                    <div className="vs-ro-kv-row">
                      <span className="vs-ro-kv-key">Upper clip</span>
                      {blendInspectorData.upperClip ? (
                        <button
                          type="button"
                          className="vs-btn vs-btn-ghost text-[12px]"
                          style={{
                            height: '20px',
                            padding: 0,
                            margin: 0,
                            justifyContent: 'flex-end',
                            border: 'none',
                          }}
                          data-testid="blend-inspector-upper-clip"
                          onClick={() => {
                            setPlayheadSec(blendInspectorData.upperClip!.startSec);
                            setSelectedClipId(blendInspectorData.upperClip!.id);
                          }}
                        >
                          {blendInspectorData.upperClip.name}
                        </button>
                      ) : (
                        <span className="vs-ro-kv-val vs-mono" data-testid="blend-inspector-upper-clip">
                          {blendInspectorData.region.upperClipId}
                        </span>
                      )}
                    </div>
                    <div className="vs-ro-kv-row">
                      <span className="vs-ro-kv-key">Lower clip</span>
                      {blendInspectorData.lowerClip ? (
                        <button
                          type="button"
                          className="vs-btn vs-btn-ghost text-[12px]"
                          style={{
                            height: '20px',
                            padding: 0,
                            margin: 0,
                            justifyContent: 'flex-end',
                            border: 'none',
                          }}
                          data-testid="blend-inspector-lower-clip"
                          onClick={() => {
                            setPlayheadSec(blendInspectorData.lowerClip!.startSec);
                            setSelectedClipId(blendInspectorData.lowerClip!.id);
                          }}
                        >
                          {blendInspectorData.lowerClip.name}
                        </button>
                      ) : (
                        <span className="vs-ro-kv-val vs-mono" data-testid="blend-inspector-lower-clip">
                          {blendInspectorData.region.lowerClipId}
                        </span>
                      )}
                    </div>
                  </div>
                </DisclosureSection>
              </div>
            ) : !inspectedContext ? (
              <div className="vs-muted flex flex-col items-center justify-center p-6 text-center text-[12px]">
                Select a clip on the timeline or an item in Library to inspect its details.
              </div>
            ) : (
              <div
                data-testid="readonly-inspector"
                data-inspect-mode={inspectedContext.mode}
                data-agent-id={
                  inspectedContext.clip?.slot?.shotId
                    ? `shot:${inspectedContext.clip.slot.shotId}`
                    : inspectedContext.clip?.id
                      ? `clip:${inspectedContext.clip.id}`
                      : selectedLibraryItem?.id
                        ? `media:${selectedLibraryItem.id}`
                        : undefined
                }
                className="flex flex-col gap-3 text-[12px]"
              >
                {/* Read-only Identity Header */}
                <div
                  className="flex flex-col gap-1 pb-3"
                  style={{ borderBottom: '1px solid var(--vs-border-subtle)' }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="vs-muted text-[11px]">
                      {inspectedContext.mode === 'library'
                        ? 'Library'
                        : inspectedContext.subtitle}
                    </span>
                    {inspectedContext.mode === 'clip' && statusDisplay && (
                      <span
                        className="vs-status"
                        data-testid="clip-status-display"
                        data-clip-status={statusDisplay.rawStatus}
                      >
                        <span
                          className={`vs-status-dot ${statusDisplay.dotClass}`}
                          aria-hidden="true"
                        />
                        <span>{statusDisplay.label}</span>
                      </span>
                    )}
                    {!statusDisplay && inspectedContext.mode === 'clip' && (
                      <span
                        className="hidden"
                        data-testid="clip-status-display"
                        data-clip-status="none"
                      />
                    )}
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <div
                      className="min-w-0 truncate text-[13px] font-semibold"
                      data-testid="inspector-header-title"
                      title={
                        inspectedContext.mode === 'library'
                          ? 'isRoughCut' in inspectedContext && inspectedContext.isRoughCut
                            ? inspectedContext.title
                            : `${inspectedContext.title} · ${inspectedContext.kindLabel}`
                          : inspectedContext.title
                      }
                    >
                      {inspectedContext.mode === 'library'
                        ? 'isRoughCut' in inspectedContext && inspectedContext.isRoughCut
                          ? inspectedContext.title
                          : `${inspectedContext.title} · ${inspectedContext.kindLabel}`
                        : inspectedContext.title}
                    </div>
                    {inspectedContext.mode === 'clip' &&
                      inspectedContext.clip &&
                      ((inspectedContext.clip.takes && inspectedContext.clip.takes.length > 0) ||
                        (inspectedContext.clip.slot &&
                          (inspectedContext.clip.slot.takes.length > 0 ||
                            inspectedContext.clip.slot.guidePasses.length > 0 ||
                            inspectedContext.clip.slot.keys.length > 0))) && (
                        <button
                          type="button"
                          className="vs-btn shrink-0"
                          style={{ height: '24px', padding: '0 8px', fontSize: '11px' }}
                          data-testid="inspector-compare-takes-btn"
                          onClick={() => setTakesCompareClipId(inspectedContext.clip!.id)}
                        >
                          <IconLayoutColumns size={13} stroke={1.75} />
                          <span>Compare</span>
                        </button>
                      )}
                  </div>
                </div>

                {/* 0a. HTML Overlay Declared Parameters (Read-only + Ask to change in section header) */}
                {inspectedContext.mode === 'clip' && inspectedContext.clip?.overlay && (
                  <DisclosureSection
                    title="Overlay parameters"
                    defaultOpen
                    right={
                      <button
                        type="button"
                        className="vs-btn shrink-0"
                        style={{ height: '22px', padding: '0 7px', fontSize: '11px' }}
                        data-testid={`overlay-ask-change-${inspectedContext.clip.id}`}
                        onClick={() =>
                          askAboutClip(
                            inspectedContext.clip!.id,
                            `Change overlay parameters on ${inspectedContext.clip!.name}: `,
                          )
                        }
                      >
                        <IconMessagePlus size={12} stroke={1.75} />
                        <span>Ask to change</span>
                      </button>
                    }
                  >
                    <OverlayParamsPanel
                      targetId={inspectedContext.clip.id}
                      params={inspectedContext.clip.overlay.manifest.params}
                      values={inspectedContext.clip.overlay.params ?? {}}
                      readOnly
                    />
                  </DisclosureSection>
                )}

                {/* 0b. Shot Slot Section (Render Content Star — strictly Read-Only + Ask) */}
                {inspectedContext.mode === 'clip' && inspectedContext.clip?.slot && (
                  <DisclosureSection title="Shot slot" defaultOpen>
                    <SlotInspectorSection
                      projectSlug={activeProject?.metadata.slug ?? 'domios-demo'}
                      clip={inspectedContext.clip}
                      slot={inspectedContext.clip.slot}
                      fps={activeProject?.metadata.fps ?? 30}
                      mediaBin={activeProject?.mediaBin ?? []}
                      engineLabel={resolveEngineLabel(inspectedContext.generation, matchedAdapter)}
                      recipeLabel={
                        resolveActiveRecipe(inspectedContext.generation, matchedAdapter)?.name ??
                        formatRecipeShortName(inspectedContext.generation?.recipe)
                      }
                      onCommentSlot={(targetClip, shotId, anchor) => {
                        setPlayheadSec(targetClip.startSec);
                        setCommentDraft({
                          tIn: targetClip.startSec,
                          tOut: Number((targetClip.startSec + targetClip.durationSec).toFixed(3)),
                          trackId: targetClip.trackId,
                          clipId: targetClip.id,
                          rect: null,
                          isPoint: false,
                          anchorClient: anchor ?? null,
                          selectionClientRect: null,
                          initialText: `${shotId}: `,
                          composerOpen: true,
                        });
                      }}
                      onAskToHold={(targetClip, shotId, anchor) => {
                        setPlayheadSec(targetClip.startSec);
                        setCommentDraft({
                          tIn: targetClip.startSec,
                          tOut: Number((targetClip.startSec + targetClip.durationSec).toFixed(3)),
                          trackId: targetClip.trackId,
                          clipId: targetClip.id,
                          rect: null,
                          isPoint: false,
                          anchorClient: anchor ?? null,
                          selectionClientRect: null,
                          initialText: `Hold ${shotId}: `,
                          composerOpen: true,
                        });
                      }}
                      onAskToReleaseHold={(targetClip, shotId, anchor) => {
                        setPlayheadSec(targetClip.startSec);
                        setCommentDraft({
                          tIn: targetClip.startSec,
                          tOut: Number((targetClip.startSec + targetClip.durationSec).toFixed(3)),
                          trackId: targetClip.trackId,
                          clipId: targetClip.id,
                          rect: null,
                          isPoint: false,
                          anchorClient: anchor ?? null,
                          selectionClientRect: null,
                          initialText: `Release hold on ${shotId}: `,
                          composerOpen: true,
                        });
                      }}
                      onAskToGenerate={askToGenerate}
                      onAskToUseTake={askToUseTake}
                    />
                  </DisclosureSection>
                )}

                {/* 0c. Linked Audio Section (Read-only Audio App-Link provenance + Open linked app) */}
                {inspectedContext.mode === 'clip' && inspectedContext.clip?.appLink && (() => {
                  const link = inspectedContext.clip.appLink;
                  const appDisplay = formatLinkedAppName(link.app);
                  const projectDisplay =
                    link.title?.trim() || formatLinkedAppName(link.project);
                  const targetDisplay =
                    link.target === 'mix'
                      ? 'Mix'
                      : link.target.startsWith('stem:')
                        ? `${formatLinkedAppName(link.target.slice(5))} stem`
                        : link.target;
                  const followDisplay = link.follow === 'pinned' ? 'Pinned' : 'Latest';
                  const isBehind = link.follow === 'pinned' && Boolean(link.newerRevisionAvailable);
                  return (
                    <DisclosureSection title="Linked audio" defaultOpen>
                      <div
                        data-testid="inspector-linked-audio-section"
                        data-agent-id="inspector-linked-audio"
                        className="flex flex-col gap-2"
                      >
                        <div className="vs-ro-kv-list">
                          <div className="vs-ro-kv-row">
                            <span className="vs-ro-kv-key">App</span>
                            <span
                              className="vs-ro-kv-val"
                              data-testid="linked-audio-app"
                              data-app-slug={link.app}
                              title={link.app}
                            >
                              {appDisplay}
                            </span>
                          </div>
                          <div className="vs-ro-kv-row">
                            <span className="vs-ro-kv-key">Project</span>
                            <span
                              className="vs-ro-kv-val"
                              data-testid="linked-audio-project"
                              title={link.project}
                            >
                              {projectDisplay}
                            </span>
                          </div>
                          <div className="vs-ro-kv-row">
                            <span className="vs-ro-kv-key">Target</span>
                            <span
                              className="vs-ro-kv-val"
                              data-testid="linked-audio-target"
                              title={link.target}
                            >
                              {targetDisplay}
                            </span>
                          </div>
                          <div className="vs-ro-kv-row">
                            <span className="vs-ro-kv-key">Revision</span>
                            <span
                              className="vs-ro-kv-val vs-mono"
                              data-testid="linked-audio-revision"
                            >
                              rev {link.revision}
                            </span>
                          </div>
                          <div className="vs-ro-kv-row">
                            <span className="vs-ro-kv-key">Follow</span>
                            <span
                              className="vs-ro-kv-val"
                              data-testid="linked-audio-follow"
                            >
                              {followDisplay}
                            </span>
                          </div>
                        </div>

                        {isBehind && (
                          <div
                            className="vs-linked-audio-notice"
                            data-testid="inspector-linked-audio-newer"
                            role="status"
                          >
                            <span className="vs-status-dot vs-status-dot-warn" aria-hidden="true" />
                            <span>
                              {typeof link.latestRevision === 'number'
                                ? `Newer revision available (rev ${link.latestRevision})`
                                : 'Newer revision available'}
                            </span>
                          </div>
                        )}

                        <div className="pt-0.5">
                          <button
                            type="button"
                            className="vs-btn"
                            data-testid="inspector-open-linked-app-btn"
                            onClick={() => void openLinkedAudioClip(inspectedContext.clip!.id)}
                          >
                            <IconExternalLink size={13} stroke={1.75} />
                            <span>Open in {appDisplay}</span>
                          </button>
                        </div>
                      </div>
                    </DisclosureSection>
                  );
                })()}

                {/* 0d. Generalized Layer Compositing (Strictly Read-Only + Comment) */}
                {inspectedContext.mode === 'clip' &&
                  inspectedContext.clip &&
                  clipHasCompositing(inspectedContext.clip, {
                    canvasWidth: activeProject?.metadata.canvas.width ?? 1920,
                    canvasHeight: activeProject?.metadata.canvas.height ?? 1080,
                  }) && (
                    <DisclosureSection title="Compositing" defaultOpen>
                      <CompositingInspectorSection
                        clip={inspectedContext.clip}
                        playheadSec={playheadSec}
                        canvasWidth={activeProject?.metadata.canvas.width ?? 1920}
                        canvasHeight={activeProject?.metadata.canvas.height ?? 1080}
                        beatsPerBar={activeProject?.beatGrid?.beatsPerBar}
                        onCommentCompositing={(targetClip) => {
                          const anchorSec =
                            playheadSec >= targetClip.startSec &&
                            playheadSec <= targetClip.startSec + targetClip.durationSec
                              ? playheadSec
                              : targetClip.startSec;
                          setViewportMode('preview');
                          setPlayheadSec(anchorSec);
                          setCommentDraft({
                            tIn: targetClip.startSec,
                            tOut: Number((targetClip.startSec + targetClip.durationSec).toFixed(3)),
                            trackId: targetClip.trackId,
                            clipId: targetClip.id,
                            rect: null,
                            isPoint: false,
                            anchorClient: null,
                            selectionClientRect: null,
                            initialText: `Compositing on ${targetClip.name}: `,
                            composerOpen: true,
                          });
                        }}
                        onJumpToTime={(absTimeSec) => {
                          setViewportMode('preview');
                          setPlayheadSec(absTimeSec);
                        }}
                      />
                    </DisclosureSection>
                  )}

                {/* 1. Details (Read-Only) */}
                <DisclosureSection title="Details" defaultOpen>
                  {('customSourceNote' in inspectedContext && inspectedContext.customSourceNote
                    ? inspectedContext.customSourceNote
                    : sourceTransportLine) && (
                    <div
                      className="vs-muted text-[11px]"
                      data-testid="inspector-source-transport"
                    >
                      {'customSourceNote' in inspectedContext && inspectedContext.customSourceNote
                        ? inspectedContext.customSourceNote
                        : sourceTransportLine}
                    </div>
                  )}
                  <div className="vs-ro-kv-list">
                    <div className="vs-ro-kv-row">
                      <span className="vs-ro-kv-key">Kind</span>
                      <span className="vs-ro-kv-val">{inspectedContext.kindLabel}</span>
                    </div>

                    {inspectedContext.width && inspectedContext.height && (
                      <div className="vs-ro-kv-row">
                        <span className="vs-ro-kv-key">Resolution</span>
                        <span className="vs-ro-kv-val vs-mono">
                          {inspectedContext.width}×{inspectedContext.height}
                        </span>
                      </div>
                    )}

                    {typeof inspectedContext.durationSec === 'number' && (
                      <div className="vs-ro-kv-row">
                        <span className="vs-ro-kv-key">Duration</span>
                        <span className="vs-ro-kv-val vs-mono">
                          {formatLibraryDuration(inspectedContext.durationSec)}
                        </span>
                      </div>
                    )}

                    {inspectedContext.clipRange && (
                      <div className="vs-ro-kv-row">
                        <span className="vs-ro-kv-key">Range</span>
                        <span className="vs-ro-kv-val vs-mono">
                          {formatLibraryDuration(inspectedContext.clipRange.startSec)}–
                          {formatLibraryDuration(inspectedContext.clipRange.endSec)}
                        </span>
                      </div>
                    )}

                    {inspectedContext.fps && (
                      <div className="vs-ro-kv-row">
                        <span className="vs-ro-kv-key">Frame rate</span>
                        <span className="vs-ro-kv-val vs-mono">
                          {inspectedContext.fps} fps
                        </span>
                      </div>
                    )}

                    {formatFileSize(inspectedContext.sizeBytes) && (
                      <div className="vs-ro-kv-row">
                        <span className="vs-ro-kv-key">File size</span>
                        <span className="vs-ro-kv-val vs-mono">
                          {formatFileSize(inspectedContext.sizeBytes)}
                        </span>
                      </div>
                    )}

                    {statusDisplay && !inspectedContext.clip?.slot && (
                      <div className="vs-ro-kv-row">
                        <span className="vs-ro-kv-key">Status</span>
                        <span className="vs-status">
                          <span
                            className={`vs-status-dot ${statusDisplay.dotClass}`}
                            aria-hidden="true"
                          />
                          <span>{statusDisplay.label}</span>
                        </span>
                      </div>
                    )}
                    {inspectedContext.mode === 'clip' && inspectedContext.clip && (() => {
                      const c = inspectedContext.clip!;
                      const trackClips = (activeProject?.timeline.clips ?? [])
                        .filter((x) => x.trackId === c.trackId)
                        .sort((a, b) => a.startSec - b.startSec);
                      const idx = trackClips.findIndex((x) => x.id === c.id);
                      const prevClip = idx > 0 ? trackClips[idx - 1] : null;
                      const nextClip = idx >= 0 && idx < trackClips.length - 1 ? trackClips[idx + 1] : null;
                      const shortId = (clipObj: TimelineClip) =>
                        clipObj.slot?.shotId || clipObj.name;
                      const fmtTr = (tr?: { type: string; durationSec: number } | null) => {
                        if (!tr || tr.durationSec <= 0) return 'Cut';
                        const name =
                          tr.type === 'fade_black'
                            ? 'Fade black'
                            : tr.type.charAt(0).toUpperCase() + tr.type.slice(1);
                        return `${name} · ${tr.durationSec.toFixed(1)}s`;
                      };
                      const openCutOrAsk = (edge: 'in' | 'out') => {
                        if (edge === 'in' && prevClip) {
                          window.dispatchEvent(
                            new CustomEvent('vs:open-cut-transition', {
                              detail: { leftClipId: prevClip.id, rightClipId: c.id },
                            }),
                          );
                          return;
                        }
                        if (edge === 'out' && nextClip) {
                          window.dispatchEvent(
                            new CustomEvent('vs:open-cut-transition', {
                              detail: { leftClipId: c.id, rightClipId: nextClip.id },
                            }),
                          );
                          return;
                        }
                        askAboutTransition(
                          c.id,
                          edge === 'in' ? 'Start' : shortId(c),
                          edge === 'in' ? shortId(c) : 'End',
                        );
                      };
                      return (
                        <>
                          <div className="vs-ro-kv-row">
                            <span className="vs-ro-kv-key">Transition in</span>
                            <button
                              type="button"
                              className="vs-ro-kv-val cursor-pointer bg-transparent p-0 text-right underline decoration-dotted underline-offset-2"
                              data-testid="inspector-transition-in"
                              aria-label={`Inspect transition in for ${c.name}`}
                              onClick={() => openCutOrAsk('in')}
                            >
                              {fmtTr(c.transitionIn)}
                            </button>
                          </div>
                          <div className="vs-ro-kv-row">
                            <span className="vs-ro-kv-key">Transition out</span>
                            <button
                              type="button"
                              className="vs-ro-kv-val cursor-pointer bg-transparent p-0 text-right underline decoration-dotted underline-offset-2"
                              data-testid="inspector-transition-out"
                              aria-label={`Inspect transition out for ${c.name}`}
                              onClick={() => openCutOrAsk('out')}
                            >
                              {fmtTr(nextClip?.transitionIn ?? c.transitionOut)}
                            </button>
                          </div>
                        </>
                      );
                    })()}
                  </div>

                  {inspectedContext.filePath && (() => {
                    const displayPath = formatDisplayLibraryPath(
                      inspectedContext.relPath,
                      inspectedContext.filePath,
                      studioConfig?.libraries ?? [],
                    );
                    return (
                      <div className="flex flex-col gap-1 pt-1">
                        <span className="vs-field-label">File path</span>
                        <div className="vs-ro-path-row">
                          <span
                            className="vs-ro-path-text"
                            data-testid="inspector-file-path"
                            title={displayPath || inspectedContext.relPath || ''}
                          >
                            {displayPath}
                          </span>
                          <button
                            type="button"
                            className="vs-btn vs-btn-ghost vs-btn-icon shrink-0"
                            style={{ width: '22px', height: '22px', minWidth: '22px' }}
                            data-testid="inspector-copy-path"
                            aria-label="Copy path"
                            title={copiedPath ? 'Copied' : 'Copy full path'}
                            onClick={() => void handleCopyPath(inspectedContext.filePath!)}
                          >
                            {copiedPath ? (
                              <IconCheck size={13} stroke={1.75} />
                            ) : (
                              <IconCopy size={13} stroke={1.75} />
                            )}
                          </button>
                        </div>
                      </div>
                    );
                  })()}
                </DisclosureSection>

                {/* 2. References (Strictly Read-Only — NO Add Reference button, NO owner camera export) */}
                {inspectedContext.refs.length > 0 && (
                  <DisclosureSection title="References" defaultOpen>
                    <AdapterReferencesSection
                      projectSlug={activeProject?.metadata.slug ?? 'domios-demo'}
                      clip={inspectedContext.clip}
                      refs={inspectedContext.refs}
                      adapter={matchedAdapter}
                      mediaBin={activeProject?.mediaBin ?? []}
                      frameIndexing={frameIndexing}
                      lintIssues={lintIssues}
                      onPreviewRef={(item) => setPreviewRefItem(item)}
                      onAskRestoreOriginalRef={
                        inspectedContext.clip
                          ? () => askToRestoreOriginalRef(inspectedContext.clip!.id)
                          : undefined
                      }
                    />
                  </DisclosureSection>
                )}

                {/* 3. Generation (Adapter-Driven Read-Only Provenance, Params + "· changed" & Regenerate) */}
                {inspectedContext.isGenerated && (
                  <DisclosureSection title="Generation" defaultOpen>
                    <AdapterGenerationSection
                      clip={inspectedContext.clip}
                      generation={inspectedContext.generation}
                      adapter={matchedAdapter}
                      renderNodes={studioConfig?.renderNodes ?? []}
                      refs={inspectedContext.refs}
                      fallbackPrompt={inspectedContext.fallbackPrompt}
                      provenance={inspectedContext.provenance}
                      actor={inspectedContext.actor}
                      shotCard={inspectedContext.shotCard}
                      addedAt={inspectedContext.addedAt}
                      onRegenerate={
                        inspectedContext.clip
                          ? () => openRegenerateComment(inspectedContext.clip!.id, { isRetry: false })
                          : undefined
                      }
                      onRetry={
                        inspectedContext.clip
                          ? () => openRegenerateComment(inspectedContext.clip!.id, { isRetry: true })
                          : undefined
                      }
                    />
                  </DisclosureSection>
                )}

                {/* 4. Shot Card (Read-Only user-defined stage & gate verdicts — zero hardcoded gate names) */}
                {shotDisplay && (
                  <DisclosureSection title="Shot" defaultOpen>
                    <ShotCardInspectorSection shotDisplay={shotDisplay} />
                  </DisclosureSection>
                )}

                {/* 4. Used on Timeline (Clickable jump to Preview + playhead + clip select) */}
                <DisclosureSection title="Used on timeline" defaultOpen>
                  <div
                    data-testid="inspector-usages-section"
                    className="flex flex-col gap-1.5"
                  >
                    {inspectedContext.usages.length === 0 ? (
                      <span className="vs-muted text-[12px]">Not used yet.</span>
                    ) : (
                      inspectedContext.usages.map((usage) => (
                        <button
                          key={`${usage.clipId}-${usage.startSec}`}
                          type="button"
                          data-testid={`inspector-usage-${usage.clipId}`}
                          className="vs-ro-link-row"
                          onClick={() => handleJumpToUsage(usage)}
                        >
                          <span className="truncate">
                            {usage.clipName} · {usage.trackName}
                          </span>
                          <span className="vs-mono vs-muted shrink-0 text-[11px]">
                            {formatLibraryDuration(usage.startSec)}–
                            {formatLibraryDuration(usage.endSec)}
                          </span>
                        </button>
                      ))
                    )}
                  </div>
                </DisclosureSection>

                {/* 5. Renders (for render items) */}
                {inspectedContext.isRender && (
                  <DisclosureSection title="Renders" defaultOpen>
                    <div
                      data-testid="inspector-renders-section"
                      className="vs-ro-kv-list"
                    >
                      <div className="vs-ro-kv-row">
                        <span className="vs-ro-kv-key">Preset</span>
                        <span className="vs-ro-kv-val">
                          {inspectedContext.renderJob
                            ? formatPresetName(inspectedContext.renderJob.preset)
                            : inferRenderPresetFromFilename(inspectedContext.title)}
                        </span>
                      </div>
                      {formatFileSize(inspectedContext.sizeBytes) && (
                        <div className="vs-ro-kv-row">
                          <span className="vs-ro-kv-key">File size</span>
                          <span className="vs-ro-kv-val vs-mono">
                            {formatFileSize(inspectedContext.sizeBytes)}
                          </span>
                        </div>
                      )}
                      {(inspectedContext.renderJob?.completedAt ||
                        inspectedContext.addedAt) && (
                        <div className="vs-ro-kv-row">
                          <span className="vs-ro-kv-key">Rendered</span>
                          <span className="vs-ro-kv-val vs-mono">
                            {formatDateTime(
                              inspectedContext.renderJob?.completedAt ||
                                inspectedContext.addedAt,
                            )}
                          </span>
                        </div>
                      )}
                      {inspectedContext.renderJob?.audioVerified && (
                        <div className="vs-ro-kv-row">
                          <span className="vs-ro-kv-key">Audio check</span>
                          <span className="vs-status">
                            <span
                              className={`vs-status-dot ${
                                inspectedContext.renderJob.audioVerified.ok
                                  ? 'vs-status-dot-ok'
                                  : 'vs-status-dot-warn'
                              }`}
                              aria-hidden="true"
                            />
                            <span>
                              {inspectedContext.renderJob.audioVerified.summary}
                            </span>
                          </span>
                        </div>
                      )}
                    </div>
                  </DisclosureSection>
                )}
              </div>
            )}
          </>
        )}

        {/* Strictly Read-Only Captions Tab (no inline edit/add/delete inputs) */}
        {tab === 'captions' && (
          <div
            data-testid="readonly-captions-panel"
            data-agent-id="inspector-captions"
            className="flex flex-col gap-2 text-[12px]"
          >
            <p className="vs-muted m-0 text-[11px]">
              Click a caption to jump playhead. Leave a comment to request edits.
            </p>

            {!activeCaptionTrack || activeCaptionTrack.cues.length === 0 ? (
              <div className="vs-muted p-5 text-center text-[12px]">
                No caption cues in this project.
              </div>
            ) : (
              <div className="flex flex-col gap-1.5">
                {activeCaptionTrack.cues.map((cue) => {
                  const isActive =
                    playheadSec >= cue.startSec && playheadSec <= cue.endSec;
                  return (
                    <button
                      key={cue.id}
                      type="button"
                      data-testid={`caption-cue-${cue.id}`}
                      data-agent-id={`caption:${cue.id}`}
                      className="flex w-full flex-col gap-1 rounded-md p-2 text-left"
                      style={{
                        border: isActive
                          ? '1px solid var(--vs-accent)'
                          : '1px solid var(--vs-border-subtle)',
                        background: isActive
                          ? 'var(--vs-surface-selected)'
                          : 'var(--vs-surface-elevated)',
                        color: 'var(--vs-fg)',
                        cursor: 'pointer',
                      }}
                      onClick={() => {
                        setViewportMode('preview');
                        setPlayheadSec(cue.startSec + 0.05);
                      }}
                    >
                      <span className="vs-mono vs-muted text-[11px]">
                        {formatLibraryDuration(cue.startSec)}–
                        {formatLibraryDuration(cue.endSec)}
                        {cue.speaker ? ` · ${cue.speaker}` : ''}
                      </span>
                      <span className="text-[12px] leading-snug">{cue.text}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* C12 Changes Tab (Owner-Only Undo + Agent "Ask to revert") */}
        {tab === 'changes' && (
          <div
            data-testid="changes-panel"
            data-agent-id="changes"
            className="flex flex-col gap-2.5 text-[12px]"
          >
            <div
              className="flex items-center justify-between gap-2 pb-2"
              style={{ borderBottom: '1px solid var(--vs-border-subtle)' }}
            >
              <span className="vs-muted text-[11px]">
                {changeLog.length === 0
                  ? 'No revisions yet'
                  : `${changeLog.length} ${changeLog.length === 1 ? 'change' : 'changes'}`}
              </span>
              <label className="flex cursor-pointer items-center gap-1.5 text-[11px] select-none">
                <input
                  type="checkbox"
                  data-testid="changes-follow-toggle"
                  checked={followChanges}
                  onChange={(e) => setFollowChanges(e.target.checked)}
                />
                <span className="vs-muted">Follow changes</span>
              </label>
            </div>

            {changeLog.length === 0 ? (
              <div className="vs-muted p-5 text-center text-[12px]">
                No changes recorded yet.
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                {changeLog.map((entry) => {
                  const isOwner = entry.actor.kind === 'owner';
                  const rawActorName = (entry.actor.name || '').trim();
                  const actorLabel = isOwner
                    ? 'You'
                    : rawActorName &&
                        !/^(agent|user|owner)$/i.test(rawActorName)
                      ? rawActorName
                      : 'Editor';
                  const isUndoRecord = entry.summary.startsWith('undo ');
                  const canUndo =
                    isOwner &&
                    !entry.undoneAt &&
                    !isUndoRecord &&
                    Array.isArray(entry.inverseOps) &&
                    entry.inverseOps.length > 0;
                  const targetClip =
                    entry.changedClipIds.length > 0
                      ? activeProject?.timeline.clips.find((c) =>
                          entry.changedClipIds.includes(c.id),
                        ) ?? null
                      : null;

                  const plainSummary = formatChangeEntryPlainEnglish(
                    entry,
                    activeProject,
                    actorLabel,
                  );

                  return (
                    <div
                      key={entry.id}
                      data-testid={`change-row-${entry.id}`}
                      data-agent-id={`change:${entry.id}`}
                      data-actor-kind={entry.actor.kind}
                      className="vs-change-row"
                    >
                      <div className="vs-change-row-head">
                        <span className="vs-change-row-actor">
                          <span
                            className="vs-status-dot vs-status-dot-muted"
                            aria-hidden="true"
                          />
                          <span className="truncate">{actorLabel}</span>
                          <span className="vs-mono vs-muted text-[11px]">
                            rev {entry.revision}
                          </span>
                        </span>
                        <span className="vs-muted shrink-0 text-[11px]">
                          {formatRelativeTime(entry.at)}
                        </span>
                      </div>

                      <div className="vs-change-row-summary">{plainSummary}</div>

                      <div className="vs-change-row-foot">
                        {targetClip ? (
                          <button
                            type="button"
                            className="vs-btn vs-btn-ghost min-w-0 justify-start px-1.5 text-left text-[11px]"
                            style={{ height: '22px', maxWidth: '150px', justifyContent: 'flex-start' }}
                            title={targetClip.name}
                            onClick={() => handleJumpToChangeClip(entry)}
                          >
                            <span className="truncate">{targetClip.name}</span>
                          </button>
                        ) : (
                          <span className="vs-muted vs-mono text-[11px]">
                            {entry.changedClipIds[0] ?? ''}
                          </span>
                        )}

                        {entry.undoneAt ? (
                          <span className="vs-muted text-[11px]">Undone</span>
                        ) : canUndo ? (
                          <button
                            type="button"
                            data-testid={`change-undo-${entry.id}`}
                            className="vs-btn vs-btn-ghost"
                            style={{ height: '24px', padding: '0 8px', fontSize: '11px' }}
                            onClick={() => void undoOwnerOp(entry.id)}
                          >
                            <IconArrowBackUp size={13} stroke={1.75} />
                            <span>Undo</span>
                          </button>
                        ) : !isOwner ? (
                          <button
                            type="button"
                            data-testid={`change-ask-revert-${entry.id}`}
                            className="vs-btn vs-btn-ghost"
                            style={{ height: '24px', padding: '0 8px', fontSize: '11px' }}
                            onClick={() => askToRevertAgentOp(entry)}
                          >
                            <IconMessagePlus size={13} stroke={1.75} />
                            <span>Ask to revert</span>
                          </button>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {previewRefItem && (
        <RefPreviewPopover
          item={previewRefItem}
          onClose={() => setPreviewRefItem(null)}
        />
      )}
    </aside>
  );
};

export default InspectorPanel;
