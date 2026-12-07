

import {
  Circle as KonvaCircle,
  Group as KonvaGroup,
  Layer as KonvaLayer,
  Line as KonvaLine,
  Rect as KonvaRect,
  RegularPolygon as KonvaPolygon,
  Text as KonvaText,
} from 'react-konva';
import type { KonvaEventObject } from 'konva/lib/Node';

import type { TimelineClip } from '../shared/schema';
import { roundTime } from '../shared/timeline-ops';


import { isClipGenerationActive, resolveShotCardDisplay } from '../features/generation/generation-adapter';


import { useStudioStore } from '../state/studio-store';

import '../features/comments/comments.css';
import { CLIP_LABEL_MIN_PX, clipBoxWidth, clipCornerRadius, cueCoveredByClip } from './timeline-clip-geometry';
import '../features/generation/generation.css';
import '../features/slots/slots.css';
import '../features/blends/blends.css';

import {
  OPS_FADE_DURATION_MS,
  formatClipSecondLine,
  formatBlendModeTitleWord,
  isVisualBlendTrackKind,
} from './timeline-model';


import { useTimelineInteractions } from './useTimelineInteractions';


export function renderTimelineTrackLayer(scope: ReturnType<typeof useTimelineInteractions>) {
  const { captionLane, activeCaptionCues, timeToViewportX, zoomPxPerSec, scrollTop, palette, setPlayheadSec, visibleClips, selectedClipId, trackLayoutById, mediaWaveforms, studioConfig, recentChangedClipIds, fadeNowMs, scheduleShotHover, clearShotHover, setSelectedClipId, openClipMediaContextMenu, openLinkedAudioClip, commentMode, viewportRef, rulerHeight, playheadSec, setCommentDraft, fps, showOpacityCurvesByTrack } = scope;
  return (
    <KonvaLayer>
              {/* Caption Cue Blocks on Caption Lane */}
              {captionLane &&
                activeCaptionCues.map((cue) => {
                  if (cueCoveredByClip(cue, visibleClips.filter((c) => c.trackId === captionLane.track.id))) return null;
                  const x = timeToViewportX(cue.startSec);
                  const w = clipBoxWidth(cue.endSec - cue.startSec, zoomPxPerSec);
                  const y = captionLane.y - scrollTop + 6;
                  const h = captionLane.height - 12;
                  const colors = palette.tracks.caption;
                  return (
                    <KonvaGroup
                      key={cue.id}
                      x={x}
                      y={y}
                      onClick={() => setPlayheadSec(cue.startSec + 0.05)}
                    >
                      <KonvaRect
                        width={w}
                        height={h}
                        cornerRadius={clipCornerRadius(w, 5)}
                        fill={colors.fill}
                        stroke={colors.stroke}
                        strokeWidth={1}
                      />
                      {w >= CLIP_LABEL_MIN_PX && <KonvaText
                        x={6}
                        y={Math.max(4, (h - 12) / 2)}
                        width={Math.max(8, w - 12)}
                        text={cue.text}
                        fontSize={11}
                        fill={palette.clipFg}
                        ellipsis
                        wrap="none"
                        listening={false}
                      />}
                    </KonvaGroup>
                  );
                })}

              {/* Strictly Read-Only Timeline Clips (no drag, no edge trim, no keyframe drag; selected rendered last for crisp outer ring) */}
              {[
                ...visibleClips.filter((c) => c.id !== selectedClipId),
                ...visibleClips.filter((c) => c.id === selectedClipId),
              ].map((clip: TimelineClip) => {
                // Active generation boxes & Shot Slots render as calm DOM overlays
                if (isClipGenerationActive(clip) || clip.slot) return null;
                const lane = trackLayoutById.get(clip.trackId);
                if (!lane) return null;

                const x = timeToViewportX(clip.startSec);
                const y = lane.y - scrollTop + 5;
                const w = clipBoxWidth(clip.durationSec, zoomPxPerSec);
                const radius = clipCornerRadius(w);
                const h = lane.height - 10;
                const isSelected = clip.id === selectedClipId;
                const colors = palette.tracks[lane.track.kind];
                const peaks = clip.mediaId ? mediaWaveforms[clip.mediaId] : undefined;
                const shotDisplay = resolveShotCardDisplay(
                  clip.shotCard,
                  clip.generation,
                  studioConfig?.gates ?? [],
                );

                const changedAt = recentChangedClipIds[clip.id];
                const fadeElapsed = changedAt !== undefined ? fadeNowMs - changedAt : Infinity;
                const opsFadeAlpha =
                  fadeElapsed >= 0 && fadeElapsed < OPS_FADE_DURATION_MS
                    ? Math.max(0, 1 - fadeElapsed / OPS_FADE_DURATION_MS)
                    : 0;

                return (
                  <KonvaGroup
                    key={clip.id}
                    x={x}
                    y={y}
                    draggable={false}
                    onMouseEnter={(e: KonvaEventObject<MouseEvent>) => {
                      if (shotDisplay) {
                        scheduleShotHover(clip, shotDisplay, e.evt.clientX, e.evt.clientY);
                      }
                    }}
                    onMouseLeave={() => {
                      if (shotDisplay) clearShotHover();
                    }}
                    onContextMenu={(e: KonvaEventObject<PointerEvent>) => {
                      e.evt.preventDefault();
                      e.cancelBubble = true;
                      setSelectedClipId(clip.id);
                      openClipMediaContextMenu(clip, e.evt.clientX, e.evt.clientY);
                    }}
                    onDblClick={(e: KonvaEventObject<MouseEvent>) => {
                      e.cancelBubble = true;
                      clearShotHover();
                      setSelectedClipId(clip.id);
                      if (clip.appLink) {
                        void openLinkedAudioClip(clip.id);
                        return;
                      }
                      setPlayheadSec(clip.startSec);
                    }}
                    onMouseDown={(e: KonvaEventObject<MouseEvent>) => {
                      clearShotHover();
                      e.cancelBubble = true;
                      setSelectedClipId(clip.id);
                      if (commentMode) {
                        const tIn = roundTime(clip.startSec);
                        const tOut = roundTime(clip.startSec + clip.durationSec);
                        const existing = useStudioStore.getState().commentDraft;
                        const vpRect = viewportRef.current?.getBoundingClientRect();
                        const leftPx = vpRect
                          ? vpRect.left + Math.max(0, x)
                          : e.evt.clientX;
                        const rightPx = vpRect
                          ? vpRect.left + Math.min(vpRect.width, x + w)
                          : e.evt.clientX + 16;
                        const topPx = vpRect
                          ? vpRect.top + Math.max(rulerHeight, y)
                          : e.evt.clientY;
                        const bottomPx = vpRect
                          ? vpRect.top + Math.min(vpRect.height, y + h)
                          : e.evt.clientY + h;

                        if (playheadSec < tIn || playheadSec > tOut) {
                          setPlayheadSec(tIn);
                        }
                        setCommentDraft({
                          tIn,
                          tOut,
                          trackId: clip.trackId,
                          clipId: clip.id,
                          rect: existing?.rect ?? null,
                          isPoint: existing?.isPoint ?? false,
                          anchorClient: { x: rightPx, y: topPx },
                          selectionClientRect: {
                            left: leftPx,
                            top: topPx,
                            right: rightPx,
                            bottom: bottomPx,
                            width: Math.max(16, rightPx - leftPx),
                            height: Math.max(16, bottomPx - topPx),
                          },
                          composerOpen: true,
                        });
                      }
                    }}
                  >
                    {/* Clip Body */}
                    <KonvaRect
                      width={w}
                      height={h}
                      cornerRadius={radius}
                      fill={isSelected ? colors.selectedFill : colors.fill}
                      stroke={colors.stroke}
                      strokeWidth={1}
                      opacity={lane.track.muted || clip.muted ? 0.55 : 1}
                    />

                    {/* Selected Clip Ring: 2px --ct-bg gap + 2px --ct-accent outer stroke (pops on every track hue) */}
                    {isSelected && (
                      <>
                        <KonvaRect
                          x={-1}
                          y={-1}
                          width={w + 2}
                          height={h + 2}
                          cornerRadius={radius + 1}
                          stroke={palette.bg}
                          strokeWidth={2}
                          listening={false}
                        />
                        <KonvaRect
                          x={-3}
                          y={-3}
                          width={w + 6}
                          height={h + 6}
                          cornerRadius={radius + 3}
                          stroke={palette.accent}
                          strokeWidth={2}
                          listening={false}
                        />
                      </>
                    )}

                    {/* 1.2s --ct-accent outline fade on ops_applied SSE */}
                    {opsFadeAlpha > 0 && (
                      <KonvaRect
                        x={-1}
                        y={-1}
                        width={w + 2}
                        height={h + 2}
                        cornerRadius={radius + 1}
                        stroke={palette.accent}
                        strokeWidth={2}
                        opacity={opsFadeAlpha}
                        listening={false}
                      />
                    )}

                    {/* Top color accent bar */}
                    {w > 4 && (
                      <KonvaRect
                        x={1}
                        y={1}
                        width={Math.max(1, w - 2)}
                        height={3}
                        cornerRadius={[Math.max(0, radius - 1), Math.max(0, radius - 1), 0, 0]}
                        fill={colors.stroke}
                        listening={false}
                      />
                    )}

                    {/* Transition In Wedge */}
                    {clip.transitionIn && clip.transitionIn.durationSec > 0 && (
                      <KonvaLine
                        points={[
                          0,
                          h,
                          Math.min(w * 0.45, clip.transitionIn.durationSec * zoomPxPerSec),
                          4,
                          0,
                          4,
                        ]}
                        closed
                        fill={colors.stroke}
                        opacity={0.35}
                        listening={false}
                      />
                    )}

                    {/* Transition Out Wedge */}
                    {clip.transitionOut && clip.transitionOut.durationSec > 0 && (
                      <KonvaLine
                        points={[
                          w,
                          h,
                          Math.max(
                            w * 0.55,
                            w - clip.transitionOut.durationSec * zoomPxPerSec,
                          ),
                          4,
                          w,
                          4,
                        ]}
                        closed
                        fill={colors.stroke}
                        opacity={0.35}
                        listening={false}
                      />
                    )}

                    {/* Audio Waveform Mini-Bars (strictly below top header strip on audio tracks) */}
                    {(lane.track.kind === 'audio' || peaks) &&
                      w > 28 &&
                      (() => {
                        const isAudio = lane.track.kind === 'audio';
                        const waveTop = isAudio ? Math.min(22, Math.floor(h * 0.5)) : h - 18;
                        const waveAreaH = isAudio ? Math.max(8, h - waveTop - 3) : 14;
                        return (
                          <KonvaGroup y={waveTop} listening={false}>
                            {Array.from({ length: Math.min(48, Math.floor((w - 14) / 4)) }).map(
                              (_, barIdx, arr) => {
                                const ratio = barIdx / Math.max(1, arr.length - 1);
                                const amp =
                                  peaks && peaks.length > 0
                                    ? peaks[
                                        Math.min(peaks.length - 1, Math.floor(ratio * peaks.length))
                                      ]
                                    : 0.25 + 0.55 * Math.abs(Math.sin(barIdx * 0.9 + clip.startSec));
                                const barH = Math.max(2, amp * waveAreaH);
                                return (
                                  <KonvaRect
                                    key={barIdx}
                                    x={7 + barIdx * 4}
                                    y={waveAreaH - barH}
                                    width={2}
                                    height={barH}
                                    fill={colors.stroke}
                                    opacity={0.58}
                                  />
                                );
                              },
                            )}
                          </KonvaGroup>
                        );
                      })()}

                    {/* Audio Ducking Volume Keyframe Curve (strictly inside lower waveform region below top header strip) */}
                    {lane.track.kind === 'audio' &&
                      (() => {
                        const volKfs = clip.keyframes
                          .filter(
                            (k): k is Extract<TimelineClip['keyframes'][number], { property: 'volume' }> =>
                              k.property === 'volume',
                          )
                          .sort((a, b) => a.timeOffsetSec - b.timeOffsetSec);
                        const hasDuck = Boolean(clip.ducking?.enabled);
                        if (volKfs.length === 0 && !hasDuck) return null;
                        if (w < 24) return null;

                        const headerBottom = Math.min(20, Math.floor(h * 0.46));
                        const topPad = headerBottom + 4;
                        const botPad = 4;
                        const curveH = Math.max(6, h - topPad - botPad);
                        const yForVol = (val: number) =>
                          topPad + (1 - Math.max(0, Math.min(1.5, val)) / 1.5) * curveH;
                        const pts: number[] = [];
                        if (volKfs.length > 0) {
                          pts.push(4, yForVol(volKfs[0].value));
                          for (const kf of volKfs) {
                            const kx = Math.max(4, Math.min(w - 4, kf.timeOffsetSec * zoomPxPerSec));
                            pts.push(kx, yForVol(kf.value));
                          }
                          pts.push(Math.max(4, w - 4), yForVol(volKfs[volKfs.length - 1].value));
                        } else {
                          const duckedVal = Math.max(
                            0.15,
                            Math.min(0.8, Math.pow(10, (clip.ducking?.targetDb ?? -14) / 20)),
                          );
                          const normalY = yForVol(clip.volume ?? 1);
                          const duckY = yForVol(duckedVal);
                          pts.push(4, normalY, w * 0.2, normalY, w * 0.25, duckY, w * 0.75, duckY, w * 0.8, normalY, w - 4, normalY);
                        }
                        return (
                          <KonvaGroup listening={false}>
                            <KonvaLine
                              points={pts}
                              stroke={palette.tracks.audio.stroke}
                              strokeWidth={1.35}
                              opacity={0.95}
                              listening={false}
                            />
                            {volKfs.map((kf) => {
                              const kx = Math.max(6, Math.min(w - 6, kf.timeOffsetSec * zoomPxPerSec));
                              return (
                                <KonvaPolygon
                                  key={`vol-kf-${kf.id}`}
                                  x={kx}
                                  y={yForVol(kf.value)}
                                  sides={4}
                                  radius={3}
                                  fill={palette.tracks.audio.stroke}
                                  stroke={palette.bg}
                                  strokeWidth={1}
                                  listening={false}
                                />
                              );
                            })}
                          </KonvaGroup>
                        );
                      })()}

                    {/* Audio Clip Top Header Strip Backplate (keeps label completely clear of lower waveform & envelope) */}
                    {lane.track.kind === 'audio' && w > 8 && (
                      <KonvaGroup listening={false}>
                        <KonvaRect
                          x={1}
                          y={4}
                          width={Math.max(2, w - 2)}
                          height={Math.min(16, Math.max(12, Math.floor(h * 0.44)))}
                          fill={palette.bg}
                          opacity={0.62}
                        />
                        <KonvaLine
                          points={[
                            1,
                            4 + Math.min(16, Math.max(12, Math.floor(h * 0.44))),
                            Math.max(2, w - 1),
                            4 + Math.min(16, Math.max(12, Math.floor(h * 0.44))),
                          ]}
                          stroke={colors.stroke}
                          strokeWidth={0.75}
                          opacity={0.28}
                        />
                      </KonvaGroup>
                    )}

                    {/* Linked Depth / Guide-Pass Sub-Lane Strip & Source Frame Key Markers */}
                    {isVisualBlendTrackKind(lane.track.kind) &&
                      (() => {
                        const allRefs = [...(clip.refs ?? []), ...(clip.generation?.refs ?? [])];
                        const guideRef = allRefs.find((r) =>
                          ['depth', 'clay', 'structure_pass', 'structure_video', 'normals'].includes(
                            r.role.toLowerCase(),
                          ),
                        );
                        if (!guideRef || w < 44) return null;
                        const kfRefs = allRefs.filter((r) => r.keyframeIndex !== undefined);
                        const subH = 11;
                        const subY = Math.max(24, h - subH);
                        const subLabel =
                          guideRef.role.toLowerCase() === 'depth'
                            ? 'Depth pass'
                            : guideRef.label || 'Guide pass';
                        return (
                          <KonvaGroup y={subY} listening={false}>
                            <KonvaRect
                              x={1}
                              y={0}
                              width={Math.max(2, w - 2)}
                              height={subH - 1}
                              cornerRadius={[0, 0, 5, 5]}
                              fill={palette.bg}
                              opacity={0.62}
                            />
                            <KonvaLine
                              points={[1, 0, Math.max(2, w - 1), 0]}
                              stroke={colors.stroke}
                              strokeWidth={0.75}
                              opacity={0.55}
                            />
                            <KonvaText
                              x={8}
                              y={1}
                              width={Math.max(8, w - 16)}
                              text={subLabel}
                              fontSize={9}
                              fill={palette.clipSub}
                              ellipsis
                              wrap="none"
                            />
                            {kfRefs.map((kr) => {
                              const kfSec = (kr.keyframeIndex ?? 0) / Math.max(1, fps);
                              const kx = Math.max(10, Math.min(w - 10, kfSec * zoomPxPerSec));
                              return (
                                <KonvaPolygon
                                  key={`guide-kf-${kr.id}`}
                                  x={kx}
                                  y={subH / 2}
                                  sides={4}
                                  radius={3}
                                  fill={palette.accent}
                                  stroke={palette.bg}
                                  strokeWidth={0.75}
                                />
                              );
                            })}
                          </KonvaGroup>
                        );
                      })()}

                    {/* Clip Name & Duration (audio clips render name + duration in top header strip; linked audio clips render DOM header) */}
                    {!clip.appLink && w >= CLIP_LABEL_MIN_PX &&
                      (() => {
                        const isAudio = lane.track.kind === 'audio';
                        const titleText =
                          clip.blendMode && clip.blendMode !== 'normal'
                            ? `${clip.name} · ${formatBlendModeTitleWord(clip.blendMode)}`
                            : clip.name;
                        const secondLineText = formatClipSecondLine(clip, shotDisplay);
                        const line1Y = isAudio ? 6 : h <= 36 ? 6 : 7;
                        const line2Y = h <= 36 ? 18 : 20;
                        const showAudioHeaderDur = isAudio && w >= 116;
                        const audioRightPad = (w >= 54 ? 22 : 8) + (clip.status ? 12 : 0);
                        const audioDurW = 40;
                        return (
                          <>
                            <KonvaText
                              x={isAudio ? 8 : 10}
                              y={line1Y}
                              width={Math.max(
                                8,
                                w -
                                  (isAudio
                                    ? audioRightPad + (showAudioHeaderDur ? audioDurW + 14 : 10)
                                    : clip.status
                                      ? 30
                                      : 20),
                              )}
                              text={titleText}
                              fontSize={11}
                              fontStyle="bold"
                              fill={palette.clipFg}
                              ellipsis
                              wrap="none"
                              listening={false}
                            />
                            {showAudioHeaderDur && (
                              <KonvaText
                                x={Math.max(8, w - audioRightPad - audioDurW)}
                                y={line1Y}
                                width={audioDurW}
                                align="right"
                                text={`${clip.durationSec.toFixed(1)}s`}
                                fontSize={11}
                                fill={palette.clipSub}
                                wrap="none"
                                listening={false}
                              />
                            )}
                            {clip.status && w >= 22 && (
                              <KonvaCircle
                                name={`clip-status-dot-${clip.status}`}
                                x={w - 12}
                                y={line1Y + 5}
                                radius={3}
                                fill={palette.clipStatus[clip.status]}
                                listening={false}
                              />
                            )}
                            {!isAudio && w > 56 && (
                              <KonvaText
                                x={10}
                                y={line2Y}
                                width={Math.max(8, w - 20)}
                                text={secondLineText}
                                fontSize={11}
                                fill={palette.clipSub}
                                ellipsis
                                wrap="none"
                                listening={false}
                              />
                            )}
                          </>
                        );
                      })()}

                    {/* Read-Only Opacity Curve Line & Keyframe Diamonds (clear of title & duration text) */}
                    {isVisualBlendTrackKind(lane.track.kind) &&
                      (isSelected || Boolean(showOpacityCurvesByTrack[clip.trackId])) &&
                      (() => {
                        const opacityKfs = clip.keyframes
                          .filter(
                            (k): k is Extract<TimelineClip['keyframes'][number], { property: 'opacity' }> =>
                              k.property === 'opacity',
                          )
                          .sort((a, b) => a.timeOffsetSec - b.timeOffsetSec);
                        const showCurve =
                          opacityKfs.length > 0 || Boolean(showOpacityCurvesByTrack[clip.trackId]);
                        if (!showCurve || w < 16) return null;

                        const line2Y = h <= 36 ? 18 : 20;
                        const secondLineText = formatClipSecondLine(clip, shotDisplay);
                        const durReserveRight =
                          !clip.appLink && w > 56
                            ? Math.min(w - 14, 10 + Math.ceil(secondLineText.length * 6.8) + 8)
                            : 0;
                        const topPad = h <= 36 ? 18 : 20;
                        const botPad = 5;
                        const curveH = Math.max(6, h - topPad - botPad);
                        const yForOpacity = (val: number) =>
                          topPad + (1 - Math.max(0, Math.min(1, val))) * curveH;
                        const pts: number[] = [];

                        if (opacityKfs.length === 0) {
                          const flatY = yForOpacity(clip.transform.opacity ?? 1);
                          pts.push(4, flatY, Math.max(4, w - 4), flatY);
                        } else {
                          const firstY = yForOpacity(opacityKfs[0].value);
                          pts.push(4, firstY);
                          for (const kf of opacityKfs) {
                            const kx = Math.max(4, Math.min(w - 4, kf.timeOffsetSec * zoomPxPerSec));
                            pts.push(kx, yForOpacity(kf.value));
                          }
                          const lastY = yForOpacity(opacityKfs[opacityKfs.length - 1].value);
                          pts.push(Math.max(4, w - 4), lastY);
                        }

                        return (
                          <KonvaGroup listening={false}>
                            <KonvaLine
                              points={pts}
                              stroke={isSelected ? palette.accent : colors.stroke}
                              strokeWidth={1}
                              opacity={0.92}
                              listening={false}
                            />
                            {opacityKfs.map((kf) => {
                              let kx = Math.max(6, Math.min(w - 6, kf.timeOffsetSec * zoomPxPerSec));
                              let ky = yForOpacity(kf.value);
                              if (
                                durReserveRight > 0 &&
                                kx < durReserveRight + 4 &&
                                ky >= line2Y - 3 &&
                                ky <= line2Y + 13
                              ) {
                                if (h - 4 > line2Y + 13) {
                                  ky = h - 4;
                                } else {
                                  kx = Math.min(w - 6, durReserveRight + 4);
                                }
                              }
                              return (
                                <KonvaPolygon
                                  key={`op-kf-${kf.id}`}
                                  x={kx}
                                  y={ky}
                                  sides={4}
                                  radius={3}
                                  fill={isSelected ? palette.accent : palette.snapGuide}
                                  stroke={palette.bg}
                                  strokeWidth={1}
                                  listening={false}
                                />
                              );
                            })}
                          </KonvaGroup>
                        );
                      })()}

                    {/* Read-only Non-Opacity/Non-Volume Keyframe Diamonds (positioned clear of duration text on short lanes) */}
                    {(() => {
                      const otherKfs = clip.keyframes.filter(
                        (kf) => kf.property !== 'opacity' && kf.property !== 'volume',
                      );
                      if (otherKfs.length === 0) return null;
                      const isAudio = lane.track.kind === 'audio';
                      const line2Y = h <= 36 ? 18 : 20;
                      const secondLineText = formatClipSecondLine(clip, shotDisplay);
                      const durReserveRight =
                        !isAudio && !clip.appLink && w > 56
                          ? Math.min(w - 14, 10 + Math.ceil(secondLineText.length * 6.8) + 8)
                          : 0;
                      const diamondY = h - 5;
                      const collidesVertically = !isAudio && diamondY - 3 < line2Y + 12;
                      const minDiamondX =
                        collidesVertically && durReserveRight > 0
                          ? Math.min(w - 6, durReserveRight + 4)
                          : 6;
                      return otherKfs.map((kf) => {
                        const rawX = Math.max(6, Math.min(w - 6, kf.timeOffsetSec * zoomPxPerSec));
                        const kx = Math.max(minDiamondX, rawX);
                        return (
                          <KonvaPolygon
                            key={kf.id}
                            x={kx}
                            y={diamondY}
                            sides={4}
                            radius={3}
                            fill={palette.snapGuide}
                            stroke={palette.bg}
                            strokeWidth={1}
                            listening={false}
                          />
                        );
                      });
                    })()}
                  </KonvaGroup>
                );
              })}
            </KonvaLayer>
  );
}
