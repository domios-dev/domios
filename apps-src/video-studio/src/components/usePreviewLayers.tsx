import React, { useCallback, useMemo } from 'react';

import { resolveShotSlotPlayback } from '../shared/schema';
import { clamp } from '../shared/timeline-ops';
import { getMediaStreamUrl } from '../state/studio-store';

import '../features/blends/blends.css';
import { buildGenerationBoxDisplay, isClipGenerationActive, resolveGenerationThumbUrl } from '../features/generation/generation-adapter';
import '../features/generation/generation.css';
import { OverlayClipHost } from '../features/overlays/OverlayClipHost';
import { formatShotSlotStatus, getFirstSlotKey, resolveSlotAssetPlaybackUrl } from '../features/slots/SlotInspectorSection';
import '../features/slots/slots.css';

import { CompositingPreviewCanvas } from '../features/compositing/CompositingPreviewCanvas';


import { SceneClipHost } from './SceneClipHost';

import { isPreviewAssetVideo, isPreviewAssetImage, VideoClipLayer } from './preview-media';
import { useHeldOutgoingLayers, useVideoFrameReadiness } from './useHeldOutgoingLayers';
import { useWarmLayers, withWarmLayers, type WarmLayer } from './previewLookahead';

import { Canvas2DBlendCompositor } from './preview-ruler-compositor';


import { usePreviewBase } from './usePreviewBase';

export function usePreviewLayers(base: ReturnType<typeof usePreviewBase>) {
  const {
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
  } = base;

  // A cut to a video holds the outgoing picture until the video has a decoded frame, so the stage never
  // flashes between a scene (or the previous clip) and the incoming video. Export capture never holds.
  const frames = useVideoFrameReadiness();
  const incomingVideoWaiting = !captureMode && visualLayers.some((layer) =>
    !isClipGenerationActive(layer.clip) && !layer.clip.overlay && !layer.clip.slot
    && isPreviewAssetVideo(layer.asset) && !frames.ready.has(layer.clip.id));
  const { layers: heldLayers, heldIds } = useHeldOutgoingLayers(visualLayers, incomingVideoWaiting);
  // The next video clips wait underneath, paused at their in-point, so a cut promotes a decoded element.
  const warmLayers = useWarmLayers(activeProject, playheadSec, new Set(heldLayers.map((layer) => layer.clip.id)), captureMode);
  const stackLayers = withWarmLayers<(typeof heldLayers)[number] | WarmLayer>(heldLayers, warmLayers);

  const renderVisualLayersStack = (
    targetDims: { width: number; height: number },
    keyPrefix: string,
  ) => {
    const localScale = targetDims.width / designDims.width;
    const showGeneralizedCanvas = useGeneralizedCompositing && compositingLayers.length > 0;
    const showCanvasComposite = !showGeneralizedCanvas && useCanvas2DBlend && rasterBlendLayers.length > 0;

    return (
      <>
        {showGeneralizedCanvas && (
          <CompositingPreviewCanvas
            layers={compositingLayers}
            width={targetDims.width}
            height={targetDims.height}
            designWidth={designDims.width}
            designHeight={designDims.height}
            stageBg={stageBg}
            onVideoFrame={frames.report}
            isPlaying={isPlaying && !captureMode}
            playheadSec={playheadSec}
          />
        )}

        {showCanvasComposite && (
          <Canvas2DBlendCompositor
            layers={rasterBlendLayers}
            width={targetDims.width}
            height={targetDims.height}
            stageBg={stageBg}
            isPlaying={isPlaying && !captureMode}
            playheadSec={playheadSec}
          />
        )}

        {stackLayers.map((layer) => {
          const { clip, asset, sourceTimeSec, evaluated, transition, trackKind, trackMuted } = layer;
          const warm = 'warm' in layer;
          const genActive = isClipGenerationActive(clip);
          if (genActive && captureMode) return null;
          if (showGeneralizedCanvas && compositingClipIds.has(clip.id)) return null;
          if (showCanvasComposite && rasterClipIds.has(clip.id)) return null;

          const opacity = warm ? 0 : clamp(evaluated.opacity * transition.opacityMultiplier, 0, 1);
          const txPx = evaluated.position.x * localScale;
          const tyPx = evaluated.position.y * localScale;
          const transformStr = `translate(${txPx}px, ${tyPx}px) translate(${transition.translateXPercent}%, ${transition.translateYPercent}%) scale(${evaluated.scale.x}, ${evaluated.scale.y}) rotate(${evaluated.rotation}deg)`;
          const cssBlendMode =
            clip.blendMode && clip.blendMode !== 'normal'
              ? clip.blendMode === 'add'
                ? 'plus-lighter'
                : clip.blendMode
              : undefined;

          const genDisplay = genActive
            ? buildGenerationBoxDisplay(clip, engines, studioConfig?.renderNodes ?? [])
            : null;
          const genThumbUrl =
            genActive && genDisplay?.canShowLiveThumb
              ? generationThumbCache[clip.id]?.url ??
                resolveGenerationThumbUrl(projectSlug, clip, activeProject?.mediaBin ?? [])
              : null;
          const trackHueVar =
            trackKind === 'scene3d'
              ? 'var(--vs-track-scene3d)'
              : trackKind === 'overlay'
                ? 'var(--vs-track-overlay)'
                : trackKind === 'caption'
                  ? 'var(--vs-track-caption)'
                  : trackKind === 'audio'
                    ? 'var(--vs-track-audio)'
                    : 'var(--vs-track-video)';

          const pipInset = (clip.transform as { insetPx?: number }).insetPx;
          const pipRadius = (clip.transform as { borderRadius?: number }).borderRadius;
          const isPip = pipInset !== undefined || pipRadius !== undefined;
          const pipRadiusPx = isPip
            ? Math.max(4, Math.round((pipRadius ?? 10) * localScale))
            : undefined;
          const isLandscapeInVertical =
            aspectRatio === '9:16' &&
            !isPip &&
            asset &&
            ((asset.width && asset.height && asset.width > asset.height) ||
              asset.kind === 'html_scene');

          return (
            <div
              key={`${keyPrefix}-${clip.id}`}
              data-clip-layer={clip.id}
              data-held-outgoing={heldIds.has(clip.id) ? 'true' : undefined}
              data-warm={warm ? 'true' : undefined}
              aria-hidden={warm || undefined}
              data-pip-clip={isPip ? 'true' : undefined}
              data-blurred-fill={isLandscapeInVertical ? 'true' : undefined}
              style={{
                position: 'absolute',
                inset: 0,
                opacity,
                transform: transformStr,
                transformOrigin: `${clip.transform.anchorX * 100}% ${clip.transform.anchorY * 100}%`,
                clipPath: transition.clipPath,
                mixBlendMode: cssBlendMode as React.CSSProperties['mixBlendMode'],
                borderRadius: pipRadiusPx !== undefined ? `${pipRadiusPx}px` : undefined,
                overflow: isPip ? 'hidden' : undefined,
                boxShadow: isPip ? '0 6px 20px rgba(0, 0, 0, 0.38)' : undefined,
                willChange: 'transform, opacity',
                pointerEvents: warm ? 'none' : undefined,
              }}
            >
              {genActive && genDisplay ? (
                <div
                  data-testid={`preview-gen-frame-${clip.id}`}
                  data-gen-status={genDisplay.status}
                  className="vs-preview-gen-frame"
                  style={{ '--gen-track-hue': trackHueVar } as React.CSSProperties}
                >
                  {genThumbUrl ? (
                    <>
                      <img
                        src={genThumbUrl}
                        alt={clip.name}
                        className="vs-preview-gen-thumb"
                        data-testid={`preview-gen-thumb-${clip.id}`}
                      />
                      <div
                        className="vs-preview-gen-label"
                        style={{ position: 'absolute', bottom: '14px', left: '14px' }}
                      >
                        <span
                          className={`vs-status-dot ${
                            genDisplay.statusTone === 'accent'
                              ? 'vs-status-dot-accent vs-status-dot-breathing'
                              : genDisplay.statusTone === 'warn'
                                ? 'vs-status-dot-warn'
                                : genDisplay.statusTone === 'err'
                                  ? 'vs-status-dot-err'
                                  : 'vs-status-dot-muted'
                          }`}
                          aria-hidden="true"
                        />
                        <span>{genDisplay.previewCenteredLabel}</span>
                      </div>
                    </>
                  ) : (
                    <div className="vs-preview-gen-label" data-testid={`preview-gen-label-${clip.id}`}>
                      <span
                        className={`vs-status-dot ${
                          genDisplay.statusTone === 'accent'
                            ? 'vs-status-dot-accent vs-status-dot-breathing'
                            : genDisplay.statusTone === 'warn'
                              ? 'vs-status-dot-warn'
                              : genDisplay.statusTone === 'err'
                                ? 'vs-status-dot-err'
                                : 'vs-status-dot-muted'
                        }`}
                        aria-hidden="true"
                      />
                      <span>{genDisplay.previewCenteredLabel}</span>
                    </div>
                  )}
                </div>
              ) : (
                <>
                  {isLandscapeInVertical && asset && (isPreviewAssetVideo(asset) || isPreviewAssetImage(asset)) && (
                    <div
                      aria-hidden="true"
                      style={{
                        position: 'absolute',
                        inset: '-8%',
                        filter: 'blur(22px) brightness(0.62)',
                        transform: 'scale(1.16)',
                        pointerEvents: 'none',
                        overflow: 'hidden',
                      }}
                    >
                      {isPreviewAssetVideo(asset) ? (
                        <VideoClipLayer
                          src={getMediaStreamUrl(projectSlug, asset)}
                          sourceTimeSec={sourceTimeSec}
                          isPlaying={isPlaying && !captureMode && !warm}
                          playbackRate={(clip.playbackRate || 1) * shuttleRate}
                          volume={0}
                          muted
                        />
                      ) : (
                        <img
                          src={getMediaStreamUrl(projectSlug, asset)}
                          alt=""
                          style={{
                            width: '100%',
                            height: '100%',
                            objectFit: 'cover',
                            display: 'block',
                          }}
                        />
                      )}
                    </div>
                  )}

                  {clip.overlay && (
                    <OverlayClipHost
                      clipId={clip.id}
                      projectSlug={projectSlug}
                      overlay={clip.overlay}
                      timeSec={playheadSec}
                      width={targetDims.width}
                      height={targetDims.height}
                      aspect={aspectRatio}
                      theme={contentTheme}
                      fps={fps}
                      cues={allCaptionCues}
                      activeCues={activeCaptions}
                      captureMode={captureMode}
                      designWidth={designDims.width}
                      designHeight={designDims.height}
                    />
                  )}

                  {clip.slot &&
                    !clip.overlay &&
                    (() => {
                      const resolved = resolveShotSlotPlayback(
                        clip,
                        activeProject?.mediaBin ?? [],
                      );
                      const slotStatus = formatShotSlotStatus(
                        clip.slot.status,
                        clip.generation?.progress,
                      );
                      const primaryStream = resolved.path
                        ? resolveSlotAssetPlaybackUrl(
                            projectSlug,
                            resolved.path,
                            activeProject?.mediaBin ?? [],
                          )
                        : null;
                      const firstKey =
                        resolved.mode === 'slate' ? getFirstSlotKey(clip.slot) : null;
                      const keyStream =
                        resolved.mode === 'slate' && firstKey?.path
                          ? resolveSlotAssetPlaybackUrl(
                              projectSlug,
                              firstKey.path,
                              activeProject?.mediaBin ?? [],
                            )
                          : null;
                      const mediaStream = primaryStream ?? keyStream;
                      const effectiveMode = primaryStream
                        ? resolved.mode
                        : keyStream
                          ? 'key'
                          : 'slate';
                      const applyGrey = Boolean(primaryStream && resolved.isGrey);
                      return (
                        <div
                          data-testid={`preview-slot-layer-${clip.id}`}
                          data-agent-id={`shot:${clip.slot.shotId}`}
                          data-slot-playback-mode={effectiveMode}
                          style={{ position: 'relative', width: '100%', height: '100%' }}
                        >
                          {mediaStream && effectiveMode !== 'slate' ? (
                            mediaStream.isVideo ? (
                              <div
                                style={{
                                  width: '100%',
                                  height: '100%',
                                  filter: applyGrey ? 'grayscale(1)' : undefined,
                                }}
                              >
                                <VideoClipLayer
                                  src={mediaStream.url}
                                  sourceTimeSec={sourceTimeSec}
                                  isPlaying={isPlaying && !captureMode && !warm}
                                  playbackRate={(clip.playbackRate || 1) * shuttleRate}
                                  volume={evaluated.volume * previewVolume}
                                  muted={
                                    captureMode ||
                                    previewMuted ||
                                    trackMuted ||
                                    clip.muted ||
                                    keyPrefix !== 'main' || warm
                                  }
                                />
                              </div>
                            ) : (
                              <img
                                src={mediaStream.url}
                                alt={resolved.label}
                                style={{
                                  width: '100%',
                                  height: '100%',
                                  objectFit: 'contain',
                                  display: 'block',
                                  filter: applyGrey ? 'grayscale(1)' : undefined,
                                }}
                              />
                            )
                          ) : (
                            <div className="vs-slot-preview-slate">
                              <span className="vs-mono text-[15px] font-semibold">
                                {clip.slot.shotId}
                              </span>
                              {clip.name && clip.name !== clip.slot.shotId && (
                                <span className="text-[13px] font-medium">
                                  {clip.name}
                                </span>
                              )}
                              <span className="vs-status">
                                <span
                                  className={`vs-status-dot ${slotStatus.dotClass}`}
                                  aria-hidden="true"
                                />
                                <span>{slotStatus.label}</span>
                              </span>
                              {clip.slot.prompt && (
                                <p
                                  className="vs-muted m-0 max-w-[420px] text-[12px] leading-snug"
                                >
                                  {clip.slot.prompt.length > 140
                                    ? `${clip.slot.prompt.slice(0, 139)}…`
                                    : clip.slot.prompt}
                                </p>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })()}

                  {!clip.overlay && !clip.slot && asset?.kind === 'html_scene' && (
                    <SceneClipHost
                      clipId={clip.id}
                      projectSlug={projectSlug}
                      asset={asset}
                      localTime={sourceTimeSec}
                      durationSec={clip.durationSec}
                      width={targetDims.width}
                      height={targetDims.height}
                      theme={contentTheme}
                      sceneProps={clip.sceneProps}
                    />
                  )}

                  {!clip.overlay && !clip.slot && isPreviewAssetVideo(asset) && asset && (
                    <VideoClipLayer
                      src={getMediaStreamUrl(projectSlug, asset)}
                      sourceTimeSec={sourceTimeSec}
                      isPlaying={isPlaying && !captureMode && !warm}
                      playbackRate={(clip.playbackRate || 1) * shuttleRate}
                      volume={evaluated.volume * previewVolume}
                      muted={captureMode || previewMuted || trackMuted || clip.muted || keyPrefix !== 'main' || warm}
                      onFrameReady={(ready) => frames.report(clip.id, ready)}
                    />
                  )}

                  {!clip.overlay && !clip.slot && isPreviewAssetImage(asset) && asset && (
                    <img
                      src={getMediaStreamUrl(projectSlug, asset)}
                      alt={asset.name}
                      style={{
                        position: 'relative',
                        width: '100%',
                        height: '100%',
                        objectFit: 'contain',
                        display: 'block',
                      }}
                    />
                  )}

                  {!clip.overlay && !clip.slot && clip.textContent && (
                    <div
                      style={{
                        position: 'absolute',
                        inset: 0,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent:
                          clip.textContent.align === 'left'
                            ? 'flex-start'
                            : clip.textContent.align === 'right'
                              ? 'flex-end'
                              : 'center',
                        padding: `${Math.round(48 * localScale)}px`,
                        pointerEvents: 'none',
                      }}
                    >
                      <div
                        style={{
                          padding: `${Math.round(14 * localScale)}px ${Math.round(28 * localScale)}px`,
                          borderRadius: `${Math.round(10 * localScale)}px`,
                          background:
                            contentTheme === 'light'
                              ? clip.textContent.backgroundLight
                              : clip.textContent.backgroundDark,
                          color:
                            contentTheme === 'light'
                              ? clip.textContent.colorLight
                              : clip.textContent.colorDark,
                          fontFamily: clip.textContent.fontFamily,
                          fontSize: `${Math.max(12, Math.round(clip.textContent.fontSizePx * localScale))}px`,
                          fontWeight: clip.textContent.fontWeight,
                          textAlign: clip.textContent.align,
                          border:
                            contentTheme === 'light'
                              ? '1px solid rgba(15, 23, 42, 0.16)'
                              : '1px solid rgba(248, 250, 252, 0.18)',
                          maxWidth: '90%',
                          whiteSpace: 'pre-wrap',
                        }}
                      >
                        {clip.textContent.text}
                      </div>
                    </div>
                  )}

                  {!clip.overlay && !clip.slot && !asset && !clip.textContent && trackKind !== 'caption' && (
                    <div
                      style={{
                        width: '100%',
                        height: '100%',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        color:
                          contentTheme === 'light'
                            ? 'rgba(15, 23, 42, 0.92)'
                            : 'rgba(248, 250, 252, 0.92)',
                        fontSize: '14px',
                        fontWeight: 600,
                      }}
                    >
                      {clip.name}
                    </div>
                  )}
                </>
              )}
            </div>
          );
        })}
      </>
    );
  };

  const renderFinalWithOptionalReveal = (
    targetDims: { width: number; height: number },
    keyPrefix: string,
  ) => {
    if (!revealComputed) {
      return renderVisualLayersStack(targetDims, keyPrefix);
    }

    const clayLayer = revealComputed.clayAsset ? (
      isPreviewAssetVideo(revealComputed.clayAsset) ? (
        <VideoClipLayer
          src={getMediaStreamUrl(projectSlug, revealComputed.clayAsset)}
          sourceTimeSec={playheadSec}
          isPlaying={isPlaying && !captureMode}
          playbackRate={shuttleRate}
          volume={0}
          muted
        />
      ) : (
        <img
          src={getMediaStreamUrl(projectSlug, revealComputed.clayAsset)}
          alt={revealComputed.clayAsset.name}
          style={{ width: '100%', height: '100%', objectFit: 'contain', display: 'block' }}
        />
      )
    ) : (
      <div
        style={{
          position: 'absolute',
          inset: 0,
          filter: 'grayscale(1) contrast(0.92) brightness(1.04)',
        }}
      >
        {renderVisualLayersStack(targetDims, `${keyPrefix}-clay`)}
      </div>
    );

    return (
      <div
        data-testid="preview-reveal-overlay"
        data-reveal-direction={revealComputed.direction}
        data-reveal-progress={revealComputed.progress.toFixed(3)}
        style={{ position: 'absolute', inset: 0 }}
      >
        {/* Underlying structure / clay pass */}
        <div style={{ position: 'absolute', inset: 0 }}>{clayLayer}</div>

        {/* Revealed Final composite clipped along exact diagonal band */}
        <div
          style={{
            position: 'absolute',
            inset: 0,
            clipPath: revealComputed.clipPath,
          }}
        >
          {renderVisualLayersStack(targetDims, keyPrefix)}
        </div>

        {/* Subtle 1px diagonal seam guide (strictly shown only when Guides is ON; hidden in captureMode) */}
        {!captureMode && showSafeGuides && revealComputed.seamLine && (
          <svg
            aria-hidden="true"
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            style={{
              position: 'absolute',
              inset: 0,
              width: '100%',
              height: '100%',
              pointerEvents: 'none',
              zIndex: 22,
            }}
          >
            <line
              x1={revealComputed.seamLine.x1}
              y1={revealComputed.seamLine.y1}
              x2={revealComputed.seamLine.x2}
              y2={revealComputed.seamLine.y2}
              stroke="var(--vs-accent)"
              strokeWidth="0.4"
              strokeOpacity="0.85"
            />
          </svg>
        )}
      </div>
    );
  };

  const topClipUnderPlayhead = useMemo(() => {
    for (let i = visualLayers.length - 1; i >= 0; i -= 1) {
      const layer = visualLayers[i];
      if (!layer.clip.overlay && layer.trackKind !== 'caption') {
        return layer;
      }
    }
    return visualLayers[visualLayers.length - 1] ?? null;
  }, [visualLayers]);

  const handleExportRoughCut = useCallback(async () => {
    if (roughCutBusy) return;
    setRoughCutBusy(true);
    try {
      await exportRoughCut();
    } finally {
      setRoughCutBusy(false);
    }
  }, [roughCutBusy, exportRoughCut]);

  const openPreviewMediaMenu = (clientX: number, clientY: number) => {
    const targetLayer = topClipUnderPlayhead;
    if (!targetLayer) {
      if (!activeProject) return;
      setMediaMenu({
        clientX,
        clientY,
        target: {
          id: activeProject.metadata.slug,
          name: activeProject.metadata.title || 'Preview',
          source: 'preview',
        },
      });
      return;
    }
    const { clip, asset } = targetLayer;
    const libMatch = clip.mediaId
      ? libraryItems.find((i) => i.id === clip.mediaId) ?? null
      : null;
    const relPath =
      asset?.relPath ??
      libMatch?.relPath ??
      clip.slot?.takes?.find((t) => t.id === clip.slot?.selectedTakeId)?.path ??
      clip.slot?.keys?.[0]?.path ??
      clip.overlay?.overlayDir ??
      null;
    setMediaMenu({
      clientX,
      clientY,
      target: {
        id: clip.id,
        name: clip.name,
        source: 'preview',
        absPath: libMatch?.absPath ?? null,
        relPath,
        libraryItemId: libMatch?.id ?? asset?.id ?? null,
      },
    });
  };

  const safeTopPct = (activeSafeZone.topPx / activeSafeZone.height) * 100;
  const safeBottomPct = (activeSafeZone.bottomPx / activeSafeZone.height) * 100;
  const safeLeftPct = (activeSafeZone.leftPx / activeSafeZone.width) * 100;
  const safeRightPct = (activeSafeZone.rightPx / activeSafeZone.width) * 100;

  // Broadcast action-safe (outer) & title-safe (inner) insets across 16:9, 9:16, 4:5, 1:1 & Threads
  const isVerticalSafe = aspectRatio === '9:16';
  const actionSafeRect = isVerticalSafe
    ? {
        top: safeTopPct,
        bottom: safeBottomPct,
        left: safeLeftPct,
        right: safeRightPct,
      }
    : {
        top: Math.min(5, safeTopPct),
        bottom: Math.min(5, safeBottomPct),
        left: Math.min(5, safeLeftPct),
        right: Math.min(5, safeRightPct),
      };
  const titleSafeRect = isVerticalSafe
    ? {
        top: safeTopPct + 2.5,
        bottom: safeBottomPct + 2.5,
        left: safeLeftPct + 4,
        right: safeRightPct + 4,
      }
    : {
        top: Math.max(10, safeTopPct),
        bottom: Math.max(10, safeBottomPct),
        left: Math.max(10, safeLeftPct),
        right: Math.max(10, safeRightPct),
      };

    return {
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
  };
}
