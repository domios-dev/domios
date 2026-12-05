import React, {
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { IconDots, IconPlayerPause, IconPlayerPlay } from '@tabler/icons-react';


import './LibraryView.css';

import {
  formatRenderSize,
  formatRenderDateEnUs,
  formatMusicLockBadge,
  formatLibraryDuration,
  formatLibraryItemMeta,
  formatGenerationStatusLabel,
  isItemVideoPreviewable,
  isItemAudioPreviewable,
  isItemImageLike,
  resolveItemStreamUrl,
  resolveItemThumbUrl,
  resolveTrackHue,
  sampleWaveformBars,
  renderKindIcon,
} from './library-model';
import type { LibraryViewItem } from './library-model';

export interface LibraryTileProps {
  projectSlug: string;
  item: LibraryViewItem;
  isRenderTile?: boolean;
  selected: boolean;
  isPlaying: boolean;
  thumbFailed: boolean;
  onThumbError: (id: string) => void;
  onClick: (item: LibraryViewItem, e: React.MouseEvent<HTMLDivElement>) => void;
  onDoubleClick: (item: LibraryViewItem) => void;
  onToggleInlinePlay: (item: LibraryViewItem, startRatio?: number) => void;
  onStopInlinePlay: (id: string) => void;
  onDragStart: (item: LibraryViewItem, e: React.DragEvent<HTMLDivElement>) => void;
  onDragEnd?: () => void;
  onOpenContextMenu: (item: LibraryViewItem, pos: { x: number; y: number }) => void;
  registerAudioTime?: (id: string) => number;
}

export const LibraryTile: React.FC<LibraryTileProps> = ({
  projectSlug,
  item,
  isRenderTile = false,
  selected,
  isPlaying,
  thumbFailed,
  onThumbError,
  onClick,
  onDoubleClick,
  onToggleInlinePlay,
  onStopInlinePlay,
  onDragStart,
  onDragEnd,
  onOpenContextMenu,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [hoverScrubRatio, setHoverScrubRatio] = useState<number | null>(null);
  const [videoErrored, setVideoErrored] = useState(false);

  const isVideo = isItemVideoPreviewable(item);
  const isAudio = isItemAudioPreviewable(item);
  const isSceneScrubbable = item.kind === 'scene' && isVideo;
  const supportsHoverScrub = (isVideo || isSceneScrubbable || isAudio) && !isItemImageLike(item);

  const streamUrl = useMemo(() => resolveItemStreamUrl(projectSlug, item), [projectSlug, item]);
  const thumbUrl = useMemo(() => {
    if (thumbFailed) return null;
    return resolveItemThumbUrl(projectSlug, item);
  }, [projectSlug, item, thumbFailed]);

  const isGenerating =
    item.generation?.status === 'running' || item.generation?.status === 'queued';
  const trackHue = resolveTrackHue(item);

  const waveformBars = useMemo(
    () => (isAudio ? sampleWaveformBars(item.waveformPeaks, item.id, 28) : []),
    [isAudio, item.waveformPeaks, item.id],
  );

  // Sync inline video playback with sound (mutually exclusive at parent level)
  useEffect(() => {
    const vid = videoRef.current;
    if (!vid || !isVideo) return;
    if (isPlaying) {
      vid.muted = false;
      const playPromise = vid.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(() => {
          // Ignore autoplay restriction if user gesture expired
        });
      }
    } else {
      vid.pause();
      vid.muted = true;
    }
  }, [isPlaying, isVideo]);

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!supportsHoverScrub) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    setHoverScrubRatio(ratio);

    // Silent scrub for video / scene / render (no autoplay)
    if (isVideo && !isPlaying && videoRef.current) {
      const vid = videoRef.current;
      const dur = Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : item.durationSec ?? 0;
      if (dur > 0) {
        vid.muted = true;
        try {
          vid.currentTime = ratio * dur;
        } catch {
          // Ignore seek errors before metadata is ready
        }
      }
    }
  };

  const handlePointerLeave = () => {
    setHoverScrubRatio(null);
    if (isPlaying && isVideo) {
      onStopInlinePlay(item.id);
    }
  };

  const handleThumbClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (isAudio) {
      const rect = e.currentTarget.getBoundingClientRect();
      const ratio =
        rect.width > 0 ? Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) : 0;
      onToggleInlinePlay(item, ratio);
    }
  };

  const showVideoElement = isVideo && Boolean(streamUrl) && !videoErrored && (hoverScrubRatio !== null || isPlaying);
  const musicLock = isRenderTile ? formatMusicLockBadge(item.musicLockState) : null;
  const aspectLabel = item.aspect || (item.width && item.height ? `${item.width}×${item.height}` : null);
  const renderDuration =
    typeof item.durationSec === 'number' && Number.isFinite(item.durationSec)
      ? formatLibraryDuration(item.durationSec)
      : null;
  const renderSpecsLine = [
    aspectLabel,
    item.fps ? `${item.fps} fps` : null,
    renderDuration,
  ]
    .filter(Boolean)
    .join(' · ');
  const renderSize = formatRenderSize(item.sizeBytes);
  const renderDate = formatRenderDateEnUs(item.exportedAt || item.addedAt);
  const renderProjectLabel = item.projectTitle || item.projectSlug || projectSlug;

  return (
    <div
      role="option"
      aria-selected={selected}
      aria-label={`${item.name} (${item.kind})`}
      tabIndex={-1}
      draggable
      data-agent-id={`media:${item.id}`}
      data-library-item-id={item.id}
      data-library-kind={item.kind}
      data-track-hue={trackHue}
      className={[
        'vs-library-tile',
        selected ? 'is-selected' : '',
        isGenerating ? 'is-generating' : '',
        isPlaying ? 'is-playing' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      onClick={(e) => onClick(item, e)}
      onDoubleClick={() => onDoubleClick(item)}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onOpenContextMenu(item, { x: e.clientX, y: e.clientY });
      }}
      onDragStart={(e) => onDragStart(item, e)}
      onDragEnd={() => onDragEnd?.()}
      onPointerLeave={handlePointerLeave}
    >
      <div
        className="vs-library-thumb-frame"
        onPointerMove={handlePointerMove}
        onClick={isAudio ? handleThumbClick : undefined}
      >
        {isAudio ? (
          <div className="vs-library-waveform" aria-hidden="true">
            {waveformBars.map((height, idx) => {
              const barRatio = (idx + 0.5) / waveformBars.length;
              const isPlayed = hoverScrubRatio !== null && barRatio <= hoverScrubRatio;
              return (
                <span
                  key={idx}
                  className={`vs-library-waveform-bar${isPlayed ? ' is-played' : ''}`}
                  style={{ height: `${Math.round(height * 100)}%` }}
                />
              );
            })}
          </div>
        ) : showVideoElement && streamUrl ? (
          <video
            ref={videoRef}
            src={streamUrl}
            poster={thumbUrl ?? undefined}
            muted={!isPlaying}
            playsInline
            preload="metadata"
            className="vs-library-media"
            onError={() => setVideoErrored(true)}
            onEnded={() => onStopInlinePlay(item.id)}
          />
        ) : thumbUrl ? (
          <img
            src={thumbUrl}
            alt={item.name}
            loading="eager"
            className="vs-library-media"
            onError={() => onThumbError(item.id)}
          />
        ) : (
          <span className="vs-library-fallback-icon" aria-hidden="true">
            {renderKindIcon(item.kind, 20)}
          </span>
        )}

        {/* 1px silent hover scrub line (video / scene / render / audio; never images) */}
        {supportsHoverScrub && hoverScrubRatio !== null && (
          <span
            className="vs-library-scrub-line"
            style={{ left: `${hoverScrubRatio * 100}%` }}
            aria-hidden="true"
          />
        )}

        {/* Transient hover/focus overflow menu trigger ("⋯") */}
        <button
          type="button"
          className="vs-library-menu-btn"
          aria-label={`More actions for ${item.name}`}
          onClick={(e) => {
            e.stopPropagation();
            const rect = e.currentTarget.getBoundingClientRect();
            onOpenContextMenu(item, { x: rect.left, y: rect.bottom + 4 });
          }}
        >
          <IconDots size={14} stroke={1.75} />
        </button>

        {/* Transient hover play glyph for playable items */}
        {(isVideo || isAudio) && streamUrl && (
          <button
            type="button"
            className="vs-library-play-glyph"
            aria-label={isPlaying ? `Stop ${item.name}` : `Play ${item.name}`}
            onClick={(e) => {
              e.stopPropagation();
              onToggleInlinePlay(item, hoverScrubRatio ?? undefined);
            }}
          >
            {isPlaying ? (
              <IconPlayerPause size={13} stroke={1.75} />
            ) : (
              <IconPlayerPlay size={13} stroke={1.75} />
            )}
          </button>
        )}
      </div>

      {isRenderTile ? (
        <div className="vs-library-render-meta-stack">
          <div className="vs-library-render-row">
            <span className="vs-library-render-dest" title={item.destinationName || item.name}>
              {item.destinationName || item.name}
            </span>
          </div>
          {renderSpecsLine && (
            <div className="vs-library-render-row">
              <span className="vs-library-render-specs vs-mono" title={renderSpecsLine}>
                {renderSpecsLine}
              </span>
            </div>
          )}
          <div className="vs-library-render-row">
            <span
              className="vs-library-render-project"
              title={
                typeof item.projectRevision === 'number'
                  ? `${renderProjectLabel} · r${item.projectRevision}`
                  : renderProjectLabel
              }
            >
              {renderProjectLabel}
              {typeof item.projectRevision === 'number' ? (
                <span className="vs-mono"> · r{item.projectRevision}</span>
              ) : null}
            </span>
          </div>
          <div className="vs-library-render-row">
            <span
              className="vs-library-render-date-size"
              title={[renderDate, renderSize].filter(Boolean).join(' · ')}
            >
              {renderDate}
              {renderSize ? <span className="vs-mono"> · {renderSize}</span> : null}
            </span>
            {musicLock && (
              <span className="vs-library-render-lock" title="Music lock state">
                <span className={`vs-status-dot ${musicLock.dotClass}`} aria-hidden="true" />
                <span>{musicLock.label}</span>
              </span>
            )}
          </div>
        </div>
      ) : (
        <div className="vs-library-tile-info">
          <span className="vs-library-tile-title" title={item.name}>
            {item.name}
          </span>

          {isGenerating && item.generation ? (
            <span className="vs-library-gen-status">
              <span className="vs-library-gen-dot" aria-hidden="true" />
              <span>{formatGenerationStatusLabel(item.generation)}</span>
            </span>
          ) : item.generation?.status === 'failed' ? (
            <span className="vs-library-gen-status">
              <span className="vs-library-gen-dot is-failed" aria-hidden="true" />
              <span>Failed</span>
            </span>
          ) : (
            <span className="vs-library-tile-meta">{formatLibraryItemMeta(item)}</span>
          )}
        </div>
      )}
    </div>
  );
};
