#!/usr/bin/env node
/**
 * 5-Minute (300s) 1080p Synthetic Stress Project Generator
 *
 * Generates a portable, schema-validated `projects/stress-5min/project.json`
 * (300s duration, 1920x1080 @ 30fps, 5 tracks, 75 clips across scene3d, video,
 * overlay, caption, and audio with keyframes & transitions, plus 30 caption cues
 * and real lightweight synthetic media/thumbs/waveforms so zero HTTP 404s occur).
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PROJECT_SCHEMA_VERSION,
  ProjectStateSchema,
} from '../server/projects.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function runFfmpeg(args, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      reject(new Error(`ffmpeg timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited ${code}: ${stderr.trim()}`));
    });
  });
}

async function fileExists(p) {
  try {
    const st = await fs.stat(p);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

async function ensureSyntheticMedia(projectDir) {
  const sourcesDir = path.join(projectDir, 'sources');
  const thumbsDir = path.join(projectDir, 'thumbs');
  const waveformsDir = path.join(projectDir, 'waveforms');

  await Promise.all([
    fs.mkdir(sourcesDir, { recursive: true }),
    fs.mkdir(thumbsDir, { recursive: true }),
    fs.mkdir(waveformsDir, { recursive: true }),
  ]);

  const videoPath = path.join(sourcesDir, 'stress-footage-1080p.mp4');
  const audioPath = path.join(sourcesDir, 'stress-bed-48k.m4a');
  const overlayImgPath = path.join(sourcesDir, 'stress-badge-overlay.png');
  const videoThumbPath = path.join(thumbsDir, 'med_video_01.jpg');
  const overlayThumbPath = path.join(thumbsDir, 'med_overlay_01.jpg');
  const videoWavePath = path.join(waveformsDir, 'med_video_01.peaks.json');
  const audioWavePath = path.join(waveformsDir, 'med_audio_01.peaks.json');

  // 1. Lightweight 8s 1920x1080 30fps H.264/yuv420p + AAC synthetic footage
  if (!(await fileExists(videoPath))) {
    await runFfmpeg([
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=1920x1080:rate=30:duration=8',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=220:sample_rate=48000:duration=8',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-crf',
      '32',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '96k',
      '-movflags',
      '+faststart',
      videoPath,
    ]);
  }

  // 2. Lightweight 20s 48kHz stereo AAC audio bed
  if (!(await fileExists(audioPath))) {
    await runFfmpeg([
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=330:sample_rate=48000:duration=20',
      '-c:a',
      'aac',
      '-b:a',
      '96k',
      '-ac',
      '2',
      audioPath,
    ]);
  }

  // 3. Synthetic 640x360 overlay graphic PNG
  if (!(await fileExists(overlayImgPath))) {
    await runFfmpeg([
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=c=#1d4ed8:size=640x360:duration=1',
      '-frames:v',
      '1',
      overlayImgPath,
    ]);
  }

  // 4. Cached JPEG thumbnails
  if (!(await fileExists(videoThumbPath))) {
    await runFfmpeg([
      '-y',
      '-v',
      'error',
      '-i',
      videoPath,
      '-ss',
      '1',
      '-frames:v',
      '1',
      '-vf',
      'scale=320:-2',
      '-q:v',
      '5',
      videoThumbPath,
    ]);
  }

  if (!(await fileExists(overlayThumbPath))) {
    await runFfmpeg([
      '-y',
      '-v',
      'error',
      '-i',
      overlayImgPath,
      '-frames:v',
      '1',
      '-vf',
      'scale=320:-2',
      '-q:v',
      '5',
      overlayThumbPath,
    ]);
  }

  // 5. Cached deterministic waveform peak arrays (avoids live decode stalls during scrub)
  const makePeaks = (mediaId, durationSec, freq) => {
    const peaksPerSec = 20;
    const count = Math.round(durationSec * peaksPerSec);
    const peaks = Array.from({ length: count }, (_, i) => {
      const v = 0.22 + 0.68 * Math.abs(Math.sin(i * freq) * Math.cos(i * (freq * 0.37)));
      return Number(Math.min(1, Math.max(0.05, v)).toFixed(3));
    });
    return { mediaId, peaksPerSec, durationSec, peaks };
  };

  if (!(await fileExists(videoWavePath))) {
    await fs.writeFile(videoWavePath, JSON.stringify(makePeaks('med_video_01', 8, 0.27)), 'utf8');
  }
  if (!(await fileExists(audioWavePath))) {
    await fs.writeFile(audioWavePath, JSON.stringify(makePeaks('med_audio_01', 20, 0.19)), 'utf8');
  }

  const [videoStat, audioStat, overlayStat] = await Promise.all([
    fs.stat(videoPath),
    fs.stat(audioPath),
    fs.stat(overlayImgPath),
  ]);

  return {
    videoBytes: videoStat.size,
    audioBytes: audioStat.size,
    overlayBytes: overlayStat.size,
  };
}

export function buildStressProject({
  slug = 'stress-5min',
  nowIso = new Date().toISOString(),
  mediaSizes = { videoBytes: 120_000, audioBytes: 80_000, overlayBytes: 4_000 },
} = {}) {
  const durationSec = 300;
  const fps = 30;
  const sceneVariants = [
    {
      id: 'med_scene_orbit',
      sceneId: 'hero-orbit',
      name: 'Hero 3D Orbit',
      relPath: 'builtin:hero-orbit',
      accentColor: '#3b82f6',
      headline: 'DOMIOS STRESS BENCHMARK',
      subtitle: '5-Min 1080p 60fps Timeline',
    },
    {
      id: 'med_scene_prism',
      sceneId: 'studio-prism',
      name: 'Studio Glass Prism',
      relPath: 'builtin:studio-prism',
      accentColor: '#8b5cf6',
      headline: 'DETERMINISTIC WEBGL 3D',
      subtitle: 'Zero-Jank Scrub & Zoom',
    },
    {
      id: 'med_scene_ribbon',
      sceneId: 'data-ribbon',
      name: 'Telemetry Data Ribbon',
      relPath: 'builtin:data-ribbon',
      accentColor: '#06b6d4',
      headline: 'MULTI-TRACK NLE ENGINE',
      subtitle: '75 Clips · 5 Tracks · 300s',
    },
  ];

  const mediaBin = [
    ...sceneVariants.map((v) => ({
      id: v.id,
      kind: 'html_scene',
      name: v.name,
      relPath: v.relPath,
      sceneId: v.sceneId,
      sceneKind: 'webgl-three-scene',
      durationSec: 20,
      fps,
      supportsAspectRatios: ['16:9', '9:16', '4:5', '1:1'],
      supportsThemes: ['dark', 'light'],
      defaultProps: {
        variant: v.sceneId,
        headline: v.headline,
        subtitle: v.subtitle,
        accentColor: v.accentColor,
      },
      addedAt: nowIso,
    })),
    {
      id: 'med_video_01',
      kind: 'video',
      name: 'stress-footage-1080p.mp4',
      relPath: 'sources/stress-footage-1080p.mp4',
      mimeType: 'video/mp4',
      sizeBytes: mediaSizes.videoBytes,
      durationSec: 8,
      width: 1920,
      height: 1080,
      fps,
      hasAudio: true,
      codecVideo: 'h264',
      codecAudio: 'aac',
      sampleRate: 48000,
      channels: 2,
      thumbRelPath: 'thumbs/med_video_01.jpg',
      waveformRelPath: 'waveforms/med_video_01.peaks.json',
      addedAt: nowIso,
    },
    {
      id: 'med_overlay_01',
      kind: 'image',
      name: 'stress-badge-overlay.png',
      relPath: 'sources/stress-badge-overlay.png',
      mimeType: 'image/png',
      sizeBytes: mediaSizes.overlayBytes,
      width: 640,
      height: 360,
      thumbRelPath: 'thumbs/med_overlay_01.jpg',
      addedAt: nowIso,
    },
    {
      id: 'med_audio_01',
      kind: 'audio',
      name: 'stress-bed-48k.m4a',
      relPath: 'sources/stress-bed-48k.m4a',
      mimeType: 'audio/mp4',
      sizeBytes: mediaSizes.audioBytes,
      durationSec: 20,
      hasAudio: true,
      codecAudio: 'aac',
      sampleRate: 48000,
      channels: 2,
      waveformRelPath: 'waveforms/med_audio_01.peaks.json',
      addedAt: nowIso,
    },
  ];

  const tracks = [
    {
      id: 'trk_scene3d_1',
      kind: 'scene3d',
      name: '3D / HTML Scenes',
      order: 0,
      visible: true,
      muted: false,
      solo: false,
      locked: false,
      heightPx: 68,
    },
    {
      id: 'trk_video_1',
      kind: 'video',
      name: 'Main Video (1080p)',
      order: 1,
      visible: true,
      muted: false,
      solo: false,
      locked: false,
      heightPx: 68,
    },
    {
      id: 'trk_overlay_1',
      kind: 'overlay',
      name: 'Overlays & Titles',
      order: 2,
      visible: true,
      muted: false,
      solo: false,
      locked: false,
      heightPx: 56,
    },
    {
      id: 'trk_caption_1',
      kind: 'caption',
      name: 'Captions & Callouts',
      order: 3,
      visible: true,
      muted: false,
      solo: false,
      locked: false,
      heightPx: 48,
    },
    {
      id: 'trk_audio_1',
      kind: 'audio',
      name: 'Music & Voiceover',
      order: 4,
      visible: true,
      muted: false,
      solo: false,
      locked: false,
      heightPx: 64,
    },
  ];

  const transitionsIn = [
    { type: 'fade', durationSec: 0.4, easing: 'easeOut' },
    { type: 'crossfade', durationSec: 0.5, easing: 'easeInOut' },
    { type: 'wipe', direction: 'right', durationSec: 0.45, easing: 'easeInOut' },
    { type: 'slide', direction: 'up', durationSec: 0.35, easing: 'easeOut' },
  ];
  const transitionsOut = [
    { type: 'fade', durationSec: 0.4, easing: 'easeIn' },
    { type: 'crossfade', durationSec: 0.5, easing: 'easeInOut' },
    { type: 'wipe', direction: 'left', durationSec: 0.4, easing: 'easeIn' },
    { type: 'slide', direction: 'down', durationSec: 0.35, easing: 'easeIn' },
  ];

  const clips = [];
  const segments = 15; // 15 segments * 20s = 300s; 15 * 5 tracks = 75 clips (>= 60)

  for (let i = 0; i < segments; i++) {
    const segStart = i * 20;
    const idxLabel = String(i + 1).padStart(2, '0');
    const variant = sceneVariants[i % sceneVariants.length];

    // Track 1: 3D Scene clip (12s active within each 20s block)
    clips.push({
      id: `clip_scene_${idxLabel}`,
      trackId: 'trk_scene3d_1',
      mediaId: variant.id,
      name: `${variant.name} #${idxLabel}`,
      startSec: segStart,
      durationSec: 12,
      inSec: 0,
      outSec: 12,
      sourceDurationSec: 20,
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
      keyframes: [
        {
          id: `kf_sc_${idxLabel}_op0`,
          property: 'opacity',
          timeOffsetSec: 0,
          value: 0.25,
          easing: 'easeOut',
        },
        {
          id: `kf_sc_${idxLabel}_op1`,
          property: 'opacity',
          timeOffsetSec: 0.8,
          value: 1,
          easing: 'linear',
        },
        {
          id: `kf_sc_${idxLabel}_sc0`,
          property: 'scale',
          timeOffsetSec: 0,
          value: { x: 0.95, y: 0.95 },
          easing: 'easeInOut',
        },
        {
          id: `kf_sc_${idxLabel}_sc1`,
          property: 'scale',
          timeOffsetSec: 1.5,
          value: { x: 1, y: 1 },
          easing: 'linear',
        },
      ],
      transitionIn: transitionsIn[i % transitionsIn.length],
      transitionOut: transitionsOut[i % transitionsOut.length],
      sceneProps: {
        variant: variant.sceneId,
        headline: `${variant.headline} · ${idxLabel}`,
        subtitle: `Segment ${idxLabel} (${segStart}s–${segStart + 20}s)`,
        accentColor: variant.accentColor,
      },
    });

    // Track 2: Main 1080p Video clip (8s footage following the 12s 3D scene)
    clips.push({
      id: `clip_video_${idxLabel}`,
      trackId: 'trk_video_1',
      mediaId: 'med_video_01',
      name: `Camera B-Roll ${idxLabel}`,
      startSec: segStart + 12,
      durationSec: 8,
      inSec: 0,
      outSec: 8,
      sourceDurationSec: 8,
      playbackRate: 1,
      volume: 0.75,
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
      keyframes: [
        {
          id: `kf_vid_${idxLabel}_op0`,
          property: 'opacity',
          timeOffsetSec: 0,
          value: 0.4,
          easing: 'easeOut',
        },
        {
          id: `kf_vid_${idxLabel}_op1`,
          property: 'opacity',
          timeOffsetSec: 0.5,
          value: 1,
          easing: 'linear',
        },
      ],
      transitionIn: { type: 'crossfade', durationSec: 0.4, easing: 'easeInOut' },
      transitionOut: { type: 'fade', durationSec: 0.35, easing: 'easeIn' },
    });

    // Track 3: Overlay / Lower-Third clip (alternates text overlay and graphic overlay)
    const isImageOverlay = i % 3 === 2;
    clips.push({
      id: `clip_overlay_${idxLabel}`,
      trackId: 'trk_overlay_1',
      mediaId: isImageOverlay ? 'med_overlay_01' : null,
      name: isImageOverlay ? `Graphic Badge ${idxLabel}` : `Lower Third ${idxLabel}`,
      startSec: segStart + 1.5,
      durationSec: 6.5,
      inSec: 0,
      outSec: 6.5,
      sourceDurationSec: 20,
      playbackRate: 1,
      volume: 1,
      muted: false,
      transform: {
        x: isImageOverlay ? 520 : 0,
        y: isImageOverlay ? -320 : 280,
        scaleX: isImageOverlay ? 0.32 : 1,
        scaleY: isImageOverlay ? 0.32 : 1,
        rotationDeg: 0,
        anchorX: 0.5,
        anchorY: 0.5,
        opacity: 0.96,
        crop: { top: 0, right: 0, bottom: 0, left: 0 },
      },
      keyframes: [
        {
          id: `kf_ov_${idxLabel}_pos0`,
          property: 'position',
          timeOffsetSec: 0,
          value: { x: isImageOverlay ? 560 : 0, y: isImageOverlay ? -340 : 320 },
          easing: 'easeOut',
        },
        {
          id: `kf_ov_${idxLabel}_pos1`,
          property: 'position',
          timeOffsetSec: 0.6,
          value: { x: isImageOverlay ? 520 : 0, y: isImageOverlay ? -320 : 280 },
          easing: 'linear',
        },
        {
          id: `kf_ov_${idxLabel}_rot0`,
          property: 'rotation',
          timeOffsetSec: 0,
          value: isImageOverlay ? -4 : 0,
          easing: 'easeOut',
        },
        {
          id: `kf_ov_${idxLabel}_rot1`,
          property: 'rotation',
          timeOffsetSec: 0.6,
          value: 0,
          easing: 'linear',
        },
      ],
      transitionIn: { type: 'slide', direction: 'up', durationSec: 0.35, easing: 'easeOut' },
      transitionOut: { type: 'fade', durationSec: 0.35, easing: 'easeIn' },
      ...(isImageOverlay
        ? {}
        : {
            textContent: {
              text: `CHAPTER ${idxLabel} · DOMIOS STUDIO`,
              fontFamily: 'Inter, system-ui, sans-serif',
              fontSizePx: 36,
              fontWeight: 700,
              colorDark: '#f8fafc',
              colorLight: '#0f172a',
              backgroundDark: 'rgba(15, 23, 42, 0.84)',
              backgroundLight: 'rgba(255, 255, 255, 0.92)',
              align: 'center',
            },
          }),
    });

    // Track 4: Caption / Callout clip on caption track (staggered 10.5s..18.5s to stay clear of cue bars)
    clips.push({
      id: `clip_caption_${idxLabel}`,
      trackId: 'trk_caption_1',
      mediaId: null,
      name: `Callout ${idxLabel}`,
      startSec: segStart + 10.5,
      durationSec: 8.0,
      inSec: 0,
      outSec: 8.0,
      playbackRate: 1,
      volume: 1,
      muted: false,
      transform: {
        x: 0,
        y: 360,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        anchorX: 0.5,
        anchorY: 0.5,
        opacity: 1,
        crop: { top: 0, right: 0, bottom: 0, left: 0 },
      },
      keyframes: [
        {
          id: `kf_cap_${idxLabel}_op0`,
          property: 'opacity',
          timeOffsetSec: 0,
          value: 0,
          easing: 'easeOut',
        },
        {
          id: `kf_cap_${idxLabel}_op1`,
          property: 'opacity',
          timeOffsetSec: 0.3,
          value: 1,
          easing: 'linear',
        },
      ],
      transitionIn: { type: 'fade', durationSec: 0.25, easing: 'easeOut' },
      transitionOut: { type: 'fade', durationSec: 0.25, easing: 'easeIn' },
      textContent: {
        text: `Segment ${idxLabel}: Frame-accurate timeline scrubbing at 60 fps.`,
        fontFamily: 'Inter, system-ui, sans-serif',
        fontSizePx: 26,
        fontWeight: 600,
        colorDark: '#f8fafc',
        colorLight: '#0f172a',
        backgroundDark: 'rgba(15, 23, 42, 0.78)',
        backgroundLight: 'rgba(248, 250, 252, 0.90)',
        align: 'center',
      },
    });

    // Track 5: Audio Bed clip (full 20s per segment -> continuous 300s soundtrack)
    clips.push({
      id: `clip_audio_${idxLabel}`,
      trackId: 'trk_audio_1',
      mediaId: 'med_audio_01',
      name: `Soundtrack Stem ${idxLabel}`,
      startSec: segStart,
      durationSec: 20,
      inSec: 0,
      outSec: 20,
      sourceDurationSec: 20,
      playbackRate: 1,
      volume: 0.85,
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
      keyframes: [
        {
          id: `kf_aud_${idxLabel}_v0`,
          property: 'volume',
          timeOffsetSec: 0,
          value: 0.35,
          easing: 'easeOut',
        },
        {
          id: `kf_aud_${idxLabel}_v1`,
          property: 'volume',
          timeOffsetSec: 1.0,
          value: 0.85,
          easing: 'linear',
        },
        {
          id: `kf_aud_${idxLabel}_v2`,
          property: 'volume',
          timeOffsetSec: 19.0,
          value: 0.4,
          easing: 'easeIn',
        },
      ],
      transitionIn: { type: 'fade', durationSec: 0.5, easing: 'easeOut' },
      transitionOut: { type: 'fade', durationSec: 0.5, easing: 'easeIn' },
    });
  }

  // 15 synchronized English caption cues spanning 0..300s (0.5s..9.2s in each 20s block, clean layout with callouts)
  const cues = Array.from({ length: 15 }, (_, idx) => {
    const startSec = idx * 20 + 0.5;
    const endSec = idx * 20 + 9.2;
    return {
      id: `cue_${String(idx + 1).padStart(2, '0')}`,
      startSec,
      endSec,
      text: `Cue ${String(idx + 1).padStart(2, '0')} (${startSec.toFixed(1)}s): Domios Video Studio 5-minute 1080p stress verification.`,
    };
  });

  const candidate = {
    schemaVersion: PROJECT_SCHEMA_VERSION,
    metadata: {
      slug,
      title: 'Stress 5-Min 1080p Benchmark',
      description:
        'Synthetic 300s 1920x1080 30fps stress project with 5 tracks, 75 clips, keyframes, transitions, and 30 captions.',
      revision: 0,
      fps,
      canvas: {
        width: 1920,
        height: 1080,
        aspectRatio: '16:9',
        backgroundColor: '#0b0f17',
      },
      durationSec,
      theme: 'dark',
      containerTags: {
        title: 'Stress 5-Min 1080p Benchmark',
        creator: 'Domios Video Studio QA',
        year: nowIso.slice(0, 4),
        copyright: `Copyright ${nowIso.slice(0, 4)} Domios`,
      },
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    mediaBin,
    timeline: {
      snapEnabled: true,
      snapThresholdPx: 8,
      snapThresholdSec: 0.15,
      rippleEnabled: false,
      zoomPxPerSec: 40,
      tracks,
      clips,
    },
    captions: {
      activeTrackId: 'cap_en',
      tracks: [
        {
          id: 'cap_en',
          language: 'en',
          label: 'English',
          cues,
        },
      ],
    },
  };

  return ProjectStateSchema.parse(candidate);
}

export async function generateStressProject({
  projectsDir = process.env.VIDEO_STUDIO_PROJECTS_DIR || path.join(REPO_ROOT, 'projects'),
  slug = 'stress-5min',
  skipMedia = false,
} = {}) {
  const projectDir = path.join(path.resolve(projectsDir), slug);
  await fs.mkdir(projectDir, { recursive: true });

  const mediaSizes = skipMedia
    ? { videoBytes: 120_000, audioBytes: 80_000, overlayBytes: 4_000 }
    : await ensureSyntheticMedia(projectDir);

  const project = buildStressProject({ slug, mediaSizes });
  const projectJsonPath = path.join(projectDir, 'project.json');
  const tmpPath = `${projectJsonPath}.tmp`;

  await fs.writeFile(tmpPath, `${JSON.stringify(project, null, 2)}\n`, 'utf8');
  await fs.rename(tmpPath, projectJsonPath);

  return {
    projectDir,
    projectJsonPath,
    project,
  };
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMain) {
  const args = process.argv.slice(2);
  let projectsDir = process.env.VIDEO_STUDIO_PROJECTS_DIR || path.join(REPO_ROOT, 'projects');
  let slug = 'stress-5min';
  let skipMedia = false;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--projects-dir' && args[i + 1]) {
      projectsDir = args[++i];
    } else if (args[i] === '--slug' && args[i + 1]) {
      slug = args[++i];
    } else if (args[i] === '--skip-media') {
      skipMedia = true;
    }
  }

  generateStressProject({ projectsDir, slug, skipMedia })
    .then(({ projectJsonPath, project }) => {
      const keyframeCount = project.timeline.clips.reduce(
        (sum, c) => sum + c.keyframes.length,
        0,
      );
      console.log(
        JSON.stringify(
          {
            ok: true,
            projectJsonPath,
            slug: project.metadata.slug,
            durationSec: project.metadata.durationSec,
            resolution: `${project.metadata.canvas.width}x${project.metadata.canvas.height}`,
            fps: project.metadata.fps,
            tracks: project.timeline.tracks.length,
            clips: project.timeline.clips.length,
            keyframes: keyframeCount,
            captions: project.captions.tracks[0]?.cues.length ?? 0,
            mediaAssets: project.mediaBin.length,
          },
          null,
          2,
        ),
      );
    })
    .catch((err) => {
      console.error('[stress-project] Failed:', err);
      process.exit(1);
    });
}
