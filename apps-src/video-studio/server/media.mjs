import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import {
  ChangeLogEntrySchema,
  HttpError,
  atomicWriteFile,
  atomicWriteJson,
  generateUlid,
  isPathInside,
  resolveContainedPath,
  sanitizeFilename,
} from './projects.mjs';
import { resolveAppLinkedMediaFile } from './audio-link.mjs';

// ============================================================================
// Child Process Registry (Prevents Orphaned FFmpeg / FFprobe Processes)
// ============================================================================

const activeChildren = new Set();

export function registerChildProcess(child) {
  activeChildren.add(child);
  const cleanup = () => activeChildren.delete(child);
  child.once('exit', cleanup);
  child.once('error', cleanup);
  return child;
}

export function killChildProcess(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill('SIGTERM');
  } catch {
    // ignore
  }
  const forceTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  }, 1500);
  if (typeof forceTimer.unref === 'function') forceTimer.unref();
}

export async function terminateAllChildProcesses() {
  const children = [...activeChildren];
  for (const child of children) {
    killChildProcess(child);
  }
  if (children.length === 0) return;
  await Promise.allSettled(
    children.map(
      (child) =>
        new Promise((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) return resolve();
          const t = setTimeout(resolve, 2500);
          if (typeof t.unref === 'function') t.unref();
          child.once('exit', () => {
            clearTimeout(t);
            resolve();
          });
        }),
    ),
  );
}

// ============================================================================
// FFmpeg / FFprobe Helpers
// ============================================================================

export function runCommandCapture(command, args, { cwd, signal, timeoutMs = 60_000, maxBuffer = 16 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const child = registerChildProcess(
      spawn(command, args, {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      }),
    );

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutLen = 0;
    let stderrLen = 0;
    let settled = false;

    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(result);
    };

    const onAbort = () => {
      killChildProcess(child);
      const abortErr = new Error(`${command} aborted`);
      abortErr.name = 'AbortError';
      finish(abortErr);
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const timeoutHandle =
      timeoutMs > 0
        ? setTimeout(() => {
            killChildProcess(child);
            finish(new Error(`${command} timed out after ${timeoutMs}ms`));
          }, timeoutMs)
        : null;
    if (timeoutHandle && typeof timeoutHandle.unref === 'function') {
      timeoutHandle.unref();
    }

    child.stdout.on('data', (chunk) => {
      if (stdoutLen < maxBuffer) {
        stdoutChunks.push(chunk);
        stdoutLen += chunk.length;
      }
    });

    child.stderr.on('data', (chunk) => {
      if (stderrLen < maxBuffer) {
        stderrChunks.push(chunk);
        stderrLen += chunk.length;
      }
    });

    child.once('error', (err) => finish(err));
    child.once('close', (exitCode) => {
      finish(null, {
        exitCode: exitCode ?? 1,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
  });
}

let cachedToolsPromise = null;

function parseFfmpegVersionLine(text) {
  const firstLine = String(text || '').split(/\r?\n/)[0] || '';
  const match = firstLine.match(/version\s+([0-9]+\.[0-9]+(?:\.[0-9]+)?)/i);
  return match ? match[1] : firstLine.trim() || null;
}

export async function detectFfmpegTools(forceRefresh = false) {
  if (!cachedToolsPromise || forceRefresh) {
    cachedToolsPromise = (async () => {
      const checkBin = async (bin) => {
        try {
          const res = await runCommandCapture(bin, ['-version'], { timeoutMs: 8000 });
          if (res.exitCode === 0) {
            return {
              available: true,
              version: parseFfmpegVersionLine(res.stdout.toString('utf8')),
            };
          }
          return { available: false, version: null };
        } catch {
          return { available: false, version: null };
        }
      };

      const [ffmpeg, ffprobe] = await Promise.all([checkBin('ffmpeg'), checkBin('ffprobe')]);
      return { ffmpeg, ffprobe };
    })();
  }
  return cachedToolsPromise;
}

function parseFrameRate(rawRate) {
  if (!rawRate || typeof rawRate !== 'string') return null;
  if (rawRate === '0/0') return null;
  const parts = rawRate.split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0 && num > 0) {
      return Number((num / den).toFixed(3));
    }
    return null;
  }
  const n = Number(rawRate);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export async function probeMediaFile(filePath, mediaId = '') {
  const res = await runCommandCapture(
    'ffprobe',
    ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
    { timeoutMs: 20_000 },
  );
  if (res.exitCode !== 0) {
    throw new HttpError(422, `ffprobe failed for ${path.basename(filePath)}: ${res.stderr}`, 'ffprobe_failed');
  }
  let raw;
  try {
    raw = JSON.parse(res.stdout.toString('utf8'));
  } catch (err) {
    throw new HttpError(500, 'Failed to parse ffprobe JSON output', 'ffprobe_parse_error', err.message);
  }

  const streams = Array.isArray(raw.streams) ? raw.streams : [];
  const format = raw.format || {};
  const videoStream = streams.find((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1) ?? streams.find((s) => s.codec_type === 'video');
  const audioStream = streams.find((s) => s.codec_type === 'audio');

  const rawDur = Number(format.duration ?? videoStream?.duration ?? audioStream?.duration);
  const durationSec = Number.isFinite(rawDur) && rawDur > 0 ? Number(rawDur.toFixed(4)) : null;

  const width = videoStream?.width ? Number(videoStream.width) : null;
  const height = videoStream?.height ? Number(videoStream.height) : null;
  const fps = videoStream ? parseFrameRate(videoStream.avg_frame_rate || videoStream.r_frame_rate) : null;
  const sampleRate = audioStream?.sample_rate ? Number(audioStream.sample_rate) : null;
  const channels = audioStream?.channels ? Number(audioStream.channels) : null;
  const bitRate = format.bit_rate ? Number(format.bit_rate) : null;

  return {
    mediaId,
    durationSec,
    width: Number.isInteger(width) && width > 0 ? width : null,
    height: Number.isInteger(height) && height > 0 ? height : null,
    fps,
    hasAudio: Boolean(audioStream),
    codecVideo: videoStream?.codec_name ?? null,
    codecAudio: audioStream?.codec_name ?? null,
    sampleRate: Number.isInteger(sampleRate) && sampleRate > 0 ? sampleRate : null,
    channels: Number.isInteger(channels) && channels > 0 ? channels : null,
    bitRate: Number.isFinite(bitRate) && bitRate >= 0 ? Math.round(bitRate) : null,
    raw,
  };
}

// ============================================================================
// MIME Types & HTTP 206 Range Streaming
// ============================================================================

const MIME_BY_EXT = new Map([
  ['.mp4', 'video/mp4'],
  ['.m4v', 'video/mp4'],
  ['.mov', 'video/quicktime'],
  ['.webm', 'video/webm'],
  ['.mkv', 'video/x-matroska'],
  ['.avi', 'video/x-msvideo'],
  ['.mp3', 'audio/mpeg'],
  ['.wav', 'audio/wav'],
  ['.aac', 'audio/aac'],
  ['.m4a', 'audio/mp4'],
  ['.ogg', 'audio/ogg'],
  ['.flac', 'audio/flac'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.svg', 'image/svg+xml'],
  ['.html', 'text/html; charset=utf-8'],
  ['.htm', 'text/html; charset=utf-8'],
  ['.js', 'application/javascript; charset=utf-8'],
  ['.mjs', 'application/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.srt', 'text/plain; charset=utf-8'],
  ['.vtt', 'text/vtt; charset=utf-8'],
  ['.glb', 'model/gltf-binary'],
  ['.gltf', 'model/gltf+json'],
  ['.wasm', 'application/wasm'],
]);

export function guessMimeType(filename, fallback = 'application/octet-stream') {
  const ext = path.extname(String(filename || '')).toLowerCase();
  return MIME_BY_EXT.get(ext) || fallback;
}

export function inferMediaKind(filename, mimeType = '') {
  const ext = path.extname(String(filename || '')).toLowerCase();
  if (ext === '.html' || ext === '.htm' || mimeType.startsWith('text/html')) return 'html_scene';
  if (['.mp4', '.mov', '.webm', '.mkv', '.avi', '.m4v'].includes(ext) || mimeType.startsWith('video/')) {
    return 'video';
  }
  if (['.mp3', '.wav', '.aac', '.m4a', '.ogg', '.flac'].includes(ext) || mimeType.startsWith('audio/')) {
    return 'audio';
  }
  if (['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg'].includes(ext) || mimeType.startsWith('image/')) {
    return 'image';
  }
  return 'video';
}

function parseByteRange(rangeHeader, fileSize) {
  if (!rangeHeader || !rangeHeader.startsWith('bytes=')) return null;
  const spec = rangeHeader.slice(6).split(',')[0].trim();
  const dashIdx = spec.indexOf('-');
  if (dashIdx < 0) return { invalid: true };

  const startStr = spec.slice(0, dashIdx).trim();
  const endStr = spec.slice(dashIdx + 1).trim();

  if (startStr === '' && endStr === '') return { invalid: true };

  let start;
  let end;

  if (startStr === '') {
    const suffixLen = Number(endStr);
    if (!Number.isInteger(suffixLen) || suffixLen <= 0) return { invalid: true };
    start = Math.max(0, fileSize - suffixLen);
    end = fileSize - 1;
  } else {
    start = Number(startStr);
    end = endStr === '' ? fileSize - 1 : Number(endStr);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || start >= fileSize) {
      return { invalid: true };
    }
    end = Math.min(end, fileSize - 1);
  }

  return { start, end, invalid: false };
}

export async function createRangeResponse(request, filePath, { contentType } = {}) {
  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new HttpError(404, 'File not found', 'file_not_found');
    }
    throw err;
  }
  if (!stat.isFile()) {
    throw new HttpError(404, 'Target path is not a file', 'not_a_file');
  }

  const fileSize = stat.size;
  const mime = contentType || guessMimeType(filePath);
  const rangeHeader = request.headers.get('range');
  const isHead = request.method === 'HEAD';

  const baseHeaders = {
    'Content-Type': mime,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
  };

  if (rangeHeader) {
    if (fileSize === 0) {
      return new Response(null, {
        status: 416,
        headers: {
          ...baseHeaders,
          'Content-Range': 'bytes */0',
        },
      });
    }

    const parsed = parseByteRange(rangeHeader, fileSize);
    if (!parsed || parsed.invalid) {
      return new Response(null, {
        status: 416,
        headers: {
          ...baseHeaders,
          'Content-Range': `bytes */${fileSize}`,
        },
      });
    }

    const { start, end } = parsed;
    const chunkSize = end - start + 1;
    const headers = {
      ...baseHeaders,
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Content-Length': String(chunkSize),
    };

    if (isHead) {
      return new Response(null, { status: 206, headers });
    }

    const nodeStream = fs.createReadStream(filePath, { start, end });
    const webStream = Readable.toWeb(nodeStream);
    return new Response(webStream, { status: 206, headers });
  }

  const headers = {
    ...baseHeaders,
    'Content-Length': String(fileSize),
  };

  if (isHead) {
    return new Response(null, { status: 200, headers });
  }

  const nodeStream = fs.createReadStream(filePath);
  const webStream = Readable.toWeb(nodeStream);
  return new Response(webStream, { status: 200, headers });
}

// ============================================================================
// Thumbnail & Waveform Generation
// ============================================================================

// Serialize thumbnail ffmpeg spawns so we NEVER run parallel thumbnail processes
let thumbnailQueueTail = Promise.resolve();

function enqueueThumbnailWork(fn) {
  const next = thumbnailQueueTail.then(fn, fn);
  thumbnailQueueTail = next.then(
    () => {},
    () => {},
  );
  return next;
}

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg']);

export function isImageFilename(filename, mimeType = '') {
  if (typeof mimeType === 'string' && mimeType.toLowerCase().startsWith('image/')) return true;
  const ext = path.extname(String(filename || '')).toLowerCase();
  return IMAGE_EXTS.has(ext);
}

export async function generateThumbnail(srcPath, outPath, { kind = 'video', durationSec = 0, sprite = false } = {}) {
  return enqueueThumbnailWork(async () => {
    await fsp.mkdir(path.dirname(outPath), { recursive: true });
    const args = ['-y', '-v', 'error', '-threads', '2'];
    const isImage = kind === 'image' || kind === 'reference' || (kind === 'generated' && isImageFilename(srcPath));

    if (isImage) {
      args.push('-i', srcPath, '-frames:v', '1', '-vf', 'scale=320:-2', '-q:v', '4', outPath);
    } else if (sprite) {
      const interval = Math.max(0.5, (durationSec || 8) / 8);
      args.push(
        '-i',
        srcPath,
        '-vf',
        `fps=1/${interval.toFixed(3)},scale=160:-2,tile=8x1`,
        '-frames:v',
        '1',
        '-q:v',
        '5',
        outPath,
      );
    } else {
      const seekSec = durationSec && durationSec > 0.5 ? Math.min(durationSec * 0.1, 2.0) : 0;
      if (seekSec > 0) {
        args.push('-ss', seekSec.toFixed(3));
      }
      args.push('-i', srcPath, '-frames:v', '1', '-vf', 'scale=320:-2', '-q:v', '4', outPath);
    }

    const res = await runCommandCapture('ffmpeg', args, { timeoutMs: 30_000 });
    if (res.exitCode !== 0) {
      // Fallback without -ss or tile for ultra-short videos
      const fallback = await runCommandCapture(
        'ffmpeg',
        ['-y', '-v', 'error', '-threads', '2', '-i', srcPath, '-frames:v', '1', '-vf', 'scale=320:-2', '-q:v', '4', outPath],
        { timeoutMs: 30_000 },
      );
      if (fallback.exitCode !== 0) {
        throw new HttpError(500, `Thumbnail generation failed: ${fallback.stderr || res.stderr}`, 'thumb_failed');
      }
    }
    return outPath;
  });
}

export async function generateWaveformPeaks(srcPath, outPath, { mediaId, durationSec = 0, peaksPerSec = 100 } = {}) {
  const sampleRate = 8000;
  const res = await runCommandCapture(
    'ffmpeg',
    ['-v', 'error', '-i', srcPath, '-vn', '-ac', '1', '-ar', String(sampleRate), '-f', 'f32le', 'pipe:1'],
    { timeoutMs: 45_000, maxBuffer: 64 * 1024 * 1024 },
  );

  if (res.exitCode !== 0) {
    const emptyPayload = {
      mediaId,
      peaksPerSec,
      durationSec: durationSec || 0,
      peaks: [],
    };
    await atomicWriteJson(outPath, emptyPayload);
    return emptyPayload;
  }

  const buf = res.stdout;
  const sampleCount = Math.floor(buf.byteLength / 4);
  const floats = new Float32Array(buf.buffer, buf.byteOffset, sampleCount);
  const samplesPerPeak = Math.max(1, Math.floor(sampleRate / peaksPerSec));
  const peaks = [];

  for (let i = 0; i < sampleCount; i += samplesPerPeak) {
    let maxAmp = 0;
    const end = Math.min(sampleCount, i + samplesPerPeak);
    for (let j = i; j < end; j++) {
      const a = Math.abs(floats[j]);
      if (a > maxAmp) maxAmp = a;
    }
    peaks.push(Number(Math.min(1, maxAmp).toFixed(4)));
  }

  const computedDur = durationSec > 0 ? durationSec : Number((sampleCount / sampleRate).toFixed(3));
  const payload = {
    mediaId,
    peaksPerSec,
    durationSec: computedDur,
    peaks,
  };
  await atomicWriteJson(outPath, payload);
  return payload;
}

// ============================================================================
// High-Level Media Service Operations
// ============================================================================

async function copyDirectoryRecursive(srcDir, destDir, forbiddenRoot = destDir) {
  await fsp.mkdir(destDir, { recursive: true });
  const entries = await fsp.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcChild = path.join(srcDir, entry.name);
    const destChild = path.join(destDir, entry.name);
    if (isPathInside(srcChild, forbiddenRoot) || isPathInside(forbiddenRoot, srcChild)) {
      continue;
    }
    if (entry.isDirectory()) {
      await copyDirectoryRecursive(srcChild, destChild, forbiddenRoot);
    } else if (entry.isFile()) {
      await fsp.copyFile(srcChild, destChild);
    }
  }
}

// ============================================================================
// Unified Owner & Agent File Import Validation & SHA-256 Deduplication
// ============================================================================

export const DEFAULT_MAX_IMPORT_BYTES = 500 * 1024 * 1024; // 500 MB

const ALLOWED_VIDEO_EXTS = new Set(['.mp4', '.m4v', '.mov', '.webm', '.mkv', '.avi']);
const ALLOWED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg']);
const ALLOWED_AUDIO_EXTS = new Set(['.mp3', '.wav', '.aac', '.m4a', '.ogg', '.flac']);
const ALLOWED_MEDIA_EXTS = new Set([
  ...ALLOWED_VIDEO_EXTS,
  ...ALLOWED_IMAGE_EXTS,
  ...ALLOWED_AUDIO_EXTS,
]);

export function resolveMaxImportBytes(override = undefined) {
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) {
    return override;
  }
  const envVal = Number(process.env.VIDEO_STUDIO_MAX_IMPORT_BYTES);
  if (Number.isFinite(envVal) && envVal > 0) {
    return envVal;
  }
  return DEFAULT_MAX_IMPORT_BYTES;
}

export function validateImportCandidate({ filename, mimeType = '', sizeBytes = 0, maxImportBytes = undefined }) {
  const safeName = path.basename(String(filename || 'file'));
  const ext = path.extname(safeName).toLowerCase();
  const normMime = String(mimeType || '').split(';')[0].trim().toLowerCase();
  const limitBytes = resolveMaxImportBytes(maxImportBytes);

  const isAllowedExt = ALLOWED_MEDIA_EXTS.has(ext);
  const isAllowedMime =
    normMime.startsWith('video/') ||
    normMime.startsWith('image/') ||
    normMime.startsWith('audio/');

  // Reject if extension is present and unsupported, OR if neither extension nor MIME is supported media
  if ((ext && !isAllowedExt) || (!isAllowedExt && !isAllowedMime)) {
    throw new HttpError(
      415,
      `File '${safeName}' is not a supported video, image, or audio media type.`,
      'unsupported_media_type',
      { filename: safeName, ext, mimeType: normMime || null },
    );
  }

  if (sizeBytes > limitBytes) {
    const limitMb = Math.max(0.01, Number((limitBytes / (1024 * 1024)).toFixed(2)));
    throw new HttpError(
      413,
      `File '${safeName}' exceeds the maximum import size of ${limitMb} MB.`,
      'file_too_large',
      { filename: safeName, sizeBytes, maxImportBytes: limitBytes },
    );
  }
}

export function computeBufferSha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

export async function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function findExistingAssetBySha256(projectStore, slug, sha256) {
  if (!sha256) return null;
  const project = await projectStore.getProject(slug);
  const direct = (project.mediaBin || []).find((a) => a.sha256 === sha256);
  if (direct) return direct;
  return null;
}

export async function finalizeImportedAsset({
  projectStore,
  sseHub,
  slug,
  relPath,
  originalName,
  kindHint,
  mimeTypeHint,
  sha256: precomputedSha256 = undefined,
  actor = { kind: 'agent' },
}) {
  const projectDir = await projectStore.getProjectDir(slug);
  const absPath = await resolveContainedPath(projectDir, relPath);
  const stat = await fsp.stat(absPath);
  const sha256 = precomputedSha256 || (await computeFileSha256(absPath));
  const guessedMime = guessMimeType(originalName);
  const mimeType =
    mimeTypeHint && mimeTypeHint !== 'application/octet-stream' ? mimeTypeHint : guessedMime;
  const kind = kindHint || inferMediaKind(originalName, mimeType);
  const mediaId = `med_${crypto.randomBytes(6).toString('hex')}`;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const asset = {
    id: mediaId,
    kind,
    name: originalName,
    relPath: relPath.replace(/\\/g, '/'),
    mimeType,
    sizeBytes: stat.size,
    sha256,
    addedAt: nowIso,
  };

  if (kind === 'video' || kind === 'audio' || kind === 'image' || kind === 'generated') {
    try {
      const probed = await probeMediaFile(absPath, mediaId);
      if (probed.durationSec) asset.durationSec = probed.durationSec;
      if (probed.width) asset.width = probed.width;
      if (probed.height) asset.height = probed.height;
      if (probed.fps && kind === 'video') asset.fps = probed.fps;
      if (kind === 'video' || kind === 'audio') asset.hasAudio = probed.hasAudio;
      if (probed.codecVideo && (kind === 'video' || kind === 'image' || kind === 'generated')) {
        asset.codecVideo = probed.codecVideo;
      }
      if (probed.codecAudio && (kind === 'video' || kind === 'audio')) {
        asset.codecAudio = probed.codecAudio;
      }
      if (probed.sampleRate) asset.sampleRate = probed.sampleRate;
      if (probed.channels) asset.channels = probed.channels;
    } catch {
      // Allow non-ffprobe assets gracefully
    }
  }

  if (kind === 'video' || kind === 'image' || kind === 'generated' || (kind === 'reference' && isImageFilename(originalName, mimeType))) {
    const thumbRel = `thumbs/${mediaId}.jpg`;
    const thumbAbs = await resolveContainedPath(projectDir, thumbRel);
    try {
      await generateThumbnail(absPath, thumbAbs, { kind, durationSec: asset.durationSec ?? 0 });
      asset.thumbRelPath = thumbRel;
    } catch {
      // Thumbnail can be retried on demand
    }
  }

  if (kind === 'audio' || (kind === 'video' && asset.hasAudio)) {
    const waveRel = `waveforms/${mediaId}.peaks.json`;
    const waveAbs = await resolveContainedPath(projectDir, waveRel);
    try {
      await generateWaveformPeaks(absPath, waveAbs, {
        mediaId,
        durationSec: asset.durationSec ?? 0,
      });
      asset.waveformRelPath = waveRel;
    } catch {
      // Waveform can be retried on demand
    }
  }

  let entry = null;
  let duplicateAsset = null;
  await projectStore.mutateProject(slug, (draft, current) => {
    const existing = (draft.mediaBin || []).find((a) => a.sha256 === sha256);
    if (existing) {
      duplicateAsset = existing;
      return;
    }
    draft.mediaBin.push(asset);
    entry = ChangeLogEntrySchema.parse({
      id: `chg_${generateUlid(nowMs)}`,
      revision: current.metadata.revision + 1,
      at: nowIso,
      actor: actor || { kind: 'agent' },
      ops: [{ op: 'media_import', mediaId: asset.id, filename: originalName, sha256 }],
      inverseOps: [],
      changedClipIds: [],
      summary: `Added ${originalName} to Library`,
    });
    draft.changeLog = [...(draft.changeLog || []), entry].slice(-200);
  });

  if (duplicateAsset) {
    // Clean up redundant copied file when concurrent duplicate occurred
    await fsp.rm(absPath, { force: true }).catch(() => {});
    return {
      ok: true,
      duplicate: true,
      message: 'Already in Library',
      existingAsset: duplicateAsset,
      asset: duplicateAsset,
    };
  }

  sseHub.broadcast({
    type: 'media_ready',
    projectSlug: slug,
    asset,
  });
  sseHub.broadcast({
    type: 'media_imported',
    projectSlug: slug,
    asset,
    actor: actor || { kind: 'agent' },
    duplicate: false,
    ...(entry ? { entry } : {}),
  });

  return {
    ok: true,
    duplicate: false,
    asset,
    ...(entry ? { entry } : {}),
  };
}

export async function saveUploadedMedia({
  projectStore,
  sseHub,
  slug,
  buffer,
  filename,
  contentType,
  kindHint,
  actor = { kind: 'owner' },
  maxImportBytes = undefined,
}) {
  const safeName = sanitizeFilename(filename, 'upload.bin');
  validateImportCandidate({
    filename: safeName,
    mimeType: contentType,
    sizeBytes: buffer?.byteLength ?? 0,
    maxImportBytes,
  });

  const sha256 = computeBufferSha256(buffer);
  const existing = await findExistingAssetBySha256(projectStore, slug, sha256);
  if (existing) {
    return {
      ok: true,
      duplicate: true,
      message: 'Already in Library',
      existingAsset: existing,
      asset: existing,
    };
  }

  await projectStore.ensureProjectDirs(slug);
  const projectDir = await projectStore.getProjectDir(slug);
  const uniquePrefix = crypto.randomBytes(4).toString('hex');
  const storedName = `${uniquePrefix}-${safeName}`;
  const relPath = `media/${storedName}`;
  const destPath = await resolveContainedPath(projectDir, relPath);

  await atomicWriteFile(destPath, buffer);
  return finalizeImportedAsset({
    projectStore,
    sseHub,
    slug,
    relPath,
    originalName: safeName,
    kindHint,
    mimeTypeHint: contentType,
    sha256,
    actor,
  });
}

export async function importWorkspaceMedia({
  projectStore,
  sseHub,
  slug,
  sourcePath,
  name,
  kindHint,
  actor = { kind: 'agent' },
  maxImportBytes = undefined,
  strictRelativeOnly = false,
}) {
  if (typeof sourcePath !== 'string' || sourcePath.trim().length === 0) {
    throw new HttpError(400, 'sourcePath is required', 'validation_error');
  }
  if (sourcePath.includes('\0')) {
    throw new HttpError(403, 'Null byte in sourcePath', 'path_traversal');
  }

  // Strictly contain sourcePath inside workspaceDir
  const workspaceDir = projectStore.workspaceDir;
  let resolvedSource;
  if (strictRelativeOnly) {
    // Host inbox paths must be strictly workspace-relative (reject absolute, drive letters, .., symlink escapes)
    resolvedSource = await resolveContainedPath(workspaceDir, sourcePath);
  } else if (path.isAbsolute(sourcePath)) {
    if (!isPathInside(workspaceDir, sourcePath)) {
      throw new HttpError(403, 'sourcePath escapes workspace root', 'path_traversal');
    }
    const relFromWorkspace = path.relative(workspaceDir, sourcePath);
    resolvedSource = await resolveContainedPath(workspaceDir, relFromWorkspace);
  } else {
    resolvedSource = await resolveContainedPath(workspaceDir, sourcePath);
  }

  let stat;
  try {
    stat = await fsp.stat(resolvedSource);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new HttpError(404, `Source path not found: ${sourcePath}`, 'source_not_found');
    }
    throw err;
  }

  await projectStore.ensureProjectDirs(slug);
  const projectDir = await projectStore.getProjectDir(slug);

  // Check if importing an HTML/WebGL scene bundle (file *.html or dir with index.html)
  const isHtmlSceneFile = !strictRelativeOnly && stat.isFile() && /\.html?$/i.test(resolvedSource);
  let isHtmlSceneDir = false;
  if (!strictRelativeOnly && stat.isDirectory()) {
    try {
      const idxStat = await fsp.stat(path.join(resolvedSource, 'index.html'));
      isHtmlSceneDir = idxStat.isFile();
    } catch {
      isHtmlSceneDir = false;
    }
  }

  if (isHtmlSceneFile || isHtmlSceneDir) {
    const srcSceneDir = isHtmlSceneDir ? resolvedSource : path.dirname(resolvedSource);
    const entryFile = isHtmlSceneDir ? 'index.html' : path.basename(resolvedSource);
    const rawSceneId = path.basename(srcSceneDir).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z0-9]+/, '') || `scene-${crypto.randomBytes(3).toString('hex')}`;
    const sceneId = rawSceneId.slice(0, 64);
    const destSceneDir = await resolveContainedPath(projectDir, 'scenes', sceneId);
    // H9: Never recursively copy workspaceDir or an ancestor of destSceneDir into itself!
    const wouldRecurse =
      isPathInside(srcSceneDir, destSceneDir) ||
      isPathInside(srcSceneDir, projectDir) ||
      path.resolve(srcSceneDir) === path.resolve(workspaceDir);
    if (wouldRecurse) {
      if (!isHtmlSceneFile) {
        throw new HttpError(
          400,
          'Cannot import workspace or project root directory recursively as an HTML scene',
          'invalid_scene_source',
        );
      }
      await fsp.mkdir(destSceneDir, { recursive: true });
      await fsp.copyFile(resolvedSource, path.join(destSceneDir, entryFile));
    } else {
      await copyDirectoryRecursive(srcSceneDir, destSceneDir);
    }

    const relPath = `scenes/${sceneId}/${entryFile}`;
    const nowIso = new Date().toISOString();
    const asset = {
      id: `scene_${sceneId}`,
      kind: 'html_scene',
      name: name || sceneId,
      relPath,
      mimeType: 'text/html',
      durationSec: 5,
      fps: 30,
      sceneId,
      sceneKind: 'html-scene',
      supportsAspectRatios: ['16:9', '9:16'],
      supportsThemes: ['dark', 'light'],
      addedAt: nowIso,
    };

    await projectStore.mutateProject(slug, (draft) => {
      const idx = draft.mediaBin.findIndex((a) => a.id === asset.id || a.sceneId === sceneId);
      if (idx >= 0) draft.mediaBin[idx] = asset;
      else draft.mediaBin.push(asset);
    });

    sseHub.broadcast({ type: 'scene_registered', projectSlug: slug, asset });
    sseHub.broadcast({ type: 'media_ready', projectSlug: slug, asset });
    return { ok: true, duplicate: false, asset };
  }

  if (!stat.isFile()) {
    throw new HttpError(400, 'sourcePath must be a media file or HTML scene directory', 'invalid_source');
  }

  const originalName = sanitizeFilename(name || path.basename(resolvedSource));
  validateImportCandidate({
    filename: originalName,
    mimeType: guessMimeType(resolvedSource),
    sizeBytes: stat.size,
    maxImportBytes,
  });

  const sha256 = await computeFileSha256(resolvedSource);
  const existing = await findExistingAssetBySha256(projectStore, slug, sha256);
  if (existing) {
    return {
      ok: true,
      duplicate: true,
      message: 'Already in Library',
      existingAsset: existing,
      asset: existing,
    };
  }

  const storedName = `${crypto.randomBytes(4).toString('hex')}-${originalName}`;
  const relPath = `media/${storedName}`;
  const destPath = await resolveContainedPath(projectDir, relPath);
  await fsp.copyFile(resolvedSource, destPath);

  return finalizeImportedAsset({
    projectStore,
    sseHub,
    slug,
    relPath,
    originalName,
    kindHint,
    sha256,
    actor,
  });
}

export async function importInboxMedia({
  projectStore,
  sseHub,
  slug,
  paths = [],
  actor = { kind: 'owner' },
  kindHint = undefined,
  maxImportBytes = undefined,
}) {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new HttpError(400, 'import-inbox requires a non-empty paths array.', 'validation_error');
  }
  const results = [];
  const imported = [];
  const duplicates = [];
  const refused = [];

  for (const relPath of paths) {
    if (typeof relPath !== 'string' || !relPath.trim()) {
      throw new HttpError(400, 'Inbox path entries must be non-empty relative strings.', 'validation_error');
    }
    // Security containment check happens immediately and rejects the request on traversal/escape (403)
    await resolveContainedPath(projectStore.workspaceDir, relPath);
  }

  for (const relPath of paths) {
    try {
      const res = await importWorkspaceMedia({
        projectStore,
        sseHub,
        slug,
        sourcePath: relPath,
        kindHint,
        actor,
        maxImportBytes,
        strictRelativeOnly: true,
      });
      results.push({ path: relPath, ...res });
      if (res.duplicate) {
        duplicates.push(res.asset);
      } else {
        imported.push(res.asset);
      }
    } catch (err) {
      if (err instanceof HttpError && err.status === 403) {
        throw err;
      }
      refused.push({
        path: relPath,
        status: err instanceof HttpError ? err.status : 400,
        code: err instanceof HttpError ? err.code : 'import_failed',
        error: err?.message || 'File import failed.',
      });
      results.push({
        path: relPath,
        ok: false,
        status: err instanceof HttpError ? err.status : 400,
        code: err instanceof HttpError ? err.code : 'import_failed',
        error: err?.message || 'File import failed.',
      });
    }
  }

  // If single file was passed and refused (e.g. 415 or 413), throw the exact HttpError so HTTP status matches!
  if (paths.length === 1 && refused.length === 1) {
    const r = refused[0];
    throw new HttpError(r.status, r.error, r.code, { path: r.path });
  }

  const assets = [...imported, ...duplicates];
  return {
    ok: refused.length === 0,
    imported,
    duplicates,
    refused,
    results,
    assets,
    ...(paths.length === 1 && results[0]?.duplicate
      ? {
          duplicate: true,
          message: 'Already in Library',
          existingAsset: results[0].existingAsset,
          asset: results[0].asset,
        }
      : paths.length === 1 && results[0]?.asset
        ? { duplicate: false, asset: results[0].asset }
        : {}),
  };
}

export async function resolveMediaAssetFile(projectStore, slug, mediaId) {
  const project = await projectStore.getProject(slug);
  const asset = project.mediaBin.find((a) => a.id === mediaId);
  if (!asset) {
    throw new HttpError(404, `Media asset '${mediaId}' not found`, 'media_not_found');
  }
  const projectDir = await projectStore.getProjectDir(slug);
  const absPath = await resolveContainedPath(projectDir, asset.relPath);
  try {
    await fsp.access(absPath);
    return { project, asset, absPath, projectDir };
  } catch {
    // Fallback: allow workspace-relative scene paths like film/scenes/<id>/index.html
    const workspacePath = await resolveContainedPath(projectStore.workspaceDir, asset.relPath);
    try {
      await fsp.access(workspacePath);
      return { project, asset, absPath: workspacePath, projectDir };
    } catch {
      // Fallback: resolve app-linked / reference-library media (e.g. Audio Studio renders)
      if (projectStore.configStore && typeof projectStore.configStore.getConfig === 'function') {
        const cfg = await projectStore.configStore.getConfig().catch(() => ({ libraries: [] }));
        const linkedAbs = await resolveAppLinkedMediaFile({
          project,
          asset,
          libraries: cfg?.libraries || [],
          workspaceDir: projectStore.workspaceDir,
        }).catch(() => null);
        if (linkedAbs) {
          return { project, asset, absPath: linkedAbs, projectDir };
        }
      }
      throw new HttpError(404, `Media file missing on disk for '${mediaId}'`, 'file_not_found');
    }
  }
}

export async function resolveSceneAssetFile(projectStore, slug, sceneId, assetSubPath) {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(sceneId)) {
    throw new HttpError(400, 'Invalid sceneId', 'invalid_scene_id');
  }
  const relSub = assetSubPath && assetSubPath.length > 0 ? assetSubPath : 'index.html';
  const projectDir = await projectStore.getProjectDir(slug);

  // 1. Check projects/<slug>/scenes/<sceneId>/<relSub>
  const projectScenePath = await resolveContainedPath(projectDir, 'scenes', sceneId, relSub);
  try {
    const st = await fsp.stat(projectScenePath);
    if (st.isFile()) return projectScenePath;
  } catch {
    // try workspace fallback
  }

  // 2. Check registered scene asset in project.mediaBin pointing to workspace (e.g., film/scenes/<id>/index.html)
  const project = await projectStore.getProject(slug);
  const sceneAsset = project.mediaBin.find((a) => a.kind === 'html_scene' && a.sceneId === sceneId);
  if (sceneAsset) {
    const entryAbs = await resolveContainedPath(projectStore.workspaceDir, sceneAsset.relPath);
    const sceneBaseDir = path.dirname(entryAbs);
    const target = await resolveContainedPath(sceneBaseDir, relSub);
    try {
      const st = await fsp.stat(target);
      if (st.isFile()) return target;
    } catch {
      // fall through
    }
  }

  // 3. Check workspace film/scenes/<sceneId>/<relSub>
  const filmScenePath = await resolveContainedPath(projectStore.workspaceDir, 'film', 'scenes', sceneId, relSub);
  try {
    const st = await fsp.stat(filmScenePath);
    if (st.isFile()) return filmScenePath;
  } catch {
    // not found
  }

  throw new HttpError(404, `Scene asset '${sceneId}/${relSub}' not found`, 'scene_asset_not_found');
}
