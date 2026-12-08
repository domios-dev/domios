import React from 'react';
import type Konva from 'konva';
import { Stage as KonvaStage } from 'react-konva';
import type { KonvaEventObject } from 'konva/lib/Node';
import {
  IconActivity,
  IconArrowBackUp,
  IconEye,
  IconEyeOff,
  IconLock,
  IconLockOpen,
  IconMessagePlus,
  IconPlayerStop,
  IconVolume,
  IconVolumeOff,
  IconX,
  IconZoomIn,
  IconZoomOut,
} from '@tabler/icons-react';
import type { TimelineClip } from '../shared/schema';


import { MediaContextMenu } from '../features/library/MediaContextMenu';

import { isClipGenerationActive } from '../features/generation/generation-adapter';
import { RefPreviewPopover } from '../features/generation/RefPreviewPopover';
import { SlotHoverTriptych } from '../features/slots/SlotHoverTriptych';

import { useStudioStore } from '../state/studio-store';
import { getCommentDotClass } from '../features/comments/CommentOverlay';
import '../features/comments/comments.css';
import '../features/generation/generation.css';
import '../features/slots/slots.css';
import '../features/blends/blends.css';

import {
  RULER_HEIGHT,
  EFFECT_RULER_BAND_HEIGHT,
  TRACK_HEADER_WIDTH,
  MIN_ZOOM_PX_PER_SEC,
  MAX_ZOOM_PX_PER_SEC,
  CUT_TRANSITION_CHOICES,
  CUT_DIRECTIONS,
  formatTimecode,
  getTrackKindLabel,
  getTrackIcon,
  isVisualBlendTrackKind,
} from './timeline-model';


import { useTimelineBase } from './useTimelineBase';
import { useTimelineInteractions } from './useTimelineInteractions';

import { renderTimelineRulerLayer } from './timeline-ruler-layer';
import { renderTimelineTrackLayer } from './timeline-track-layer';
import { renderTimelineMarkerLayer } from './timeline-marker-layer';
import { renderTimelineGenerationOverlay, renderTimelineSlotOverlay, renderTimelineCommentOverlay } from './timeline-overlays';

export const TimelinePanel: React.FC = () => {
  const base = useTimelineBase();
  const scope = useTimelineInteractions(base);
  const {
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
  } = scope;

  return (
    <section
      tabIndex={0}
      data-agent-id="timeline"
      className="vs-panel vs-timeline-focusable flex h-full flex-col overflow-hidden select-none"
      aria-label="Multi-track timeline"
    >
      {/* Top Timeline Toolbar (Read-Only: Split / Delete / Snap / Ripple removed) */}
      <div
        data-agent-id="timeline-toolbar"
        className="flex flex-wrap items-center justify-between gap-2 px-3 py-1"
        style={{
          borderBottom: '1px solid var(--vs-border-subtle)',
          background: 'var(--vs-titlebar-bg)',
        }}
      >
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            className="vs-btn vs-btn-ghost vs-btn-icon"
            disabled={!canUndoOwnerOp}
            data-testid="timeline-owner-undo"
            aria-label="Undo your last edit (Ctrl/Cmd+Z)"
            title="Undo your last edit (Ctrl/Cmd+Z)"
            onClick={() => void undoOwnerOp()}
          >
            <IconArrowBackUp size={14} stroke={1.75} />
          </button>
          <span
            className="vs-mono rounded px-2 py-0.5 text-[12px]"
            style={{
              background: 'var(--vs-bg)',
              border: '1px solid var(--vs-border-subtle)',
            }}
          >
            {formatTimecode(playheadSec, fps)}
          </span>
          <span
            className="vs-status pl-2 text-[11px]"
            data-testid="timeline-music-lock-status"
            data-music-lock-state={musicLockIndicator.state}
          >
            <span
              className={`vs-status-dot ${musicLockIndicator.dotClass}`}
              aria-hidden="true"
            />
            <span className="vs-muted">{musicLockIndicator.label}</span>
          </span>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            className="vs-btn vs-btn-ghost vs-btn-icon"
            aria-label="Zoom out timeline"
            title="Zoom out"
            onClick={() => setZoomPxPerSec(zoomPxPerSec / 1.25)}
          >
            <IconZoomOut size={14} stroke={1.75} />
          </button>
          <input
            type="range"
            min={MIN_ZOOM_PX_PER_SEC}
            max={MAX_ZOOM_PX_PER_SEC}
            step={5}
            value={zoomPxPerSec}
            aria-label="Timeline zoom"
            className="w-20 cursor-pointer"
            onChange={(e) => setZoomPxPerSec(Number(e.target.value))}
          />
          <button
            type="button"
            className="vs-btn vs-btn-ghost vs-btn-icon"
            aria-label="Zoom in timeline"
            title="Zoom in"
            onClick={() => setZoomPxPerSec(zoomPxPerSec * 1.25)}
          >
            <IconZoomIn size={14} stroke={1.75} />
          </button>
          <button
            type="button"
            data-testid="timeline-zoom-fit"
            className="vs-btn vs-btn-ghost"
            style={{ height: '24px', padding: '0 8px', fontSize: '11px' }}
            aria-label="Fit timeline to view (Shift+Z)"
            title="Fit timeline to view (Shift+Z)"
            onClick={handleFitTimeline}
          >
            Fit
          </button>
        </div>
      </div>

      {/* Main Split: Track Headers (left) + Konva 60fps Canvas Stage (right) */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Track Header Column */}
        <div
          data-agent-id="timeline-tracks"
          className="flex shrink-0 flex-col overflow-hidden"
          style={{
            width: `${TRACK_HEADER_WIDTH}px`,
            borderRight: '1px solid var(--vs-border-subtle)',
            background: 'var(--vs-bg)',
          }}
        >
          {/* Ruler corner */}
          <div
            className="vs-muted flex shrink-0 flex-col justify-between text-[11px] font-medium"
            style={{
              height: `${rulerHeight}px`,
              borderBottom: '1px solid var(--vs-border-subtle)',
              background: 'var(--vs-timeline-ruler-bg)',
            }}
          >
            <div
              className="flex items-center justify-between px-2.5"
              style={{ height: `${RULER_HEIGHT}px` }}
            >
              <span>Tracks ({tracks.length})</span>
              <span className="vs-mono">{fps} fps</span>
            </div>
            {hasRulerEffectBand && (
              <div
                className="flex items-center px-2.5 text-[11px]"
                style={{
                  height: `${EFFECT_RULER_BAND_HEIGHT}px`,
                  borderTop: '1px solid var(--vs-border-subtle)',
                }}
              >
                <span>{hasEffectOrBlendRegions ? 'Effects' : 'Markers'}</span>
              </div>
            )}
          </div>

          {/* Synchronized Track List */}
          <div ref={headerListRef} className="flex-1 overflow-hidden">
            {trackLayout.items.map(({ track, height }) => {
              const colors = palette.tracks[track.kind];
              const compatible = isLibraryDragActive && isTrackCompatibleForDrop(track);
              const isOver = compatible && dropHover?.trackId === track.id;
              const dropState = isOver ? 'over' : compatible ? 'ready' : undefined;

              return (
                <div
                  key={track.id}
                  data-track-id={track.id}
                  data-agent-id={`track:${track.id}`}
                  data-track-kind={track.kind}
                  data-track-drop-state={dropState}
                  className="vs-track-header-row flex items-center justify-between gap-1 px-2"
                  style={{
                    height: `${height}px`,
                    borderBottom: '1px solid var(--vs-border-subtle)',
                    borderLeft: `3px solid ${isOver ? 'var(--vs-accent)' : colors.stroke}`,
                    opacity: track.visible ? 1 : 0.55,
                  }}
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span style={{ color: colors.stroke }}>
                      {getTrackIcon(track.kind)}
                    </span>
                    <div className="min-w-0">
                      <div className="truncate text-[12px] font-medium" title={track.name}>
                        {track.name}
                      </div>
                      <div className="vs-muted text-[11px]">
                        {getTrackKindLabel(track.kind)}
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    {isVisualBlendTrackKind(track.kind) &&
                      (trackHasCurvesSet.has(track.id) ||
                        Boolean(showOpacityCurvesByTrack[track.id])) && (
                        <button
                          type="button"
                          data-testid={`track-curves-toggle-${track.id}`}
                          className={`vs-curves-btn${showOpacityCurvesByTrack[track.id] ? ' is-active' : ''}`}
                          aria-pressed={Boolean(showOpacityCurvesByTrack[track.id])}
                          aria-label={`Toggle opacity curves for ${track.name}`}
                          title="Opacity curves"
                          onClick={() => toggleTrackCurves(track.id)}
                        >
                          <IconActivity size={14} stroke={1.75} />
                        </button>
                      )}
                    <button
                      type="button"
                      className="vs-btn vs-btn-ghost vs-btn-icon"
                      style={{
                        height: '24px',
                        width: '24px',
                        minWidth: '24px',
                        color: track.visible ? 'inherit' : 'var(--vs-warning)',
                      }}
                      aria-pressed={!track.visible}
                      aria-label={track.visible ? `Hide ${track.name}` : `Show ${track.name}`}
                      title={track.visible ? `Hide ${track.name}` : `Show ${track.name}`}
                      onClick={() => toggleTrackVisible(track.id)}
                    >
                      {track.visible ? (
                        <IconEye size={14} stroke={1.75} />
                      ) : (
                        <IconEyeOff size={14} stroke={1.75} />
                      )}
                    </button>
                    <button
                      type="button"
                      className="vs-btn vs-btn-ghost vs-btn-icon"
                      style={{
                        height: '24px',
                        width: '24px',
                        minWidth: '24px',
                        color: track.muted ? 'var(--vs-danger)' : 'inherit',
                      }}
                      aria-pressed={track.muted}
                      aria-label={track.muted ? `Unmute ${track.name}` : `Mute ${track.name}`}
                      title={track.muted ? `Unmute ${track.name}` : `Mute ${track.name}`}
                      onClick={() => toggleTrackMute(track.id)}
                    >
                      {track.muted ? (
                        <IconVolumeOff size={14} stroke={1.75} />
                      ) : (
                        <IconVolume size={14} stroke={1.75} />
                      )}
                    </button>
                    <button
                      type="button"
                      className="vs-btn vs-btn-ghost vs-btn-icon"
                      style={{
                        height: '24px',
                        width: '24px',
                        minWidth: '24px',
                        color: track.locked ? 'var(--vs-accent)' : 'inherit',
                      }}
                      aria-pressed={track.locked}
                      aria-label={
                        track.locked
                          ? `Unlock ${track.name}: allow agent changes`
                          : `Lock ${track.name}: the agent won't change it`
                      }
                      title={
                        track.locked
                          ? `Unlock ${track.name}: allow agent changes`
                          : `Lock ${track.name}: the agent won't change it`
                      }
                      onClick={() => askAboutTrackLock(track.id, track.name, track.locked)}
                    >
                      {track.locked ? (
                        <IconLock size={14} stroke={1.75} />
                      ) : (
                        <IconLockOpen size={14} stroke={1.75} />
                      )}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Konva Canvas Stage Container */}
        <div
          ref={viewportRef}
          data-testid="timeline-stage-viewport"
          data-agent-id="timeline-stage"
          data-drop-active={isLibraryDragActive ? 'true' : undefined}
          data-drop-track-id={dropHover?.compatible ? dropHover.trackId ?? undefined : undefined}
          data-curves-active={
            Object.values(showOpacityCurvesByTrack).some(Boolean) ? 'true' : 'false'
          }
          className="relative min-w-0 flex-1 overflow-hidden"
          style={{
            background: palette.bg,
            cursor: commentMode ? 'crosshair' : undefined,
          }}
          onWheel={handleWheel}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDropAsset}
        >
          <KonvaStage
            ref={stageRef}
            width={viewportSize.width}
            height={viewportSize.height}
            onMouseDown={(e: KonvaEventObject<MouseEvent>) => {
              const stage = e.target.getStage();
              const pos = stage?.getPointerPosition();
              if (!pos) return;

              if (commentMode) {
                if (pos.y <= rulerHeight) {
                  const startSec = xToTime(pos.x);
                  setCommentRangeDrag({
                    startSec,
                    curSec: startSec,
                    trackId: null,
                    startClientX: e.evt.clientX,
                    startClientY: e.evt.clientY,
                    movedPx: 0,
                  });
                  return;
                }
                if (e.target === stage || e.target.name() === 'lane-bg') {
                  const startSec = xToTime(pos.x);
                  const laneTrack = findTrackAtStageY(pos.y);
                  setCommentRangeDrag({
                    startSec,
                    curSec: startSec,
                    trackId: laneTrack?.id ?? null,
                    startClientX: e.evt.clientX,
                    startClientY: e.evt.clientY,
                    movedPx: 0,
                  });
                  return;
                }
              }

              // Clicking on ruler or empty background starts playhead scrub
              if (pos.y <= rulerHeight || e.target === stage || e.target.name() === 'lane-bg') {
                setIsScrubbing(true);
                scrubToPointer(pos.x);
                if (e.target.name() === 'lane-bg') {
                  setSelectedClipId(null);
                }
              }
            }}
            onMouseMove={(e: KonvaEventObject<MouseEvent>) => {
              if (!isScrubbing) return;
              const pos = e.target.getStage()?.getPointerPosition();
              if (pos) scrubToPointer(pos.x);
            }}
            onMouseUp={() => {
              if (isScrubbing) setIsScrubbing(false);
            }}
          >
            {/* Layer 1: Track Lanes, Library Drop Highlights (ready/over) & Gridlines */}
            {renderTimelineRulerLayer(scope)}

            {/* Layer 2: Read-Only Virtualized Clips, Waveforms, Transitions & 1.2s Ops Fade */}
            {renderTimelineTrackLayer(scope)}

            {/* Layer 3: Comment Range Bands, Time Ruler, Library Drop Line & Playhead */}
            {renderTimelineMarkerLayer(scope)}
          </KonvaStage>

          {/* Library Drag-Over Ghost Timecode Chip */}
          {dropHover && dropHover.compatible && dropHover.trackId && (() => {
            const lane = trackLayoutById.get(dropHover.trackId);
            if (!lane) return null;
            const dx = Math.max(36, Math.min(viewportSize.width - 36, timeToViewportX(dropHover.timeSec)));
            const dy = Math.max(rulerHeight + 2, lane.y - scrollTop + 2);
            return (
              <div
                data-testid="timeline-drop-ghost-timecode"
                className="vs-drop-ghost-chip"
                style={{ left: `${dx}px`, top: `${dy}px` }}
              >
                {formatTimecode(dropHover.timeSec, fps)}
              </div>
            );
          })()}

          {/* Accessible Synchronized Clip & Overlay DOM Layer (COD-3387 data-agent-id + right-click / "⋯" menu) */}
          {visibleClips.some((c) => !c.slot && !isClipGenerationActive(c)) && (
            renderTimelineGenerationOverlay(scope)
          )}

          {/* Generalized Shot Slots Layer (hatched unrendered sockets vs track-hued rendered takes + compact take badge) */}
          {visibleShotSlots.length > 0 && (
            renderTimelineSlotOverlay(scope)
          )}

          {/* Ruler-Band Auto-Width Effect & Blend Region Chips (above top lane, never truncated, never overlapping clips) */}
          {hasRulerEffectBand && rulerEffectChips.length > 0 && !commentMode && (
            <div
              className="vs-effect-ruler-band"
              style={{
                top: `${RULER_HEIGHT}px`,
                height: `${EFFECT_RULER_BAND_HEIGHT}px`,
              }}
              aria-label="Between-tracks effect regions"
            >
              {rulerEffectChips.map((chip) => (
                <button
                  key={chip.id}
                  type="button"
                  data-testid={chip.testId}
                  data-agent-id={`effect:${chip.id}`}
                  data-effect-kind={chip.effectKind}
                  data-has-blend-region={chip.kind === 'blend' ? 'true' : undefined}
                  data-selected={chip.isSelected ? 'true' : 'false'}
                  className={`vs-effect-ruler-chip${chip.isSelected ? ' is-selected' : ''}`}
                  style={{ left: `${chip.chipLeft}px` }}
                  title={chip.label}
                  aria-label={chip.ariaLabel}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (chip.kind === 'effect') {
                      setSelectedEffectRegionId(chip.id);
                    } else {
                      setSelectedBlendRegionId(chip.id);
                    }
                  }}
                >
                  {chip.label}
                </button>
              ))}
            </div>
          )}

          {/* Inter-Lane Gap Seam Hit Targets for Effect & Blend Regions (strictly in 8px lane gaps, never over clip text) */}
          {(visibleEffectRegions.length > 0 || crossTrackOverlaps.some((o) => Boolean(o.region))) &&
            !commentMode && (
              <div className="vs-blend-brackets-layer" aria-hidden="true">
                {visibleEffectRegions.map((item) => {
                  const left = Math.max(0, item.bx);
                  const right = Math.min(viewportSize.width, item.bx + item.bw);
                  const width = Math.max(4, right - left);
                  return item.gapSeams.map((seamY, idx) =>
                    seamY >= rulerHeight && seamY <= viewportSize.height ? (
                      <button
                        key={`fx-hit-${item.region.id}-${idx}`}
                        type="button"
                        tabIndex={-1}
                        className="vs-effect-seam-hit"
                        aria-label={item.label || 'Inspect effect region'}
                        style={{
                          left: `${left}px`,
                          top: `${seamY - 4}px`,
                          width: `${width}px`,
                        }}
                        title={item.label}
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedEffectRegionId(item.region.id);
                        }}
                      />
                    ) : null,
                  );
                })}
                {crossTrackOverlaps.map((ov) => {
                  if (!ov.region || effectRegionIdSet.has(ov.region.id)) return null;
                  const left = Math.max(0, ov.bx);
                  const right = Math.min(viewportSize.width, ov.bx + ov.bw);
                  const width = Math.max(4, right - left);
                  return ov.gapSeams.map((seamY, idx) =>
                    seamY >= rulerHeight && seamY <= viewportSize.height ? (
                      <button
                        key={`ov-hit-${ov.id}-${idx}`}
                        type="button"
                        tabIndex={-1}
                        className="vs-effect-seam-hit"
                        aria-label={ov.label || 'Inspect cross-track blend'}
                        style={{
                          left: `${left}px`,
                          top: `${seamY - 4}px`,
                          width: `${width}px`,
                        }}
                        title={ov.label || 'Cross-track blend'}
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedBlendRegionId(ov.region!.id);
                        }}
                      />
                    ) : null,
                  );
                })}
              </div>
            )}

          {/* Beat-Snapped Draggable Music Drop Marker (tucked cleanly onto the Effects row, never covering Bar 2 or effect chips) */}
          {audioLane && effectiveDropFrame !== null && !commentMode && (() => {
            const dropSec = effectiveDropFrame / Math.max(1, dropFps);
            const vx = timeToViewportX(dropSec);
            if (vx < -24 || vx > viewportSize.width + 24) return null;
            const pillLeft =
              dropPillLeft !== null
                ? dropPillLeft
                : Math.max(4, Math.min(Math.max(4, viewportSize.width - 88), vx - 40));
            const audioTop = Math.max(rulerHeight, audioLane.y - scrollTop);
            const audioBottom = Math.min(viewportSize.height, audioLane.y - scrollTop + audioLane.height);
            const audioStemH = Math.max(0, audioBottom - audioTop);
            const guideTop = rulerHeight;
            const guideH = Math.max(0, audioTop - guideTop);
            const leaderLeft = Math.min(vx, pillLeft + 4);
            const leaderWidth = Math.max(0, Math.abs(pillLeft + 4 - vx));
            return (
              <div className="vs-drop-marker-layer" aria-label="Music drop marker">
                {leaderWidth > 6 && (
                  <span
                    aria-hidden="true"
                    style={{
                      position: 'absolute',
                      left: `${leaderLeft}px`,
                      top: `${rulerHeight - 1}px`,
                      width: `${leaderWidth}px`,
                      height: '1px',
                      background: 'var(--ct-accent, var(--vs-accent))',
                      opacity: 0.45,
                      pointerEvents: 'none',
                    }}
                  />
                )}
                {guideH > 0 && (
                  <span
                    aria-hidden="true"
                    style={{
                      position: 'absolute',
                      left: `${vx}px`,
                      top: `${guideTop}px`,
                      width: '1px',
                      height: `${guideH}px`,
                      borderLeft: '1px dashed var(--ct-accent, var(--vs-accent))',
                      opacity: 0.3,
                      pointerEvents: 'none',
                    }}
                  />
                )}
                {audioStemH > 0 && (
                  <span
                    className="vs-drop-marker-stem"
                    aria-hidden="true"
                    style={{
                      position: 'absolute',
                      left: `${vx}px`,
                      top: `${audioTop}px`,
                      height: `${audioStemH}px`,
                      width: '1.5px',
                      pointerEvents: 'none',
                    }}
                  />
                )}
                <button
                  type="button"
                  data-testid="music-drop-marker"
                  data-drop-frame={effectiveDropFrame}
                  className="vs-drop-marker-btn"
                  style={{
                    left: `${pillLeft}px`,
                    top: `${RULER_HEIGHT + 2}px`,
                    height: '18px',
                  }}
                  title={`Drop at ${Math.floor(dropSec / 60)}:${String(Math.floor(dropSec % 60)).padStart(2, '0')}. Click to ask to change.`}
                  aria-label={`Music drop at ${Math.floor(dropSec / 60)}:${String(Math.floor(dropSec % 60)).padStart(2, '0')}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    askAboutDropMarker(effectiveDropFrame);
                  }}
                >
                  <span className="vs-drop-marker-pill vs-mono">
                    Drop · {Math.floor(dropSec / 60)}:{String(Math.floor(dropSec % 60)).padStart(2, '0')}
                  </span>
                </button>
              </div>
            );
          })()}

          {/* Live Generation Boxes Layer (1px dashed track-hue, 10% fill, NO shimmer, non-movable, 240ms done crossfade) */}
          {visibleGenerationBoxes.length > 0 && (
            renderTimelineCommentOverlay(scope)
          )}

          {/* Quiet V1 Seam Marks & Active Transition Diamonds */}
          {visibleCutPoints.length > 0 && !commentMode && (
            <div className="vs-cut-handles-layer" aria-label="Clip cut transitions">
              {visibleCutPoints.map((cut) => {
                const hasTransition = Boolean(cut.transition);
                const isOpen = openCutPopover?.rightClipId === cut.rightClip.id;
                const isPrimaryVideo = cut.trackKind === 'video';
                const shortLabel = (c: TimelineClip) =>
                  c.slot?.shotId || c.name.match(/^(S\d{2,3})\b/i)?.[1]?.toUpperCase() || c.name;
                const leftShort = shortLabel(cut.leftClip);
                const rightShort = shortLabel(cut.rightClip);
                const label = hasTransition
                  ? `Inspect ${cut.transition!.type} transition (${cut.transition!.durationSec.toFixed(1)}s) between ${leftShort} and ${rightShort}`
                  : `Inspect cut between ${leftShort} and ${rightShort}`;
                return (
                  <button
                    key={cut.id}
                    type="button"
                    data-testid={`cut-handle-${cut.rightClip.id}`}
                    data-has-transition={hasTransition ? 'true' : 'false'}
                    data-transition-type={cut.transition?.type ?? 'none'}
                    className={`vs-cut-handle-btn${isPrimaryVideo ? ' is-primary-video' : ''}${
                      hasTransition ? ' has-transition' : ''
                    }${isOpen ? ' is-open' : ''}`}
                    style={{ left: `${cut.vx}px`, top: `${cut.vy}px` }}
                    aria-label={label}
                    title={label}
                    onClick={(e) => handleOpenCutPopover(cut, e)}
                  >
                    <span className="vs-cut-handle-glyph" aria-hidden="true" />
                  </button>
                );
              })}
            </div>
          )}

          {/* Range-only Ref 6px Square Markers on Timeline Ruler */}
          {rulerRangeRefMarkers.length > 0 && (
            <div
              className="vs-ref-ruler-markers"
              style={{ height: `${RULER_HEIGHT}px` }}
              aria-label="Reference range markers"
            >
              {rulerRangeRefMarkers.map(({ item, vx, clipId }) => (
                <button
                  key={`ref-marker-${item.ref.id}`}
                  type="button"
                  data-testid={`ref-ruler-marker-${item.ref.id}`}
                  className="vs-ref-ruler-marker"
                  style={{ left: `${vx}px` }}
                  aria-label={`${item.roleLabel}: ${item.displayName}`}
                  title={`${item.roleLabel} · ${item.displayName}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (item.rangeTIn !== undefined) {
                      setPlayheadSec(item.rangeTIn);
                    }
                    setSelectedClipId(clipId);
                    setActiveRangeRef(item);
                  }}
                >
                  <span className="vs-ref-ruler-square" aria-hidden="true" />
                </button>
              ))}
            </div>
          )}

          {/* 6px Ruler Comment Pins (hidden for Resolved comments) */}
          {rulerCommentPins.length > 0 && (
            <div
              className="vs-comment-ruler-pins"
              style={{ height: `${RULER_HEIGHT}px` }}
              aria-label="Timeline comment pins"
            >
              {rulerCommentPins.map((pin) => {
                const isActive =
                  hoveredCommentId === pin.id ||
                  selectedCommentId === pin.id ||
                  openThreadCommentId === pin.id;
                return (
                  <button
                    key={pin.id}
                    type="button"
                    data-testid={`ruler-pin-${pin.id}`}
                    data-agent-id={`comment:${pin.id}`}
                    data-comment-state={pin.displayState}
                    className={`vs-comment-ruler-pin ${isActive ? 'is-active' : ''}`}
                    style={{ left: `${pin.vx}px` }}
                    aria-label={pin.label}
                    title={pin.label}
                    onMouseEnter={() => setHoveredCommentId(pin.id)}
                    onMouseLeave={() => {
                      if (useStudioStore.getState().hoveredCommentId === pin.id) {
                        setHoveredCommentId(null);
                      }
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      jumpToComment(pin.id);
                      setOpenThreadCommentId(
                        openThreadCommentId === pin.id ? null : pin.id,
                      );
                    }}
                  >
                    <span
                      className={`vs-comment-ruler-pin-dot ${getCommentDotClass(pin.displayState)}`}
                    />
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Generation Box Context / Action Menu (Cancel generation ONLY when capabilities.cancel !== false) */}
      {genContextMenu && genContextMenu.canCancel && (
        <div
          ref={genMenuRef}
          role="menu"
          aria-label="Generation box actions"
          data-testid="gen-box-context-menu"
          data-agent-id="timeline-gen-menu"
          className="vs-gen-context-menu"
          style={{
            left: `${Math.max(12, Math.min((typeof window !== 'undefined' ? window.innerWidth : 1440) - 196, genContextMenu.clientX))}px`,
            top: `${Math.max(12, Math.min((typeof window !== 'undefined' ? window.innerHeight : 900) - 56, genContextMenu.clientY))}px`,
          }}
        >
          <button
            type="button"
            role="menuitem"
            data-testid="gen-box-cancel-action"
            className="vs-gen-context-item is-danger"
            onClick={() => {
              const targetId = genContextMenu.clipId;
              setGenContextMenu(null);
              void cancelGenerationBox(targetId);
            }}
          >
            <IconPlayerStop size={14} stroke={1.75} />
            <span>Cancel generation</span>
          </button>
        </div>
      )}

      {/* Shot Card 300ms Hover Summary Card */}
      {shotHoverCard && (
        <div
          role="tooltip"
          data-testid={`shot-hover-card-${shotHoverCard.clipId}`}
          className="vs-shot-hover-card"
          style={{
            left: `${shotHoverCard.clientX}px`,
            top: `${shotHoverCard.clientY}px`,
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="truncate font-semibold">{shotHoverCard.clipName}</span>
            {shotHoverCard.display.taskKey && (
              <span className="vs-mono vs-muted shrink-0 text-[11px]">
                {shotHoverCard.display.taskKey}
              </span>
            )}
          </div>
          {(shotHoverCard.display.stage || shotHoverCard.display.verdict) && (
            <div className="flex items-center justify-between gap-2 text-[11px]">
              {shotHoverCard.display.stage && (
                <span className="vs-muted">{shotHoverCard.display.stage}</span>
              )}
              {shotHoverCard.display.verdict && (
                <span className="vs-status" style={{ fontSize: '11px' }}>
                  <span
                    className={`vs-status-dot ${
                      shotHoverCard.display.verdictTone === 'ok'
                        ? 'vs-status-dot-ok'
                        : shotHoverCard.display.verdictTone === 'err'
                          ? 'vs-status-dot-err'
                          : shotHoverCard.display.verdictTone === 'warn'
                            ? 'vs-status-dot-warn'
                            : 'vs-status-dot-muted'
                    }`}
                    aria-hidden="true"
                  />
                  <span>{shotHoverCard.display.verdict}</span>
                </span>
              )}
            </div>
          )}
          {shotHoverCard.display.summary && (
            <p className="vs-muted m-0 text-[11px] leading-snug">
              {shotHoverCard.display.summary}
            </p>
          )}
          {shotHoverCard.display.gates.length > 0 && (
            <div
              className="flex flex-col gap-1 pt-1"
              style={{ borderTop: '1px solid var(--vs-border-subtle)' }}
            >
              {shotHoverCard.display.gates.slice(0, 3).map((g) => (
                <div key={g.key} className="flex items-center justify-between gap-2 text-[11px]">
                  <span className="vs-muted truncate">{g.name}</span>
                  <span className="vs-status shrink-0" style={{ fontSize: '11px' }}>
                    <span
                      className={`vs-status-dot ${
                        g.tone === 'ok'
                          ? 'vs-status-dot-ok'
                          : g.tone === 'err'
                            ? 'vs-status-dot-err'
                            : g.tone === 'warn'
                              ? 'vs-status-dot-warn'
                              : 'vs-status-dot-muted'
                      }`}
                      aria-hidden="true"
                    />
                    <span>{g.verdict}</span>
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Shot Slot Hover Triptych (guide | key | selected take) */}
      {slotTriptychHover && slotTriptychHover.clip.slot && activeProject && (() => {
        const vpRect = viewportRef.current?.getBoundingClientRect();
        return (
          <SlotHoverTriptych
            projectSlug={activeProject.metadata.slug}
            clip={slotTriptychHover.clip}
            slot={slotTriptychHover.clip.slot}
            mediaBin={activeProject.mediaBin}
            clientX={slotTriptychHover.clientX}
            clientY={slotTriptychHover.clientY}
            containerRect={
              vpRect
                ? {
                    left: vpRect.left,
                    right: vpRect.right,
                    top: vpRect.top,
                    bottom: vpRect.bottom,
                  }
                : null
            }
          />
        );
      })()}

      {/* Shared Non-Destructive Media Context Menu for Timeline Clips & Slots */}
      <MediaContextMenu
        open={Boolean(clipContextMenu)}
        clientX={clipContextMenu?.clientX ?? 0}
        clientY={clipContextMenu?.clientY ?? 0}
        target={clipContextMenu?.target ?? null}
        onClose={() => setClipContextMenu(null)}
        onOpenInLibrary={(itemId) => {
          openInLibrary(itemId);
          setClipContextMenu(null);
        }}
        onOpenLinkedApp={(target) => {
          setClipContextMenu(null);
          void openLinkedAudioClip(target.id);
        }}
        onNotify={(msg) => showToast(msg)}
      />

      {/* Range-only Reference Preview Popover */}
      {activeRangeRef && (
        <RefPreviewPopover
          item={activeRangeRef}
          onClose={() => setActiveRangeRef(null)}
        />
      )}

      {/* 240px Read-Only Cut Transition Popover (shows current transition + Ask to change) */}
      {openCutPopover && (
        <div
          ref={cutPopoverRef}
          role="dialog"
          aria-label="Cut transition"
          data-testid="cut-transition-popover"
          data-agent-id="cut-transition-popover"
          className="vs-cut-popover"
          style={{
            left: `${openCutPopover.clientX}px`,
            top: `${openCutPopover.clientY}px`,
          }}
        >
          <div className="vs-cut-popover-head">
            <div className="flex min-w-0 flex-col">
              <span className="vs-cut-popover-title">Cut transition</span>
              <span
                className="vs-muted truncate text-[11px]"
                data-testid="cut-transition-subtitle"
              >
                {openCutPopover.leftShort} → {openCutPopover.rightShort}
              </span>
            </div>
            <button
              type="button"
              className="vs-btn vs-btn-ghost vs-btn-icon"
              style={{ width: '22px', height: '22px', minWidth: '22px' }}
              aria-label="Close cut transition popover"
              onClick={() => setOpenCutPopover(null)}
            >
              <IconX size={13} stroke={1.75} />
            </button>
          </div>

          <div className="vs-ro-kv-list text-[12px]">
            <div className="vs-ro-kv-row">
              <span className="vs-ro-kv-key">Type</span>
              <span className="vs-ro-kv-val" data-testid="cut-transition-type">
                {CUT_TRANSITION_CHOICES.find((o) => o.id === openCutPopover.type)?.label ?? 'Cut'}
              </span>
            </div>
            {openCutPopover.type !== 'none' && (
              <div className="vs-ro-kv-row">
                <span className="vs-ro-kv-key">Duration</span>
                <span
                  className="vs-ro-kv-val vs-mono"
                  data-testid="cut-transition-duration"
                >
                  {openCutPopover.durationSec.toFixed(1)}s
                </span>
              </div>
            )}
            {(openCutPopover.type === 'wipe' || openCutPopover.type === 'slide') && (
              <div className="vs-ro-kv-row" data-testid="cut-transition-direction-group">
                <span className="vs-ro-kv-key">Direction</span>
                <span className="vs-ro-kv-val">
                  {CUT_DIRECTIONS.find((d) => d.id === openCutPopover.direction)?.label ??
                    openCutPopover.direction}
                </span>
              </div>
            )}
          </div>

          <div className="pt-1">
            <button
              type="button"
              className="vs-btn w-full justify-center"
              data-testid="cut-transition-ask-change"
              onClick={() => {
                const { rightClipId, leftShort, rightShort } = openCutPopover;
                setOpenCutPopover(null);
                askAboutTransition(rightClipId, leftShort, rightShort);
              }}
            >
              <IconMessagePlus size={13} stroke={1.75} />
              <span>Ask to change</span>
            </button>
          </div>
        </div>
      )}

      {/* Dedicated 16px Horizontal Scrollbar Footer Row */}
      {maxScrollX > 0 && (
        <div
          className="flex shrink-0 items-center overflow-hidden"
          style={{
            height: '16px',
            borderTop: '1px solid var(--vs-border-subtle)',
            background: 'var(--vs-bg)',
          }}
        >
          <div
            className="h-full shrink-0"
            style={{
              width: `${TRACK_HEADER_WIDTH}px`,
              borderRight: '1px solid var(--vs-border-subtle)',
            }}
          />
          <div className="flex h-full min-w-0 flex-1 items-center px-2">
            <input
              type="range"
              min={0}
              max={maxScrollX}
              value={Math.min(scrollLeft, maxScrollX)}
              aria-label="Timeline horizontal scroll"
              className="m-0 block h-1.5 w-full cursor-pointer"
              onChange={(e) => setScrollLeft(Number(e.target.value))}
            />
          </div>
        </div>
      )}
    </section>
  );
};

export default TimelinePanel;
