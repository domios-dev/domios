import React, { useCallback, useEffect, useState } from 'react';
import { IconRefresh } from '@tabler/icons-react';
import { API_ROUTES } from '../../shared/api-contract';
import type { ProjectState, StudioTheme } from '../../shared/schema';
import {
  initEmbedBridge,
  isKnownEmbedView,
  type ParsedEmbedRoute,
} from './embed-bridge';
import { ReferencesEmbedView } from './ReferencesEmbedView';
import { RenderProgressEmbedView } from './RenderProgressEmbedView';
import { ShotsEmbedView } from './ShotsEmbedView';
import { TakeCompareEmbedView } from './TakeCompareEmbedView';
import { TimelineRangeEmbedView } from './TimelineRangeEmbedView';
import './embeds.css';

export interface EmbedRouterProps {
  route: ParsedEmbedRoute;
}

const VIEW_TITLES: Record<string, string> = {
  shots: 'Shots',
  'timeline-range': 'Timeline range',
  'take-compare': 'Take comparison',
  'render-progress': 'Render progress',
  references: 'Reference frames',
};

export const EmbedRouter: React.FC<EmbedRouterProps> = ({ route }) => {
  const [theme, setTheme] = useState<StudioTheme>('dark');
  const [project, setProject] = useState<ProjectState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    return initEmbedBridge((mode) => {
      setTheme(mode);
    });
  }, []);

  const loadProjectData = useCallback(async () => {
    setError(null);
    try {
      let targetSlug =
        typeof route.params.project === 'string' && route.params.project.trim()
          ? route.params.project.trim()
          : null;

      if (!targetSlug) {
        const listRes = await fetch(API_ROUTES.projects());
        if (!listRes.ok) {
          throw new Error(`Could not list projects (HTTP ${listRes.status}).`);
        }
        const listJson = (await listRes.json()) as {
          projects?: Array<{ slug: string }>;
        };
        const list = listJson?.projects ?? [];
        const preferred =
          list.find((p) => !p.slug.startsWith('stress-')) ?? list[0] ?? null;
        if (!preferred) {
          throw new Error('No projects exist in Video Studio yet.');
        }
        targetSlug = preferred.slug;
      }

      const projRes = await fetch(API_ROUTES.project(targetSlug));
      if (!projRes.ok) {
        throw new Error(`Project "${targetSlug}" could not be loaded (HTTP ${projRes.status}).`);
      }
      const projJson = (await projRes.json()) as { project?: ProjectState } | ProjectState;
      const resolved =
        projJson && typeof projJson === 'object' && 'project' in projJson && projJson.project
          ? projJson.project
          : (projJson as ProjectState);
      setProject(resolved);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load Video Studio data.');
    } finally {
      setLoading(false);
    }
  }, [route.params.project]);

  useEffect(() => {
    setLoading(true);
    void loadProjectData();
  }, [loadProjectData]);

  const viewTitle = VIEW_TITLES[route.view] || route.view;
  const projectTitle = project?.metadata.title?.trim() || null;
  const showMetaBar = Boolean(projectTitle || route.readOnly);

  return (
    <div
      className="vs-embed-root"
      data-theme={theme}
      data-embed-view={route.view}
      data-embed-readonly={route.readOnly ? 'true' : 'false'}
      data-agent-id={`embed-root:${route.view}`}
    >
      {showMetaBar && (
        <header className="vs-embed-header">
          <div className="vs-embed-header-left">
            {projectTitle && (
              <span className="vs-embed-sub" title={projectTitle}>
                {projectTitle}
              </span>
            )}
          </div>

          {route.readOnly && (
            <div className="vs-embed-header-actions">
              <span className="vs-embed-readonly-pill" data-testid="embed-readonly-badge">
                Read-only
              </span>
            </div>
          )}
        </header>
      )}

      {!isKnownEmbedView(route.view) ? (
        <div className="vs-embed-center" data-testid="embed-unknown-view" role="alert">
          <span>Unknown Video Studio embed view “{route.view}”.</span>
        </div>
      ) : loading && !project ? (
        <div className="vs-embed-center" data-testid="embed-loading">
          <span>Loading {viewTitle.toLowerCase()}…</span>
        </div>
      ) : error && !project ? (
        <div className="vs-embed-center" data-testid="embed-error" role="alert">
          <span>{error}</span>
          <button
            type="button"
            className="vs-embed-btn"
            aria-label="Retry loading embed"
            onClick={() => {
              setLoading(true);
              void loadProjectData();
            }}
          >
            <IconRefresh size={12} stroke={1.8} />
            <span>Try again</span>
          </button>
        </div>
      ) : route.view === 'render-progress' ? (
        <RenderProgressEmbedView
          project={project}
          route={route}
          onRefreshProject={loadProjectData}
        />
      ) : !project ? (
        <div className="vs-embed-center">
          <span>Project not available.</span>
        </div>
      ) : route.view === 'shots' ? (
        <ShotsEmbedView project={project} route={route} />
      ) : route.view === 'timeline-range' ? (
        <TimelineRangeEmbedView project={project} route={route} />
      ) : route.view === 'take-compare' ? (
        <TakeCompareEmbedView
          project={project}
          route={route}
          onProjectMutated={(next) => setProject(next)}
        />
      ) : (
        <ReferencesEmbedView project={project} route={route} />
      )}
    </div>
  );
};

export default EmbedRouter;
