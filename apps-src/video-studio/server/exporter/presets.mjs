import path from 'node:path';
import { z } from 'zod';
import { ExportPresetSchema, FrameRateSchema, StudioThemeSchema } from '../projects.mjs';
import { BT709_COLOR_TAG_ARGS } from './color.mjs';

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

export const PRESET_CONFIGS = EXPORT_PRESET_CONFIGS;

const MASTER_ASPECT_DIMENSIONS = Object.freeze({
  '16:9': [1920, 1080],
  '9:16': [1080, 1920],
  '4:5': [1080, 1350],
  '1:1': [1080, 1080],
});

const PREVIEW_ASPECT_DIMENSIONS = Object.freeze({
  '16:9': [960, 540],
  '9:16': [540, 960],
  '4:5': [540, 676],
  '1:1': [540, 540],
});

function normalizeAspect(aspect) {
  return MASTER_ASPECT_DIMENSIONS[aspect] ? aspect : '16:9';
}

/**
 * Master presets follow the project canvas aspect (a 9:16 project masters at 1080x1920 and names
 * its file `9x16-master`); 4K masters keep their 2x scale. Other presets are fixed-frame.
 */
export function resolveEffectivePreset(presetCfg, projectAspect) {
  if (!presetCfg || presetCfg.mode !== 'master') return presetCfg;
  const aspect = normalizeAspect(projectAspect);
  const scale = Math.max(1, Math.round(Math.max(presetCfg.width, presetCfg.height) / 1920));
  const [w, h] = MASTER_ASPECT_DIMENSIONS[aspect];
  const aspectTag = aspect.replace(':', 'x');
  return {
    ...presetCfg,
    aspect,
    width: w * scale,
    height: h * scale,
    fileSuffix: presetCfg.fileSuffix.replace(/^\d+x\d+/, aspectTag),
  };
}

export function resolveExportDimensions(presetCfg, projectAspect, req = {}) {
  let width = presetCfg.width;
  let height = presetCfg.height;
  if (presetCfg.mode === 'preview') {
    [width, height] = PREVIEW_ASPECT_DIMENSIONS[normalizeAspect(projectAspect)];
  }
  if (req.width && req.height) {
    width = Math.max(64, Math.round(req.width / 2) * 2);
    height = Math.max(64, Math.round(req.height / 2) * 2);
  }
  return { width, height };
}

// H.264 level 4.2 caps the frame at 8704 macroblocks; larger masters (4K) need 5.1.
export function resolveH264Level(width, height) {
  return Math.ceil(width / 16) * Math.ceil(height / 16) > 8704 ? '5.1' : '4.2';
}

// Shared by the full master encode and cached master segments so stitched output is uniform.
export function buildMasterVideoCodecArgs({ width, height }) {
  return [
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
    resolveH264Level(width, height),
    ...BT709_COLOR_TAG_ARGS,
  ];
}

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
      aspect:
        preset === 'preview_540p' || preset === 'rough_cut' || PRESET_CONFIGS[preset]?.mode === 'master'
          ? normalizeAspect(fallbackAspect)
          : fb.aspect,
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
