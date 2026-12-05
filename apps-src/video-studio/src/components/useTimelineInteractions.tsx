import React, { useCallback, useEffect, useMemo } from 'react';


import type { TimelineClip, TimelineTrack, TimelineTrackKind } from '../shared/schema';
import { computeMagneticSnap, getTimelineDurationSec, roundTime } from '../shared/timeline-ops';
import { LIBRARY_DRAG_MIME, type LibraryDragPayload } from '../features/library/LibraryView';


import {
  buildGenerationBoxDisplay,
  isClipGenerationActive,
  resolveClipReferences,
  resolveGenerationThumbUrl,
  type GenerationBoxDisplay,
  type ResolvedClipRefItem,
} from '../features/generation/generation-adapter';


import { getFirstSlotKey, resolveSlotAssetThumbUrl } from '../features/slots/SlotInspectorSection';
import {
  getCommentDisplayLabel,
  getCommentDisplayState,
  getCommentTimeRange,
  getCompatibleTrackKinds,
  truncateReplyBubble,
  useStudioStore,
} from '../state/studio-store';

import '../features/comments/comments.css';
import '../features/generation/generation.css';
import '../features/slots/slots.css';
import '../features/blends/blends.css';

import {
  ADJACENT_CUT_TOLERANCE_SEC,
  MIN_ZOOM_PX_PER_SEC,
  MAX_ZOOM_PX_PER_SEC,
  formatShotSlotTitleLine,
  formatCompactTakeBadge,
  formatTimelineSlotStatus,
  classifyTimelineGateChip,
} from './timeline-model';
import type { CutPointItem, TimelineGateChipInfo } from './timeline-model';

import { useTimelineBase } from './useTimelineBase';

export function useTimelineInteractions(base: ReturnType<typeof useTimelineBase>) {
  const {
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
  } = base;

  const visibleShotSlots = useMemo(() => {
    if (!activeProject) return [];
    const slug = activeProject.metadata.slug;
    const out: Array<{
      clip: TimelineClip;
      trackKind: TimelineTrackKind;
      x: number;
      y: number;
      w: number;
      h: number;
      titleLine: string;
      keyThumbUrl: string | null;
      statusInfo: { label: string; compactLabel: string; dotClass: string; progressPct: number | null };
      gateEntries: Array<{ key: string; chip: TimelineGateChipInfo }>;
      beatText: string | null;
      isReadyTake: boolean;
      isUnrenderedSocket: boolean;
      takeBadge: string | null;
      isHold: boolean;
    }> = [];

    for (const clip of visibleClips) {
      if (!clip.slot) continue;
      const lane = trackLayoutById.get(clip.trackId);
      if (!lane) continue;
      const x = clip.startSec * zoomPxPerSec - scrollLeft;
      const y = lane.y - scrollTop + 5;
      const w = Math.max(24, clip.durationSec * zoomPxPerSec);
      const h = lane.height - 10;
      if (y + h < rulerHeight || y > viewportSize.height) continue;

      const slot = clip.slot;
      const firstKey = getFirstSlotKey(slot);
      const keyThumbUrl = firstKey
        ? resolveSlotAssetThumbUrl(slug, firstKey.path, activeProject.mediaBin)
        : null;
      const statusInfo = formatTimelineSlotStatus(slot, clip);
      const gateEntries = Object.entries(slot.gateVerdicts ?? {}).map(([k, v]) => ({
        key: k,
        chip: classifyTimelineGateChip(v),
      }));
      const beatText =
        typeof slot.beatBar === 'number'
          ? `Bar ${slot.beatBar}`
          : typeof slot.beatSec === 'number'
            ? `${slot.beatSec.toFixed(1)}s`
            : null;
      const isHold = slot.status === 'hold';
      const selectedTake = slot.selectedTakeId
        ? (slot.takes ?? []).find((t) => t.id === slot.selectedTakeId) ?? null
        : null;
      const isReadyTake = Boolean(selectedTake);
      const isUnrenderedSocket = !isReadyTake;
      const takeBadge = selectedTake ? formatCompactTakeBadge(selectedTake) : null;

      out.push({
        clip,
        trackKind: lane.track.kind,
        x,
        y,
        w,
        h,
        titleLine: formatShotSlotTitleLine(slot.shotId, clip.name),
        keyThumbUrl,
        statusInfo,
        gateEntries,
        beatText,
        isReadyTake,
        isUnrenderedSocket,
        takeBadge,
        isHold,
      });
    }
    return out;
  }, [activeProject, visibleClips, trackLayoutById, zoomPxPerSec, scrollLeft, scrollTop, rulerHeight, viewportSize.height]);

  const clearSlotTriptychHover = useCallback(() => {
    if (slotHoverTimerRef.current) {
      clearTimeout(slotHoverTimerRef.current);
      slotHoverTimerRef.current = null;
    }
    setSlotTriptychHover(null);
  }, []);

  const scheduleSlotTriptychHover = useCallback(
    (clip: TimelineClip, clientX: number, clientY: number) => {
      if (slotHoverTimerRef.current) clearTimeout(slotHoverTimerRef.current);
      slotHoverTimerRef.current = setTimeout(() => {
        setSlotTriptychHover({ clip, clientX, clientY });
      }, 220);
    },
    [],
  );

  const openClipMediaContextMenu = useCallback(
    (clip: TimelineClip, clientX: number, clientY: number) => {
      const asset = clip.mediaId
        ? activeProject?.mediaBin.find((m) => m.id === clip.mediaId) ?? null
        : null;
      const libMatch = clip.mediaId
        ? libraryItems.find((i) => i.id === clip.mediaId) ?? null
        : null;
      const slotSelectedTake = clip.slot?.selectedTakeId
        ? (clip.slot.takes ?? []).find((t) => t.id === clip.slot?.selectedTakeId) ?? null
        : null;
      const relPath =
        libMatch?.relPath ??
        asset?.relPath ??
        slotSelectedTake?.path ??
        clip.slot?.guidePasses?.[0]?.path ??
        clip.overlay?.overlayDir ??
        null;
      const absPath = libMatch?.absPath ?? null;
      setClipContextMenu({
        clientX,
        clientY,
        target: {
          id: clip.id,
          name: clip.name,
          source: 'timeline',
          relPath,
          absPath,
          libraryDisplayPath: relPath,
          libraryItemId: libMatch?.id ?? asset?.id ?? null,
          appLink: clip.appLink ?? null,
        },
      });
    },
    [activeProject?.mediaBin, libraryItems],
  );

  const audioLane = useMemo(
    () => trackLayout.items.find((t) => t.track.kind === 'audio') ?? null,
    [trackLayout.items],
  );

  const snapSecToBeat = useCallback(
    (rawSec: number): number => {
      const clamped = Math.max(0, rawSec);
      if (beatTimesSec.length === 0) {
        return roundTime(Math.round(clamped * dropFps) / dropFps);
      }
      let best = beatTimesSec[0];
      let bestDist = Math.abs(clamped - best);
      for (const bt of beatTimesSec) {
        const d = Math.abs(clamped - bt);
        if (d < bestDist) {
          bestDist = d;
          best = bt;
        }
      }
      return best;
    },
    [beatTimesSec, dropFps],
  );

  const xToTime = useCallback(
    (stageX: number) => roundTime(Math.max(0, (stageX + scrollLeft) / zoomPxPerSec)),
    [scrollLeft, zoomPxPerSec],
  );

  const timeToViewportX = useCallback(
    (sec: number) => sec * zoomPxPerSec - scrollLeft,
    [scrollLeft, zoomPxPerSec],
  );

  const findTrackAtStageY = useCallback(
    (stageY: number): TimelineTrack | null => {
      const worldY = stageY + scrollTop;
      for (const item of trackLayout.items) {
        if (worldY >= item.y && worldY <= item.y + item.height) {
          return item.track;
        }
      }
      return null;
    },
    [scrollTop, trackLayout.items],
  );

  const scrubToPointer = useCallback(
    (stageX: number) => {
      setPlayheadSec(xToTime(stageX));
    },
    [setPlayheadSec, xToTime],
  );

  useEffect(() => {
    if (!isScrubbing) return;
    const handleUp = () => setIsScrubbing(false);
    window.addEventListener('pointerup', handleUp);
    window.addEventListener('pointercancel', handleUp);
    return () => {
      window.removeEventListener('pointerup', handleUp);
      window.removeEventListener('pointercancel', handleUp);
    };
  }, [isScrubbing]);

  // Comment-mode ruler / track range drag tracking on window
  useEffect(() => {
    if (!commentRangeDrag) return;

    const handleMove = (ev: PointerEvent) => {
      const vp = viewportRef.current;
      if (!vp) return;
      const rect = vp.getBoundingClientRect();
      const localX = Math.max(0, Math.min(rect.width, ev.clientX - rect.left));
      const curSec = xToTime(localX);
      const movedPx = Math.hypot(
        ev.clientX - commentRangeDrag.startClientX,
        ev.clientY - commentRangeDrag.startClientY,
      );
      setCommentRangeDrag((prev) =>
        prev
          ? {
              ...prev,
              curSec,
              movedPx: Math.max(prev.movedPx, movedPx),
            }
          : null,
      );
    };

    const handleUp = (ev: PointerEvent) => {
      const vp = viewportRef.current;
      const vpRect = vp?.getBoundingClientRect();
      const tIn = roundTime(Math.min(commentRangeDrag.startSec, commentRangeDrag.curSec));
      const tOut = roundTime(Math.max(commentRangeDrag.startSec, commentRangeDrag.curSec));
      const movedEnough = commentRangeDrag.movedPx >= 5 && tOut - tIn >= 0.05;

      if (movedEnough) {
        const existing = useStudioStore.getState().commentDraft;
        const lane = commentRangeDrag.trackId
          ? trackLayoutById.get(commentRangeDrag.trackId)
          : null;
        const leftPx = vpRect
          ? vpRect.left + Math.max(0, timeToViewportX(tIn))
          : ev.clientX;
        const rightPx = vpRect
          ? vpRect.left +
            Math.min(vpRect.width, Math.max(timeToViewportX(tIn) + 8, timeToViewportX(tOut)))
          : ev.clientX + 8;
        const topPx = vpRect
          ? vpRect.top + (lane ? Math.max(rulerHeight, lane.y - scrollTop) : 0)
          : ev.clientY;
        const bottomPx = vpRect
          ? vpRect.top +
            (lane ? Math.min(vpRect.height, lane.y - scrollTop + lane.height) : rulerHeight)
          : ev.clientY + rulerHeight;

        setPlayheadSec(tIn);
        setCommentDraft({
          tIn,
          tOut,
          trackId: commentRangeDrag.trackId,
          clipId: null,
          rect: existing?.rect ?? null,
          isPoint: existing?.isPoint ?? false,
          anchorClient: { x: rightPx, y: topPx },
          selectionClientRect: {
            left: leftPx,
            top: topPx,
            right: rightPx,
            bottom: bottomPx,
            width: Math.max(8, rightPx - leftPx),
            height: Math.max(16, bottomPx - topPx),
          },
          composerOpen: true,
        });
      } else {
        setPlayheadSec(commentRangeDrag.startSec);
      }
      setCommentRangeDrag(null);
    };

    const handleCancel = () => setCommentRangeDrag(null);
    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
    window.addEventListener('pointercancel', handleCancel);
    return () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
      window.removeEventListener('pointercancel', handleCancel);
    };
  }, [
    commentRangeDrag,
    xToTime,
    timeToViewportX,
    trackLayoutById,
    scrollTop,
    rulerHeight,
    setPlayheadSec,
    setCommentDraft,
  ]);

  const fitDurationSec = useMemo(() => {
    if (!timeline) return 4;
    return Math.max(
      activeProject?.metadata.durationSec ?? 0,
      getTimelineDurationSec(timeline),
      4,
    );
  }, [timeline, activeProject?.metadata.durationSec]);

  const handleFitTimeline = useCallback(() => {
    const vpWidth = viewportRef.current?.clientWidth || viewportSize.width;
    const rawZoom = (Math.max(120, vpWidth) - 48) / Math.max(4, fitDurationSec);
    const clampedZoom = Math.max(
      MIN_ZOOM_PX_PER_SEC,
      Math.min(MAX_ZOOM_PX_PER_SEC, Math.round(rawZoom)),
    );
    setZoomPxPerSec(clampedZoom);
    setScrollLeft(0);
  }, [viewportSize.width, fitDurationSec, setZoomPxPerSec]);

  useEffect(() => {
    const onFitRequest = () => handleFitTimeline();
    window.addEventListener('vs:timeline-fit', onFitRequest);
    return () => window.removeEventListener('vs:timeline-fit', onFitRequest);
  }, [handleFitTimeline]);

  // Wheel scroll / Ctrl+Wheel zoom
  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.15 : 0.87;
      setZoomPxPerSec(zoomPxPerSec * factor);
      return;
    }
    const maxScrollX = Math.max(0, contentWidthPx - viewportSize.width);
    const maxScrollY = Math.max(0, trackLayout.totalHeight - viewportSize.height);
    if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      const delta = Math.abs(e.deltaX) > 0 ? e.deltaX : e.deltaY;
      setScrollLeft((prev) => Math.max(0, Math.min(maxScrollX, prev + delta)));
    } else {
      setScrollTop((prev) => {
        const next = Math.max(0, Math.min(maxScrollY, prev + e.deltaY));
        if (headerListRef.current) headerListRef.current.scrollTop = next;
        return next;
      });
    }
  };

  // Compatible tracks for active Library drag, OS file drag, or COD-3385 host drag
  const isHostDragOverTimeline = Boolean(hostDragState?.active);
  const compatibleTrackKinds = useMemo<Set<TimelineTrackKind>>(() => {
    if (draggingLibraryItem) {
      return new Set(getCompatibleTrackKinds(draggingLibraryItem));
    }
    if (externalDragActive || osFileDragActive || isHostDragOverTimeline) {
      return new Set<TimelineTrackKind>(['video', 'scene3d', 'overlay', 'audio']);
    }
    return new Set<TimelineTrackKind>();
  }, [draggingLibraryItem, externalDragActive, osFileDragActive, isHostDragOverTimeline]);

  const isLibraryDragActive = Boolean(
    draggingLibraryItem || externalDragActive || osFileDragActive || isHostDragOverTimeline,
  );

  const isTrackCompatibleForDrop = useCallback(
    (track: TimelineTrack): boolean => {
      if (track.locked || track.kind === 'caption') return false;
      if (compatibleTrackKinds.size === 0) return false;
      return compatibleTrackKinds.has(track.kind);
    },
    [compatibleTrackKinds],
  );

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    const types = Array.from(e.dataTransfer.types ?? []);
    const isOsFiles = types.includes('Files');
    const isLibDrag =
      types.includes(LIBRARY_DRAG_MIME) ||
      types.includes('application/x-studio-media-id') ||
      Boolean(draggingLibraryItem);
    if (!isLibDrag && !isOsFiles) return;

    if (isOsFiles) {
      if (!osFileDragActive) setOsFileDragActive(true);
    } else if (!externalDragActive) {
      setExternalDragActive(true);
    }

    const rect = e.currentTarget.getBoundingClientRect();
    const localX = e.clientX - rect.left;
    const localY = e.clientY - rect.top;
    const rawSec = xToTime(localX);
    const snapped = timeline
      ? computeMagneticSnap(timeline, rawSec, draggingLibraryItem?.durationSec ?? 5, {
          playheadSec,
          enabled: true,
        }).snappedSec
      : rawSec;

    const hoveredTrack = findTrackAtStageY(localY);
    const compatible = Boolean(hoveredTrack && !hoveredTrack.locked && hoveredTrack.kind !== 'caption' && (isOsFiles || isTrackCompatibleForDrop(hoveredTrack)));

    e.preventDefault();
    e.dataTransfer.dropEffect = compatible ? 'copy' : 'none';

    setDropHover({
      trackId: hoveredTrack?.id ?? null,
      timeSec: roundTime(snapped),
      compatible,
    });
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const inside =
      e.clientX >= rect.left &&
      e.clientX <= rect.right &&
      e.clientY >= rect.top &&
      e.clientY <= rect.bottom;
    if (!inside) {
      setDropHover(null);
      setExternalDragActive(false);
      setOsFileDragActive(false);
    }
  };

  const handleDropAsset = (e: React.DragEvent<HTMLDivElement>) => {
    const rawJson = e.dataTransfer.getData(LIBRARY_DRAG_MIME);
    const fallbackId = e.dataTransfer.getData('application/x-studio-media-id');
    const droppedFiles = e.dataTransfer.files;

    // Handle direct OS file drop onto timeline lane
    if (!rawJson && !fallbackId && !draggingLibraryItem && droppedFiles && droppedFiles.length > 0 && activeProject) {
      e.preventDefault();
      setDropHover(null);
      setExternalDragActive(false);
      setOsFileDragActive(false);
      const rect = e.currentTarget.getBoundingClientRect();
      const localX = e.clientX - rect.left;
      const localY = e.clientY - rect.top;
      const rawSec = xToTime(localX);
      const snappedSec = timeline
        ? computeMagneticSnap(timeline, rawSec, 5, {
            playheadSec,
            enabled: true,
          }).snappedSec
        : rawSec;
      const hoveredTrack = findTrackAtStageY(localY);
      const targetTrack =
        hoveredTrack && !hoveredTrack.locked && hoveredTrack.kind !== 'caption'
          ? hoveredTrack
          : tracks.find((t) => !t.locked && (t.kind === 'video' || t.kind === 'audio' || t.kind === 'overlay')) ?? null;
      void uploadMediaFilesWithFeedback(
        droppedFiles,
        targetTrack ? { trackId: targetTrack.id, startSec: roundTime(snappedSec) } : undefined,
      );
      return;
    }

    let payload: LibraryDragPayload | null = null;
    if (rawJson) {
      try {
        payload = JSON.parse(rawJson) as LibraryDragPayload;
      } catch {
        payload = null;
      }
    }
    if (!payload && draggingLibraryItem) {
      payload = draggingLibraryItem;
    }
    if (!payload && fallbackId) {
      const libMatch = libraryItems.find((i) => i.id === fallbackId);
      if (libMatch) {
        payload = {
          id: libMatch.id,
          kind: libMatch.kind,
          name: libMatch.name,
          relPath: libMatch.relPath,
          durationSec: libMatch.durationSec,
          width: libMatch.width,
          height: libMatch.height,
          sceneId: libMatch.sceneId,
          role: libMatch.role,
          mimeType: libMatch.mimeType,
        };
      } else {
        const asset = activeProject?.mediaBin.find((m) => m.id === fallbackId);
        if (asset) {
          payload = {
            id: asset.id,
            kind: asset.kind === 'html_scene' ? 'scene' : asset.kind,
            name: asset.name,
            relPath: asset.relPath,
            durationSec: asset.durationSec,
            width: asset.width,
            height: asset.height,
            sceneId: asset.sceneId,
            mimeType: asset.mimeType,
          };
        }
      }
    }

    setDropHover(null);
    setExternalDragActive(false);
    setOsFileDragActive(false);
    setDraggingLibraryItem(null);

    if (!payload || !activeProject) return;
    e.preventDefault();

    const rect = e.currentTarget.getBoundingClientRect();
    const localX = e.clientX - rect.left;
    const localY = e.clientY - rect.top;
    const rawSec = xToTime(localX);
    const snappedSec = timeline
      ? computeMagneticSnap(timeline, rawSec, payload.durationSec ?? 5, {
          playheadSec,
          enabled: true,
        }).snappedSec
      : rawSec;

    const allowedKinds = new Set(getCompatibleTrackKinds(payload));
    const hoveredTrack = findTrackAtStageY(localY);
    const targetTrack =
      hoveredTrack && !hoveredTrack.locked && allowedKinds.has(hoveredTrack.kind)
        ? hoveredTrack
        : tracks.find((t) => !t.locked && allowedKinds.has(t.kind)) ?? null;

    if (!targetTrack) return;

    void dropLibraryItemToTimeline(payload, {
      trackId: targetTrack.id,
      startSec: roundTime(snappedSec),
    });
  };

  // Owner-only undo availability (never undoes agent ops)
  const canUndoOwnerOp = useMemo(
    () =>
      changeLog.some(
        (e) =>
          e.actor.kind === 'owner' &&
          !e.undoneAt &&
          !e.summary.startsWith('undo ') &&
          Array.isArray(e.inverseOps) &&
          e.inverseOps.length > 0,
      ),
    [changeLog],
  );

  const maxScrollX = Math.max(0, contentWidthPx - viewportSize.width);
  const playheadViewportX = timeToViewportX(playheadSec);

  // Adjacent cuts on same track (for 12px hover handle + active transition diamond; virtualized)
  const visibleCutPoints = useMemo<CutPointItem[]>(() => {
    const byTrack = new Map<string, TimelineClip[]>();
    for (const clip of visibleClips) {
      if (isClipGenerationActive(clip)) continue;
      const list = byTrack.get(clip.trackId) ?? [];
      list.push(clip);
      byTrack.set(clip.trackId, list);
    }

    const cuts: CutPointItem[] = [];
    for (const [trackId, trackClips] of byTrack.entries()) {
      const lane = trackLayoutById.get(trackId);
      if (!lane || lane.track.kind === 'caption') continue;
      const sorted = [...trackClips].sort((a, b) => a.startSec - b.startSec);
      for (let i = 0; i < sorted.length - 1; i += 1) {
        const left = sorted[i];
        const right = sorted[i + 1];
        const leftEnd = left.startSec + left.durationSec;
        if (Math.abs(right.startSec - leftEnd) > ADJACENT_CUT_TOLERANCE_SEC) continue;

        const vx = timeToViewportX(right.startSec);
        const vy = lane.y - scrollTop + lane.height / 2;
        if (
          vx < 4 ||
          vx > viewportSize.width - 4 ||
          vy < rulerHeight + 4 ||
          vy > viewportSize.height - 4
        ) {
          continue;
        }

        const tr = right.transitionIn ?? null;
        cuts.push({
          id: `${left.id}__${right.id}`,
          trackId,
          trackKind: lane.track.kind,
          leftClip: left,
          rightClip: right,
          timeSec: right.startSec,
          vx,
          vy,
          transition: tr && tr.durationSec > 0 ? tr : null,
        });
      }
    }
    return cuts;
  }, [visibleClips, trackLayoutById, timeToViewportX, scrollTop, rulerHeight, viewportSize.width, viewportSize.height]);

  const openReadOnlyCutPopover = useCallback(
    (cut: CutPointItem, anchorRect: { left: number; top: number; bottom: number; width: number }) => {
      const vw = typeof window !== 'undefined' ? window.innerWidth : 1440;
      const vh = typeof window !== 'undefined' ? window.innerHeight : 900;
      const popW = 240;
      const popH = 160;
      const left = Math.max(12, Math.min(vw - popW - 12, anchorRect.left + anchorRect.width / 2 - popW / 2));
      const top =
        anchorRect.top - popH - 8 >= 12
          ? anchorRect.top - popH - 8
          : Math.min(vh - popH - 12, anchorRect.bottom + 8);
      const existing = cut.transition;
      const shortLabel = (c: TimelineClip) =>
        c.slot?.shotId || c.name.match(/^(S\d{2,3})\b/i)?.[1]?.toUpperCase() || c.name;
      const leftShort = shortLabel(cut.leftClip);
      const rightShort = shortLabel(cut.rightClip);
      setOpenCutPopover({
        rightClipId: cut.rightClip.id,
        leftClipName: cut.leftClip.name,
        rightClipName: cut.rightClip.name,
        leftShort,
        rightShort,
        clientX: Math.round(left),
        clientY: Math.round(top),
        type: existing?.type ?? 'none',
        durationSec: existing ? Math.max(0.2, Math.min(2.0, Number(existing.durationSec.toFixed(1)))) : 0.5,
        direction: existing?.direction ?? 'left',
      });
    },
    [],
  );

  const handleOpenCutPopover = (
    cut: CutPointItem,
    e: React.MouseEvent<HTMLButtonElement>,
  ) => {
    e.stopPropagation();
    openReadOnlyCutPopover(cut, e.currentTarget.getBoundingClientRect());
  };

  // Allow Inspector "Transition in / out" rows to open the exact same read-only cut popover
  useEffect(() => {
    const onExternalOpen = (ev: Event) => {
      const detail = (ev as CustomEvent<{ leftClipId?: string; rightClipId?: string }>).detail;
      if (!detail?.rightClipId) return;
      const cut = visibleCutPoints.find(
        (c) =>
          c.rightClip.id === detail.rightClipId &&
          (!detail.leftClipId || c.leftClip.id === detail.leftClipId),
      );
      if (cut) {
        const stageEl = viewportRef.current;
        const sr = stageEl?.getBoundingClientRect();
        const ax = (sr?.left ?? 400) + cut.vx;
        const ay = (sr?.top ?? 520) + cut.vy;
        openReadOnlyCutPopover(cut, { left: ax, top: ay - 14, bottom: ay + 14, width: 18 });
        return;
      }
      const rightClip = activeProject?.timeline.clips.find((c) => c.id === detail.rightClipId);
      const leftClip = detail.leftClipId
        ? activeProject?.timeline.clips.find((c) => c.id === detail.leftClipId)
        : null;
      if (rightClip) {
        askAboutTransition(
          rightClip.id,
          leftClip?.slot?.shotId || leftClip?.name || 'Start',
          rightClip.slot?.shotId || rightClip.name,
        );
      }
    };
    window.addEventListener('vs:open-cut-transition', onExternalOpen);
    return () => window.removeEventListener('vs:open-cut-transition', onExternalOpen);
  }, [visibleCutPoints, openReadOnlyCutPopover, activeProject, askAboutTransition]);

  // Active 12% accent comment selection band
  const activeCommentBand = useMemo(() => {
    if (commentRangeDrag && commentRangeDrag.movedPx >= 5) {
      const tIn = Math.min(commentRangeDrag.startSec, commentRangeDrag.curSec);
      const tOut = Math.max(commentRangeDrag.startSec, commentRangeDrag.curSec);
      return { tIn, tOut, trackId: commentRangeDrag.trackId };
    }
    if (
      commentDraft &&
      (commentDraft.tOut - commentDraft.tIn > 0.02 || commentDraft.clipId || commentDraft.trackId)
    ) {
      return {
        tIn: commentDraft.tIn,
        tOut: Math.max(commentDraft.tIn, commentDraft.tOut),
        trackId: commentDraft.trackId ?? null,
      };
    }
    return null;
  }, [commentRangeDrag, commentDraft]);

  // Hovered ruler/frame comment 8% accent range band
  const hoveredCommentBand = useMemo(() => {
    const targetId = hoveredCommentId ?? openThreadCommentId;
    if (!targetId) return null;
    const comment = comments.find((c) => c.id === targetId);
    if (!comment || comment.status === 'resolved') return null;
    const range = getCommentTimeRange(comment, commentMetaById[comment.id], clips);
    return {
      tIn: range.tIn,
      tOut: range.tOut,
      trackId: range.trackId ?? null,
    };
  }, [hoveredCommentId, openThreadCommentId, comments, commentMetaById, clips]);

  // Visible Live Generation Boxes (active non-done boxes + 240ms completing crossfade)
  const visibleGenerationBoxes = useMemo(() => {
    if (!activeProject) return [];
    const renderNodes = studioConfig?.renderNodes ?? [];
    const slug = activeProject.metadata.slug;
    const out: Array<{
      clip: TimelineClip;
      trackKind: TimelineTrackKind;
      x: number;
      y: number;
      w: number;
      h: number;
      display: GenerationBoxDisplay;
      liveThumbUrl: string | null;
      isCompleting: boolean;
    }> = [];

    for (const clip of visibleClips) {
      if (clip.slot) continue;
      const isCompleting = Boolean(completingGenerationClips[clip.id]);
      if (!isClipGenerationActive(clip) && !isCompleting) continue;
      const lane = trackLayoutById.get(clip.trackId);
      if (!lane) continue;
      const display = buildGenerationBoxDisplay(clip, engines, renderNodes);
      if (!display) continue;

      const x = timeToViewportX(clip.startSec);
      const y = lane.y - scrollTop + 5;
      const w = Math.max(18, clip.durationSec * zoomPxPerSec);
      const h = lane.height - 10;
      if (y + h < rulerHeight || y > viewportSize.height) continue;

      const cachedThumb = generationThumbCache[clip.id]?.url ?? null;
      const resolvedThumb =
        cachedThumb ?? resolveGenerationThumbUrl(slug, clip, activeProject.mediaBin);

      out.push({
        clip,
        trackKind: lane.track.kind,
        x,
        y,
        w,
        h,
        display,
        liveThumbUrl: display.canShowLiveThumb ? resolvedThumb : null,
        isCompleting,
      });
    }
    return out;
  }, [
    activeProject,
    visibleClips,
    completingGenerationClips,
    trackLayoutById,
    engines,
    studioConfig?.renderNodes,
    timeToViewportX,
    scrollTop,
    rulerHeight,
    zoomPxPerSec,
    viewportSize.height,
    generationThumbCache,
  ]);

  // Range-only refs as 6px square markers on Timeline ruler
  const rulerRangeRefMarkers = useMemo(() => {
    if (!activeProject) return [];
    const slug = activeProject.metadata.slug;
    const frameIndexing =
      activeProject.metadata.frameIndexing ?? studioConfig?.project ?? null;
    const markers: Array<{ item: ResolvedClipRefItem; vx: number; clipId: string }> = [];
    const seen = new Set<string>();
    for (const clip of clips) {
      const rawRefs = [...(clip.refs ?? []), ...(clip.generation?.refs ?? [])];
      if (rawRefs.length === 0) continue;
      const resolved = resolveClipReferences({
        projectSlug: slug,
        clip,
        refs: rawRefs,
        mediaBin: activeProject.mediaBin,
        frameIndexing,
        lintIssues,
      });
      for (const item of resolved) {
        if (!item.isRangeOnly || item.rangeTIn === undefined) continue;
        if (seen.has(item.ref.id)) continue;
        seen.add(item.ref.id);
        const vx = timeToViewportX(item.rangeTIn);
        if (vx < -12 || vx > viewportSize.width + 12) continue;
        markers.push({ item, vx, clipId: clip.id });
      }
    }
    return markers;
  }, [
    activeProject,
    clips,
    studioConfig?.project,
    lintIssues,
    timeToViewportX,
    viewportSize.width,
  ]);

  // Visible 6px ruler pins (hidden for Resolved comments)
  const rulerCommentPins = useMemo(() => {
    const items: Array<{
      id: string;
      vx: number;
      displayState: ReturnType<typeof getCommentDisplayState>;
      label: string;
    }> = [];
    for (const comment of comments) {
      if (comment.status === 'resolved') continue;
      const range = getCommentTimeRange(comment, commentMetaById[comment.id], clips);
      const vx = timeToViewportX(range.tIn);
      if (vx < -12 || vx > viewportSize.width + 12) continue;
      const displayState = getCommentDisplayState(comment, sentCommentIds);
      items.push({
        id: comment.id,
        vx,
        displayState,
        label: `Comment (${getCommentDisplayLabel(displayState)}): ${truncateReplyBubble(comment.text, 80)}`,
      });
    }
    return items;
  }, [
    comments,
    commentMetaById,
    clips,
    timeToViewportX,
    viewportSize.width,
    sentCommentIds,
  ]);

    return {
    canUndoOwnerOp, undoOwnerOp, playheadSec, fps, musicLockIndicator,
    setZoomPxPerSec, zoomPxPerSec, handleFitTimeline, rulerHeight, tracks,
    hasRulerEffectBand, hasEffectOrBlendRegions, headerListRef, trackLayout, palette,
    isLibraryDragActive, isTrackCompatibleForDrop, dropHover, trackHasCurvesSet, showOpacityCurvesByTrack,
    toggleTrackCurves, toggleTrackVisible, toggleTrackMute, askAboutTrackLock, viewportRef,
    commentMode, handleWheel, handleDragOver, handleDragLeave, handleDropAsset,
    stageRef, viewportSize, xToTime, setCommentRangeDrag, findTrackAtStageY,
    setIsScrubbing, scrubToPointer, setSelectedClipId, isScrubbing, scrollTop,
    visibleTicks, timeToViewportX, audioLane, visibleBeatTicks, visibleEffectRegions,
    selectedEffectRegionId, crossTrackOverlaps, effectRegionIdSet, selectedBlendRegionId, captionLane,
    activeCaptionCues, setPlayheadSec, visibleClips, selectedClipId, trackLayoutById,
    mediaWaveforms, studioConfig, recentChangedClipIds, fadeNowMs, scheduleShotHover,
    clearShotHover, openClipMediaContextMenu, openLinkedAudioClip, setCommentDraft, hoveredCommentBand,
    activeCommentBand, draggingLibraryItem, visibleBeatMarkers, visibleBarSecSet, barRulerLayout,
    visibleBarMarkers, playheadViewportX, hoveredClipId, setHoveredClipId, visibleShotSlots,
    scheduleSlotTriptychHover, clearSlotTriptychHover, rulerEffectChips, setSelectedEffectRegionId, setSelectedBlendRegionId,
    effectiveDropFrame, dropFps, dropPillLeft, askAboutDropMarker, visibleGenerationBoxes,
    setGenContextMenu, visibleCutPoints, openCutPopover, handleOpenCutPopover, rulerRangeRefMarkers,
    setActiveRangeRef, rulerCommentPins, hoveredCommentId, selectedCommentId, openThreadCommentId,
    setHoveredCommentId, jumpToComment, setOpenThreadCommentId, genContextMenu, genMenuRef,
    cancelGenerationBox, shotHoverCard, slotTriptychHover, activeProject, clipContextMenu,
    setClipContextMenu, openInLibrary, showToast, activeRangeRef, cutPopoverRef,
    setOpenCutPopover, askAboutTransition, maxScrollX, scrollLeft, setScrollLeft,
  };
}
