import React, {
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import {
  ASPECT_RATIO_DIMENSIONS,
  DESTINATION_SAFE_ZONES,
  type ClayReveal,
  type MediaAsset,
  type RevealDirection,
  type StudioTheme,
  type TimelineClip,
} from '../shared/schema';
import { clamp, evaluateClipAtTimelineTime, getTimelineDurationSec } from '../shared/timeline-ops';
import { getMediaStreamUrl, useStudioStore } from '../state/studio-store';

import '../features/blends/blends.css';
import { isClipGenerationActive } from '../features/generation/generation-adapter';
import '../features/generation/generation.css';


import '../features/slots/slots.css';
import { type MediaContextTarget } from '../features/library/MediaContextMenu';
import { clipHasCompositing, type CompositingLayerInput } from '../features/compositing/CompositingPreviewCanvas';

import { evaluateClipCompositingAt } from '../shared/compositing';
import { SceneClipHost } from './SceneClipHost';

import {
  DEFAULT_CANVAS_BG,
  DEFAULT_CAPTION_STYLE,
  assColorToCss,
  getCaptureQueryTheme,
  evaluateClipTransitions,
  buildDiagonalRevealClipPath,
} from './preview-media';
import type { PreviewPlayerProps, TransitionStyleResult } from './preview-media';
import { isEditableTarget } from './preview-ruler-compositor';
import type { RasterLayerSpec } from './preview-ruler-compositor';


export function usePreviewBase({
  captureMode = false,
  captureWidth,
  captureHeight,
}: PreviewPlayerProps) {
  const activeProject = useStudioStore((s) => s.activeProject);
  const selectedClipId = useStudioStore((s) => s.selectedClipId);
  const playheadSec = useStudioStore((s) => s.playheadSec);
  const isPlaying = useStudioStore((s) => s.isPlaying);
  const shuttleRate = useStudioStore((s) => s.shuttleRate);
  const aspectRatio = useStudioStore((s) => s.aspectRatio);
  const previewVolume = useStudioStore((s) => s.previewVolume);
  const previewMuted = useStudioStore((s) => s.previewMuted);
  const showSafeGuides = useStudioStore((s) => s.showSafeGuides);
  const engines = useStudioStore((s) => s.engines);
  const studioConfig = useStudioStore((s) => s.studioConfig);
  const generationThumbCache = useStudioStore((s) => s.generationThumbCache);

  const setPlayheadSec = useStudioStore((s) => s.setPlayheadSec);
  const stepFrames = useStudioStore((s) => s.stepFrames);
  const togglePlay = useStudioStore((s) => s.togglePlay);
  const pause = useStudioStore((s) => s.pause);
  const shuttleReverse = useStudioStore((s) => s.shuttleReverse);
  const shuttlePause = useStudioStore((s) => s.shuttlePause);
  const shuttleForward = useStudioStore((s) => s.shuttleForward);
  const setAspectRatio = useStudioStore((s) => s.setAspectRatio);
  const togglePreviewMuted = useStudioStore((s) => s.togglePreviewMuted);
  const toggleSafeGuides = useStudioStore((s) => s.toggleSafeGuides);
  const undoOwnerOp = useStudioStore((s) => s.undoOwnerOp);
  const setViewportMode = useStudioStore((s) => s.setViewportMode);
  const toggleCommentMode = useStudioStore((s) => s.toggleCommentMode);
  const setCommentMode = useStudioStore((s) => s.setCommentMode);
  const setCommentDraft = useStudioStore((s) => s.setCommentDraft);
  const setSelectedCommentId = useStudioStore((s) => s.setSelectedCommentId);
  const openInLibrary = useStudioStore((s) => s.openInLibrary);
  const showToast = useStudioStore((s) => s.showToast);
  const exportRoughCut = useStudioStore((s) => s.exportRoughCut);
  const libraryItems = useStudioStore((s) => s.libraryItems);

  const stageContainerRef = useRef<HTMLDivElement | null>(null);
  const stageRootRef = useRef<HTMLDivElement | null>(null);
  const [containerSize, setContainerSize] = useState({ width: 640, height: 360 });
  const [roughCutBusy, setRoughCutBusy] = useState(false);
  const [threadsGuidePreset, setThreadsGuidePreset] = useState(false);
  const [mediaMenu, setMediaMenu] = useState<{
    clientX: number;
    clientY: number;
    target: MediaContextTarget;
  } | null>(null);

  useEffect(() => {
    if (aspectRatio !== '9:16' && threadsGuidePreset) {
      setThreadsGuidePreset(false);
    }
  }, [aspectRatio, threadsGuidePreset]);

  // Content theme strictly follows project data (never the host UI chrome theme)
  const contentTheme: StudioTheme =
    (captureMode ? getCaptureQueryTheme() : null) ??
    activeProject?.metadata.theme ??
    'dark';

  // Measure preview area for responsive 16:9 / 9:16 / 1:1 framing
  useEffect(() => {
    if (captureMode) return;
    const el = stageContainerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect && rect.width > 0 && rect.height > 0) {
        setContainerSize({
          width: Math.floor(rect.width),
          height: Math.floor(rect.height),
        });
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [captureMode]);

  const fps = activeProject?.metadata.fps ?? 30;
  const totalDurationSec = useMemo(() => {
    if (!activeProject) return 60;
    return Math.max(
      activeProject.metadata.durationSec,
      getTimelineDurationSec(activeProject.timeline),
      1,
    );
  }, [activeProject]);

  // 60 fps requestAnimationFrame playback loop
  useEffect(() => {
    if (captureMode || !isPlaying) return;
    let rafId = 0;
    let lastTs = performance.now();

    const tick = (now: number) => {
      const dt = Math.min(0.1, (now - lastTs) / 1000);
      lastTs = now;
      const store = useStudioStore.getState();
      const nextTime = store.playheadSec + dt * store.shuttleRate;

      if (nextTime >= totalDurationSec && store.shuttleRate > 0) {
        store.setPlayheadSec(totalDurationSec);
        store.pause();
        return;
      }
      if (nextTime <= 0 && store.shuttleRate < 0) {
        store.setPlayheadSec(0);
        store.pause();
        return;
      }

      store.setPlayheadSec(nextTime);
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [captureMode, isPlaying, totalDurationSec]);

  // Global Read-Only Playback & Comment Shortcuts: Space, J/K/L, C, Esc, Arrows, Owner-Only Ctrl/Cmd+Z
  // (S and Delete/Backspace manual edit shortcuts removed per M4 Read-Only Timeline spec)
  useEffect(() => {
    if (captureMode) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isEditableTarget(e.target)) return;
      const st = useStudioStore.getState();
      if (st.settingsOpen) return;

      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();

      if (mod && key === 'z' && !e.shiftKey) {
        e.preventDefault();
        void undoOwnerOp();
        return;
      }
      if (mod || e.altKey) return;

      if (e.key === 'Escape') {
        if (st.commentDraft) {
          e.preventDefault();
          setCommentDraft(null);
        } else if (st.openThreadCommentId) {
          e.preventDefault();
          st.setOpenThreadCommentId(null);
        } else if (st.commentMode) {
          e.preventDefault();
          setCommentMode(false);
        } else if (st.selectedCommentId) {
          e.preventDefault();
          setSelectedCommentId(null);
        }
        return;
      }

      // Transport shortcuts apply only in Preview mode (Library grid uses Space/Arrows)
      if (st.viewportMode !== 'preview') return;

      if (e.code === 'Space') {
        e.preventDefault();
        togglePlay();
      } else if (key === 'j') {
        e.preventDefault();
        shuttleReverse();
      } else if (key === 'k') {
        e.preventDefault();
        shuttlePause();
      } else if (key === 'l') {
        e.preventDefault();
        shuttleForward();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        pause();
        stepFrames(e.shiftKey ? -fps : -1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        pause();
        stepFrames(e.shiftKey ? fps : 1);
      } else if (e.key === 'Home') {
        e.preventDefault();
        setPlayheadSec(0);
      } else if (e.key === 'End') {
        e.preventDefault();
        setPlayheadSec(totalDurationSec);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    captureMode,
    togglePlay,
    shuttleReverse,
    shuttlePause,
    shuttleForward,
    undoOwnerOp,
    pause,
    stepFrames,
    fps,
    setPlayheadSec,
    totalDurationSec,
    toggleCommentMode,
    setCommentMode,
    setCommentDraft,
    setSelectedCommentId,
  ]);

  // Deterministic Playwright capture hook (ADR Section 5.2)
  useEffect(() => {
    window.__STUDIO_RENDER__ = async (tSec: number) => {
      const store = useStudioStore.getState();
      store.pause();
      store.setPlayheadSec(tSec);

      // Wait two animation frames so React + Three.js SceneClipHost commit synchronously
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );

      const root = stageRootRef.current;
      const missingAssets: string[] = [];
      if (root) {
        root.querySelectorAll('[data-missing-asset="true"]').forEach((el) => {
          missingAssets.push(el.getAttribute('data-asset-id') || 'unknown');
        });
        root.querySelectorAll('img').forEach((img) => {
          if (!img.complete || img.naturalWidth === 0) {
            missingAssets.push(img.getAttribute('src') || 'broken-img');
          }
        });
      }

      const project = useStudioStore.getState().activeProject;
      const activeClipIds =
        project?.timeline.clips
          .filter((c) => tSec >= c.startSec && tSec < c.startSec + c.durationSec)
          .map((c) => c.id) ?? [];

      return {
        ok: missingAssets.length === 0,
        timeSec: tSec,
        activeClipIds,
        missingAssets,
      };
    };

    return () => {
      delete window.__STUDIO_RENDER__;
    };
  }, []);

  // Compute fitted stage dimensions (16:9, 9:16, 4:5, 1:1)
  const designDims = ASPECT_RATIO_DIMENSIONS[aspectRatio];
  const stageDims = useMemo(() => {
    if (captureMode && captureWidth && captureHeight) {
      return { width: captureWidth, height: captureHeight };
    }
    const targetRatio = designDims.width / designDims.height;
    const availW = Math.max(160, containerSize.width - 28);
    const availH = Math.max(120, containerSize.height - 28);

    if (availW / availH > targetRatio) {
      const h = availH;
      return { width: Math.round(h * targetRatio), height: Math.round(h) };
    }
    const w = availW;
    return { width: Math.round(w), height: Math.round(w / targetRatio) };
  }, [captureMode, captureWidth, captureHeight, designDims, containerSize]);

  // Design space coordinates (1920x1080, 1080x1920, 1080x1350, or 1080x1080) -> stage CSS scale
  const stageScale = stageDims.width / designDims.width;

  const projectSlug = activeProject?.metadata.slug ?? 'domios-demo';
  const assetById = useMemo(() => {
    const map = new Map<string, MediaAsset>();
    for (const asset of activeProject?.mediaBin ?? []) {
      map.set(asset.id, asset);
    }
    return map;
  }, [activeProject?.mediaBin]);

  // Evaluate active visual & audio clips at playheadSec
  const { visualLayers, audioLayers } = useMemo(() => {
    if (!activeProject) return { visualLayers: [], audioLayers: [] };

    const tracksById = new Map(
      activeProject.timeline.tracks.map((t) => [t.id, t]),
    );

    const visual: Array<{
      clip: TimelineClip;
      trackOrder: number;
      trackKind: string;
      trackMuted: boolean;
      asset: MediaAsset | null;
      localOffsetSec: number;
      sourceTimeSec: number;
      evaluated: NonNullable<ReturnType<typeof evaluateClipAtTimelineTime>>;
      transition: TransitionStyleResult;
    }> = [];

    const audio: Array<{
      clip: TimelineClip;
      asset: MediaAsset;
      sourceTimeSec: number;
      volume: number;
      muted: boolean;
    }> = [];

    for (const clip of activeProject.timeline.clips) {
      const track = tracksById.get(clip.trackId);
      if (!track || !track.visible) continue;

      const evaluated = evaluateClipAtTimelineTime(clip, playheadSec);
      if (!evaluated) continue;

      const localOffsetSec = Math.max(0, playheadSec - clip.startSec);
      const sourceTimeSec = clip.inSec + localOffsetSec * (clip.playbackRate || 1);
      const asset = clip.mediaId ? assetById.get(clip.mediaId) ?? null : null;

      if (track.kind === 'audio') {
        if (asset) {
          audio.push({
            clip,
            asset,
            sourceTimeSec,
            volume: evaluated.volume * previewVolume,
            muted: previewMuted || track.muted || clip.muted,
          });
        }
        continue;
      }

      const transition = evaluateClipTransitions(clip, localOffsetSec);
      visual.push({
        clip,
        trackOrder: track.order,
        trackKind: track.kind,
        trackMuted: track.muted,
        asset,
        localOffsetSec,
        sourceTimeSec,
        evaluated,
        transition,
      });
    }

    // Visual Z-order: scene3d & video bottom, overlay & caption above
    const kindWeight: Record<string, number> = {
      scene3d: 10,
      video: 20,
      overlay: 30,
      caption: 40,
    };
    visual.sort(
      (a, b) =>
        (kindWeight[a.trackKind] ?? 20) - (kindWeight[b.trackKind] ?? 20) ||
        a.trackOrder - b.trackOrder,
    );

    return { visualLayers: visual, audioLayers: audio };
  }, [activeProject, playheadSec, assetById, previewVolume, previewMuted]);

  // Synchronized captions & project burn-in style (strictly from project data, not UI theme)
  const { activeCaptions, allCaptionCues, captionStyle } = useMemo(() => {
    if (!activeProject) {
      return { activeCaptions: [], allCaptionCues: [], captionStyle: DEFAULT_CAPTION_STYLE };
    }
    const captionTrackVisible =
      activeProject.timeline.tracks.find((t) => t.kind === 'caption')?.visible ??
      true;

    const activeId = activeProject.captions.activeTrackId;
    const track =
      activeProject.captions.tracks.find((t) => t.id === activeId) ??
      activeProject.captions.tracks[0];
    if (!track) {
      return { activeCaptions: [], allCaptionCues: [], captionStyle: DEFAULT_CAPTION_STYLE };
    }
    const active = track.cues.filter(
      (cue) => playheadSec >= cue.startSec && playheadSec <= cue.endSec,
    );
    return {
      activeCaptions: captionTrackVisible ? active : [],
      allCaptionCues: track.cues,
      captionStyle: track.burnInStyle ?? DEFAULT_CAPTION_STYLE,
    };
  }, [activeProject, playheadSec]);

  // Suppress duplicate built-in caption overlay when an active HTML caption overlay clip renders captions
  const hasActiveCaptionOverlayClip = useMemo(
    () =>
      visualLayers.some(
        (l) => Boolean(l.clip.overlay && l.clip.overlay.manifest.kind === 'caption'),
      ),
    [visualLayers],
  );

  // Canvas background is strictly project content — never swapped for light UI theme
  const stageBg =
    activeProject?.metadata.canvas.backgroundColor || DEFAULT_CANVAS_BG;
  const isTransparentStage =
    stageBg === 'transparent' ||
    stageBg.startsWith('rgba(') ||
    stageBg.startsWith('hsla(');

  const isEmptyProject = Boolean(
    !captureMode &&
      activeProject &&
      activeProject.timeline.clips.length === 0 &&
      activeProject.mediaBin.length === 0,
  );

  const hasShotSlots = useMemo(
    () => Boolean(activeProject?.timeline.clips.some((c) => Boolean(c.slot))),
    [activeProject?.timeline.clips],
  );

  const captionPrimaryCss = assColorToCss(captionStyle.primaryColor);
  const captionBackCss = assColorToCss(captionStyle.backColor);
  const captionOutlineCss = assColorToCss(captionStyle.outlineColor);
  const captionMarginBottomPx = Math.max(
    8,
    Math.round(
      (aspectRatio === '9:16'
        ? captionStyle.marginV9x16
        : aspectRatio === '4:5'
          ? captionStyle.marginV4x5
          : captionStyle.marginV16x9) * stageScale,
    ),
  );
  const captionFontPx = Math.max(
    12,
    Math.round(captionStyle.fontSize * 1.45 * stageScale),
  );

  const activeRevealEffectRegion = useMemo(() => {
    const regions = activeProject?.timeline.effectRegions ?? [];
    return (
      regions.find(
        (r) =>
          r.kind === 'reveal' &&
          playheadSec >= r.startSec - 0.001 &&
          playheadSec <= r.endSec + 0.001,
      ) ?? null
    );
  }, [activeProject?.timeline.effectRegions, playheadSec]);

  const activeReveal: ClayReveal | null = useMemo(() => {
    if (activeProject?.reveal?.enabled) return activeProject.reveal;
    const clipReveal = visualLayers.find((l) => l.clip.reveal?.enabled)?.clip.reveal;
    return clipReveal ?? null;
  }, [activeProject?.reveal, visualLayers]);

  const revealComputed = useMemo(() => {
    if (activeRevealEffectRegion) {
      const span = Math.max(0.05, activeRevealEffectRegion.endSec - activeRevealEffectRegion.startSec);
      const progress = clamp((playheadSec - activeRevealEffectRegion.startSec) / span, 0, 1);
      const rawDir = String(activeRevealEffectRegion.params?.direction ?? 'se').toLowerCase();
      const direction: RevealDirection = rawDir === 'sw' ? 'sw' : 'se';
      const { clipPath, seamLine } = buildDiagonalRevealClipPath(direction, progress);
      const clayId =
        typeof activeRevealEffectRegion.params?.clayMediaId === 'string'
          ? activeRevealEffectRegion.params.clayMediaId
          : undefined;
      const clayAsset = clayId ? assetById.get(clayId) ?? null : null;
      return {
        progress,
        direction,
        clipPath,
        seamLine,
        clayAsset,
        startFrame: Math.floor(activeRevealEffectRegion.startSec * fps),
        lengthFrames: Math.max(1, Math.round(span * fps)),
      };
    }
    if (!activeReveal || !activeReveal.enabled) return null;
    const curFrame = Math.floor(playheadSec * fps);
    const sf = Math.max(0, Math.floor(activeReveal.startFrame || 0));
    const len = Math.max(
      1,
      Math.floor(
        activeReveal.lengthFrames !== undefined
          ? activeReveal.lengthFrames
          : activeReveal.endFrame !== undefined
            ? activeReveal.endFrame - sf
            : 24,
      ),
    );
    const progress = clamp((curFrame - sf) / len, 0, 1);
    const direction: RevealDirection = activeReveal.direction === 'sw' ? 'sw' : 'se';
    const { clipPath, seamLine } = buildDiagonalRevealClipPath(direction, progress);
    const clayAsset = activeReveal.clayMediaId ? assetById.get(activeReveal.clayMediaId) ?? null : null;
    return {
      progress,
      direction,
      clipPath,
      seamLine,
      clayAsset,
      startFrame: sf,
      lengthFrames: len,
    };
  }, [activeRevealEffectRegion, activeReveal, playheadSec, fps, assetById]);

  const activeSafeZone = useMemo(() => {
    if (aspectRatio === '9:16') {
      return threadsGuidePreset
        ? DESTINATION_SAFE_ZONES.threads_9x16
        : DESTINATION_SAFE_ZONES.short_9x16_cut;
    }
    if (aspectRatio === '4:5') return DESTINATION_SAFE_ZONES.instagram_4x5_feed;
    if (aspectRatio === '1:1') return DESTINATION_SAFE_ZONES.square_1x1;
    return DESTINATION_SAFE_ZONES.hero_16x9_master;
  }, [aspectRatio, threadsGuidePreset]);

  const safeGuidePresetLabel =
    aspectRatio === '9:16' && threadsGuidePreset ? 'Threads' : aspectRatio;

  // Generalized After-Effects-style layer compositing (matching shared compositing-core.mjs & FFmpeg export)
  const { compositingLayers, useGeneralizedCompositing } = useMemo(() => {
    const anyCompositing = visualLayers.some((layer) =>
      clipHasCompositing(layer.clip, {
        canvasWidth: designDims.width,
        canvasHeight: designDims.height,
      }),
    );
    if (!anyCompositing) {
      return { compositingLayers: [] as CompositingLayerInput[], useGeneralizedCompositing: false };
    }

    const layers: CompositingLayerInput[] = [];
    for (const layer of visualLayers) {
      const { clip, asset, trackOrder, localOffsetSec, sourceTimeSec, evaluated, transition, trackMuted } =
        layer;
      if (isClipGenerationActive(clip) || clip.overlay || clip.slot) continue;
      if (!asset) continue;
      if (
        asset.kind !== 'video' &&
        asset.kind !== 'image' &&
        asset.kind !== 'generated' &&
        asset.kind !== 'reference'
      ) {
        continue;
      }
      layers.push({
        clip,
        asset,
        src: getMediaStreamUrl(projectSlug, asset),
        trackOrder,
        localOffsetSec,
        sourceTimeSec,
        transitionOpacityMultiplier: transition.opacityMultiplier,
        playbackRate: (clip.playbackRate || 1) * shuttleRate,
        muted: captureMode || previewMuted || trackMuted || clip.muted,
        volume: evaluated.volume * previewVolume,
      });
    }

    // Match server/compositing-export.mjs z-order: lowest trackOrder bottom -> highest top
    layers.sort((a, b) => {
      const orderDiff = a.trackOrder - b.trackOrder;
      if (orderDiff !== 0) return orderDiff;
      if (a.clip.trackId !== b.clip.trackId) {
        return String(a.clip.trackId).localeCompare(String(b.clip.trackId));
      }
      return a.clip.startSec - b.clip.startSec;
    });

    return {
      compositingLayers: layers,
      useGeneralizedCompositing: layers.length > 0,
    };
  }, [
    visualLayers,
    designDims.width,
    designDims.height,
    projectSlug,
    shuttleRate,
    captureMode,
    previewMuted,
    previewVolume,
  ]);

  const compositingClipIds = useMemo(
    () => new Set(useGeneralizedCompositing ? compositingLayers.map((l) => l.clip.id) : []),
    [useGeneralizedCompositing, compositingLayers],
  );

  // Selected-only evaluated masks for clean read-only SVG handle overlay (never rendered in captureMode)
  const selectedMaskedLayer = useMemo(() => {
    if (captureMode || !selectedClipId) return null;
    const layer = visualLayers.find((l) => l.clip.id === selectedClipId);
    if (!layer) return null;
    const evaluated = evaluateClipCompositingAt(layer.clip, layer.localOffsetSec, {
      canvasWidth: designDims.width,
      canvasHeight: designDims.height,
    });
    if (evaluated.masks.length === 0) return null;
    return {
      clipId: layer.clip.id,
      masks: evaluated.masks,
    };
  }, [captureMode, selectedClipId, visualLayers, designDims.width, designDims.height]);

  // Separate raster layers (video/image/generated) that need Canvas2D RGB blend parity
  const { rasterBlendLayers, useCanvas2DBlend } = useMemo(() => {
    if (useGeneralizedCompositing) {
      return { rasterBlendLayers: [] as RasterLayerSpec[], useCanvas2DBlend: false };
    }
    const raster: RasterLayerSpec[] = [];
    for (const layer of visualLayers) {
      const { clip, asset, sourceTimeSec, evaluated, transition, trackMuted } = layer;
      if (isClipGenerationActive(clip) || clip.overlay || clip.slot) continue;
      if (!asset) continue;
      if (asset.kind !== 'video' && asset.kind !== 'image' && asset.kind !== 'generated') continue;
      raster.push({
        clip,
        asset,
        src: getMediaStreamUrl(projectSlug, asset),
        sourceTimeSec,
        opacity: clamp(evaluated.opacity * transition.opacityMultiplier, 0, 1),
        blendMode: clip.blendMode,
        txPx: evaluated.position.x * stageScale,
        tyPx: evaluated.position.y * stageScale,
        scaleX: evaluated.scale.x,
        scaleY: evaluated.scale.y,
        rotationDeg: evaluated.rotation,
        playbackRate: (clip.playbackRate || 1) * shuttleRate,
        muted: captureMode || previewMuted || trackMuted || clip.muted,
        volume: evaluated.volume * previewVolume,
      });
    }
    const needsBlend =
      raster.length >= 2 ||
      raster.some((r) => Boolean(r.blendMode && r.blendMode !== 'normal') || Boolean(r.clip.blendRegion));
    return { rasterBlendLayers: raster, useCanvas2DBlend: needsBlend };
  }, [useGeneralizedCompositing, visualLayers, projectSlug, stageScale, shuttleRate, captureMode, previewMuted, previewVolume]);

  const rasterClipIds = useMemo(
    () => new Set(useCanvas2DBlend ? rasterBlendLayers.map((r) => r.clip.id) : []),
    [useCanvas2DBlend, rasterBlendLayers],
  );

    return {
    designDims,
    useGeneralizedCompositing,
    compositingLayers,
    useCanvas2DBlend,
    rasterBlendLayers,
    stageBg,
    isPlaying,
    captureMode,
    playheadSec,
    visualLayers,
    compositingClipIds,
    rasterClipIds,
    engines,
    studioConfig,
    generationThumbCache,
    projectSlug,
    activeProject,
    aspectRatio,
    shuttleRate,
    contentTheme,
    fps,
    allCaptionCues,
    activeCaptions,
    previewVolume,
    previewMuted,
    revealComputed,
    showSafeGuides,
    roughCutBusy,
    setRoughCutBusy,
    exportRoughCut,
    setMediaMenu,
    libraryItems,
    activeSafeZone,
    stageRootRef,
    isTransparentStage,
    stageDims,
    selectedMaskedLayer,
    hasActiveCaptionOverlayClip,
    captionMarginBottomPx,
    stageScale,
    captionBackCss,
    captionPrimaryCss,
    captionStyle,
    captionFontPx,
    captionOutlineCss,
    safeGuidePresetLabel,
    threadsGuidePreset,
    audioLayers,
    stageContainerRef,
    isEmptyProject,
    setViewportMode,
    totalDurationSec,
    setPlayheadSec,
    pause,
    stepFrames,
    togglePlay,
    setThreadsGuidePreset,
    setAspectRatio,
    toggleSafeGuides,
    togglePreviewMuted,
    mediaMenu,
    openInLibrary,
    showToast,
  };
}
