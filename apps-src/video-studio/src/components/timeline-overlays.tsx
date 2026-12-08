import React from 'react';


import { IconDots, IconLink } from '@tabler/icons-react';

import { roundTime } from '../shared/timeline-ops';


import { formatLinkedAppName } from '../bridge/domios-bridge';
import { isClipGenerationActive, resolveShotCardDisplay } from '../features/generation/generation-adapter';


import '../features/comments/comments.css';
import '../features/generation/generation.css';
import '../features/slots/slots.css';
import '../features/blends/blends.css';

import { getTrackCssHueVar, getTrackFillCssVar, getGenToneDotClass } from './timeline-model';


import { useTimelineInteractions } from './useTimelineInteractions';
import { clipBoxWidth } from './timeline-clip-geometry';


export function renderTimelineGenerationOverlay(scope: ReturnType<typeof useTimelineInteractions>) {
  const { visibleClips, trackLayoutById, timeToViewportX, scrollTop, zoomPxPerSec, rulerHeight, viewportSize, selectedClipId, hoveredClipId, commentMode, setHoveredClipId, clearShotHover, setSelectedClipId, playheadSec, setPlayheadSec, setCommentDraft, openLinkedAudioClip, openClipMediaContextMenu } = scope;
  return (
    <div
              className="vs-slot-overlays-layer"
              style={{ zIndex: 4 }}
              aria-label="Timeline clips"
            >
              {visibleClips.map((clip) => {
                if (clip.slot || isClipGenerationActive(clip)) return null;
                const lane = trackLayoutById.get(clip.trackId);
                if (!lane) return null;
                const x = timeToViewportX(clip.startSec);
                const y = lane.y - scrollTop + 5;
                const w = clipBoxWidth(clip.durationSec, zoomPxPerSec);
                const h = lane.height - 10;
                if (y + h < rulerHeight || y > viewportSize.height) return null;
                const isSelected = clip.id === selectedClipId;
                const isHovered = hoveredClipId === clip.id;
                const appLink = clip.appLink ?? null;
                const linkedTitle = appLink
                  ? appLink.title?.trim() || clip.name || appLink.project
                  : null;
                const linkedHeader = appLink ? `${linkedTitle} · rev ${appLink.revision}` : null;
                const hasNewerLinkedRev = Boolean(
                  appLink && appLink.follow === 'pinned' && appLink.newerRevisionAvailable,
                );
                return (
                  <div
                    key={`probe-${clip.id}`}
                    role="button"
                    tabIndex={0}
                    data-agent-id={`clip:${clip.id}`}
                    data-clip-id={clip.id}
                    data-clip-kind={clip.overlay ? 'overlay' : lane.track.kind}
                    data-app-link-project={appLink?.project}
                    data-app-link-newer={hasNewerLinkedRev ? 'true' : undefined}
                    aria-label={
                      appLink && linkedHeader
                        ? `${linkedHeader} (${clip.durationSec.toFixed(1)}s)${hasNewerLinkedRev ? ', Newer rev available' : ''}`
                        : `${clip.name} (${clip.durationSec.toFixed(1)}s)`
                    }
                    title={
                      appLink
                        ? `Double-click to open in ${formatLinkedAppName(appLink.app)}`
                        : undefined
                    }
                    aria-pressed={isSelected}
                    className="group"
                    style={{
                      position: 'absolute',
                      left: `${x}px`,
                      top: `${y}px`,
                      width: `${w}px`,
                      height: `${h}px`,
                      pointerEvents: 'auto',
                      background: 'transparent',
                      borderRadius: '6px',
                      cursor: commentMode ? 'crosshair' : 'pointer',
                      ...(isSelected
                        ? {
                            outline: '2px solid var(--ct-accent, var(--vs-accent))',
                            outlineOffset: '2px',
                            boxShadow: '0 0 0 2px var(--ct-bg, var(--vs-bg))',
                            zIndex: 2,
                          }
                        : {}),
                    }}
                    onMouseEnter={() => {
                      setHoveredClipId(clip.id);
                    }}
                    onMouseLeave={() => {
                      setHoveredClipId((prev) => (prev === clip.id ? null : prev));
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      clearShotHover();
                      setSelectedClipId(clip.id);
                      if (commentMode) {
                        const tIn = roundTime(clip.startSec);
                        const tOut = roundTime(clip.startSec + clip.durationSec);
                        const rect = e.currentTarget.getBoundingClientRect();
                        if (playheadSec < tIn || playheadSec > tOut) {
                          setPlayheadSec(tIn);
                        }
                        setCommentDraft({
                          tIn,
                          tOut,
                          trackId: clip.trackId,
                          clipId: clip.id,
                          rect: null,
                          isPoint: false,
                          anchorClient: { x: rect.right, y: rect.top },
                          selectionClientRect: {
                            left: rect.left,
                            top: rect.top,
                            right: rect.right,
                            bottom: rect.bottom,
                            width: rect.width,
                            height: rect.height,
                          },
                          composerOpen: true,
                        });
                      }
                    }}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      clearShotHover();
                      setSelectedClipId(clip.id);
                      if (appLink) {
                        void openLinkedAudioClip(clip.id);
                        return;
                      }
                      setPlayheadSec(clip.startSec);
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      setSelectedClipId(clip.id);
                      openClipMediaContextMenu(clip, e.clientX, e.clientY);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setSelectedClipId(clip.id);
                      }
                    }}
                  >
                    {appLink && linkedHeader && (
                      <div
                        className={`vs-linked-audio-content${
                          lane.track.kind === 'audio' ? ' is-audio-header' : ''
                        }`}
                      >
                        <div className="vs-linked-audio-head">
                          <IconLink size={11} stroke={1.9} className="shrink-0" aria-hidden="true" />
                          <span className="vs-linked-audio-title" data-testid="linked-audio-label">
                            {linkedHeader}
                          </span>
                        </div>
                        {hasNewerLinkedRev ? (
                          <span
                            className="vs-linked-audio-newer"
                            data-testid="linked-audio-newer-badge"
                            title="Newer rev available"
                            aria-label="Newer rev available"
                          >
                            <span className="vs-status-dot vs-status-dot-warn" aria-hidden="true" />
                            {w >= 195 ? (
                              <span>Newer rev available</span>
                            ) : w >= 130 ? (
                              <span>Newer</span>
                            ) : null}
                          </span>
                        ) : w > 56 ? (
                          <span className="vs-linked-audio-sub">
                            {clip.durationSec.toFixed(1)}s
                          </span>
                        ) : null}
                      </div>
                    )}
                    {w >= 54 && (isHovered || isSelected) && (
                      <button
                        type="button"
                        aria-label={`More actions for ${clip.name}`}
                        className="vs-gen-box-menu-btn"
                        style={{ opacity: 1 }}
                        onClick={(e) => {
                          e.stopPropagation();
                          const r = e.currentTarget.getBoundingClientRect();
                          setSelectedClipId(clip.id);
                          openClipMediaContextMenu(clip, r.left, r.bottom + 4);
                        }}
                      >
                        <IconDots size={12} stroke={1.75} />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
  );
}

export function renderTimelineSlotOverlay(scope: ReturnType<typeof useTimelineInteractions>) {
  const { visibleShotSlots, selectedClipId, hoveredClipId, setHoveredClipId, scheduleSlotTriptychHover, clearSlotTriptychHover, setSelectedClipId, commentMode, playheadSec, setPlayheadSec, setCommentDraft, openLinkedAudioClip, openClipMediaContextMenu } = scope;
  return (
    <div className="vs-slot-overlays-layer" aria-label="Shot slots">
              {visibleShotSlots.map((entry) => {
                const {
                  clip,
                  trackKind,
                  x,
                  y,
                  w,
                  h,
                  titleLine,
                  keyThumbUrl,
                  statusInfo,
                  gateEntries,
                  beatText,
                  isReadyTake,
                  isUnrenderedSocket,
                  takeBadge,
                  isHold,
                } = entry;
                const slot = clip.slot!;
                const isSelected = clip.id === selectedClipId;
                const isHovered = hoveredClipId === clip.id;
                const isNarrowSlot = w < 175;
                const showThumb = w >= 72;
                const thumbWidthPx = !showThumb ? 0 : isNarrowSlot ? 28 : 40;
                const displayStatusLabel =
                  w < 115 ? statusInfo.compactLabel : statusInfo.label;
                const availableTextWidthPx = w - (showThumb ? thumbWidthPx + 18 : 14);
                const neededStatusWidthPx = 12 + displayStatusLabel.length * 7;
                const showStatusWord = availableTextWidthPx >= neededStatusWidthPx;
                return (
                  <div
                    key={clip.id}
                    role="button"
                    tabIndex={0}
                    data-testid={`shot-slot-${clip.id}`}
                    data-agent-id={slot.shotId ? `shot:${slot.shotId}` : `clip:${clip.id}`}
                    data-clip-id={clip.id}
                    data-slot-status={slot.status}
                    data-slot-socket={isUnrenderedSocket ? 'unrendered' : 'rendered'}
                    aria-label={`${titleLine}, ${statusInfo.label}${slot.beatBar !== undefined ? `, bar ${slot.beatBar}` : ''}${takeBadge ? `, ${takeBadge}` : ''}`}
                    aria-pressed={isSelected}
                    className={[
                      'vs-slot-card',
                      isReadyTake ? 'is-ready-take' : '',
                      isUnrenderedSocket ? 'is-unrendered-socket' : '',
                      isHold ? 'is-hold' : '',
                      isSelected ? 'is-selected' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    style={
                      {
                        left: `${x}px`,
                        top: `${y}px`,
                        width: `${w}px`,
                        height: `${h}px`,
                        padding: isNarrowSlot ? '3px 5px' : undefined,
                        gap: isNarrowSlot ? '5px' : undefined,
                        '--slot-track-fill': getTrackFillCssVar(trackKind),
                        '--slot-track-stroke': getTrackCssHueVar(trackKind),
                      } as React.CSSProperties
                    }
                    onMouseEnter={(e) => {
                      setHoveredClipId(clip.id);
                      scheduleSlotTriptychHover(clip, e.clientX, e.clientY);
                    }}
                    onMouseLeave={() => {
                      setHoveredClipId((prev) => (prev === clip.id ? null : prev));
                      clearSlotTriptychHover();
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      clearSlotTriptychHover();
                      setSelectedClipId(clip.id);
                      if (commentMode) {
                        const tIn = roundTime(clip.startSec);
                        const tOut = roundTime(clip.startSec + clip.durationSec);
                        const rect = e.currentTarget.getBoundingClientRect();
                        if (playheadSec < tIn || playheadSec > tOut) {
                          setPlayheadSec(tIn);
                        }
                        setCommentDraft({
                          tIn,
                          tOut,
                          trackId: clip.trackId,
                          clipId: clip.id,
                          rect: null,
                          isPoint: false,
                          anchorClient: { x: rect.right, y: rect.top },
                          selectionClientRect: {
                            left: rect.left,
                            top: rect.top,
                            right: rect.right,
                            bottom: rect.bottom,
                            width: rect.width,
                            height: rect.height,
                          },
                          composerOpen: true,
                        });
                      }
                    }}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      clearSlotTriptychHover();
                      setSelectedClipId(clip.id);
                      if (clip.appLink) {
                        void openLinkedAudioClip(clip.id);
                        return;
                      }
                      setPlayheadSec(clip.startSec);
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      clearSlotTriptychHover();
                      setSelectedClipId(clip.id);
                      openClipMediaContextMenu(clip, e.clientX, e.clientY);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setSelectedClipId(clip.id);
                      }
                    }}
                  >
                    {showThumb && (
                      <div
                        className="vs-slot-thumb"
                        style={{
                          width: `${thumbWidthPx}px`,
                          borderRadius: isNarrowSlot ? '3px' : '4px',
                        }}
                      >
                        {keyThumbUrl ? (
                          <img src={keyThumbUrl} alt={`${slot.shotId} key`} />
                        ) : (
                          <span className="vs-mono vs-muted-xs">{slot.shotId}</span>
                        )}
                      </div>
                    )}
                    <div className="vs-slot-main">
                      <div className="vs-slot-row-top">
                        <span className="vs-slot-id" title={titleLine}>
                          {titleLine}
                        </span>
                        {takeBadge && w >= 120 && (
                          <span
                            className="vs-slot-take-badge"
                            data-testid={`shot-slot-take-badge-${clip.id}`}
                            title={`Selected take ${takeBadge}`}
                          >
                            {takeBadge}
                          </span>
                        )}
                      </div>
                      <div
                        className="vs-slot-row-bottom"
                        style={isNarrowSlot ? { gap: '4px' } : undefined}
                      >
                        <span
                          className="vs-status shrink-0"
                          style={{ fontSize: '11px' }}
                          title={statusInfo.label}
                        >
                          <span
                            className={`vs-status-dot ${statusInfo.dotClass}`}
                            aria-hidden="true"
                          />
                          {showStatusWord && <span>{displayStatusLabel}</span>}
                        </span>
                        {beatText && w >= 125 && (
                          <>
                            <span className="vs-slot-meta-sep" aria-hidden="true">
                              ·
                            </span>
                            <span className="vs-slot-beat">{beatText}</span>
                          </>
                        )}
                        {w >= 195 && gateEntries.length > 0 && (
                          <span className="vs-slot-gates">
                            {gateEntries.slice(0, 2).map(({ key, chip }) => (
                              <span
                                key={key}
                                title={`${key}: ${chip.verdictLabel}`}
                                data-gate-state={chip.kind}
                                className={`vs-slot-gate-chip ${
                                  chip.kind === 'pass'
                                    ? 'is-pass'
                                    : chip.kind === 'fail'
                                      ? 'is-fail'
                                      : 'is-pending'
                                }`}
                              >
                                <span>{key}</span>
                                {chip.kind === 'pending' ? (
                                  <span className="vs-slot-gate-dot" aria-hidden="true" />
                                ) : (
                                  <span aria-hidden="true">{chip.symbol}</span>
                                )}
                              </span>
                            ))}
                          </span>
                        )}
                      </div>
                    </div>
                    {w >= 68 && (isHovered || isSelected) && (
                      <button
                        type="button"
                        aria-label={`Actions for ${titleLine}`}
                        className="vs-gen-box-menu-btn"
                        style={{ opacity: 1 }}
                        onClick={(e) => {
                          e.stopPropagation();
                          clearSlotTriptychHover();
                          const r = e.currentTarget.getBoundingClientRect();
                          setSelectedClipId(clip.id);
                          openClipMediaContextMenu(clip, r.left, r.bottom + 4);
                        }}
                      >
                        <IconDots size={12} stroke={1.75} />
                      </button>
                    )}
                    {isUnrenderedSocket && statusInfo.progressPct !== null && (
                      <div
                        className="vs-gen-box-progress"
                        role="progressbar"
                        aria-valuenow={statusInfo.progressPct}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-label={`${titleLine} render progress`}
                      >
                        <div
                          className="vs-gen-box-progress-fill"
                          style={{ width: `${statusInfo.progressPct}%` }}
                        />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
  );
}

export function renderTimelineCommentOverlay(scope: ReturnType<typeof useTimelineInteractions>) {
  const { visibleGenerationBoxes, selectedClipId, studioConfig, scheduleShotHover, clearShotHover, setSelectedClipId, commentMode, playheadSec, setPlayheadSec, setCommentDraft, setGenContextMenu } = scope;
  return (
    <div className="vs-gen-boxes-layer" aria-label="Live generation boxes">
              {visibleGenerationBoxes.map((box) => {
                const { clip, trackKind, x, y, w, h, display, liveThumbUrl, isCompleting } = box;
                const isSelected = clip.id === selectedClipId;
                const dotClass = getGenToneDotClass(display.statusTone);
                const showLine3 = h >= 38 && display.line3.length > 0 && w >= 68;
                const shotDisplay = resolveShotCardDisplay(
                  clip.shotCard,
                  clip.generation,
                  studioConfig?.gates ?? [],
                );

                return (
                  <div
                    key={clip.id}
                    role="button"
                    tabIndex={0}
                    draggable={false}
                    data-testid={`gen-box-${clip.id}`}
                    data-agent-id={`clip:${clip.id}`}
                    aria-label={`${display.line1} — ${display.statusWord}${display.line3 ? `, ${display.line3}` : ''}`}
                    data-gen-status={display.status}
                    data-supports-progress={display.capabilities.progress ? 'true' : 'false'}
                    data-supports-cancel={display.canCancel ? 'true' : 'false'}
                    className={`vs-gen-box${isSelected ? ' is-selected' : ''}${
                      isCompleting ? ' is-completing' : ''
                    }`}
                    style={
                      {
                        left: `${x}px`,
                        top: `${y}px`,
                        width: `${w}px`,
                        height: `${h}px`,
                        '--gen-track-hue': getTrackCssHueVar(trackKind),
                      } as React.CSSProperties
                    }
                    title={
                      [display.line1, display.statusWord, display.line3]
                        .filter(Boolean)
                        .join(' — ')
                    }
                    onMouseEnter={(e) => {
                      if (shotDisplay) {
                        scheduleShotHover(clip, shotDisplay, e.clientX, e.clientY);
                      }
                    }}
                    onMouseLeave={() => {
                      if (shotDisplay) clearShotHover();
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      clearShotHover();
                      setSelectedClipId(clip.id);
                      if (commentMode) {
                        const tIn = roundTime(clip.startSec);
                        const tOut = roundTime(clip.startSec + clip.durationSec);
                        const rect = e.currentTarget.getBoundingClientRect();
                        if (playheadSec < tIn || playheadSec > tOut) {
                          setPlayheadSec(tIn);
                        }
                        setCommentDraft({
                          tIn,
                          tOut,
                          trackId: clip.trackId,
                          clipId: clip.id,
                          rect: null,
                          isPoint: false,
                          anchorClient: { x: rect.right, y: rect.top },
                          selectionClientRect: {
                            left: rect.left,
                            top: rect.top,
                            right: rect.right,
                            bottom: rect.bottom,
                            width: rect.width,
                            height: rect.height,
                          },
                          composerOpen: true,
                        });
                      }
                    }}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      clearShotHover();
                      setSelectedClipId(clip.id);
                      setPlayheadSec(clip.startSec);
                    }}
                    onContextMenu={(e) => {
                      if (!display.canCancel) return;
                      e.preventDefault();
                      e.stopPropagation();
                      setSelectedClipId(clip.id);
                      setGenContextMenu({
                        clipId: clip.id,
                        clipName: clip.name,
                        canCancel: display.canCancel,
                        clientX: e.clientX,
                        clientY: e.clientY,
                      });
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setSelectedClipId(clip.id);
                      }
                    }}
                  >
                    {liveThumbUrl && (
                      <>
                        <img
                          src={liveThumbUrl}
                          alt=""
                          aria-hidden="true"
                          className="vs-gen-box-thumb"
                          data-testid={`gen-box-thumb-${clip.id}`}
                        />
                        <span className="vs-gen-box-scrim" aria-hidden="true" />
                      </>
                    )}

                    <div className="vs-gen-box-content">
                      <span className="vs-gen-box-line1">{display.line1}</span>
                      <span className="vs-gen-box-line2" data-testid={`gen-box-status-${clip.id}`}>
                        <span
                          className={`vs-status-dot ${dotClass}${
                            display.breathing ? ' vs-status-dot-breathing' : ''
                          }`}
                          aria-hidden="true"
                        />
                        <span className="truncate">{display.statusWord}</span>
                      </span>
                      {showLine3 && (
                        <span
                          className="vs-gen-box-line3"
                          data-testid={`gen-box-meta-${clip.id}`}
                        >
                          {display.line3}
                        </span>
                      )}
                    </div>

                    {display.canCancel && w >= 48 && (
                      <button
                        type="button"
                        data-testid={`gen-box-menu-${clip.id}`}
                        className="vs-gen-box-menu-btn"
                        aria-label={`Generation actions for ${clip.name}`}
                        title="Actions"
                        onClick={(e) => {
                          e.stopPropagation();
                          const r = e.currentTarget.getBoundingClientRect();
                          setSelectedClipId(clip.id);
                          setGenContextMenu({
                            clipId: clip.id,
                            clipName: clip.name,
                            canCancel: display.canCancel,
                            clientX: Math.round(r.right - 160),
                            clientY: Math.round(r.bottom + 4),
                          });
                        }}
                      >
                        <IconDots size={12} stroke={1.75} />
                      </button>
                    )}

                    {display.showProgressBar && display.progressPct !== null && (
                      <div
                        className="vs-gen-box-progress"
                        role="progressbar"
                        aria-valuenow={display.progressPct}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-label={`${clip.name} generation progress`}
                        data-testid={`gen-box-progress-${clip.id}`}
                      >
                        <div
                          className="vs-gen-box-progress-fill"
                          style={{ width: `${display.progressPct}%` }}
                        />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
  );
}
