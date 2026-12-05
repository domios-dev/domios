import React, { useMemo, useState } from 'react';
import { IconCheck } from '@tabler/icons-react';
import { API_ROUTES } from '../../shared/api-contract';
import type { ProjectState } from '../../shared/schema';
import { createEmbedActionGuard, type ParsedEmbedRoute } from './embed-bridge';
import { selectTakesForEmbed } from './embed-selectors';
import { PosterVideoPreview } from './PosterVideoPreview';

export interface TakeCompareEmbedViewProps {
  project: ProjectState;
  route: ParsedEmbedRoute;
  onProjectMutated: (nextProject: ProjectState) => void;
}

export const TakeCompareEmbedView: React.FC<TakeCompareEmbedViewProps> = ({
  project,
  route,
  onProjectMutated,
}) => {
  const shotIdParam = typeof route.params.shotId === 'string' ? route.params.shotId.trim() : '';
  const requestedTakes = useMemo(() => {
    const raw = route.params.takes;
    if (Array.isArray(raw)) {
      return raw.map((t) => String(t || '').trim()).filter(Boolean);
    }
    return [];
  }, [route.params.takes]);

  const data = useMemo(
    () => selectTakesForEmbed(project, shotIdParam, requestedTakes),
    [project, shotIdParam, requestedTakes],
  );

  const actionGuard = useMemo(
    () => createEmbedActionGuard(route.readOnly),
    [route.readOnly],
  );

  const [applyingTakeId, setApplyingTakeId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const slug = project.metadata.slug;

  const handleUseTake = async (takeId: string, takeLabel: string) => {
    if (route.readOnly || !data.clipId || data.isHold || applyingTakeId) return;
    setApplyingTakeId(takeId);
    setErrorMsg(null);
    try {
      // Server-backed mutation so state persists across offscreen unmount & remount
      const op = data.isSlot
        ? { op: 'slot_take_select', clipId: data.clipId, takeId }
        : { op: 'set_active_take', clipId: data.clipId, takeId };
      const res = await fetch(API_ROUTES.projectOps(slug), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedRevision: project.metadata.revision,
          actor: { kind: 'owner', name: 'Owner' },
          summary: `Made ${takeLabel} active on ${data.clipName}`,
          ops: [op],
        }),
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
        setErrorMsg(errBody?.message || errBody?.error || 'Could not switch take.');
        return;
      }

      const json = (await res.json()) as { project?: ProjectState };
      if (json?.project) {
        onProjectMutated(json.project);
      }

      // Also notify the agent tab cleanly via embed action
      await actionGuard.send('select_take', {
        label: `Use ${takeLabel} for ${data.shotId}`,
        project: slug,
        shotId: data.shotId,
        clipId: data.clipId,
        takeId,
      });
    } catch {
      setErrorMsg('Could not reach Video Studio backend.');
    } finally {
      setApplyingTakeId(null);
    }
  };

  if (!data.clipId) {
    return (
      <div className="vs-embed-center" data-testid="embed-takes-missing">
        <span>Shot “{shotIdParam || 'unknown'}” was not found in this project.</span>
      </div>
    );
  }

  if (data.takes.length === 0) {
    return (
      <div className="vs-embed-center" data-testid="embed-takes-empty">
        <span>No candidate takes recorded for {data.shotId} yet.</span>
      </div>
    );
  }

  return (
    <div
      className="vs-embed-body"
      data-testid="embed-view-take-compare"
      data-agent-id="embed:take-compare"
    >
      {errorMsg && (
        <div role="alert" className="vs-status" style={{ fontSize: '11px' }}>
          <span className="vs-status-dot vs-status-dot-err" aria-hidden="true" />
          <span>{errorMsg}</span>
        </div>
      )}

      <div className="vs-embed-takes-grid" role="list" aria-label={`Takes for ${data.shotId}`}>
        {data.takes.map((take) => (
          <article
            key={take.id}
            role="listitem"
            data-testid={`embed-take-card-${take.id}`}
            data-agent-id={`take:${take.id}`}
            className={`vs-embed-take-card${take.isActive ? ' is-active' : ''}`}
          >
            <PosterVideoPreview
              posterUrl={take.posterUrl}
              videoUrl={take.videoUrl}
              alt={`${data.shotId} ${take.label}`}
            />

            <div className="vs-embed-take-foot">
              <div className="min-w-0 flex-1">
                <div className="vs-embed-shot-title">{take.label}</div>
                {(take.engineRecipe || take.seed !== null) && (
                  <div className="vs-embed-sub">
                    {[
                      take.engineRecipe || null,
                      take.seed !== null ? `seed ${take.seed}` : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </div>
                )}
              </div>

              {take.isActive ? (
                <span className="vs-status shrink-0" data-testid={`embed-take-active-${take.id}`}>
                  <span className="vs-status-dot vs-status-dot-ok" aria-hidden="true" />
                  <span>Active</span>
                </span>
              ) : !route.readOnly ? (
                <button
                  type="button"
                  className="vs-embed-btn shrink-0"
                  data-testid={`embed-take-use-${take.id}`}
                  aria-label={`Use ${take.label} for ${data.shotId}`}
                  disabled={data.isHold || applyingTakeId !== null}
                  title={data.isHold ? `${data.shotId} is on hold` : `Use ${take.label}`}
                  onClick={() => void handleUseTake(take.id, take.label)}
                >
                  <IconCheck size={12} stroke={1.8} />
                  <span>{applyingTakeId === take.id ? 'Using…' : 'Use'}</span>
                </button>
              ) : null}
            </div>

            {take.verdictLabel && take.verdictDotClass && (
              <div className="vs-status" style={{ fontSize: '11px' }}>
                <span className={`vs-status-dot ${take.verdictDotClass}`} aria-hidden="true" />
                <span>{take.verdictLabel}</span>
              </div>
            )}
          </article>
        ))}
      </div>
    </div>
  );
};

export default TakeCompareEmbedView;
