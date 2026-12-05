import React, { useEffect, useMemo, useRef, useState } from 'react';
import { IconX } from '@tabler/icons-react';
import type { ProjectState, RenderNodeConfig } from '../../shared/schema';
import { useStudioStore } from '../../state/studio-store';
import {
  buildGenerationQueueGroups,
  findAdapterForGeneration,
  type GenerationEngineManifest,
  type GenerationQueueItem,
} from './generation-adapter';
import './generation.css';

export interface GenerationQueuePopoverProps {
  project: ProjectState | null;
  engines: readonly GenerationEngineManifest[];
  renderNodes: readonly RenderNodeConfig[];
  onSelectClip: (clipId: string, startSec: number) => void;
  defaultOpen?: boolean;
}

function getToneDotClass(tone: GenerationQueueItem['display']['statusTone']): string {
  switch (tone) {
    case 'accent':
      return 'vs-status-dot-accent';
    case 'warn':
      return 'vs-status-dot-warn';
    case 'err':
      return 'vs-status-dot-err';
    case 'ok':
      return 'vs-status-dot-ok';
    default:
      return 'vs-status-dot-muted';
  }
}

function humanizeEngineDisplayName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return 'Engine';
  if (/\s/.test(trimmed) && /[A-Z]/.test(trimmed)) return trimmed;
  const words = trimmed
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((w) => {
      if (/^(?:2d|3d|4k|hd|ai|fx|ui|v\d+)$/i.test(w)) return w.toUpperCase();
      return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
    });
  return words.join(' ') || trimmed;
}

function humanizeRecipeDisplayName(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/\s/.test(trimmed) && /[A-Z]/.test(trimmed)) return trimmed;
  const stripped = trimmed.replace(/^(?:i2v|t2v|v2v|t2i|i2i|rec|recipe)[-_]+/i, '');
  const base = stripped || trimmed;
  const words = base
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((w) => {
      if (/^(?:2d|3d|4k|hd|ai|fx|v\d+)$/i.test(w)) return w.toUpperCase();
      return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
    });
  return words.join(' ') || trimmed;
}

function resolveQueueEngineAndRecipeLabels(
  item: GenerationQueueItem,
  resolvedEngines: readonly GenerationEngineManifest[],
): string[] {
  const adapter = findAdapterForGeneration(item.generation, resolvedEngines);
  const engineLabel = adapter?.name?.trim()
    ? adapter.name.trim()
    : humanizeEngineDisplayName(item.display.engineLabel);

  const rawRecipe = item.generation.recipe;
  const recipeKey =
    typeof rawRecipe === 'string'
      ? rawRecipe.trim()
      : rawRecipe && typeof rawRecipe === 'object'
        ? String(
            (rawRecipe as Record<string, unknown>).id ??
              (rawRecipe as Record<string, unknown>).name ??
              '',
          ).trim()
        : '';

  const matchedRecipe =
    recipeKey && adapter?.recipes
      ? adapter.recipes.find(
          (r) =>
            r.id.toLowerCase() === recipeKey.toLowerCase() ||
            r.name.toLowerCase() === recipeKey.toLowerCase(),
        )
      : undefined;

  const recipeLabel = matchedRecipe?.name?.trim()
    ? matchedRecipe.name.trim()
    : humanizeRecipeDisplayName(item.recipeName || recipeKey);

  return [engineLabel, recipeLabel].filter((part): part is string => Boolean(part));
}

export const GenerationQueuePopover: React.FC<GenerationQueuePopoverProps> = ({
  project,
  engines,
  renderNodes,
  onSelectClip,
  defaultOpen = false,
}) => {
  const [open, setOpen] = useState(defaultOpen);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const storeEngines = useStudioStore((s) => s.engines);
  const storeStudioConfig = useStudioStore((s) => s.studioConfig);

  const resolvedEngines = useMemo(() => {
    const cfgEngines = (
      storeStudioConfig as (typeof storeStudioConfig & {
        engines?: readonly GenerationEngineManifest[];
      }) | null
    )?.engines;
    const combined: GenerationEngineManifest[] = [];
    const seen = new Set<string>();
    for (const list of [engines, storeEngines, cfgEngines]) {
      if (!Array.isArray(list)) continue;
      for (const eng of list) {
        if (!eng?.id) continue;
        const key = eng.id.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        combined.push(eng);
      }
    }
    return combined;
  }, [engines, storeEngines, storeStudioConfig]);

  const groups = useMemo(
    () => buildGenerationQueueGroups(project, resolvedEngines, renderNodes),
    [project, resolvedEngines, renderNodes],
  );

  const totalCount = useMemo(
    () => groups.reduce((acc, g) => acc + g.items.length, 0),
    [groups],
  );

  const runningCount = useMemo(
    () =>
      groups.reduce(
        (acc, g) => acc + g.items.filter((i) => i.display.isRunning).length,
        0,
      ),
    [groups],
  );

  const waitingCount = Math.max(0, totalCount - runningCount);

  const hasRunning = runningCount > 0;

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
      }
    };
    const onMouseDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('mousedown', onMouseDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('mousedown', onMouseDown);
    };
  }, [open]);

  if (totalCount === 0) return null;

  const triggerDotClass = hasRunning
    ? 'vs-status-dot-accent vs-status-dot-breathing'
    : 'vs-status-dot-muted';

  const triggerLabel =
    runningCount > 0 && waitingCount > 0
      ? `${runningCount} generating · ${waitingCount} waiting`
      : runningCount > 0
        ? `${runningCount} generating`
        : `${waitingCount} in queue`;

  return (
    <div ref={wrapRef} className="vs-gen-queue-wrap">
      <button
        type="button"
        data-testid="toolbar-generating-trigger"
        className="vs-gen-queue-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`${triggerLabel} — open render queue`}
        onClick={() => setOpen((v) => !v)}
      >
        <span className={`vs-status-dot ${triggerDotClass}`} aria-hidden="true" />
        <span>{triggerLabel}</span>
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="Generation queue"
          data-testid="generation-queue-popover"
          data-agent-id="generation-queue"
          className="vs-gen-queue-popover"
        >
          <div className="vs-gen-queue-head">
            <span className="vs-gen-queue-title">
              Render queue ({totalCount})
            </span>
            <button
              type="button"
              className="vs-btn vs-btn-ghost vs-btn-icon"
              style={{ width: '22px', height: '22px', minWidth: '22px' }}
              aria-label="Close render queue"
              onClick={() => setOpen(false)}
            >
              <IconX size={13} stroke={1.75} />
            </button>
          </div>

          <div className="vs-gen-queue-body">
            {groups.map((group) => {
              const nodeDotClass =
                group.nodeStatus === 'offline'
                  ? 'vs-status-dot-muted'
                  : group.nodeStatus === 'busy'
                    ? 'vs-status-dot-accent'
                    : group.nodeStatus === 'online'
                      ? 'vs-status-dot-ok'
                      : 'vs-status-dot-muted';

              return (
                <section
                  key={group.groupKey}
                  data-testid={`queue-node-group-${group.nodeId || group.groupKey}`}
                  className="vs-gen-queue-group"
                >
                  <div className="vs-gen-queue-group-head">
                    <span className="vs-gen-queue-group-name" title={group.nodeName}>
                      <span
                        className={`vs-status-dot ${nodeDotClass}`}
                        aria-hidden="true"
                      />
                      <span className="truncate">{group.nodeName}</span>
                    </span>
                    {group.gpuLabel && (
                      <span className="vs-gen-queue-group-gpu">{group.gpuLabel}</span>
                    )}
                  </div>

                  {group.items.map((item) => {
                    const { display } = item;
                    const waitingLabel =
                      display.isWaitingForNode || group.nodeStatus === 'offline'
                        ? `Waiting for ${group.nodeName}`
                        : display.status === 'queued'
                          ? 'Queued'
                          : display.statusWord;
                    const dotToneClass =
                      display.isWaitingForNode || group.nodeStatus === 'offline'
                        ? 'vs-status-dot-muted'
                        : getToneDotClass(display.statusTone);
                    const isBreathing =
                      display.breathing && group.nodeStatus !== 'offline';
                    const engineRecipeParts = resolveQueueEngineAndRecipeLabels(
                      item,
                      resolvedEngines,
                    );
                    const rawEta = display.capabilities.eta
                      ? display.etaLabel?.trim() || ''
                      : '';
                    const etaCellText = rawEta && rawEta !== '~' ? rawEta : null;
                    const showQueuePos =
                      !display.isRunning && item.queuePosition !== null;

                    return (
                      <button
                        key={item.clipId}
                        type="button"
                        data-testid={`queue-item-${item.clipId}`}
                        data-agent-id={`clip:${item.clipId}`}
                        className="vs-gen-queue-item"
                        onClick={() => {
                          onSelectClip(item.clipId, item.startSec);
                          setOpen(false);
                        }}
                      >
                        <div className="vs-gen-queue-item-top">
                          <span className="vs-gen-queue-item-name" title={item.clipName}>
                            {item.clipName}
                          </span>
                          {(showQueuePos || etaCellText) && (
                            <span className="vs-gen-queue-item-right">
                              {showQueuePos && (
                                <span className="vs-gen-queue-item-pos">
                                  #{item.queuePosition}
                                </span>
                              )}
                              {etaCellText && (
                                <span
                                  className="vs-gen-queue-item-eta"
                                  data-testid={`queue-item-eta-${item.clipId}`}
                                >
                                  {etaCellText}
                                </span>
                              )}
                            </span>
                          )}
                        </div>

                        <div className="vs-gen-queue-item-meta">
                          <span className="vs-status shrink-0" style={{ fontSize: '11px' }}>
                            <span
                              className={`vs-status-dot ${dotToneClass}${
                                isBreathing ? ' vs-status-dot-breathing' : ''
                              }`}
                              aria-hidden="true"
                            />
                            <span>{waitingLabel}</span>
                          </span>
                          <span
                            className="truncate min-w-0 flex-1"
                            style={{ textAlign: 'right' }}
                            title={engineRecipeParts.join(' · ')}
                          >
                            {engineRecipeParts.join(' · ')}
                          </span>
                        </div>

                        {display.showProgressBar && display.progressPct !== null && (
                          <div
                            className="vs-gen-queue-bar"
                            role="progressbar"
                            aria-valuenow={display.progressPct}
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-label={`${item.clipName} progress`}
                          >
                            <div
                              className="vs-gen-queue-bar-fill"
                              style={{ width: `${display.progressPct}%` }}
                            />
                          </div>
                        )}

                        {item.staleVersionWarning && (
                          <div
                            className="vs-gen-warn-line"
                            data-testid={`queue-stale-${item.clipId}`}
                          >
                            <span
                              className="vs-status-dot vs-status-dot-warn"
                              aria-hidden="true"
                            />
                            <span>{item.staleVersionWarning}</span>
                          </div>
                        )}
                      </button>
                    );
                  })}
                </section>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};

export default GenerationQueuePopover;
