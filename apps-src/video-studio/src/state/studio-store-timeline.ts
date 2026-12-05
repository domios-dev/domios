import { API_ROUTES } from '../shared/api-contract';
import {
  ASPECT_RATIO_DIMENSIONS,
  type AspectRatio,
  type CaptionCue,
  type MediaAsset,
  type MediaAssetKind,
  type SceneRegistration,
  type TimelineClip,
  type TimelineState,
} from '../shared/schema';
import { isClipGenerationActive } from '../features/generation/generation-adapter';
import {
  addClip,
  canRedo,
  canUndo,
  clamp,
  deleteClip,
  getTimelineDurationSec,
  moveClip,
  parseSrtToCues,
  redoHistory,
  removeKeyframe,
  roundTime,
  splitClipAtPlayhead,
  trimClipEnd,
  trimClipStart,
  undoHistory,
  upsertKeyframe,
} from '../shared/timeline-ops';

import {
  localBlobUrlRegistry,
  makeId,
  findMatchingTrackId,
  assetKindToTrackKind,
} from './studio-store-helpers';
import type { StudioStoreState } from './studio-store-types';
import type { StudioStoreContext } from './studio-store-context';

export function createTimelineActions(
  { set, get, scheduleAutoSave, commitTimeline }: StudioStoreContext,
): Pick<StudioStoreState,
  | 'setSelectedTrackId'
  | 'setSelectedCueId'
  | 'setAspectRatio'
  | 'setPreviewVolume'
  | 'togglePreviewMuted'
  | 'toggleSafeGuides'
  | 'updateProjectSettings'
  | 'setPlayheadSec'
  | 'stepFrames'
  | 'play'
  | 'pause'
  | 'togglePlay'
  | 'shuttleReverse'
  | 'shuttlePause'
  | 'shuttleForward'
  | 'addClipToTimeline'
  | 'insertMediaAssetToTimeline'
  | 'addTitleOverlayClip'
  | 'moveClipOnTimeline'
  | 'trimClipStartOnTimeline'
  | 'trimClipEndOnTimeline'
  | 'splitClipAtCurrentPlayhead'
  | 'deleteSelectedClip'
  | 'updateClipProperties'
  | 'upsertClipKeyframe'
  | 'removeClipKeyframe'
  | 'undo'
  | 'redo'
  | 'canUndoTimeline'
  | 'canRedoTimeline'
  | 'toggleSnap'
  | 'toggleRipple'
  | 'setZoomPxPerSec'
  | 'toggleTrackMute'
  | 'toggleTrackVisible'
  | 'toggleTrackLocked'
  | 'addCaptionCue'
  | 'updateCaptionCue'
  | 'deleteCaptionCue'
  | 'importCaptionsText'
  | 'uploadMediaFiles'
  | 'importWorkspaceMedia'
  | 'registerScene'
  | 'fetchWaveform'
> {
  return {
    setSelectedTrackId(trackId: string | null) {
      set({ selectedTrackId: trackId });
    },

    setSelectedCueId(cueId: string | null) {
      set({ selectedCueId: cueId });
    },

    setAspectRatio(ratio: AspectRatio) {
      const dims = ASPECT_RATIO_DIMENSIONS[ratio];
      set((s) => ({
        aspectRatio: ratio,
        activeProject: s.activeProject
          ? {
              ...s.activeProject,
              metadata: {
                ...s.activeProject.metadata,
                canvas: {
                  ...s.activeProject.metadata.canvas,
                  aspectRatio: ratio,
                  width: dims.width,
                  height: dims.height,
                },
              },
            }
          : null,
      }));
      scheduleAutoSave();
    },

    setPreviewVolume(vol: number) {
      set({ previewVolume: clamp(vol, 0, 1), previewMuted: vol <= 0 });
    },

    togglePreviewMuted() {
      set((s) => ({ previewMuted: !s.previewMuted }));
    },

    toggleSafeGuides() {
      set((s) => ({ showSafeGuides: !s.showSafeGuides }));
    },

    updateProjectSettings(patch) {
      set((s) => {
        if (!s.activeProject) return s;
        const nextAspect = patch.aspectRatio ?? s.activeProject.metadata.canvas.aspectRatio;
        const dims = ASPECT_RATIO_DIMENSIONS[nextAspect];
        return {
          aspectRatio: nextAspect,
          activeProject: {
            ...s.activeProject,
            metadata: {
              ...s.activeProject.metadata,
              title: patch.title ?? s.activeProject.metadata.title,
              fps: patch.fps ?? s.activeProject.metadata.fps,
              canvas: {
                ...s.activeProject.metadata.canvas,
                aspectRatio: nextAspect,
                width: dims.width,
                height: dims.height,
                backgroundColor:
                  patch.backgroundColor ?? s.activeProject.metadata.canvas.backgroundColor,
              },
              updatedAt: new Date().toISOString(),
            },
          },
        };
      });
      scheduleAutoSave();
    },

    setPlayheadSec(sec: number) {
      const project = get().activeProject;
      const maxDur = project
        ? Math.max(project.metadata.durationSec, getTimelineDurationSec(project.timeline), 1)
        : 60;
      set({ playheadSec: roundTime(clamp(sec, 0, maxDur)) });
    },

    stepFrames(frames: number) {
      const fps = get().activeProject?.metadata.fps ?? 30;
      const delta = frames / fps;
      get().setPlayheadSec(get().playheadSec + delta);
    },

    play() {
      set((s) => ({
        isPlaying: true,
        shuttleRate: s.shuttleRate === 0 ? 1 : s.shuttleRate,
      }));
    },

    pause() {
      set({ isPlaying: false, shuttleRate: 1 });
    },

    togglePlay() {
      const state = get();
      if (state.isPlaying) {
        set({ isPlaying: false, shuttleRate: 1 });
      } else {
        set({ isPlaying: true, shuttleRate: 1 });
      }
    },

    shuttleReverse() {
      const { isPlaying, shuttleRate } = get();
      if (!isPlaying || shuttleRate > 0) {
        set({ isPlaying: true, shuttleRate: -1 });
      } else if (shuttleRate === -1) {
        set({ isPlaying: true, shuttleRate: -2 });
      } else {
        set({ isPlaying: true, shuttleRate: -4 });
      }
    },

    shuttlePause() {
      set({ isPlaying: false, shuttleRate: 1 });
    },

    shuttleForward() {
      const { isPlaying, shuttleRate } = get();
      if (!isPlaying || shuttleRate < 0) {
        set({ isPlaying: true, shuttleRate: 1 });
      } else if (shuttleRate === 1) {
        set({ isPlaying: true, shuttleRate: 2 });
      } else {
        set({ isPlaying: true, shuttleRate: 4 });
      }
    },

    addClipToTimeline(clip: TimelineClip) {
      const project = get().activeProject;
      if (!project) return;
      try {
        const nextTimeline = addClip(project.timeline, clip);
        commitTimeline(nextTimeline, true);
        set({ selectedClipId: clip.id });
      } catch (err) {
        console.warn('[studio-store] addClip failed:', err);
      }
    },

    insertMediaAssetToTimeline(asset, options) {
      const project = get().activeProject;
      if (!project) return;

      const targetTrackId =
        options?.trackId ??
        findMatchingTrackId(project.timeline, assetKindToTrackKind(asset.kind));
      const startSec = roundTime(
        Math.max(0, options?.startSec ?? get().playheadSec),
      );
      const durationSec = roundTime(
        Math.max(0.5, asset.durationSec ?? (asset.kind === 'image' || asset.kind === 'generated' ? 5 : 8)),
      );

      const newClip: TimelineClip = {
        id: makeId('clip'),
        trackId: targetTrackId,
        mediaId: asset.id,
        name: asset.name,
        startSec,
        durationSec,
        inSec: 0,
        outSec: durationSec,
        sourceDurationSec:
          asset.kind === 'image' || asset.kind === 'generated' || asset.kind === 'html_scene'
            ? Math.max(durationSec, 60)
            : asset.durationSec ?? durationSec,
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
        transitionIn: { type: 'fade', durationSec: 0.35, easing: 'easeOut' },
        transitionOut: null,
        sceneProps: asset.defaultProps ? { ...asset.defaultProps } : undefined,
      };

      const nextTimeline = addClip(project.timeline, newClip);
      commitTimeline(nextTimeline, true);
      set({ selectedClipId: newClip.id });
      get().showToast(`Added "${asset.name}" to timeline`);
    },

    addTitleOverlayClip(text = 'Title Overlay', startSec) {
      const project = get().activeProject;
      if (!project) return;
      const trackId = findMatchingTrackId(project.timeline, 'overlay');
      const atSec = roundTime(Math.max(0, startSec ?? get().playheadSec));
      const clip: TimelineClip = {
        id: makeId('clip_title'),
        trackId,
        mediaId: null,
        name: text.slice(0, 28) || 'Title Card',
        startSec: atSec,
        durationSec: 4,
        inSec: 0,
        outSec: 4,
        playbackRate: 1,
        volume: 1,
        muted: false,
        transform: {
          x: 0,
          y: 220,
          scaleX: 1,
          scaleY: 1,
          rotationDeg: 0,
          anchorX: 0.5,
          anchorY: 0.5,
          opacity: 1,
          crop: { top: 0, right: 0, bottom: 0, left: 0 },
        },
        keyframes: [],
        transitionIn: { type: 'slide', direction: 'up', durationSec: 0.35, easing: 'easeOut' },
        transitionOut: { type: 'fade', durationSec: 0.35, easing: 'easeIn' },
        textContent: {
          text,
          fontFamily: 'Inter, system-ui, sans-serif',
          fontSizePx: 42,
          fontWeight: 700,
          colorDark: '#f8fafc',
          colorLight: '#0f172a',
          backgroundDark: 'rgba(15, 23, 42, 0.82)',
          backgroundLight: 'rgba(255, 255, 255, 0.92)',
          align: 'center',
        },
      };
      const nextTimeline = addClip(project.timeline, clip);
      commitTimeline(nextTimeline, true);
      set({ selectedClipId: clip.id });
    },

    moveClipOnTimeline(clipId, newStartSec, options) {
      const project = get().activeProject;
      if (!project) return;
      const targetClip = project.timeline.clips.find((c) => c.id === clipId);
      if (isClipGenerationActive(targetClip)) return;
      try {
        const result = moveClip(project.timeline, clipId, newStartSec, {
          playheadSec: get().playheadSec,
          ...options,
        });
        commitTimeline(result.timeline, true);
      } catch (err) {
        console.warn('[studio-store] moveClip failed:', err);
      }
    },

    trimClipStartOnTimeline(clipId, newStartSec) {
      const project = get().activeProject;
      if (!project) return;
      const targetClip = project.timeline.clips.find((c) => c.id === clipId);
      if (isClipGenerationActive(targetClip)) return;
      try {
        const nextTimeline = trimClipStart(project.timeline, clipId, newStartSec);
        commitTimeline(nextTimeline, true);
      } catch (err) {
        console.warn('[studio-store] trimClipStart failed:', err);
      }
    },

    trimClipEndOnTimeline(clipId, newEndSec) {
      const project = get().activeProject;
      if (!project) return;
      const targetClip = project.timeline.clips.find((c) => c.id === clipId);
      if (isClipGenerationActive(targetClip)) return;
      try {
        const nextTimeline = trimClipEnd(project.timeline, clipId, newEndSec);
        commitTimeline(nextTimeline, true);
      } catch (err) {
        console.warn('[studio-store] trimClipEnd failed:', err);
      }
    },

    splitClipAtCurrentPlayhead(clipId) {
      const state = get();
      const project = state.activeProject;
      if (!project) return false;

      const t = state.playheadSec;
      const targetId =
        clipId ??
        state.selectedClipId ??
        project.timeline.clips.find(
          (c) => t > c.startSec + 0.05 && t < c.startSec + c.durationSec - 0.05,
        )?.id;

      if (!targetId) return false;

      try {
        const splitResult = splitClipAtPlayhead(project.timeline, targetId, t);
        if (!splitResult) {
          return false;
        }
        commitTimeline(splitResult.timeline, true);
        set({ selectedClipId: splitResult.rightClip.id });
        return true;
      } catch {
        return false;
      }
    },

    deleteSelectedClip(clipId) {
      const state = get();
      const project = state.activeProject;
      const targetId = clipId ?? state.selectedClipId;
      if (!project || !targetId) return;

      const nextTimeline = deleteClip(project.timeline, targetId);
      commitTimeline(nextTimeline, true);
      if (state.selectedClipId === targetId) {
        set({ selectedClipId: null });
      }
    },

    updateClipProperties(clipId, updater) {
      const project = get().activeProject;
      if (!project) return;
      const exists = project.timeline.clips.some((c) => c.id === clipId);
      if (!exists) return;

      const nextTimeline: TimelineState = {
        ...project.timeline,
        clips: project.timeline.clips.map((clip) =>
          clip.id === clipId ? updater(clip) : clip,
        ),
      };
      commitTimeline(nextTimeline, true);
    },

    upsertClipKeyframe(clipId, keyframe) {
      const project = get().activeProject;
      if (!project) return;
      try {
        const nextTimeline = upsertKeyframe(project.timeline, clipId, keyframe);
        commitTimeline(nextTimeline, true);
      } catch (err) {
        console.warn('[studio-store] upsertKeyframe failed:', err);
      }
    },

    removeClipKeyframe(clipId, keyframeId) {
      const project = get().activeProject;
      if (!project) return;
      try {
        const nextTimeline = removeKeyframe(project.timeline, clipId, keyframeId);
        commitTimeline(nextTimeline, true);
      } catch (err) {
        console.warn('[studio-store] removeKeyframe failed:', err);
      }
    },

    undo() {
      const state = get();
      if (!state.activeProject || !canUndo(state.timelineHistory)) return;
      const nextHistory = undoHistory(state.timelineHistory);
      set({
        timelineHistory: nextHistory,
        activeProject: {
          ...state.activeProject,
          timeline: nextHistory.present,
          metadata: {
            ...state.activeProject.metadata,
            updatedAt: new Date().toISOString(),
          },
        },
      });
      scheduleAutoSave();
    },

    redo() {
      const state = get();
      if (!state.activeProject || !canRedo(state.timelineHistory)) return;
      const nextHistory = redoHistory(state.timelineHistory);
      set({
        timelineHistory: nextHistory,
        activeProject: {
          ...state.activeProject,
          timeline: nextHistory.present,
          metadata: {
            ...state.activeProject.metadata,
            updatedAt: new Date().toISOString(),
          },
        },
      });
      scheduleAutoSave();
    },

    canUndoTimeline() {
      return canUndo(get().timelineHistory);
    },

    canRedoTimeline() {
      return canRedo(get().timelineHistory);
    },

    toggleSnap() {
      const project = get().activeProject;
      if (!project) return;
      commitTimeline(
        { ...project.timeline, snapEnabled: !project.timeline.snapEnabled },
        false,
      );
    },

    toggleRipple() {
      const project = get().activeProject;
      if (!project) return;
      commitTimeline(
        { ...project.timeline, rippleEnabled: !project.timeline.rippleEnabled },
        false,
      );
    },

    setZoomPxPerSec(zoom: number) {
      const project = get().activeProject;
      if (!project) return;
      const clamped = clamp(Math.round(zoom), 15, 300);
      commitTimeline({ ...project.timeline, zoomPxPerSec: clamped }, false);
    },

    toggleTrackMute(trackId: string) {
      const project = get().activeProject;
      if (!project) return;
      commitTimeline(
        {
          ...project.timeline,
          tracks: project.timeline.tracks.map((t) =>
            t.id === trackId ? { ...t, muted: !t.muted } : t,
          ),
        },
        false,
      );
    },

    toggleTrackVisible(trackId: string) {
      const project = get().activeProject;
      if (!project) return;
      commitTimeline(
        {
          ...project.timeline,
          tracks: project.timeline.tracks.map((t) =>
            t.id === trackId ? { ...t, visible: !t.visible } : t,
          ),
        },
        false,
      );
    },

    toggleTrackLocked(trackId: string) {
      const project = get().activeProject;
      if (!project) return;
      commitTimeline(
        {
          ...project.timeline,
          tracks: project.timeline.tracks.map((t) =>
            t.id === trackId ? { ...t, locked: !t.locked } : t,
          ),
        },
        false,
      );
    },

    addCaptionCue(text = 'New English caption', startSec, durationSec = 3) {
      const project = get().activeProject;
      if (!project) return;
      const atSec = roundTime(Math.max(0, startSec ?? get().playheadSec));
      const newCue: CaptionCue = {
        id: makeId('cue'),
        startSec: atSec,
        endSec: roundTime(atSec + Math.max(0.5, durationSec)),
        text,
      };
      const activeId =
        project.captions.activeTrackId ?? project.captions.tracks[0]?.id ?? 'cap_en';
      const hasTrack = project.captions.tracks.some((t) => t.id === activeId);
      const nextTracks = hasTrack
        ? project.captions.tracks.map((t) =>
            t.id === activeId
              ? {
                  ...t,
                  cues: [...t.cues, newCue].sort((a, b) => a.startSec - b.startSec),
                }
              : t,
          )
        : [
            ...project.captions.tracks,
            {
              id: activeId,
              language: 'en',
              label: 'English',
              burnInStyle: {
                fontName: 'Arial',
                fontSize: 22,
                primaryColor: '&H00FFFFFF',
                outlineColor: '&H0010141C',
                backColor: '&H80000000',
                outline: 2,
                shadow: 1,
                marginV16x9: 44,
                marginV9x16: 220,
                marginV4x5: 110,
              },
              cues: [newCue],
            },
          ];

      set({
        selectedCueId: newCue.id,
        activeProject: {
          ...project,
          captions: {
            activeTrackId: activeId,
            tracks: nextTracks,
          },
        },
      });
      scheduleAutoSave();
    },

    updateCaptionCue(cueId, patch) {
      const project = get().activeProject;
      if (!project) return;
      const nextTracks = project.captions.tracks.map((track) => ({
        ...track,
        cues: track.cues
          .map((cue) => {
            if (cue.id !== cueId) return cue;
            const nextStart = roundTime(Math.max(0, patch.startSec ?? cue.startSec));
            const nextEnd = roundTime(
              Math.max(nextStart + 0.1, patch.endSec ?? cue.endSec),
            );
            return {
              ...cue,
              ...patch,
              startSec: nextStart,
              endSec: nextEnd,
            };
          })
          .sort((a, b) => a.startSec - b.startSec),
      }));

      set({
        activeProject: {
          ...project,
          captions: { ...project.captions, tracks: nextTracks },
        },
      });
      scheduleAutoSave();
    },

    deleteCaptionCue(cueId) {
      const project = get().activeProject;
      if (!project) return;
      set((s) => ({
        selectedCueId: s.selectedCueId === cueId ? null : s.selectedCueId,
        activeProject: s.activeProject
          ? {
              ...s.activeProject,
              captions: {
                ...s.activeProject.captions,
                tracks: s.activeProject.captions.tracks.map((track) => ({
                  ...track,
                  cues: track.cues.filter((c) => c.id !== cueId),
                })),
              },
            }
          : null,
      }));
      scheduleAutoSave();
    },

    async importCaptionsText(content: string, format: 'srt' | 'vtt') {
      const project = get().activeProject;
      if (!project) return;
      const trackId = project.captions.activeTrackId ?? 'cap_en';

      if (get().backendConnected) {
        try {
          const res = await fetch(API_ROUTES.captionsImport(project.metadata.slug), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              trackId,
              language: 'en',
              label: 'English',
              content,
              format,
            }),
          });
          if (res.ok) {
            const data = (await res.json()) as { cues?: CaptionCue[] };
            if (Array.isArray(data.cues)) {
              set((s) => {
                if (!s.activeProject) return s;
                return {
                  activeProject: {
                    ...s.activeProject,
                    captions: {
                      activeTrackId: trackId,
                      tracks: s.activeProject.captions.tracks.map((t) =>
                        t.id === trackId ? { ...t, cues: data.cues! } : t,
                      ),
                    },
                  },
                };
              });
              get().showToast(`Imported ${data.cues.length} caption cues`);
              return;
            }
          }
        } catch {
          // fallback to client parser
        }
      }

      const cues = parseSrtToCues(content.replace(/^WEBVTT\s*/i, ''), 'cue');
      set((s) => {
        if (!s.activeProject) return s;
        return {
          activeProject: {
            ...s.activeProject,
            captions: {
              activeTrackId: trackId,
              tracks: s.activeProject.captions.tracks.map((t) =>
                t.id === trackId ? { ...t, cues } : t,
              ),
            },
          },
        };
      });
      scheduleAutoSave();
      get().showToast(`Imported ${cues.length} caption cues`);
    },

    async uploadMediaFiles(files: FileList | File[]) {
      const project = get().activeProject;
      if (!project) return [];
      const list = Array.from(files);
      const added: MediaAsset[] = [];

      for (const file of list) {
        let uploadedAsset: MediaAsset | null = null;

        if (get().backendConnected) {
          try {
            const formData = new FormData();
            formData.append('file', file);
            const res = await fetch(
              API_ROUTES.mediaUpload(project.metadata.slug),
              {
                method: 'POST',
                body: formData,
              },
            );
            if (res.ok) {
              const data = (await res.json()) as { asset?: MediaAsset };
              if (data.asset) {
                uploadedAsset = data.asset;
              }
            }
          } catch {
            // fallback to local object URL
          }
        }

        if (!uploadedAsset) {
          const kind: MediaAssetKind = file.type.startsWith('video/')
            ? 'video'
            : file.type.startsWith('audio/')
              ? 'audio'
              : 'image';
          const id = makeId('med');
          const blobUrl = URL.createObjectURL(file);
          localBlobUrlRegistry.set(id, blobUrl);

          uploadedAsset = {
            id,
            kind,
            name: file.name,
            relPath: `sources/${file.name}`,
            mimeType: file.type || undefined,
            sizeBytes: file.size,
            durationSec: kind === 'image' ? 5 : 10,
            addedAt: new Date().toISOString(),
          };
        }

        added.push(uploadedAsset);
        set((s) => {
          if (!s.activeProject) return s;
          const exists = s.activeProject.mediaBin.some(
            (m) => m.id === uploadedAsset!.id,
          );
          return {
            activeProject: {
              ...s.activeProject,
              mediaBin: exists
                ? s.activeProject.mediaBin.map((m) =>
                    m.id === uploadedAsset!.id ? uploadedAsset! : m,
                  )
                : [...s.activeProject.mediaBin, uploadedAsset!],
            },
          };
        });
      }

      if (added.length > 0) {
        get().showToast(`Imported ${added.length} media file${added.length > 1 ? 's' : ''}`);
      }
      return added;
    },

    async importWorkspaceMedia(sourcePath, kind, name) {
      const project = get().activeProject;
      if (!project || !sourcePath.trim()) return null;
      set({ mediaError: null });

      try {
        const res = await fetch(API_ROUTES.mediaImport(project.metadata.slug), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sourcePath: sourcePath.trim(),
            kind,
            name: name?.trim() || undefined,
          }),
        });
        if (res.ok) {
          const data = (await res.json()) as { asset?: MediaAsset };
          if (data.asset) {
            set((s) => {
              if (!s.activeProject) return s;
              const exists = s.activeProject.mediaBin.some(
                (m) => m.id === data.asset!.id,
              );
              return {
                mediaError: null,
                activeProject: {
                  ...s.activeProject,
                  mediaBin: exists
                    ? s.activeProject.mediaBin.map((m) =>
                        m.id === data.asset!.id ? data.asset! : m,
                      )
                    : [...s.activeProject.mediaBin, data.asset!],
                },
              };
            });
            get().showToast(`Imported "${data.asset.name}"`);
            return data.asset;
          }
        }
        set({
          mediaError: {
            message: 'Couldn\u2019t import that file.',
            detail: `HTTP ${res.status} importing "${sourcePath.trim()}"`,
          },
        });
      } catch (err) {
        set({
          mediaError: {
            message: 'Couldn\u2019t import that file.',
            detail: err instanceof Error ? err.message : String(err),
          },
        });
      }
      return null;
    },

    async registerScene(scene: SceneRegistration, autoInsertTrackId?: string) {
      const project = get().activeProject;
      if (!project) return null;

      let registered: MediaAsset | null = null;

      if (get().backendConnected) {
        try {
          const res = await fetch(API_ROUTES.scenesRegister(project.metadata.slug), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ scene, autoInsertTrackId }),
          });
          if (res.ok) {
            const data = (await res.json()) as { asset?: MediaAsset };
            if (data.asset) {
              registered = data.asset;
            }
          }
        } catch {
          // fallback to local registration
        }
      }

      if (!registered) {
        registered = {
          id: `med_scene_${scene.id}`,
          kind: 'html_scene',
          name: scene.name,
          relPath: scene.entry,
          sceneId: scene.id,
          sceneKind: scene.kind,
          durationSec: scene.durationSec,
          fps: scene.fps,
          supportsAspectRatios: scene.supportsAspectRatios,
          supportsThemes: scene.supportsThemes,
          appBuildRef: scene.appBuildRef,
          defaultProps: scene.defaultProps,
          thumbRelPath: scene.posterPath,
          addedAt: new Date().toISOString(),
        };
      }

      set((s) => {
        if (!s.activeProject) return s;
        const exists = s.activeProject.mediaBin.some(
          (m) => m.id === registered!.id || m.sceneId === registered!.sceneId,
        );
        return {
          activeProject: {
            ...s.activeProject,
            mediaBin: exists
              ? s.activeProject.mediaBin.map((m) =>
                  m.id === registered!.id || m.sceneId === registered!.sceneId
                    ? registered!
                    : m,
                )
              : [...s.activeProject.mediaBin, registered!],
          },
        };
      });

      if (autoInsertTrackId) {
        get().insertMediaAssetToTimeline(registered, {
          trackId: autoInsertTrackId,
        });
      } else {
        scheduleAutoSave();
      }
      get().showToast(`Registered scene "${registered.name}"`);
      return registered;
    },

    async fetchWaveform(mediaId: string) {
      const existing = get().mediaWaveforms[mediaId];
      if (existing) return existing;
      const project = get().activeProject;
      if (!project || !get().backendConnected) return null;

      try {
        const res = await fetch(
          API_ROUTES.mediaWaveform(project.metadata.slug, mediaId),
        );
        if (!res.ok) return null;
        const data = (await res.json()) as { peaks?: number[] };
        if (Array.isArray(data.peaks)) {
          set((s) => ({
            mediaWaveforms: { ...s.mediaWaveforms, [mediaId]: data.peaks! },
          }));
          return data.peaks;
        }
      } catch {
        // ignore
      }
      return null;
    },

  };
}
