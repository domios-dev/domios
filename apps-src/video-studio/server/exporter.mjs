import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { z } from 'zod';
import {
  ExportPresetSchema,
  FrameRateSchema,
  HttpError,
  StudioThemeSchema,
  atomicWriteFile,
  atomicWriteJson,
  cuesToSrt,
  resolveContainedPath,
  resolveShotSlotPlayback,
} from './projects.mjs';
import {
  isImageFilename,
  killChildProcess,
  registerChildProcess,
  resolveMediaAssetFile,
  runCommandCapture,
} from './media.mjs';
import {
  captureHtmlOverlayFrames,
  captureHtmlSceneFrames,
  captureSingleSceneFrame,
} from './capture.mjs';
import {
  hasClipGeneralizedCompositing,
  projectUsesGeneralizedCompositing,
  renderCompositedVideoTrack,
} from './compositing-export.mjs';

// ============================================================================
// Constants & Request Validation
// ============================================================================

const HARD_25MB_LIMIT = 25 * 1024 * 1024;
const TARGET_SHARE_BYTES = 24 * 1024 * 1024;
const NULL_SINK = process.platform === 'win32' ? 'NUL' : '/dev/null';
const MAX_LOG_LINES = 250;

export const CreateExportRequestSchema = z.object({
  preset: ExportPresetSchema.optional(),
  presets: z.array(ExportPresetSchema).min(1).optional(),
  all: z.boolean().optional(),
  startSec: z.number().nonnegative().optional(),
  endSec: z.number().positive().optional(),
  width: z.number().int().min(64).max(3840).optional(),
  height: z.number().int().min(64).max(2160).optional(),
  fps: z.union([z.literal(12), FrameRateSchema]).optional(),
  theme: StudioThemeSchema.optional(),
  includeContactSheet: z.boolean().default(false),
  includePoster: z.boolean().default(false),
  posterTimeSec: z.number().nonnegative().optional(),
  concurrency: z.number().int().min(1).max(4).default(1),
});

export const ALL_DESTINATION_BATCH_PRESETS = [
  'hero_16x9_master',
  'short_9x16_cut',
  'instagram_4x5_feed',
  'square_1x1',
  'threads_9x16',
];

export const EXPORT_PRESET_CONFIGS = {
  hero_16x9_master: {
    width: 1920,
    height: 1080,
    aspect: '16:9',
    defaultFps: 30,
    mode: 'master',
    targetLufs: -14,
    truePeakDbtp: -1,
    scaleFlags: 'lanczos',
    blurredFill: false,
    includeReveal: false,
    writeFinishJson: false,
    burnCaptions: false,
    softSubtitles: true,
    under25MbTarget: false,
    marginVKey: 'marginV16x9',
    fileSuffix: '16x9-master',
  },
  youtube_16x9_4k: {
    width: 3840,
    height: 2160,
    aspect: '16:9',
    defaultFps: 30,
    mode: 'master',
    targetLufs: -14,
    truePeakDbtp: -1,
    scaleFlags: 'lanczos',
    blurredFill: false,
    includeReveal: false,
    writeFinishJson: false,
    burnCaptions: false,
    softSubtitles: true,
    under25MbTarget: false,
    marginVKey: 'marginV16x9',
    fileSuffix: '16x9-4k',
  },
  hero_16x9_share: {
    width: 1920,
    height: 1080,
    aspect: '16:9',
    defaultFps: 30,
    mode: 'share',
    targetLufs: -14,
    truePeakDbtp: -1,
    scaleFlags: 'lanczos',
    blurredFill: false,
    includeReveal: false,
    writeFinishJson: false,
    burnCaptions: false,
    softSubtitles: false,
    under25MbTarget: true,
    fileSuffix: '16x9-share',
  },
  short_9x16_cut: {
    width: 1080,
    height: 1920,
    aspect: '9:16',
    defaultFps: 30,
    mode: 'share',
    targetLufs: -14,
    truePeakDbtp: -1,
    scaleFlags: 'lanczos',
    blurredFill: true,
    includeReveal: false,
    writeFinishJson: false,
    burnCaptions: false,
    softSubtitles: false,
    under25MbTarget: true,
    fileSuffix: '9x16-cut',
  },
  instagram_4x5_feed: {
    width: 1080,
    height: 1350,
    aspect: '4:5',
    defaultFps: 30,
    mode: 'share',
    targetLufs: -16,
    truePeakDbtp: -1,
    scaleFlags: 'lanczos',
    blurredFill: false,
    includeReveal: true,
    writeFinishJson: true,
    burnCaptions: false,
    softSubtitles: false,
    under25MbTarget: true,
    fileSuffix: '4x5-feed',
  },
  square_1x1: {
    width: 1080,
    height: 1080,
    aspect: '1:1',
    defaultFps: 30,
    mode: 'share',
    targetLufs: -14,
    truePeakDbtp: -1,
    scaleFlags: 'lanczos',
    blurredFill: false,
    includeReveal: false,
    writeFinishJson: false,
    burnCaptions: false,
    softSubtitles: false,
    under25MbTarget: true,
    fileSuffix: '1x1-square',
  },
  threads_9x16: {
    width: 1080,
    height: 1920,
    aspect: '9:16',
    defaultFps: 30,
    mode: 'share',
    targetLufs: -14,
    truePeakDbtp: -1,
    scaleFlags: 'lanczos',
    blurredFill: false,
    includeReveal: false,
    writeFinishJson: false,
    centered4x5SafeZone: true,
    burnCaptions: false,
    softSubtitles: false,
    under25MbTarget: true,
    fileSuffix: 'threads-9x16',
  },
  silent_gif_loop: {
    width: 960,
    height: 540,
    aspect: '16:9',
    defaultFps: 15,
    mode: 'gif',
    scaleFlags: 'lanczos',
    blurredFill: false,
    includeReveal: false,
    writeFinishJson: false,
    burnCaptions: false,
    softSubtitles: false,
    under25MbTarget: false,
    marginVKey: 'marginV16x9',
    fileSuffix: 'loop',
  },
  poster_png: {
    width: 1920,
    height: 1080,
    aspect: '16:9',
    defaultFps: 30,
    mode: 'poster',
    scaleFlags: 'lanczos',
    blurredFill: false,
    includeReveal: false,
    writeFinishJson: false,
    burnCaptions: false,
    softSubtitles: false,
    under25MbTarget: false,
    marginVKey: 'marginV16x9',
    fileSuffix: 'poster',
  },
  contact_sheet_png: {
    width: 1920,
    height: 1080,
    aspect: '16:9',
    defaultFps: 30,
    mode: 'contact_sheet',
    scaleFlags: 'lanczos',
    blurredFill: false,
    includeReveal: false,
    writeFinishJson: false,
    burnCaptions: false,
    softSubtitles: false,
    under25MbTarget: false,
    marginVKey: 'marginV16x9',
    fileSuffix: 'contact-sheet',
  },
  preview_540p: {
    width: 960,
    height: 540,
    aspect: '16:9',
    defaultFps: 24,
    mode: 'preview',
    scaleFlags: 'lanczos',
    blurredFill: false,
    includeReveal: false,
    writeFinishJson: false,
    burnCaptions: false,
    softSubtitles: false,
    under25MbTarget: false,
    marginVKey: 'marginV16x9',
    fileSuffix: 'preview-540p',
  },
};

const PRESET_CONFIGS = EXPORT_PRESET_CONFIGS;

const FALLBACK_DESTINATION_METADATA = Object.freeze({
  hero_16x9_master: { id: 'youtube_16x9_1080p', name: 'YouTube 16:9 1080p', aspect: '16:9' },
  youtube_16x9_4k: { id: 'youtube_16x9_4k', name: 'YouTube 16:9 4K', aspect: '16:9' },
  hero_16x9_share: { id: 'hero_16x9_share', name: '16:9 Share (<25MB)', aspect: '16:9' },
  short_9x16_cut: { id: 'reels_9x16', name: 'Shorts / Vertical 9:16', aspect: '9:16' },
  instagram_4x5_feed: { id: 'reply_4x5', name: '4:5 feed', aspect: '4:5' },
  square_1x1: { id: 'square_1x1', name: 'Square 1:1', aspect: '1:1' },
  threads_9x16: { id: 'threads_9x16', name: 'Threads 9:16', aspect: '9:16' },
  silent_gif_loop: { id: 'silent_gif_loop', name: 'Silent GIF Loop', aspect: '16:9' },
  poster_png: { id: 'poster_png', name: 'Poster PNG', aspect: '16:9' },
  contact_sheet_png: { id: 'contact_sheet_png', name: 'Contact Sheet PNG', aspect: '16:9' },
  preview_540p: { id: 'preview_540p', name: '540p Preview', aspect: '16:9' },
  rough_cut: { id: 'rough_cut', name: 'Rough cut', aspect: '16:9' },
});

export function resolveRenderCategory(preset) {
  if (preset === 'preview_540p' || preset === 'rough_cut') return 'preview';
  const cfg = PRESET_CONFIGS[preset];
  if (cfg?.mode === 'preview') return 'preview';
  return 'render';
}

export function resolveDestinationMetadata(preset, configDestinations = [], fallbackAspect = '16:9') {
  const list = Array.isArray(configDestinations) ? configDestinations : [];
  const matched = list.find((d) => d && (d.presetKey === preset || d.id === preset));
  if (matched) {
    return {
      destinationId: matched.id,
      destinationName: matched.name,
      aspect: matched.aspect || fallbackAspect,
    };
  }
  const fb = FALLBACK_DESTINATION_METADATA[preset];
  if (fb) {
    return {
      destinationId: fb.id,
      destinationName: fb.name,
      aspect: preset === 'preview_540p' || preset === 'rough_cut' ? fallbackAspect : fb.aspect,
    };
  }
  return {
    destinationId: String(preset || 'custom'),
    destinationName: String(preset || 'Custom Export'),
    aspect: fallbackAspect,
  };
}

export function computeMusicLockState(project, jobMusicLockTrack = undefined) {
  if (!project?.musicLock) {
    return jobMusicLockTrack ? 'changed' : 'unlocked';
  }
  if (jobMusicLockTrack !== undefined && jobMusicLockTrack !== null && jobMusicLockTrack !== project.musicLock.track) {
    return 'changed';
  }
  const expectedTrack = String(project.musicLock.track || '').toLowerCase();
  const expectedBase = path
    .basename(project.musicLock.trackPath || project.musicLock.track)
    .toLowerCase();
  const tracksById = new Map((project.timeline?.tracks || []).map((t) => [t.id, t]));
  const mediaById = new Map((project.mediaBin || []).map((a) => [a.id, a]));
  const activeAudioClips = (project.timeline?.clips || []).filter((c) => {
    const tr = tracksById.get(c.trackId);
    return tr?.kind === 'audio' && !tr.muted && !c.muted && c.volume > 0;
  });
  for (const clip of activeAudioClips) {
    const asset = clip.mediaId ? mediaById.get(clip.mediaId) : null;
    const candidates = [
      asset?.relPath ? path.basename(asset.relPath).toLowerCase() : '',
      asset?.name ? asset.name.toLowerCase() : '',
      String(clip.name || '').toLowerCase(),
    ].filter(Boolean);
    const ok = candidates.some((c) => c === expectedBase || c.includes(expectedTrack));
    if (!ok) return 'changed';
  }
  return 'locked';
}

// ============================================================================
// Pure M7 Export Helpers (Testable Directly)
// ============================================================================

const SUPPORTED_EXPORT_FPS = new Set([24, 30, 60]);

export function validateExportFps(projectFps, requestedFps) {
  const proj = Number(projectFps);
  const req = requestedFps === undefined || requestedFps === null ? proj : Number(requestedFps);
  if (!SUPPORTED_EXPORT_FPS.has(proj)) {
    return {
      ok: false,
      projectFps: proj,
      exportFps: req,
      ratio: 0,
      error: `Project frame rate ${proj} fps is unsupported; choose 24, 30, or 60 fps.`,
    };
  }
  if (!SUPPORTED_EXPORT_FPS.has(req)) {
    return {
      ok: false,
      projectFps: proj,
      exportFps: req,
      ratio: 0,
      error: `Export frame rate ${req} fps is unsupported; choose 24, 30, or 60 fps.`,
    };
  }
  if (req > proj) {
    return {
      ok: false,
      projectFps: proj,
      exportFps: req,
      ratio: proj / req,
      error: `Cannot export a ${proj} fps project at ${req} fps because up-conversion is not allowed.`,
    };
  }
  if (proj % req !== 0) {
    return {
      ok: false,
      projectFps: proj,
      exportFps: req,
      ratio: proj / req,
      error: `Cannot export a ${proj} fps project at ${req} fps because ${proj}/${req} is not an integer ratio.`,
    };
  }
  return { ok: true, projectFps: proj, exportFps: req, ratio: proj / req };
}

export function buildLoudnormFilter(presetOrLufs, truePeakDbtp = -1) {
  const targetLufs =
    typeof presetOrLufs === 'string'
      ? (EXPORT_PRESET_CONFIGS[presetOrLufs]?.targetLufs ?? -14)
      : Number(presetOrLufs ?? -14);
  const tp =
    typeof presetOrLufs === 'string'
      ? (EXPORT_PRESET_CONFIGS[presetOrLufs]?.truePeakDbtp ?? truePeakDbtp)
      : Number(truePeakDbtp ?? -1);
  return `loudnorm=I=${targetLufs}:TP=${tp}:LRA=11,aresample=48000`;
}

export function buildAspectFramingFilters({ targetW, targetH, framing = null, scaleFlags = 'lanczos' }) {
  const scaleMul = Math.max(1, Number(framing?.scale ?? 1));
  const panX = Number.isFinite(framing?.x) ? Number(framing.x) : 0;
  const panY = Number.isFinite(framing?.y) ? Number(framing.y) : 0;

  const scaledW = Math.max(targetW, Math.round((targetW * scaleMul) / 2) * 2);
  const scaledH = Math.max(targetH, Math.round((targetH * scaleMul) / 2) * 2);

  const xExpr =
    panX === 0
      ? `(iw-${targetW})/2`
      : Math.abs(panX) <= 1
        ? `max(0,min(iw-${targetW},(iw-${targetW})/2+(${panX.toFixed(4)})*(iw-${targetW})/2))`
        : `max(0,min(iw-${targetW},(iw-${targetW})/2+(${Math.round(panX)})))`;

  const yExpr =
    panY === 0
      ? `(ih-${targetH})/2`
      : Math.abs(panY) <= 1
        ? `max(0,min(ih-${targetH},(ih-${targetH})/2+(${panY.toFixed(4)})*(ih-${targetH})/2))`
        : `max(0,min(ih-${targetH},(ih-${targetH})/2+(${Math.round(panY)})))`;

  return [
    `scale=${scaledW}:${scaledH}:force_original_aspect_ratio=increase:flags=${scaleFlags}`,
    `crop=${targetW}:${targetH}:x='${xExpr}':y='${yExpr}'`,
  ];
}

export function buildReelsBlurredFillFilter(inputLabel = 'v4x5', outputLabel = 'vout') {
  return [
    `[${inputLabel}]split=2[${inputLabel}_fg][${inputLabel}_bg]`,
    `[${inputLabel}_bg]scale=1080:1920:force_original_aspect_ratio=increase:flags=lanczos,crop=1080:1920,boxblur=24:4,eq=brightness=-0.22:saturation=0.85[${inputLabel}_blur]`,
    `[${inputLabel}_blur][${inputLabel}_fg]overlay=x=0:y=285[${outputLabel}]`,
  ].join(';');
}

export const FFMPEG_BLEND_MODE_MAP = Object.freeze({
  normal: 'normal',
  screen: 'screen',
  multiply: 'multiply',
  overlay: 'overlay',
  add: 'addition',
  lighten: 'lighten',
  darken: 'darken',
  difference: 'difference',
});

export function buildPiecewiseOpacityExpr(kfs, fallbackOpacity = 1, relStart = 0, timeVar = 'T') {
  const clamp01 = (v) => Math.max(0, Math.min(1, Number(v)));
  if (!kfs || kfs.length === 0) return clamp01(fallbackOpacity).toFixed(4);
  const sorted = [...kfs].sort((a, b) => a.timeOffsetSec - b.timeOffsetSec);
  if (sorted.length === 1) return clamp01(sorted[0].value).toFixed(4);

  let expr = clamp01(sorted[sorted.length - 1].value).toFixed(4);
  for (let i = sorted.length - 2; i >= 0; i--) {
    const a = sorted[i];
    const b = sorted[i + 1];
    const t0 = (relStart + a.timeOffsetSec).toFixed(4);
    const t1 = (relStart + b.timeOffsetSec).toFixed(4);
    const v0 = clamp01(a.value);
    const v1 = clamp01(b.value);
    const dt = Math.max(0.0001, b.timeOffsetSec - a.timeOffsetSec).toFixed(4);
    let seg;
    if (Math.abs(v1 - v0) < 1e-5) {
      seg = v0.toFixed(4);
    } else {
      const u = `clip((${timeVar}-${t0})/${dt},0,1)`;
      const easing = a.easing || 'linear';
      let easedU = u;
      if (easing === 'easeIn') {
        easedU = `(${u}*${u})`;
      } else if (easing === 'easeOut') {
        easedU = `(1-(1-${u})*(1-${u}))`;
      } else if (easing === 'easeInOut') {
        easedU = `if(lt(${u},0.5),2*${u}*${u},1-pow(-2*${u}+2,2)/2)`;
      }
      seg = `(${v0.toFixed(4)}+(${(v1 - v0).toFixed(4)})*${easedU})`;
    }
    expr = `if(lt(${timeVar},${t1}),${seg},${expr})`;
  }
  const firstT = (relStart + sorted[0].timeOffsetSec).toFixed(4);
  const firstV = clamp01(sorted[0].value).toFixed(4);
  return `if(lt(${timeVar},${firstT}),${firstV},${expr})`;
}

export function buildDiagonalClayRevealFilter({
  startFrame = 0,
  endFrame,
  lengthFrames,
  direction = 'se',
  bandWidth = 0.08,
  clayLabel = 'clay_in',
  finalLabel = 'final_in',
  outputLabel = 'reveal_out',
} = {}) {
  const sf = Math.max(0, Math.floor(Number(startFrame) || 0));
  const len = Math.max(
    1,
    Math.floor(
      lengthFrames !== undefined
        ? Number(lengthFrames)
        : endFrame !== undefined
          ? Number(endFrame) - sf
          : 24,
    ),
  );
  const bw = Math.max(0.001, Math.min(0.4, Number(bandWidth) || 0.08));
  const halfBw = (bw / 2).toFixed(4);
  const diag =
    direction === 'sw'
      ? '(((W-X)/W)+(Y/H))/2'
      : '((X/W)+(Y/H))/2';
  const progress = `clip((N-${sf})/${len},0,1)`;
  const expr = `if(lte(${diag},${progress}-${halfBw}),B,if(gte(${diag},${progress}+${halfBw}),A,A+(B-A)*((${progress}+${halfBw}-${diag})/${bw.toFixed(4)})))`;
  return `[${clayLabel}][${finalLabel}]blend=all_expr='${expr}'[${outputLabel}]`;
}

export function buildPiecewiseVolumeExpr(kfs, fallbackVolume = 1, relStart = 0, timeVar = 't') {
  if (!kfs || kfs.length === 0) return String(fallbackVolume);
  const sorted = [...kfs].sort((a, b) => a.timeOffsetSec - b.timeOffsetSec);
  if (sorted.length === 1) return Number(sorted[0].value).toFixed(4);

  // Build nested if(lt(t, t_i), interp(i-1, i), ...) expression
  let expr = Number(sorted[sorted.length - 1].value).toFixed(4);
  for (let i = sorted.length - 2; i >= 0; i--) {
    const a = sorted[i];
    const b = sorted[i + 1];
    const t0 = (relStart + a.timeOffsetSec).toFixed(3);
    const t1 = (relStart + b.timeOffsetSec).toFixed(3);
    const v0 = Number(a.value).toFixed(4);
    const v1 = Number(b.value).toFixed(4);
    const dt = Math.max(0.001, b.timeOffsetSec - a.timeOffsetSec).toFixed(3);
    const seg =
      Math.abs(b.value - a.value) < 1e-4
        ? v0
        : `(${v0}+(${(b.value - a.value).toFixed(4)})*(${timeVar}-${t0})/${dt})`;
    expr = `if(lt(${timeVar},${t1}),${seg},${expr})`;
  }
  const firstT = (relStart + sorted[0].timeOffsetSec).toFixed(3);
  const firstV = Number(sorted[0].value).toFixed(4);
  return `if(lt(${timeVar},${firstT}),${firstV},${expr})`;
}

function decodeMonoPcmFloat32(filePath, { sampleRate = 2000, maxDurationSec = 10, signal } = {}) {
  return new Promise((resolve, reject) => {
    const args = [
      '-v',
      'error',
      '-i',
      filePath,
      '-vn',
      '-t',
      String(maxDurationSec),
      '-ac',
      '1',
      '-ar',
      String(sampleRate),
      '-f',
      'f32le',
      'pipe:1',
    ];
    const child = registerChildProcess(
      spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }),
    );
    const chunks = [];
    let stderr = '';
    const onAbort = () => killChildProcess(child);
    if (signal) {
      if (signal.aborted) {
        onAbort();
        reject(new Error('Aborted'));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    child.stdout.on('data', (c) => chunks.push(c));
    child.stderr.on('data', (c) => {
      stderr += c.toString('utf8');
    });
    child.once('error', (err) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.once('close', (code) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (code !== 0) {
        reject(new Error(`PCM decode failed (exit ${code}): ${stderr.trim()}`));
        return;
      }
      const buf = Buffer.concat(chunks);
      const count = Math.floor(buf.byteLength / 4);
      const samples = new Float32Array(count);
      for (let i = 0; i < count; i++) {
        samples[i] = buf.readFloatLE(i * 4);
      }
      resolve(samples);
    });
  });
}

function computeNormalizedCrossCorrelationLag(refArr, testArr, maxLag, step = 1) {
  const nRef = refArr.length;
  const nTest = testArr.length;
  if (nRef === 0 || nTest === 0) return { bestLag: 0, correlation: 0 };

  let meanRef = 0;
  for (let i = 0; i < nRef; i++) meanRef += refArr[i];
  meanRef /= nRef;

  let meanTest = 0;
  for (let i = 0; i < nTest; i++) meanTest += testArr[i];
  meanTest /= nTest;

  const refZ = new Float64Array(nRef);
  const testZ = new Float64Array(nTest);
  for (let i = 0; i < nRef; i++) refZ[i] = refArr[i] - meanRef;
  for (let i = 0; i < nTest; i++) testZ[i] = testArr[i] - meanTest;

  const evalLag = (lag) => {
    const startRef = Math.max(0, -lag);
    const endRef = Math.min(nRef, nTest - lag);
    const overlap = endRef - startRef;
    if (overlap < Math.min(nRef, nTest) * 0.25) return -Infinity;
    let num = 0;
    let denRef = 0;
    let denTest = 0;
    for (let i = startRef; i < endRef; i++) {
      const a = refZ[i];
      const b = testZ[i + lag];
      num += a * b;
      denRef += a * a;
      denTest += b * b;
    }
    const denom = Math.sqrt(denRef * denTest);
    if (denom < 1e-12) return 0;
    return num / denom;
  };

  let bestLag = 0;
  let bestCorr = -Infinity;
  const clampedMax = Math.min(maxLag, Math.floor(Math.min(nRef, nTest) * 0.6));
  for (let lag = -clampedMax; lag <= clampedMax; lag += step) {
    const c = evalLag(lag);
    if (c > bestCorr) {
      bestCorr = c;
      bestLag = lag;
    }
  }

  if (step > 1) {
    const refineStart = Math.max(-clampedMax, bestLag - step * 2);
    const refineEnd = Math.min(clampedMax, bestLag + step * 2);
    for (let lag = refineStart; lag <= refineEnd; lag++) {
      const c = evalLag(lag);
      if (c > bestCorr) {
        bestCorr = c;
        bestLag = lag;
      }
    }
  }

  return { bestLag, correlation: Number.isFinite(bestCorr) ? bestCorr : 0 };
}

/**
 * Deterministic audio cross-correlation drift check between an exported file
 * and a reference audio file. Positive signedDriftSec means `filePath` lags
 * behind `referenceAudioPath`.
 */
export async function computeAudioCrossCorrelationDrift(
  filePath,
  referenceAudioPath,
  { maxLagSec = 2.0, sampleRate = 2000, maxDurationSec = 10, signal } = {},
) {
  const [refSamples, testSamples] = await Promise.all([
    decodeMonoPcmFloat32(referenceAudioPath, { sampleRate, maxDurationSec, signal }),
    decodeMonoPcmFloat32(filePath, { sampleRate, maxDurationSec, signal }),
  ]);

  if (refSamples.length < 32 || testSamples.length < 32) {
    return { driftSec: 0, signedDriftSec: 0, correlation: 0, method: 'xcorr' };
  }

  // Compute 5ms-hop RMS energy envelope (200 Hz) so AAC phase shift cannot skew drift
  const hop = Math.max(1, Math.round(sampleRate * 0.005));
  const win = Math.max(hop, Math.round(sampleRate * 0.01));
  const buildEnvelope = (arr) => {
    const count = Math.max(1, Math.floor((arr.length - win) / hop) + 1);
    const env = new Float64Array(count);
    for (let i = 0; i < count; i++) {
      const offset = i * hop;
      let sumSq = 0;
      for (let j = 0; j < win && offset + j < arr.length; j++) {
        const s = arr[offset + j];
        sumSq += s * s;
      }
      env[i] = Math.sqrt(sumSq / win);
    }
    return env;
  };

  const refEnv = buildEnvelope(refSamples);
  const testEnv = buildEnvelope(testSamples);

  const stats = (arr) => {
    let sum = 0;
    for (let i = 0; i < arr.length; i++) sum += arr[i];
    const mean = sum / arr.length;
    let varSum = 0;
    for (let i = 0; i < arr.length; i++) {
      const d = arr[i] - mean;
      varSum += d * d;
    }
    return { mean, std: Math.sqrt(varSum / arr.length) };
  };

  const refEnvStats = stats(refEnv);
  const testEnvStats = stats(testEnv);
  const hasModulatedEnvelope =
    refEnvStats.mean > 1e-5 &&
    testEnvStats.mean > 1e-5 &&
    refEnvStats.std / refEnvStats.mean > 0.05 &&
    testEnvStats.std / testEnvStats.mean > 0.05;

  let signedDriftSec = 0;
  let correlation = 0;

  if (hasModulatedEnvelope) {
    const envRate = sampleRate / hop;
    const maxLagEnv = Math.max(1, Math.round(maxLagSec * envRate));
    const res = computeNormalizedCrossCorrelationLag(refEnv, testEnv, maxLagEnv, 1);
    signedDriftSec = res.bestLag / envRate;
    correlation = res.correlation;
  } else {
    const maxLagSamples = Math.max(1, Math.round(maxLagSec * sampleRate));
    const coarseStep = Math.max(1, Math.round(sampleRate * 0.002));
    const res = computeNormalizedCrossCorrelationLag(refSamples, testSamples, maxLagSamples, coarseStep);
    signedDriftSec = res.bestLag / sampleRate;
    correlation = res.correlation;
  }

  return {
    driftSec: Number(Math.abs(signedDriftSec).toFixed(4)),
    signedDriftSec: Number(signedDriftSec.toFixed(4)),
    correlation: Number(correlation.toFixed(4)),
    method: 'xcorr',
  };
}

export async function verifyExportedAudio(
  filePath,
  {
    targetLufs = -14,
    truePeakDbtp = -1,
    requireNonSilent = true,
    referenceAudioPath = null,
    maxDriftSec = 0.25,
    signal,
  } = {},
) {
  const probeRes = await runCommandCapture(
    'ffprobe',
    ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
    { signal, timeoutMs: 25_000 },
  );
  if (probeRes.exitCode !== 0) {
    return {
      ok: false,
      hasAudio: false,
      nonSilent: false,
      driftSec: 0,
      targetLufs,
      lufs: null,
      truePeak: null,
      summary: 'Audio verification failed: ffprobe could not read file',
    };
  }
  const parsed = JSON.parse(probeRes.stdout || '{}');
  const streams = parsed.streams || [];
  const audioStream = streams.find((s) => s.codec_type === 'audio');
  const videoStream = streams.find((s) => s.codec_type === 'video');

  if (!audioStream) {
    return {
      ok: false,
      hasAudio: false,
      nonSilent: false,
      driftSec: 0,
      targetLufs,
      lufs: null,
      truePeak: null,
      summary: 'Audio verification failed: no audio stream present',
    };
  }

  const vDur = Number(videoStream?.duration || parsed.format?.duration || 0);
  const aDur = Number(audioStream?.duration || parsed.format?.duration || 0);
  let driftSec = vDur > 0 && aDur > 0 ? Number(Math.abs(vDur - aDur).toFixed(4)) : 0;
  let signedDriftSec = undefined;
  let correlation = undefined;
  let driftMethod = 'duration';

  if (referenceAudioPath) {
    const xcorr = await computeAudioCrossCorrelationDrift(filePath, referenceAudioPath, {
      maxLagSec: Math.max(2.0, maxDriftSec * 4),
      signal,
    });
    driftSec = xcorr.driftSec;
    signedDriftSec = xcorr.signedDriftSec;
    correlation = xcorr.correlation;
    driftMethod = 'xcorr';
  }

  const driftOk = driftSec <= maxDriftSec;

  const measureRes = await runCommandCapture(
    'ffmpeg',
    [
      '-v',
      'info',
      '-i',
      filePath,
      '-af',
      `volumedetect,loudnorm=I=${targetLufs}:TP=${truePeakDbtp}:LRA=11:print_format=json`,
      '-f',
      'null',
      NULL_SINK,
    ],
    { signal, timeoutMs: 45_000 },
  );
  if (measureRes.exitCode !== 0) {
    return {
      ok: false,
      hasAudio: true,
      nonSilent: false,
      driftSec,
      ...(signedDriftSec !== undefined ? { signedDriftSec } : {}),
      ...(correlation !== undefined ? { correlation } : {}),
      driftMethod,
      targetLufs,
      lufs: null,
      truePeak: null,
      summary: `Audio verification failed: ffmpeg loudness probe exited with code ${measureRes.exitCode}`,
    };
  }
  const logText = `${measureRes.stderr || ''}\n${measureRes.stdout || ''}`;
  const maxMatch = logText.match(/max_volume:\s*(-?[0-9.]+)\s*dB/i);
  const maxVolumeDb = maxMatch ? Number(maxMatch[1]) : null;
  const nonSilent = maxVolumeDb === null ? true : maxVolumeDb > -75;

  let lufs = null;
  let truePeak = null;
  const jsonBlocks = logText.match(/\{[\s\S]*?"input_i"[\s\S]*?\}/g);
  if (jsonBlocks && jsonBlocks.length > 0) {
    try {
      const ln = JSON.parse(jsonBlocks[jsonBlocks.length - 1]);
      const parsedI = Number(ln.input_i);
      const parsedTp = Number(ln.input_tp);
      if (Number.isFinite(parsedI)) lufs = Number(parsedI.toFixed(1));
      if (Number.isFinite(parsedTp)) truePeak = Number(parsedTp.toFixed(1));
    } catch {
      // ignore json parse failure
    }
  }

  const ok = Boolean(audioStream && driftOk && (!requireNonSilent || nonSilent));
  let summary;
  if (!driftOk) {
    summary = `Audio verification failed · drift ${driftSec.toFixed(3)}s exceeds ${maxDriftSec}s limit`;
  } else if (requireNonSilent && !nonSilent) {
    summary = 'Audio verification failed · audio stream is silent';
  } else if (lufs !== null) {
    summary = `Audio verified · ${lufs.toFixed(1)} LUFS`;
  } else if (nonSilent) {
    summary = 'Audio verified · present';
  } else {
    summary = 'Audio verified · silent bed';
  }

  return {
    ok,
    hasAudio: true,
    nonSilent,
    driftSec,
    ...(signedDriftSec !== undefined ? { signedDriftSec } : {}),
    ...(correlation !== undefined ? { correlation } : {}),
    driftMethod,
    targetLufs,
    lufs,
    truePeak,
    summary,
  };
}

// ============================================================================
// FFmpeg Filter & Color Escaping Helpers
// ============================================================================

function escapeFilterPath(filePath) {
  // FFmpeg filtergraph path escaping (critical on Windows C:\...)
  return path
    .resolve(filePath)
    .replace(/\\/g, '/')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]');
}

let cachedFontFile = undefined;

function resolveSystemFontFile() {
  if (cachedFontFile !== undefined) return cachedFontFile;
  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Windows\\Fonts\\arial.ttf',
          'C:\\Windows\\Fonts\\segoeui.ttf',
          'C:\\Windows\\Fonts\\calibri.ttf',
          'C:\\Windows\\Fonts\\tahoma.ttf',
        ]
      : process.platform === 'darwin'
        ? [
            '/System/Library/Fonts/Supplemental/Arial.ttf',
            '/System/Library/Fonts/Helvetica.ttc',
          ]
        : [
            '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
            '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
          ];
  for (const p of candidates) {
    try {
      if (fs.statSync(p).isFile()) {
        cachedFontFile = p;
        return cachedFontFile;
      }
    } catch {
      // continue
    }
  }
  cachedFontFile = null;
  return null;
}

function escapeDrawtext(text) {
  return String(text ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/%/g, '\\%')
    .replace(/\r?\n/g, ' ');
}

function cssColorToFfmpeg(color, fallback = '0x0b0f17') {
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

function computeShareBitrate(durationSec, scaleFactor = 1.0) {
  const AUDIO_BPS = 128_000;
  const OVERHEAD_BPS = 64_000;
  const totalBps = Math.floor(((TARGET_SHARE_BYTES * scaleFactor) * 8) / Math.max(durationSec, 1));
  const videoBps = Math.max(300_000, Math.min(6_000_000, totalBps - AUDIO_BPS - OVERHEAD_BPS));
  return {
    videoBps,
    maxrateBps: Math.round(videoBps * 1.25),
    bufsizeBps: Math.round(videoBps * 2.0),
    audioBps: AUDIO_BPS,
  };
}

// Evaluate static or representative keyframe values / linear expressions for FFmpeg filters
function getKeyframesFor(clip, property) {
  return (clip.keyframes || [])
    .filter((k) => k.property === property)
    .sort((a, b) => a.timeOffsetSec - b.timeOffsetSec);
}

function buildLinearScalarExpr(kfs, fallbackValue, relStart, timeVar = 't') {
  if (!kfs || kfs.length === 0) return String(fallbackValue);
  if (kfs.length === 1) return String(kfs[0].value);
  const k0 = kfs[0];
  const k1 = kfs[kfs.length - 1];
  const dt = Math.max(0.001, k1.timeOffsetSec - k0.timeOffsetSec);
  const t0 = (relStart + k0.timeOffsetSec).toFixed(3);
  const t1 = (relStart + k1.timeOffsetSec).toFixed(3);
  const v0 = Number(k0.value);
  const v1 = Number(k1.value);
  return `if(lt(${timeVar},${t0}),${v0},if(gt(${timeVar},${t1}),${v1},${v0}+(${v1 - v0})*(${timeVar}-${t0})/${dt.toFixed(3)}))`;
}

// ============================================================================
// Streaming FFmpeg Runner with -progress pipe:1 Parsing
// ============================================================================

function runFfmpegWithProgress(args, { durationSec, signal, onProgress, onLog }) {
  return new Promise((resolve, reject) => {
    const child = registerChildProcess(
      spawn('ffmpeg', args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      }),
    );

    let settled = false;
    let stdoutBuf = '';
    let stderrBuf = '';
    let currentFrame = 0;
    let currentFps = 0;
    let currentOutTimeSec = 0;
    const startedAt = Date.now();

    const finish = (err) => {
      if (settled) return;
      settled = true;
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve();
    };

    const onAbort = () => {
      killChildProcess(child);
      const err = new Error('Export cancelled');
      err.name = 'AbortError';
      finish(err);
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() || '';
      for (const line of lines) {
        const eq = line.indexOf('=');
        if (eq < 0) continue;
        const key = line.slice(0, eq).trim();
        const val = line.slice(eq + 1).trim();
        if (key === 'frame') {
          const n = Number(val);
          if (Number.isFinite(n) && n >= 0) currentFrame = Math.floor(n);
        } else if (key === 'fps') {
          const n = Number(val);
          if (Number.isFinite(n) && n >= 0) currentFps = n;
        } else if (key === 'out_time_us' || key === 'out_time_ms') {
          const n = Number(val);
          if (Number.isFinite(n) && n >= 0) {
            currentOutTimeSec = n / 1_000_000;
          }
        } else if (key === 'progress') {
          const ratio = durationSec > 0 ? Math.max(0, Math.min(1, currentOutTimeSec / durationSec)) : 0;
          const elapsedSec = (Date.now() - startedAt) / 1000;
          const etaSeconds =
            ratio > 0.02 && ratio < 1
              ? Number(((elapsedSec * (1 - ratio)) / ratio).toFixed(1))
              : val === 'end'
                ? 0
                : null;
          onProgress?.({
            ratio: val === 'end' ? 1 : ratio,
            frame: currentFrame,
            fps: currentFps,
            etaSeconds,
          });
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stderrBuf += text;
      const lines = text.split(/\r?\n/);
      for (const l of lines) {
        const trimmed = l.trim();
        if (trimmed) onLog?.(trimmed);
      }
    });

    child.once('error', (err) => finish(err));
    child.once('close', (code) => {
      if (signal?.aborted) {
        const err = new Error('Export cancelled');
        err.name = 'AbortError';
        finish(err);
        return;
      }
      if (code === 0) {
        finish(null);
      } else {
        const tail = stderrBuf.trim().split(/\r?\n/).slice(-8).join('\n');
        finish(new Error(`ffmpeg exited with code ${code}: ${tail}`));
      }
    });
  });
}

// Pipe PNG frames from deterministic Playwright capture directly into FFmpeg stdin
async function captureSceneToIntermediateVideo({
  sceneUrl,
  outVideoPath,
  width,
  height,
  fps,
  startSec,
  durationSec,
  theme,
  props,
  signal,
  onProgress,
  onLog,
}) {
  const args = [
    '-y',
    '-v',
    'error',
    '-threads',
    '2',
    '-f',
    'image2pipe',
    '-vcodec',
    'png',
    '-framerate',
    String(fps),
    '-i',
    'pipe:0',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-crf',
    '10',
    '-pix_fmt',
    'yuv420p',
    outVideoPath,
  ];

  const child = registerChildProcess(
    spawn('ffmpeg', args, {
      stdio: ['pipe', 'ignore', 'pipe'],
      windowsHide: true,
    }),
  );

  let stderrText = '';
  child.stderr.on('data', (d) => {
    stderrText += d.toString('utf8');
  });

  // H7: Prevent unhandled EPIPE / stream errors on child.stdin
  let stdinError = null;
  child.stdin.on('error', (err) => {
    stdinError = err;
  });

  const ffmpegExitPromise = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Scene intermediate ffmpeg exited with code ${code}: ${stderrText.trim()}`));
    });
  });

  const waitForStdinDrain = () =>
    new Promise((resolve, reject) => {
      if (stdinError) return reject(stdinError);
      if (child.exitCode !== null || child.stdin.destroyed || child.stdin.writableEnded) {
        return reject(new Error(`Scene intermediate ffmpeg closed stdin early: ${stderrText.trim()}`));
      }
      if (signal?.aborted) {
        const abortErr = new Error('Capture aborted');
        abortErr.name = 'AbortError';
        return reject(abortErr);
      }
      const cleanup = () => {
        child.stdin.removeListener('drain', onDrain);
        child.stdin.removeListener('close', onPrematureClose);
        child.stdin.removeListener('error', onErr);
        child.removeListener('close', onPrematureClose);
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
      const onPrematureClose = () => {
        cleanup();
        reject(new Error(`Scene intermediate ffmpeg terminated before drain: ${stderrText.trim()}`));
      };
      const onSigAbort = () => {
        cleanup();
        const abortErr = new Error('Capture aborted');
        abortErr.name = 'AbortError';
        reject(abortErr);
      };
      child.stdin.once('drain', onDrain);
      child.stdin.once('close', onPrematureClose);
      child.stdin.once('error', onErr);
      child.once('close', onPrematureClose);
      child.once('error', onErr);
      if (signal) signal.addEventListener('abort', onSigAbort, { once: true });
    });

  const onAbort = () => killChildProcess(child);
  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  try {
    await captureHtmlSceneFrames({
      sceneUrl,
      width,
      height,
      fps,
      startSec,
      durationSec,
      theme,
      props,
      signal,
      log: onLog,
      onFrame: async (frameIdx, pngBuffer, totalFrames) => {
        if (stdinError) {
          throw stdinError;
        }
        if (child.exitCode !== null || child.stdin.destroyed) {
          throw new Error(`Scene intermediate ffmpeg terminated early: ${stderrText.trim()}`);
        }
        const canContinue = child.stdin.write(pngBuffer);
        if (!canContinue) {
          await waitForStdinDrain();
        }
        onProgress?.(frameIdx + 1, totalFrames);
      },
    });
    if (!child.stdin.destroyed) child.stdin.end();
    await ffmpegExitPromise;
  } catch (err) {
    try {
      child.stdin.destroy();
    } catch {
      // ignore
    }
    killChildProcess(child);
    await ffmpegExitPromise.catch(() => {});
    throw err;
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

// Pipe transparent RGBA PNG frames from deterministic Playwright overlay capture into FFmpeg
async function captureOverlayToIntermediateRgba({
  overlayUrl,
  outVideoPath,
  width,
  height,
  fps,
  startSec,
  durationSec,
  clipStartSec,
  theme,
  aspect,
  preset,
  params,
  cues,
  signal,
  onProgress,
  onLog,
}) {
  const args = [
    '-y',
    '-v',
    'error',
    '-threads',
    '2',
    '-f',
    'image2pipe',
    '-vcodec',
    'png',
    '-framerate',
    String(fps),
    '-i',
    'pipe:0',
    '-c:v',
    'png',
    '-pix_fmt',
    'rgba',
    outVideoPath,
  ];

  const child = registerChildProcess(
    spawn('ffmpeg', args, {
      stdio: ['pipe', 'ignore', 'pipe'],
      windowsHide: true,
    }),
  );

  let stderrText = '';
  child.stderr.on('data', (d) => {
    stderrText += d.toString('utf8');
  });

  let stdinError = null;
  child.stdin.on('error', (err) => {
    stdinError = err;
  });

  const ffmpegExitPromise = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Overlay intermediate ffmpeg exited with code ${code}: ${stderrText.trim()}`));
    });
  });

  const waitForStdinDrain = () =>
    new Promise((resolve, reject) => {
      if (stdinError) return reject(stdinError);
      if (child.exitCode !== null || child.stdin.destroyed || child.stdin.writableEnded) {
        return reject(new Error(`Overlay intermediate ffmpeg closed stdin early: ${stderrText.trim()}`));
      }
      if (signal?.aborted) {
        const abortErr = new Error('Capture aborted');
        abortErr.name = 'AbortError';
        return reject(abortErr);
      }
      const cleanup = () => {
        child.stdin.removeListener('drain', onDrain);
        child.stdin.removeListener('close', onPrematureClose);
        child.stdin.removeListener('error', onErr);
        child.removeListener('close', onPrematureClose);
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
      const onPrematureClose = () => {
        cleanup();
        reject(new Error(`Overlay intermediate ffmpeg terminated before drain: ${stderrText.trim()}`));
      };
      const onSigAbort = () => {
        cleanup();
        const abortErr = new Error('Capture aborted');
        abortErr.name = 'AbortError';
        reject(abortErr);
      };
      child.stdin.once('drain', onDrain);
      child.stdin.once('close', onPrematureClose);
      child.stdin.once('error', onErr);
      child.once('close', onPrematureClose);
      child.once('error', onErr);
      if (signal) signal.addEventListener('abort', onSigAbort, { once: true });
    });

  const onAbort = () => killChildProcess(child);
  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  try {
    await captureHtmlOverlayFrames({
      overlayUrl,
      width,
      height,
      fps,
      startSec,
      durationSec,
      clipStartSec,
      theme,
      aspect,
      preset,
      params,
      cues,
      signal,
      log: onLog,
      onFrame: async (frameIdx, pngBuffer, totalFrames) => {
        if (stdinError) throw stdinError;
        if (child.exitCode !== null || child.stdin.destroyed) {
          throw new Error(`Overlay intermediate ffmpeg terminated early: ${stderrText.trim()}`);
        }
        const canContinue = child.stdin.write(pngBuffer);
        if (!canContinue) {
          await waitForStdinDrain();
        }
        onProgress?.(frameIdx + 1, totalFrames);
      },
    });
    if (!child.stdin.destroyed) child.stdin.end();
    await ffmpegExitPromise;
  } catch (err) {
    try {
      child.stdin.destroy();
    } catch {
      // ignore
    }
    killChildProcess(child);
    await ffmpegExitPromise.catch(() => {});
    throw err;
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

export function buildAtempoFilters(playbackRate) {
  const filters = [];
  let r = Number(playbackRate);
  if (!Number.isFinite(r) || r <= 0 || Math.abs(r - 1) < 1e-4) return filters;
  while (r >= 2.0 - 1e-6) {
    filters.push('atempo=2.0');
    r /= 2.0;
  }
  while (r <= 0.5 + 1e-6) {
    filters.push('atempo=0.5');
    r /= 0.5;
  }
  if (Math.abs(r - 1) > 1e-4) {
    filters.push(`atempo=${Number(r.toFixed(4))}`);
  }
  return filters;
}

const VIDEO_EXTS = new Set(['.mp4', '.m4v', '.mov', '.webm', '.mkv', '.avi']);

export function isImageAsset(asset, absPath = '') {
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

// ============================================================================
// Export Job Manager
// ============================================================================

export class ExportManager {
  constructor({ projectStore, sseHub, configStore = null, getLoopbackOrigin, maxConcurrency = null }) {
    this.projectStore = projectStore;
    this.sseHub = sseHub;
    this.configStore = configStore;
    this.getLoopbackOrigin = getLoopbackOrigin || (() => null);
    const envMax = Number(process.env.VIDEO_STUDIO_MAX_EXPORT_CONCURRENCY);
    this.maxConcurrency = Math.max(
      1,
      Number.isInteger(maxConcurrency) && maxConcurrency > 0
        ? maxConcurrency
        : Number.isInteger(envMax) && envMax > 0
          ? envMax
          : 1,
    );
    this.jobs = new Map();
    this.controllers = new Map();
    this.pendingQueue = [];
    this.runningCount = 0;
  }

  get activeJobCount() {
    let count = 0;
    for (const job of this.jobs.values()) {
      if (['queued', 'capturing', 'encoding', 'muxing'].includes(job.status)) {
        count += 1;
      }
    }
    return count;
  }

  hasActiveJobForProject(slug) {
    for (const job of this.jobs.values()) {
      if (
        job.projectSlug === slug &&
        ['queued', 'capturing', 'encoding', 'muxing'].includes(job.status)
      ) {
        return true;
      }
    }
    return false;
  }

  listJobs(projectSlug = null) {
    const all = [...this.jobs.values()];
    const filtered = projectSlug ? all.filter((j) => j.projectSlug === projectSlug) : all;
    filtered.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return filtered;
  }

  async loadProjectJobsFromDisk(slug) {
    try {
      const projectDir = await this.projectStore.getProjectDir(slug);
      const jobsFile = await resolveContainedPath(projectDir, 'renders', 'jobs.json');
      const raw = await fsp.readFile(jobsFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const job of parsed) {
          if (job?.jobId && !this.jobs.has(job.jobId)) {
            this.jobs.set(job.jobId, job);
          }
        }
      }
    } catch {
      // no persisted jobs yet
    }
    return this.listJobs(slug);
  }

  async persistProjectJobs(slug) {
    try {
      const projectDir = await this.projectStore.getProjectDir(slug);
      const jobsFile = await resolveContainedPath(projectDir, 'renders', 'jobs.json');
      const projectJobs = this.listJobs(slug).slice(0, 50);
      await atomicWriteJson(jobsFile, projectJobs);
    } catch {
      // ignore persistence error if project was deleted
    }
  }

  getJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new HttpError(404, `Export job '${jobId}' not found`, 'job_not_found');
    }
    return job;
  }

  appendLog(job, message) {
    const line = `[${new Date().toISOString().slice(11, 19)}] ${message}`;
    job.logs.push(line);
    if (job.logs.length > MAX_LOG_LINES) {
      job.logs.splice(0, job.logs.length - MAX_LOG_LINES);
    }
  }

  emitJobEvent(job, forceType = null) {
    job.updatedAt = new Date().toISOString();
    const type =
      forceType ||
      (job.status === 'completed'
        ? 'export_complete'
        : job.status === 'failed' || job.status === 'cancelled'
          ? 'export_failed'
          : 'export_progress');

    this.sseHub.broadcast({
      type,
      job: structuredClone(job),
    });
  }

  async ingestExternalProgress(slug, progressPayload) {
    const nowIso = new Date().toISOString();
    const existing = this.jobs.get(progressPayload.jobId);
    const pct =
      progressPayload.progressPct !== undefined
        ? progressPayload.progressPct
        : progressPayload.progress !== undefined
          ? Number((progressPayload.progress * 100).toFixed(1))
          : existing?.progressPct ?? 0;

    const outputs = existing?.outputs ? [...existing.outputs] : [];
    if (progressPayload.outputPath && !outputs.some((o) => o.relPath === progressPayload.outputPath)) {
      outputs.push({
        kind: 'video',
        filename: path.basename(progressPayload.outputPath),
        relPath: progressPayload.outputPath,
        sizeBytes: progressPayload.outputBytes ?? 0,
        mimeType: 'video/mp4',
        under25Mb: progressPayload.outputBytes !== undefined ? progressPayload.outputBytes < HARD_25MB_LIMIT : undefined,
      });
    }
    if (progressPayload.srtPath && !outputs.some((o) => o.relPath === progressPayload.srtPath)) {
      outputs.push({
        kind: 'captions_srt',
        filename: path.basename(progressPayload.srtPath),
        relPath: progressPayload.srtPath,
        sizeBytes: 0,
        mimeType: 'text/plain; charset=utf-8',
      });
    }

    const job = {
      jobId: progressPayload.jobId,
      projectSlug: slug,
      preset: progressPayload.preset,
      status: progressPayload.status,
      phase: progressPayload.phase ?? progressPayload.status,
      progressPct: Math.max(0, Math.min(100, pct)),
      etaSeconds: progressPayload.etaSeconds ?? progressPayload.etaSec ?? existing?.etaSeconds ?? null,
      frame: progressPayload.frame ?? existing?.frame,
      totalFrames: progressPayload.totalFrames ?? existing?.totalFrames,
      fps: progressPayload.fps ?? existing?.fps,
      logs: existing?.logs ?? [],
      outputs,
      under25MbCompliant:
        progressPayload.outputBytes !== undefined
          ? progressPayload.outputBytes < HARD_25MB_LIMIT
          : existing?.under25MbCompliant,
      error: progressPayload.error ?? existing?.error,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
      completedAt:
        progressPayload.status === 'completed' ? nowIso : existing?.completedAt,
    };

    this.jobs.set(job.jobId, job);
    await this.persistProjectJobs(slug);
    this.emitJobEvent(job);
    return job;
  }

  assertMusicLockCompliant(project) {
    if (!project.musicLock) return;
    const expectedTrack = String(project.musicLock.track || '').toLowerCase();
    const expectedBase = path
      .basename(project.musicLock.trackPath || project.musicLock.track)
      .toLowerCase();
    const tracksById = new Map(project.timeline.tracks.map((t) => [t.id, t]));
    const mediaById = new Map(project.mediaBin.map((a) => [a.id, a]));
    const activeAudioClips = project.timeline.clips.filter((c) => {
      const tr = tracksById.get(c.trackId);
      return tr?.kind === 'audio' && !tr.muted && !c.muted && c.volume > 0;
    });
    for (const clip of activeAudioClips) {
      const asset = clip.mediaId ? mediaById.get(clip.mediaId) : null;
      const candidates = [
        asset?.relPath ? path.basename(asset.relPath).toLowerCase() : '',
        asset?.name ? asset.name.toLowerCase() : '',
        clip.name.toLowerCase(),
      ].filter(Boolean);
      const ok = candidates.some((c) => c === expectedBase || c.includes(expectedTrack));
      if (!ok) {
        const expected = {
          track: project.musicLock.track,
          trackPath: project.musicLock.trackPath ?? null,
          startS: project.musicLock.startS ?? 0,
          dropFrame: project.musicLock.dropFrame ?? 0,
        };
        const actual = {
          clipId: clip.id,
          clipName: clip.name,
          asset: asset?.relPath || clip.name,
        };
        throw new HttpError(
          409,
          `Export refused: audio clip '${clip.name}' differs from music.lock track '${project.musicLock.track}'`,
          'music_lock_mismatch',
          {
            error: 'music_lock_mismatch',
            expected,
            actual,
            expectedTrack: project.musicLock.track,
            actualAsset: actual.asset,
            clipId: clip.id,
          },
        );
      }
    }
  }

  assertPinnedOriginalReferenceCompliant(project) {
    for (const clip of project.timeline.clips) {
      const allRefs = [...(clip.refs || []), ...(clip.generation?.refs || [])];
      const pinnedOrig = allRefs.find((r) => r.role === 'original_reference' && r.sha256);
      if (!pinnedOrig?.sha256) continue;

      const takes = clip.takes || [];
      const activeTake =
        (clip.activeTakeId ? takes.find((t) => t.id === clip.activeTakeId) : null) ??
        takes[takes.length - 1] ??
        null;

      if (activeTake?.originalRefHash && activeTake.originalRefHash !== pinnedOrig.sha256) {
        throw new HttpError(
          409,
          `Export refused: active take '${activeTake.id}' on clip '${clip.id}' does not match pinned original_reference hash`,
          'original_reference_hash_mismatch',
          {
            error: 'original_reference_hash_mismatch',
            clipId: clip.id,
            takeId: activeTake.id,
            expectedHash: pinnedOrig.sha256,
            actualHash: activeTake.originalRefHash,
          },
        );
      }
      if (
        !activeTake &&
        clip.generation?.originalRefHash &&
        clip.generation.originalRefHash !== pinnedOrig.sha256
      ) {
        throw new HttpError(
          409,
          `Export refused: clip '${clip.id}' generation does not match pinned original_reference hash`,
          'original_reference_hash_mismatch',
          {
            error: 'original_reference_hash_mismatch',
            clipId: clip.id,
            expectedHash: pinnedOrig.sha256,
            actualHash: clip.generation.originalRefHash,
          },
        );
      }
    }
  }

  assertNoHeldShotSlots(project) {
    const held = [];
    for (const clip of project.timeline?.clips || []) {
      if (clip.slot?.status === 'hold') {
        held.push({
          clipId: clip.id,
          shotId: clip.slot.shotId,
          cutIndex: clip.slot.cutIndex ?? null,
          reason: clip.slot.holdReason || clip.slot.ownerNote || 'Shot slot is on HOLD',
        });
      }
    }
    if (held.length > 0) {
      const summary = held.map((h) => `${h.shotId} (${h.reason})`).join('; ');
      throw new HttpError(
        409,
        `Export refused: ${held.length} shot slot(s) on HOLD — ${summary}`,
        'slot_on_hold',
        {
          error: 'slot_on_hold',
          heldSlots: held,
        },
      );
    }
  }

  assertExportFpsCompliant(project, preset, requestedFps) {
    const presetCfg = PRESET_CONFIGS[preset];
    if (!presetCfg) return;
    if (presetCfg.mode === 'preview' || presetCfg.mode === 'gif' || presetCfg.mode === 'poster' || presetCfg.mode === 'contact_sheet') {
      return;
    }
    const projectFps = project.metadata.fps ?? 30;
    if (requestedFps === undefined || requestedFps === null) return;
    const check = validateExportFps(projectFps, requestedFps);
    if (!check.ok) {
      throw new HttpError(400, check.error, 'invalid_export_fps', check);
    }
  }

  async resolveDestinationForPreset(preset, fallbackAspect = '16:9') {
    let destinations = [];
    if (this.configStore) {
      try {
        const cfg = await this.configStore.getConfig();
        destinations = cfg?.destinations || [];
      } catch {
        destinations = [];
      }
    }
    return resolveDestinationMetadata(preset, destinations, fallbackAspect);
  }

  enqueueValidatedJob(project, preset, req, { concurrencyLimit = null, destinationMeta = null } = {}) {
    const slug = project.metadata.slug;
    const jobId = `exp_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const nowIso = new Date().toISOString();
    const renderCategory = resolveRenderCategory(preset);
    const dest =
      destinationMeta ||
      resolveDestinationMetadata(preset, [], project.metadata.canvas?.aspectRatio || '16:9');
    const musicLockState = computeMusicLockState(project);
    const job = {
      jobId,
      projectSlug: slug,
      projectTitle: project.metadata.title,
      projectRevision: project.metadata.revision,
      preset,
      renderCategory,
      destinationId: dest.destinationId,
      destinationName: dest.destinationName,
      aspect: dest.aspect,
      musicLockState,
      musicLockTrack: project.musicLock?.track ?? null,
      status: 'queued',
      phase: 'queued',
      progressPct: 0,
      etaSeconds: null,
      theme: req.theme ?? project.metadata.theme ?? 'dark',
      logs: [],
      outputs: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const controller = new AbortController();
    this.jobs.set(jobId, job);
    this.controllers.set(jobId, controller);
    this.appendLog(job, `Queued export job ${jobId} (preset=${preset})`);
    this.emitJobEvent(job, 'export_progress');

    const effectiveLimit = Math.max(
      1,
      Math.min(this.maxConcurrency, concurrencyLimit ?? this.maxConcurrency),
    );
    this.pendingQueue.push({
      job,
      project,
      req: { ...req, preset },
      signal: controller.signal,
      concurrencyLimit: effectiveLimit,
    });
    this.drainQueue();
    return job;
  }

  drainQueue() {
    while (this.pendingQueue.length > 0) {
      const next = this.pendingQueue[0];
      const limit = Math.max(1, Math.min(this.maxConcurrency, next.concurrencyLimit || this.maxConcurrency));
      if (this.runningCount >= limit) break;
      this.pendingQueue.shift();
      if (next.signal.aborted || next.job.status === 'cancelled') continue;
      this.runningCount += 1;
      void this.executeJob(next.job, next.project, next.req, next.signal).finally(() => {
        this.runningCount = Math.max(0, this.runningCount - 1);
        this.drainQueue();
      });
    }
  }

  async startExport(slug, rawRequest) {
    const parsed = CreateExportRequestSchema.safeParse(rawRequest);
    if (!parsed.success) {
      throw new HttpError(400, 'Invalid export request', 'validation_error', parsed.error.flatten());
    }
    const req = parsed.data;
    if (!req.preset) {
      throw new HttpError(400, 'Export request requires preset', 'validation_error');
    }
    const project = await this.projectStore.getProject(slug);
    this.assertNoHeldShotSlots(project);
    this.assertMusicLockCompliant(project);
    this.assertPinnedOriginalReferenceCompliant(project);
    this.assertExportFpsCompliant(project, req.preset, req.fps);

    const destinationMeta = await this.resolveDestinationForPreset(
      req.preset,
      project.metadata.canvas?.aspectRatio || '16:9',
    );
    return this.enqueueValidatedJob(project, req.preset, req, { destinationMeta });
  }

  async startBatchExport(slug, rawRequest) {
    const parsed = CreateExportRequestSchema.safeParse(rawRequest);
    if (!parsed.success) {
      throw new HttpError(400, 'Invalid batch export request', 'validation_error', parsed.error.flatten());
    }
    const req = parsed.data;
    const presets =
      req.presets && req.presets.length > 0
        ? [...new Set(req.presets)]
        : req.all || !req.preset
          ? [...ALL_DESTINATION_BATCH_PRESETS]
          : [req.preset];

    const project = await this.projectStore.getProject(slug);
    // Enforce HOLD cascade, music.lock & pinned original_reference BEFORE queuing ANY job
    this.assertNoHeldShotSlots(project);
    this.assertMusicLockCompliant(project);
    this.assertPinnedOriginalReferenceCompliant(project);
    for (const preset of presets) {
      this.assertExportFpsCompliant(project, preset, req.fps);
    }

    // H6: Enforce bounded batch concurrency respecting req.concurrency and server maxConcurrency
    const effectiveConcurrency = Math.max(1, Math.min(req.concurrency ?? 1, this.maxConcurrency));
    const batchId = `batch_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const jobs = [];
    for (const preset of presets) {
      const destinationMeta = await this.resolveDestinationForPreset(
        preset,
        project.metadata.canvas?.aspectRatio || '16:9',
      );
      jobs.push(
        this.enqueueValidatedJob(project, preset, req, {
          concurrencyLimit: effectiveConcurrency,
          destinationMeta,
        }),
      );
    }
    return { batchId, concurrency: effectiveConcurrency, jobs };
  }

  async cancelJob(jobId) {
    const job = this.getJob(jobId);
    // Remove from pending queue if not started yet
    const qIdx = this.pendingQueue.findIndex((item) => item.job.jobId === jobId);
    if (qIdx >= 0) {
      this.pendingQueue.splice(qIdx, 1);
    }
    const controller = this.controllers.get(jobId);
    if (controller && !controller.signal.aborted) {
      controller.abort();
    }
    if (['queued', 'capturing', 'encoding', 'muxing'].includes(job.status)) {
      job.status = 'cancelled';
      job.phase = 'cancelled';
      job.error = 'Cancelled by user';
      this.appendLog(job, 'Export job cancelled');
      await this.persistProjectJobs(job.projectSlug);
      this.emitJobEvent(job, 'export_failed');
    }
    return job;
  }

  async cancelAllActiveJobs() {
    this.pendingQueue.length = 0;
    for (const [jobId, controller] of this.controllers.entries()) {
      if (!controller.signal.aborted) {
        controller.abort();
      }
      const job = this.jobs.get(jobId);
      if (job && ['queued', 'capturing', 'encoding', 'muxing'].includes(job.status)) {
        job.status = 'cancelled';
        job.phase = 'cancelled';
        job.error = 'Server shutting down';
      }
    }
    this.controllers.clear();
  }

  async executeJob(job, project, req, signal) {
    const slug = project.metadata.slug;
    const presetCfg = PRESET_CONFIGS[req.preset];
    const fps = req.fps ?? (presetCfg.mode === 'preview' ? presetCfg.defaultFps : project.metadata.fps ?? presetCfg.defaultFps);
    let width = presetCfg.width;
    let height = presetCfg.height;
    if (presetCfg.mode === 'preview') {
      const ar = project.metadata.canvas?.aspectRatio || '16:9';
      if (ar === '9:16') {
        width = 540;
        height = 960;
      } else if (ar === '4:5') {
        width = 540;
        height = 676;
      } else if (ar === '1:1') {
        width = 540;
        height = 540;
      } else {
        width = 960;
        height = 540;
      }
    }
    if (req.width && req.height) {
      width = Math.max(64, Math.round(req.width / 2) * 2);
      height = Math.max(64, Math.round(req.height / 2) * 2);
    }
    const theme = req.theme ?? project.metadata.theme ?? 'dark';

    const projectDir = await this.projectStore.getProjectDir(slug);
    const rendersDir = await resolveContainedPath(projectDir, 'renders');
    const tmpDir = await resolveContainedPath(rendersDir, `.tmp-${job.jobId}`);
    await fsp.mkdir(tmpDir, { recursive: true });

    try {
      // Determine export duration window
      const clipEndMax = project.timeline.clips.reduce(
        (max, clip) => Math.max(max, clip.startSec + clip.durationSec),
        0,
      );
      const windowStart = req.startSec ?? 0;
      const defaultEnd = clipEndMax > 0 ? clipEndMax : Math.min(project.metadata.durationSec || 3, 5);
      const windowEnd = req.endSec ?? Math.max(windowStart + 0.5, defaultEnd);
      const durationSec = Math.max(0.25, Number((windowEnd - windowStart).toFixed(3)));
      const totalFrames = Math.max(1, Math.round(durationSec * fps));
      job.totalFrames = totalFrames;
      job.fps = fps;

      const tracksById = new Map(project.timeline.tracks.map((t) => [t.id, t]));
      const mediaById = new Map(project.mediaBin.map((a) => [a.id, a]));

      // Filter active clips inside [windowStart, windowEnd]
      const activeVisualClips = project.timeline.clips
        .filter((clip) => {
          const track = tracksById.get(clip.trackId);
          if (!track || !track.visible || track.kind === 'audio') return false;
          return clip.startSec + clip.durationSec > windowStart && clip.startSec < windowEnd;
        })
        .sort((a, b) => {
          const ta = tracksById.get(a.trackId);
          const tb = tracksById.get(b.trackId);
          const orderDiff = (ta?.order ?? 0) - (tb?.order ?? 0);
          if (orderDiff !== 0) return orderDiff;
          if (a.trackId !== b.trackId) return String(a.trackId).localeCompare(String(b.trackId));
          return a.startSec - b.startSec;
        });

      const anySoloAudio = project.timeline.tracks.some((t) => t.kind === 'audio' && t.solo);
      const activeAudioClips = project.timeline.clips.filter((clip) => {
        if (clip.muted || clip.volume <= 0) return false;
        const track = tracksById.get(clip.trackId);
        if (!track || track.muted) return false;
        if (track.kind === 'audio' && anySoloAudio && !track.solo) return false;
        if (clip.startSec + clip.durationSec <= windowStart || clip.startSec >= windowEnd) return false;
        if (!clip.mediaId) return false;
        const asset = mediaById.get(clip.mediaId);
        if (!asset) return false;
        return asset.kind === 'audio' || (asset.kind === 'video' && asset.hasAudio);
      });

      // Step 1: Deterministic Playwright capture for any active HTML/WebGL scenes
      const capturedScenePaths = new Map();
      const sceneClips = activeVisualClips.filter((clip) => {
        const asset = clip.mediaId ? mediaById.get(clip.mediaId) : null;
        return asset && asset.kind === 'html_scene';
      });

      if (sceneClips.length > 0) {
        job.status = 'capturing';
        job.phase = 'capturing_scenes';
        this.appendLog(job, `Capturing ${sceneClips.length} HTML/WebGL scene(s) deterministically via Playwright`);
        this.emitJobEvent(job, 'export_progress');

        const origin = this.getLoopbackOrigin();
        for (let sIdx = 0; sIdx < sceneClips.length; sIdx++) {
          const clip = sceneClips[sIdx];
          const asset = mediaById.get(clip.mediaId);
          const sceneId = asset.sceneId || asset.id.replace(/^scene_/, '');
          const entryName = path.basename(asset.relPath || 'index.html');
          let sceneUrl;
          if (origin) {
            sceneUrl = `${origin}/api/projects/${encodeURIComponent(slug)}/scenes/${encodeURIComponent(sceneId)}/${encodeURIComponent(entryName)}`;
          } else {
            const { absPath } = await resolveMediaAssetFile(this.projectStore, slug, asset.id);
            sceneUrl = new URL(`file:///${absPath.replace(/\\/g, '/')}`).href;
          }

          const sceneOut = path.join(tmpDir, `scene_${sIdx}_${clip.id}.mkv`);
          const clipWindowStart = Math.max(windowStart, clip.startSec);
          const clipWindowEnd = Math.min(windowEnd, clip.startSec + clip.durationSec);
          const clipCaptureDur = Math.max(1 / fps, clipWindowEnd - clipWindowStart);
          const clipInOffset = clip.inSec + (clipWindowStart - clip.startSec) * (clip.playbackRate || 1);

          await captureSceneToIntermediateVideo({
            sceneUrl,
            outVideoPath: sceneOut,
            width,
            height,
            fps,
            startSec: clipInOffset,
            durationSec: clipCaptureDur,
            theme,
            props: { ...(asset.defaultProps || {}), ...(clip.sceneProps || {}) },
            signal,
            onLog: (msg) => this.appendLog(job, msg),
            onProgress: (doneFrames, sceneTotal) => {
              const basePct = (sIdx / sceneClips.length) * 35;
              const slicePct = (doneFrames / Math.max(1, sceneTotal)) * (35 / sceneClips.length);
              job.progressPct = Number(Math.min(35, basePct + slicePct).toFixed(1));
              job.frame = doneFrames;
              this.emitJobEvent(job, 'export_progress');
            },
          });

          capturedScenePaths.set(clip.id, sceneOut);
        }
      }

      // Step 1b: Deterministic Playwright alpha capture for any active HTML overlay clips
      const capturedOverlayPaths = new Map();
      const overlayClips = activeVisualClips.filter((clip) => Boolean(clip.overlay?.overlayDir));
      const activeCaptionTrackForOverlay =
        project.captions.tracks.find((t) => t.id === project.captions.activeTrackId) ??
        project.captions.tracks[0] ??
        null;
      const projectCuesForOverlay = activeCaptionTrackForOverlay?.cues || [];

      if (overlayClips.length > 0) {
        job.status = 'capturing';
        job.phase = 'capturing_overlays';
        this.appendLog(job, `Capturing ${overlayClips.length} HTML overlay clip(s) with alpha via Playwright`);
        this.emitJobEvent(job, 'export_progress');

        const origin = this.getLoopbackOrigin();
        const useBlurredFillForOv = Boolean(presetCfg?.blurredFill && width === 1080 && height === 1920);
        const ovW = useBlurredFillForOv ? 1080 : width;
        const ovH = useBlurredFillForOv ? 1350 : height;
        const ovAspect = useBlurredFillForOv ? '4:5' : (presetCfg?.aspect || project.metadata.canvas?.aspectRatio || '16:9');

        for (let oIdx = 0; oIdx < overlayClips.length; oIdx++) {
          const clip = overlayClips[oIdx];
          const ov = clip.overlay;
          const entryName = ov.manifest?.entry || 'overlay.html';
          let overlayUrl;
          if (origin && ov.overlayDir.startsWith('overlays/')) {
            overlayUrl = `${origin}/api/projects/${encodeURIComponent(slug)}/overlays/${encodeURIComponent(ov.overlayId)}/${encodeURIComponent(entryName)}`;
          } else {
            let absHtml = null;
            for (const root of [projectDir, this.projectStore.workspaceDir]) {
              try {
                const cand = await resolveContainedPath(root, ov.overlayDir, entryName);
                await fsp.access(cand);
                absHtml = cand;
                break;
              } catch {
                // try next root
              }
            }
            if (!absHtml) {
              throw new HttpError(404, `Overlay HTML '${ov.overlayDir}/${entryName}' not found`, 'overlay_not_found');
            }
            overlayUrl = new URL(`file:///${absHtml.replace(/\\/g, '/')}`).href;
          }

          const ovOut = path.join(tmpDir, `overlay_${oIdx}_${clip.id}.mkv`);
          const clipWindowStart = Math.max(windowStart, clip.startSec);
          const clipWindowEnd = Math.min(windowEnd, clip.startSec + clip.durationSec);
          const clipCaptureDur = Math.max(1 / fps, clipWindowEnd - clipWindowStart);

          await captureOverlayToIntermediateRgba({
            overlayUrl,
            outVideoPath: ovOut,
            width: ovW,
            height: ovH,
            fps,
            startSec: clipWindowStart,
            durationSec: clipCaptureDur,
            clipStartSec: clip.startSec,
            theme,
            aspect: ovAspect,
            preset: req.preset,
            params: ov.params || {},
            cues: projectCuesForOverlay,
            signal,
            onLog: (msg) => this.appendLog(job, msg),
            onProgress: (doneFrames, ovTotal) => {
              const basePct = 20 + (oIdx / overlayClips.length) * 15;
              const slicePct = (doneFrames / Math.max(1, ovTotal)) * (15 / overlayClips.length);
              job.progressPct = Number(Math.min(35, basePct + slicePct).toFixed(1));
              job.frame = doneFrames;
              this.emitJobEvent(job, 'export_progress');
            },
          });

          capturedOverlayPaths.set(clip.id, ovOut);
        }
      }

      // Step 2: Compose multi-track video timeline into intermediate MKV
      job.status = 'encoding';
      job.phase = 'compositing_video';
      this.appendLog(job, `Compositing ${activeVisualClips.length} visual clip(s) at ${width}x${height} @ ${fps}fps (${durationSec}s)`);
      this.emitJobEvent(job, 'export_progress');

      const composedVideoPath = path.join(tmpDir, 'composed.mkv');
      await this.composeVisualTimeline({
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
        outPath: composedVideoPath,
        signal,
        onProgress: ({ ratio, frame, fps: curFps, etaSeconds }) => {
          const base = sceneClips.length > 0 ? 35 : 0;
          const span = presetCfg.mode === 'poster' || presetCfg.mode === 'contact_sheet' ? 55 : 35;
          job.progressPct = Number((base + ratio * span).toFixed(1));
          job.frame = frame;
          job.fps = curFps;
          job.etaSeconds = etaSeconds;
          this.emitJobEvent(job, 'export_progress');
        },
        onLog: (msg) => this.appendLog(job, msg),
      });

      // Step 3: Build Audio Mix (WAV) for video presets with loudness normalization
      const audioMixPath = path.join(tmpDir, 'audio_mix.wav');
      if (presetCfg.mode === 'master' || presetCfg.mode === 'share' || presetCfg.mode === 'preview') {
        await this.composeAudioMix({
          slug,
          activeAudioClips,
          windowStart,
          windowEnd,
          durationSec,
          targetLufs: presetCfg.targetLufs,
          truePeakDbtp: presetCfg.truePeakDbtp ?? -1,
          outPath: audioMixPath,
          signal,
          onLog: (msg) => this.appendLog(job, msg),
        });
      }

      // Step 4: Prepare Captions (.srt)
      const activeCaptionTrack =
        project.captions.tracks.find((t) => t.id === project.captions.activeTrackId) ??
        project.captions.tracks[0] ??
        null;

      const shiftedCues = (activeCaptionTrack?.cues || [])
        .filter((cue) => cue.endSec > windowStart && cue.startSec < windowEnd)
        .map((cue) => ({
          ...cue,
          startSec: Math.max(0, Number((cue.startSec - windowStart).toFixed(3))),
          endSec: Math.min(durationSec, Number((cue.endSec - windowStart).toFixed(3))),
        }))
        .filter((cue) => cue.endSec > cue.startSec + 0.02);

      const hasCaptions = shiftedCues.length > 0;
      const srtText = hasCaptions ? cuesToSrt(shiftedCues) : '';

      const baseOutputName = `${slug}-${presetCfg.fileSuffix}-${job.jobId.slice(-6)}`;
      const outputs = [];

      // Step 5: Final Preset Encoding
      if (presetCfg.mode === 'poster') {
        const posterName = `${baseOutputName}.png`;
        const posterPath = path.join(rendersDir, posterName);
        const seekSec = Math.max(0, Math.min(durationSec - 0.05, (req.posterTimeSec ?? 0) - windowStart));
        const posterRes = await runCommandCapture(
          'ffmpeg',
          ['-y', '-v', 'error', '-threads', '2', '-ss', seekSec.toFixed(3), '-i', composedVideoPath, '-frames:v', '1', posterPath],
          { signal, timeoutMs: 30_000 },
        );
        if (posterRes.exitCode !== 0) {
          throw new Error(`Poster render failed (exit ${posterRes.exitCode}): ${posterRes.stderr}`);
        }
        const st = await fsp.stat(posterPath);
        outputs.push({
          kind: 'poster',
          filename: posterName,
          relPath: `renders/${posterName}`,
          url: `./api/projects/${encodeURIComponent(slug)}/renders/${encodeURIComponent(posterName)}`,
          sizeBytes: st.size,
          mimeType: 'image/png',
        });
      } else if (presetCfg.mode === 'contact_sheet') {
        const sheetName = `${baseOutputName}.png`;
        const sheetPath = path.join(rendersDir, sheetName);
        const sampleFps = Math.max(0.25, Math.min(2, 8 / Math.max(durationSec, 1)));
        const sheetRes = await runCommandCapture(
          'ffmpeg',
          [
            '-y',
            '-v',
            'error',
            '-threads',
            '2',
            '-i',
            composedVideoPath,
            '-vf',
            `fps=${sampleFps.toFixed(3)},scale=480:270,tile=4x2`,
            '-frames:v',
            '1',
            sheetPath,
          ],
          { signal, timeoutMs: 45_000 },
        );
        if (sheetRes.exitCode !== 0) {
          throw new Error(`Contact sheet render failed (exit ${sheetRes.exitCode}): ${sheetRes.stderr}`);
        }
        const st = await fsp.stat(sheetPath);
        outputs.push({
          kind: 'contact_sheet',
          filename: sheetName,
          relPath: `renders/${sheetName}`,
          url: `./api/projects/${encodeURIComponent(slug)}/renders/${encodeURIComponent(sheetName)}`,
          sizeBytes: st.size,
          mimeType: 'image/png',
        });
      } else if (presetCfg.mode === 'gif') {
        const gifName = `${baseOutputName}.gif`;
        const gifPath = path.join(rendersDir, gifName);
        const palettePath = path.join(tmpDir, 'palette.png');
        const palRes = await runCommandCapture(
          'ffmpeg',
          ['-y', '-v', 'error', '-threads', '2', '-i', composedVideoPath, '-vf', 'fps=15,scale=720:-1:flags=lanczos,palettegen=stats_mode=diff', palettePath],
          { signal, timeoutMs: 60_000 },
        );
        if (palRes.exitCode !== 0) {
          throw new Error(`GIF palettegen failed (exit ${palRes.exitCode}): ${palRes.stderr}`);
        }
        const gifRes = await runCommandCapture(
          'ffmpeg',
          ['-y', '-v', 'error', '-threads', '2', '-i', composedVideoPath, '-i', palettePath, '-lavfi', 'fps=15,scale=720:-1:flags=lanczos[x];[x][1:v]paletteuse=dither=bayer', gifPath],
          { signal, timeoutMs: 60_000 },
        );
        if (gifRes.exitCode !== 0) {
          throw new Error(`GIF encode failed (exit ${gifRes.exitCode}): ${gifRes.stderr}`);
        }
        const st = await fsp.stat(gifPath);
        outputs.push({
          kind: 'gif',
          filename: gifName,
          relPath: `renders/${gifName}`,
          url: `./api/projects/${encodeURIComponent(slug)}/renders/${encodeURIComponent(gifName)}`,
          sizeBytes: st.size,
          mimeType: 'image/gif',
        });
      } else {
        // MP4 Video Presets: master or share/vertical/square
        job.status = 'muxing';
        job.phase = presetCfg.mode === 'master' ? 'encoding_master_mp4' : 'encoding_share_mp4';
        this.emitJobEvent(job, 'export_progress');

        const mp4Name = `${baseOutputName}.mp4`;
        const mp4Path = path.join(rendersDir, mp4Name);
        let srtPath = null;
        let srtName = null;

        if (hasCaptions) {
          srtName = `${baseOutputName}.srt`;
          srtPath = path.join(rendersDir, srtName);
          await atomicWriteFile(srtPath, srtText);
        }

        const tags = project.metadata.containerTags || {};
        const metadataArgs = [
          '-metadata',
          `title=${tags.title || project.metadata.title}`,
          '-metadata',
          `artist=${tags.creator || 'Domios Studio'}`,
          '-metadata',
          `date=${tags.year || new Date().getFullYear()}`,
          '-metadata',
          `copyright=${tags.copyright || `Copyright ${new Date().getFullYear()} Domios`}`,
        ];

        if (presetCfg.mode === 'preview') {
          const args = [
            '-y',
            '-threads',
            '2',
            '-progress',
            'pipe:1',
            '-nostats',
            '-i',
            composedVideoPath,
            '-i',
            audioMixPath,
            '-map',
            '0:v:0',
            '-map',
            '1:a:0',
            '-c:v',
            'libx264',
            '-preset',
            'ultrafast',
            '-crf',
            '26',
            '-pix_fmt',
            'yuv420p',
            '-c:a',
            'aac',
            '-b:a',
            '96k',
            '-ar',
            '48000',
            ...metadataArgs,
            '-movflags',
            '+faststart',
            '-shortest',
            mp4Path,
          ];
          await runFfmpegWithProgress(args, {
            durationSec,
            signal,
            onProgress: ({ ratio, frame, fps: curFps, etaSeconds }) => {
              job.progressPct = Number((70 + ratio * 28).toFixed(1));
              job.frame = frame;
              job.fps = curFps;
              job.etaSeconds = etaSeconds;
              this.emitJobEvent(job, 'export_progress');
            },
            onLog: (msg) => this.appendLog(job, msg),
          });
        } else if (presetCfg.mode === 'master') {
          const args = [
            '-y',
            '-progress',
            'pipe:1',
            '-nostats',
            '-i',
            composedVideoPath,
            '-i',
            audioMixPath,
          ];
          if (srtPath) {
            args.push('-sub_charenc', 'UTF-8', '-i', srtPath);
            args.push('-map', '0:v:0', '-map', '1:a:0', '-map', '2:s:0');
          } else {
            args.push('-map', '0:v:0', '-map', '1:a:0');
          }

          args.push(
            '-c:v',
            'libx264',
            '-preset',
            'medium',
            '-crf',
            '16',
            '-pix_fmt',
            'yuv420p',
            '-profile:v',
            'high',
            '-level',
            '4.2',
            '-c:a',
            'aac',
            '-b:a',
            '192k',
            '-ar',
            '48000',
          );

          if (srtPath) {
            args.push(
              '-c:s',
              'mov_text',
              '-metadata:s:s:0',
              `language=${activeCaptionTrack?.language === 'en' ? 'eng' : (activeCaptionTrack?.language || 'eng')}`,
              '-metadata:s:s:0',
              `title=${activeCaptionTrack?.label || 'English'}`,
            );
          }

          args.push(...metadataArgs, '-movflags', '+faststart', '-shortest', mp4Path);

          await runFfmpegWithProgress(args, {
            durationSec,
            signal,
            onProgress: ({ ratio, frame, fps: curFps, etaSeconds }) => {
              job.progressPct = Number((70 + ratio * 28).toFixed(1));
              job.frame = frame;
              job.fps = curFps;
              job.etaSeconds = etaSeconds;
              this.emitJobEvent(job, 'export_progress');
            },
            onLog: (msg) => this.appendLog(job, msg),
          });
        } else {
          // 2-pass <25MB share / 9:16 / 1:1 (burned captions are composited ONLY via HTML overlay clips; sidecar .srt preserved)
          const passLogPrefix = path.join(tmpDir, 'x264pass');

          let scaleFactor = 1.0;
          for (let attempt = 0; attempt < 2; attempt++) {
            const br = computeShareBitrate(durationSec, scaleFactor);
            this.appendLog(
              job,
              `2-pass encode attempt ${attempt + 1}: video=${Math.round(br.videoBps / 1000)}kbps, audio=128kbps`,
            );

            // Pass 1
            const pass1Args = [
              '-y',
              '-v',
              'error',
              '-threads',
              '2',
              '-i',
              composedVideoPath,
              '-c:v',
              'libx264',
              '-preset',
              'medium',
              '-b:v',
              String(br.videoBps),
              '-maxrate',
              String(br.maxrateBps),
              '-bufsize',
              String(br.bufsizeBps),
              '-pix_fmt',
              'yuv420p',
              '-pass',
              '1',
              '-passlogfile',
              passLogPrefix,
              '-an',
              '-f',
              'mp4',
              NULL_SINK,
            ];
            const p1 = await runCommandCapture('ffmpeg', pass1Args, { signal, timeoutMs: 300_000 });
            if (p1.exitCode !== 0) {
              throw new Error(`FFmpeg pass 1 failed: ${p1.stderr}`);
            }

            // Pass 2
            const pass2Args = [
              '-y',
              '-threads',
              '2',
              '-progress',
              'pipe:1',
              '-nostats',
              '-i',
              composedVideoPath,
              '-i',
              audioMixPath,
              '-map',
              '0:v:0',
              '-map',
              '1:a:0',
              '-c:v',
              'libx264',
              '-preset',
              'medium',
              '-b:v',
              String(br.videoBps),
              '-maxrate',
              String(br.maxrateBps),
              '-bufsize',
              String(br.bufsizeBps),
              '-pix_fmt',
              'yuv420p',
              '-c:a',
              'aac',
              '-b:a',
              '128k',
              '-ar',
              '48000',
              ...metadataArgs,
              '-movflags',
              '+faststart',
              '-pass',
              '2',
              '-passlogfile',
              passLogPrefix,
              '-shortest',
              mp4Path,
            ];

            await runFfmpegWithProgress(pass2Args, {
              durationSec,
              signal,
              onProgress: ({ ratio, frame, fps: curFps, etaSeconds }) => {
                job.progressPct = Number((70 + ratio * 28).toFixed(1));
                job.frame = frame;
                job.fps = curFps;
                job.etaSeconds = etaSeconds;
                this.emitJobEvent(job, 'export_progress');
              },
              onLog: (msg) => this.appendLog(job, msg),
            });

            const outStat = await fsp.stat(mp4Path);
            if (!presetCfg.under25MbTarget || outStat.size < HARD_25MB_LIMIT) {
              break;
            }
            this.appendLog(
              job,
              `Output size ${(outStat.size / (1024 * 1024)).toFixed(2)} MB >= 25 MB; retrying at 85% bitrate`,
            );
            scaleFactor *= 0.85;
          }
        }

        const mp4Stat = await fsp.stat(mp4Path);
        const isUnder25Mb = mp4Stat.size < HARD_25MB_LIMIT;
        job.under25MbCompliant = isUnder25Mb;
        outputs.push({
          kind: 'video',
          filename: mp4Name,
          relPath: `renders/${mp4Name}`,
          url: `./api/projects/${encodeURIComponent(slug)}/renders/${encodeURIComponent(mp4Name)}`,
          sizeBytes: mp4Stat.size,
          mimeType: 'video/mp4',
          under25Mb: isUnder25Mb,
        });

        // Verify exported audio (presence, non-silence, drift <= 0.25s, integrated LUFS, true peak)
        const audioVerified = await verifyExportedAudio(mp4Path, {
          targetLufs: presetCfg.targetLufs ?? -14,
          truePeakDbtp: presetCfg.truePeakDbtp ?? -1,
          requireNonSilent: activeAudioClips.length > 0,
          signal,
        });
        job.audioVerified = audioVerified;
        this.appendLog(job, audioVerified.summary);

        // Write finish.json sidecar for 4:5 feed finish preset
        if (presetCfg.writeFinishJson) {
          const activeReveal =
            project.reveal ??
            activeVisualClips.find((c) => c.reveal?.enabled)?.reveal ??
            null;
          const finishPayload = {
            schemaVersion: 'video-studio.finish/1',
            projectSlug: slug,
            preset: req.preset,
            aspect: presetCfg.aspect,
            width,
            height,
            fps,
            targetLufs: presetCfg.targetLufs ?? -16,
            truePeakDbtp: presetCfg.truePeakDbtp ?? -1,
            scaleFilter: presetCfg.scaleFlags || 'lanczos',
            reveal: activeReveal,
            musicLock: project.musicLock ?? null,
            audioVerified,
            videoFile: `renders/${mp4Name}`,
            generatedAt: new Date().toISOString(),
          };
          const finishPath = path.join(rendersDir, 'finish.json');
          await atomicWriteJson(finishPath, finishPayload);
          const finishStat = await fsp.stat(finishPath);
          outputs.push({
            kind: 'finish_json',
            filename: 'finish.json',
            relPath: 'renders/finish.json',
            url: `./api/projects/${encodeURIComponent(slug)}/renders/finish.json`,
            sizeBytes: finishStat.size,
            mimeType: 'application/json; charset=utf-8',
          });
        }

        if (srtPath && srtName) {
          const srtStat = await fsp.stat(srtPath);
          outputs.push({
            kind: 'captions_srt',
            filename: srtName,
            relPath: `renders/${srtName}`,
            url: `./api/projects/${encodeURIComponent(slug)}/renders/${encodeURIComponent(srtName)}`,
            sizeBytes: srtStat.size,
            mimeType: 'text/plain; charset=utf-8',
          });
        }

        // Optional poster frame alongside video export
        if (req.includePoster) {
          const posterName = `${baseOutputName}-poster.png`;
          const posterPath = path.join(rendersDir, posterName);
          const seekSec = Math.max(0, Math.min(durationSec - 0.05, (req.posterTimeSec ?? 0) - windowStart));
          const posterRes = await runCommandCapture(
            'ffmpeg',
            ['-y', '-v', 'error', '-threads', '2', '-ss', seekSec.toFixed(3), '-i', mp4Path, '-frames:v', '1', posterPath],
            { signal, timeoutMs: 30_000 },
          );
          if (posterRes.exitCode !== 0) {
            throw new Error(`Optional poster render failed (exit ${posterRes.exitCode}): ${posterRes.stderr}`);
          }
          const pStat = await fsp.stat(posterPath);
          outputs.push({
            kind: 'poster',
            filename: posterName,
            relPath: `renders/${posterName}`,
            url: `./api/projects/${encodeURIComponent(slug)}/renders/${encodeURIComponent(posterName)}`,
            sizeBytes: pStat.size,
            mimeType: 'image/png',
          });
        }

        // Optional contact sheet alongside video export
        if (req.includeContactSheet) {
          const sheetName = `${baseOutputName}-contact-sheet.png`;
          const sheetPath = path.join(rendersDir, sheetName);
          const sampleFps = Math.max(0.25, Math.min(2, 8 / Math.max(durationSec, 1)));
          const sheetRes = await runCommandCapture(
            'ffmpeg',
            ['-y', '-v', 'error', '-threads', '2', '-i', mp4Path, '-vf', `fps=${sampleFps.toFixed(3)},scale=480:270,tile=4x2`, '-frames:v', '1', sheetPath],
            { signal, timeoutMs: 45_000 },
          );
          if (sheetRes.exitCode !== 0) {
            throw new Error(`Optional contact sheet render failed (exit ${sheetRes.exitCode}): ${sheetRes.stderr}`);
          }
          const cStat = await fsp.stat(sheetPath);
          outputs.push({
            kind: 'contact_sheet',
            filename: sheetName,
            relPath: `renders/${sheetName}`,
            url: `./api/projects/${encodeURIComponent(slug)}/renders/${encodeURIComponent(sheetName)}`,
            sizeBytes: cStat.size,
            mimeType: 'image/png',
          });
        }
      }

      // Step 6: Write delivery source manifest.json
      const manifest = this.projectStore.buildDeliveryManifest(project);
      const manifestPath = path.join(rendersDir, 'manifest.json');
      await atomicWriteJson(manifestPath, manifest);
      const manifestStat = await fsp.stat(manifestPath);
      outputs.push({
        kind: 'manifest',
        filename: 'manifest.json',
        relPath: 'renders/manifest.json',
        url: `./api/projects/${encodeURIComponent(slug)}/renders/manifest.json`,
        sizeBytes: manifestStat.size,
        mimeType: 'application/json; charset=utf-8',
      });

      const renderCategory = job.renderCategory || resolveRenderCategory(req.preset);
      const primaryOutput =
        outputs.find((o) => o.kind === 'video') ||
        outputs.find((o) => o.kind === 'gif' || o.kind === 'poster' || o.kind === 'contact_sheet') ||
        outputs[0] ||
        null;
      const completedAt = new Date().toISOString();
      for (const out of outputs) {
        out.renderCategory = renderCategory;
        if (!out.absPath && out.filename) {
          out.absPath = path.join(rendersDir, out.filename);
        }
      }

      job.outputs = outputs;
      job.renderCategory = renderCategory;
      job.durationSec = durationSec;
      job.fps = fps;
      job.projectTitle = project.metadata.title;
      job.projectRevision = project.metadata.revision;
      job.exportedAt = completedAt;
      job.rendersDirAbsPath = rendersDir;
      if (primaryOutput) {
        job.sizeBytes = primaryOutput.sizeBytes;
        job.relPath = primaryOutput.relPath;
        job.absPath = primaryOutput.absPath || path.join(rendersDir, primaryOutput.filename);
        job.posterUrl =
          primaryOutput.kind === 'poster' || primaryOutput.kind === 'contact_sheet' || primaryOutput.kind === 'gif'
            ? `./api/projects/${encodeURIComponent(slug)}/renders/${encodeURIComponent(primaryOutput.filename)}`
            : `./api/projects/${encodeURIComponent(slug)}/renders/${encodeURIComponent(primaryOutput.filename)}/thumb`;
      }
      job.musicLockState = computeMusicLockState(project);
      job.musicLockTrack = project.musicLock?.track ?? null;
      job.status = 'completed';
      job.phase = 'completed';
      job.progressPct = 100;
      job.etaSeconds = 0;
      job.completedAt = completedAt;
      this.appendLog(job, `Export completed (${outputs.length} artifact(s))`);
      await this.persistProjectJobs(slug);
      this.emitJobEvent(job, 'export_complete');
    } catch (err) {
      if (signal.aborted || err?.name === 'AbortError') {
        job.status = 'cancelled';
        job.phase = 'cancelled';
        job.error = 'Export cancelled';
      } else {
        job.status = 'failed';
        job.phase = 'failed';
        job.error = err?.message || String(err);
        this.appendLog(job, `ERROR: ${job.error}`);
      }
      await this.persistProjectJobs(slug);
      this.emitJobEvent(job, 'export_failed');
    } finally {
      this.controllers.delete(job.jobId);
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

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
      `color=c=${bgHex}:s=${composeW}x${composeH}:r=${fps}:d=${durationSec.toFixed(3)}`,
    ];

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
      const clipWinStart = Math.max(windowStart, clip.startSec);
      const clipWinEnd = Math.min(windowEnd, clip.startSec + clip.durationSec);
      const visibleDur = Math.max(1 / fps, clipWinEnd - clipWinStart);
      const relStart = Math.max(0, clipWinStart - windowStart);
      const relEnd = relStart + visibleDur;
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
        const enableRange = `between(t,${relStart.toFixed(3)},${relEnd.toFixed(3)})`;
        filterParts.push(
          `[${idx}:v]format=rgba,tpad=stop_mode=add:color=0x00000000:stop_duration=${padTailSec.toFixed(3)},setpts=PTS+${relStart.toFixed(3)}/TB[${ovLabel}]`,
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
          `[${currentLayer}]format=rgba,drawtext=${fontPrefix}text='${escaped}':fontsize=${fontSize}:fontcolor=${fontColor}:box=1:boxcolor=${boxColor}:boxborderw=14:x=${xPos}-text_w/2:y=${yPos}-text_h/2:enable='between(t,${relStart.toFixed(3)},${relEnd.toFixed(3)})',format=gbrp[${nextLayer}]`,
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
      let holdExtendSec = 0;
      const clipEndSec = clip.startSec + clip.durationSec;
      if (relEnd < durationSec) {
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
            const nextWinStart = Math.max(windowStart, next.startSec);
            const nextWinEnd = Math.min(windowEnd, next.startSec + next.durationSec);
            const nextVisibleDur = Math.max(1 / fps, nextWinEnd - nextWinStart);
            holdExtendSec = Math.min(nextVisibleDur / 2, next.transitionIn.durationSec) + 0.05;
          }
          break;
        }
      }

      const idx = nextInputIdx++;
      if (isImage) {
        inputArgs.push('-loop', '1', '-t', (visibleDur + holdExtendSec).toFixed(3), '-i', sourceAbsPath);
      } else if (isCapturedScene) {
        inputArgs.push('-i', sourceAbsPath);
      } else {
        const playbackRate = clip.playbackRate || 1;
        const trimStart = clip.inSec + (clipWinStart - clip.startSec) * playbackRate;
        const srcDur = Math.max(0.05, visibleDur * playbackRate);
        inputArgs.push('-ss', trimStart.toFixed(3), '-t', srcDur.toFixed(3), '-i', sourceAbsPath);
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
        alphaTerms.push(`clip((T-${relStart.toFixed(4)})/${fadeInDur.toFixed(4)},0,1)`);
      }
      if (fadeOutDur > 0) {
        alphaTerms.push(`clip((${relEnd.toFixed(4)}-T)/${fadeOutDur.toFixed(4)},0,1)`);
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
        clipChain.push(`tpad=stop_mode=clone:stop_duration=${holdExtendSec.toFixed(3)}`);
      }

      // Shift clip timestamps to its timeline start
      clipChain.push(`setpts=PTS+${relStart.toFixed(3)}/TB`);

      const clipLabel = `clip${idx}`;
      filterParts.push(`[${idx}:v]${clipChain.join(',')}[${clipLabel}]`);

      const overlayEnd = Math.min(durationSec, relEnd + holdExtendSec);
      const enableRange = `between(t,${relStart.toFixed(3)},${overlayEnd.toFixed(3)})`;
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
            inputArgs.push('-loop', '1', '-t', durationSec.toFixed(3), '-i', clayAbs);
          } else {
            inputArgs.push('-t', durationSec.toFixed(3), '-i', clayAbs);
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
      filterParts.push(`[${currentLayer}]format=yuv420p[${fg4x5}]`);
      filterParts.push(buildReelsBlurredFillFilter(fg4x5, 'vout_raw'));
      filterParts.push('[vout_raw]format=yuv420p[vout]');
    } else {
      filterParts.push(`[${currentLayer}]format=yuv420p[vout]`);
    }

    const args = [
      ...inputArgs,
      '-filter_complex',
      filterParts.join(';'),
      '-map',
      '[vout]',
      '-t',
      durationSec.toFixed(3),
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
      outPath,
    ];

    await runFfmpegWithProgress(args, {
      durationSec,
      signal,
      onProgress,
      onLog,
    });
  }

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
          durationSec.toFixed(3),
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
        `atrim=start=${trimStart.toFixed(3)}:end=${trimEnd.toFixed(3)}`,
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
        `${mixLabels[0]}apad=whole_dur=${durationSec.toFixed(3)},atrim=0:${durationSec.toFixed(3)}${loudnormSuffix}[aout]`,
      );
    } else {
      filterParts.push(
        `${mixLabels.join('')}amix=inputs=${mixLabels.length}:duration=longest:dropout_transition=0,apad=whole_dur=${durationSec.toFixed(3)},atrim=0:${durationSec.toFixed(3)}${loudnormSuffix}[aout]`,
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

  /**
   * Renders a single PNG frame of `project` at `timeSec` and optional `aspect`
   * ('16:9'|'9:16'|'4:5'|'1:1'). Fast path for HTML scenes (Playwright single-frame
   * capture) and video/image/canvas clips (FFmpeg single-frame extract/slate).
   */
  async renderFramePng(slug, { timeSec = 0, aspect = null, theme = null, signal = undefined } = {}) {
    const project = await this.projectStore.getProject(slug);
    const chosenAspect =
      aspect && ['16:9', '9:16', '4:5', '1:1'].includes(aspect)
        ? aspect
        : project.metadata.canvas?.aspectRatio || '16:9';
    const dims =
      chosenAspect === '9:16'
        ? { width: 1080, height: 1920 }
        : chosenAspect === '4:5'
          ? { width: 1080, height: 1350 }
          : chosenAspect === '1:1'
            ? { width: 1080, height: 1080 }
            : { width: 1920, height: 1080 };
    const chosenTheme = theme || project.metadata.theme || 'dark';
    const t = Math.max(0, Number.isFinite(Number(timeSec)) ? Number(timeSec) : 0);

    const tracksById = new Map(project.timeline.tracks.map((tr) => [tr.id, tr]));
    const mediaById = new Map(project.mediaBin.map((a) => [a.id, a]));

    // Find active visual clips at time `t`, ordered bottom-to-top
    const activeClips = project.timeline.clips
      .filter((clip) => {
        const tr = tracksById.get(clip.trackId);
        if (!tr || !tr.visible || tr.kind === 'audio') return false;
        return t >= clip.startSec - 1e-4 && t <= clip.startSec + clip.durationSec + 1e-4;
      })
      .sort((a, b) => (tracksById.get(a.trackId)?.order ?? 0) - (tracksById.get(b.trackId)?.order ?? 0));

    // 1. Prefer HTML/WebGL scene capture if an html_scene clip is active at t
    const sceneClip = [...activeClips].reverse().find((c) => {
      const asset = c.mediaId ? mediaById.get(c.mediaId) : null;
      return asset && asset.kind === 'html_scene' && !String(asset.relPath || '').startsWith('builtin:');
    });

    if (sceneClip) {
      const asset = mediaById.get(sceneClip.mediaId);
      const sceneId = asset.sceneId || asset.id.replace(/^scene_/, '');
      const entryName = path.basename(asset.relPath || 'index.html');
      const origin = this.getLoopbackOrigin();
      let sceneUrl;
      if (origin) {
        sceneUrl = `${origin}/api/projects/${encodeURIComponent(slug)}/scenes/${encodeURIComponent(sceneId)}/${encodeURIComponent(entryName)}`;
      } else {
        const { absPath } = await resolveMediaAssetFile(this.projectStore, slug, asset.id);
        sceneUrl = new URL(`file:///${absPath.replace(/\\/g, '/')}`).href;
      }
      const localT = sceneClip.inSec + Math.max(0, t - sceneClip.startSec) * (sceneClip.playbackRate || 1);
      const pngBuf = await captureSingleSceneFrame({
        sceneUrl,
        width: dims.width,
        height: dims.height,
        timeSec: localT,
        theme: chosenTheme,
        props: { ...(asset.defaultProps || {}), ...(sceneClip.sceneProps || {}) },
        signal,
      });
      if (pngBuf && pngBuf.length > 0) return pngBuf;
    }

    // 2. Otherwise render single frame from top active video/image clip or canvas slate via ffmpeg
    const projectDir = await this.projectStore.getProjectDir(slug);
    const tmpDir = await resolveContainedPath(projectDir, 'renders', `.frame-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`);
    await fsp.mkdir(tmpDir, { recursive: true });
    const outPng = path.join(tmpDir, 'frame.png');

    try {
      if (activeClips.length > 0 && projectUsesGeneralizedCompositing(project)) {
        const compMkv = path.join(tmpDir, 'frame_comp.mkv');
        const frameFps = project.metadata.fps || 24;
        const frameDur = Math.max(1 / frameFps, 0.05);
        await renderCompositedVideoTrack({
          projectStore: this.projectStore,
          project,
          activeVisualClips: activeClips,
          mediaById,
          windowStart: t,
          windowEnd: t + frameDur,
          durationSec: frameDur,
          width: dims.width,
          height: dims.height,
          fps: frameFps,
          theme: chosenTheme,
          outPath: compMkv,
          tmpDir,
          threads: 2,
          signal,
        });
        const extRes = await runCommandCapture(
          'ffmpeg',
          ['-y', '-v', 'error', '-threads', '2', '-i', compMkv, '-frames:v', '1', outPng],
          { signal, timeoutMs: 30_000 },
        );
        if (extRes.exitCode === 0) {
          return await fsp.readFile(outPng);
        }
      }

      const mediaClip = [...activeClips].reverse().find((c) => {
        const asset = c.mediaId ? mediaById.get(c.mediaId) : null;
        return asset && (asset.kind === 'video' || asset.kind === 'image' || asset.kind === 'generated' || asset.kind === 'reference');
      });

      if (mediaClip) {
        const { absPath } = await resolveMediaAssetFile(this.projectStore, slug, mediaClip.mediaId);
        const asset = mediaById.get(mediaClip.mediaId);
        const localT = mediaClip.inSec + Math.max(0, t - mediaClip.startSec) * (mediaClip.playbackRate || 1);
        const vf = `scale=${dims.width}:${dims.height}:force_original_aspect_ratio=decrease,pad=${dims.width}:${dims.height}:(ow-iw)/2:(oh-ih)/2:color=0x0b0f17`;
        const args =
          isImageAsset(asset, absPath)
            ? ['-y', '-v', 'error', '-threads', '2', '-i', absPath, '-vf', vf, '-frames:v', '1', outPng]
            : ['-y', '-v', 'error', '-threads', '2', '-ss', localT.toFixed(3), '-i', absPath, '-vf', vf, '-frames:v', '1', outPng];
        const res = await runCommandCapture('ffmpeg', args, { signal, timeoutMs: 30_000 });
        if (res.exitCode === 0) {
          return await fsp.readFile(outPng);
        }
      }

      // Fallback: deterministic slate PNG at target aspect ratio
      const bgHex = cssColorToFfmpeg(project.metadata.canvas?.backgroundColor || '#0b0f17');
      const res = await runCommandCapture(
        'ffmpeg',
        [
          '-y',
          '-v',
          'error',
          '-threads',
          '2',
          '-f',
          'lavfi',
          '-i',
          `color=c=${bgHex}:s=${dims.width}x${dims.height}:d=0.1`,
          '-frames:v',
          '1',
          outPng,
        ],
        { signal, timeoutMs: 20_000 },
      );
      if (res.exitCode !== 0) {
        throw new Error(`Failed to render frame PNG: ${res.stderr}`);
      }
      return await fsp.readFile(outPng);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * Exports an always-current rough-cut proxy MP4 (<= 540p, -threads 2, libx264 ultrafast)
   * resolving EVERY shot slot via selected take -> greyscale guide pass -> slate card
   * alongside locked music. Never blocked by unrendered or held slots.
   */
  async startRoughCutExport(slug, options = {}) {
    const project = await this.projectStore.getProject(slug);
    const ar = project.metadata.canvas?.aspectRatio || '16:9';
    const fps = Math.max(12, Math.min(30, Number(options.fps || project.metadata.fps || 24)));
    const runId = `${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
    const roughJobId = `rough_${runId}`;
    const startedAt = new Date().toISOString();
    const roughJob = {
      jobId: roughJobId,
      projectSlug: slug,
      projectTitle: project.metadata.title,
      projectRevision: project.metadata.revision,
      preset: 'rough_cut',
      renderCategory: 'preview',
      destinationId: 'rough_cut',
      destinationName: 'Rough cut',
      aspect: ar,
      fps,
      status: 'encoding',
      phase: 'Encoding rough cut',
      progressPct: 10,
      etaSeconds: 0,
      logs: [],
      outputs: [],
      createdAt: startedAt,
      updatedAt: startedAt,
    };
    this.jobs.set(roughJobId, roughJob);
    this.emitJobEvent(roughJob, 'export_progress');

    void this.exportRoughCut(slug, { ...options, existingRunId: runId, existingJob: roughJob }).catch(() => {
      // Failure state is already recorded & emitted on roughJob inside exportRoughCut
    });

    return {
      ok: true,
      jobId: roughJobId,
      status: roughJob.status,
      job: roughJob,
    };
  }

  async exportRoughCut(
    slug,
    {
      width: reqW = undefined,
      height: reqH = undefined,
      fps: reqFps = undefined,
      startSec = undefined,
      endSec = undefined,
      outPath = undefined,
      signal = undefined,
      existingRunId = undefined,
      existingJob = undefined,
    } = {},
  ) {
    const project = await this.projectStore.getProject(slug);
    const projectDir = await this.projectStore.getProjectDir(slug);
    const rendersDir = await resolveContainedPath(projectDir, 'renders');
    await fsp.mkdir(rendersDir, { recursive: true });

    const ar = project.metadata.canvas?.aspectRatio || '16:9';
    let defaultW = 640;
    let defaultH = 360;
    if (ar === '9:16') {
      defaultW = 304;
      defaultH = 540;
    } else if (ar === '4:5') {
      defaultW = 432;
      defaultH = 540;
    } else if (ar === '1:1') {
      defaultW = 540;
      defaultH = 540;
    }

    const width = Math.max(64, Math.min(960, Math.round(Number(reqW || defaultW) / 2) * 2));
    const height = Math.max(64, Math.min(540, Math.round(Number(reqH || defaultH) / 2) * 2));
    const fps = Math.max(12, Math.min(30, Number(reqFps || project.metadata.fps || 24)));

    const clipEndMax = project.timeline.clips.reduce(
      (max, clip) => Math.max(max, clip.startSec + clip.durationSec),
      0,
    );
    const windowStart = startSec ?? 0;
    const defaultEnd = clipEndMax > 0 ? clipEndMax : Math.min(project.metadata.durationSec || 2, 5);
    const windowEnd = endSec ?? Math.max(windowStart + 0.5, defaultEnd);
    const durationSec = Math.max(0.25, Number((windowEnd - windowStart).toFixed(3)));

    const tracksById = new Map(project.timeline.tracks.map((t) => [t.id, t]));
    const mediaById = new Map(project.mediaBin.map((a) => [a.id, a]));

    const activeVisualClips = project.timeline.clips
      .filter((clip) => {
        const track = tracksById.get(clip.trackId);
        if (!track || !track.visible || track.kind === 'audio') return false;
        return clip.startSec + clip.durationSec > windowStart && clip.startSec < windowEnd;
      })
      .sort((a, b) => {
        const ta = tracksById.get(a.trackId);
        const tb = tracksById.get(b.trackId);
        const orderDiff = (ta?.order ?? 0) - (tb?.order ?? 0);
        if (orderDiff !== 0) return orderDiff;
        if (a.trackId !== b.trackId) return String(a.trackId).localeCompare(String(b.trackId));
        return a.startSec - b.startSec;
      });

    const anySoloAudio = project.timeline.tracks.some((t) => t.kind === 'audio' && t.solo);
    const activeAudioClips = project.timeline.clips.filter((clip) => {
      if (clip.muted || clip.volume <= 0) return false;
      const track = tracksById.get(clip.trackId);
      if (!track || track.muted) return false;
      if (track.kind === 'audio' && anySoloAudio && !track.solo) return false;
      if (clip.startSec + clip.durationSec <= windowStart || clip.startSec >= windowEnd) return false;
      if (!clip.mediaId) return false;
      const asset = mediaById.get(clip.mediaId);
      if (!asset) return false;
      return asset.kind === 'audio' || (asset.kind === 'video' && asset.hasAudio);
    });

    const runId = existingRunId || `${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
    const roughJobId = existingJob?.jobId || `rough_${runId}`;
    const startedAt = existingJob?.createdAt || new Date().toISOString();
    const roughJob = existingJob || {
      jobId: roughJobId,
      projectSlug: slug,
      projectTitle: project.metadata.title,
      projectRevision: project.metadata.revision,
      preset: 'rough_cut',
      renderCategory: 'preview',
      destinationId: 'rough_cut',
      destinationName: 'Rough cut',
      aspect: ar,
      fps,
      durationSec,
      status: 'encoding',
      phase: 'Encoding rough cut',
      progressPct: 15,
      etaSeconds: 0,
      logs: [],
      outputs: [],
      createdAt: startedAt,
      updatedAt: startedAt,
    };
    roughJob.durationSec = durationSec;
    roughJob.fps = fps;
    roughJob.aspect = ar;
    roughJob.status = 'encoding';
    roughJob.phase = 'Encoding rough cut';
    roughJob.progressPct = Math.max(roughJob.progressPct || 0, 15);
    roughJob.updatedAt = new Date().toISOString();
    this.jobs.set(roughJobId, roughJob);
    this.emitJobEvent(roughJob, 'export_progress');

    const tmpDir = await resolveContainedPath(rendersDir, `.tmp-roughcut-${runId}`);
    await fsp.mkdir(tmpDir, { recursive: true });

    const resolveSlotFileOnDisk = async (relOrPath) => {
      if (!relOrPath || typeof relOrPath !== 'string') return null;
      for (const root of [projectDir, this.projectStore.workspaceDir]) {
        try {
          const abs = await resolveContainedPath(root, relOrPath);
          const st = await fsp.stat(abs);
          if (st.isFile()) return abs;
        } catch {
          // try next root
        }
      }
      return null;
    };

    try {
      const bgHex = cssColorToFfmpeg(project.metadata.canvas?.backgroundColor, '0x0b0f17');
      const inputArgs = [
        '-y',
        '-v',
        'error',
        '-threads',
        '2',
        '-f',
        'lavfi',
        '-i',
        `color=c=${bgHex}:s=${width}x${height}:r=${fps}:d=${durationSec.toFixed(3)}`,
      ];
      const filterParts = ['[0:v]format=gbrp[base0]'];
      let currentLayer = 'base0';
      let nextInputIdx = 1;
      let layerSeq = 0;
      const slotSummary = [];
      const fontFile = resolveSystemFontFile();
      const fontPrefix = fontFile ? `fontfile='${escapeFilterPath(fontFile)}':` : '';
      const slateFontSize = Math.max(12, Math.round(height * 0.065));
      const badgeFontSize = Math.max(10, Math.round(height * 0.05));

      for (const clip of activeVisualClips) {
        const clipWinStart = Math.max(windowStart, clip.startSec);
        const clipWinEnd = Math.min(windowEnd, clip.startSec + clip.durationSec);
        const visibleDur = Math.max(1 / fps, clipWinEnd - clipWinStart);
        const relStart = Math.max(0, clipWinStart - windowStart);
        const relEnd = relStart + visibleDur;
        const enableRange = `between(t,${relStart.toFixed(3)},${relEnd.toFixed(3)})`;

        if (clip.slot) {
          const playback = resolveShotSlotPlayback(clip, project.mediaBin);
          let resolvedMode = playback.mode;
          let resolvedAbsPath = playback.path ? await resolveSlotFileOnDisk(playback.path) : null;

          // Graceful fallback if take/guide path isn't on disk yet
          if (resolvedMode === 'take' && !resolvedAbsPath) {
            const guide = (clip.slot.guidePasses || []).find((g) => g?.path);
            const guideAbs = guide ? await resolveSlotFileOnDisk(guide.path) : null;
            if (guideAbs) {
              resolvedMode = 'guide';
              resolvedAbsPath = guideAbs;
            } else {
              resolvedMode = 'slate';
            }
          } else if (resolvedMode === 'guide' && !resolvedAbsPath) {
            resolvedMode = 'slate';
          }

          slotSummary.push({
            clipId: clip.id,
            shotId: clip.slot.shotId,
            cutIndex: clip.slot.cutIndex ?? null,
            status: clip.slot.status,
            mode: resolvedMode,
            isGrey: resolvedMode === 'guide',
            label: playback.label,
          });

          const idx = nextInputIdx++;
          const clipLabel = `slot_${idx}`;
          const nextLayer = `base${++layerSeq}`;

          if (resolvedMode === 'slate' || !resolvedAbsPath) {
            const slateColor = clip.slot.status === 'hold' ? '0x3b1d24' : '0x1e293b';
            inputArgs.push(
              '-f',
              'lavfi',
              '-i',
              `color=c=${slateColor}:s=${width}x${height}:r=${fps}:d=${visibleDur.toFixed(3)}`,
            );
            const titleText = escapeDrawtext(
              `${clip.slot.shotId} [${clip.slot.status.toUpperCase()}] ${clip.slot.gridFrames}f`,
            );
            const subText = escapeDrawtext(
              clip.slot.status === 'hold'
                ? `HOLD: ${clip.slot.holdReason || clip.slot.ownerNote || 'held'}`
                : playback.label,
            );
            filterParts.push(
              `[${idx}:v]format=rgba,drawtext=${fontPrefix}text='${titleText}':fontsize=${slateFontSize}:fontcolor=0xf8fafc:x=(w-text_w)/2:y=(h-text_h)/2-${Math.round(slateFontSize * 0.7)},drawtext=${fontPrefix}text='${subText}':fontsize=${badgeFontSize}:fontcolor=0x94a3b8:x=(w-text_w)/2:y=(h-text_h)/2+${Math.round(slateFontSize * 0.7)},setpts=PTS+${relStart.toFixed(3)}/TB,format=gbrp[${clipLabel}]`,
              `[${currentLayer}][${clipLabel}]blend=all_expr='B':enable='${enableRange}':eof_action=pass[${nextLayer}]`,
            );
          } else {
            const isImg = isImageFilename(resolvedAbsPath);
            if (isImg) {
              inputArgs.push('-loop', '1', '-t', visibleDur.toFixed(3), '-i', resolvedAbsPath);
            } else {
              const trimStart = Math.max(0, clip.inSec + (clipWinStart - clip.startSec));
              inputArgs.push('-ss', trimStart.toFixed(3), '-t', visibleDur.toFixed(3), '-i', resolvedAbsPath);
            }
            const chain = [
              'setpts=PTS-STARTPTS',
              `scale=${width}:${height}:force_original_aspect_ratio=increase:flags=bilinear`,
              `crop=${width}:${height}`,
              `fps=${fps}`,
            ];
            if (resolvedMode === 'guide') {
              chain.push('hue=s=0', 'eq=contrast=0.95:brightness=0.02');
              const badge = escapeDrawtext(
                clip.slot.status === 'hold'
                  ? `GUIDE · ${clip.slot.shotId} [HOLD: ${clip.slot.holdReason || 'held'}]`
                  : `GUIDE · ${clip.slot.shotId}`,
              );
              chain.push(
                'format=rgba',
                `drawtext=${fontPrefix}text='${badge}':fontsize=${badgeFontSize}:fontcolor=0xf8fafc:box=1:boxcolor=0x0f172a@0.75:boxborderw=4:x=8:y=8`,
              );
            }
            chain.push(`setpts=PTS+${relStart.toFixed(3)}/TB`, 'format=gbrp');
            filterParts.push(
              `[${idx}:v]${chain.join(',')}[${clipLabel}]`,
              `[${currentLayer}][${clipLabel}]blend=all_expr='B':enable='${enableRange}':eof_action=pass[${nextLayer}]`,
            );
          }

          currentLayer = nextLayer;
          continue;
        }

        // Non-slot visual media clips
        if (!clip.mediaId) continue;
        const asset = mediaById.get(clip.mediaId);
        if (!asset || asset.kind === 'html_scene') continue;
        try {
          const { absPath } = await resolveMediaAssetFile(this.projectStore, slug, asset.id);
          const isImg = isImageAsset(asset, absPath);
          const idx = nextInputIdx++;
          if (isImg) {
            inputArgs.push('-loop', '1', '-t', visibleDur.toFixed(3), '-i', absPath);
          } else {
            const trimStart = Math.max(0, clip.inSec + (clipWinStart - clip.startSec));
            inputArgs.push('-ss', trimStart.toFixed(3), '-t', visibleDur.toFixed(3), '-i', absPath);
          }
          const clipLabel = `vis_${idx}`;
          const nextLayer = `base${++layerSeq}`;
          filterParts.push(
            `[${idx}:v]setpts=PTS-STARTPTS,scale=${width}:${height}:force_original_aspect_ratio=increase:flags=bilinear,crop=${width}:${height},fps=${fps},setpts=PTS+${relStart.toFixed(3)}/TB,format=gbrp[${clipLabel}]`,
            `[${currentLayer}][${clipLabel}]blend=all_expr='B':enable='${enableRange}':eof_action=pass[${nextLayer}]`,
          );
          currentLayer = nextLayer;
        } catch {
          // skip unreadable media in rough-cut proxy
        }
      }

      filterParts.push(`[${currentLayer}]format=yuv420p[vout]`);
      const videoOnlyPath = path.join(tmpDir, 'roughcut_video.mkv');
      const vRes = await runCommandCapture(
        'ffmpeg',
        [
          ...inputArgs,
          '-filter_complex',
          filterParts.join(';'),
          '-map',
          '[vout]',
          '-t',
          durationSec.toFixed(3),
          '-r',
          String(fps),
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          '-crf',
          '24',
          '-pix_fmt',
          'yuv420p',
          videoOnlyPath,
        ],
        { signal, timeoutMs: 120_000 },
      );
      if (vRes.exitCode !== 0) {
        throw new Error(`Rough-cut proxy video render failed: ${vRes.stderr}`);
      }

      const audioMixPath = path.join(tmpDir, 'roughcut_audio.wav');
      await this.composeAudioMix({
        slug,
        activeAudioClips,
        windowStart,
        windowEnd,
        durationSec,
        outPath: audioMixPath,
        signal,
      });

      const filename = `${slug}-rough-cut-${runId}.mp4`;
      const finalRenderPath = path.join(rendersDir, filename);
      const muxRes = await runCommandCapture(
        'ffmpeg',
        [
          '-y',
          '-v',
          'error',
          '-threads',
          '2',
          '-i',
          videoOnlyPath,
          '-i',
          audioMixPath,
          '-map',
          '0:v:0',
          '-map',
          '1:a:0',
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          '-crf',
          '26',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-b:a',
          '96k',
          '-ar',
          '48000',
          '-movflags',
          '+faststart',
          '-shortest',
          finalRenderPath,
        ],
        { signal, timeoutMs: 120_000 },
      );
      if (muxRes.exitCode !== 0) {
        throw new Error(`Rough-cut proxy mux failed: ${muxRes.stderr}`);
      }

      let copiedOutPath = finalRenderPath;
      if (outPath && typeof outPath === 'string' && outPath.trim()) {
        const targetAbs = await resolveContainedPath(this.projectStore.workspaceDir, outPath);
        await fsp.mkdir(path.dirname(targetAbs), { recursive: true });
        await fsp.copyFile(finalRenderPath, targetAbs);
        copiedOutPath = targetAbs;
      }

      const st = await fsp.stat(finalRenderPath);
      const exportedAt = new Date().toISOString();
      const posterUrl = `./api/projects/${encodeURIComponent(slug)}/renders/${encodeURIComponent(filename)}/thumb`;
      const musicLockState = computeMusicLockState(project);
      Object.assign(roughJob, {
        projectTitle: project.metadata.title,
        projectRevision: project.metadata.revision,
        aspect: ar,
        fps,
        durationSec,
        sizeBytes: st.size,
        musicLockState,
        musicLockTrack: project.musicLock?.track ?? null,
        posterUrl,
        absPath: finalRenderPath,
        relPath: `renders/${filename}`,
        rendersDirAbsPath: rendersDir,
        exportedAt,
        status: 'completed',
        phase: 'completed',
        progressPct: 100,
        etaSeconds: 0,
        outputs: [
          {
            kind: 'video',
            filename,
            relPath: `renders/${filename}`,
            absPath: finalRenderPath,
            url: `./api/projects/${encodeURIComponent(slug)}/renders/${encodeURIComponent(filename)}`,
            sizeBytes: st.size,
            mimeType: 'video/mp4',
            renderCategory: 'preview',
          },
        ],
        updatedAt: exportedAt,
        completedAt: exportedAt,
      });
      this.jobs.set(roughJobId, roughJob);
      await this.persistProjectJobs(slug);
      this.emitJobEvent(roughJob, 'export_complete');

      return {
        ok: true,
        jobId: roughJobId,
        job: roughJob,
        libraryItemId: `render_${slug}_${filename}`,
        projectSlug: slug,
        projectTitle: project.metadata.title,
        projectRevision: project.metadata.revision,
        renderCategory: 'preview',
        destinationId: 'rough_cut',
        destinationName: 'Rough cut',
        aspect: ar,
        musicLockState,
        posterUrl,
        filename,
        relPath: `renders/${filename}`,
        absPath: finalRenderPath,
        rendersDirAbsPath: rendersDir,
        outPath: copiedOutPath,
        url: `./api/projects/${encodeURIComponent(slug)}/renders/${encodeURIComponent(filename)}`,
        width,
        height,
        fps,
        durationSec,
        sizeBytes: st.size,
        exportedAt,
        slotSummary,
      };
    } catch (err) {
      roughJob.status = signal?.aborted || err?.name === 'AbortError' ? 'cancelled' : 'failed';
      roughJob.phase = roughJob.status;
      roughJob.error = err?.message || String(err);
      roughJob.updatedAt = new Date().toISOString();
      this.jobs.set(roughJobId, roughJob);
      await this.persistProjectJobs(slug).catch(() => {});
      this.emitJobEvent(roughJob, 'export_failed');
      throw err;
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * Extracts tiny proxy frames across [startSec, endSec] every `every` seconds sequentially
   * (-threads 2) and composites them into ONE horizontal PNG strip with timecode labels.
   */
  async renderFilmstripPng(
    slug,
    {
      startSec = 0,
      endSec = 2,
      every = 0.5,
      tileWidth = 160,
      tileHeight = 90,
      outPath = undefined,
      signal = undefined,
    } = {},
  ) {
    const project = await this.projectStore.getProject(slug);
    const projectDir = await this.projectStore.getProjectDir(slug);
    const thumbsDir = await resolveContainedPath(projectDir, 'thumbs');
    await fsp.mkdir(thumbsDir, { recursive: true });

    const s0 = Math.max(0, Number.isFinite(Number(startSec)) ? Number(startSec) : 0);
    const s1 = Math.max(s0, Number.isFinite(Number(endSec)) ? Number(endSec) : s0 + 2);
    const step = Math.max(0.05, Number.isFinite(Number(every)) ? Number(every) : 0.5);

    const timestamps = [];
    const MAX_FRAMES = 40;
    for (let t = s0; t <= s1 + 1e-6 && timestamps.length < MAX_FRAMES; t += step) {
      timestamps.push(Number(t.toFixed(3)));
    }
    if (timestamps.length === 0) timestamps.push(s0);

    const tw = Math.max(64, Math.min(320, Math.round(Number(tileWidth) / 2) * 2));
    const th = Math.max(36, Math.min(240, Math.round(Number(tileHeight) / 2) * 2));
    const runId = `${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
    const tmpDir = await resolveContainedPath(thumbsDir, `.tmp-filmstrip-${runId}`);
    await fsp.mkdir(tmpDir, { recursive: true });

    const formatTc = (sec) => {
      const m = Math.floor(sec / 60);
      const s = (sec % 60).toFixed(1).padStart(4, '0');
      return `${String(m).padStart(2, '0')}:${s}`;
    };

    const tracksById = new Map((project.timeline?.tracks || []).map((tr) => [tr.id, tr]));
    const mediaById = new Map((project.mediaBin || []).map((a) => [a.id, a]));
    const bgHex = cssColorToFfmpeg(project.metadata.canvas?.backgroundColor || '#0b0f17');
    const fontFile = resolveSystemFontFile();
    const fontPrefix = fontFile ? `fontfile='${escapeFilterPath(fontFile)}':` : '';

    try {
      const framePaths = [];

      // Strictly sequential frame extraction with -threads 2 (resource-safe!)
      for (let i = 0; i < timestamps.length; i++) {
        const t = timestamps[i];
        const frameOut = path.join(tmpDir, `f_${String(i).padStart(3, '0')}.png`);
        const tcText = escapeDrawtext(formatTc(t));
        const labelFilter = `drawtext=${fontPrefix}text='${tcText}':fontsize=12:fontcolor=0xf8fafc:box=1:boxcolor=0x0f172a@0.8:boxborderw=3:x=4:y=h-18`;

        const activeClips = (project.timeline?.clips || [])
          .filter((clip) => {
            const tr = tracksById.get(clip.trackId);
            if (!tr || !tr.visible || tr.kind === 'audio') return false;
            return t >= clip.startSec - 1e-4 && t <= clip.startSec + clip.durationSec + 1e-4;
          })
          .sort((a, b) => (tracksById.get(a.trackId)?.order ?? 0) - (tracksById.get(b.trackId)?.order ?? 0));

        const topClip = [...activeClips].reverse().find((c) => c.mediaId || c.slot);
        let extracted = false;

        if (topClip?.mediaId && mediaById.has(topClip.mediaId)) {
          const asset = mediaById.get(topClip.mediaId);
          if (asset.kind !== 'html_scene') {
            try {
              const { absPath } = await resolveMediaAssetFile(this.projectStore, slug, asset.id);
              const localT = topClip.inSec + Math.max(0, t - topClip.startSec) * (topClip.playbackRate || 1);
              const baseVf = `scale=${tw}:${th}:force_original_aspect_ratio=decrease,pad=${tw}:${th}:(ow-iw)/2:(oh-ih)/2:color=${bgHex}`;
              const vfWithLabel = `${baseVf},${labelFilter}`;
              const baseArgs = isImageAsset(asset, absPath)
                ? ['-y', '-v', 'error', '-threads', '2', '-i', absPath]
                : ['-y', '-v', 'error', '-threads', '2', '-ss', localT.toFixed(3), '-i', absPath];
              let res = await runCommandCapture('ffmpeg', [...baseArgs, '-vf', vfWithLabel, '-frames:v', '1', frameOut], {
                signal,
                timeoutMs: 25_000,
              });
              if (res.exitCode !== 0) {
                res = await runCommandCapture('ffmpeg', [...baseArgs, '-vf', baseVf, '-frames:v', '1', frameOut], {
                  signal,
                  timeoutMs: 25_000,
                });
              }
              if (res.exitCode === 0) extracted = true;
            } catch {
              extracted = false;
            }
          }
        }

        if (!extracted) {
          const slateColor = topClip?.slot?.status === 'hold' ? '0x3b1d24' : '0x1e293b';
          const clipTag = topClip ? escapeDrawtext(topClip.slot?.shotId || topClip.name || topClip.id) : '';
          const slateVf = clipTag
            ? `${labelFilter},drawtext=${fontPrefix}text='${clipTag}':fontsize=11:fontcolor=0xcbd5e1:x=4:y=6`
            : labelFilter;
          let res = await runCommandCapture(
            'ffmpeg',
            [
              '-y',
              '-v',
              'error',
              '-threads',
              '2',
              '-f',
              'lavfi',
              '-i',
              `color=c=${slateColor}:s=${tw}x${th}:d=0.1`,
              '-vf',
              slateVf,
              '-frames:v',
              '1',
              frameOut,
            ],
            { signal, timeoutMs: 20_000 },
          );
          if (res.exitCode !== 0) {
            res = await runCommandCapture(
              'ffmpeg',
              [
                '-y',
                '-v',
                'error',
                '-threads',
                '2',
                '-f',
                'lavfi',
                '-i',
                `color=c=${slateColor}:s=${tw}x${th}:d=0.1`,
                '-frames:v',
                '1',
                frameOut,
              ],
              { signal, timeoutMs: 20_000 },
            );
          }
          if (res.exitCode !== 0) {
            throw new Error(`Filmstrip frame extraction failed at t=${t}s: ${res.stderr}`);
          }
        }

        framePaths.push(frameOut);
      }

      const filename = `filmstrip-${slug}-${runId}.png`;
      const finalAbsPath = path.join(thumbsDir, filename);

      if (framePaths.length === 1) {
        await fsp.copyFile(framePaths[0], finalAbsPath);
      } else {
        const inputs = [];
        for (const fp of framePaths) {
          inputs.push('-i', fp);
        }
        const stackRes = await runCommandCapture(
          'ffmpeg',
          [
            '-y',
            '-v',
            'error',
            '-threads',
            '2',
            ...inputs,
            '-filter_complex',
            `hstack=inputs=${framePaths.length}`,
            '-frames:v',
            '1',
            finalAbsPath,
          ],
          { signal, timeoutMs: 30_000 },
        );
        if (stackRes.exitCode !== 0) {
          throw new Error(`Filmstrip composite failed: ${stackRes.stderr}`);
        }
      }

      let copiedOutPath = finalAbsPath;
      if (outPath && typeof outPath === 'string' && outPath.trim()) {
        const targetAbs = await resolveContainedPath(this.projectStore.workspaceDir, outPath);
        await fsp.mkdir(path.dirname(targetAbs), { recursive: true });
        await fsp.copyFile(finalAbsPath, targetAbs);
        copiedOutPath = targetAbs;
      }

      const pngBytes = await fsp.readFile(finalAbsPath);
      const width = pngBytes.length >= 24 ? pngBytes.readUInt32BE(16) : tw * framePaths.length;
      const height = pngBytes.length >= 24 ? pngBytes.readUInt32BE(20) : th;

      return {
        ok: true,
        projectSlug: slug,
        startSec: s0,
        endSec: s1,
        every: step,
        frameCount: framePaths.length,
        timestamps,
        width,
        height,
        filename,
        relPath: `thumbs/${filename}`,
        absPath: finalAbsPath,
        outPath: copiedOutPath,
        url: `./api/projects/${encodeURIComponent(slug)}/thumbs/${encodeURIComponent(filename)}`,
        sizeBytes: pngBytes.byteLength,
      };
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
