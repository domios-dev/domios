import { API_ROUTES } from '../shared/api-contract';
import {
  safeParseProjectState,
  type ChangeLogEntry,
  type ClayReveal,
  type TimelineClip,
  type TimelineState,
} from '../shared/schema';
import { addClip, roundTime } from '../shared/timeline-ops';

import {
  generateUlid,
  makeId,
} from './studio-store-helpers';
import type { StudioStoreState } from './studio-store-types';
import type { StudioStoreContext } from './studio-store-context';

export function createOperationsActions(
  { set, get }: StudioStoreContext,
): Pick<StudioStoreState,
  | 'loadChangeLog'
  | 'setFollowChanges'
  | 'dropLibraryItemToTimeline'
  | 'setCutTransition'
  | 'setActiveTake'
  | 'setMusicDrop'
  | 'setRevealConfig'
  | 'setOverlayParam'
  | 'setEffectParam'
  | 'setSlotOwnerNote'
  | 'holdSlot'
  | 'releaseSlotHold'
  | 'selectSlotTake'
> {
  return {
    async loadChangeLog(slug?: string) {
      const targetSlug = slug ?? get().activeProject?.metadata.slug;
      if (!targetSlug || !get().backendConnected) return;
      try {
        const res = await fetch(API_ROUTES.projectLog(targetSlug));
        if (!res.ok) return;
        const data = (await res.json()) as { entries?: ChangeLogEntry[] };
        if (get().activeProject?.metadata.slug !== targetSlug) return;
        if (Array.isArray(data.entries)) {
          set({ changeLog: data.entries });
        }
      } catch {
        // ignore log fetch failure
      }
    },

    setFollowChanges(follow: boolean) {
      set({ followChanges: follow });
    },

    async dropLibraryItemToTimeline(payload, options) {
      const project = get().activeProject;
      if (!project) return null;
      const slug = project.metadata.slug;
      const startSec = roundTime(Math.max(0, options.startSec));
      const defaultDur =
        payload.kind === 'image' || payload.kind === 'reference'
          ? 5
          : payload.kind === 'generated'
            ? 5
            : 8;
      const durationSec = roundTime(Math.max(0.5, payload.durationSec ?? defaultDur));
      const mediaAsset = project.mediaBin.find((m) => m.id === payload.id);
      const clipId = makeId('clip');

      const opPayload = {
        op: 'add_clip' as const,
        id: clipId,
        trackId: options.trackId,
        mediaId: mediaAsset ? mediaAsset.id : payload.kind === 'reference' || payload.kind === 'render' ? null : payload.id,
        name: payload.name,
        startSec,
        durationSec,
        inSec: 0,
        outSec: durationSec,
        ...(mediaAsset?.defaultProps ? { sceneProps: { ...mediaAsset.defaultProps } } : {}),
      };

      if (get().backendConnected) {
        try {
          const res = await fetch(API_ROUTES.projectOps(slug), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              expectedRevision: project.metadata.revision,
              actor: { kind: 'owner', name: 'Owner' },
              ops: [opPayload],
            }),
          });
          if (res.ok) {
            const data = (await res.json()) as {
              project?: unknown;
              entry?: ChangeLogEntry;
            };
            const parsed = data.project ? safeParseProjectState(data.project) : null;
            if (parsed?.success) {
              const nextProject = parsed.data;
              const nowMs = Date.now();
              const nextLog = [...(nextProject.changeLog ?? [])].reverse();
              set((s) => ({
                activeProject: nextProject,
                timelineHistory: { ...s.timelineHistory, present: nextProject.timeline },
                selectedClipId: clipId,
                selectedLibraryItemIds: [],
                changeLog: nextLog,
                saveStatus: 'saved',
                recentChangedClipIds: { ...s.recentChangedClipIds, [clipId]: nowMs },
              }));
              void get().loadLibrary(slug);
              return nextProject.timeline.clips.find((c) => c.id === clipId) ?? null;
            }
          }
          // Explicit HTTP 4xx/5xx rejection: do NOT diverge local state; surface error & resync
          const errJson = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
          get().showToast(errJson?.message || errJson?.error || `Could not add clip (HTTP ${res.status}).`);
          void get().refreshActiveProjectSilently(slug);
          return null;
        } catch (err) {
          if (!(err instanceof TypeError)) {
            console.warn('[studio-store] dropLibraryItemToTimeline ops failed:', err);
            get().showToast('Could not add clip to timeline.');
            void get().refreshActiveProjectSilently(slug);
            return null;
          }
          console.warn('[studio-store] dropLibraryItemToTimeline offline fallback:', err);
        }
      }

      // Offline fallback
      const newClip: TimelineClip = {
        id: clipId,
        trackId: options.trackId,
        mediaId: opPayload.mediaId ?? null,
        name: payload.name,
        startSec,
        durationSec,
        inSec: 0,
        outSec: durationSec,
        playbackRate: 1,
        volume: 1,
        muted: false,
        transform: {
          x: 0,
          y: 0,
          scaleX: 1,
          scaleY: 1,
          rotationDeg: 0,
          anchorX: 0.5,
          anchorY: 0.5,
          opacity: 1,
          crop: { top: 0, right: 0, bottom: 0, left: 0 },
        },
        keyframes: [],
        transitionIn: null,
        transitionOut: null,
        createdBy: { kind: 'owner', name: 'Owner' },
        updatedBy: { kind: 'owner', name: 'Owner' },
      };
      const nextTimeline = addClip(project.timeline, newClip);
      const nowIso = new Date().toISOString();
      const entry: ChangeLogEntry = {
        id: `chg_${generateUlid()}`,
        revision: project.metadata.revision + 1,
        at: nowIso,
        actor: { kind: 'owner', name: 'Owner' },
        ops: [opPayload],
        inverseOps: [{ op: 'remove_clip', clipId }],
        changedClipIds: [clipId],
        summary: `add_clip ${clipId}`,
      };
      set((s) => ({
        activeProject: s.activeProject
          ? {
              ...s.activeProject,
              metadata: {
                ...s.activeProject.metadata,
                revision: entry.revision,
                updatedAt: nowIso,
              },
              timeline: nextTimeline,
              changeLog: [...(s.activeProject.changeLog ?? []), entry],
            }
          : null,
        timelineHistory: { ...s.timelineHistory, present: nextTimeline },
        changeLog: [entry, ...s.changeLog],
        selectedClipId: clipId,
        selectedLibraryItemIds: [],
        recentChangedClipIds: { ...s.recentChangedClipIds, [clipId]: Date.now() },
      }));
      return newClip;
    },

    async setCutTransition(clipId, edge, transition) {
      const project = get().activeProject;
      if (!project) return false;
      const slug = project.metadata.slug;
      const opPayload = {
        op: 'set_transition' as const,
        clipId,
        edge,
        transition,
      };

      if (get().backendConnected) {
        try {
          const res = await fetch(API_ROUTES.projectOps(slug), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              expectedRevision: project.metadata.revision,
              actor: { kind: 'owner', name: 'Owner' },
              ops: [opPayload],
            }),
          });
          if (res.ok) {
            const data = (await res.json()) as { project?: unknown };
            const parsed = data.project ? safeParseProjectState(data.project) : null;
            if (parsed?.success) {
              const nextProject = parsed.data;
              set((s) => ({
                activeProject: nextProject,
                timelineHistory: { ...s.timelineHistory, present: nextProject.timeline },
                changeLog: [...(nextProject.changeLog ?? [])].reverse(),
                saveStatus: 'saved',
                recentChangedClipIds: { ...s.recentChangedClipIds, [clipId]: Date.now() },
              }));
              return true;
            }
          }
          const errJson = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
          get().showToast(errJson?.message || errJson?.error || `Could not update transition (HTTP ${res.status}).`);
          void get().refreshActiveProjectSilently(slug);
          return false;
        } catch (err) {
          if (!(err instanceof TypeError)) {
            console.warn('[studio-store] setCutTransition failed:', err);
            get().showToast('Could not update transition.');
            void get().refreshActiveProjectSilently(slug);
            return false;
          }
          console.warn('[studio-store] setCutTransition offline fallback:', err);
        }
      }

      // Offline fallback
      const prevClip = project.timeline.clips.find((c) => c.id === clipId);
      if (!prevClip) return false;
      const nextClips = project.timeline.clips.map((c) =>
        c.id === clipId
          ? {
              ...c,
              ...(edge === 'out' ? { transitionOut: transition } : { transitionIn: transition }),
              updatedBy: { kind: 'owner' as const, name: 'Owner' },
            }
          : c,
      );
      const nextTimeline: TimelineState = { ...project.timeline, clips: nextClips };
      const nowIso = new Date().toISOString();
      const entry: ChangeLogEntry = {
        id: `chg_${generateUlid()}`,
        revision: project.metadata.revision + 1,
        at: nowIso,
        actor: { kind: 'owner', name: 'Owner' },
        ops: [opPayload],
        inverseOps: [{ op: 'restore_clip', clip: prevClip }],
        changedClipIds: [clipId],
        summary: `set_transition ${clipId}`,
      };
      set((s) => ({
        activeProject: s.activeProject
          ? {
              ...s.activeProject,
              metadata: {
                ...s.activeProject.metadata,
                revision: entry.revision,
                updatedAt: nowIso,
              },
              timeline: nextTimeline,
              changeLog: [...(s.activeProject.changeLog ?? []), entry],
            }
          : null,
        timelineHistory: { ...s.timelineHistory, present: nextTimeline },
        changeLog: [entry, ...s.changeLog],
        recentChangedClipIds: { ...s.recentChangedClipIds, [clipId]: Date.now() },
      }));
      return true;
    },

    async setActiveTake(clipId: string, takeId: string) {
      const project = get().activeProject;
      if (!project) return false;
      const slug = project.metadata.slug;
      const opPayload = {
        op: 'set_active_take' as const,
        clipId,
        takeId,
      };

      if (get().backendConnected) {
        try {
          const res = await fetch(API_ROUTES.projectOps(slug), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              expectedRevision: project.metadata.revision,
              actor: { kind: 'owner', name: 'Owner' },
              ops: [opPayload],
            }),
          });
          if (res.ok) {
            const data = (await res.json()) as { project?: unknown };
            const parsed = data.project ? safeParseProjectState(data.project) : null;
            if (parsed?.success) {
              const nextProject = parsed.data;
              set((s) => ({
                activeProject: nextProject,
                timelineHistory: { ...s.timelineHistory, present: nextProject.timeline },
                changeLog: [...(nextProject.changeLog ?? [])].reverse(),
                saveStatus: 'saved',
                recentChangedClipIds: { ...s.recentChangedClipIds, [clipId]: Date.now() },
              }));
              void get().loadProjectLint(slug);
              return true;
            }
          }
          const errJson = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
          get().showToast(errJson?.message || errJson?.error || `Could not switch take (HTTP ${res.status}).`);
          void get().refreshActiveProjectSilently(slug);
          return false;
        } catch (err) {
          if (!(err instanceof TypeError)) {
            console.warn('[studio-store] setActiveTake failed:', err);
            get().showToast('Could not switch active take.');
            void get().refreshActiveProjectSilently(slug);
            return false;
          }
          console.warn('[studio-store] setActiveTake offline fallback:', err);
        }
      }

      // Offline fallback
      const prevClip = project.timeline.clips.find((c) => c.id === clipId);
      const take = prevClip?.takes?.find((t) => t.id === takeId);
      if (!prevClip || !take) return false;
      const nextClips = project.timeline.clips.map((c) =>
        c.id === clipId
          ? {
              ...c,
              activeTakeId: takeId,
              ...(take.mediaId ? { mediaId: take.mediaId } : {}),
              updatedBy: { kind: 'owner' as const, name: 'Owner' },
            }
          : c,
      );
      const nextTimeline: TimelineState = { ...project.timeline, clips: nextClips };
      set((s) => ({
        activeProject: s.activeProject
          ? { ...s.activeProject, timeline: nextTimeline }
          : null,
        timelineHistory: { ...s.timelineHistory, present: nextTimeline },
        recentChangedClipIds: { ...s.recentChangedClipIds, [clipId]: Date.now() },
      }));
      return true;
    },

    async setMusicDrop(dropFrame: number, fps?: number) {
      const project = get().activeProject;
      if (!project) return false;
      const slug = project.metadata.slug;
      const safeFrame = Math.max(0, Math.round(dropFrame));
      const effectiveFps = fps ?? project.musicLock?.fps ?? project.metadata.fps ?? 30;
      const opPayload = {
        op: 'set_drop' as const,
        dropFrame: safeFrame,
        fps: effectiveFps,
      };

      if (get().backendConnected) {
        try {
          const res = await fetch(API_ROUTES.projectOps(slug), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              expectedRevision: project.metadata.revision,
              actor: { kind: 'owner', name: 'Owner' },
              ops: [opPayload],
            }),
          });
          if (res.ok) {
            const data = (await res.json()) as { project?: unknown };
            const parsed = data.project ? safeParseProjectState(data.project) : null;
            if (parsed?.success) {
              const nextProject = parsed.data;
              set((s) => ({
                activeProject: nextProject,
                timelineHistory: { ...s.timelineHistory, present: nextProject.timeline },
                changeLog: [...(nextProject.changeLog ?? [])].reverse(),
                saveStatus: 'saved',
              }));
              void get().loadProjectLint(slug);
              return true;
            }
          }
          const errJson = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
          get().showToast(errJson?.message || errJson?.error || `Could not update drop frame (HTTP ${res.status}).`);
          void get().refreshActiveProjectSilently(slug);
          return false;
        } catch (err) {
          if (!(err instanceof TypeError)) {
            console.warn('[studio-store] setMusicDrop failed:', err);
            get().showToast('Could not update drop frame.');
            void get().refreshActiveProjectSilently(slug);
            return false;
          }
          console.warn('[studio-store] setMusicDrop offline fallback:', err);
        }
      }

      // Offline fallback
      set((s) => ({
        activeProject: s.activeProject
          ? {
              ...s.activeProject,
              musicLock: {
                track: s.activeProject.musicLock?.track || 'music',
                ...(s.activeProject.musicLock ?? {}),
                startS: s.activeProject.musicLock?.startS ?? 0,
                dropFrame: safeFrame,
                fps: effectiveFps,
              },
            }
          : null,
      }));
      return true;
    },

    async setRevealConfig(reveal: ClayReveal | null, clipId?: string) {
      const project = get().activeProject;
      if (!project) return false;
      const slug = project.metadata.slug;
      const opPayload = {
        op: 'set_reveal' as const,
        ...(clipId ? { clipId } : {}),
        reveal,
      };

      if (get().backendConnected) {
        try {
          const res = await fetch(API_ROUTES.projectOps(slug), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              expectedRevision: project.metadata.revision,
              actor: { kind: 'owner', name: 'Owner' },
              ops: [opPayload],
            }),
          });
          if (res.ok) {
            const data = (await res.json()) as { project?: unknown };
            const parsed = data.project ? safeParseProjectState(data.project) : null;
            if (parsed?.success) {
              const nextProject = parsed.data;
              set((s) => ({
                activeProject: nextProject,
                timelineHistory: { ...s.timelineHistory, present: nextProject.timeline },
                changeLog: [...(nextProject.changeLog ?? [])].reverse(),
                saveStatus: 'saved',
              }));
              return true;
            }
          }
          const errJson = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
          get().showToast(errJson?.message || errJson?.error || `Could not update reveal (HTTP ${res.status}).`);
          void get().refreshActiveProjectSilently(slug);
          return false;
        } catch (err) {
          if (!(err instanceof TypeError)) {
            console.warn('[studio-store] setRevealConfig failed:', err);
            get().showToast('Could not update reveal settings.');
            void get().refreshActiveProjectSilently(slug);
            return false;
          }
          console.warn('[studio-store] setRevealConfig offline fallback:', err);
        }
      }

      // Offline fallback
      set((s) => {
        if (!s.activeProject) return {};
        if (clipId) {
          const nextClips = s.activeProject.timeline.clips.map((c) =>
            c.id === clipId ? { ...c, reveal } : c,
          );
          const nextTimeline = { ...s.activeProject.timeline, clips: nextClips };
          return {
            activeProject: { ...s.activeProject, timeline: nextTimeline },
            timelineHistory: { ...s.timelineHistory, present: nextTimeline },
          };
        }
        return {
          activeProject: { ...s.activeProject, reveal },
        };
      });
      return true;
    },

    async setOverlayParam(clipId: string, key: string, value: unknown) {
      const project = get().activeProject;
      if (!project) return false;
      const slug = project.metadata.slug;
      const opPayload = {
        op: 'set_overlay_param' as const,
        clipId,
        key,
        value,
      };

      // Immediate optimistic update so sliders/color pickers feel instant
      set((s) => {
        if (!s.activeProject) return s;
        const nextClips = s.activeProject.timeline.clips.map((c) =>
          c.id === clipId && c.overlay
            ? {
                ...c,
                overlay: {
                  ...c.overlay,
                  params: { ...(c.overlay.params ?? {}), [key]: value },
                },
              }
            : c,
        );
        return {
          activeProject: {
            ...s.activeProject,
            timeline: { ...s.activeProject.timeline, clips: nextClips },
          },
        };
      });

      if (get().backendConnected) {
        try {
          const res = await fetch(API_ROUTES.projectOps(slug), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              expectedRevision: project.metadata.revision,
              actor: { kind: 'owner', name: 'Owner' },
              ops: [opPayload],
            }),
          });
          if (res.ok) {
            const data = (await res.json()) as { project?: unknown };
            const parsed = data.project ? safeParseProjectState(data.project) : null;
            if (parsed?.success) {
              const nextProject = parsed.data;
              set((s) => ({
                activeProject: nextProject,
                timelineHistory: { ...s.timelineHistory, present: nextProject.timeline },
                changeLog: [...(nextProject.changeLog ?? [])].reverse(),
                saveStatus: 'saved',
                recentChangedClipIds: { ...s.recentChangedClipIds, [clipId]: Date.now() },
              }));
              return true;
            }
          }
          const errJson = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
          get().showToast(errJson?.message || errJson?.error || `Could not update overlay parameter.`);
          void get().refreshActiveProjectSilently(slug);
          return false;
        } catch (err) {
          if (!(err instanceof TypeError)) {
            void get().refreshActiveProjectSilently(slug);
            return false;
          }
        }
      }
      return true;
    },

    async setEffectParam(effectId: string, key: string, value: unknown) {
      const project = get().activeProject;
      if (!project) return false;
      const slug = project.metadata.slug;
      const opPayload = {
        op: 'set_effect_param' as const,
        effectId,
        key,
        value,
      };

      set((s) => {
        if (!s.activeProject) return s;
        const nextRegions = (s.activeProject.timeline.effectRegions ?? []).map((r) =>
          r.id === effectId ? { ...r, params: { ...(r.params ?? {}), [key]: value } } : r,
        );
        return {
          activeProject: {
            ...s.activeProject,
            timeline: { ...s.activeProject.timeline, effectRegions: nextRegions },
          },
        };
      });

      if (get().backendConnected) {
        try {
          const res = await fetch(API_ROUTES.projectOps(slug), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              expectedRevision: project.metadata.revision,
              actor: { kind: 'owner', name: 'Owner' },
              ops: [opPayload],
            }),
          });
          if (res.ok) {
            const data = (await res.json()) as { project?: unknown };
            const parsed = data.project ? safeParseProjectState(data.project) : null;
            if (parsed?.success) {
              const nextProject = parsed.data;
              set((s) => ({
                activeProject: nextProject,
                timelineHistory: { ...s.timelineHistory, present: nextProject.timeline },
                changeLog: [...(nextProject.changeLog ?? [])].reverse(),
                saveStatus: 'saved',
              }));
              return true;
            }
          }
          const errJson = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
          get().showToast(errJson?.message || errJson?.error || 'Could not update effect parameter.');
          void get().refreshActiveProjectSilently(slug);
          return false;
        } catch (err) {
          if (!(err instanceof TypeError)) {
            void get().refreshActiveProjectSilently(slug);
            return false;
          }
        }
      }
      return true;
    },

    async setSlotOwnerNote(clipId: string, ownerNote: string) {
      const project = get().activeProject;
      if (!project) return false;
      const slug = project.metadata.slug;
      const opPayload = {
        op: 'slot_set' as const,
        clipId,
        ownerNote,
      };
      if (get().backendConnected) {
        try {
          const res = await fetch(API_ROUTES.projectOps(slug), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              expectedRevision: project.metadata.revision,
              actor: { kind: 'owner', name: 'Owner' },
              ops: [opPayload],
            }),
          });
          if (res.ok) {
            const data = (await res.json()) as { project?: unknown };
            const parsed = data.project ? safeParseProjectState(data.project) : null;
            if (parsed?.success) {
              const nextProject = parsed.data;
              set((s) => ({
                activeProject: nextProject,
                timelineHistory: { ...s.timelineHistory, present: nextProject.timeline },
                changeLog: [...(nextProject.changeLog ?? [])].reverse(),
                saveStatus: 'saved',
                recentChangedClipIds: { ...s.recentChangedClipIds, [clipId]: Date.now() },
              }));
              get().showToast('Saved owner note');
              return true;
            }
          }
        } catch {
          // fallback below
        }
      }
      set((s) => {
        if (!s.activeProject) return s;
        return {
          activeProject: {
            ...s.activeProject,
            timeline: {
              ...s.activeProject.timeline,
              clips: s.activeProject.timeline.clips.map((c) =>
                c.id === clipId && c.slot ? { ...c, slot: { ...c.slot, ownerNote } } : c,
              ),
            },
          },
        };
      });
      return true;
    },

    async holdSlot(clipId: string, reason: string) {
      const project = get().activeProject;
      if (!project) return false;
      const slug = project.metadata.slug;
      const opPayload = {
        op: 'slot_hold' as const,
        clipId,
        reason,
      };
      if (get().backendConnected) {
        try {
          const res = await fetch(API_ROUTES.projectOps(slug), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              expectedRevision: project.metadata.revision,
              actor: { kind: 'owner', name: 'Owner' },
              ops: [opPayload],
            }),
          });
          if (res.ok) {
            const data = (await res.json()) as { project?: unknown };
            const parsed = data.project ? safeParseProjectState(data.project) : null;
            if (parsed?.success) {
              const nextProject = parsed.data;
              set((s) => ({
                activeProject: nextProject,
                timelineHistory: { ...s.timelineHistory, present: nextProject.timeline },
                changeLog: [...(nextProject.changeLog ?? [])].reverse(),
                saveStatus: 'saved',
                recentChangedClipIds: { ...s.recentChangedClipIds, [clipId]: Date.now() },
              }));
              void get().loadProjectLint(slug);
              get().showToast('Shot placed on HOLD');
              return true;
            }
          }
          const errJson = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
          get().showToast(errJson?.message || errJson?.error || 'Could not place shot on HOLD.');
          return false;
        } catch {
          // fallback below
        }
      }
      set((s) => {
        if (!s.activeProject) return s;
        return {
          activeProject: {
            ...s.activeProject,
            timeline: {
              ...s.activeProject.timeline,
              clips: s.activeProject.timeline.clips.map((c) =>
                c.id === clipId && c.slot
                  ? {
                      ...c,
                      slot: {
                        ...c.slot,
                        status: 'hold' as const,
                        holdReason: reason,
                        selectedTakeId: null,
                      },
                    }
                  : c,
              ),
            },
          },
        };
      });
      return true;
    },

    async releaseSlotHold(clipId: string) {
      const project = get().activeProject;
      if (!project) return false;
      const slug = project.metadata.slug;
      const opPayload = {
        op: 'slot_release' as const,
        clipId,
        status: 'take_qa' as const,
      };
      if (get().backendConnected) {
        try {
          const res = await fetch(API_ROUTES.projectOps(slug), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              expectedRevision: project.metadata.revision,
              actor: { kind: 'owner', name: 'Owner' },
              ops: [opPayload],
            }),
          });
          if (res.ok) {
            const data = (await res.json()) as { project?: unknown };
            const parsed = data.project ? safeParseProjectState(data.project) : null;
            if (parsed?.success) {
              const nextProject = parsed.data;
              set((s) => ({
                activeProject: nextProject,
                timelineHistory: { ...s.timelineHistory, present: nextProject.timeline },
                changeLog: [...(nextProject.changeLog ?? [])].reverse(),
                saveStatus: 'saved',
                recentChangedClipIds: { ...s.recentChangedClipIds, [clipId]: Date.now() },
              }));
              void get().loadProjectLint(slug);
              get().showToast('Released HOLD on shot');
              return true;
            }
          }
        } catch {
          // fallback below
        }
      }
      set((s) => {
        if (!s.activeProject) return s;
        return {
          activeProject: {
            ...s.activeProject,
            timeline: {
              ...s.activeProject.timeline,
              clips: s.activeProject.timeline.clips.map((c) =>
                c.id === clipId && c.slot
                  ? { ...c, slot: { ...c.slot, status: 'take_qa' as const, holdReason: undefined } }
                  : c,
              ),
            },
          },
        };
      });
      return true;
    },

    async selectSlotTake(clipId: string, takeId: string) {
      const project = get().activeProject;
      if (!project) return false;
      const slug = project.metadata.slug;
      const opPayload = {
        op: 'slot_take_select' as const,
        clipId,
        takeId,
      };
      if (get().backendConnected) {
        try {
          const res = await fetch(API_ROUTES.projectOps(slug), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              expectedRevision: project.metadata.revision,
              actor: { kind: 'owner', name: 'Owner' },
              ops: [opPayload],
            }),
          });
          if (res.ok) {
            const data = (await res.json()) as { project?: unknown };
            const parsed = data.project ? safeParseProjectState(data.project) : null;
            if (parsed?.success) {
              const nextProject = parsed.data;
              set((s) => ({
                activeProject: nextProject,
                timelineHistory: { ...s.timelineHistory, present: nextProject.timeline },
                changeLog: [...(nextProject.changeLog ?? [])].reverse(),
                saveStatus: 'saved',
                recentChangedClipIds: { ...s.recentChangedClipIds, [clipId]: Date.now() },
              }));
              void get().loadProjectLint(slug);
              return true;
            }
          }
          const errJson = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
          get().showToast(errJson?.message || errJson?.error || 'Could not select take.');
          return false;
        } catch {
          // fallback below
        }
      }
      return false;
    },

  };
}
