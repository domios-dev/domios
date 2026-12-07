import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { evaluateClipCompositingAt, rasterizeMasksAlpha } from '../src/shared/compositing-core.mjs';
import {
  buildMatteMergeFilters,
  fitToCanvasChain,
  hasClipGeneralizedCompositing,
  layerInputArgs,
  matteAlphaFilter,
  projectUsesGeneralizedCompositing,
  resolveClipLayerSources,
} from './exporter/matte-freeze.mjs';
import {
  isImageFilename,
  killChildProcess,
  registerChildProcess,
  resolveMediaAssetFile,
  runCommandCapture,
} from './media.mjs';
import {
  clipOverlapsWindow,
  fmtSec,
  frameEnableRange,
  ptsShiftExpr,
  resolveClipFrameWindow,
  secToFrame,
} from './exporter/frame-time.mjs';
import { BT709_COLOR_TAG_ARGS, BT709_FRAME_PARAMS, RGB_TO_BT709_YUV420P } from './exporter/color.mjs';

export { hasClipGeneralizedCompositing, projectUsesGeneralizedCompositing };

const FFMPEG_BLEND_MAP = Object.freeze({
  normal: 'normal',
  screen: 'screen',
  multiply: 'multiply',
  overlay: 'overlay',
  add: 'addition',
  difference: 'difference',
});

const VIDEO_EXTS = new Set(['.mp4', '.m4v', '.mov', '.webm', '.mkv', '.avi']);

function isImageAssetLocal(asset, absPath = '') {
  if (!asset) return false;
  if (asset.kind === 'image' || asset.kind === 'reference') return true;
  if (asset.kind === 'video' || asset.kind === 'audio' || asset.kind === 'html_scene') return false;
  if (asset.kind === 'generated') {
    const mime = String(asset.mimeType || '').toLowerCase();
    if (mime.startsWith('image/')) return true;
    if (mime.startsWith('video/')) return false;
    const candidate = absPath || asset.relPath || asset.name || '';
    if (isImageFilename(candidate, mime)) return true;
    const ext = path.extname(String(candidate)).toLowerCase();
    if (VIDEO_EXTS.has(ext)) return false;
    return !asset.durationSec;
  }
  return false;
}

function cssColorToFfmpegHex(color, fallback = '0x0b0f17') {
  if (!color || typeof color !== 'string') return fallback;
  const trimmed = color.trim();
  const hexMatch = trimmed.match(/^#([0-9a-fA-F]{6})$/);
  if (hexMatch) return `0x${hexMatch[1]}`;
  const hex3Match = trimmed.match(/^#([0-9a-fA-F]{3})$/);
  if (hex3Match) {
    const [r, g, b] = hex3Match[1].split('');
    return `0x${r}${r}${g}${g}${b}${b}`;
  }
  const rgbaMatch = trimmed.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([0-9.]+))?\s*\)/i);
  if (rgbaMatch) {
    const r = Number(rgbaMatch[1]).toString(16).padStart(2, '0');
    const g = Number(rgbaMatch[2]).toString(16).padStart(2, '0');
    const b = Number(rgbaMatch[3]).toString(16).padStart(2, '0');
    const a = rgbaMatch[4] !== undefined ? Number(rgbaMatch[4]) : 1;
    return `0x${r}${g}${b}@${Math.max(0, Math.min(1, a)).toFixed(2)}`;
  }
  return fallback;
}

function escapeDrawtext(text) {
  return String(text ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/%/g, '\\%')
    .replace(/\r?\n/g, ' ');
}

function escapeFilterPath(filePath) {
  return path
    .resolve(filePath)
    .replace(/\\/g, '/')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]');
}

let cachedFontPath = undefined;
function resolveFontPath() {
  if (cachedFontPath !== undefined) return cachedFontPath;
  const candidates =
    process.platform === 'win32'
      ? ['C:\\Windows\\Fonts\\arial.ttf', 'C:\\Windows\\Fonts\\segoeui.ttf']
      : process.platform === 'darwin'
        ? ['/System/Library/Fonts/Supplemental/Arial.ttf']
        : ['/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'];
  for (const p of candidates) {
    try {
      if (fs.statSync(p).isFile()) {
        cachedFontPath = p;
        return cachedFontPath;
      }
    } catch {
      // continue
    }
  }
  cachedFontPath = null;
  return null;
}

function buildOverlayOrBlendStep({ bgLabel, fgLabel, outLabel, blendMode, enableRange, seq }) {
  const mode = FFMPEG_BLEND_MAP[blendMode] ? blendMode : 'normal';
  if (mode === 'normal') {
    return [
      `[${bgLabel}]format=rgba[bg_r_${seq}]`,
      `[bg_r_${seq}][${fgLabel}]overlay=0:0:format=rgb:enable='${enableRange}':eof_action=pass,format=rgb24[${outLabel}]`,
    ];
  }
  const ffMode = FFMPEG_BLEND_MAP[mode];
  return [
    `[${bgLabel}]format=gbrp,split=2[bg_b_${seq}][bg_m_${seq}]`,
    `[${fgLabel}]split=2[fg_c_${seq}][fg_as_${seq}]`,
    `[fg_c_${seq}]format=gbrp[fg_rgb_${seq}]`,
    `[fg_as_${seq}]alphaextract[fg_a_${seq}]`,
    `[bg_b_${seq}][fg_rgb_${seq}]blend=all_mode=${ffMode}:enable='${enableRange}':eof_action=pass,format=rgba[bl_rgba_${seq}]`,
    `[bl_rgba_${seq}][fg_a_${seq}]alphamerge[bl_m_${seq}]`,
    `[bg_m_${seq}]format=rgba[bg_mr_${seq}]`,
    `[bg_mr_${seq}][bl_m_${seq}]overlay=0:0:format=rgb:enable='${enableRange}':eof_action=pass,format=rgb24[${outLabel}]`,
  ];
}

/**
 * Spawns one CPU FFmpeg process, pipes raw frames produced by `writeFrames(writeBuf)`
 * into stdin, handles backpressure and AbortSignal, and resolves on exit 0.
 */
async function runFfmpegWithRawStdin(args, { writeFrames, signal, onLog } = {}) {
  const child = registerChildProcess(
    spawn('ffmpeg', args, {
      stdio: ['pipe', 'ignore', 'pipe'],
      windowsHide: true,
    }),
  );

  let stderrText = '';
  child.stderr.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    stderrText += text;
    if (onLog) {
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) onLog(line.trim());
      }
    }
  });

  let stdinError = null;
  child.stdin.on('error', (err) => {
    stdinError = err;
  });

  const exitPromise = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => {
      if (signal?.aborted) {
        const err = new Error('Export cancelled');
        err.name = 'AbortError';
        reject(err);
        return;
      }
      if (code === 0) resolve();
      else {
        const tail = stderrText.trim().split(/\r?\n/).slice(-10).join('\n');
        reject(new Error(`Compositing ffmpeg exited with code ${code}: ${tail}`));
      }
    });
  });

  const waitForDrain = () =>
    new Promise((resolve, reject) => {
      if (stdinError) return reject(stdinError);
      if (child.exitCode !== null || child.stdin.destroyed || child.stdin.writableEnded) {
        return reject(new Error(`Compositing ffmpeg closed stdin early: ${stderrText.trim()}`));
      }
      if (signal?.aborted) {
        const err = new Error('Export cancelled');
        err.name = 'AbortError';
        return reject(err);
      }
      const cleanup = () => {
        child.stdin.removeListener('drain', onDrain);
        child.stdin.removeListener('close', onClose);
        child.stdin.removeListener('error', onErr);
        child.removeListener('close', onClose);
        child.removeListener('error', onErr);
        if (signal) signal.removeEventListener('abort', onSigAbort);
      };
      const onDrain = () => {
        cleanup();
        resolve();
      };
      const onErr = (err) => {
        cleanup();
        reject(err);
      };
      const onClose = () => {
        cleanup();
        reject(new Error(`Compositing ffmpeg exited before stdin drain: ${stderrText.trim()}`));
      };
      const onSigAbort = () => {
        cleanup();
        const err = new Error('Export cancelled');
        err.name = 'AbortError';
        reject(err);
      };
      child.stdin.once('drain', onDrain);
      child.stdin.once('close', onClose);
      child.stdin.once('error', onErr);
      child.once('close', onClose);
      child.once('error', onErr);
      if (signal) signal.addEventListener('abort', onSigAbort, { once: true });
    });

  const onAbort = () => killChildProcess(child);
  if (signal) {
    if (signal.aborted) {
      onAbort();
      const err = new Error('Export cancelled');
      err.name = 'AbortError';
      throw err;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }

  const writeChunk = async (buf) => {
    if (stdinError) throw stdinError;
    if (child.exitCode !== null || child.stdin.destroyed) {
      throw new Error(`Compositing ffmpeg terminated early: ${stderrText.trim()}`);
    }
    const ok = child.stdin.write(buf);
    if (!ok) {
      await waitForDrain();
    }
  };

  try {
    await writeFrames(writeChunk);
    if (!child.stdin.destroyed) child.stdin.end();
    await exitPromise;
  } catch (err) {
    try {
      child.stdin.destroy();
    } catch {
      // ignore
    }
    killChildProcess(child);
    await exitPromise.catch(() => {});
    throw err;
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Pure-JS exact inverse affine warp + mask rasterization for rotated or animated-geometry clips.
 * Transforms a canvas-fitted RGBA source frame into an output RGBA frame matching
 * src/shared/compositing-core.mjs bit-for-bit.
 */
function warpRgbaFrameWithCompositing(srcRgba, outRgba, width, height, transform, masks) {
  outRgba.fill(0);
  const crop = transform.crop || { top: 0, right: 0, bottom: 0, left: 0 };
  const cropLeftPx = crop.left * width;
  const cropTopPx = crop.top * height;
  const cw = Math.max(1, width * (1 - crop.left - crop.right));
  const ch = Math.max(1, height * (1 - crop.top - crop.bottom));

  const sx = Math.max(1e-4, transform.scale?.x ?? 1);
  const sy = Math.max(1e-4, transform.scale?.y ?? 1);
  const sw = cw * sx;
  const sh = ch * sy;

  const posX = (transform.position?.x ?? 0.5) * width;
  const posY = (transform.position?.y ?? 0.5) * height;
  const anchorX = (transform.anchor?.x ?? 0.5) * sw;
  const anchorY = (transform.anchor?.y ?? 0.5) * sh;

  const rad = -((transform.rotation || 0) * Math.PI) / 180;
  const cosR = Math.cos(rad);
  const sinR = Math.sin(rad);
  const invSx = 1 / sx;
  const invSy = 1 / sy;

  const hasMasks = Array.isArray(masks) && masks.length > 0;
  const opacity = Math.max(0, Math.min(1, Number(transform.opacity ?? 1)));
  const maskAlpha = hasMasks
    ? rasterizeMasksAlpha(masks, width, height, { opacityMultiplier: opacity })
    : null;

  const maxSrcX = width - 1;
  const maxSrcY = height - 1;
  const cropRightPx = cropLeftPx + cw;
  const cropBottomPx = cropTopPx + ch;

  for (let py = 0; py < height; py++) {
    const dy = py + 0.5 - posY;
    const rowOff = py * width;
    for (let px = 0; px < width; px++) {
      const mAlpha = maskAlpha ? maskAlpha[rowOff + px] : Math.round(opacity * 255);
      if (mAlpha === 0) continue;

      const dx = px + 0.5 - posX;
      // Rotate into local scaled rect coordinates around anchor
      const lx = dx * cosR - dy * sinR + anchorX;
      const ly = dx * sinR + dy * cosR + anchorY;
      if (lx < 0 || ly < 0 || lx > sw || ly > sh) continue;

      const srcX = cropLeftPx + lx * invSx - 0.5;
      const srcY = cropTopPx + ly * invSy - 0.5;
      if (srcX < cropLeftPx - 0.5 || srcX > cropRightPx - 0.5 || srcY < cropTopPx - 0.5 || srcY > cropBottomPx - 0.5) {
        continue;
      }

      const x0 = Math.max(0, Math.min(maxSrcX, Math.floor(srcX)));
      const y0 = Math.max(0, Math.min(maxSrcY, Math.floor(srcY)));
      const x1 = Math.min(maxSrcX, x0 + 1);
      const y1 = Math.min(maxSrcY, y0 + 1);
      const fx = Math.max(0, Math.min(1, srcX - x0));
      const fy = Math.max(0, Math.min(1, srcY - y0));

      const i00 = (y0 * width + x0) * 4;
      const i10 = (y0 * width + x1) * 4;
      const i01 = (y1 * width + x0) * 4;
      const i11 = (y1 * width + x1) * 4;

      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const dstIdx = (rowOff + px) * 4;
      outRgba[dstIdx] = Math.round(
        srcRgba[i00] * w00 + srcRgba[i10] * w10 + srcRgba[i01] * w01 + srcRgba[i11] * w11,
      );
      outRgba[dstIdx + 1] = Math.round(
        srcRgba[i00 + 1] * w00 + srcRgba[i10 + 1] * w10 + srcRgba[i01 + 1] * w01 + srcRgba[i11 + 1] * w11,
      );
      outRgba[dstIdx + 2] = Math.round(
        srcRgba[i00 + 2] * w00 + srcRgba[i10 + 2] * w10 + srcRgba[i01 + 2] * w01 + srcRgba[i11 + 2] * w11,
      );
      const srcA = Math.round(
        srcRgba[i00 + 3] * w00 + srcRgba[i10 + 3] * w10 + srcRgba[i01 + 3] * w01 + srcRgba[i11 + 3] * w11,
      );
      outRgba[dstIdx + 3] = Math.round((srcA * mAlpha) / 255);
    }
  }
}

/**
 * Deterministic CPU FFmpeg layer compositor (`-threads 2`, `libx264 -preset ultrafast`,
 * strictly one FFmpeg process at a time). Composites visual tracks in z-order (lower
 * track.order at bottom, higher track.order on top) with bit-for-bit parity to
 * `src/shared/compositing-core.mjs`.
 */
export async function renderCompositedVideoTrack({
  projectStore,
  project,
  activeVisualClips,
  mediaById,
  capturedScenePaths = new Map(),
  capturedOverlayPaths = new Map(),
  windowStart = 0,
  windowEnd,
  durationSec,
  width,
  height,
  fps,
  theme = 'dark',
  presetCfg = null,
  outPath,
  tmpDir,
  threads = 2,
  signal,
  onProgress,
  onLog,
}) {
  const slug = project.metadata.slug;
  const threadStr = String(Math.max(1, Math.min(2, Number(threads) || 2)));
  const bgHex = cssColorToFfmpegHex(project.metadata.canvas?.backgroundColor, '0x0b0f17');
  const useBlurredFill = Boolean(presetCfg?.blurredFill && width === 1080 && height === 1920);
  const composeW = useBlurredFill ? 1080 : width;
  const composeH = useBlurredFill ? 1350 : height;
  const scaleFlags = presetCfg?.scaleFlags || 'lanczos';
  const totalFrames = Math.max(1, secToFrame(durationSec, fps));
  // Matroska stores 1 ms timestamps; re-deriving whole-frame PTS keeps the base aligned with exact layer PTS.
  const baseNorm = (label) => `[0:v]fps=${fps}[${label}]`;

  const workDir = path.join(tmpDir || path.dirname(outPath), '.comp-layers');
  await fsp.mkdir(workDir, { recursive: true });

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

  try {
    // Step 0: Create lossless RGB base canvas
    let currentBase = path.join(workDir, 'base_0.mkv');
    const initRes = await runCommandCapture(
      'ffmpeg',
      [
        '-y',
        '-v',
        'error',
        '-threads',
        threadStr,
        '-f',
        'lavfi',
        '-i',
        `color=c=${bgHex}:s=${composeW}x${composeH}:r=${fps}:d=${fmtSec(durationSec)}`,
        '-r',
        String(fps),
        '-frames:v',
        String(totalFrames),
        '-c:v',
        'libx264rgb',
        '-preset',
        'ultrafast',
        '-crf',
        '0',
        '-pix_fmt',
        'rgb24',
        currentBase,
      ],
      { signal, timeoutMs: 120_000 },
    );
    if (initRes.exitCode !== 0) {
      throw new Error(`Compositing base canvas init failed: ${initRes.stderr}`);
    }

    const totalSteps = Math.max(1, orderedVisualClips.length + 1);
    let stepSeq = 0;

    for (let i = 0; i < orderedVisualClips.length; i++) {
      const clip = orderedVisualClips[i];
      if (!clipOverlapsWindow(clip, secToFrame(windowStart, fps), secToFrame(windowEnd, fps), fps)) continue;

      const span = resolveClipFrameWindow(clip, { windowStart, windowEnd, fps });
      const { relEnd, relStartFrame, relEndFrame, localOffsetSec } = span;
      const clipFrames = span.frames;
      const enableRange = frameEnableRange(relStartFrame, relEndFrame, fps);

      const nextBase = path.join(workDir, `base_${++stepSeq}.mkv`);
      let producedNext = false;

      // 1. Captured HTML overlay clip
      if (clip.overlay && capturedOverlayPaths.has(clip.id)) {
        const ovPath = capturedOverlayPaths.get(clip.id);
        const padTailSec = Math.max(0.2, durationSec - relEnd + 0.2);
        const filterComplex = [
          `[1:v]format=rgba,fps=${fps},tpad=stop_mode=add:color=0x00000000:stop_duration=${fmtSec(padTailSec)},setpts=${ptsShiftExpr(relStartFrame, fps)}[ov]`,
          `[0:v]fps=${fps},format=rgba[bg_r]`,
          `[bg_r][ov]overlay=0:0:shortest=1:format=rgb:enable='${enableRange}',format=rgb24[vout]`,
        ].join(';');
        const ovRes = await runCommandCapture(
          'ffmpeg',
          [
            '-y',
            '-v',
            'error',
            '-threads',
            threadStr,
            '-i',
            currentBase,
            '-i',
            ovPath,
            '-filter_complex',
            filterComplex,
            '-map',
            '[vout]',
            '-r',
            String(fps),
            '-frames:v',
            String(totalFrames),
            '-c:v',
            'libx264rgb',
            '-preset',
            'ultrafast',
            '-crf',
            '0',
            '-pix_fmt',
            'rgb24',
            nextBase,
          ],
          { signal, timeoutMs: 120_000 },
        );
        if (ovRes.exitCode !== 0) {
          throw new Error(`Overlay composite failed on clip '${clip.id}': ${ovRes.stderr}`);
        }
        producedNext = true;
      } else if (!clip.mediaId && clip.textContent) {
        // 2. Text-only clip
        const tc = clip.textContent;
        const eval0 = evaluateClipCompositingAt(clip, localOffsetSec, {
          canvasWidth: composeW,
          canvasHeight: composeH,
        });
        const fontColor = cssColorToFfmpegHex(
          theme === 'light' ? tc.colorLight : tc.colorDark,
          theme === 'light' ? '0x0f172a' : '0xf8fafc',
        );
        const boxColor = cssColorToFfmpegHex(
          theme === 'light' ? tc.backgroundLight : tc.backgroundDark,
          '0x0f172a@0.78',
        );
        const scaleFactor = Math.min(composeW / 1920, composeH / 1080);
        const fontSize = Math.max(14, Math.round((tc.fontSizePx || 42) * Math.max(0.5, scaleFactor)));
        const xPos = Math.round(eval0.transform.position.x * composeW);
        const yPos = Math.round(eval0.transform.position.y * composeH);
        const escaped = escapeDrawtext(tc.text);
        const fontFile = resolveFontPath();
        const fontPrefix = fontFile ? `fontfile='${escapeFilterPath(fontFile)}':` : '';
        const vf = `format=rgba,drawtext=${fontPrefix}text='${escaped}':fontsize=${fontSize}:fontcolor=${fontColor}:box=1:boxcolor=${boxColor}:boxborderw=10:x=${xPos}-text_w/2:y=${yPos}-text_h/2:enable='${enableRange}',format=rgb24`;
        const txtRes = await runCommandCapture(
          'ffmpeg',
          [
            '-y',
            '-v',
            'error',
            '-threads',
            threadStr,
            '-i',
            currentBase,
            '-vf',
            vf,
            '-r',
            String(fps),
            '-frames:v',
            String(totalFrames),
            '-c:v',
            'libx264rgb',
            '-preset',
            'ultrafast',
            '-crf',
            '0',
            '-pix_fmt',
            'rgb24',
            nextBase,
          ],
          { signal, timeoutMs: 120_000 },
        );
        if (txtRes.exitCode !== 0) {
          throw new Error(`Text composite failed on clip '${clip.id}': ${txtRes.stderr}`);
        }
        producedNext = true;
      } else if (clip.mediaId && mediaById.has(clip.mediaId)) {
        // 3. Visual media / scene clip with generalized transform, masks, keyframes, and blend modes
        const asset = mediaById.get(clip.mediaId);
        let sourceAbsPath = null;
        let isImage = false;
        let isCapturedScene = false;

        if (asset.kind === 'html_scene') {
          sourceAbsPath = capturedScenePaths.get(clip.id);
          isCapturedScene = true;
        } else if (
          asset.kind === 'video' ||
          asset.kind === 'image' ||
          asset.kind === 'generated' ||
          asset.kind === 'reference'
        ) {
          const resolved = await resolveMediaAssetFile(projectStore, slug, asset.id);
          sourceAbsPath = resolved.absPath;
          isImage = isImageAssetLocal(asset, sourceAbsPath);
        }

        if (sourceAbsPath) {
          const layerSources = await resolveClipLayerSources({
            projectStore,
            slug,
            clip,
            asset,
            mediaById,
            sourceAbsPath,
            isImage,
            isCapturedScene,
            workDir,
            seq: stepSeq,
            signal,
          });
          sourceAbsPath = layerSources.source.absPath;
          isImage = layerSources.source.isStill;
          const matte = layerSources.matte;
          const kfs = Array.isArray(clip.compositingKeyframes) ? clip.compositingKeyframes : [];
          const hasAnimatedGeometry = kfs.some(
            (k) => k.property.startsWith('xf.') && k.property !== 'xf.opacity',
          );
          const eval0 = evaluateClipCompositingAt(clip, localOffsetSec, {
            canvasWidth: composeW,
            canvasHeight: composeH,
          });
          const hasRotation = Math.abs(eval0.transform.rotation) > 1e-4;
          const hasMasks = Array.isArray(clip.masks) && clip.masks.length > 0;
          const hasAnimatedOpacity = kfs.some((k) => k.property === 'xf.opacity');
          const needsDynamicAlphaPipe = hasMasks || hasAnimatedOpacity || eval0.transform.opacity < 0.999;
          const blendMode = eval0.transform.blendMode || 'normal';

          const playbackRate = clip.playbackRate || 1;
          const trimStart = span.sourceInSec;
          const srcDur = span.sourceDurSec;
          const visibleDur = span.visibleDur;
          const fitRate = isCapturedScene ? 1 : playbackRate;
          const loopDurSec = visibleDur + 1 / fps;
          const timedInput = (absPath, isStill, isScene = false) =>
            layerInputArgs({ absPath, isStill, isCapturedScene: isScene, loopDurSec, trimStart, srcDur, playbackRate, fps });

          if (!hasAnimatedGeometry && !hasRotation) {
            // Fast & bit-exact path: FFmpeg crop/scale/place + raw gray mask pipe via alphamerge
            const t = eval0.transform;
            const cw = Math.max(2, Math.round(composeW * (1 - t.crop.left - t.crop.right)));
            const ch = Math.max(2, Math.round(composeH * (1 - t.crop.top - t.crop.bottom)));
            const cx = Math.max(0, Math.min(composeW - cw, Math.round(composeW * t.crop.left)));
            const cy = Math.max(0, Math.min(composeH - ch, Math.round(composeH * t.crop.top)));
            const sw = Math.max(2, Math.round(cw * t.scale.x));
            const sh = Math.max(2, Math.round(ch * t.scale.y));
            const leftPx = Math.round(t.position.x * composeW - t.anchor.x * sw);
            const topPx = Math.round(t.position.y * composeH - t.anchor.y * sh);
            const isFullFrame = leftPx === 0 && topPx === 0 && sw === composeW && sh === composeH;

            const fitChain = fitToCanvasChain({ playbackRate: fitRate, isStill: isImage, composeW, composeH, scaleFlags, fps });
            const xfChain = [];
            if (cw < composeW || ch < composeH) {
              xfChain.push(`crop=${cw}:${ch}:${cx}:${cy}`);
            }
            if (sw !== cw || sh !== ch) {
              xfChain.push(`scale=${sw}:${sh}:flags=${scaleFlags}`);
            }
            xfChain.push('format=rgba');

            // The matte is applied in clip space before crop/scale/placement, so it follows the clip's transform.
            const maskInputIdx = matte ? 3 : 2;
            const filterParts = [];
            if (matte) {
              const matteChain = [
                ...fitToCanvasChain({ playbackRate: fitRate, isStill: matte.isStill, composeW, composeH, scaleFlags, fps }),
                matteAlphaFilter(matte.mode),
              ];
              filterParts.push(
                `[1:v]${fitChain.join(',')}[c_fit]`,
                `[2:v]${matteChain.join(',')}[c_matte]`,
                ...buildMatteMergeFilters({ srcLabel: 'c_fit', matteLabel: 'c_matte', outLabel: 'c_matted', seq: stepSeq }),
                `[c_matted]${xfChain.join(',')}[c_scaled]`,
              );
            } else {
              filterParts.push(`[1:v]${[...fitChain, ...xfChain].join(',')}[c_scaled]`);
            }

            let placedLabel = 'c_scaled';
            if (!isFullFrame) {
              filterParts.push(
                `color=c=black@0.0:s=${composeW}x${composeH}:r=${fps}:d=${(visibleDur + 1 / fps).toFixed(4)},format=rgba[c_empty]`,
                `[c_empty][c_scaled]overlay=x=${leftPx}:y=${topPx}:format=rgb:shortest=1[c_canvas]`,
              );
              placedLabel = 'c_canvas';
            }

            let maskedLabel = placedLabel;
            if (needsDynamicAlphaPipe) {
              if (isFullFrame && !matte) {
                filterParts.push(`[${placedLabel}][${maskInputIdx}:v]alphamerge[c_masked]`);
              } else {
                filterParts.push(
                  `[${placedLabel}]split=2[cm_rgb][cm_asrc]`,
                  `[cm_asrc]alphaextract[cm_a]`,
                  `[cm_a][${maskInputIdx}:v]blend=all_expr='(A*B)/255'[cm_afinal]`,
                  `[cm_rgb][cm_afinal]alphamerge[c_masked]`,
                );
              }
              maskedLabel = 'c_masked';
            }

            filterParts.push(`[${maskedLabel}]setpts=${ptsShiftExpr(relStartFrame, fps)}[fg]`);
            filterParts.push(
              baseNorm('bgn'),
              ...buildOverlayOrBlendStep({
                bgLabel: 'bgn',
                fgLabel: 'fg',
                outLabel: 'vout',
                blendMode,
                enableRange,
                seq: stepSeq,
              }),
            );

            const ffArgs = [
              '-y',
              '-v',
              'error',
              '-threads',
              threadStr,
              '-i',
              currentBase,
              ...timedInput(sourceAbsPath, isImage, isCapturedScene),
            ];
            if (matte) ffArgs.push(...timedInput(matte.absPath, matte.isStill));

            if (needsDynamicAlphaPipe) {
              ffArgs.push(
                '-f',
                'rawvideo',
                '-pix_fmt',
                'gray',
                '-s',
                `${composeW}x${composeH}`,
                '-r',
                String(fps),
                '-i',
                'pipe:0',
              );
            }

            ffArgs.push(
              '-filter_complex',
              filterParts.join(';'),
              '-map',
              '[vout]',
              '-r',
              String(fps),
              '-frames:v',
              String(totalFrames),
              '-c:v',
              'libx264rgb',
              '-preset',
              'ultrafast',
              '-crf',
              '0',
              '-pix_fmt',
              'rgb24',
              nextBase,
            );

            if (needsDynamicAlphaPipe) {
              const hasMaskAnim = kfs.some((k) => k.property.startsWith('mask.'));
              const isStaticAlpha = !hasMaskAnim && !hasAnimatedOpacity;
              const cachedMaskBuf = isStaticAlpha
                ? Buffer.from(
                    rasterizeMasksAlpha(eval0.masks, composeW, composeH, {
                      opacityMultiplier: eval0.transform.opacity,
                    }),
                  )
                : null;

              await runFfmpegWithRawStdin(ffArgs, {
                signal,
                onLog,
                writeFrames: async (writeChunk) => {
                  // Write clipFrames + 1 pad frame so alphamerge never starves on boundary rounding
                  const count = clipFrames + 1;
                  for (let f = 0; f < count; f++) {
                    if (cachedMaskBuf) {
                      await writeChunk(cachedMaskBuf);
                    } else {
                      const tLocal = localOffsetSec + Math.min(f, clipFrames - 1) / fps;
                      const evalF = evaluateClipCompositingAt(clip, tLocal, {
                        canvasWidth: composeW,
                        canvasHeight: composeH,
                      });
                      const maskArr = rasterizeMasksAlpha(evalF.masks, composeW, composeH, {
                        opacityMultiplier: evalF.transform.opacity,
                      });
                      await writeChunk(Buffer.from(maskArr.buffer, maskArr.byteOffset, maskArr.byteLength));
                    }
                  }
                },
              });
            } else {
              const res = await runCommandCapture('ffmpeg', ffArgs, { signal, timeoutMs: 120_000 });
              if (res.exitCode !== 0) {
                throw new Error(`Compositing layer failed on clip '${clip.id}': ${res.stderr}`);
              }
            }
            producedNext = true;
          } else {
            // Rotated or animated-geometry path: decode fitted RGBA sequentially, warp per-frame in JS, pipe RGBA to FFmpeg
            const rawSrcPath = path.join(workDir, `src_${stepSeq}.rgba`);
            const frameBytes = composeW * composeH * 4;
            // A still clip decodes one frame unless a moving matte needs every frame.
            const decodeStill = isImage && (!matte || matte.isStill);
            const decFps = decodeStill ? null : fps;
            const decodeInput = (absPath, isStill, isScene = false) =>
              decodeStill ? ['-i', absPath] : timedInput(absPath, isStill, isScene);
            const decodeArgs = ['-y', '-v', 'error', '-threads', threadStr, ...decodeInput(sourceAbsPath, isImage, isCapturedScene)];
            const decFit = fitToCanvasChain({ playbackRate: fitRate, isStill: isImage, composeW, composeH, scaleFlags, fps: decFps });
            if (matte) {
              const matteChain = [
                ...fitToCanvasChain({ playbackRate: fitRate, isStill: matte.isStill, composeW, composeH, scaleFlags, fps: decFps }),
                matteAlphaFilter(matte.mode),
              ];
              decodeArgs.push(
                ...decodeInput(matte.absPath, matte.isStill),
                '-filter_complex',
                [
                  `[0:v]${decFit.join(',')}[d_src]`,
                  `[1:v]${matteChain.join(',')}[d_matte]`,
                  ...buildMatteMergeFilters({ srcLabel: 'd_src', matteLabel: 'd_matte', outLabel: 'd_out', seq: stepSeq }),
                ].join(';'),
                '-map',
                '[d_out]',
              );
            } else {
              decodeArgs.push('-vf', [...decFit, 'format=rgba'].join(','));
            }
            decodeArgs.push(
              '-frames:v',
              String(decodeStill ? 1 : clipFrames),
              '-f',
              'rawvideo',
              '-pix_fmt',
              'rgba',
              rawSrcPath,
            );

            const decRes = await runCommandCapture('ffmpeg', decodeArgs, { signal, timeoutMs: 120_000 });
            if (decRes.exitCode !== 0) {
              throw new Error(`Source RGBA decode failed on clip '${clip.id}': ${decRes.stderr}`);
            }

            const filterParts = [
              `[1:v]setpts=${ptsShiftExpr(relStartFrame, fps)}[fg]`,
              baseNorm('bgn'),
              ...buildOverlayOrBlendStep({
                bgLabel: 'bgn',
                fgLabel: 'fg',
                outLabel: 'vout',
                blendMode,
                enableRange,
                seq: stepSeq,
              }),
            ];

            const compArgs = [
              '-y',
              '-v',
              'error',
              '-threads',
              threadStr,
              '-i',
              currentBase,
              '-f',
              'rawvideo',
              '-pix_fmt',
              'rgba',
              '-s',
              `${composeW}x${composeH}`,
              '-r',
              String(fps),
              '-i',
              'pipe:0',
              '-filter_complex',
              filterParts.join(';'),
              '-map',
              '[vout]',
              '-r',
              String(fps),
              '-frames:v',
              String(totalFrames),
              '-c:v',
              'libx264rgb',
              '-preset',
              'ultrafast',
              '-crf',
              '0',
              '-pix_fmt',
              'rgb24',
              nextBase,
            ];

            const fh = await fsp.open(rawSrcPath, 'r');
            try {
              const st = await fh.stat();
              const availableFrames = Math.max(1, Math.floor(st.size / frameBytes));
              const srcBuf = Buffer.alloc(frameBytes);
              const outBuf = Buffer.alloc(frameBytes);
              let lastLoadedIdx = -1;

              await runFfmpegWithRawStdin(compArgs, {
                signal,
                onLog,
                writeFrames: async (writeChunk) => {
                  const count = clipFrames + 1;
                  for (let f = 0; f < count; f++) {
                    const srcIdx = decodeStill ? 0 : Math.min(f, availableFrames - 1);
                    if (srcIdx !== lastLoadedIdx) {
                      await fh.read(srcBuf, 0, frameBytes, srcIdx * frameBytes);
                      lastLoadedIdx = srcIdx;
                    }
                    const tLocal = localOffsetSec + Math.min(f, clipFrames - 1) / fps;
                    const evalF = evaluateClipCompositingAt(clip, tLocal, {
                      canvasWidth: composeW,
                      canvasHeight: composeH,
                    });
                    warpRgbaFrameWithCompositing(srcBuf, outBuf, composeW, composeH, evalF.transform, evalF.masks);
                    await writeChunk(Buffer.from(outBuf));
                  }
                },
              });
            } finally {
              await fh.close().catch(() => {});
              await fsp.rm(rawSrcPath, { force: true }).catch(() => {});
            }
            producedNext = true;
          }
        }
      }

      if (producedNext) {
        const prevBase = currentBase;
        currentBase = nextBase;
        await fsp.rm(prevBase, { force: true }).catch(() => {});
      }

      onProgress?.({
        ratio: Math.min(0.92, (i + 1) / totalSteps),
        frame: Math.round(((i + 1) / totalSteps) * totalFrames),
        fps,
        etaSeconds: null,
      });
    }

    // Final output encoding: CPU software libx264 -preset ultrafast -threads 2 (yuv420p)
    const finalArgs = [
      '-y',
      '-v',
      'error',
      '-threads',
      threadStr,
      '-i',
      currentBase,
    ];
    if (useBlurredFill) {
      finalArgs.push(
        '-filter_complex',
        `[0:v]${RGB_TO_BT709_YUV420P},split=2[fg][bg];[bg]scale=1080:1920:force_original_aspect_ratio=increase:flags=lanczos,crop=1080:1920,boxblur=24:4,eq=brightness=-0.22:saturation=0.85[blur];[blur][fg]overlay=x=0:y=285,format=yuv420p,${BT709_FRAME_PARAMS}[vout]`,
        '-map',
        '[vout]',
      );
    } else {
      finalArgs.push('-vf', RGB_TO_BT709_YUV420P);
    }
    finalArgs.push(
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
    );

    const finalRes = await runCommandCapture('ffmpeg', finalArgs, { signal, timeoutMs: 120_000 });
    if (finalRes.exitCode !== 0) {
      throw new Error(`Compositing final encode failed: ${finalRes.stderr}`);
    }

    onProgress?.({ ratio: 1, frame: totalFrames, fps, etaSeconds: 0 });
  } finally {
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
