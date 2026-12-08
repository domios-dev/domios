import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  AppLinkSchema,
  ChangeLogEntrySchema,
  HttpError,
  MediaAssetSchema,
  MusicLockSchema,
  atomicWriteJson,
  generateUlid,
  resolveContainedPath,
} from './projects.mjs';

// ============================================================================
// Audio Studio App-Link Contract Reader & Non-Destructive Relinker
// ============================================================================

export const MUSIC_LOCK_DURATION_EPSILON_SEC = 0.05;

export const AudioRenderStemEntrySchema = z.object({
  name: z.string().min(1),
  lane: z.string().min(1).optional(),
  path: z.string().min(1).nullable().optional(),
  silent: z.boolean().optional(),
});

export const AudioRenderLatestSchema = z.object({
  schema: z.string().min(1).optional(),
  project: z.string().min(1).optional(),
  revision: z.number().int().nonnegative(),
  title: z.string().min(1).optional(),
  path: z.string().min(1).optional(),
  durationSec: z.number().nonnegative(),
  sampleRate: z.number().positive(),
  bitDepth: z.number().positive().optional(),
  loudnessLufs: z.number().finite().optional(),
  peakDbfs: z.number().finite().optional(),
  prePeakDbfs: z.number().finite().optional(),
  stemsPoint: z.string().min(1).optional(),
  renderedAt: z.string().optional(),
  sha256: z.string().optional(),
  stems: z.array(z.union([AudioRenderStemEntrySchema, z.string().min(1)])).optional(),
});

export function normalizeAudioRenderStems(rawStems) {
  if (!Array.isArray(rawStems)) return [];
  return rawStems.map((entry) => {
    if (typeof entry === 'string') {
      return { name: entry };
    }
    return {
      name: entry.name,
      ...(entry.lane ? { lane: entry.lane } : {}),
      ...(entry.path ? { path: entry.path } : {}),
      ...(entry.silent === true ? { silent: true } : {}),
    };
  });
}

const SAFE_SEGMENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

function assertSafeContractSegment(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new HttpError(400, `Invalid ${label}: must be a non-empty string`, 'invalid_audio_link');
  }
  if (
    value.includes('\0') ||
    value.includes('..') ||
    value.includes('/') ||
    value.includes('\\') ||
    value.includes(':') ||
    value.startsWith('.')
  ) {
    throw new HttpError(
      403,
      `Invalid ${label} '${value}': path traversal or path separators are forbidden`,
      'path_traversal',
    );
  }
  if (!SAFE_SEGMENT_RE.test(value)) {
    throw new HttpError(
      400,
      `Invalid ${label} '${value}': only alphanumeric characters, '.', '_' and '-' are allowed`,
      'invalid_audio_link',
    );
  }
  return value;
}

export function validateAudioProjectId(project) {
  return assertSafeContractSegment(project, 'audio project id');
}

export function parseAudioTarget(rawTarget = 'mix') {
  const targetStr = rawTarget === undefined || rawTarget === null || rawTarget === '' ? 'mix' : String(rawTarget);
  if (targetStr === 'mix') {
    return { target: 'mix', kind: 'mix', stemName: null };
  }
  if (targetStr.startsWith('stem:')) {
    const rawStem = targetStr.slice('stem:'.length);
    if (!rawStem) {
      throw new HttpError(
        400,
        "Invalid audio target 'stem:': stem name must be non-empty",
        'invalid_audio_target',
      );
    }
    const stemName = assertSafeContractSegment(rawStem, 'audio stem name');
    return { target: `stem:${stemName}`, kind: 'stem', stemName };
  }
  if (
    targetStr.includes('..') ||
    targetStr.includes('/') ||
    targetStr.includes('\\') ||
    targetStr.includes('\0')
  ) {
    throw new HttpError(
      403,
      `Invalid audio target '${targetStr}': path traversal is forbidden`,
      'path_traversal',
    );
  }
  throw new HttpError(
    400,
    `Invalid audio target '${targetStr}'; expected 'mix' or 'stem:<name>'`,
    'invalid_audio_target',
  );
}

async function resolveLibraryEntryRoot(lib, workspaceDir) {
  if (!lib || typeof lib.root !== 'string' || !lib.root.trim()) {
    throw new HttpError(400, 'Configured library root is missing a valid root path', 'invalid_library_root');
  }
  if (path.isAbsolute(lib.root)) {
    return path.resolve(lib.root);
  }
  return resolveContainedPath(workspaceDir, lib.root);
}

async function computeFileDigestAndSize(absPath) {
  const [stat, buf] = await Promise.all([fsp.stat(absPath), fsp.readFile(absPath)]);
  if (!stat.isFile()) {
    throw new HttpError(404, 'Linked audio target is not a file', 'audio_link_file_not_found');
  }
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  return { sizeBytes: stat.size, sha256 };
}

/**
 * Resolves the configured Library root (or workspace root fallback) containing
 * `renders/<project>/latest.json`, strictly using resolveContainedPath.
 */
export async function resolveAudioLibraryRoot({
  project,
  libraryRootId = undefined,
  libraries = [],
  workspaceDir,
}) {
  const safeProject = validateAudioProjectId(project);
  const configuredLibraries = Array.isArray(libraries) ? libraries : [];

  if (libraryRootId) {
    const lib = configuredLibraries.find((entry) => entry?.id === libraryRootId);
    if (!lib) {
      throw new HttpError(
        404,
        `Configured library root '${libraryRootId}' not found`,
        'library_root_not_found',
      );
    }
    const rootDir = await resolveLibraryEntryRoot(lib, workspaceDir);
    const latestAbsPath = await resolveContainedPath(rootDir, 'renders', safeProject, 'latest.json');
    return {
      rootDir,
      libraryRootId: lib.id,
      libraryName: lib.name || lib.id,
      latestAbsPath,
    };
  }

  for (const lib of configuredLibraries) {
    try {
      const rootDir = await resolveLibraryEntryRoot(lib, workspaceDir);
      const latestAbsPath = await resolveContainedPath(rootDir, 'renders', safeProject, 'latest.json');
      const st = await fsp.stat(latestAbsPath);
      if (st.isFile()) {
        return {
          rootDir,
          libraryRootId: lib.id,
          libraryName: lib.name || lib.id,
          latestAbsPath,
        };
      }
    } catch (err) {
      if (err instanceof HttpError && err.status === 403) throw err;
    }
  }

  const wsRoot = path.resolve(workspaceDir);
  const wsLatestAbsPath = await resolveContainedPath(wsRoot, 'renders', safeProject, 'latest.json');
  try {
    const st = await fsp.stat(wsLatestAbsPath);
    if (st.isFile()) {
      return {
        rootDir: wsRoot,
        libraryRootId: undefined,
        libraryName: 'workspace',
        latestAbsPath: wsLatestAbsPath,
      };
    }
  } catch (err) {
    if (err instanceof HttpError && err.status === 403) throw err;
  }

  throw new HttpError(
    404,
    `Audio render contract 'renders/${safeProject}/latest.json' not found in configured libraries or workspace`,
    'audio_link_not_found',
  );
}

/**
 * Reads and validates `renders/<project>/latest.json` strictly through
 * configured Library roots or workspace root.
 */
export async function readAudioLinkLatest({
  project,
  target = 'mix',
  libraryRootId = undefined,
  libraries = [],
  workspaceDir,
}) {
  const safeProject = validateAudioProjectId(project);
  const parsedTarget = parseAudioTarget(target);
  const resolvedRoot = await resolveAudioLibraryRoot({
    project: safeProject,
    libraryRootId,
    libraries,
    workspaceDir,
  });

  let rawText;
  try {
    rawText = await fsp.readFile(resolvedRoot.latestAbsPath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new HttpError(
        404,
        `Audio render contract 'renders/${safeProject}/latest.json' not found in library '${resolvedRoot.libraryName}'`,
        'audio_link_not_found',
      );
    }
    throw err;
  }

  let parsedJson;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (err) {
    throw new HttpError(
      400,
      `Malformed JSON in 'renders/${safeProject}/latest.json': ${err.message}`,
      'invalid_audio_contract',
    );
  }

  const validated = AudioRenderLatestSchema.safeParse(parsedJson);
  if (!validated.success) {
    throw new HttpError(
      400,
      `Invalid schema in 'renders/${safeProject}/latest.json'`,
      'invalid_audio_contract',
      validated.error.flatten(),
    );
  }

  const normalizedStems = normalizeAudioRenderStems(validated.data.stems);
  const normalizedLatest = {
    ...validated.data,
    ...(validated.data.stems !== undefined ? { stems: normalizedStems } : {}),
  };

  return {
    rootDir: resolvedRoot.rootDir,
    libraryRootId: resolvedRoot.libraryRootId,
    libraryName: resolvedRoot.libraryName,
    project: safeProject,
    target: parsedTarget.target,
    parsedTarget,
    latest: normalizedLatest,
    stems: normalizedStems,
    revision: validated.data.revision,
  };
}

/**
 * Resolves the target WAV file for a specific revision strictly inside `rootDir`.
 */
export async function resolveAudioLinkTargetFile({
  rootDir,
  project,
  target = 'mix',
  revision,
  latest = null,
}) {
  const safeProject = validateAudioProjectId(project);
  const parsedTarget = parseAudioTarget(target);
  if (!Number.isInteger(revision) || revision < 0) {
    throw new HttpError(400, `Invalid audio revision '${revision}'`, 'invalid_audio_contract');
  }
  const revSeg = String(revision);

  // Allow aus.render/1 object stem paths (e.g. "grieg-demo/180/stems/bass.wav") or mix path
  // strictly contained under `<rootDir>/renders/`.
  let relSegments =
    parsedTarget.kind === 'mix'
      ? ['renders', safeProject, revSeg, 'mix.wav']
      : ['renders', safeProject, revSeg, 'stems', `${parsedTarget.stemName}.wav`];

  if (latest && latest.revision === revision) {
    let declaredPath = null;
    if (parsedTarget.kind === 'mix' && typeof latest.path === 'string' && latest.path.trim()) {
      declaredPath = latest.path.trim();
    } else if (parsedTarget.kind === 'stem' && Array.isArray(latest.stems)) {
      const matched = latest.stems.find(
        (s) => s && typeof s === 'object' && s.name === parsedTarget.stemName,
      );
      if (matched?.silent === true) {
        throw new HttpError(
          409,
          `Audio stem '${parsedTarget.stemName}' is silent in rev ${revision} (no WAV file written)`,
          'audio_stem_silent',
        );
      }
      if (typeof matched?.path === 'string' && matched.path.trim()) {
        declaredPath = matched.path.trim();
      }
    }
    if (declaredPath) {
      const cleaned = declaredPath.replace(/\\/g, '/').replace(/^\/+/, '');
      const parts = cleaned.split('/').filter(Boolean);
      const hasTraversal = parts.some((p) => p === '..' || p === '.' || p.includes('\0') || p.includes(':'));
      if (!hasTraversal && parts.length > 0) {
        relSegments = parts[0] === 'renders' ? parts : ['renders', ...parts];
      }
    }
  }

  const relPath = relSegments.join('/');
  const absPath = await resolveContainedPath(rootDir, ...relSegments);

  let sizeBytes;
  let sha256;
  try {
    ({ sizeBytes, sha256 } = await computeFileDigestAndSize(absPath));
  } catch (err) {
    if (err instanceof HttpError) throw err;
    if (err?.code === 'ENOENT') {
      if (parsedTarget.kind === 'stem') {
        throw new HttpError(
          404,
          `Audio stem '${parsedTarget.stemName}' is not materialized on disk for rev ${revision} (run an explicit render or pin with a video label in Audio Studio)`,
          'audio_stem_not_materialized',
        );
      }
      throw new HttpError(
        404,
        `Audio contract target '${relPath}' not found`,
        'audio_link_file_not_found',
      );
    }
    throw err;
  }

  return {
    relPath,
    absPath,
    sizeBytes,
    sha256,
    target: parsedTarget.target,
  };
}

/**
 * Full contract read: resolves Library root, reads `renders/<project>/latest.json`,
 * and verifies & hashes the target WAV for the latest revision.
 */
export async function readAudioLinkContract({
  app,
  project,
  target = 'mix',
  libraryRootId = undefined,
  libraries = [],
  workspaceDir,
}) {
  if (typeof app !== 'string' || !app.trim()) {
    throw new HttpError(400, 'Audio app link requires a non-empty app slug', 'validation_error');
  }
  const latestInfo = await readAudioLinkLatest({
    project,
    target,
    libraryRootId,
    libraries,
    workspaceDir,
  });
  const fileInfo = await resolveAudioLinkTargetFile({
    rootDir: latestInfo.rootDir,
    project: latestInfo.project,
    target: latestInfo.target,
    revision: latestInfo.revision,
    latest: latestInfo.latest,
  });
  return {
    ...latestInfo,
    app: app.trim(),
    relPath: fileInfo.relPath,
    absPath: fileInfo.absPath,
    sizeBytes: fileInfo.sizeBytes,
    sha256: fileInfo.sha256,
  };
}

/**
 * Resolves an app-linked MediaAsset to its strictly contained absolute file path
 * inside configured Library roots (or workspace root fallback).
 */
export async function resolveAppLinkedMediaFile({
  project,
  asset,
  libraries = [],
  workspaceDir,
}) {
  if (!asset || typeof asset.relPath !== 'string' || !asset.relPath.trim()) {
    return null;
  }

  const configuredLibraries = Array.isArray(libraries) ? libraries : [];
  const linkedClips = (project?.timeline?.clips || []).filter(
    (c) => c.appLink && c.mediaId === asset.id,
  );
  const preferredRootIds = [
    ...new Set(linkedClips.map((c) => c.appLink?.libraryRootId).filter(Boolean)),
  ];

  // Try preferred library roots from matching appLink clips first
  for (const libId of preferredRootIds) {
    const lib = configuredLibraries.find((l) => l?.id === libId);
    if (!lib) continue;
    try {
      const rootDir = await resolveLibraryEntryRoot(lib, workspaceDir);
      const absPath = await resolveContainedPath(rootDir, asset.relPath);
      const st = await fsp.stat(absPath);
      if (st.isFile()) return absPath;
    } catch (err) {
      if (err instanceof HttpError && err.status === 403) throw err;
    }
  }

  // Fallback for app-linked contract paths (`renders/<project>/<rev>/...`) across configured libraries
  if (asset.relPath.replace(/\\/g, '/').startsWith('renders/')) {
    for (const lib of configuredLibraries) {
      if (preferredRootIds.includes(lib?.id)) continue;
      try {
        const rootDir = await resolveLibraryEntryRoot(lib, workspaceDir);
        const absPath = await resolveContainedPath(rootDir, asset.relPath);
        const st = await fsp.stat(absPath);
        if (st.isFile()) return absPath;
      } catch (err) {
        if (err instanceof HttpError && err.status === 403) throw err;
      }
    }
    try {
      const wsPath = await resolveContainedPath(path.resolve(workspaceDir), asset.relPath);
      const st = await fsp.stat(wsPath);
      if (st.isFile()) return wsPath;
    } catch (err) {
      if (err instanceof HttpError && err.status === 403) throw err;
    }
  }

  return null;
}

// ============================================================================
// MediaAsset Upsert & Music-Lock Matching Helpers
// ============================================================================

export function upsertAppLinkMediaAsset(
  draft,
  { relPath, sha256, sizeBytes, title, durationSec, sampleRate, nowIso, nowMs },
) {
  if (!Array.isArray(draft.mediaBin)) {
    draft.mediaBin = [];
  }
  const existing = draft.mediaBin.find(
    (a) => a.kind === 'audio' && a.relPath === relPath && (!sha256 || !a.sha256 || a.sha256 === sha256),
  );
  if (existing) {
    existing.name = title || existing.name;
    existing.sizeBytes = sizeBytes;
    existing.sha256 = sha256;
    if (typeof durationSec === 'number' && durationSec > 0) {
      existing.durationSec = durationSec;
    }
    if (typeof sampleRate === 'number' && sampleRate > 0) {
      existing.sampleRate = Math.round(sampleRate);
    }
    existing.hasAudio = true;
    existing.mimeType = existing.mimeType || 'audio/wav';
    return existing;
  }

  const asset = MediaAssetSchema.parse({
    id: `med_${generateUlid(nowMs)}`,
    kind: 'audio',
    name: title || path.basename(relPath),
    relPath,
    mimeType: 'audio/wav',
    sizeBytes,
    sha256,
    ...(typeof durationSec === 'number' && durationSec > 0 ? { durationSec } : {}),
    hasAudio: true,
    ...(typeof sampleRate === 'number' && sampleRate > 0 ? { sampleRate: Math.round(sampleRate) } : {}),
    addedAt: nowIso,
  });
  draft.mediaBin.push(asset);
  return asset;
}

export function isClipLockedMusicTrack(project, clip, asset = null) {
  const lock = project?.musicLock;
  if (!lock || !clip) return false;
  if (lock.clipId && lock.clipId === clip.id) return true;

  const expectedTrack = String(lock.track || '').trim().toLowerCase();
  const expectedPath = String(lock.trackPath || '').trim().toLowerCase();
  const expectedBase = path.basename(expectedPath || expectedTrack).toLowerCase();
  if (expectedTrack === 'locked-music') return true;

  const relNorm = asset?.relPath ? String(asset.relPath).replace(/\\/g, '/').toLowerCase() : '';
  const relBase = relNorm ? path.basename(relNorm).toLowerCase() : '';
  const assetName = asset?.name ? String(asset.name).toLowerCase() : '';
  const clipName = clip.name ? String(clip.name).toLowerCase() : '';
  const linkProject = clip.appLink?.project ? String(clip.appLink.project).toLowerCase() : '';
  const linkTitle = clip.appLink?.title ? String(clip.appLink.title).toLowerCase() : '';

  const candidates = [relNorm, relBase, assetName, clipName, linkProject, linkTitle].filter(Boolean);
  if (
    candidates.some(
      (c) =>
        (expectedTrack && (c === expectedTrack || c.includes(expectedTrack))) ||
        (expectedBase && c === expectedBase),
    )
  ) {
    return true;
  }
  if (expectedPath && relNorm && (relNorm === expectedPath || relNorm.endsWith(expectedPath))) {
    return true;
  }
  if (linkProject && (expectedTrack.includes(linkProject) || expectedPath.includes(linkProject))) {
    return true;
  }
  if (linkTitle && (expectedTrack.includes(linkTitle) || expectedPath.includes(linkTitle))) {
    return true;
  }
  return false;
}

// ============================================================================
// Non-Destructive Audio Relink (Draft Mutator & Project-Level Service)
// ============================================================================

export async function applyAudioRelinkToDraft(
  draft,
  {
    clipId = undefined,
    libraries = [],
    workspaceDir,
    actor = { kind: 'agent' },
    nowIso = new Date().toISOString(),
    nowMs = Date.now(),
    bestEffort = false,
  },
) {
  const clips = draft.timeline?.clips || [];
  let targetClips;

  if (clipId) {
    const clip = clips.find((c) => c.id === clipId);
    if (!clip) {
      throw new HttpError(404, `Clip '${clipId}' not found`, 'clip_not_found');
    }
    if (!clip.appLink) {
      throw new HttpError(400, `Clip '${clipId}' does not have an appLink`, 'clip_not_app_linked');
    }
    targetClips = [clip];
  } else {
    targetClips = clips.filter((c) => Boolean(c.appLink));
  }

  const updated = [];
  const flagged = [];
  const errors = [];
  const changedClipIds = [];
  const changedFields = new Set();
  const inverseOps = [];
  const customSummaries = [];
  let musicLockTouched = false;
  let musicLockChanged = false;

  for (const clip of targetClips) {
    const link = clip.appLink;
    if (!link) continue;

    let latestInfo;
    try {
      latestInfo = await readAudioLinkLatest({
        project: link.project,
        target: link.target,
        libraryRootId: link.libraryRootId,
        libraries,
        workspaceDir,
      });
    } catch (err) {
      if (err instanceof HttpError && err.status === 403) {
        throw err;
      }
      if (bestEffort) {
        errors.push({
          clipId: clip.id,
          code: err?.code || 'audio_link_error',
          message: err?.message || String(err),
        });
        continue;
      }
      throw err;
    }

    const latest = latestInfo.latest;
    const latestRev = latest.revision;
    const displayTitle = link.title || latest.title || clip.name;
    const prevAsset = clip.mediaId
      ? (draft.mediaBin || []).find((a) => a.id === clip.mediaId) || null
      : null;

    if (link.follow === 'latest' && latestRev > link.revision) {
      let fileInfo;
      try {
        fileInfo = await resolveAudioLinkTargetFile({
          rootDir: latestInfo.rootDir,
          project: latestInfo.project,
          target: latestInfo.target,
          revision: latestRev,
          latest,
        });
      } catch (err) {
        if (err instanceof HttpError && err.status === 403) throw err;
        if (bestEffort) {
          errors.push({
            clipId: clip.id,
            code: err?.code || 'audio_link_file_not_found',
            message: err?.message || String(err),
          });
          continue;
        }
        throw err;
      }

      const prevClip = structuredClone(clip);
      const prevLock = draft.musicLock ? structuredClone(draft.musicLock) : null;
      const prevDurationSec =
        typeof link.durationSec === 'number'
          ? link.durationSec
          : typeof prevAsset?.durationSec === 'number'
            ? prevAsset.durationSec
            : typeof clip.sourceDurationSec === 'number'
              ? clip.sourceDurationSec
              : clip.durationSec;

      const nextAsset = upsertAppLinkMediaAsset(draft, {
        relPath: fileInfo.relPath,
        sha256: fileInfo.sha256,
        sizeBytes: fileInfo.sizeBytes,
        title: displayTitle,
        durationSec: latest.durationSec,
        sampleRate: latest.sampleRate,
        nowIso,
        nowMs,
      });

      // Non-destructive swap: preserve clip.startSec, clip.inSec, clip.outSec, clip.durationSec, clip.playbackRate
      clip.mediaId = nextAsset.id;
      if (typeof latest.durationSec === 'number' && latest.durationSec > 0) {
        clip.sourceDurationSec = latest.durationSec;
      }
      clip.appLink = AppLinkSchema.parse({
        ...link,
        revision: latestRev,
        latestRevision: latestRev,
        newerRevisionAvailable: false,
        title: displayTitle,
        durationSec: latest.durationSec,
        sampleRate: latest.sampleRate,
        ...(latest.loudnessLufs !== undefined
          ? { loudnessLufs: latest.loudnessLufs }
          : link.loudnessLufs !== undefined
            ? { loudnessLufs: link.loudnessLufs }
            : {}),
      });
      clip.updatedBy = actor;

      changedClipIds.push(clip.id);
      changedFields.add('timeline.clips');
      changedFields.add('mediaBin');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });

      // Music lock & speed lock invariant: flag Music lock as Changed on >0.05s duration delta, NEVER silently retime!
      let clipMusicLockChanged = false;
      if (
        isClipLockedMusicTrack(draft, clip, prevAsset) &&
        typeof latest.durationSec === 'number' &&
        typeof prevDurationSec === 'number' &&
        Math.abs(latest.durationSec - prevDurationSec) > MUSIC_LOCK_DURATION_EPSILON_SEC
      ) {
        const lockedDur = draft.musicLock.lockedDurationSec ?? prevDurationSec;
        const matchesLockedDur =
          Math.abs(latest.durationSec - lockedDur) <= MUSIC_LOCK_DURATION_EPSILON_SEC;
        const changedReason = matchesLockedDur
          ? `Audio '${displayTitle}' returned to locked duration (${lockedDur.toFixed(2)}s) at rev ${latestRev} — re-lock to confirm`
          : `Audio '${displayTitle}' duration changed from ${lockedDur.toFixed(2)}s to ${latest.durationSec.toFixed(2)}s at rev ${latestRev}`;
        draft.musicLock = MusicLockSchema.parse({
          ...draft.musicLock,
          state: 'changed',
          changedReason,
          lockedDurationSec: lockedDur,
          clipId: draft.musicLock.clipId ?? clip.id,
        });
        musicLockTouched = true;
        musicLockChanged = true;
        clipMusicLockChanged = true;
        changedFields.add('musicLock');
        inverseOps.push({ op: 'set_music_lock', musicLock: prevLock });
      }

      const summary = `${displayTitle} audio updated to rev ${latestRev}`;
      customSummaries.push(summary);
      updated.push({
        clipId: clip.id,
        title: displayTitle,
        previousRevision: link.revision,
        revision: latestRev,
        relPath: fileInfo.relPath,
        mediaId: nextAsset.id,
        sha256: fileInfo.sha256,
        durationSec: latest.durationSec,
        musicLockChanged: clipMusicLockChanged,
      });
    } else if (link.follow === 'pinned' && latestRev > link.revision) {
      const needsFlagUpdate =
        link.latestRevision !== latestRev || link.newerRevisionAvailable !== true;
      if (needsFlagUpdate) {
        const prevClip = structuredClone(clip);
        clip.appLink = AppLinkSchema.parse({
          ...link,
          latestRevision: latestRev,
          newerRevisionAvailable: true,
        });
        changedClipIds.push(clip.id);
        changedFields.add('timeline.clips');
        inverseOps.push({ op: 'restore_clip', clip: prevClip });
      }
      flagged.push({
        clipId: clip.id,
        title: displayTitle,
        revision: link.revision,
        latestRevision: latestRev,
        newerRevisionAvailable: true,
        mutated: needsFlagUpdate,
      });
    } else if (
      link.newerRevisionAvailable === true ||
      link.latestRevision !== Math.max(link.revision, latestRev)
    ) {
      const prevClip = structuredClone(clip);
      clip.appLink = AppLinkSchema.parse({
        ...link,
        latestRevision: Math.max(link.revision, latestRev),
        newerRevisionAvailable: false,
      });
      changedClipIds.push(clip.id);
      changedFields.add('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
    }
  }

  return {
    updated,
    flagged,
    errors,
    changedClipIds: [...new Set(changedClipIds)],
    changedFields: [...changedFields],
    musicLockTouched,
    musicLockChanged,
    inverseOps,
    customSummaries,
  };
}

/**
 * Checks and refreshes app-linked audio clips for a project.
 * Used both by `GET /api/projects/:slug` (auto-refresh on load, bestEffort=true)
 * and `POST /api/projects/:slug/audio/relink` (explicit refresh, bestEffort=false).
 */
export async function relinkProjectAudioClips({
  projectStore,
  sseHub = null,
  configStore = null,
  slug,
  clipId = undefined,
  actor = { kind: 'agent' },
  bestEffort = false,
}) {
  const initialProject = await projectStore.getProject(slug);
  const hasAppLinks = (initialProject.timeline?.clips || []).some((c) => Boolean(c.appLink));

  if (!hasAppLinks && !clipId) {
    return {
      ok: true,
      revision: initialProject.metadata.revision,
      updated: [],
      flagged: [],
      errors: [],
      musicLockChanged: false,
      entry: null,
      project: initialProject,
    };
  }

  let libraries = [];
  let musicLockFileName = 'music.lock';
  if (configStore) {
    try {
      const cfg = await configStore.getConfig();
      if (Array.isArray(cfg?.libraries)) libraries = cfg.libraries;
      if (cfg?.project?.musicLockFileName) musicLockFileName = cfg.project.musicLockFileName;
    } catch {
      // fall back to empty libraries
    }
  }

  // Probe on a cloned draft first so no-op reloads acquire zero write locks & bump zero revisions
  const probeDraft = structuredClone(initialProject);
  const probeResult = await applyAudioRelinkToDraft(probeDraft, {
    clipId,
    libraries,
    workspaceDir: projectStore.workspaceDir,
    actor,
    bestEffort,
  });

  if (probeResult.changedClipIds.length === 0 && !probeResult.musicLockTouched) {
    return {
      ok: true,
      revision: initialProject.metadata.revision,
      updated: probeResult.updated,
      flagged: probeResult.flagged,
      errors: probeResult.errors,
      musicLockChanged: false,
      entry: null,
      project: initialProject,
    };
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  let committedResult = null;
  let committedEntry = null;

  const { project } = await projectStore.mutateProject(slug, async (draft, current) => {
    const res = await applyAudioRelinkToDraft(draft, {
      clipId,
      libraries,
      workspaceDir: projectStore.workspaceDir,
      actor,
      nowIso,
      nowMs,
      bestEffort,
    });
    committedResult = res;

    // Emit ONE plain-English changeLog entry when any follow:latest clip swapped revision
    if (res.updated.length > 0) {
      const summary = res.customSummaries.join('; ');
      committedEntry = ChangeLogEntrySchema.parse({
        id: `chg_${generateUlid(nowMs)}`,
        revision: current.metadata.revision + 1,
        at: nowIso,
        actor,
        ops: [{ op: 'relink_audio', ...(clipId ? { clipId } : {}) }],
        inverseOps: res.inverseOps,
        changedClipIds: res.changedClipIds,
        summary,
      });
      draft.changeLog = [...(draft.changeLog || []), committedEntry].slice(-200);
    }
  });

  if (committedResult?.musicLockTouched) {
    const projectDir = await projectStore.getProjectDir(slug);
    const lockAbs = await resolveContainedPath(projectDir, musicLockFileName);
    if (project.musicLock) {
      await atomicWriteJson(lockAbs, { ...project.musicLock, updatedAt: nowIso });
    }
  }

  if (sseHub && committedEntry) {
    sseHub.broadcast({
      type: 'ops_applied',
      projectSlug: slug,
      revision: project.metadata.revision,
      actor,
      changedClipIds: committedEntry.changedClipIds,
      entry: committedEntry,
    });
  } else if (sseHub && (committedResult?.changedClipIds?.length || 0) > 0) {
    sseHub.broadcast({
      type: 'project_saved',
      projectSlug: slug,
      revision: project.metadata.revision,
      updatedAt: project.metadata.updatedAt,
    });
  }

  return {
    ok: true,
    revision: project.metadata.revision,
    updated: committedResult?.updated || [],
    flagged: committedResult?.flagged || [],
    errors: committedResult?.errors || [],
    musicLockChanged: Boolean(committedResult?.musicLockChanged),
    entry: committedEntry,
    project,
  };
}
