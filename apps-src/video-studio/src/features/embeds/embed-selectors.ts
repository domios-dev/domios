import { API_ROUTES, apiUrl } from '../../shared/api-contract';
import type {
  ExportJob,
  MediaAsset,
  ProjectState,
  ShotSlot,
  ShotSlotKey,
  ShotSlotStatus,
  TimelineClip,
  TimelineTrack,
} from '../../shared/schema';

const VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v|mkv)$/i;

const SLOT_REF_ROLE_LABELS: Record<string, string> = {
  original_reference: 'Original reference',
  start_frame: 'Start key',
  end_frame: 'End key',
  keyframe: 'Key frame',
  character: 'Character',
  style: 'Style',
  world: 'World',
  environment: 'World',
  lighting: 'Lighting',
  camera: 'Camera path',
  depth: 'Depth pass',
  normals: 'Normals pass',
  guide: 'Guide pass',
  mask: 'Mask',
  video: 'Video ref',
  audio: 'Audio ref',
  other: 'Reference',
};

function getMediaStreamUrl(projectSlug: string, asset: MediaAsset): string {
  return API_ROUTES.mediaStream(projectSlug, asset.id);
}

function getMediaThumbUrl(projectSlug: string, asset: MediaAsset): string | null {
  return asset.thumbRelPath ? API_ROUTES.mediaThumb(projectSlug, asset.id) : null;
}

function formatSlotRefRoleLabel(role: string): string {
  const key = role.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (SLOT_REF_ROLE_LABELS[key]) return SLOT_REF_ROLE_LABELS[key];
  const spaced = role.trim().replace(/[_-]+/g, ' ');
  if (!spaced) return 'Reference';
  return spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase();
}

function formatShotSlotStatus(
  status: ShotSlotStatus,
  progressPct?: number | null,
): { label: string; dotClass: string; isHold: boolean } {
  switch (status) {
    case 'planned':
    case 'guide_ok':
      return { label: 'Planned', dotClass: 'vs-status-dot-muted', isHold: false };
    case 'keys_ok':
    case 'ready':
      return { label: 'Ready', dotClass: 'vs-status-dot-accent', isHold: false };
    case 'rendering': {
      const pct =
        typeof progressPct === 'number' && Number.isFinite(progressPct) && progressPct > 0
          ? Math.max(0, Math.min(100, Math.round(progressPct <= 1 ? progressPct * 100 : progressPct)))
          : null;
      return {
        label: pct !== null ? `Generating ${pct}%` : 'Generating',
        dotClass: 'vs-status-dot-accent vs-status-dot-breathing',
        isHold: false,
      };
    }
    case 'hold':
    case 'rejected':
      return { label: 'Hold', dotClass: 'vs-status-dot-warn', isHold: status === 'hold' };
    case 'selected':
    case 'take_qa':
    case 'provisional':
      return { label: 'Done', dotClass: 'vs-status-dot-ok', isHold: false };
  }
}

function formatSlotKeyOrdinalLabel(slot: ShotSlot, key: ShotSlotKey): string {
  const idx = Array.isArray(slot.keys) ? slot.keys.indexOf(key) : -1;
  const ordinal = idx >= 0 ? idx + 1 : 1;
  return `Key ${ordinal} · f${String(key.sourceGuideFrame).padStart(3, '0')}`;
}

function getFirstSlotKey(slot: ShotSlot): ShotSlotKey | null {
  if (!Array.isArray(slot.keys) || slot.keys.length === 0) return null;
  return slot.keys.find((k) => k.id === 'kf-f000' || k.frameIndex === 0) ?? slot.keys[0] ?? null;
}

function resolveSlotAssetThumbUrl(
  projectSlug: string,
  relOrAbsPath: string | null | undefined,
  mediaBin: readonly MediaAsset[] = [],
): string | null {
  if (!relOrAbsPath || typeof relOrAbsPath !== 'string') return null;
  const trimmed = relOrAbsPath.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('data:image/') || trimmed.startsWith('./api/') || trimmed.startsWith('/api/')) {
    return trimmed;
  }
  const normalized = trimmed.replace(/\\/g, '/');
  const matched = mediaBin.find(
    (a) =>
      a.id === trimmed ||
      a.relPath.replace(/\\/g, '/') === normalized ||
      a.relPath.replace(/\\/g, '/').endsWith(`/${normalized}`),
  );
  if (matched) {
    return getMediaThumbUrl(projectSlug, matched) ?? getMediaStreamUrl(projectSlug, matched);
  }
  return apiUrl(
    `projects/${encodeURIComponent(projectSlug)}/library/thumb?path=${encodeURIComponent(trimmed)}`,
  );
}

function resolveSlotAssetPlaybackUrl(
  projectSlug: string,
  relOrAbsPath: string | null | undefined,
  mediaBin: readonly MediaAsset[] = [],
): { url: string; isVideo: boolean } | null {
  if (!relOrAbsPath || typeof relOrAbsPath !== 'string') return null;
  const trimmed = relOrAbsPath.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('data:image/')) {
    return { url: trimmed, isVideo: false };
  }
  const normalized = trimmed.replace(/\\/g, '/');
  const matched = mediaBin.find(
    (a) =>
      a.id === trimmed ||
      a.relPath.replace(/\\/g, '/') === normalized ||
      a.relPath.replace(/\\/g, '/').endsWith(`/${normalized}`),
  );
  if (matched) {
    const isVideo =
      matched.kind === 'video' ||
      Boolean(matched.mimeType?.startsWith('video/')) ||
      VIDEO_EXT_RE.test(matched.relPath);
    return { url: getMediaStreamUrl(projectSlug, matched), isVideo };
  }
  if (trimmed.startsWith('./api/') || trimmed.startsWith('/api/')) {
    return { url: trimmed, isVideo: VIDEO_EXT_RE.test(trimmed) };
  }
  return {
    url: apiUrl(
      `projects/${encodeURIComponent(projectSlug)}/library/thumb?path=${encodeURIComponent(trimmed)}`,
    ),
    isVideo: false,
  };
}

export function formatEmbedTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function humanizeEmbedToken(raw: string | null | undefined, stripPrefix = false): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/\s/.test(trimmed) && /[A-Z]/.test(trimmed)) return trimmed;
  const base = stripPrefix
    ? trimmed.replace(/^(?:i2v|t2v|v2v|t2i|i2i|rec|recipe)[-_]+/i, '') || trimmed
    : trimmed;
  return base
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((w) =>
      /^(?:2d|3d|4k|hd|ai|fx|v\d+)$/i.test(w)
        ? w.toUpperCase()
        : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase(),
    )
    .join(' ');
}

function findClipByShotOrId(project: ProjectState, idOrShot: string): TimelineClip | null {
  const needle = idOrShot.trim().toLowerCase();
  if (!needle) return null;
  const exact = project.timeline.clips.find(
    (c) => c.slot?.shotId?.toLowerCase() === needle || c.id.toLowerCase() === needle,
  );
  if (exact) return exact;
  return (
    project.timeline.clips.find((c) => {
      const name = (c.name || '').trim().toLowerCase();
      if (!name.startsWith(needle)) return false;
      const next = name.charAt(needle.length);
      return !next || /[\s·:\-_]/.test(next);
    }) ?? null
  );
}

function resolveClipMediaPreview(
  project: ProjectState,
  clip: TimelineClip,
): { posterUrl: string | null; videoUrl: string | null; isGrey: boolean } {
  const slug = project.metadata.slug;
  const mediaBin = project.mediaBin ?? [];
  const assetById = new Map<string, MediaAsset>(mediaBin.map((a) => [a.id, a]));

  // 1. Shot slot: selected take -> key -> guide pass
  if (clip.slot) {
    const slot = clip.slot;
    const isHold = slot.status === 'hold';
    const selectedTake =
      !isHold && slot.selectedTakeId
        ? (slot.takes ?? []).find((t) => t.id === slot.selectedTakeId) ?? null
        : null;
    if (selectedTake?.path) {
      const playback = resolveSlotAssetPlaybackUrl(slug, selectedTake.path, mediaBin);
      const poster = resolveSlotAssetThumbUrl(slug, selectedTake.path, mediaBin);
      if (playback?.isVideo) {
        const firstKey = getFirstSlotKey(slot);
        const keyThumb = firstKey?.path ? resolveSlotAssetThumbUrl(slug, firstKey.path, mediaBin) : null;
        return {
          posterUrl: poster ?? keyThumb,
          videoUrl: playback.url,
          isGrey: false,
        };
      }
      if (poster) {
        return { posterUrl: poster, videoUrl: null, isGrey: false };
      }
    }
    const firstKey = getFirstSlotKey(slot);
    if (firstKey?.path) {
      return {
        posterUrl: resolveSlotAssetThumbUrl(slug, firstKey.path, mediaBin),
        videoUrl: null,
        isGrey: false,
      };
    }
    const firstGuide = slot.guidePasses?.find((g) => Boolean(g?.path));
    if (firstGuide?.path) {
      return {
        posterUrl: resolveSlotAssetThumbUrl(slug, firstGuide.path, mediaBin),
        videoUrl: null,
        isGrey: true,
      };
    }
  }

  // 2. Direct media asset on clip
  const asset = clip.mediaId ? assetById.get(clip.mediaId) ?? null : null;
  if (asset) {
    const isVideo =
      asset.kind === 'video' ||
      Boolean(asset.mimeType?.startsWith('video/')) ||
      VIDEO_EXT_RE.test(asset.relPath || asset.name || '');
    const posterUrl = getMediaThumbUrl(slug, asset) ?? (!isVideo ? getMediaStreamUrl(slug, asset) : null);
    const videoUrl = isVideo ? getMediaStreamUrl(slug, asset) : null;
    return { posterUrl, videoUrl, isGrey: false };
  }

  return { posterUrl: null, videoUrl: null, isGrey: false };
}

function findOverlappingCaptionText(project: ProjectState, startSec: number, endSec: number): string | null {
  for (const track of project.captions?.tracks ?? []) {
    const cue = (track.cues ?? []).find(
      (c) => c.endSec > startSec + 0.05 && c.startSec < endSec - 0.05 && c.text?.trim(),
    );
    if (cue) return cue.text.trim();
  }
  return null;
}

// ============================================================================
// 1. Shots Embed Selector
// ============================================================================

export interface EmbedShotCardItem {
  requestedId: string;
  shotId: string;
  clipId: string | null;
  title: string;
  caption: string;
  statusLabel: string;
  statusDotClass: string;
  isHold: boolean;
  startSec: number;
  endSec: number;
  beatLabel: string | null;
  posterUrl: string | null;
  videoUrl: string | null;
  isGrey: boolean;
  missing: boolean;
}

export function selectShotsForEmbed(
  project: ProjectState,
  requestedIds: readonly string[],
): EmbedShotCardItem[] {
  return requestedIds.slice(0, 24).map((rawId) => {
    const id = String(rawId || '').trim();
    const clip = findClipByShotOrId(project, id);
    if (!clip) {
      return {
        requestedId: id,
        shotId: id,
        clipId: null,
        title: id,
        caption: 'Shot not found in project.',
        statusLabel: 'Missing',
        statusDotClass: 'vs-status-dot-muted',
        isHold: false,
        startSec: 0,
        endSec: 0,
        beatLabel: null,
        posterUrl: null,
        videoUrl: null,
        isGrey: false,
        missing: true,
      };
    }

    const shotId = clip.slot?.shotId || clip.id;
    const statusInfo = clip.slot
      ? formatShotSlotStatus(clip.slot.status, clip.generation?.progress)
      : clip.generation?.status === 'running'
        ? {
            label:
              typeof clip.generation.progress === 'number'
                ? `Generating ${Math.round(clip.generation.progress * (clip.generation.progress <= 1 ? 100 : 1))}%`
                : 'Generating',
            dotClass: 'vs-status-dot-accent vs-status-dot-breathing',
            isHold: false,
          }
        : { label: 'Done', dotClass: 'vs-status-dot-ok', isHold: false };

    const endSec = clip.startSec + clip.durationSec;
    const caption =
      findOverlappingCaptionText(project, clip.startSec, endSec) ||
      clip.slot?.dialogue?.trim() ||
      clip.slot?.prompt?.trim() ||
      clip.name;

    const preview = resolveClipMediaPreview(project, clip);
    const beatLabel =
      clip.slot?.beatBar !== undefined ? `Bar ${clip.slot.beatBar}` : null;

    return {
      requestedId: id,
      shotId,
      clipId: clip.id,
      title: clip.name || shotId,
      caption,
      statusLabel: statusInfo.label,
      statusDotClass: statusInfo.dotClass,
      isHold: statusInfo.isHold,
      startSec: clip.startSec,
      endSec,
      beatLabel,
      posterUrl: preview.posterUrl,
      videoUrl: preview.videoUrl,
      isGrey: preview.isGrey,
      missing: false,
    };
  });
}

// ============================================================================
// 2. Timeline Range Embed Selector
// ============================================================================

export interface EmbedTimelineClipSlice {
  clipId: string;
  shotId: string | null;
  name: string;
  trackId: string;
  trackKind: TimelineTrack['kind'];
  startSec: number;
  endSec: number;
  leftPct: number;
  widthPct: number;
  statusLabel: string | null;
  statusDotClass: string | null;
  isUnrenderedSocket: boolean;
  isAppLink: boolean;
  hasMasks: boolean;
}

export interface EmbedTimelineLane {
  trackId: string;
  name: string;
  kind: TimelineTrack['kind'];
  clips: EmbedTimelineClipSlice[];
}

export interface EmbedTimelineRangeData {
  startSec: number;
  endSec: number;
  spanSec: number;
  ticks: Array<{ sec: number; pct: number; label: string }>;
  lanes: EmbedTimelineLane[];
}

export function selectTimelineRangeForEmbed(
  project: ProjectState,
  rawStartSec: number,
  rawEndSec: number,
): EmbedTimelineRangeData {
  const projectDur = Math.max(project.metadata.durationSec || 1, 1);
  const startSec = Math.max(0, Number.isFinite(rawStartSec) ? rawStartSec : 0);
  const endSec = Math.max(
    startSec + 0.5,
    Number.isFinite(rawEndSec) && rawEndSec > startSec ? rawEndSec : Math.min(projectDur, startSec + 6),
  );
  const spanSec = Math.max(0.5, endSec - startSec);

  // Build 4-6 evenly spaced ruler ticks
  const stepCandidates = [0.5, 1, 2, 5, 10, 15, 30, 60];
  const step = stepCandidates.find((s) => spanSec / s <= 6) ?? 60;
  const ticks: Array<{ sec: number; pct: number; label: string }> = [];
  const firstTick = Math.ceil(startSec / step) * step;
  for (let t = firstTick; t <= endSec + 0.001; t += step) {
    const pct = ((t - startSec) / spanSec) * 100;
    if (pct >= 0 && pct <= 100) {
      ticks.push({ sec: Number(t.toFixed(2)), pct, label: formatEmbedTime(t) });
    }
  }
  if (ticks.length === 0 || ticks[0].pct > 12) {
    ticks.unshift({ sec: startSec, pct: 0, label: formatEmbedTime(startSec) });
  }

  const tracks = [...(project.timeline.tracks ?? [])].sort((a, b) => a.order - b.order);
  const lanes: EmbedTimelineLane[] = tracks.map((track) => {
    const overlapping = (project.timeline.clips ?? [])
      .filter((c) => c.trackId === track.id && c.startSec + c.durationSec > startSec && c.startSec < endSec)
      .sort((a, b) => a.startSec - b.startSec);

    const clips: EmbedTimelineClipSlice[] = overlapping.map((c) => {
      const visStart = Math.max(startSec, c.startSec);
      const visEnd = Math.min(endSec, c.startSec + c.durationSec);
      const leftPct = ((visStart - startSec) / spanSec) * 100;
      const widthPct = Math.max(2, ((visEnd - visStart) / spanSec) * 100);
      const slotStatus = c.slot ? formatShotSlotStatus(c.slot.status, c.generation?.progress) : null;
      const isUnrenderedSocket = Boolean(
        c.slot && !c.slot.selectedTakeId && (c.slot.takes?.length ?? 0) === 0,
      );
      return {
        clipId: c.id,
        shotId: c.slot?.shotId ?? null,
        name: c.appLink
          ? `${c.appLink.title || c.name} · rev ${c.appLink.revision}`
          : c.name,
        trackId: track.id,
        trackKind: track.kind,
        startSec: c.startSec,
        endSec: c.startSec + c.durationSec,
        leftPct,
        widthPct,
        statusLabel: slotStatus?.label ?? null,
        statusDotClass: slotStatus?.dotClass ?? null,
        isUnrenderedSocket,
        isAppLink: Boolean(c.appLink),
        hasMasks: Boolean(c.masks && c.masks.length > 0),
      };
    });

    return {
      trackId: track.id,
      name: track.name,
      kind: track.kind,
      clips,
    };
  });

  return { startSec, endSec, spanSec, ticks, lanes };
}

// ============================================================================
// 3. Take Compare Embed Selector
// ============================================================================

export interface EmbedTakeCandidate {
  id: string;
  label: string;
  engineRecipe: string;
  seed: number | null;
  verdictLabel: string | null;
  verdictDotClass: string | null;
  isActive: boolean;
  posterUrl: string | null;
  videoUrl: string | null;
}

export interface EmbedTakeCompareData {
  shotId: string;
  clipId: string | null;
  clipName: string;
  isSlot: boolean;
  isHold: boolean;
  takes: EmbedTakeCandidate[];
}

export function selectTakesForEmbed(
  project: ProjectState,
  shotIdParam: string,
  requestedTakeIds: readonly string[],
): EmbedTakeCompareData {
  const clip = findClipByShotOrId(project, shotIdParam);
  if (!clip) {
    return {
      shotId: shotIdParam,
      clipId: null,
      clipName: shotIdParam,
      isSlot: false,
      isHold: false,
      takes: [],
    };
  }

  const slug = project.metadata.slug;
  const mediaBin = project.mediaBin ?? [];
  const assetById = new Map<string, MediaAsset>(mediaBin.map((a) => [a.id, a]));
  const isSlot = Boolean(clip.slot);
  const isHold = clip.slot?.status === 'hold';
  const activeTakeId = isSlot ? clip.slot?.selectedTakeId ?? null : clip.activeTakeId ?? null;

  const rawList: Array<{
    id: string;
    label: string;
    path?: string;
    mediaId?: string;
    engineId?: string;
    recipe?: unknown;
    seed?: number;
    verdict?: string;
  }> = [];

  if (clip.slot && Array.isArray(clip.slot.takes) && clip.slot.takes.length > 0) {
    clip.slot.takes.forEach((st, idx) => {
      rawList.push({
        id: st.id,
        label: st.label || `Take ${idx + 1}`,
        path: st.path,
        engineId: st.engineId,
        recipe: st.recipeId,
        seed: st.seed,
        verdict: st.gateVerdicts ? Object.values(st.gateVerdicts)[0] : undefined,
      });
    });
  } else if (Array.isArray(clip.takes) && clip.takes.length > 0) {
    clip.takes.forEach((ct, idx) => {
      rawList.push({
        id: ct.id,
        label: ct.label || `Take ${idx + 1}`,
        path: ct.mediaPath,
        mediaId: ct.mediaId ?? undefined,
        engineId: ct.engineId,
        recipe: ct.recipe,
        verdict: ct.gateVerdict,
      });
    });
  }

  const requestedSet = new Set(requestedTakeIds.map((t) => String(t).trim().toLowerCase()));
  const filtered =
    requestedSet.size > 0
      ? rawList.filter((t) => requestedSet.has(t.id.toLowerCase()) || requestedSet.has(t.label.toLowerCase()))
      : rawList;
  const chosen = (filtered.length > 0 ? filtered : rawList).slice(0, 6);

  const firstKey = clip.slot ? getFirstSlotKey(clip.slot) : null;
  const fallbackKeyThumb = firstKey?.path ? resolveSlotAssetThumbUrl(slug, firstKey.path, mediaBin) : null;

  const takes: EmbedTakeCandidate[] = chosen.map((t) => {
    const asset = t.mediaId ? assetById.get(t.mediaId) ?? null : null;
    let posterUrl: string | null = null;
    let videoUrl: string | null = null;
    if (asset) {
      const isVid = asset.kind === 'video' || Boolean(asset.mimeType?.startsWith('video/')) || VIDEO_EXT_RE.test(asset.relPath || '');
      posterUrl = getMediaThumbUrl(slug, asset) ?? (!isVid ? getMediaStreamUrl(slug, asset) : fallbackKeyThumb);
      videoUrl = isVid ? getMediaStreamUrl(slug, asset) : null;
    } else if (t.path) {
      const pb = resolveSlotAssetPlaybackUrl(slug, t.path, mediaBin);
      const th = resolveSlotAssetThumbUrl(slug, t.path, mediaBin);
      posterUrl = th ?? fallbackKeyThumb;
      videoUrl = pb?.isVideo ? pb.url : null;
    }

    const eng = humanizeEmbedToken(t.engineId);
    const rawRec =
      typeof t.recipe === 'string'
        ? t.recipe
        : t.recipe && typeof t.recipe === 'object'
          ? String((t.recipe as Record<string, unknown>).name ?? (t.recipe as Record<string, unknown>).id ?? '')
          : '';
    const rec = humanizeEmbedToken(rawRec, true);
    const engineRecipe = [eng, rec].filter(Boolean).join(' · ');

    const vLower = (t.verdict || '').trim().toLowerCase();
    const verdictLabel = vLower
      ? vLower.charAt(0).toUpperCase() + vLower.slice(1)
      : null;
    const verdictDotClass = vLower
      ? vLower.startsWith('pass') || vLower === 'approved'
        ? 'vs-status-dot-ok'
        : vLower.startsWith('fail') || vLower.startsWith('reject')
          ? 'vs-status-dot-err'
          : 'vs-status-dot-warn'
      : null;

    return {
      id: t.id,
      label: t.label,
      engineRecipe,
      seed: typeof t.seed === 'number' ? t.seed : null,
      verdictLabel,
      verdictDotClass,
      isActive: !isHold && activeTakeId === t.id,
      posterUrl,
      videoUrl,
    };
  });

  return {
    shotId: clip.slot?.shotId || clip.id,
    clipId: clip.id,
    clipName: clip.name || shotIdParam,
    isSlot,
    isHold,
    takes,
  };
}

// ============================================================================
// 4. Render Progress Embed Selector (Live)
// ============================================================================

export interface EmbedRenderProgressData {
  found: boolean;
  kind: 'export' | 'generation' | 'unknown';
  title: string;
  stageLabel: string;
  dotClass: string;
  progressPct: number | null;
  etaLabel: string | null;
  summary: string;
  thumbnailUrl: string | null;
  isActive: boolean;
  isTerminal: boolean;
  statusLineForHost: string;
}

function normalizeEmbedApiUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('data:image/')) return trimmed;
  if (trimmed.startsWith('./api/')) return apiUrl(trimmed.slice('./api/'.length));
  if (trimmed.startsWith('/api/')) return apiUrl(trimmed.slice('/api/'.length));
  return trimmed;
}

function findFallbackProjectPosterUrl(
  project: ProjectState | null,
  shotId?: string,
): string | null {
  if (!project) return null;
  const clips = project.timeline.clips ?? [];
  if (shotId) {
    const target = findClipByShotOrId(project, shotId);
    if (target) {
      const p = resolveClipMediaPreview(project, target);
      if (p.posterUrl) return normalizeEmbedApiUrl(p.posterUrl);
    }
  }
  const tracksById = new Map(project.timeline.tracks.map((t) => [t.id, t]));
  const visualClips = clips
    .filter((c) => {
      const tr = tracksById.get(c.trackId);
      return !tr || tr.kind !== 'audio';
    })
    .sort((a, b) => a.startSec - b.startSec);
  for (const clip of visualClips) {
    const p = resolveClipMediaPreview(project, clip);
    if (p.posterUrl) return normalizeEmbedApiUrl(p.posterUrl);
  }
  return null;
}

export function selectRenderProgressForEmbed(
  project: ProjectState | null,
  jobs: readonly ExportJob[],
  jobId: string,
  shotId?: string,
): EmbedRenderProgressData {
  const needle = jobId.trim().toLowerCase();
  const matchedJob = jobs.find((j) => j.jobId.toLowerCase() === needle) ?? null;

  if (matchedJob) {
    const pct = Math.max(0, Math.min(100, Math.round(matchedJob.progressPct)));
    const isActive =
      matchedJob.status === 'queued' ||
      matchedJob.status === 'capturing' ||
      matchedJob.status === 'encoding' ||
      matchedJob.status === 'muxing';
    const stageLabel =
      matchedJob.status === 'completed'
        ? 'Done'
        : matchedJob.status === 'failed'
          ? 'Failed'
          : matchedJob.status === 'cancelled'
            ? 'Cancelled'
            : matchedJob.phase || matchedJob.status.charAt(0).toUpperCase() + matchedJob.status.slice(1);
    const dotClass =
      matchedJob.status === 'completed'
        ? 'vs-status-dot-ok'
        : matchedJob.status === 'failed'
          ? 'vs-status-dot-err'
          : isActive
            ? 'vs-status-dot-accent vs-status-dot-breathing'
            : 'vs-status-dot-muted';
    const etaLabel =
      isActive && typeof matchedJob.etaSeconds === 'number' && matchedJob.etaSeconds > 0
        ? matchedJob.etaSeconds < 60
          ? `~${Math.round(matchedJob.etaSeconds)}s`
          : `~${Math.ceil(matchedJob.etaSeconds / 60)} min`
        : null;
    const jobPosterRaw = (matchedJob as ExportJob & { posterUrl?: string }).posterUrl;
    const posterOut = matchedJob.outputs.find(
      (o) => o.kind === 'poster' || /\.(png|jpe?g|webp)$/i.test(o.filename),
    );
    const videoOut = matchedJob.outputs.find(
      (o) => o.kind === 'video' || /\.(mp4|mov|webm|mkv)$/i.test(o.filename),
    );
    const jobThumbUrl =
      normalizeEmbedApiUrl(jobPosterRaw) ??
      normalizeEmbedApiUrl(posterOut?.url) ??
      (videoOut && matchedJob.projectSlug
        ? apiUrl(
            `projects/${encodeURIComponent(matchedJob.projectSlug)}/renders/${encodeURIComponent(videoOut.filename)}/thumb`,
          )
        : null) ??
      findFallbackProjectPosterUrl(project, shotId);
    const summaryParts = [
      humanizeEmbedToken(matchedJob.preset),
      matchedJob.frame !== undefined && matchedJob.totalFrames !== undefined
        ? `${matchedJob.frame}/${matchedJob.totalFrames} frames`
        : null,
      matchedJob.audioVerified?.summary || null,
    ].filter(Boolean);
    const statusParts = [stageLabel, isActive ? `${pct}%` : null, etaLabel].filter(Boolean);
    return {
      found: true,
      kind: 'export',
      title: matchedJob.jobId,
      stageLabel,
      dotClass,
      progressPct: pct,
      etaLabel,
      summary: summaryParts.join(' · ') || 'Export render',
      thumbnailUrl: jobThumbUrl,
      isActive,
      isTerminal: !isActive,
      statusLineForHost: statusParts.join(' · '),
    };
  }

  // Fallback: match active/completed generation job on a clip or shot slot
  if (project) {
    const clip =
      project.timeline.clips.find((c) => {
        const gen = c.generation as (TimelineClip['generation'] & { jobId?: string }) | undefined;
        return (
          gen?.jobId?.toLowerCase() === needle ||
          c.id.toLowerCase() === needle ||
          (shotId && c.slot?.shotId?.toLowerCase() === shotId.trim().toLowerCase()) ||
          c.slot?.shotId?.toLowerCase() === needle
        );
      }) ?? null;

    if (clip) {
      const gen = clip.generation;
      const rawPct =
        typeof gen?.progress === 'number' && Number.isFinite(gen.progress)
          ? gen.progress <= 1
            ? Math.round(gen.progress * 100)
            : Math.round(gen.progress)
          : clip.slot?.status === 'selected'
            ? 100
            : null;
      const pct = rawPct !== null ? Math.max(0, Math.min(100, rawPct)) : null;
      const status = gen?.status ?? (clip.slot?.status === 'rendering' ? 'running' : 'done');
      const isActive = status === 'running' || status === 'queued' || status === 'waiting_for_node';
      const stageLabel =
        status === 'running'
          ? 'Generating'
          : status === 'queued'
            ? 'Queued'
            : status === 'waiting_for_node'
              ? 'Waiting for node'
              : status === 'failed'
                ? 'Failed'
                : 'Done';
      const dotClass =
        status === 'failed'
          ? 'vs-status-dot-err'
          : status === 'done'
            ? 'vs-status-dot-ok'
            : isActive
              ? 'vs-status-dot-accent vs-status-dot-breathing'
              : 'vs-status-dot-muted';
      const rawEta = gen?.eta;
      const etaLabel =
        isActive && typeof rawEta === 'string' && rawEta.trim()
          ? rawEta.trim()
          : isActive && typeof rawEta === 'number' && rawEta > 0
            ? rawEta < 60
              ? `~${Math.round(rawEta)}s`
              : `~${Math.ceil(rawEta / 60)} min`
            : null;
      const preview = resolveClipMediaPreview(project, clip);
      const engineLabel = humanizeEmbedToken(gen?.engineId || clip.slot?.recipe?.engineId);
      const recipeLabel = humanizeEmbedToken(
        typeof gen?.recipe === 'string' ? gen.recipe : clip.slot?.recipe?.recipeId,
        true,
      );
      const summary = [gen?.nodeName, engineLabel, recipeLabel].filter(Boolean).join(' · ') || clip.name;
      const statusParts = [stageLabel, pct !== null ? `${pct}%` : null, etaLabel].filter(Boolean);
      return {
        found: true,
        kind: 'generation',
        title: clip.name || clip.slot?.shotId || jobId,
        stageLabel,
        dotClass,
        progressPct: pct,
        etaLabel,
        summary,
        thumbnailUrl: preview.posterUrl,
        isActive,
        isTerminal: !isActive,
        statusLineForHost: statusParts.join(' · '),
      };
    }
  }

  return {
    found: false,
    kind: 'unknown',
    title: shotId || jobId,
    stageLabel: 'Waiting',
    dotClass: 'vs-status-dot-muted',
    progressPct: null,
    etaLabel: null,
    summary: `No active render job matching "${jobId}".`,
    thumbnailUrl: null,
    isActive: false,
    isTerminal: false,
    statusLineForHost: `Waiting · ${jobId}`,
  };
}

// ============================================================================
// 5. References Embed Selector
// ============================================================================

export interface EmbedReferenceItem {
  id: string;
  roleLabel: string;
  caption: string;
  thumbUrl: string | null;
  isGrey: boolean;
  isCamera: boolean;
  pinned: boolean;
}

export interface EmbedReferencesData {
  shotId: string;
  clipId: string | null;
  clipName: string;
  items: EmbedReferenceItem[];
}

export function selectReferencesForEmbed(
  project: ProjectState,
  shotIdParam: string,
  filterRefs?: readonly string[],
): EmbedReferencesData {
  const clip = findClipByShotOrId(project, shotIdParam);
  if (!clip) {
    return {
      shotId: shotIdParam,
      clipId: null,
      clipName: shotIdParam,
      items: [],
    };
  }

  const slug = project.metadata.slug;
  const mediaBin = project.mediaBin ?? [];
  const items: EmbedReferenceItem[] = [];
  const seen = new Set<string>();
  const addPath = (p?: string | null) => {
    if (!p) return true;
    const norm = p.replace(/\\/g, '/').toLowerCase();
    if (seen.has(norm)) return false;
    seen.add(norm);
    return true;
  };

  if (clip.slot) {
    for (const key of clip.slot.keys ?? []) {
      if (!addPath(key.path)) continue;
      items.push({
        id: key.id,
        roleLabel: formatSlotKeyOrdinalLabel(clip.slot, key),
        caption: key.label || key.path.split(/[\\/]/).pop() || key.id,
        thumbUrl: resolveSlotAssetThumbUrl(slug, key.path, mediaBin),
        isGrey: false,
        isCamera: false,
        pinned: false,
      });
    }
    for (let idx = 0; idx < (clip.slot.refs ?? []).length; idx += 1) {
      const ref = clip.slot.refs[idx];
      if (!addPath(ref.path)) continue;
      const isCamera = ref.role.toLowerCase().includes('camera');
      items.push({
        id: `sref-${ref.role}-${idx}`,
        roleLabel: formatSlotRefRoleLabel(ref.role),
        caption: ref.label || ref.path.split(/[\\/]/).pop() || ref.role,
        thumbUrl: isCamera ? null : resolveSlotAssetThumbUrl(slug, ref.path, mediaBin),
        isGrey: false,
        isCamera,
        pinned: Boolean(ref.pinned),
      });
    }
    for (let idx = 0; idx < (clip.slot.guidePasses ?? []).length; idx += 1) {
      const gp = clip.slot.guidePasses[idx];
      if (!gp?.path || !addPath(gp.path)) continue;
      items.push({
        id: `guide-${gp.kind}-${idx}`,
        roleLabel: gp.label || `Guide (${gp.kind})`,
        caption: gp.path.split(/[\\/]/).pop() || gp.kind,
        thumbUrl: resolveSlotAssetThumbUrl(slug, gp.path, mediaBin),
        isGrey: true,
        isCamera: false,
        pinned: false,
      });
    }
  }

  for (const ref of clip.refs ?? []) {
    if (!addPath(ref.path)) continue;
    const isCamera = ref.role === 'camera';
    items.push({
      id: ref.id,
      roleLabel: formatSlotRefRoleLabel(ref.role),
      caption: ref.label || ref.path.split(/[\\/]/).pop() || ref.role,
      thumbUrl: isCamera
        ? null
        : resolveSlotAssetThumbUrl(slug, ref.thumbPath || ref.path, mediaBin),
      isGrey: false,
      isCamera,
      pinned: Boolean(ref.pinned),
    });
  }

  const filterSet =
    Array.isArray(filterRefs) && filterRefs.length > 0
      ? new Set(filterRefs.map((r) => String(r).trim().toLowerCase()))
      : null;

  const finalItems = filterSet
    ? items.filter(
        (it) =>
          filterSet.has(it.id.toLowerCase()) ||
          filterSet.has(it.roleLabel.toLowerCase()) ||
          filterSet.has(it.caption.toLowerCase()),
      )
    : items;

  return {
    shotId: clip.slot?.shotId || clip.id,
    clipId: clip.id,
    clipName: clip.name || shotIdParam,
    items: (finalItems.length > 0 ? finalItems : items).slice(0, 16),
  };
}
