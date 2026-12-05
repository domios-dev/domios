

import {
  Group as KonvaGroup,
  Layer as KonvaLayer,
  Line as KonvaLine,
  Rect as KonvaRect,
  Text as KonvaText,
} from 'react-konva';


import '../features/comments/comments.css';
import '../features/generation/generation.css';
import '../features/slots/slots.css';
import '../features/blends/blends.css';

import { RULER_HEIGHT, formatRulerLabel } from './timeline-model';


import { useTimelineInteractions } from './useTimelineInteractions';


export function renderTimelineMarkerLayer(scope: ReturnType<typeof useTimelineInteractions>) {
  const { hoveredCommentBand, timeToViewportX, zoomPxPerSec, trackLayoutById, scrollTop, rulerHeight, viewportSize, palette, activeCommentBand, dropHover, draggingLibraryItem, hasRulerEffectBand, visibleBeatMarkers, visibleBarSecSet, barRulerLayout, visibleBarMarkers, visibleTicks, playheadViewportX } = scope;
  return (
    <KonvaLayer>
              {/* Hovered Comment Range Band (8% accent) */}
              {hoveredCommentBand &&
                (() => {
                  const bx = timeToViewportX(hoveredCommentBand.tIn);
                  const bw = Math.max(
                    4,
                    (hoveredCommentBand.tOut - hoveredCommentBand.tIn) * zoomPxPerSec,
                  );
                  const lane = hoveredCommentBand.trackId
                    ? trackLayoutById.get(hoveredCommentBand.trackId)
                    : null;
                  const by = lane ? lane.y - scrollTop : rulerHeight;
                  const bh = lane ? lane.height : Math.max(0, viewportSize.height - rulerHeight);
                  return (
                    <KonvaRect
                      x={bx}
                      y={by}
                      width={bw}
                      height={bh}
                      fill={palette.accent}
                      opacity={0.08}
                      listening={false}
                    />
                  );
                })()}

              {/* Active Comment Selection Band (12% accent) */}
              {activeCommentBand &&
                (() => {
                  const bx = timeToViewportX(activeCommentBand.tIn);
                  const bw = Math.max(
                    4,
                    (activeCommentBand.tOut - activeCommentBand.tIn) * zoomPxPerSec,
                  );
                  const lane = activeCommentBand.trackId
                    ? trackLayoutById.get(activeCommentBand.trackId)
                    : null;
                  const by = lane ? lane.y - scrollTop : rulerHeight;
                  const bh = lane ? lane.height : Math.max(0, viewportSize.height - rulerHeight);
                  return (
                    <KonvaGroup listening={false}>
                      <KonvaRect
                        x={bx}
                        y={by}
                        width={bw}
                        height={bh}
                        fill={palette.accent}
                        opacity={0.12}
                      />
                      <KonvaLine
                        points={[bx, by, bx, by + bh]}
                        stroke={palette.accent}
                        strokeWidth={1.5}
                        opacity={0.85}
                      />
                      <KonvaLine
                        points={[bx + bw, by, bx + bw, by + bh]}
                        stroke={palette.accent}
                        strokeWidth={1.5}
                        opacity={0.85}
                      />
                    </KonvaGroup>
                  );
                })()}

              {/* Library Drop Ghost Clip Rectangle + Insertion Line (on compatible hovered track) */}
              {dropHover && dropHover.compatible && dropHover.trackId && (() => {
                const lane = trackLayoutById.get(dropHover.trackId);
                if (!lane) return null;
                const dx = timeToViewportX(dropHover.timeSec);
                const dy = lane.y - scrollTop;
                const ghostDur = Math.max(1, draggingLibraryItem?.durationSec ?? 5);
                const ghostW = Math.max(36, ghostDur * zoomPxPerSec);
                const laneStroke = palette.tracks[lane.track.kind].stroke;
                return (
                  <KonvaGroup listening={false}>
                    <KonvaRect
                      x={dx}
                      y={dy + 5}
                      width={ghostW}
                      height={Math.max(16, lane.height - 10)}
                      cornerRadius={6}
                      fill={palette.surfaceHover}
                      opacity={0.72}
                      stroke={palette.accent}
                      strokeWidth={1.5}
                      dash={[5, 4]}
                    />
                    <KonvaLine
                      points={[dx, dy, dx, dy + lane.height]}
                      stroke={palette.accent}
                      strokeWidth={2}
                    />
                    {draggingLibraryItem?.name && (
                      <KonvaText
                        x={dx + 8}
                        y={dy + 11}
                        width={Math.max(16, ghostW - 16)}
                        text={draggingLibraryItem.name}
                        fontSize={11}
                        fill={laneStroke}
                        ellipsis
                        wrap="none"
                      />
                    )}
                  </KonvaGroup>
                );
              })()}

              {/* Ruler Bar (+ dedicated Effect Region Ruler Band when effect/blend regions exist) */}
              <KonvaRect
                x={0}
                y={0}
                width={viewportSize.width}
                height={rulerHeight}
                fill={palette.rulerBg}
              />
              <KonvaLine
                points={[0, RULER_HEIGHT, viewportSize.width, RULER_HEIGHT]}
                stroke={palette.border}
                strokeWidth={1}
                listening={false}
              />
              {hasRulerEffectBand && (
                <KonvaLine
                  points={[0, rulerHeight, viewportSize.width, rulerHeight]}
                  stroke={palette.border}
                  strokeWidth={1}
                  listening={false}
                />
              )}

              {/* Neutral Bar & Beat Ticks in Ruler (strictly --ct-muted-fg; never cross Bar N text) */}
              {visibleBeatMarkers.map(({ sec, isBar }, idx) => {
                const isLabeledBar = isBar && visibleBarSecSet.has(sec);
                if (!isLabeledBar && !isBar && barRulerLayout.beatWidthPx < 8) return null;
                const vx = timeToViewportX(sec);
                const points = isLabeledBar
                  ? [vx, 0, vx, 11]
                  : isBar
                    ? [vx, RULER_HEIGHT - 7, vx, RULER_HEIGHT]
                    : [vx, RULER_HEIGHT - 4, vx, RULER_HEIGHT];
                return (
                  <KonvaLine
                    key={`ruler-beat-${idx}-${sec}`}
                    points={points}
                    stroke={palette.muted}
                    strokeWidth={isLabeledBar ? 1.5 : 1}
                    opacity={isLabeledBar ? 0.78 : isBar ? 0.45 : 0.28}
                    listening={false}
                  />
                );
              })}

              {/* Bars Ruler Labels (fixed power-of-2 step, neutral --ct-muted-fg, clear of all ticks) */}
              {visibleBarMarkers.map(({ barNumber, sec }) => {
                const vx = timeToViewportX(sec);
                return (
                  <KonvaGroup key={`bar-${barNumber}`} x={vx} listening={false}>
                    <KonvaText
                      x={5}
                      y={2}
                      text={`Bar ${barNumber}`}
                      fontSize={10}
                      fill={palette.muted}
                      opacity={0.85}
                    />
                  </KonvaGroup>
                );
              })}

              {/* Virtualized Ruler Ticks & Labels (m:ss clear above bottom seam playhead cap) */}
              {visibleTicks.map((sec) => {
                const vx = timeToViewportX(sec);
                const hasBars = visibleBarMarkers.length > 0;
                return (
                  <KonvaGroup key={`tick-${sec}`} x={vx} listening={false}>
                    <KonvaLine
                      points={[0, RULER_HEIGHT - 5, 0, RULER_HEIGHT]}
                      stroke={palette.muted}
                      strokeWidth={1}
                      opacity={0.65}
                    />
                    <KonvaText
                      x={4}
                      y={hasBars ? 15 : 10}
                      text={formatRulerLabel(sec)}
                      fontSize={11}
                      fill={palette.muted}
                    />
                  </KonvaGroup>
                );
              })}

              {/* Accent Playhead Needle + Compact Seam Cap (anchored at bottom ruler seam, never covers time text) */}
              {playheadViewportX >= -12 &&
                playheadViewportX <= viewportSize.width + 12 && (
                  <KonvaGroup x={playheadViewportX} listening={false}>
                    <KonvaLine
                      points={[0, RULER_HEIGHT, 0, viewportSize.height]}
                      stroke={palette.playhead}
                      strokeWidth={2}
                    />
                    <KonvaLine
                      points={[-5, RULER_HEIGHT - 6, 5, RULER_HEIGHT - 6, 0, RULER_HEIGHT]}
                      closed
                      fill={palette.playhead}
                    />
                  </KonvaGroup>
                )}
            </KonvaLayer>
  );
}
