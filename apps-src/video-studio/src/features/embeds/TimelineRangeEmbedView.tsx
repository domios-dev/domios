import React, { useMemo, useState } from 'react';
import { IconExternalLink } from '@tabler/icons-react';
import type { ProjectState, TimelineTrackKind } from '../../shared/schema';
import { openEmbedInApp, type ParsedEmbedRoute } from './embed-bridge';
import {
  formatEmbedTime,
  selectTimelineRangeForEmbed,
  type EmbedTimelineClipSlice,
} from './embed-selectors';

export interface TimelineRangeEmbedViewProps {
  project: ProjectState;
  route: ParsedEmbedRoute;
}

function getLaneCssVars(kind: TimelineTrackKind): React.CSSProperties {
  const strokeVar =
    kind === 'scene3d'
      ? 'var(--vs-track-scene3d, #a855f7)'
      : kind === 'overlay'
        ? 'var(--vs-track-overlay, #06b6d4)'
        : kind === 'caption'
          ? 'var(--vs-track-caption, #f59e0b)'
          : kind === 'audio'
            ? 'var(--vs-track-audio, #22c55e)'
            : 'var(--vs-track-video, #3b82f6)';
  const fillVar =
    kind === 'scene3d'
      ? 'color-mix(in srgb, var(--vs-track-scene3d, #a855f7) 18%, transparent)'
      : kind === 'overlay'
        ? 'color-mix(in srgb, var(--vs-track-overlay, #06b6d4) 18%, transparent)'
        : kind === 'caption'
          ? 'color-mix(in srgb, var(--vs-track-caption, #f59e0b) 18%, transparent)'
          : kind === 'audio'
            ? 'color-mix(in srgb, var(--vs-track-audio, #22c55e) 18%, transparent)'
            : 'color-mix(in srgb, var(--vs-track-video, #3b82f6) 18%, transparent)';
  return {
    '--embed-lane-stroke': strokeVar,
    '--embed-lane-fill': fillVar,
  } as React.CSSProperties;
}

export const TimelineRangeEmbedView: React.FC<TimelineRangeEmbedViewProps> = ({
  project,
  route,
}) => {
  const rawStart = Number(route.params.startSec);
  const rawEnd = Number(route.params.endSec);

  const range = useMemo(
    () => selectTimelineRangeForEmbed(project, rawStart, rawEnd),
    [project, rawStart, rawEnd],
  );

  const allSlices = useMemo(
    () => range.lanes.flatMap((l) => l.clips),
    [range.lanes],
  );
  const [selectedClipId, setSelectedClipId] = useState<string | null>(
    () => allSlices[0]?.clipId ?? null,
  );

  const selectedSlice: EmbedTimelineClipSlice | null =
    allSlices.find((c) => c.clipId === selectedClipId) ?? allSlices[0] ?? null;

  const slug = project.metadata.slug;

  return (
    <div
      className="vs-embed-body"
      data-testid="embed-view-timeline-range"
      data-agent-id="embed:timeline-range"
    >
      <div className="vs-embed-tl-wrap">
        {/* Time Ruler */}
        <div className="vs-embed-tl-ruler" aria-label="Timeline range ruler">
          <div className="vs-embed-tl-label-col vs-mono">
            {formatEmbedTime(range.startSec)}–{formatEmbedTime(range.endSec)}
          </div>
          <div className="vs-embed-tl-ruler-track">
            {range.ticks.map((tick) => (
              <span
                key={tick.sec}
                className="vs-embed-tl-tick"
                style={{ left: `${tick.pct.toFixed(2)}%` }}
              >
                {tick.label}
              </span>
            ))}
          </div>
        </div>

        {/* Lanes */}
        <div className="vs-embed-tl-lanes" role="list" aria-label="Timeline tracks">
          {range.lanes.map((lane) => (
            <div
              key={lane.trackId}
              role="listitem"
              className="vs-embed-tl-lane"
              data-agent-id={`track:${lane.trackId}`}
              style={getLaneCssVars(lane.kind)}
            >
              <div className="vs-embed-tl-label-col" title={lane.name}>
                {lane.name}
              </div>
              <div className="vs-embed-tl-lane-track">
                {lane.clips.map((clip) => {
                  const isSelected = selectedSlice?.clipId === clip.clipId;
                  return (
                    <button
                      key={clip.clipId}
                      type="button"
                      data-testid={`embed-tl-clip-${clip.clipId}`}
                      data-agent-id={clip.shotId || clip.clipId}
                      aria-pressed={isSelected}
                      aria-label={`${clip.name} (${formatEmbedTime(clip.startSec)} to ${formatEmbedTime(clip.endSec)})${clip.statusLabel ? `, ${clip.statusLabel}` : ''}`}
                      className={`vs-embed-tl-clip${clip.isUnrenderedSocket ? ' is-socket' : ''}${isSelected ? ' is-selected' : ''}`}
                      style={{
                        left: `${clip.leftPct.toFixed(2)}%`,
                        width: `${clip.widthPct.toFixed(2)}%`,
                      }}
                      onClick={() => setSelectedClipId(clip.clipId)}
                    >
                      {clip.statusDotClass && (
                        <span
                          className={`vs-status-dot ${clip.statusDotClass}`}
                          aria-hidden="true"
                        />
                      )}
                      <span className="truncate">{clip.name}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Compact Selected Clip Footer */}
      <div className="vs-embed-tl-footer">
        {selectedSlice ? (
          <span className="vs-embed-sub">
            <strong style={{ color: 'var(--ct-fg, var(--vs-fg))', fontWeight: 600 }}>
              {selectedSlice.name}
            </strong>{' '}
            ·{' '}
            <span className="vs-mono">
              {formatEmbedTime(selectedSlice.startSec)}–{formatEmbedTime(selectedSlice.endSec)}
            </span>
            {selectedSlice.statusLabel ? ` · ${selectedSlice.statusLabel}` : ''}
          </span>
        ) : (
          <span className="vs-embed-sub">No clips in this time range.</span>
        )}

        {!route.readOnly && (
          <button
            type="button"
            className="vs-embed-btn"
            data-testid="embed-tl-open-btn"
            aria-label="Open timeline range in Video Studio"
            onClick={() =>
              void openEmbedInApp({
                readOnly: route.readOnly,
                object: selectedSlice?.shotId || slug,
                project: slug,
                view: 'timeline-range',
                extra: {
                  startSec: range.startSec,
                  endSec: range.endSec,
                  clipId: selectedSlice?.clipId ?? null,
                },
              })
            }
          >
            <IconExternalLink size={12} stroke={1.8} />
            <span>Open</span>
          </button>
        )}
      </div>
    </div>
  );
};

export default TimelineRangeEmbedView;
