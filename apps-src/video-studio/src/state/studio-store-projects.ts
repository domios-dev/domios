import {
  API_ROUTES,
  StudioSseEventSchema,
  type CreateProjectRequest,
  type HealthResponse,
  type ProjectSummary,
} from '../shared/api-contract';
import {
  PROJECT_SCHEMA_VERSION,
  createEmptyProjectState,
  safeParseProjectState,
  type ExportJob,
} from '../shared/schema';
import type { ProjectLiveActivity } from '../features/projects/ProjectSwitcher';
import { createHistory } from '../shared/timeline-ops';

import {
  isLeaseActive,
  syncProjectSlugInUrl,
  deriveDuplicateSlug,
  buildFallbackLibraryItems,
  readLocalJsonRecord,
  sentStorageKey,
  metaStorageKey,
  sortCommentsNewestFirst,
  revokeLocalBlobUrls,
  createStarterProject,
} from './studio-store-helpers';
import type {
  CommentLocalMeta,
} from './studio-store-helpers';
import type { StudioStoreState } from './studio-store-types';
import type { StudioStoreContext } from './studio-store-context';

let toastTimer: ReturnType<typeof setTimeout> | null = null;

export function createProjectsActions(
  { set, get }: StudioStoreContext,
): Pick<StudioStoreState,
  | 'showToast'
  | 'clearToast'
  | 'clearLoadError'
  | 'clearMediaError'
  | 'initializeStudio'
  | 'refreshProjects'
  | 'reopenProjectsFolder'
  | 'loadProject'
  | 'refreshActiveProjectSilently'
  | 'createProject'
  | 'duplicateProject'
  | 'renameProject'
  | 'deleteProject'
  | 'clearProjectAttention'
  | 'saveProjectNow'
  | 'connectSse'
> {
  // The open project is gone: open the first one left, or show the empty studio.
  async function openFirstProjectOrNone() {
    const remaining = get().projects;
    if (remaining.length > 0) {
      await get().loadProject(remaining[0].slug);
      return;
    }
    revokeLocalBlobUrls();
    syncProjectSlugInUrl(null);
    set({
      activeProject: null,
      selectedClipId: null,
      selectedLibraryItemIds: [],
      libraryItems: [],
      changeLog: [],
      activeLease: null,
      comments: [],
    });
  }

  return {
    showToast(msg: string) {
      if (toastTimer) clearTimeout(toastTimer);
      set({ toastMessage: msg });
      toastTimer = setTimeout(() => {
        toastTimer = null;
        set({ toastMessage: null });
      }, 4000);
    },

    clearToast() {
      if (toastTimer) clearTimeout(toastTimer);
      set({ toastMessage: null });
    },

    clearLoadError() {
      set({ loadError: null });
    },

    clearMediaError() {
      set({ mediaError: null });
    },

    async initializeStudio(initialSlug?: string | null) {
      set({ loading: true });

      // 1. Check backend health (strictly relative ./api/health)
      let backendOk = false;
      try {
        const hRes = await fetch(API_ROUTES.health());
        if (hRes.ok) {
          const hData = (await hRes.json()) as HealthResponse;
          if (hData && hData.ok) {
            backendOk = true;
            set({ health: hData, backendConnected: true });
          }
        }
      } catch {
        set({ backendConnected: false });
      }

      // 2. Load studio config & engine adapter manifests (strictly relative ./api/engines & ./api/config)
      if (backendOk) {
        void get().loadStudioEnginesAndConfig();
      }

      // 3. Load projects list & active project
      if (backendOk) {
        try {
          await get().refreshProjects();
          const list = get().projects;
          const targetSlug =
            initialSlug ||
            (list.length > 0 ? list[0].slug : null);

          if (targetSlug) {
            await get().loadProject(targetSlug);
          } else {
            // Initialize a default starter project on the backend
            const created = await get().createProject({
              slug: 'domios-demo',
              title: 'Domios Launch Studio',
              description: 'Multi-track video & deterministic WebGL 3D scene project',
              fps: 30,
              aspectRatio: '16:9',
              theme: 'dark',
            });
            if (!created) {
              const fallback = createStarterProject();
              set({
                activeProject: fallback,
                timelineHistory: createHistory(fallback.timeline),
                aspectRatio: fallback.metadata.canvas.aspectRatio,
                selectedClipId: fallback.timeline.clips[0]?.id ?? null,
              });
            }
          }

          // Load existing export jobs & derive initial per-project rendering/failed activity
          try {
            const exRes = await fetch(API_ROUTES.exports());
            if (exRes.ok) {
              const exData = (await exRes.json()) as { jobs?: ExportJob[] };
              if (Array.isArray(exData.jobs)) {
                const activityMap: Record<string, ProjectLiveActivity> = {
                  ...get().projectActivityBySlug,
                };
                for (const job of exData.jobs) {
                  const prev = activityMap[job.projectSlug] ?? {};
                  if (
                    job.status === 'queued' ||
                    job.status === 'capturing' ||
                    job.status === 'encoding' ||
                    job.status === 'muxing'
                  ) {
                    activityMap[job.projectSlug] = {
                      ...prev,
                      renderingPct: job.progressPct,
                    };
                  }
                }
                set({ exportJobs: exData.jobs, projectActivityBySlug: activityMap });
              }
            }
          } catch {
            // ignore
          }
        } catch {
          const fallback = createStarterProject(initialSlug || 'domios-demo');
          set({
            activeProject: fallback,
            timelineHistory: createHistory(fallback.timeline),
            aspectRatio: fallback.metadata.canvas.aspectRatio,
            selectedClipId: fallback.timeline.clips[0]?.id ?? null,
            libraryItems: buildFallbackLibraryItems(fallback, {}),
          });
        }
      } else {
        // Standalone / offline starter project
        const fallback = createStarterProject(initialSlug || 'domios-demo');
        set({
          projects: [
            {
              slug: fallback.metadata.slug,
              title: fallback.metadata.title,
              updatedAt: fallback.metadata.updatedAt,
              durationSec: fallback.metadata.durationSec,
              aspectRatio: fallback.metadata.canvas.aspectRatio,
              revision: fallback.metadata.revision,
            },
          ],
          activeProject: fallback,
          timelineHistory: createHistory(fallback.timeline),
          aspectRatio: fallback.metadata.canvas.aspectRatio,
          selectedClipId: fallback.timeline.clips[0]?.id ?? null,
          libraryItems: buildFallbackLibraryItems(fallback, {}),
        });
      }

      set({ loading: false });
    },

    async refreshProjects() {
      try {
        const res = await fetch(API_ROUTES.projects());
        if (!res.ok) return;
        const data = (await res.json()) as { projects?: ProjectSummary[] };
        if (Array.isArray(data.projects)) {
          set({ projects: data.projects, backendConnected: true });
        }
      } catch {
        // ignore
      }
    },

    async reopenProjectsFolder() {
      await get().refreshProjects();
      const active = get().activeProject;
      if (!active || get().projects.some((p) => p.slug === active.metadata.slug)) return;
      revokeLocalBlobUrls((active.mediaBin ?? []).map((m) => m.id));
      await openFirstProjectOrNone();
    },

    async loadProject(slug: string) {
      set({ loading: true, loadError: null });
      try {
        const res = await fetch(API_ROUTES.project(slug));
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const raw = await res.json();
        const candidate =
          raw && typeof raw === 'object' && 'project' in raw
            ? (raw as { project: unknown }).project
            : raw;
        const parsed = safeParseProjectState(candidate);
        if (!parsed.success) {
          console.warn('[studio-store] Project schema parse warning:', parsed.error);
          throw new Error('Invalid project schema');
        }
        const project = parsed.data;
        const storedMeta = readLocalJsonRecord<CommentLocalMeta>(
          metaStorageKey(project.metadata.slug),
        );
        const storedSent = readLocalJsonRecord<string>(
          sentStorageKey(project.metadata.slug),
        );
        const initialComments = sortCommentsNewestFirst(project.comments ?? []);
        const initialLog = [...(project.changeLog ?? [])].reverse();
        const lease = isLeaseActive(project.lease) ? project.lease ?? null : null;
        const fallbackLibrary = buildFallbackLibraryItems(project, get().mediaWaveforms);

        syncProjectSlugInUrl(project.metadata.slug);

        set((s) => {
          const nextAttention = { ...s.projectAttentionBySlug };
          delete nextAttention[project.metadata.slug];
          return {
            activeProject: project,
            timelineHistory: createHistory(project.timeline),
            aspectRatio: project.metadata.canvas.aspectRatio,
            selectedClipId: null,
            selectedBlendRegionId: null,
            selectedEffectRegionId: null,
            selectedLibraryItemIds: [],
            selectedCueId: null,
            inspectorOpen: false,
            exportJobs: [],
            activeExportJobId: null,
            comments: initialComments,
            commentMetaById: storedMeta,
            sentCommentIds: storedSent,
            commentDraft: null,
            selectedCommentId: null,
            openThreadCommentId: null,
            hoveredCommentId: null,
            changeLog: initialLog,
            activeLease: lease,
            libraryItems: fallbackLibrary,
            libraryError: null,
            projectAttentionBySlug: nextAttention,
            playheadSec: 0,
            isPlaying: false,
            saveStatus: 'saved',
            loading: false,
            loadError: null,
          };
        });
        void get().loadComments(project.metadata.slug);
        void get().loadLibrary(project.metadata.slug);
        void get().loadChangeLog(project.metadata.slug);
        void get().loadProjectLint(project.metadata.slug);
        void get().loadExportJobs(project.metadata.slug);
      } catch (err) {
        console.warn(`[studio-store] Failed to load project "${slug}":`, err);
        const detail = err instanceof Error ? err.message : String(err);
        if (!get().activeProject && !get().backendConnected) {
          const fallback = createStarterProject(slug);
          set({
            activeProject: fallback,
            timelineHistory: createHistory(fallback.timeline),
            aspectRatio: fallback.metadata.canvas.aspectRatio,
            selectedClipId: fallback.timeline.clips[0]?.id ?? null,
            libraryItems: buildFallbackLibraryItems(fallback, get().mediaWaveforms),
            loading: false,
          });
          return;
        }
        set({
          loading: false,
          loadError: {
            message: 'Couldn\u2019t load this project.',
            detail,
            retrySlug: slug,
          },
        });
      }
    },

    async refreshActiveProjectSilently(slug?: string, followClipIds?: string[]) {
      const targetSlug = slug ?? get().activeProject?.metadata.slug;
      if (!targetSlug) return;
      try {
        const res = await fetch(API_ROUTES.project(targetSlug));
        if (!res.ok) return;
        const raw = await res.json();
        const candidate =
          raw && typeof raw === 'object' && 'project' in raw
            ? (raw as { project: unknown }).project
            : raw;
        const parsed = safeParseProjectState(candidate);
        if (!parsed.success) return;
        const project = parsed.data;
        if (get().activeProject?.metadata.slug !== targetSlug) return;

        const nextLog = [...(project.changeLog ?? [])].reverse();
        const lease = isLeaseActive(project.lease) ? project.lease ?? null : null;
        const nextComments = sortCommentsNewestFirst(project.comments ?? []);

        const prevClips = get().activeProject?.timeline.clips ?? [];
        const nowMs = Date.now();
        const completingPatch: Record<string, number> = {};
        for (const clip of project.timeline.clips) {
          const prevClip = prevClips.find((c) => c.id === clip.id);
          if (
            prevClip?.generation &&
            prevClip.generation.status !== 'done' &&
            clip.generation?.status === 'done'
          ) {
            completingPatch[clip.id] = nowMs;
          }
        }

        set((s) => ({
          activeProject: project,
          timelineHistory: { ...s.timelineHistory, present: project.timeline },
          aspectRatio: project.metadata.canvas.aspectRatio,
          comments: nextComments,
          changeLog: nextLog,
          activeLease: lease,
          saveStatus: 'saved',
          ...(Object.keys(completingPatch).length > 0
            ? {
                completingGenerationClips: {
                  ...s.completingGenerationClips,
                  ...completingPatch,
                },
              }
            : {}),
        }));

        if (Object.keys(completingPatch).length > 0) {
          setTimeout(() => {
            set((s) => {
              const next = { ...s.completingGenerationClips };
              for (const cid of Object.keys(completingPatch)) {
                if (next[cid] === nowMs) delete next[cid];
              }
              return { completingGenerationClips: next };
            });
          }, 280);
        }
        void get().loadProjectLint(targetSlug);

        if (get().followChanges && followClipIds && followClipIds.length > 0) {
          const changedClip = project.timeline.clips.find((c) =>
            followClipIds.includes(c.id),
          );
          if (changedClip) {
            get().setPlayheadSec(changedClip.startSec);
          }
        }
      } catch {
        // silent background refresh
      }
    },

    async createProject(req: CreateProjectRequest) {
      try {
        const res = await fetch(API_ROUTES.projects(), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(req),
        });
        if (res.ok) {
          const raw = await res.json();
          const candidate =
            raw && typeof raw === 'object' && 'project' in raw
              ? (raw as { project: unknown }).project
              : raw;
          const parsed = safeParseProjectState(candidate);
          if (parsed.success) {
            const project = parsed.data;
            syncProjectSlugInUrl(project.metadata.slug);
            set({
              activeProject: project,
              timelineHistory: createHistory(project.timeline),
              aspectRatio: project.metadata.canvas.aspectRatio,
              selectedClipId: null,
              selectedLibraryItemIds: [],
              changeLog: [...(project.changeLog ?? [])].reverse(),
              activeLease: isLeaseActive(project.lease) ? project.lease ?? null : null,
              libraryItems: buildFallbackLibraryItems(project, get().mediaWaveforms),
              playheadSec: 0,
              isPlaying: false,
              saveStatus: 'saved',
            });
            await get().refreshProjects();
            void get().loadLibrary(project.metadata.slug);
            get().showToast(`Created project "${project.metadata.title}"`);
            return project;
          }
        }
      } catch {
        // offline creation fallback
      }

      const localProject = createEmptyProjectState({
        slug: req.slug,
        title: req.title,
        description: req.description,
        fps: req.fps,
        aspectRatio: req.aspectRatio,
        theme: req.theme ?? 'dark',
      });
      syncProjectSlugInUrl(localProject.metadata.slug);
      set((s) => ({
        projects: [
          ...s.projects.filter((p) => p.slug !== localProject.metadata.slug),
          {
            slug: localProject.metadata.slug,
            title: localProject.metadata.title,
            updatedAt: localProject.metadata.updatedAt,
            durationSec: localProject.metadata.durationSec,
            aspectRatio: localProject.metadata.canvas.aspectRatio,
            revision: localProject.metadata.revision,
          },
        ],
        activeProject: localProject,
        timelineHistory: createHistory(localProject.timeline),
        aspectRatio: localProject.metadata.canvas.aspectRatio,
        selectedClipId: null,
        selectedLibraryItemIds: [],
        changeLog: [],
        activeLease: null,
        libraryItems: [],
        playheadSec: 0,
        isPlaying: false,
      }));
      return localProject;
    },

    async duplicateProject(slug: string) {
      const existing = get().projects;
      const source = existing.find((p) => p.slug === slug);
      const slugSet = new Set(existing.map((p) => p.slug));
      const newSlug = deriveDuplicateSlug(slug, slugSet);
      const newTitle = source ? `${source.title} copy` : `${slug} copy`;

      try {
        const res = await fetch(API_ROUTES.projectDuplicate(slug), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ newSlug, title: newTitle }),
        });
        if (!res.ok) return null;
        const data = (await res.json()) as { slug?: string; project?: unknown };
        await get().refreshProjects();
        const targetSlug = data.slug ?? newSlug;
        await get().loadProject(targetSlug);
        return get().activeProject;
      } catch {
        return null;
      }
    },

    async renameProject(slug: string, newTitle: string) {
      const trimmed = newTitle.trim();
      if (!trimmed) return null;
      try {
        const res = await fetch(API_ROUTES.projectRename(slug), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: trimmed }),
        });
        if (!res.ok) return null;
        const data = (await res.json()) as { project?: unknown };
        const parsed = data.project ? safeParseProjectState(data.project) : null;
        set((s) => ({
          projects: s.projects.map((p) =>
            p.slug === slug ? { ...p, title: trimmed } : p,
          ),
          activeProject:
            s.activeProject?.metadata.slug === slug
              ? parsed?.success
                ? parsed.data
                : {
                    ...s.activeProject,
                    metadata: { ...s.activeProject.metadata, title: trimmed },
                  }
              : s.activeProject,
        }));
        await get().refreshProjects();
        return get().activeProject;
      } catch {
        return null;
      }
    },

    async deleteProject(slug: string) {
      try {
        const res = await fetch(API_ROUTES.project(slug), {
          method: 'DELETE',
        });
        if (!res.ok) {
          const errJson = (await res.json().catch(() => null)) as { error?: string } | null;
          get().showToast(errJson?.error ?? 'Could not delete project.');
          return false;
        }
        const wasActive = get().activeProject?.metadata.slug === slug;
        if (wasActive) {
          const prevAssetIds = (get().activeProject?.mediaBin ?? []).map((m) => m.id);
          revokeLocalBlobUrls(prevAssetIds);
        }
        set((s) => {
          const nextAttention = { ...s.projectAttentionBySlug };
          delete nextAttention[slug];
          const nextActivity = { ...s.projectActivityBySlug };
          delete nextActivity[slug];
          return {
            projects: s.projects.filter((p) => p.slug !== slug),
            projectAttentionBySlug: nextAttention,
            projectActivityBySlug: nextActivity,
          };
        });
        await get().refreshProjects();
        if (wasActive) await openFirstProjectOrNone();
        return true;
      } catch {
        return false;
      }
    },

    clearProjectAttention(slugs: string[]) {
      if (slugs.length === 0) return;
      set((s) => {
        const next = { ...s.projectAttentionBySlug };
        for (const slug of slugs) {
          delete next[slug];
        }
        return { projectAttentionBySlug: next };
      });
    },

    async saveProjectNow() {
      const project = get().activeProject;
      if (!project || !get().backendConnected) return;

      set({ saveStatus: 'saving' });
      try {
        const res = await fetch(API_ROUTES.project(project.metadata.slug), {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            project: {
              ...project,
              schemaVersion: PROJECT_SCHEMA_VERSION,
            },
            expectedRevision: project.metadata.revision,
          }),
        });

        if (res.status === 409) {
          // Never blindly retry full-project PUT without expectedRevision: reload latest revision instead.
          try {
            const latestRes = await fetch(API_ROUTES.project(project.metadata.slug));
            if (latestRes.ok) {
              const latestJson = await latestRes.json();
              const parsedLatest = safeParseProjectState(latestJson);
              if (parsedLatest.success) {
                const latestProj = parsedLatest.data;
                set((s) => ({
                  saveStatus: 'saved',
                  activeProject: latestProj,
                  timelineHistory: { ...s.timelineHistory, present: latestProj.timeline },
                  changeLog: [...(latestProj.changeLog ?? [])].reverse(),
                  activeLease: isLeaseActive(latestProj.lease) ? latestProj.lease ?? null : null,
                }));
                get().showToast(
                  'Project was updated elsewhere. Loaded the latest revision to avoid overwriting edits.',
                );
                return;
              }
            }
          } catch {
            // fall through to error status if reload fails
          }
          set({ saveStatus: 'error' });
          get().showToast('Revision conflict detected. Reload to sync the latest edits.');
          return;
        }

        if (!res.ok) {
          set({ saveStatus: 'error' });
          return;
        }

        const data = (await res.json()) as {
          revision?: number;
          updatedAt?: string;
        };
        set((s) =>
          s.activeProject
            ? {
                saveStatus: 'saved',
                activeProject: {
                  ...s.activeProject,
                  metadata: {
                    ...s.activeProject.metadata,
                    revision: data.revision ?? s.activeProject.metadata.revision + 1,
                    updatedAt: data.updatedAt ?? s.activeProject.metadata.updatedAt,
                  },
                },
              }
            : s,
        );
      } catch {
        set({ saveStatus: 'error' });
      }
    },

    connectSse() {
      if (typeof EventSource === 'undefined') {
        return () => {};
      }

      // Single strictly relative "./api/events" EventSource per tab (handles active + summary events)
      const source = new EventSource(API_ROUTES.events());

      source.onopen = () => {
        set({ sseConnected: true, backendConnected: true });
      };

      const handleRawEvent = (rawData: string) => {
        try {
          const json = JSON.parse(rawData);
          const parsed = StudioSseEventSchema.safeParse(json);
          if (parsed.success) {
            get().applySseEvent(parsed.data);
          }
        } catch {
          // ignore keepalive / non-JSON chunks
        }
      };

      source.onmessage = (ev) => {
        handleRawEvent(ev.data);
      };

      const eventTypes = [
        'project_saved',
        'project_summary',
        'ops_applied',
        'comment_updated',
        'generation_updated',
        'lease_updated',
        'media_ready',
        'scene_registered',
        'timeline_synced',
        'export_progress',
        'export_complete',
        'export_failed',
      ] as const;

      for (const evtType of eventTypes) {
        source.addEventListener(evtType, (ev) => {
          const msg = ev as MessageEvent<string>;
          handleRawEvent(msg.data);
        });
      }

      source.onerror = () => {
        set({ sseConnected: false });
      };

      return () => {
        source.close();
        set({ sseConnected: false });
      };
    },

  };
}
