import React from 'react';
import {
  IconDots,
  IconFrame,
  IconMovie,
  IconPlayerPause,
  IconPlayerPlay,
  IconPlayerSkipBack,
  IconPlayerSkipForward,
  IconVolume,
  IconVolumeOff,
} from '@tabler/icons-react';
import { type AspectRatio } from '../shared/schema';

import { getMediaStreamUrl } from '../state/studio-store';
import { CommentOverlay } from '../features/comments/CommentOverlay';
import '../features/blends/blends.css';

import '../features/generation/generation.css';


import '../features/slots/slots.css';
import { MediaContextMenu } from '../features/library/MediaContextMenu';

import { MaskOverlayHandles } from '../features/compositing/MaskOverlayHandles';


import { formatTransportTime, AudioClipSink } from './preview-media';
import type { PreviewPlayerProps } from './preview-media';
import { PreviewMetricRuler } from './preview-ruler-compositor';

export * from './preview-media';

import { usePreviewBase } from './usePreviewBase';
import { usePreviewLayers } from './usePreviewLayers';

export const PreviewPlayer: React.FC<PreviewPlayerProps> = (props) => {
  const base = usePreviewBase(props);
  const scope = usePreviewLayers(base);
  const {
    stageRootRef,
    aspectRatio,
    contentTheme,
    isTransparentStage,
    captureMode,
    topClipUnderPlayhead,
    openPreviewMediaMenu,
    stageDims,
    stageBg,
    renderFinalWithOptionalReveal,
    selectedMaskedLayer,
    activeCaptions,
    hasActiveCaptionOverlayClip,
    captionMarginBottomPx,
    stageScale,
    captionBackCss,
    captionPrimaryCss,
    captionStyle,
    captionFontPx,
    captionOutlineCss,
    showSafeGuides,
    safeGuidePresetLabel,
    actionSafeRect,
    titleSafeRect,
    activeSafeZone,
    threadsGuidePreset,
    audioLayers,
    projectSlug,
    isPlaying,
    shuttleRate,
    stageContainerRef,
    isEmptyProject,
    setViewportMode,
    playheadSec,
    totalDurationSec,
    fps,
    activeProject,
    setPlayheadSec,
    pause,
    stepFrames,
    togglePlay,
    setThreadsGuidePreset,
    setAspectRatio,
    toggleSafeGuides,
    previewMuted,
    togglePreviewMuted,
    mediaMenu,
    setMediaMenu,
    openInLibrary,
    showToast,
  } = scope;

  const stageElement = (
    <div
      ref={stageRootRef}
      data-testid="preview-stage"
      data-agent-id="player-stage"
      data-aspect-ratio={aspectRatio}
      data-content-theme={contentTheme}
      data-view-mode="final"
      className={isTransparentStage && !captureMode ? 'vs-stage-checker' : undefined}
      onContextMenu={(e) => {
        if (captureMode || !topClipUnderPlayhead) return;
        e.preventDefault();
        openPreviewMediaMenu(e.clientX, e.clientY);
      }}
      style={{
        position: 'relative',
        width: `${stageDims.width}px`,
        height: `${stageDims.height}px`,
        backgroundColor: stageBg,
        overflow: 'hidden',
        borderRadius: captureMode ? 0 : '2px',
        boxShadow: captureMode ? 'none' : '0 0 0 1px var(--vs-border-subtle)',
      }}
    >
      {/* Final Cut Visual Stack (always renders final cut; take/guide compare lives in TakesCompareModal) */}
      {renderFinalWithOptionalReveal(stageDims, 'main')}

      {/* Selected-Only Read-Only SVG Mask Outlines & Handles (zero banners; NEVER rendered in captureMode) */}
      {selectedMaskedLayer && !captureMode && (
        <MaskOverlayHandles
          clipId={selectedMaskedLayer.clipId}
          masks={selectedMaskedLayer.masks}
          width={stageDims.width}
          height={stageDims.height}
        />
      )}

      {/* Synchronized Captions Overlay (skipped when an HTML caption overlay clip renders captions) */}
      {activeCaptions.length > 0 && !hasActiveCaptionOverlayClip && (
        <div
          data-testid="caption-overlay"
          style={{
            position: 'absolute',
            left: '6%',
            right: '6%',
            bottom: `${captionMarginBottomPx}px`,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: '4px',
            pointerEvents: 'none',
            zIndex: 30,
          }}
        >
          {activeCaptions.map((cue) => (
            <div
              key={cue.id}
              style={{
                padding: `${Math.max(4, Math.round(8 * stageScale))}px ${Math.max(10, Math.round(18 * stageScale))}px`,
                borderRadius: `${Math.max(4, Math.round(6 * stageScale))}px`,
                background: captionBackCss,
                color: captionPrimaryCss,
                fontFamily: captionStyle.fontName,
                fontSize: `${captionFontPx}px`,
                fontWeight: 600,
                lineHeight: 1.35,
                textAlign: 'center',
                maxWidth: '92%',
                textShadow:
                  captionStyle.outline > 0 || captionStyle.shadow > 0
                    ? `0 ${Math.max(1, Math.round(captionStyle.shadow * stageScale))}px ${Math.max(2, Math.round(captionStyle.outline * 2 * stageScale))}px ${captionOutlineCss}`
                    : 'none',
              }}
            >
              {cue.text}
            </div>
          ))}
        </div>
      )}

      {/* Aspect-Accurate Safe-Area Framing Guides (not drawn in captureMode) */}
      {showSafeGuides && !captureMode && (
        <div
          data-testid="preview-safe-guides"
          data-safe-zone={safeGuidePresetLabel}
          style={{
            position: 'absolute',
            inset: 0,
            pointerEvents: 'none',
            zIndex: 40,
          }}
        >
          {/* Outer Action-Safe Guide Rectangle */}
          <div
            data-testid="preview-safe-action"
            style={{
              position: 'absolute',
              top: `${actionSafeRect.top.toFixed(2)}%`,
              bottom: `${actionSafeRect.bottom.toFixed(2)}%`,
              left: `${actionSafeRect.left.toFixed(2)}%`,
              right: `${actionSafeRect.right.toFixed(2)}%`,
              border: '1.5px dashed var(--vs-yellow)',
              boxShadow:
                '0 0 0 1px rgba(0, 0, 0, 0.58), inset 0 0 0 1px rgba(0, 0, 0, 0.42)',
            }}
          >
            <span
              style={{
                position: 'absolute',
                top: '5px',
                left: '6px',
                padding: '1px 5px',
                borderRadius: '3px',
                background: 'var(--vs-media-scrim)',
                color: 'white',
                fontSize: '11px',
                lineHeight: 1.25,
                whiteSpace: 'nowrap',
              }}
            >
              Action safe ({safeGuidePresetLabel})
            </span>
          </div>

          {/* Inner Title-Safe Guide Rectangle */}
          <div
            data-testid="preview-safe-title"
            style={{
              position: 'absolute',
              top: `${titleSafeRect.top.toFixed(2)}%`,
              bottom: `${titleSafeRect.bottom.toFixed(2)}%`,
              left: `${titleSafeRect.left.toFixed(2)}%`,
              right: `${titleSafeRect.right.toFixed(2)}%`,
              border: '1.5px dashed var(--vs-accent)',
              boxShadow:
                '0 0 0 1px rgba(0, 0, 0, 0.55), inset 0 0 0 1px rgba(0, 0, 0, 0.38)',
            }}
          >
            <span
              style={{
                position: 'absolute',
                bottom: '5px',
                left: '6px',
                padding: '1px 5px',
                borderRadius: '3px',
                background: 'var(--vs-media-scrim)',
                color: 'white',
                fontSize: '11px',
                lineHeight: 1.25,
                whiteSpace: 'nowrap',
              }}
            >
              Title safe
            </span>
          </div>

          {activeSafeZone.innerRect && (
            <div
              data-testid="preview-safe-zone-4x5"
              style={{
                position: 'absolute',
                left: `${((activeSafeZone.innerRect.x / activeSafeZone.width) * 100).toFixed(2)}%`,
                top: `${((activeSafeZone.innerRect.y / activeSafeZone.height) * 100).toFixed(2)}%`,
                width: `${((activeSafeZone.innerRect.width / activeSafeZone.width) * 100).toFixed(2)}%`,
                height: `${((activeSafeZone.innerRect.height / activeSafeZone.height) * 100).toFixed(2)}%`,
                border: '1.5px solid color-mix(in srgb, var(--vs-accent) 88%, white)',
                boxShadow:
                  '0 0 0 1px rgba(0, 0, 0, 0.55), inset 0 0 0 1px rgba(0, 0, 0, 0.35)',
              }}
            >
              <span
                style={{
                  position: 'absolute',
                  bottom: '5px',
                  right: '6px',
                  padding: '1px 5px',
                  borderRadius: '3px',
                  background: 'var(--vs-media-scrim)',
                  color: 'white',
                  fontSize: '11px',
                  lineHeight: 1.25,
                  whiteSpace: 'nowrap',
                }}
              >
                {threadsGuidePreset
                  ? 'Threads 4:5 safe'
                  : activeSafeZone.innerRect.label || '4:5 safe zone'}
              </span>
            </div>
          )}
        </div>
      )}

      {/* Region Feedback Comment Overlay & Frame Pins (NEVER rendered in captureMode / exports) */}
      {!captureMode && (
        <CommentOverlay
          stageRootRef={stageRootRef}
          stageWidth={stageDims.width}
          stageHeight={stageDims.height}
          stageBg={stageBg}
        />
      )}
    </div>
  );

  // Frameless stage for headless Playwright export capture
  if (captureMode) {
    return (
      <div
        style={{
          width: `${stageDims.width}px`,
          height: `${stageDims.height}px`,
          overflow: 'hidden',
          background: stageBg,
        }}
      >
        {stageElement}
      </div>
    );
  }

  return (
    <section
      className="vs-panel flex h-full flex-col overflow-hidden"
      aria-label="Preview player"
      data-agent-id="player"
    >
      {/* Hidden Audio Sinks for Multi-Track Audio Playback */}
      <div className="hidden" aria-hidden="true">
        {audioLayers.map((a) => (
          <AudioClipSink
            key={a.clip.id}
            src={getMediaStreamUrl(projectSlug, a.asset)}
            sourceTimeSec={a.sourceTimeSec}
            isPlaying={isPlaying}
            playbackRate={(a.clip.playbackRate || 1) * shuttleRate}
            volume={a.volume}
            muted={a.muted}
          />
        ))}
      </div>

      {/* Center Letterboxed Stage Viewport (Chrome around Content) */}
      <div
        ref={stageContainerRef}
        className="flex min-h-0 flex-1 items-center justify-center overflow-hidden p-3"
        style={{ background: 'var(--vs-stage-backdrop)' }}
      >
        {isEmptyProject ? (
          <div className="flex flex-col items-center justify-center gap-3 text-center">
            <IconMovie
              size={20}
              stroke={1.75}
              style={{ color: 'var(--vs-muted-fg)' }}
            />
            <p className="m-0 text-[13px]" style={{ color: 'var(--vs-fg)' }}>
              Agents add media and scenes here.
            </p>
            <button
              type="button"
              className="vs-btn"
              onClick={() => setViewportMode('library')}
            >
              Open Library
            </button>
          </div>
        ) : (
          stageElement
        )}
      </div>

      {/* Full-Width Precision Metric-Ruler Scrubber */}
      <PreviewMetricRuler
        playheadSec={playheadSec}
        totalDurationSec={totalDurationSec}
        fps={fps}
        musicLock={activeProject?.musicLock}
        beatGrid={activeProject?.beatGrid}
        onScrub={(nextSec) => setPlayheadSec(nextSec)}
        onStepFrames={(delta) => {
          pause();
          stepFrames(delta);
        }}
      />

      {/* Bottom Transport Bar (36px) */}
      <div
        data-agent-id="transport"
        className="flex shrink-0 items-center justify-between gap-2 px-3"
        style={{
          height: '36px',
          borderTop: '1px solid var(--vs-border-subtle)',
          background: 'var(--vs-titlebar-bg)',
        }}
      >
        {/* Left: Transport controls */}
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            className="vs-btn vs-btn-ghost vs-btn-icon"
            aria-label="Jump to start (Home)"
            title="Jump to start (Home)"
            onClick={() => setPlayheadSec(0)}
          >
            <IconPlayerSkipBack size={16} stroke={1.75} />
          </button>
          <button
            type="button"
            className="vs-btn vs-btn-ghost vs-btn-icon"
            aria-label={isPlaying ? 'Pause (Space)' : 'Play (Space)'}
            title={isPlaying ? 'Pause (Space)' : 'Play (Space)'}
            onClick={togglePlay}
          >
            {isPlaying ? (
              <IconPlayerPause size={16} stroke={1.75} />
            ) : (
              <IconPlayerPlay size={16} stroke={1.75} />
            )}
          </button>
          <button
            type="button"
            className="vs-btn vs-btn-ghost vs-btn-icon"
            aria-label="Jump to end (End)"
            title="Jump to end (End)"
            onClick={() => setPlayheadSec(totalDurationSec)}
          >
            <IconPlayerSkipForward size={16} stroke={1.75} />
          </button>
        </div>

        {/* Center: Clean m:ss Transport Time / Duration Readout */}
        <div className="flex min-w-0 flex-1 items-center justify-center gap-2">
          <span className="vs-mono shrink-0 text-[12px]" data-testid="preview-timecode-current">
            {formatTransportTime(playheadSec)}
          </span>
          <span className="vs-muted shrink-0 text-[12px]">/</span>
          <span className="vs-muted vs-mono shrink-0 text-[12px]">
            {formatTransportTime(totalDurationSec)}
          </span>
          {isPlaying && shuttleRate !== 1 && (
            <span className="vs-mono vs-muted shrink-0 text-[11px]">
              {shuttleRate}x
            </span>
          )}
        </div>

        {/* Right: Aspect fit, Safe guides, Audio mute, Preview menu (includes Export rough cut) */}
        <div className="flex shrink-0 items-center gap-1">
          <select
            aria-label="Canvas aspect ratio"
            title="Canvas aspect ratio"
            className="vs-select"
            style={{ width: 'auto', minWidth: '64px' }}
            value={aspectRatio === '9:16' && threadsGuidePreset ? 'threads' : aspectRatio}
            onChange={(e) => {
              const val = e.target.value;
              if (val === 'threads') {
                setThreadsGuidePreset(true);
                setAspectRatio('9:16');
              } else {
                setThreadsGuidePreset(false);
                setAspectRatio(val as AspectRatio);
              }
            }}
          >
            <option value="16:9">16:9</option>
            <option value="9:16">9:16</option>
            <option value="4:5">4:5</option>
            <option value="1:1">1:1</option>
            <option value="threads">Threads</option>
          </select>

          <button
            type="button"
            className={`vs-btn ${showSafeGuides ? 'vs-btn-active' : 'vs-btn-ghost'}`}
            aria-pressed={showSafeGuides}
            aria-label="Toggle safe-area framing guides"
            title="Toggle safe-area framing guides"
            onClick={toggleSafeGuides}
          >
            <IconFrame size={16} stroke={1.75} />
            <span className="hidden md:inline">Guides</span>
          </button>

          <button
            type="button"
            className="vs-btn vs-btn-ghost vs-btn-icon"
            aria-pressed={previewMuted}
            aria-label={previewMuted ? 'Unmute preview' : 'Mute preview'}
            title={previewMuted ? 'Unmute preview' : 'Mute preview'}
            onClick={togglePreviewMuted}
          >
            {previewMuted ? (
              <IconVolumeOff size={16} stroke={1.75} />
            ) : (
              <IconVolume size={16} stroke={1.75} />
            )}
          </button>

          {topClipUnderPlayhead && (
            <button
              type="button"
              className="vs-btn vs-btn-ghost vs-btn-icon"
              data-testid="preview-media-menu-btn"
              aria-label={`More actions for ${topClipUnderPlayhead.clip.name}`}
              title={`More actions for ${topClipUnderPlayhead.clip.name}`}
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                openPreviewMediaMenu(r.right - 210, r.top - 160);
              }}
            >
              <IconDots size={15} stroke={1.75} />
            </button>
          )}
        </div>
      </div>

      <MediaContextMenu
        open={Boolean(mediaMenu)}
        clientX={mediaMenu?.clientX ?? 0}
        clientY={mediaMenu?.clientY ?? 0}
        target={mediaMenu?.target ?? null}
        onClose={() => setMediaMenu(null)}
        onOpenInLibrary={(itemId) => openInLibrary(itemId)}
        onNotify={(msg) => showToast(msg)}
      />
    </section>
  );
};

export default PreviewPlayer;
