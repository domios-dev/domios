import React from 'react';

import {
  Group as KonvaGroup,
  Layer as KonvaLayer,
  Line as KonvaLine,
  Rect as KonvaRect,
} from 'react-konva';


import '../features/comments/comments.css';
import '../features/generation/generation.css';
import '../features/slots/slots.css';
import '../features/blends/blends.css';


import { useTimelineInteractions } from './useTimelineInteractions';


export function renderTimelineRulerLayer(scope: ReturnType<typeof useTimelineInteractions>) {
  const { trackLayout, isLibraryDragActive, isTrackCompatibleForDrop, dropHover, scrollTop, viewportSize, palette, visibleTicks, timeToViewportX, rulerHeight, audioLane, visibleBeatTicks, commentMode, visibleEffectRegions, selectedEffectRegionId, crossTrackOverlaps, effectRegionIdSet, selectedBlendRegionId } = scope;
  return (
    <KonvaLayer listening>
              {trackLayout.items.map(({ track, y, height }, idx) => {
                const compatible = isLibraryDragActive && isTrackCompatibleForDrop(track);
                const isOver = compatible && dropHover?.trackId === track.id;
                return (
                  <KonvaGroup key={track.id} y={y - scrollTop}>
                    <KonvaRect
                      name="lane-bg"
                      x={0}
                      y={0}
                      width={viewportSize.width}
                      height={height}
                      fill={idx % 2 === 0 ? palette.laneA : palette.laneB}
                      opacity={track.visible ? 1 : 0.5}
                    />
                    {compatible && (
                      <>
                        <KonvaRect
                          x={0}
                          y={1}
                          width={viewportSize.width}
                          height={Math.max(1, height - 2)}
                          fill={palette.surfaceHover}
                          opacity={isOver ? 0.9 : 0.4}
                          listening={false}
                        />
                        <KonvaRect
                          x={1}
                          y={1}
                          width={Math.max(1, viewportSize.width - 2)}
                          height={Math.max(1, height - 2)}
                          fill="transparent"
                          stroke={isOver ? palette.accent : palette.borderDefault}
                          strokeWidth={1}
                          opacity={isOver ? 0.85 : 0.65}
                          dash={isOver ? undefined : [6, 4]}
                          listening={false}
                        />
                      </>
                    )}
                    <KonvaLine
                      points={[0, height, viewportSize.width, height]}
                      stroke={palette.border}
                      strokeWidth={1}
                      listening={false}
                    />
                  </KonvaGroup>
                );
              })}

              {/* Gridlines */}
              {visibleTicks.map((sec) => {
                const vx = timeToViewportX(sec);
                return (
                  <KonvaLine
                    key={`grid-${sec}`}
                    points={[vx, rulerHeight, vx, viewportSize.height]}
                    stroke={palette.grid}
                    strokeWidth={1}
                    listening={false}
                  />
                );
              })}

              {/* Subtle Beat-Grid Ticks on Audio Track */}
              {audioLane &&
                visibleBeatTicks.map((beatSec, idx) => {
                  const bx = timeToViewportX(beatSec);
                  const by = audioLane.y - scrollTop;
                  return (
                    <KonvaLine
                      key={`beat-${idx}-${beatSec}`}
                      points={[bx, by + 2, bx, by + audioLane.height - 2]}
                      stroke={palette.tracks.audio.stroke}
                      strokeWidth={1}
                      opacity={0.28}
                      listening={false}
                    />
                  );
                })}

              {/* Non-Colliding Between-Lanes Effect & Blend Brackets (strictly in lane gaps, behind clip bodies) */}
              {!commentMode &&
                visibleEffectRegions.map((item) => {
                  const isSelected = selectedEffectRegionId === item.region.id;
                  const bx1 = Math.max(-2, item.bx);
                  const bx2 = Math.min(viewportSize.width + 2, item.bx + item.bw);
                  if (bx2 <= bx1) return null;
                  const strokeColor = palette.accent;
                  const strokeWidth = isSelected ? 2 : 1.5;
                  const opacity = isSelected ? 0.95 : 0.78;
                  const topY = item.topCapY;
                  const botY = item.botCapY;
                  return (
                    <KonvaGroup key={`fx-gap-${item.region.id}`} listening={false}>
                      {/* Top lane-gap cap */}
                      {topY >= rulerHeight - 2 && topY <= viewportSize.height && (
                        <>
                          <KonvaLine
                            points={[bx1, topY + 1, bx2, topY + 1]}
                            stroke={strokeColor}
                            strokeWidth={strokeWidth}
                            opacity={opacity}
                          />
                          <KonvaLine
                            points={[bx1, topY + 1, bx1, topY + 4.5]}
                            stroke={strokeColor}
                            strokeWidth={strokeWidth}
                            opacity={opacity}
                          />
                          <KonvaLine
                            points={[bx2, topY + 1, bx2, topY + 4.5]}
                            stroke={strokeColor}
                            strokeWidth={strokeWidth}
                            opacity={opacity}
                          />
                        </>
                      )}
                      {/* Inter-lane gap seams + gap-only vertical ticks (never crossing clip bodies/text) */}
                      {item.gapSeams.map((seamY, idx) =>
                        seamY >= rulerHeight && seamY <= viewportSize.height ? (
                          <React.Fragment key={`fx-seam-${item.region.id}-${idx}`}>
                            <KonvaLine
                              points={[bx1, seamY, bx2, seamY]}
                              stroke={strokeColor}
                              strokeWidth={strokeWidth}
                              opacity={opacity}
                            />
                            <KonvaLine
                              points={[bx1, seamY - 4, bx1, seamY + 4]}
                              stroke={strokeColor}
                              strokeWidth={strokeWidth}
                              opacity={opacity}
                            />
                            <KonvaLine
                              points={[bx2, seamY - 4, bx2, seamY + 4]}
                              stroke={strokeColor}
                              strokeWidth={strokeWidth}
                              opacity={opacity}
                            />
                          </React.Fragment>
                        ) : null,
                      )}
                      {/* Bottom lane-gap cap */}
                      {botY >= rulerHeight && botY <= viewportSize.height + 2 && (
                        <>
                          <KonvaLine
                            points={[bx1, botY - 1, bx2, botY - 1]}
                            stroke={strokeColor}
                            strokeWidth={strokeWidth}
                            opacity={opacity}
                          />
                          <KonvaLine
                            points={[bx1, botY - 4.5, bx1, botY - 1]}
                            stroke={strokeColor}
                            strokeWidth={strokeWidth}
                            opacity={opacity}
                          />
                          <KonvaLine
                            points={[bx2, botY - 4.5, bx2, botY - 1]}
                            stroke={strokeColor}
                            strokeWidth={strokeWidth}
                            opacity={opacity}
                          />
                        </>
                      )}
                    </KonvaGroup>
                  );
                })}

              {!commentMode &&
                crossTrackOverlaps.map((ov) => {
                  if (ov.region && effectRegionIdSet.has(ov.region.id)) return null;
                  const bx1 = Math.max(-2, ov.bx);
                  const bx2 = Math.min(viewportSize.width + 2, ov.bx + ov.bw);
                  if (bx2 <= bx1) return null;
                  const hasRegion = Boolean(ov.region);
                  const isSelected = Boolean(ov.region && selectedBlendRegionId === ov.region.id);
                  const strokeColor = hasRegion ? palette.accent : palette.borderDefault;
                  const strokeWidth = isSelected ? 2 : hasRegion ? 1.5 : 1;
                  const opacity = isSelected ? 0.95 : hasRegion ? 0.72 : 0.45;
                  return (
                    <KonvaGroup key={`ov-gap-${ov.id}`} listening={false}>
                      {ov.gapSeams.map((seamY, idx) =>
                        seamY >= rulerHeight && seamY <= viewportSize.height ? (
                          <React.Fragment key={`ov-seam-${ov.id}-${idx}`}>
                            <KonvaLine
                              points={[bx1, seamY, bx2, seamY]}
                              stroke={strokeColor}
                              strokeWidth={strokeWidth}
                              opacity={opacity}
                            />
                            <KonvaLine
                              points={[bx1, seamY - 4, bx1, seamY + 4]}
                              stroke={strokeColor}
                              strokeWidth={strokeWidth}
                              opacity={opacity}
                            />
                            <KonvaLine
                              points={[bx2, seamY - 4, bx2, seamY + 4]}
                              stroke={strokeColor}
                              strokeWidth={strokeWidth}
                              opacity={opacity}
                            />
                          </React.Fragment>
                        ) : null,
                      )}
                    </KonvaGroup>
                  );
                })}
            </KonvaLayer>
  );
}
