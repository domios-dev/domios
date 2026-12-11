import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProjectStore } from '../server/projects.mjs';
import { SseHub } from '../server/events.mjs';
import { ExportManager, buildPiecewiseOpacityExpr } from '../server/exporter.mjs';
import { runCommandCapture } from '../server/media.mjs';

const execFileAsync = promisify(execFile);

const WIDTH = 320;
const HEIGHT = 180;
const FPS = 30;
const DURATION_SEC = 3.0;
const SAMPLE_TIMESTAMPS = [0.5, 1.5, 2.5];
const BAR_CENTERS_X = [40, 120, 200, 280];
const SAMPLE_Y = 90;

// Exact Canvas2D W3C Compositing Level 1 sRGB reference formulas
function canvas2dBlendChannel(mode, b255, a255, alpha) {
  const b = b255 / 255;
  const a = a255 / 255;
  let out;
  switch (mode) {
    case 'normal':
      out = (1 - alpha) * b + alpha * a;
      break;
    case 'screen': {
      const f = 1 - (1 - b) * (1 - a);
      out = (1 - alpha) * b + alpha * f;
      break;
    }
    case 'multiply': {
      const f = b * a;
      out = (1 - alpha) * b + alpha * f;
      break;
    }
    case 'overlay': {
      const f = b < 0.5 ? 2 * b * a : 1 - 2 * (1 - b) * (1 - a);
      out = (1 - alpha) * b + alpha * f;
      break;
    }
    case 'add':
      // Canvas2D 'lighter' (Porter-Duff plus on premultiplied source)
      out = Math.min(1, b + alpha * a);
      break;
    default:
      throw new Error(`Unsupported blend mode: ${mode}`);
  }
  return Math.max(0, Math.min(255, Math.round(out * 255)));
}

function canvas2dBlendRgb(mode, lowerRgb, upperRgb, alpha) {
  return [
    canvas2dBlendChannel(mode, lowerRgb[0], upperRgb[0], alpha),
    canvas2dBlendChannel(mode, lowerRgb[1], upperRgb[1], alpha),
    canvas2dBlendChannel(mode, lowerRgb[2], upperRgb[2], alpha),
  ];
}

// Piecewise-linear opacity evaluator matching OpacityKeyframeSchema
function evalPiecewiseLinearOpacity(keyframes, t) {
  const sorted = [...keyframes].sort((a, b) => a.timeOffsetSec - b.timeOffsetSec);
  if (t <= sorted[0].timeOffsetSec) return sorted[0].value;
  if (t >= sorted[sorted.length - 1].timeOffsetSec) return sorted[sorted.length - 1].value;
  for (let i = 0; i < sorted.length - 1; i++) {
    const k0 = sorted[i];
    const k1 = sorted[i + 1];
    if (t >= k0.timeOffsetSec && t <= k1.timeOffsetSec) {
      const u = (t - k0.timeOffsetSec) / (k1.timeOffsetSec - k0.timeOffsetSec);
      return k0.value + (k1.value - k0.value) * u;
    }
  }
  return sorted[sorted.length - 1].value;
}

// sRGB (0..255) -> CIE L*a*b* (D65) -> CIE76 Delta-E
function srgbToLab([r8, g8, b8]) {
  const toLinear = (c8) => {
    const c = c8 / 255;
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  const r = toLinear(r8);
  const g = toLinear(g8);
  const b = toLinear(b8);

  const x = (r * 0.4124564 + g * 0.3575761 + b * 0.1804375) / 0.95047;
  const y = (r * 0.2126729 + g * 0.7151522 + b * 0.072175) / 1.0;
  const z = (r * 0.0193339 + g * 0.119192 + b * 0.9503041) / 1.08883;

  const f = (v) => (v > 0.008856 ? Math.cbrt(v) : 7.787 * v + 16 / 116);
  const fx = f(x);
  const fy = f(y);
  const fz = f(z);

  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

function deltaE76(rgb1, rgb2) {
  const [l1, a1, b1] = srgbToLab(rgb1);
  const [l2, a2, b2] = srgbToLab(rgb2);
  return Math.sqrt((l1 - l2) ** 2 + (a1 - a2) ** 2 + (b1 - b2) ** 2);
}

async function extractRawRgbFrame(videoPath, timeSec, width = WIDTH, height = HEIGHT) {
  const { stdout } = await execFileAsync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-ss',
      timeSec.toFixed(4),
      '-i',
      videoPath,
      '-frames:v',
      '1',
      '-pix_fmt',
      'rgb24',
      '-f',
      'rawvideo',
      'pipe:1',
    ],
    { encoding: 'buffer', maxBuffer: width * height * 4 + 65536 },
  );
  if (stdout.byteLength < width * height * 3) {
    throw new Error(`Expected ${width * height * 3} raw RGB bytes, got ${stdout.byteLength}`);
  }
  return stdout;
}

function readPixel(buf, x, y, width = WIDTH) {
  const idx = (y * width + x) * 3;
  return [buf[idx], buf[idx + 1], buf[idx + 2]];
}

async function generateColorBarsPlate(outPath, hexColors) {
  const barW = Math.floor(WIDTH / hexColors.length);
  const inputArgs = [];
  const labels = [];
  hexColors.forEach((hex, idx) => {
    inputArgs.push('-f', 'lavfi', '-i', `color=c=${hex}:s=${barW}x${HEIGHT}:r=${FPS}:d=${DURATION_SEC}`);
    labels.push(`[${idx}:v]`);
  });
  const filter = `${labels.join('')}hstack=inputs=${hexColors.length},format=yuv420p[out]`;
  const res = await runCommandCapture('ffmpeg', [
    '-y',
    '-v',
    'error',
    ...inputArgs,
    '-filter_complex',
    filter,
    '-map',
    '[out]',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-crf',
    '10',
    '-pix_fmt',
    'yuv420p',
    outPath,
  ]);
  if (res.exitCode !== 0) {
    throw new Error(`Failed to generate synthetic plate ${outPath}: ${res.stderr}`);
  }
}

async function generateSolidPlate(outPath, hexColor, durationSec = 1.5) {
  const res = await runCommandCapture('ffmpeg', [
    '-y',
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    `color=c=${hexColor}:s=${WIDTH}x${HEIGHT}:r=${FPS}:d=${durationSec}`,
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-crf',
    '10',
    '-pix_fmt',
    'yuv420p',
    outPath,
  ]);
  if (res.exitCode !== 0) {
    throw new Error(`Failed to generate solid plate ${outPath}: ${res.stderr}`);
  }
}

describe('Preview == Export RGB 5-Mode Blend Golden-Frame Delta-E & Diagonal Clay Reveal', () => {
  let tempRoot;
  let projectStore;
  let sseHub;
  let exportManager;
  let lowerBarColors;
  let upperBarColors;
  let clayPlateColor;
  let finalPlateColor;

  const OPACITY_KEYFRAMES = [
    { id: 'kf_0', property: 'opacity', timeOffsetSec: 0.0, value: 0.2, easing: 'linear' },
    { id: 'kf_1', property: 'opacity', timeOffsetSec: 1.5, value: 0.65, easing: 'linear' },
    { id: 'kf_2', property: 'opacity', timeOffsetSec: 3.0, value: 0.9, easing: 'linear' },
  ];

  beforeAll(async () => {
    tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'vs-blend-golden-'));
    const projectsDir = path.join(tempRoot, 'projects');
    projectStore = new ProjectStore({ workspaceDir: tempRoot, projectsDir });
    sseHub = new SseHub({ keepaliveMs: 60_000 });
    exportManager = new ExportManager({ projectStore, sseHub });

    await projectStore.createProject({
      slug: 'blend-golden',
      title: 'Blend Golden Parity',
      fps: FPS,
      aspectRatio: '16:9',
      theme: 'dark',
    });

    const projectDir = await projectStore.getProjectDir('blend-golden');
    const mediaDir = path.join(projectDir, 'media');
    await fsp.mkdir(mediaDir, { recursive: true });

    const lowerPath = path.join(mediaDir, 'lower-bars.mp4');
    const upperPath = path.join(mediaDir, 'upper-bars.mp4');
    const clayPath = path.join(mediaDir, 'clay-plate.mp4');
    const finalPath = path.join(mediaDir, 'final-plate.mp4');

    // Generate deterministic synthetic plates covering dark/bright/saturated sRGB ranges
    await Promise.all([
      generateColorBarsPlate(lowerPath, ['0x285080', '0xc87830', '0x309878', '0xb8a0d8']),
      generateColorBarsPlate(upperPath, ['0xd04858', '0x48a8d8', '0xe0c040', '0x7850c8']),
      generateSolidPlate(clayPath, '0x20c8e8', 1.5),
      generateSolidPlate(finalPath, '0xe86020', 1.5),
    ]);

    // Extract ground-truth input sRGB values from the generated plates
    const [lowerFrame, upperFrame, clayFrame, finalFrame] = await Promise.all([
      extractRawRgbFrame(lowerPath, 0.5),
      extractRawRgbFrame(upperPath, 0.5),
      extractRawRgbFrame(clayPath, 0.5),
      extractRawRgbFrame(finalPath, 0.5),
    ]);

    lowerBarColors = BAR_CENTERS_X.map((x) => readPixel(lowerFrame, x, SAMPLE_Y));
    upperBarColors = BAR_CENTERS_X.map((x) => readPixel(upperFrame, x, SAMPLE_Y));
    clayPlateColor = readPixel(clayFrame, Math.floor(WIDTH / 2), Math.floor(HEIGHT / 2));
    finalPlateColor = readPixel(finalFrame, Math.floor(WIDTH / 2), Math.floor(HEIGHT / 2));

    const nowIso = new Date().toISOString();
    await projectStore.mutateProject('blend-golden', (draft) => {
      draft.metadata.durationSec = DURATION_SEC;
      draft.mediaBin.push(
        {
          id: 'med_lower',
          kind: 'video',
          name: 'lower-bars.mp4',
          relPath: 'media/lower-bars.mp4',
          durationSec: DURATION_SEC,
          width: WIDTH,
          height: HEIGHT,
          fps: FPS,
          hasAudio: false,
          addedAt: nowIso,
        },
        {
          id: 'med_upper',
          kind: 'video',
          name: 'upper-bars.mp4',
          relPath: 'media/upper-bars.mp4',
          durationSec: DURATION_SEC,
          width: WIDTH,
          height: HEIGHT,
          fps: FPS,
          hasAudio: false,
          addedAt: nowIso,
        },
        {
          id: 'med_clay',
          kind: 'video',
          name: 'clay-plate.mp4',
          relPath: 'media/clay-plate.mp4',
          durationSec: 1.5,
          width: WIDTH,
          height: HEIGHT,
          fps: FPS,
          hasAudio: false,
          addedAt: nowIso,
        },
        {
          id: 'med_final',
          kind: 'video',
          name: 'final-plate.mp4',
          relPath: 'media/final-plate.mp4',
          durationSec: 1.5,
          width: WIDTH,
          height: HEIGHT,
          fps: FPS,
          hasAudio: false,
          addedAt: nowIso,
        },
      );
    });
  }, 60_000);

  afterAll(async () => {
    sseHub?.closeAll();
    if (tempRoot) {
      await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('builds a valid piecewise-linear opacity expression for multi-segment keyframes', () => {
    const expr = buildPiecewiseOpacityExpr(OPACITY_KEYFRAMES, 1, 0, 'T');
    expect(expr).toContain('if(lt(T,0.0000),0.2000');
    expect(expr).toContain('if(lt(T,1.5000)');
    expect(expr).toContain('if(lt(T,3.0000)');
  });

  for (const mode of ['normal', 'screen', 'multiply', 'overlay', 'add']) {
    it(`matches Canvas2D sRGB reference within CIE76 ΔE <= 4.0 across 3 timestamps for blend mode '${mode}'`, async () => {
      const project = await projectStore.getProject('blend-golden');
      const testProject = structuredClone(project);
      testProject.reveal = null;
      testProject.timeline.clips = [
        {
          id: `clip_lower_${mode}`,
          trackId: 'trk_video_1',
          mediaId: 'med_lower',
          name: 'Lower Plate',
          startSec: 0,
          durationSec: DURATION_SEC,
          inSec: 0,
          outSec: DURATION_SEC,
          playbackRate: 1,
          volume: 1,
          muted: false,
          transform: {
            x: 0,
            y: 0,
            scaleX: 1,
            scaleY: 1,
            rotationDeg: 0,
            anchorX: 0.5,
            anchorY: 0.5,
            opacity: 1,
            crop: { top: 0, right: 0, bottom: 0, left: 0 },
          },
          keyframes: [],
        },
        {
          id: `clip_upper_${mode}`,
          trackId: 'trk_overlay_1',
          mediaId: 'med_upper',
          name: `Upper Plate (${mode})`,
          startSec: 0,
          durationSec: DURATION_SEC,
          inSec: 0,
          outSec: DURATION_SEC,
          playbackRate: 1,
          volume: 1,
          muted: false,
          blendMode: mode,
          transform: {
            x: 0,
            y: 0,
            scaleX: 1,
            scaleY: 1,
            rotationDeg: 0,
            anchorX: 0.5,
            anchorY: 0.5,
            opacity: 1,
            crop: { top: 0, right: 0, bottom: 0, left: 0 },
          },
          keyframes: structuredClone(OPACITY_KEYFRAMES),
        },
      ];

      const outPath = path.join(tempRoot, `blend-${mode}.mkv`);
      const mediaById = new Map(testProject.mediaBin.map((a) => [a.id, a]));
      await exportManager.composeVisualTimeline({
        project: testProject,
        activeVisualClips: testProject.timeline.clips,
        mediaById,
        capturedScenePaths: new Map(),
        windowStart: 0,
        windowEnd: DURATION_SEC,
        durationSec: DURATION_SEC,
        width: WIDTH,
        height: HEIGHT,
        fps: FPS,
        theme: 'dark',
        presetCfg: { aspect: '16:9', scaleFlags: 'lanczos', includeReveal: false },
        outPath,
      });

      for (const ts of SAMPLE_TIMESTAMPS) {
        const frameBuf = await extractRawRgbFrame(outPath, ts);
        const alpha = evalPiecewiseLinearOpacity(OPACITY_KEYFRAMES, ts);

        for (let barIdx = 0; barIdx < BAR_CENTERS_X.length; barIdx++) {
          const actualRgb = readPixel(frameBuf, BAR_CENTERS_X[barIdx], SAMPLE_Y);
          const expectedRgb = canvas2dBlendRgb(
            mode,
            lowerBarColors[barIdx],
            upperBarColors[barIdx],
            alpha,
          );
          const dE = deltaE76(actualRgb, expectedRgb);
          const maxChannelDelta = Math.max(
            Math.abs(actualRgb[0] - expectedRgb[0]),
            Math.abs(actualRgb[1] - expectedRgb[1]),
            Math.abs(actualRgb[2] - expectedRgb[2]),
          );

          expect(
            dE,
            `mode=${mode} t=${ts}s bar=${barIdx} alpha=${alpha.toFixed(3)} actual=${JSON.stringify(actualRgb)} expected=${JSON.stringify(expectedRgb)} dE=${dE.toFixed(2)}`,
          ).toBeLessThanOrEqual(4.0);
          expect(
            maxChannelDelta,
            `mode=${mode} t=${ts}s bar=${barIdx} channel delta too high: actual=${JSON.stringify(actualRgb)} expected=${JSON.stringify(expectedRgb)}`,
          ).toBeLessThanOrEqual(8);
        }
      }
    }, 30_000);
  }

  for (const direction of ['se', 'sw']) {
    it(`renders crisp diagonal clay reveal (${direction}) matching final plate on revealed side and clay plate on unrevealed side`, async () => {
      const project = await projectStore.getProject('blend-golden');
      const testProject = structuredClone(project);
      testProject.reveal = {
        enabled: true,
        startFrame: 0,
        lengthFrames: 30,
        direction,
        bandWidth: 0.04,
        clayMediaId: 'med_clay',
      };
      testProject.timeline.clips = [
        {
          id: `clip_final_${direction}`,
          trackId: 'trk_video_1',
          mediaId: 'med_final',
          name: 'Final Plate',
          startSec: 0,
          durationSec: 1.5,
          inSec: 0,
          outSec: 1.5,
          playbackRate: 1,
          volume: 1,
          muted: false,
          transform: {
            x: 0,
            y: 0,
            scaleX: 1,
            scaleY: 1,
            rotationDeg: 0,
            anchorX: 0.5,
            anchorY: 0.5,
            opacity: 1,
            crop: { top: 0, right: 0, bottom: 0, left: 0 },
          },
          keyframes: [],
        },
      ];

      const outPath = path.join(tempRoot, `reveal-${direction}.mkv`);
      const mediaById = new Map(testProject.mediaBin.map((a) => [a.id, a]));
      await exportManager.composeVisualTimeline({
        project: testProject,
        activeVisualClips: testProject.timeline.clips,
        mediaById,
        capturedScenePaths: new Map(),
        windowStart: 0,
        windowEnd: 1.5,
        durationSec: 1.5,
        width: WIDTH,
        height: HEIGHT,
        fps: FPS,
        theme: 'dark',
        presetCfg: { aspect: '16:9', scaleFlags: 'lanczos', includeReveal: true },
        outPath,
      });

      // Midpoint at t=0.5s (frame 15 of 30 => progress = 0.50)
      const frameBuf = await extractRawRgbFrame(outPath, 0.5);
      const revealedPt =
        direction === 'se'
          ? { x: Math.round(WIDTH * 0.1), y: Math.round(HEIGHT * 0.1) } // top-left
          : { x: Math.round(WIDTH * 0.9), y: Math.round(HEIGHT * 0.1) }; // top-right
      const unrevealedPt =
        direction === 'se'
          ? { x: Math.round(WIDTH * 0.9), y: Math.round(HEIGHT * 0.9) } // bottom-right
          : { x: Math.round(WIDTH * 0.1), y: Math.round(HEIGHT * 0.9) }; // bottom-left

      const revealedRgb = readPixel(frameBuf, revealedPt.x, revealedPt.y);
      const unrevealedRgb = readPixel(frameBuf, unrevealedPt.x, unrevealedPt.y);

      const dERevealed = deltaE76(revealedRgb, finalPlateColor);
      const dEUnrevealed = deltaE76(unrevealedRgb, clayPlateColor);

      expect(
        dERevealed,
        `reveal=${direction} revealed corner expected final ${JSON.stringify(finalPlateColor)}, got ${JSON.stringify(revealedRgb)} (dE=${dERevealed.toFixed(2)})`,
      ).toBeLessThanOrEqual(4.0);
      expect(
        dEUnrevealed,
        `reveal=${direction} unrevealed corner expected clay ${JSON.stringify(clayPlateColor)}, got ${JSON.stringify(unrevealedRgb)} (dE=${dEUnrevealed.toFixed(2)})`,
      ).toBeLessThanOrEqual(4.0);
    }, 30_000);
  }
});
