import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type Konva from 'konva';


import type {
  BlendRegion,
  EffectRegion,
  TimelineClip,
  TimelineTrack,
  TimelineTrackKind,
} from '../shared/schema';
import { extractBeatTimesSec, getTimelineDurationSec, roundTime } from '../shared/timeline-ops';

import { type MediaContextTarget } from '../features/library/MediaContextMenu';

import { isClipGenerationActive, type ResolvedClipRefItem, type ResolvedShotCardDisplay } from '../features/generation/generation-adapter';


import { useStudioStore } from '../state/studio-store';

import '../features/comments/comments.css';
import '../features/generation/generation.css';
import '../features/slots/slots.css';
import '../features/blends/blends.css';

import {
  RULER_HEIGHT,
  EFFECT_RULER_BAND_HEIGHT,
  OPS_FADE_DURATION_MS,
  readTimelinePalette,
  formatBlendModeTitleWord,
  isVisualBlendTrackKind,
  formatEffectRegionLabel,
} from './timeline-model';
import type {
  CommentRangeDragState,
  OpenCutPopoverState,
  DropHoverState,
  GenContextMenuState,
  ShotHoverCardState,
} from './timeline-model';


export function useTimelineBase() {
  const activeProject = useStudioStore((s) => s.activeProject);
  const theme = useStudioStore((s) => s.theme);
  const themeRevision = useStudioStore((s) => s.themeRevision);
  const playheadSec = useStudioStore((s) => s.playheadSec);
  const selectedClipId = useStudioStore((s) => s.selectedClipId);
  const selectedBlendRegionId = useStudioStore((s) => s.selectedBlendRegionId);
  const selectedEffectRegionId = useStudioStore((s) => s.selectedEffectRegionId);
  const showOpacityCurvesByTrack = useStudioStore((s) => s.showOpacityCurvesByTrack);
  const mediaWaveforms = useStudioStore((s) => s.mediaWaveforms);
  const changeLog = useStudioStore((s) => s.changeLog);
  const recentChangedClipIds = useStudioStore((s) => s.recentChangedClipIds);
  const draggingLibraryItem = useStudioStore((s) => s.draggingLibraryItem);
  const hostDragState = useStudioStore((s) => s.hostDragState);
  const libraryItems = useStudioStore((s) => s.libraryItems);
  const comments = useStudioStore((s) => s.comments);
  const commentMetaById = useStudioStore((s) => s.commentMetaById);
  const sentCommentIds = useStudioStore((s) => s.sentCommentIds);
  const commentMode = useStudioStore((s) => s.commentMode);
  const commentDraft = useStudioStore((s) => s.commentDraft);
  const hoveredCommentId = useStudioStore((s) => s.hoveredCommentId);
  const selectedCommentId = useStudioStore((s) => s.selectedCommentId);
  const openThreadCommentId = useStudioStore((s) => s.openThreadCommentId);
  const engines = useStudioStore((s) => s.engines);
  const studioConfig = useStudioStore((s) => s.studioConfig);
  const lintIssues = useStudioStore((s) => s.lintIssues);
  const completingGenerationClips = useStudioStore((s) => s.completingGenerationClips);
  const generationThumbCache = useStudioStore((s) => s.generationThumbCache);

  const setPlayheadSec = useStudioStore((s) => s.setPlayheadSec);
  const setSelectedClipId = useStudioStore((s) => s.setSelectedClipId);
  const setSelectedBlendRegionId = useStudioStore((s) => s.setSelectedBlendRegionId);
  const setSelectedEffectRegionId = useStudioStore((s) => s.setSelectedEffectRegionId);
  const toggleTrackCurves = useStudioStore((s) => s.toggleTrackCurves);
  const dropLibraryItemToTimeline = useStudioStore((s) => s.dropLibraryItemToTimeline);
  const uploadMediaFilesWithFeedback = useStudioStore((s) => s.uploadMediaFilesWithFeedback);
  const setDraggingLibraryItem = useStudioStore((s) => s.setDraggingLibraryItem);
  const openInLibrary = useStudioStore((s) => s.openInLibrary);
  const showToast = useStudioStore((s) => s.showToast);
  const askAboutTransition = useStudioStore((s) => s.askAboutTransition);
  const askAboutTrackLock = useStudioStore((s) => s.askAboutTrackLock);
  const askAboutDropMarker = useStudioStore((s) => s.askAboutDropMarker);
  const undoOwnerOp = useStudioStore((s) => s.undoOwnerOp);
  const setZoomPxPerSec = useStudioStore((s) => s.setZoomPxPerSec);
  const toggleTrackMute = useStudioStore((s) => s.toggleTrackMute);
  const toggleTrackVisible = useStudioStore((s) => s.toggleTrackVisible);
  const fetchWaveform = useStudioStore((s) => s.fetchWaveform);
  const setCommentDraft = useStudioStore((s) => s.setCommentDraft);
  const setHoveredCommentId = useStudioStore((s) => s.setHoveredCommentId);
  const setOpenThreadCommentId = useStudioStore((s) => s.setOpenThreadCommentId);
  const jumpToComment = useStudioStore((s) => s.jumpToComment);
  const cancelGenerationBox = useStudioStore((s) => s.cancelGenerationBox);
  const openLinkedAudioClip = useStudioStore((s) => s.openLinkedAudioClip);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const headerListRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<Konva.Stage | null>(null);
  const cutPopoverRef = useRef<HTMLDivElement | null>(null);
  const genMenuRef = useRef<HTMLDivElement | null>(null);
  const shotHoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const slotHoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dropMarkerCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      dropMarkerCleanupRef.current?.();
      dropMarkerCleanupRef.current = null;
      if (slotHoverTimerRef.current) {
        clearTimeout(slotHoverTimerRef.current);
        slotHoverTimerRef.current = null;
      }
    };
  }, []);

  const [viewportSize, setViewportSize] = useState({ width: 800, height: 260 });
  const [scrollLeft, setScrollLeft] = useState(0);
  const [scrollTop, setScrollTop] = useState(0);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [commentRangeDrag, setCommentRangeDrag] = useState<CommentRangeDragState | null>(null);
  const [dropHover, setDropHover] = useState<DropHoverState | null>(null);
  const [externalDragActive, setExternalDragActive] = useState(false);
  const [osFileDragActive, setOsFileDragActive] = useState(false);
  const [openCutPopover, setOpenCutPopover] = useState<OpenCutPopoverState | null>(null);
  const [genContextMenu, setGenContextMenu] = useState<GenContextMenuState | null>(null);
  const [shotHoverCard, setShotHoverCard] = useState<ShotHoverCardState | null>(null);
  const [slotTriptychHover, setSlotTriptychHover] = useState<{
    clip: TimelineClip;
    clientX: number;
    clientY: number;
  } | null>(null);
  const [clipContextMenu, setClipContextMenu] = useState<{
    target: MediaContextTarget;
    clientX: number;
    clientY: number;
  } | null>(null);
  const [activeRangeRef, setActiveRangeRef] = useState<ResolvedClipRefItem | null>(null);
  const [dropDragFrame, setDropDragFrame] = useState<number | null>(null);
  const [hoveredClipId, setHoveredClipId] = useState<string | null>(null);
  const [paletteTick, setPaletteTick] = useState(0);
  const [fadeNowMs, setFadeNowMs] = useState<number>(() => Date.now());

  // 1.2s --ct-accent outline fade loop ONLY while any clip is inside the 1200ms fade window
  const hasActiveOpsFade = useMemo(() => {
    const now = Date.now();
    return Object.values(recentChangedClipIds).some(
      (ts) => now - ts < OPS_FADE_DURATION_MS,
    );
  }, [recentChangedClipIds]);

  useEffect(() => {
    if (!hasActiveOpsFade) return;
    let rafId = 0;
    const tick = () => {
      const now = Date.now();
      setFadeNowMs(now);
      const stillActive = Object.values(
        useStudioStore.getState().recentChangedClipIds,
      ).some((ts) => now - ts < OPS_FADE_DURATION_MS);
      if (stillActive) {
        rafId = requestAnimationFrame(tick);
      }
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [hasActiveOpsFade, recentChangedClipIds]);

  // Re-read computed CSS variables via DOM probe on every theme or --ct-* vars push
  useEffect(() => {
    const id = requestAnimationFrame(() => setPaletteTick((n) => n + 1));
    return () => cancelAnimationFrame(id);
  }, [theme, themeRevision]);

  useEffect(() => {
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') {
      return;
    }
    const observer = new MutationObserver(() => {
      setPaletteTick((n) => n + 1);
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['style', 'data-theme', 'data-ct-theme'],
    });
    return () => observer.disconnect();
  }, []);

  const palette = useMemo(() => {
    void theme;
    void themeRevision;
    void paletteTick;
    return readTimelinePalette();
  }, [theme, themeRevision, paletteTick]);

  useEffect(() => {
    stageRef.current?.batchDraw();
  }, [palette]);

  // Observe container dimensions for crisp responsive Konva Stage
  useEffect(() => {
    const el = viewportRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect && rect.width > 0 && rect.height > 0) {
        setViewportSize({
          width: Math.floor(rect.width),
          height: Math.floor(rect.height),
        });
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Close generation box action menu on Esc or outside click
  useEffect(() => {
    if (!genContextMenu) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setGenContextMenu(null);
      }
    };
    const onMouseDown = (e: MouseEvent) => {
      if (genMenuRef.current && !genMenuRef.current.contains(e.target as Node)) {
        setGenContextMenu(null);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('mousedown', onMouseDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('mousedown', onMouseDown);
    };
  }, [genContextMenu]);

  useEffect(() => {
    return () => {
      if (shotHoverTimerRef.current) clearTimeout(shotHoverTimerRef.current);
    };
  }, []);

  const clearShotHover = useCallback(() => {
    if (shotHoverTimerRef.current) {
      clearTimeout(shotHoverTimerRef.current);
      shotHoverTimerRef.current = null;
    }
    setShotHoverCard(null);
  }, []);

  const scheduleShotHover = useCallback(
    (clip: TimelineClip, display: ResolvedShotCardDisplay, clientX: number, clientY: number) => {
      if (shotHoverTimerRef.current) clearTimeout(shotHoverTimerRef.current);
      shotHoverTimerRef.current = setTimeout(() => {
        const vw = typeof window !== 'undefined' ? window.innerWidth : 1440;
        const vh = typeof window !== 'undefined' ? window.innerHeight : 900;
        const cardW = 268;
        const cardH = 148;
        const left = Math.max(12, Math.min(vw - cardW - 12, clientX - cardW / 2));
        const top =
          clientY - cardH - 14 >= 12
            ? clientY - cardH - 14
            : Math.min(vh - cardH - 12, clientY + 18);
        setShotHoverCard({
          clipId: clip.id,
          clipName: clip.name,
          display,
          clientX: Math.round(left),
          clientY: Math.round(top),
        });
      }, 300);
    },
    [],
  );

  // Close cut transition popover on Esc or outside click
  useEffect(() => {
    if (!openCutPopover) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpenCutPopover(null);
      }
    };
    const onMouseDown = (e: MouseEvent) => {
      if (
        cutPopoverRef.current &&
        !cutPopoverRef.current.contains(e.target as Node)
      ) {
        setOpenCutPopover(null);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('mousedown', onMouseDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('mousedown', onMouseDown);
    };
  }, [openCutPopover]);

  const timeline = activeProject?.timeline;
  const tracks = useMemo(
    () => [...(timeline?.tracks ?? [])].sort((a, b) => a.order - b.order),
    [timeline?.tracks],
  );
  const clips = timeline?.clips ?? [];
  const zoomPxPerSec = timeline?.zoomPxPerSec ?? 80;
  const fps = activeProject?.metadata.fps ?? 30;

  // Trigger waveform fetches for audio/video assets on the timeline
  useEffect(() => {
    if (!activeProject) return;
    for (const clip of clips) {
      if (!clip.mediaId || mediaWaveforms[clip.mediaId]) continue;
      const asset = activeProject.mediaBin.find((m) => m.id === clip.mediaId);
      if (asset && (asset.kind === 'audio' || (asset.kind === 'video' && asset.hasAudio))) {
        void fetchWaveform(asset.id);
      }
    }
  }, [activeProject, clips, mediaWaveforms, fetchWaveform]);

  const totalTimelineSec = useMemo(() => {
    if (!timeline) return 60;
    return Math.max(
      activeProject?.metadata.durationSec ?? 60,
      getTimelineDurationSec(timeline) + 15,
      60,
    );
  }, [timeline, activeProject?.metadata.durationSec]);

  const contentWidthPx = Math.max(
    viewportSize.width,
    Math.ceil(totalTimelineSec * zoomPxPerSec) + 160,
  );

  const trackHasCurvesSet = useMemo(() => {
    const set = new Set<string>();
    for (const clip of clips) {
      if (
        clip.keyframes.some((k) => k.property === 'opacity') ||
        Boolean(clip.blendRegion)
      ) {
        set.add(clip.trackId);
      }
    }
    return set;
  }, [clips]);

  const trackHasGuideSubLaneSet = useMemo(() => {
    const set = new Set<string>();
    const guideRoles = new Set(['depth', 'clay', 'structure_pass', 'structure_video', 'normals']);
    for (const clip of clips) {
      const allRefs = [...(clip.refs ?? []), ...(clip.generation?.refs ?? [])];
      if (allRefs.some((r) => guideRoles.has(r.role.toLowerCase()))) {
        set.add(clip.trackId);
      }
    }
    return set;
  }, [clips]);

  const dropFps = activeProject?.musicLock?.fps ?? fps;
  const effectiveDropFrame = dropDragFrame ?? activeProject?.musicLock?.dropFrame ?? null;

  const hasEffectOrBlendRegions = useMemo(() => {
    if ((timeline?.effectRegions?.length ?? 0) > 0) return true;
    if ((activeProject?.blendRegions?.length ?? 0) > 0) return true;
    return clips.some((c) => Boolean(c.blendRegion));
  }, [timeline?.effectRegions, activeProject?.blendRegions, clips]);

  const hasRulerEffectBand = hasEffectOrBlendRegions || effectiveDropFrame !== null;

  const rulerHeight = hasRulerEffectBand
    ? RULER_HEIGHT + EFFECT_RULER_BAND_HEIGHT
    : RULER_HEIGHT;

  const trackLayout = useMemo(() => {
    let y = rulerHeight;
    const items: Array<{ track: TimelineTrack; y: number; height: number; index: number }> = [];
    const compactHeightByKind: Record<TimelineTrackKind, number> = {
      scene3d: 54,
      video: 54,
      overlay: 46,
      caption: 34,
      audio: 54,
    };
    for (let idx = 0; idx < tracks.length; idx += 1) {
      const track = tracks[idx];
      const baseH = compactHeightByKind[track.kind] ?? 50;
      const requested = track.heightPx || baseH;
      const extraGuide = trackHasGuideSubLaneSet.has(track.id) ? 10 : 0;
      const h = Math.min(requested, baseH) + extraGuide;
      items.push({ track, y, height: h, index: idx });
      y += h;
    }
    return { items, totalHeight: Math.max(viewportSize.height, y + 8) };
  }, [tracks, viewportSize.height, trackHasGuideSubLaneSet, rulerHeight]);

  const trackLayoutById = useMemo(() => {
    const map = new Map<
      string,
      { track: TimelineTrack; y: number; height: number; index: number }
    >();
    for (const item of trackLayout.items) {
      map.set(item.track.id, item);
    }
    return map;
  }, [trackLayout.items]);

  const visibleStartSec = Math.max(0, (scrollLeft - 80) / zoomPxPerSec);
  const visibleEndSec = (scrollLeft + viewportSize.width + 80) / zoomPxPerSec;

  const visibleClips = useMemo(() => {
    return clips.filter((clip) => {
      const clipEnd = clip.startSec + clip.durationSec;
      return clipEnd >= visibleStartSec && clip.startSec <= visibleEndSec;
    });
  }, [clips, visibleStartSec, visibleEndSec]);

  const activeCaptionCues = useMemo(() => {
    if (!activeProject) return [];
    const activeId = activeProject.captions.activeTrackId;
    const track =
      activeProject.captions.tracks.find((t) => t.id === activeId) ??
      activeProject.captions.tracks[0];
    if (!track) return [];
    return track.cues.filter(
      (cue) => cue.endSec >= visibleStartSec && cue.startSec <= visibleEndSec,
    );
  }, [activeProject, visibleStartSec, visibleEndSec]);

  const captionLane = useMemo(
    () => trackLayout.items.find((t) => t.track.kind === 'caption') ?? null,
    [trackLayout.items],
  );

  const tickStepSec = useMemo(() => {
    if (zoomPxPerSec >= 180) return 0.5;
    if (zoomPxPerSec >= 90) return 1;
    if (zoomPxPerSec >= 45) return 2;
    if (zoomPxPerSec >= 24) return 5;
    return 10;
  }, [zoomPxPerSec]);

  const visibleTicks = useMemo(() => {
    const first = Math.floor(visibleStartSec / tickStepSec) * tickStepSec;
    const ticks: number[] = [];
    for (
      let s = Math.max(0, first);
      s <= Math.min(totalTimelineSec, visibleEndSec);
      s += tickStepSec
    ) {
      ticks.push(roundTime(s));
    }
    return ticks;
  }, [visibleStartSec, visibleEndSec, tickStepSec, totalTimelineSec]);

  const beatTimesSec = useMemo(() => {
    const grid = activeProject?.beatGrid;
    if (!grid) return [];
    const extracted = extractBeatTimesSec(grid);
    const extractedSpan = extracted.length > 0 ? extracted[extracted.length - 1] : 0;
    const coversTimeline =
      extracted.length > 0 && extractedSpan >= totalTimelineSec * 0.5;
    if (coversTimeline) return extracted;
    if (grid.bpm && grid.bpm > 0) {
      const step = 60 / grid.bpm;
      const offset =
        typeof grid.offsetSec === 'number' && Number.isFinite(grid.offsetSec)
          ? Math.max(0, grid.offsetSec)
          : 0;
      const out: number[] = [];
      for (let t = offset; t <= totalTimelineSec + 0.001; t += step) {
        out.push(roundTime(t));
      }
      return out;
    }
    return extracted;
  }, [activeProject?.beatGrid, totalTimelineSec]);

  const visibleBeatMarkers = useMemo(() => {
    if (beatTimesSec.length === 0) return [];
    const beatsPerBar =
      activeProject?.beatGrid?.beatsPerBar && activeProject.beatGrid.beatsPerBar > 0
        ? activeProject.beatGrid.beatsPerBar
        : 4;
    const out: Array<{ sec: number; isBar: boolean }> = [];
    for (let i = 0; i < beatTimesSec.length; i += 1) {
      const sec = beatTimesSec[i];
      if (sec >= visibleStartSec && sec <= visibleEndSec) {
        out.push({ sec, isBar: i % beatsPerBar === 0 });
      }
    }
    return out;
  }, [beatTimesSec, activeProject?.beatGrid?.beatsPerBar, visibleStartSec, visibleEndSec]);

  const visibleBeatTicks = useMemo(
    () => visibleBeatMarkers.map((b) => b.sec),
    [visibleBeatMarkers],
  );

  const barRulerLayout = useMemo(() => {
    if (beatTimesSec.length === 0) {
      return { markers: [] as Array<{ barNumber: number; sec: number }>, barStep: 1, beatWidthPx: 0 };
    }
    const beatsPerBar =
      activeProject?.beatGrid?.beatsPerBar && activeProject.beatGrid.beatsPerBar > 0
        ? activeProject.beatGrid.beatsPerBar
        : 4;
    const barStarts: Array<{ barNumber: number; sec: number }> = [];
    for (let i = 0; i < beatTimesSec.length; i += beatsPerBar) {
      barStarts.push({ barNumber: Math.floor(i / beatsPerBar) + 1, sec: beatTimesSec[i] });
    }
    if (barStarts.length === 0) {
      return { markers: [] as Array<{ barNumber: number; sec: number }>, barStep: 1, beatWidthPx: 0 };
    }
    const barDurationSec =
      barStarts.length >= 2
        ? Math.max(0.05, barStarts[1].sec - barStarts[0].sec)
        : activeProject?.beatGrid?.bpm && activeProject.beatGrid.bpm > 0
          ? (60 / activeProject.beatGrid.bpm) * beatsPerBar
          : 2;
    const barWidthPx = barDurationSec * zoomPxPerSec;
    const beatWidthPx = barWidthPx / beatsPerBar;
    const minLabelGapPx = 76;
    const steps = [1, 2, 4, 8, 16, 32, 64];
    const barStep =
      steps.find((step) => step * barWidthPx >= minLabelGapPx) ?? steps[steps.length - 1];
    const markers: Array<{ barNumber: number; sec: number }> = [];
    for (const bar of barStarts) {
      if ((bar.barNumber - 1) % barStep !== 0) continue;
      if (bar.sec >= visibleStartSec - barDurationSec * barStep && bar.sec <= visibleEndSec + 2) {
        markers.push(bar);
      }
    }
    return { markers, barStep, beatWidthPx };
  }, [
    beatTimesSec,
    activeProject?.beatGrid?.beatsPerBar,
    activeProject?.beatGrid?.bpm,
    visibleStartSec,
    visibleEndSec,
    zoomPxPerSec,
  ]);

  const visibleBarMarkers = barRulerLayout.markers;
  const visibleBarSecSet = useMemo(
    () => new Set(visibleBarMarkers.map((b) => b.sec)),
    [visibleBarMarkers],
  );

  const musicLockIndicator = useMemo(() => {
    const lock = activeProject?.musicLock;
    if (!lock) {
      return {
        state: 'unlocked' as const,
        dotClass: 'vs-status-dot-muted',
        label: 'Music unlocked',
      };
    }
    const audioTrackIds = new Set(
      tracks.filter((t) => t.kind === 'audio').map((t) => t.id),
    );
    const audioClips = clips.filter((c) => audioTrackIds.has(c.trackId));
    const expectedName = (lock.trackPath || lock.track || '').split(/[\\/]/).pop()?.toLowerCase() ?? '';
    const hasMatch =
      audioClips.length === 0 ||
      audioClips.some((c) => {
        const asset = c.mediaId
          ? activeProject?.mediaBin.find((m) => m.id === c.mediaId)
          : null;
        const candidates = [c.name, asset?.name, asset?.relPath]
          .filter(Boolean)
          .map((s) => s!.split(/[\\/]/).pop()!.toLowerCase());
        const nameOk = !expectedName || candidates.some((cand) => cand === expectedName || cand.includes(expectedName));
        const startOk = Math.abs((c.startSec ?? 0) - (lock.startS ?? 0)) <= 0.15;
        return nameOk && startOk;
      });
    if (hasMatch) {
      return {
        state: 'locked' as const,
        dotClass: 'vs-status-dot-ok',
        label: 'Music locked',
      };
    }
    return {
      state: 'changed' as const,
      dotClass: 'vs-status-dot-err',
      label: 'Music changed',
    };
  }, [activeProject, tracks, clips]);

  const crossTrackOverlaps = useMemo(() => {
    if (!activeProject) return [];
    const regionList: BlendRegion[] = [];
    const seenRegionIds = new Set<string>();
    for (const r of activeProject.blendRegions ?? []) {
      if (!seenRegionIds.has(r.id)) {
        seenRegionIds.add(r.id);
        regionList.push(r);
      }
    }
    for (const c of clips) {
      if (c.blendRegion && !seenRegionIds.has(c.blendRegion.id)) {
        seenRegionIds.add(c.blendRegion.id);
        regionList.push(c.blendRegion);
      }
    }

    const visualClips = clips.filter((c) => {
      const lane = trackLayoutById.get(c.trackId);
      return lane && isVisualBlendTrackKind(lane.track.kind);
    });

    const overlaps: Array<{
      id: string;
      overlapStart: number;
      overlapEnd: number;
      bx: number;
      bw: number;
      yTop: number;
      yBot: number;
      topCapY: number;
      botCapY: number;
      gapSeams: number[];
      region: BlendRegion | null;
      label: string | null;
      upperClip: TimelineClip;
      lowerClip: TimelineClip;
    }> = [];

    for (let i = 0; i < visualClips.length; i++) {
      const a = visualClips[i];
      const laneA = trackLayoutById.get(a.trackId);
      if (!laneA) continue;
      for (let j = i + 1; j < visualClips.length; j++) {
        const b = visualClips[j];
        if (a.trackId === b.trackId) continue;
        const laneB = trackLayoutById.get(b.trackId);
        if (!laneB) continue;

        const overlapStart = Math.max(a.startSec, b.startSec);
        const overlapEnd = Math.min(a.startSec + a.durationSec, b.startSec + b.durationSec);
        if (overlapEnd - overlapStart <= 0.02) continue;
        if (overlapEnd < visibleStartSec || overlapStart > visibleEndSec) continue;

        const matchedRegion =
          regionList.find(
            (r) =>
              (r.upperClipId === a.id && r.lowerClipId === b.id) ||
              (r.upperClipId === b.id && r.lowerClipId === a.id),
          ) ?? null;

        if (!matchedRegion && (isClipGenerationActive(a) || isClipGenerationActive(b))) {
          continue;
        }

        const upperClip = matchedRegion
          ? matchedRegion.upperClipId === a.id
            ? a
            : b
          : laneA.track.order >= laneB.track.order
            ? a
            : b;
        const lowerClip = upperClip.id === a.id ? b : a;

        const bx = overlapStart * zoomPxPerSec - scrollLeft;
        const bw = (overlapEnd - overlapStart) * zoomPxPerSec;
        const topCapY = Math.min(laneA.y, laneB.y) - scrollTop;
        const botCapY = Math.max(laneA.y + laneA.height, laneB.y + laneB.height) - scrollTop;
        const yTop = topCapY + 3;
        const yBot = botCapY - 3;
        const minIdx = Math.min(laneA.index, laneB.index);
        const maxIdx = Math.max(laneA.index, laneB.index);
        const gapSeams: number[] = [];
        for (let k = minIdx; k < maxIdx; k += 1) {
          const spanLane = trackLayout.items[k];
          if (spanLane) {
            gapSeams.push(spanLane.y + spanLane.height - scrollTop);
          }
        }

        const modeWord = formatBlendModeTitleWord(upperClip.blendMode);
        const label = matchedRegion
          ? `${modeWord} · ${matchedRegion.duration.toFixed(1)}s`
          : null;

        overlaps.push({
          id: matchedRegion?.id ?? `overlap_${upperClip.id}_${lowerClip.id}`,
          overlapStart,
          overlapEnd,
          bx,
          bw,
          yTop,
          yBot,
          topCapY,
          botCapY,
          gapSeams,
          region: matchedRegion,
          label,
          upperClip,
          lowerClip,
        });
      }
    }

    return overlaps;
  }, [activeProject, clips, trackLayout.items, trackLayoutById, visibleStartSec, visibleEndSec, zoomPxPerSec, scrollLeft, scrollTop]);

  // Unified Between-Lanes Effect Regions (timeline.effectRegions[]: blend | reveal | pip)
  const visibleEffectRegions = useMemo(() => {
    const regions = timeline?.effectRegions ?? [];
    if (regions.length === 0) return [];
    const clipById = new Map(clips.map((c) => [c.id, c]));
    const out: Array<{
      region: EffectRegion;
      bx: number;
      bw: number;
      yTop: number;
      yBot: number;
      topCapY: number;
      botCapY: number;
      gapSeams: number[];
      label: string;
    }> = [];
    for (const region of regions) {
      if (region.endSec < visibleStartSec || region.startSec > visibleEndSec) continue;
      const upperClip = clipById.get(region.upperClipId);
      const lowerClip = clipById.get(region.lowerClipId);
      const upperLane = upperClip ? trackLayoutById.get(upperClip.trackId) : undefined;
      const lowerLane = lowerClip ? trackLayoutById.get(lowerClip.trackId) : undefined;
      if (!upperLane || !lowerLane) continue;
      const bx = region.startSec * zoomPxPerSec - scrollLeft;
      const bw = Math.max(8, (region.endSec - region.startSec) * zoomPxPerSec);
      const topCapY = Math.min(upperLane.y, lowerLane.y) - scrollTop;
      const botCapY =
        Math.max(upperLane.y + upperLane.height, lowerLane.y + lowerLane.height) - scrollTop;
      const yTop = topCapY + 3;
      const yBot = botCapY - 3;
      const minIdx = Math.min(upperLane.index, lowerLane.index);
      const maxIdx = Math.max(upperLane.index, lowerLane.index);
      const gapSeams: number[] = [];
      for (let k = minIdx; k < maxIdx; k += 1) {
        const spanLane = trackLayout.items[k];
        if (spanLane) {
          gapSeams.push(spanLane.y + spanLane.height - scrollTop);
        }
      }
      out.push({
        region,
        bx,
        bw,
        yTop,
        yBot,
        topCapY,
        botCapY,
        gapSeams,
        label: formatEffectRegionLabel(region),
      });
    }
    return out;
  }, [timeline?.effectRegions, clips, trackLayout.items, trackLayoutById, visibleStartSec, visibleEndSec, zoomPxPerSec, scrollLeft, scrollTop]);

  const effectRegionIdSet = useMemo(
    () => new Set((timeline?.effectRegions ?? []).map((r) => r.id)),
    [timeline?.effectRegions],
  );

  // Auto-width non-overlapping chips anchored in the Effects band below the time ruler
  // (includes effect regions, blend regions, and the draggable Drop marker so they never collide)
  const { rulerEffectChips, dropPillLeft } = useMemo(() => {
    type EffectChipRaw = {
      id: string;
      kind: 'effect' | 'blend';
      effectKind?: EffectRegion['kind'];
      label: string;
      bx: number;
      bw: number;
      isSelected: boolean;
      testId: string;
      ariaLabel: string;
    };
    type DropChipRaw = {
      id: '__music_drop__';
      kind: 'drop';
      label: string;
      bx: number;
    };
    const raw: Array<EffectChipRaw | DropChipRaw> = [];

    for (const item of visibleEffectRegions) {
      if (item.bx + item.bw < 0 || item.bx > viewportSize.width) continue;
      raw.push({
        id: item.region.id,
        kind: 'effect',
        effectKind: item.region.kind,
        label: item.label,
        bx: item.bx,
        bw: item.bw,
        isSelected: selectedEffectRegionId === item.region.id,
        testId: `effect-bracket-${item.region.id}`,
        ariaLabel: `Select effect region ${item.label}`,
      });
    }

    for (const ov of crossTrackOverlaps) {
      if (!ov.region || effectRegionIdSet.has(ov.region.id)) continue;
      if (ov.bx + ov.bw < 0 || ov.bx > viewportSize.width) continue;
      const label = ov.label || 'Cross-track blend';
      raw.push({
        id: ov.region.id,
        kind: 'blend',
        label,
        bx: ov.bx,
        bw: ov.bw,
        isSelected: selectedBlendRegionId === ov.region.id,
        testId: `blend-bracket-${ov.region.id}`,
        ariaLabel: `Select blend region ${label}`,
      });
    }

    if (effectiveDropFrame !== null && !commentMode) {
      const dropSec = effectiveDropFrame / Math.max(1, dropFps);
      const dropVx = dropSec * zoomPxPerSec - scrollLeft;
      if (dropVx >= -24 && dropVx <= viewportSize.width + 24) {
        raw.push({
          id: '__music_drop__',
          kind: 'drop',
          label: `Drop · f${effectiveDropFrame}`,
          bx: dropVx,
        });
      }
    }

    raw.sort((a, b) => a.bx - b.bx);
    let minNextLeft = 4;
    const effectOut: Array<EffectChipRaw & { chipLeft: number }> = [];
    let resolvedDropLeft: number | null = null;

    for (const chip of raw) {
      const estW = Math.ceil(chip.label.length * 6.8) + 18;
      const desiredLeft =
        chip.kind === 'drop'
          ? Math.max(4, chip.bx - Math.round(estW / 2))
          : Math.max(4, chip.bx);
      const clampedLeft = Math.max(
        minNextLeft,
        Math.min(desiredLeft, Math.max(4, viewportSize.width - estW - 4)),
      );
      minNextLeft = clampedLeft + estW + 6;
      if (chip.kind === 'drop') {
        resolvedDropLeft = clampedLeft;
      } else {
        effectOut.push({ ...chip, chipLeft: clampedLeft });
      }
    }

    return { rulerEffectChips: effectOut, dropPillLeft: resolvedDropLeft };
  }, [
    visibleEffectRegions,
    crossTrackOverlaps,
    effectRegionIdSet,
    selectedEffectRegionId,
    selectedBlendRegionId,
    effectiveDropFrame,
    commentMode,
    dropFps,
    zoomPxPerSec,
    scrollLeft,
    viewportSize.width,
  ]);

  // Visible Shot Slots (clips with clip.slot): distinct unrendered sockets vs rendered take clips
    return {
    activeProject, visibleClips, trackLayoutById, zoomPxPerSec, scrollLeft,
    scrollTop, rulerHeight, viewportSize, slotHoverTimerRef, setSlotTriptychHover,
    libraryItems, setClipContextMenu, trackLayout, beatTimesSec, dropFps,
    setPlayheadSec, isScrubbing, setIsScrubbing, commentRangeDrag, viewportRef,
    setCommentRangeDrag, setCommentDraft, timeline, setZoomPxPerSec, setScrollLeft,
    contentWidthPx, setScrollTop, headerListRef, hostDragState, draggingLibraryItem,
    externalDragActive, osFileDragActive, setOsFileDragActive, setExternalDragActive, playheadSec,
    setDropHover, tracks, uploadMediaFilesWithFeedback, setDraggingLibraryItem, dropLibraryItemToTimeline,
    changeLog, setOpenCutPopover, askAboutTransition, commentDraft, hoveredCommentId,
    openThreadCommentId, comments, commentMetaById, clips, studioConfig,
    completingGenerationClips, engines, generationThumbCache, lintIssues, sentCommentIds,
    undoOwnerOp, fps, musicLockIndicator, hasRulerEffectBand, hasEffectOrBlendRegions,
    palette, dropHover, trackHasCurvesSet, showOpacityCurvesByTrack, toggleTrackCurves,
    toggleTrackVisible, toggleTrackMute, askAboutTrackLock, commentMode, stageRef,
    setSelectedClipId, visibleTicks, visibleBeatTicks, visibleEffectRegions, selectedEffectRegionId,
    crossTrackOverlaps, effectRegionIdSet, selectedBlendRegionId, captionLane, activeCaptionCues,
    selectedClipId, mediaWaveforms, recentChangedClipIds, fadeNowMs, scheduleShotHover,
    clearShotHover, openLinkedAudioClip, visibleBeatMarkers, visibleBarSecSet, barRulerLayout,
    visibleBarMarkers, hoveredClipId, setHoveredClipId, rulerEffectChips, setSelectedEffectRegionId,
    setSelectedBlendRegionId, effectiveDropFrame, dropPillLeft, askAboutDropMarker, setGenContextMenu,
    openCutPopover, setActiveRangeRef, selectedCommentId, setHoveredCommentId, jumpToComment,
    setOpenThreadCommentId, genContextMenu, genMenuRef, cancelGenerationBox, shotHoverCard,
    slotTriptychHover, clipContextMenu, openInLibrary, showToast, activeRangeRef,
    cutPopoverRef,
  };
}
