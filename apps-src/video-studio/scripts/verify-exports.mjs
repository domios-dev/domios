#!/usr/bin/env node
/**
 * Independent Delivery-Spec Export Verification Script (Milestone 3 QA Gate)
 *
 * Verifies all exported deliverables in media/renders/ against docs/delivery-specs.md
 * and media/film-state.md:
 *   - ffprobe stream & container metadata validation for all 3 MP4 cuts
 *   - Exact dimensions (1920x1080 for 16:9 master/share, 1080x1920 for 9:16 cut)
 *   - Duration strictly within 35..45 s (target ~40.0 s)
 *   - Video codec h264 + pixel format yuv420p + 30 fps
 *   - Audio codec aac + stereo + non-silent RMS / volume check
 *   - +faststart atom layout (moov before mdat) via binary ISO-BMFF box inspection
 *   - File size cap: share & 9:16 cuts strictly < 25 MB (25,000,000 bytes)
 *   - Master soft subtitle stream (mov_text) + container tags (title, artist, date, copyright)
 *   - Matching non-empty .srt sidecars beside every MP4 + valid 1920x1080 poster PNG
 *   - Full-timeline blank / uniform-black / uniform-white frame pixel audit across every frame
 *
 * Usage:
 *   node scripts/verify-exports.mjs [--renders-dir media/renders] [--json-out path/to/report.json]
 */

import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const MAX_SHARE_BYTES = 25 * 1000 * 1000; // strict 25 MB (decimal) ceiling (< 25 MiB too)
const MIN_DURATION_SEC = 35.0;
const MAX_DURATION_SEC = 45.0;

const EXPECTED_EXPORTS = [
  {
    id: 'hero_16x9_master',
    filename: 'domios-demo-16x9-master.mp4',
    srtFilename: 'domios-demo-16x9-master.srt',
    width: 1920,
    height: 1080,
    maxBytes: null,
    requireMovText: true,
    requiredTags: ['title', 'artist', 'date', 'copyright'],
  },
  {
    id: 'hero_16x9_share',
    filename: 'domios-demo-16x9-share.mp4',
    srtFilename: 'domios-demo-16x9-share.srt',
    width: 1920,
    height: 1080,
    maxBytes: MAX_SHARE_BYTES,
    requireMovText: false,
    requiredTags: [],
  },
  {
    id: 'short_9x16_cut',
    filename: 'domios-demo-9x16-cut.mp4',
    srtFilename: 'domios-demo-9x16-cut.srt',
    width: 1080,
    height: 1920,
    maxBytes: MAX_SHARE_BYTES,
    requireMovText: false,
    requiredTags: [],
  },
];

const POSTER_SPEC = {
  filename: 'domios-demo-poster.png',
  width: 1920,
  height: 1080,
};

function parseArgs(argv) {
  const opts = {
    rendersDir: path.join(REPO_ROOT, 'media', 'renders'),
    jsonOut: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--renders-dir' && argv[i + 1]) {
      opts.rendersDir = path.resolve(REPO_ROOT, argv[++i]);
    } else if (arg === '--json-out' && argv[i + 1]) {
      opts.jsonOut = path.resolve(REPO_ROOT, argv[++i]);
    }
  }
  return opts;
}

function runFfprobeJson(filePath) {
  const raw = execFileSync(
    'ffprobe',
    ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
    {
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  return JSON.parse(raw);
}

async function computeSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Parses top-level ISO-BMFF (MP4) boxes to prove +faststart (moov atom precedes mdat atom).
 */
async function inspectMp4AtomOrder(filePath) {
  const handle = await fsp.open(filePath, 'r');
  try {
    const stat = await handle.stat();
    const totalSize = stat.size;
    const atoms = [];
    let offset = 0;
    const header = Buffer.alloc(16);

    while (offset + 8 <= totalSize) {
      const { bytesRead } = await handle.read(header, 0, Math.min(16, totalSize - offset), offset);
      if (bytesRead < 8) break;

      let size = header.readUInt32BE(0);
      const type = header.subarray(4, 8).toString('ascii');

      if (size === 1) {
        if (bytesRead < 16) break;
        size = Number(header.readBigUInt64BE(8));
      } else if (size === 0) {
        size = totalSize - offset;
      }

      if (size < 8) break;
      atoms.push({ type, offset, size });
      offset += size;
    }

    const moov = atoms.find((a) => a.type === 'moov') ?? null;
    const mdat = atoms.find((a) => a.type === 'mdat') ?? null;
    const faststart = Boolean(moov && mdat && moov.offset < mdat.offset);

    return {
      faststart,
      moovOffset: moov?.offset ?? null,
      mdatOffset: mdat?.offset ?? null,
      topLevelAtoms: atoms.map((a) => `${a.type}@${a.offset}`),
    };
  } finally {
    await handle.close();
  }
}

/**
 * Measures audio mean/max volume (dBFS) and RMS via ffmpeg volumedetect + astats.
 */
function measureAudioLevels(filePath) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'ffmpeg',
      [
        '-hide_banner',
        '-nostats',
        '-i',
        filePath,
        '-vn',
        '-af',
        'volumedetect,astats=metadata=0:reset=0',
        '-f',
        'null',
        '-',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
    );

    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        return reject(new Error(`ffmpeg audio check exited with code ${code}: ${stderr.slice(-500)}`));
      }
      const meanMatch = stderr.match(/mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/i);
      const maxMatch = stderr.match(/max_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/i);
      // Extract overall RMS level dB from astats ("Overall" section)
      const overallIdx = stderr.lastIndexOf('Overall');
      const overallSlice = overallIdx >= 0 ? stderr.slice(overallIdx) : stderr;
      const rmsMatch = overallSlice.match(/RMS level dB:\s*(-?\d+(?:\.\d+)?|-inf)/i);
      const peakMatch = overallSlice.match(/Peak level dB:\s*(-?\d+(?:\.\d+)?|-inf)/i);

      const parseDb = (m) => {
        if (!m) return null;
        if (m[1].toLowerCase() === '-inf') return -Infinity;
        return Number(m[1]);
      };

      const meanVolumeDb = parseDb(meanMatch);
      const maxVolumeDb = parseDb(maxMatch);
      const rmsLevelDb = parseDb(rmsMatch);
      const peakLevelDb = parseDb(peakMatch);

      resolve({
        meanVolumeDb,
        maxVolumeDb,
        rmsLevelDb,
        peakLevelDb,
        nonSilent:
          Number.isFinite(meanVolumeDb) &&
          meanVolumeDb > -45 &&
          Number.isFinite(maxVolumeDb) &&
          maxVolumeDb > -30 &&
          (rmsLevelDb === null || (Number.isFinite(rmsLevelDb) && rmsLevelDb > -45)),
      });
    });
  });
}

/**
 * Decodes EVERY frame of the video at downscaled analysis resolution and checks
 * for blank, uniform-black, or uniform-white defects.
 */
function auditAllFramesForBlanks(filePath, width, height, fps = 30) {
  const sampleW = width >= height ? 160 : 90;
  const sampleH = width >= height ? 90 : 160;
  const frameBytes = sampleW * sampleH * 3;
  const pixelCount = sampleW * sampleH;

  return new Promise((resolve, reject) => {
    const child = spawn(
      'ffmpeg',
      [
        '-v',
        'error',
        '-i',
        filePath,
        '-vf',
        `scale=${sampleW}:${sampleH}:flags=area`,
        '-f',
        'rawvideo',
        '-pix_fmt',
        'rgb24',
        'pipe:1',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );

    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => {
      stderr += d;
    });

    let leftover = Buffer.alloc(0);
    let frameIndex = 0;
    let minStdY = Infinity;
    let minMeanY = Infinity;
    let maxMeanY = -Infinity;
    const blankFrames = [];
    const boundarySamples = {};
    const targetBoundaryFrames = new Set([0, 1, 45, 179, 180, 186, 330, 479, 480, 486, 779, 780, 786, 1019, 1020, 1026, 1198, 1199]);

    const analyzeFrame = (buf, idx) => {
      let sumY = 0;
      let sumY2 = 0;
      let minY = 255;
      let maxY = 0;
      let nearBlack = 0;
      let nearWhite = 0;

      for (let i = 0; i < frameBytes; i += 3) {
        const r = buf[i];
        const g = buf[i + 1];
        const b = buf[i + 2];
        const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        sumY += y;
        sumY2 += y * y;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (y < 10) nearBlack += 1;
        if (y > 245) nearWhite += 1;
      }

      const meanY = sumY / pixelCount;
      const variance = Math.max(0, sumY2 / pixelCount - meanY * meanY);
      const stdY = Math.sqrt(variance);
      const nearBlackRatio = nearBlack / pixelCount;
      const nearWhiteRatio = nearWhite / pixelCount;

      if (stdY < minStdY) minStdY = stdY;
      if (meanY < minMeanY) minMeanY = meanY;
      if (meanY > maxMeanY) maxMeanY = meanY;

      const isUniformFlat = stdY < 2.0;
      const isUniformBlack = meanY < 6.0 && stdY < 5.0;
      const isUniformWhite = meanY > 249.0 && stdY < 5.0;

      if (isUniformFlat || isUniformBlack || isUniformWhite) {
        blankFrames.push({
          frame: idx,
          timeSec: Number((idx / fps).toFixed(3)),
          meanY: Number(meanY.toFixed(2)),
          stdY: Number(stdY.toFixed(2)),
          minY: Number(minY.toFixed(1)),
          maxY: Number(maxY.toFixed(1)),
          reason: isUniformBlack
            ? 'uniform-black'
            : isUniformWhite
              ? 'uniform-white'
              : 'uniform-flat',
        });
      }

      if (targetBoundaryFrames.has(idx)) {
        boundarySamples[`f${idx}`] = {
          timeSec: Number((idx / fps).toFixed(3)),
          meanY: Number(meanY.toFixed(2)),
          stdY: Number(stdY.toFixed(2)),
          nearBlackPct: Number((nearBlackRatio * 100).toFixed(1)),
          nearWhitePct: Number((nearWhiteRatio * 100).toFixed(1)),
        };
      }
    };

    child.stdout.on('data', (chunk) => {
      const combined = leftover.length > 0 ? Buffer.concat([leftover, chunk]) : chunk;
      let offset = 0;
      while (offset + frameBytes <= combined.length) {
        analyzeFrame(combined.subarray(offset, offset + frameBytes), frameIndex);
        frameIndex += 1;
        offset += frameBytes;
      }
      leftover = offset < combined.length ? Buffer.from(combined.subarray(offset)) : Buffer.alloc(0);
    });

    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        return reject(new Error(`ffmpeg blank-frame audit exited ${code}: ${stderr}`));
      }
      resolve({
        framesAnalyzed: frameIndex,
        blankFrameCount: blankFrames.length,
        blankFrames: blankFrames.slice(0, 20),
        minStdY: Number(minStdY.toFixed(2)),
        minMeanY: Number(minMeanY.toFixed(2)),
        maxMeanY: Number(maxMeanY.toFixed(2)),
        boundarySamples,
      });
    });
  });
}

async function verifySrtSidecar(srtPath) {
  const errors = [];
  if (!fs.existsSync(srtPath)) {
    return { ok: false, exists: false, sizeBytes: 0, cueCount: 0, sha256: null, errors: ['Missing .srt sidecar'] };
  }
  const stat = await fsp.stat(srtPath);
  const content = await fsp.readFile(srtPath, 'utf8');
  const sha256 = await computeSha256(srtPath);
  const cueMatches = content.match(/^\d{2}:\d{2}:\d{2},\d{3}\s+-->\s+\d{2}:\d{2}:\d{2},\d{3}/gm) ?? [];

  if (stat.size === 0 || content.trim().length === 0) {
    errors.push('SRT sidecar is empty');
  }
  if (cueMatches.length === 0) {
    errors.push('SRT sidecar contains zero valid timestamp cues');
  }

  return {
    ok: errors.length === 0,
    exists: true,
    sizeBytes: stat.size,
    cueCount: cueMatches.length,
    sha256,
    errors,
  };
}

function parseFrameRate(rateStr) {
  if (!rateStr || typeof rateStr !== 'string') return null;
  const [num, den] = rateStr.split('/').map(Number);
  if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) return null;
  return Number((num / den).toFixed(3));
}

async function verifyMp4Export(spec, rendersDir) {
  const filePath = path.join(rendersDir, spec.filename);
  const srtPath = path.join(rendersDir, spec.srtFilename);
  const failures = [];

  if (!fs.existsSync(filePath)) {
    return {
      id: spec.id,
      filename: spec.filename,
      ok: false,
      failures: [`Missing export file: ${filePath}`],
    };
  }

  const stat = await fsp.stat(filePath);
  const [probe, sha256, atoms, audio, srt] = await Promise.all([
    Promise.resolve().then(() => runFfprobeJson(filePath)),
    computeSha256(filePath),
    inspectMp4AtomOrder(filePath),
    measureAudioLevels(filePath),
    verifySrtSidecar(srtPath),
  ]);

  const streams = probe.streams ?? [];
  const format = probe.format ?? {};
  const videoStream = streams.find((s) => s.codec_type === 'video') ?? null;
  const audioStream = streams.find((s) => s.codec_type === 'audio') ?? null;
  const subtitleStream = streams.find((s) => s.codec_type === 'subtitle') ?? null;

  const durationSec = Number(format.duration ?? videoStream?.duration ?? NaN);
  const fps = parseFrameRate(videoStream?.avg_frame_rate ?? videoStream?.r_frame_rate) ?? 30;
  const blankAudit = await auditAllFramesForBlanks(filePath, spec.width, spec.height, fps);

  // 1. Video stream checks
  if (!videoStream) {
    failures.push('Missing video stream');
  } else {
    if (videoStream.width !== spec.width || videoStream.height !== spec.height) {
      failures.push(`Dimensions ${videoStream.width}x${videoStream.height} != expected ${spec.width}x${spec.height}`);
    }
    if (videoStream.codec_name !== 'h264') {
      failures.push(`Video codec '${videoStream.codec_name}' != 'h264'`);
    }
    if (videoStream.pix_fmt !== 'yuv420p') {
      failures.push(`Pixel format '${videoStream.pix_fmt}' != 'yuv420p'`);
    }
    if (Math.abs(fps - 30) > 0.1) {
      failures.push(`Frame rate ${fps} fps != expected 30 fps`);
    }
  }

  // 2. Duration check (35-45 s)
  if (!Number.isFinite(durationSec) || durationSec < MIN_DURATION_SEC || durationSec > MAX_DURATION_SEC) {
    failures.push(`Duration ${durationSec}s outside required [${MIN_DURATION_SEC}, ${MAX_DURATION_SEC}] s`);
  }

  // 3. Audio stream & non-silent RMS check
  if (!audioStream) {
    failures.push('Missing audio stream');
  } else {
    if (audioStream.codec_name !== 'aac') {
      failures.push(`Audio codec '${audioStream.codec_name}' != 'aac'`);
    }
    if (audioStream.channels !== 2) {
      failures.push(`Audio channels ${audioStream.channels} != 2 (stereo)`);
    }
    if (!audio.nonSilent) {
      failures.push(
        `Audio failed non-silent check (mean=${audio.meanVolumeDb} dB, max=${audio.maxVolumeDb} dB, rms=${audio.rmsLevelDb} dB)`,
      );
    }
  }

  // 4. +faststart check (moov before mdat)
  if (!atoms.faststart) {
    failures.push(`+faststart violated: moov@${atoms.moovOffset} is not before mdat@${atoms.mdatOffset}`);
  }

  // 5. File size check
  if (spec.maxBytes !== null && stat.size >= spec.maxBytes) {
    failures.push(`File size ${stat.size} bytes (${(stat.size / 1e6).toFixed(2)} MB) exceeds ${spec.maxBytes} bytes (25 MB)`);
  }

  // 6. Master soft subtitle stream (mov_text)
  if (spec.requireMovText) {
    if (!subtitleStream || subtitleStream.codec_name !== 'mov_text') {
      failures.push(`Master missing required mov_text subtitle stream (found: ${subtitleStream?.codec_name ?? 'none'})`);
    }
  }

  // 7. Container metadata tags (case-insensitive key lookup)
  const rawTags = format.tags ?? {};
  const normalizedTags = Object.fromEntries(
    Object.entries(rawTags).map(([k, v]) => [k.toLowerCase(), String(v ?? '').trim()]),
  );
  for (const tagName of spec.requiredTags) {
    if (!normalizedTags[tagName] || normalizedTags[tagName].length === 0) {
      failures.push(`Missing required container tag '${tagName}'`);
    }
  }

  // 8. Matching .srt sidecar
  if (!srt.ok) {
    failures.push(...srt.errors.map((e) => `SRT(${spec.srtFilename}): ${e}`));
  }

  // 9. Blank-frame audit
  if (blankAudit.framesAnalyzed === 0) {
    failures.push('Blank-frame audit decoded 0 frames');
  } else if (blankAudit.blankFrameCount > 0) {
    failures.push(
      `Detected ${blankAudit.blankFrameCount} blank/uniform frame(s): first at frame ${blankAudit.blankFrames[0].frame} (${blankAudit.blankFrames[0].timeSec}s, ${blankAudit.blankFrames[0].reason})`,
    );
  }

  return {
    id: spec.id,
    filename: spec.filename,
    ok: failures.length === 0,
    sizeBytes: stat.size,
    sizeMiB: Number((stat.size / (1024 * 1024)).toFixed(2)),
    sizeMB: Number((stat.size / 1_000_000).toFixed(2)),
    sha256,
    durationSec: Number(durationSec.toFixed(6)),
    bitRateBps: Number(format.bit_rate ?? 0),
    video: videoStream
      ? {
          codec: videoStream.codec_name,
          profile: videoStream.profile,
          width: videoStream.width,
          height: videoStream.height,
          pixFmt: videoStream.pix_fmt,
          fps,
          nbFrames: Number(videoStream.nb_frames ?? 0),
          bitRateBps: Number(videoStream.bit_rate ?? 0),
        }
      : null,
    audio: audioStream
      ? {
          codec: audioStream.codec_name,
          sampleRate: Number(audioStream.sample_rate ?? 0),
          channels: audioStream.channels,
          channelLayout: audioStream.channel_layout,
          bitRateBps: Number(audioStream.bit_rate ?? 0),
          ...audio,
        }
      : null,
    subtitle: subtitleStream
      ? {
          codec: subtitleStream.codec_name,
          language: subtitleStream.tags?.language ?? null,
          nbFrames: Number(subtitleStream.nb_frames ?? 0),
        }
      : null,
    tags: {
      title: normalizedTags.title ?? null,
      artist: normalizedTags.artist ?? null,
      date: normalizedTags.date ?? null,
      copyright: normalizedTags.copyright ?? null,
    },
    faststart: atoms,
    srt: {
      filename: spec.srtFilename,
      ...srt,
    },
    blankAudit,
    failures,
  };
}

async function verifyPoster(rendersDir) {
  const filePath = path.join(rendersDir, POSTER_SPEC.filename);
  const failures = [];

  if (!fs.existsSync(filePath)) {
    return {
      filename: POSTER_SPEC.filename,
      ok: false,
      failures: [`Missing poster PNG: ${filePath}`],
    };
  }

  const stat = await fsp.stat(filePath);
  const [probe, sha256] = await Promise.all([
    Promise.resolve().then(() => runFfprobeJson(filePath)),
    computeSha256(filePath),
  ]);

  const stream = (probe.streams ?? []).find((s) => s.codec_type === 'video') ?? null;
  if (!stream) {
    failures.push('Poster has no image stream');
  } else {
    if (stream.codec_name !== 'png') {
      failures.push(`Poster codec '${stream.codec_name}' != 'png'`);
    }
    if (stream.width !== POSTER_SPEC.width || stream.height !== POSTER_SPEC.height) {
      failures.push(
        `Poster dimensions ${stream.width}x${stream.height} != ${POSTER_SPEC.width}x${POSTER_SPEC.height}`,
      );
    }
  }
  if (stat.size < 10_000) {
    failures.push(`Poster PNG suspiciously small (${stat.size} bytes)`);
  }

  return {
    filename: POSTER_SPEC.filename,
    ok: failures.length === 0,
    sizeBytes: stat.size,
    sizeMiB: Number((stat.size / (1024 * 1024)).toFixed(2)),
    sha256,
    width: stream?.width ?? null,
    height: stream?.height ?? null,
    codec: stream?.codec_name ?? null,
    pixFmt: stream?.pix_fmt ?? null,
    failures,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const startedAt = new Date().toISOString();

  const exportResults = [];
  for (const spec of EXPECTED_EXPORTS) {
    exportResults.push(await verifyMp4Export(spec, opts.rendersDir));
  }
  const posterResult = await verifyPoster(opts.rendersDir);

  const allPassed =
    exportResults.every((r) => r.ok) && posterResult.ok;

  const report = {
    verifiedAt: startedAt,
    rendersDir: opts.rendersDir,
    verdict: allPassed ? 'PASS' : 'FAIL',
    exports: exportResults,
    poster: posterResult,
  };

  if (opts.jsonOut) {
    await fsp.mkdir(path.dirname(opts.jsonOut), { recursive: true });
    await fsp.writeFile(opts.jsonOut, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }

  // Human-readable console summary
  console.log('=== Domios Export QA Verification (docs/delivery-specs.md) ===');
  for (const r of exportResults) {
    const status = r.ok ? 'PASS' : 'FAIL';
    const dim = r.video ? `${r.video.width}x${r.video.height}@${r.video.fps}fps` : 'n/a';
    const codecs = r.video && r.audio ? `${r.video.codec}(${r.video.pixFmt})+${r.audio.codec}(${r.audio.channels}ch)` : 'n/a';
    const sub = r.subtitle ? `sub:${r.subtitle.codec}` : 'burned-in';
    const fast = r.faststart?.faststart ? `faststart(moov@${r.faststart.moovOffset}<mdat@${r.faststart.mdatOffset})` : 'NO-FASTSTART';
    const rms = r.audio ? `mean=${r.audio.meanVolumeDb}dB rms=${r.audio.rmsLevelDb}dB max=${r.audio.maxVolumeDb}dB` : 'n/a';
    const blanks = r.blankAudit ? `frames=${r.blankAudit.framesAnalyzed} blanks=${r.blankAudit.blankFrameCount} minStdY=${r.blankAudit.minStdY}` : 'n/a';
    console.log(
      `[${status}] ${r.filename} | ${dim} | ${r.durationSec}s | ${r.sizeMiB} MiB (${r.sizeMB} MB) | ${codecs} | ${sub} | ${fast} | ${rms} | ${blanks} | srt:${r.srt?.cueCount ?? 0} cues`,
    );
    if (!r.ok) {
      for (const f of r.failures) {
        console.error(`       ERROR: ${f}`);
      }
    }
  }
  console.log(
    `[${posterResult.ok ? 'PASS' : 'FAIL'}] ${posterResult.filename} | ${posterResult.width}x${posterResult.height} ${posterResult.codec} | ${posterResult.sizeMiB} MiB (${posterResult.sizeBytes} bytes)`,
  );
  if (!posterResult.ok) {
    for (const f of posterResult.failures) {
      console.error(`       ERROR: ${f}`);
    }
  }
  console.log(`\nOVERALL VERDICT: ${report.verdict}`);

  if (!allPassed) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('verify-exports fatal error:', err);
  process.exitCode = 1;
});
