import path from 'node:path';
import { resolveMediaAssetFile, runCommandCapture } from '../media.mjs';
import { hasClipGeneralizedCompositing, projectUsesGeneralizedCompositing, renderCompositedVideoTrack } from '../compositing-export.mjs';
import { buildLoudnormFilter, buildAspectFramingFilters, buildReelsBlurredFillFilter, FFMPEG_BLEND_MODE_MAP, buildPiecewiseOpacityExpr, buildDiagonalClayRevealFilter, buildPiecewiseVolumeExpr } from './filters.mjs';
import { escapeFilterPath, resolveSystemFontFile, escapeDrawtext, cssColorToFfmpeg, getKeyframesFor, buildLinearScalarExpr } from './helpers.mjs';
import { runFfmpegWithProgress } from './process.mjs';
import { buildAtempoFilters, isImageAsset } from './assets.mjs';
import { BT709_COLOR_TAG_ARGS, BT709_FRAME_PARAMS, RGB_TO_BT709_YUV420P } from './color.mjs';
import { fmtSec, frameEnableRange, ptsShiftExpr, resolveClipFrameWindow, secToFrame } from './frame-time.mjs';

export const compositionMethods = {
  async composeVisualTimeline({
    project,
    activeVisualClips,
    mediaById,
    capturedScenePaths,
    capturedOverlayPaths = new Map(),
    windowStart,
    windowEnd,
    durationSec,
    width,
    height,
    fps,
    theme,
    presetCfg = null,
    outPath,
    signal,
    onProgress,
    onLog,
  }) {
    const slug = project.metadata.slug;
    const bgHex = cssColorToFfmpeg(project.metadata.canvas?.backgroundColor, '0x0b0f17');
    const useBlurredFill = Boolean(presetCfg?.blurredFill && width === 1080 && height === 1920);
    const composeW = useBlurredFill ? 1080 : width;
    const composeH = useBlurredFill ? 1350 : height;

    // Delegate to deterministic After-Effects layer compositor when any visual clip
    // uses generalized transform, masks, or compositingKeyframes.
    const needsGeneralizedCompositing =
      activeVisualClips.some((clip) =>
        hasClipGeneralizedCompositing(clip, { canvasWidth: composeW, canvasHeight: composeH }),
      ) || projectUsesGeneralizedCompositing(project);
    if (needsGeneralizedCompositing) {
      onLog?.('Using generalized layer compositing export pipeline (-threads 2, libx264 ultrafast)');
      await renderCompositedVideoTrack({
        projectStore: this.projectStore,
        project,
        activeVisualClips,
        mediaById,
        capturedScenePaths,
        capturedOverlayPaths,
        windowStart,
        windowEnd,
        durationSec,
        width,
        height,
        fps,
        theme,
        presetCfg,
        outPath,
        tmpDir: path.dirname(outPath),
        threads: 2,
        signal,
        onProgress,
        onLog,
      });
      return;
    }

    const targetAspect = useBlurredFill ? '4:5' : (presetCfg?.aspect || project.metadata.canvas?.aspectRatio || '16:9');
    const scaleFlags = presetCfg?.scaleFlags || 'lanczos';

    const inputArgs = [
      '-y',
      '-threads',
      '2',
      '-progress',
      'pipe:1',
      '-nostats',
      '-f',
      'lavfi',
      '-i',
      `color=c=${bgHex}:s=${composeW}x${composeH}:r=${fps}:d=${fmtSec(durationSec)}`,
    ];
    const totalFrames = Math.max(1, secToFrame(durationSec, fps));

    // Composite all overlapping visual tracks in full-resolution RGB (gbrp) so
    // FFmpeg blend=all_mode=... and piecewise-linear opacity match Canvas2D sRGB.
    const filterParts = [`[0:v]format=gbrp[base0]`];
    let currentLayer = 'base0';
    let nextInputIdx = 1;
    let layerSeq = 0;

    // Guarantee ascending startSec order within each trackId so incoming clips always overlay on top of outgoing clips.
    // On Reels 9:16 (includeReveal === false & blurredFill === true), omit structure/clay tracks.
    const tracksById = new Map((project.timeline?.tracks || []).map((t) => [t.id, t]));
    const orderedVisualClips = [...activeVisualClips]
      .filter((clip) => {
        if (!useBlurredFill) return true;
        const tr = tracksById.get(clip.trackId);
        const label = `${tr?.id || ''} ${tr?.name || ''} ${clip.name || ''}`;
        return !/\b(structure|clay)\b/i.test(label);
      })
      .sort((a, b) => {
        const ta = tracksById.get(a.trackId);
        const tb = tracksById.get(b.trackId);
        const orderDiff = (ta?.order ?? 0) - (tb?.order ?? 0);
        if (orderDiff !== 0) return orderDiff;
        if (a.trackId !== b.trackId) return String(a.trackId).localeCompare(String(b.trackId));
        return a.startSec - b.startSec;
      });

    const includeReveal = useBlurredFill
      ? false
      : (presetCfg?.includeReveal !== false ||
          Boolean(project.reveal?.enabled) ||
          orderedVisualClips.some((c) => c.reveal?.enabled));

    const HOLD_TRANSITION_TYPES = new Set(['fade', 'crossfade', 'slide']);
    const ADJACENCY_EPSILON_SEC = 0.05;

    for (let i = 0; i < orderedVisualClips.length; i += 1) {
      const clip = orderedVisualClips[i];
      const span = resolveClipFrameWindow(clip, { windowStart, windowEnd, fps });
      const { clipWinStart, visibleDur, relStart, relEnd, relStartFrame, relEndFrame } = span;
      const transform = clip.transform || {};

      // HTML Overlay clip (captured RGBA alpha stream composited via overlay=0:0:shortest=1:format=auto)
      if (clip.overlay && capturedOverlayPaths.has(clip.id)) {
        const ovPath = capturedOverlayPaths.get(clip.id);
        const idx = nextInputIdx++;
        inputArgs.push('-i', ovPath);
        const ovLabel = `ov${idx}`;
        const bgRgba = `bg_ov_${idx}`;
        const nextLayer = `base${++layerSeq}`;
        const padTailSec = Math.max(0.2, durationSec - relEnd + 0.2);
        const enableRange = frameEnableRange(relStartFrame, relEndFrame, fps);
        filterParts.push(
          `[${idx}:v]format=rgba,fps=${fps},tpad=stop_mode=add:color=0x00000000:stop_duration=${fmtSec(padTailSec)},setpts=${ptsShiftExpr(relStartFrame, fps)}[${ovLabel}]`,
          `[${currentLayer}]format=rgba[${bgRgba}]`,
          `[${bgRgba}][${ovLabel}]overlay=0:0:shortest=1:format=auto:enable='${enableRange}',format=gbrp[${nextLayer}]`,
        );
        currentLayer = nextLayer;
        continue;
      }

      // Text-only overlay/title clip
      if (!clip.mediaId && clip.textContent) {
        const tc = clip.textContent;
        const nextLayer = `base${++layerSeq}`;
        const fontColor = cssColorToFfmpeg(
          theme === 'light' ? tc.colorLight : tc.colorDark,
          theme === 'light' ? '0x0f172a' : '0xf8fafc',
        );
        const boxColor = cssColorToFfmpeg(
          theme === 'light' ? tc.backgroundLight : tc.backgroundDark,
          '0x0f172a@0.78',
        );
        const scaleFactor = Math.min(composeW / 1920, composeH / 1080);
        const fontSize = Math.max(18, Math.round((tc.fontSizePx || 42) * Math.max(0.75, scaleFactor)));
        const xPos = Math.round(composeW / 2 + (transform.x || 0) * scaleFactor);
        const yPos = Math.round(composeH / 2 + (transform.y || 0) * scaleFactor);
        const escaped = escapeDrawtext(tc.text);
        const fontFile = resolveSystemFontFile();
        const fontPrefix = fontFile ? `fontfile='${escapeFilterPath(fontFile)}':` : '';

        filterParts.push(
          `[${currentLayer}]format=rgba,drawtext=${fontPrefix}text='${escaped}':fontsize=${fontSize}:fontcolor=${fontColor}:box=1:boxcolor=${boxColor}:boxborderw=14:x=${xPos}-text_w/2:y=${yPos}-text_h/2:enable='${frameEnableRange(relStartFrame, relEndFrame, fps)}',format=gbrp[${nextLayer}]`,
        );
        currentLayer = nextLayer;
        continue;
      }

      if (!clip.mediaId) continue;
      const asset = mediaById.get(clip.mediaId);
      if (!asset) continue;

      let sourceAbsPath = null;
      let isImage = false;
      let isCapturedScene = false;

      if (asset.kind === 'html_scene') {
        sourceAbsPath = capturedScenePaths.get(clip.id);
        isCapturedScene = true;
      } else if (asset.kind === 'video' || asset.kind === 'image' || asset.kind === 'generated' || asset.kind === 'reference') {
        const resolved = await resolveMediaAssetFile(this.projectStore, slug, asset.id);
        sourceAbsPath = resolved.absPath;
        isImage = isImageAsset(asset, sourceAbsPath);
      } else {
        continue;
      }

      if (!sourceAbsPath) continue;

      // Hold the final frame of an outgoing clip across an adjacent incoming clip's fade/crossfade/slide transition
      // so the background canvas is never exposed as blank frames at cut boundaries.
      let holdExtendFrames = 0;
      const clipEndSec = clip.startSec + clip.durationSec;
      if (relEndFrame < totalFrames) {
        for (let j = i + 1; j < orderedVisualClips.length; j += 1) {
          const next = orderedVisualClips[j];
          if (next.trackId !== clip.trackId) break;
          if (!next.mediaId || !mediaById.has(next.mediaId)) continue;
          const gapSec = next.startSec - clipEndSec;
          if (gapSec < -ADJACENCY_EPSILON_SEC) continue;
          if (gapSec > ADJACENCY_EPSILON_SEC) break;
          if (
            next.transitionIn &&
            HOLD_TRANSITION_TYPES.has(next.transitionIn.type) &&
            next.transitionIn.durationSec > 0
          ) {
            const nextVisibleDur = resolveClipFrameWindow(next, { windowStart, windowEnd, fps }).visibleDur;
            const holdSec = Math.min(nextVisibleDur / 2, next.transitionIn.durationSec) + 0.05;
            holdExtendFrames = Math.ceil(holdSec * fps);
          }
          break;
        }
      }

      const holdExtendSec = holdExtendFrames / fps;
      const idx = nextInputIdx++;
      if (isImage) {
        inputArgs.push('-loop', '1', '-t', fmtSec(visibleDur + holdExtendSec + 1 / fps), '-i', sourceAbsPath);
      } else if (isCapturedScene) {
        inputArgs.push('-i', sourceAbsPath);
      } else {
        // One extra source frame keeps the fps filter from starving on the clip's last frame.
        const srcDur = span.sourceDurSec + (clip.playbackRate || 1) / fps;
        inputArgs.push('-ss', fmtSec(span.sourceInSec), '-t', fmtSec(srcDur), '-i', sourceAbsPath);
      }

      // Compute clip scale & transform
      const scaleKfs = getKeyframesFor(clip, 'scale');
      const scaleX = scaleKfs.length > 0 ? Number(scaleKfs[0].value.x) : (transform.scaleX ?? 1);
      const scaleY = scaleKfs.length > 0 ? Number(scaleKfs[0].value.y) : (transform.scaleY ?? 1);
      const targetW = Math.max(2, Math.round((composeW * Math.abs(scaleX)) / 2) * 2);
      const targetH = Math.max(2, Math.round((composeH * Math.abs(scaleY)) / 2) * 2);

      const posKfs = getKeyframesFor(clip, 'position');
      const offsetX = Math.round((composeW - targetW) / 2 + (transform.x || 0));
      const offsetY = Math.round((composeH - targetH) / 2 + (transform.y || 0));
      const hasSlideIn = Boolean(clip.transitionIn && clip.transitionIn.type === 'slide' && clip.transitionIn.durationSec > 0);
      const isFullFrame =
        targetW === composeW &&
        targetH === composeH &&
        offsetX === 0 &&
        offsetY === 0 &&
        posKfs.length < 2 &&
        !hasSlideIn;

      const opacityKfs = getKeyframesFor(clip, 'opacity');
      const baseOpacity = Math.max(0, Math.min(1, Number(transform.opacity ?? 1)));
      const fadeInDur =
        clip.transitionIn &&
        (clip.transitionIn.type === 'fade' || clip.transitionIn.type === 'crossfade') &&
        clip.transitionIn.durationSec > 0
          ? Math.min(visibleDur / 2, clip.transitionIn.durationSec)
          : 0;
      const fadeOutDur =
        clip.transitionOut &&
        (clip.transitionOut.type === 'fade' || clip.transitionOut.type === 'crossfade') &&
        clip.transitionOut.durationSec > 0
          ? Math.min(visibleDur / 2, clip.transitionOut.durationSec)
          : 0;

      const keyRelStart = clip.startSec - windowStart;
      const alphaTerms = [];
      if (opacityKfs.length > 0) {
        alphaTerms.push(`(${buildPiecewiseOpacityExpr(opacityKfs, baseOpacity, keyRelStart, 'T')})`);
      } else if (baseOpacity < 0.999) {
        alphaTerms.push(baseOpacity.toFixed(4));
      }
      if (fadeInDur > 0) {
        alphaTerms.push(`clip((T-${fmtSec(relStart)})/${fadeInDur.toFixed(4)},0,1)`);
      }
      if (fadeOutDur > 0) {
        alphaTerms.push(`clip((${fmtSec(relEnd)}-T)/${fadeOutDur.toFixed(4)},0,1)`);
      }
      const hasAlphaMod = alphaTerms.length > 0;
      const alphaExpr = hasAlphaMod ? `clip(${alphaTerms.join('*')},0,1)` : '1';

      const blendMode = FFMPEG_BLEND_MODE_MAP[clip.blendMode] ? clip.blendMode : 'normal';
      const ffmpegBlendMode = FFMPEG_BLEND_MODE_MAP[blendMode];

      const clipChain = [];
      if (!isCapturedScene && !isImage && clip.playbackRate && clip.playbackRate !== 1) {
        clipChain.push(`setpts=(PTS-STARTPTS)/${clip.playbackRate.toFixed(4)}`);
      } else {
        clipChain.push('setpts=PTS-STARTPTS');
      }

      // Crop margins if specified
      const crop = transform.crop || { top: 0, right: 0, bottom: 0, left: 0 };
      if (crop.top > 0 || crop.right > 0 || crop.bottom > 0 || crop.left > 0) {
        const cw = Math.max(0.05, 1 - crop.left - crop.right);
        const ch = Math.max(0.05, 1 - crop.top - crop.bottom);
        clipChain.push(`crop=iw*${cw.toFixed(4)}:ih*${ch.toFixed(4)}:iw*${crop.left.toFixed(4)}:ih*${crop.top.toFixed(4)}`);
      }

      // Per-aspect framing[aspect] = { x, y, scale } (center-crop default + Lanczos scaling)
      const aspectFraming = clip.framing?.[targetAspect] ?? null;
      clipChain.push(
        ...buildAspectFramingFilters({ targetW, targetH, framing: aspectFraming, scaleFlags }),
        `fps=${fps}`,
        isFullFrame ? 'format=gbrp' : 'format=rgba',
      );

      if (!isFullFrame) {
        if (opacityKfs.length > 0) {
          const localAlphaExpr = buildPiecewiseOpacityExpr(opacityKfs, baseOpacity, clip.startSec - clipWinStart, 'T');
          clipChain.push(`geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='alpha(X,Y)*(${localAlphaExpr})'`);
        } else if (baseOpacity < 0.999) {
          clipChain.push(`colorchannelmixer=aa=${baseOpacity.toFixed(4)}`);
        }
        if (fadeInDur > 0) {
          clipChain.push(`fade=t=in:st=0:d=${fadeInDur.toFixed(3)}:alpha=1`);
        }
        if (fadeOutDur > 0) {
          const st = Math.max(0, visibleDur - fadeOutDur);
          clipChain.push(`fade=t=out:st=${st.toFixed(3)}:d=${fadeOutDur.toFixed(3)}:alpha=1`);
        }
      }

      if (!isImage && holdExtendSec > 0) {
        clipChain.push(`tpad=stop_mode=clone:stop_duration=${fmtSec(holdExtendSec)}`);
      }

      // Shift clip timestamps to its timeline start
      clipChain.push(`setpts=${ptsShiftExpr(relStartFrame, fps)}`);

      const clipLabel = `clip${idx}`;
      filterParts.push(`[${idx}:v]${clipChain.join(',')}[${clipLabel}]`);

      const overlayEndFrame = Math.min(totalFrames, relEndFrame + holdExtendFrames);
      const enableRange = frameEnableRange(relStartFrame, overlayEndFrame, fps);
      const nextLayer = `base${++layerSeq}`;

      if (isFullFrame) {
        if (blendMode === 'normal') {
          if (!hasAlphaMod) {
            filterParts.push(
              `[${currentLayer}][${clipLabel}]blend=all_expr='B':enable='${enableRange}':eof_action=pass[${nextLayer}]`,
            );
          } else {
            filterParts.push(
              `[${currentLayer}][${clipLabel}]blend=all_expr='A+(B-A)*(${alphaExpr})':enable='${enableRange}':eof_action=pass[${nextLayer}]`,
            );
          }
        } else if (blendMode === 'add') {
          // Canvas2D 'lighter' = min(255, B + alpha * A) using RGB blend=all_mode=addition
          if (!hasAlphaMod) {
            filterParts.push(
              `[${currentLayer}][${clipLabel}]blend=all_mode=addition:enable='${enableRange}':eof_action=pass[${nextLayer}]`,
            );
          } else {
            const cA = `add_a_${idx}`;
            const cB = `add_b_${idx}`;
            const cPremul = `add_pm_${idx}`;
            filterParts.push(
              `[${clipLabel}]split=2[${cA}][${cB}]`,
              `[${cA}][${cB}]blend=all_expr='A*(${alphaExpr})'[${cPremul}]`,
              `[${currentLayer}][${cPremul}]blend=all_mode=addition:enable='${enableRange}':eof_action=pass[${nextLayer}]`,
            );
          }
        } else {
          // screen | multiply | overlay | lighten | darken | difference in RGB (gbrp)
          if (!hasAlphaMod) {
            filterParts.push(
              `[${currentLayer}][${clipLabel}]blend=all_mode=${ffmpegBlendMode}:enable='${enableRange}':eof_action=pass[${nextLayer}]`,
            );
          } else {
            const bgBlend = `bg_bl_${idx}`;
            const bgMix = `bg_mx_${idx}`;
            const blendedRaw = `bl_raw_${idx}`;
            filterParts.push(
              `[${currentLayer}]split=2[${bgBlend}][${bgMix}]`,
              `[${bgBlend}][${clipLabel}]blend=all_mode=${ffmpegBlendMode}:enable='${enableRange}':eof_action=pass[${blendedRaw}]`,
              `[${bgMix}][${blendedRaw}]blend=all_expr='A+(B-A)*(${alphaExpr})':enable='${enableRange}':eof_action=pass[${nextLayer}]`,
            );
          }
        }
      } else {
        // Positioned / scaled / animated clip overlaid in RGB
        let xExpr = String(offsetX);
        let yExpr = String(offsetY);

        if (posKfs.length >= 2) {
          const xKfs = posKfs.map((k) => ({ timeOffsetSec: k.timeOffsetSec, value: Math.round((composeW - targetW) / 2 + k.value.x) }));
          const yKfs = posKfs.map((k) => ({ timeOffsetSec: k.timeOffsetSec, value: Math.round((composeH - targetH) / 2 + k.value.y) }));
          xExpr = buildLinearScalarExpr(xKfs, offsetX, relStart, 't');
          yExpr = buildLinearScalarExpr(yKfs, offsetY, relStart, 't');
        } else if (hasSlideIn) {
          const d = Math.min(visibleDur / 2, clip.transitionIn.durationSec);
          const dir = clip.transitionIn.direction || 'left';
          if (dir === 'left') {
            xExpr = `if(lt(t,${(relStart + d).toFixed(3)}),${offsetX}-${composeW}*(1-(t-${relStart.toFixed(3)})/${d.toFixed(3)}),${offsetX})`;
          } else if (dir === 'right') {
            xExpr = `if(lt(t,${(relStart + d).toFixed(3)}),${offsetX}+${composeW}*(1-(t-${relStart.toFixed(3)})/${d.toFixed(3)}),${offsetX})`;
          } else if (dir === 'up') {
            yExpr = `if(lt(t,${(relStart + d).toFixed(3)}),${offsetY}-${composeH}*(1-(t-${relStart.toFixed(3)})/${d.toFixed(3)}),${offsetY})`;
          } else if (dir === 'down') {
            yExpr = `if(lt(t,${(relStart + d).toFixed(3)}),${offsetY}+${composeH}*(1-(t-${relStart.toFixed(3)})/${d.toFixed(3)}),${offsetY})`;
          }
        }

        const bgRgba = `bg_rgba_${idx}`;
        filterParts.push(
          `[${currentLayer}]format=rgba[${bgRgba}]`,
          `[${bgRgba}][${clipLabel}]overlay=x='${xExpr}':y='${yExpr}':format=rgb:enable='${enableRange}':eof_action=pass,format=gbrp[${nextLayer}]`,
        );
      }
      currentLayer = nextLayer;
    }

    // Optional frame-synced diagonal clay reveal band rendered in RGB (gbrp) for crisp diagonal split
    const activeReveal = includeReveal
      ? (project.reveal?.enabled
          ? project.reveal
          : orderedVisualClips.find((c) => c.reveal?.enabled)?.reveal ?? null)
      : null;

    if (activeReveal && activeReveal.enabled) {
      const preRevealLabel = `revpre${++layerSeq}`;
      const postRevealLabel = `revpost${++layerSeq}`;
      filterParts.push(`[${currentLayer}]format=gbrp[${preRevealLabel}]`);

      let clayReadyLabel = null;
      if (activeReveal.clayMediaId && mediaById.has(activeReveal.clayMediaId)) {
        try {
          const { absPath: clayAbs } = await resolveMediaAssetFile(
            this.projectStore,
            slug,
            activeReveal.clayMediaId,
          );
          const clayIdx = nextInputIdx++;
          const clayAsset = mediaById.get(activeReveal.clayMediaId);
          if (clayAsset?.kind === 'image') {
            inputArgs.push('-loop', '1', '-t', fmtSec(durationSec), '-i', clayAbs);
          } else {
            inputArgs.push('-t', fmtSec(durationSec), '-i', clayAbs);
          }
          clayReadyLabel = `clay_src_${clayIdx}`;
          filterParts.push(
            `[${clayIdx}:v]scale=${composeW}:${composeH}:force_original_aspect_ratio=increase:flags=${scaleFlags},crop=${composeW}:${composeH},fps=${fps},format=gbrp[${clayReadyLabel}]`,
          );
        } catch {
          clayReadyLabel = null;
        }
      }

      if (clayReadyLabel) {
        filterParts.push(
          buildDiagonalClayRevealFilter({
            startFrame: activeReveal.startFrame,
            endFrame: activeReveal.endFrame,
            lengthFrames: activeReveal.lengthFrames,
            direction: activeReveal.direction || 'se',
            bandWidth: activeReveal.bandWidth ?? 0.08,
            clayLabel: clayReadyLabel,
            finalLabel: preRevealLabel,
            outputLabel: postRevealLabel,
          }),
        );
      } else {
        const claySplit = `rev_clay_${layerSeq}`;
        const finSplit = `rev_fin_${layerSeq}`;
        const clayGray = `rev_gray_${layerSeq}`;
        filterParts.push(
          `[${preRevealLabel}]split=2[${claySplit}][${finSplit}]`,
          `[${claySplit}]hue=s=0,eq=contrast=0.92:brightness=0.04,format=gbrp[${clayGray}]`,
          buildDiagonalClayRevealFilter({
            startFrame: activeReveal.startFrame,
            endFrame: activeReveal.endFrame,
            lengthFrames: activeReveal.lengthFrames,
            direction: activeReveal.direction || 'se',
            bandWidth: activeReveal.bandWidth ?? 0.08,
            clayLabel: clayGray,
            finalLabel: finSplit,
            outputLabel: postRevealLabel,
          }),
        );
      }
      currentLayer = postRevealLabel;
    }

    if (useBlurredFill) {
      const fg4x5 = `v4x5_${++layerSeq}`;
      filterParts.push(`[${currentLayer}]${RGB_TO_BT709_YUV420P}[${fg4x5}]`);
      filterParts.push(buildReelsBlurredFillFilter(fg4x5, 'vout_raw'));
      filterParts.push(`[vout_raw]format=yuv420p,${BT709_FRAME_PARAMS}[vout]`);
    } else {
      filterParts.push(`[${currentLayer}]${RGB_TO_BT709_YUV420P}[vout]`);
    }

    const args = [
      ...inputArgs,
      '-filter_complex',
      filterParts.join(';'),
      '-map',
      '[vout]',
      '-frames:v',
      String(totalFrames),
      '-r',
      String(fps),
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-crf',
      '10',
      '-pix_fmt',
      'yuv420p',
      ...BT709_COLOR_TAG_ARGS,
      outPath,
    ];

    await runFfmpegWithProgress(args, {
      durationSec,
      signal,
      onProgress,
      onLog,
    });
  },

  async composeAudioMix({
    slug,
    activeAudioClips,
    windowStart,
    windowEnd,
    durationSec,
    targetLufs = undefined,
    truePeakDbtp = -1,
    outPath,
    signal,
    onLog,
  }) {
    if (activeAudioClips.length === 0) {
      onLog?.('No active audio clips; generating compliant silent stereo 48kHz audio bed');
      const res = await runCommandCapture(
        'ffmpeg',
        [
          '-y',
          '-v',
          'error',
          '-f',
          'lavfi',
          '-i',
          'anullsrc=channel_layout=stereo:sample_rate=48000',
          '-t',
          fmtSec(durationSec),
          '-c:a',
          'pcm_s16le',
          outPath,
        ],
        { signal, timeoutMs: 30_000 },
      );
      if (res.exitCode !== 0) {
        throw new Error(`Failed to generate silent audio track: ${res.stderr}`);
      }
      return;
    }

    const inputArgs = ['-y', '-v', 'error'];
    const filterParts = [];
    const mixLabels = [];
    let inputIdx = 0;

    for (const clip of activeAudioClips) {
      const { absPath } = await resolveMediaAssetFile(this.projectStore, slug, clip.mediaId);
      const clipWinStart = Math.max(windowStart, clip.startSec);
      const clipWinEnd = Math.min(windowEnd, clip.startSec + clip.durationSec);
      const visibleDur = Math.max(0.05, clipWinEnd - clipWinStart);
      const relStartMs = Math.max(0, Math.round((clipWinStart - windowStart) * 1000));
      const playbackRate = clip.playbackRate || 1;
      const trimStart = clip.inSec + (clipWinStart - clip.startSec) * playbackRate;
      const trimEnd = trimStart + visibleDur * playbackRate;

      inputArgs.push('-i', absPath);
      const label = `a${inputIdx}`;
      const chain = [
        `atrim=start=${fmtSec(trimStart)}:end=${fmtSec(trimEnd)}`,
        'asetpts=PTS-STARTPTS',
        ...buildAtempoFilters(playbackRate),
        'aresample=48000',
        'aformat=channel_layouts=stereo',
      ];
      const volKfs = getKeyframesFor(clip, 'volume');
      if (volKfs.length > 0) {
        const volOffset = clipWinStart - clip.startSec;
        const shiftedVolKfs = volKfs.map((k) => ({
          ...k,
          timeOffsetSec: Math.max(0, k.timeOffsetSec - volOffset),
        }));
        const volExpr = buildPiecewiseVolumeExpr(shiftedVolKfs, clip.volume ?? 1, 0, 't');
        chain.push(`volume='${volExpr}':eval=frame`);
      } else if (clip.volume !== undefined && clip.volume !== 1) {
        chain.push(`volume=${clip.volume.toFixed(3)}`);
      }
      if (clip.transitionIn && clip.transitionIn.durationSec > 0) {
        chain.push(`afade=t=in:st=0:d=${Math.min(visibleDur / 2, clip.transitionIn.durationSec).toFixed(3)}`);
      }
      if (clip.transitionOut && clip.transitionOut.durationSec > 0) {
        const d = Math.min(visibleDur / 2, clip.transitionOut.durationSec);
        chain.push(`afade=t=out:st=${Math.max(0, visibleDur - d).toFixed(3)}:d=${d.toFixed(3)}`);
      }
      if (relStartMs > 0) {
        chain.push(`adelay=${relStartMs}|${relStartMs}`);
      }

      filterParts.push(`[${inputIdx}:a]${chain.join(',')}[${label}]`);
      mixLabels.push(`[${label}]`);
      inputIdx += 1;
    }

    const loudnormSuffix =
      targetLufs !== undefined ? `,${buildLoudnormFilter(targetLufs, truePeakDbtp)}` : '';

    if (mixLabels.length === 1) {
      filterParts.push(
        `${mixLabels[0]}apad=whole_dur=${fmtSec(durationSec)},atrim=0:${fmtSec(durationSec)}${loudnormSuffix}[aout]`,
      );
    } else {
      filterParts.push(
        `${mixLabels.join('')}amix=inputs=${mixLabels.length}:duration=longest:dropout_transition=0,apad=whole_dur=${fmtSec(durationSec)},atrim=0:${fmtSec(durationSec)}${loudnormSuffix}[aout]`,
      );
    }

    const res = await runCommandCapture(
      'ffmpeg',
      [
        ...inputArgs,
        '-filter_complex',
        filterParts.join(';'),
        '-map',
        '[aout]',
        '-ar',
        '48000',
        '-ac',
        '2',
        '-c:a',
        'pcm_s16le',
        outPath,
      ],
      { signal, timeoutMs: 120_000 },
    );

    if (res.exitCode !== 0) {
      throw new Error(`Audio mix failed: ${res.stderr}`);
    }
  }

};
