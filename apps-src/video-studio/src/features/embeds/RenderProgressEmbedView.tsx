import React, { useEffect, useMemo, useRef, useState } from 'react';
import { API_ROUTES } from '../../shared/api-contract';
import type { ExportJob, ProjectState } from '../../shared/schema';
import {
  createThrottledEmbedStatePublisher,
  type ParsedEmbedRoute,
} from './embed-bridge';
import { selectRenderProgressForEmbed } from './embed-selectors';
import { PosterVideoPreview } from './PosterVideoPreview';

export interface RenderProgressEmbedViewProps {
  project: ProjectState | null;
  route: ParsedEmbedRoute;
  onRefreshProject: () => Promise<void>;
}

export const RenderProgressEmbedView: React.FC<RenderProgressEmbedViewProps> = ({
  project,
  route,
  onRefreshProject,
}) => {
  const jobId = typeof route.params.jobId === 'string' ? route.params.jobId.trim() : '';
  const shotId = typeof route.params.shotId === 'string' ? route.params.shotId.trim() : undefined;
  const slug = project?.metadata.slug ?? null;

  const [jobs, setJobs] = useState<ExportJob[]>([]);
  const publisherRef = useRef<ReturnType<typeof createThrottledEmbedStatePublisher> | null>(null);

  if (!publisherRef.current) {
    publisherRef.current = createThrottledEmbedStatePublisher(route.throttleMs);
  }

  // Fetch export jobs for the project on mount and when SSE / poll signals progress
  useEffect(() => {
    if (!slug) return;
    let cancelled = false;

    const loadExports = async () => {
      try {
        const res = await fetch(API_ROUTES.projectExports(slug));
        if (!res.ok || cancelled) return;
        const json = (await res.json()) as { jobs?: ExportJob[] };
        if (Array.isArray(json?.jobs) && !cancelled) {
          setJobs(json.jobs);
        }
      } catch {
        // ignore transient network errors
      }
    };

    void loadExports();

    // Live SSE listener for export & generation progress (host-throttled via embedState)
    let es: EventSource | null = null;
    if (typeof EventSource !== 'undefined') {
      try {
        es = new EventSource(API_ROUTES.events());
        const handleEvent = () => {
          if (cancelled) return;
          void loadExports();
          void onRefreshProject();
        };
        es.addEventListener('export_progress', handleEvent);
        es.addEventListener('export_complete', handleEvent);
        es.addEventListener('export_completed', handleEvent);
        es.addEventListener('export_failed', handleEvent);
        es.addEventListener('generation_progress', handleEvent);
        es.addEventListener('ops_applied', handleEvent);
        es.addEventListener('project_saved', handleEvent);
      } catch {
        es = null;
      }
    }

    return () => {
      cancelled = true;
      es?.close();
    };
  }, [slug, onRefreshProject]);

  const progressData = useMemo(
    () => selectRenderProgressForEmbed(project, jobs, jobId, shotId),
    [project, jobs, jobId, shotId],
  );

  // Publish compact host-throttled snapshot for offscreen freeze & live status card
  useEffect(() => {
    publisherRef.current?.publish({
      status: progressData.statusLineForHost,
      progress: progressData.progressPct,
      summary: progressData.summary,
      thumbnailUrl: progressData.thumbnailUrl ?? undefined,
    });
  }, [
    progressData.statusLineForHost,
    progressData.progressPct,
    progressData.summary,
    progressData.thumbnailUrl,
  ]);

  const pct = progressData.progressPct ?? 0;

  return (
    <div
      className="vs-embed-body"
      data-testid="embed-view-render-progress"
      data-agent-id="embed:render-progress"
    >
      <div className="vs-embed-progress-layout">
        <div className="vs-embed-progress-thumb">
          <PosterVideoPreview
            posterUrl={progressData.thumbnailUrl}
            videoUrl={null}
            alt={`${progressData.title} latest frame`}
          />
        </div>

        <div className="vs-embed-progress-main">
          <div className="vs-embed-progress-row">
            <span className="vs-embed-title" title={progressData.title}>
              {progressData.title}
            </span>
            <span className="vs-status shrink-0" data-testid="embed-progress-stage">
              <span className={`vs-status-dot ${progressData.dotClass}`} aria-hidden="true" />
              <span>{progressData.stageLabel}</span>
            </span>
          </div>

          <div className="vs-embed-progress-row">
            <span className="vs-embed-sub" title={progressData.summary}>
              {progressData.summary}
            </span>
            <span className="vs-mono vs-embed-sub shrink-0" data-testid="embed-progress-meta">
              {[
                progressData.progressPct !== null ? `${progressData.progressPct}%` : null,
                progressData.etaLabel,
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
          </div>

          <div
            className="vs-embed-progress-bar"
            role="progressbar"
            aria-label={`${progressData.title} render progress`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={pct}
          >
            <div
              className="vs-embed-progress-fill"
              style={{ width: `${pct}%` }}
            />
          </div>
        </div>
      </div>
    </div>
  );
};

export default RenderProgressEmbedView;
