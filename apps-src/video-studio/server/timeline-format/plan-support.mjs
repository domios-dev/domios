import { EPS, parseTimeVal } from './common.mjs';
import { resolveBarStartSec, resolveDropSec } from './model.mjs';

export function checkLaneKindCompatibility(clip, targetTrack, sourceTrack, mediaById) {
  const isAudioClip =
    sourceTrack?.kind === 'audio' ||
    Boolean(clip.appLink) ||
    mediaById.get(clip.mediaId)?.kind === 'audio';
  const targetIsAudio = targetTrack.kind === 'audio';
  const targetIsCaption = targetTrack.kind === 'caption';
  if (targetIsCaption) return false;
  if (isAudioClip && !targetIsAudio) return false;
  if (!isAudioClip && targetIsAudio) return false;
  return true;
}

export function isLockedMusicClip(project, clip) {
  const lock = project?.musicLock;
  if (!lock || lock.state === 'unlocked') return false;
  if (lock.clipId && clip.id === lock.clipId) return true;
  const media = (project.mediaBin || []).find((m) => m.id === clip.mediaId);
  if (lock.trackPath && media?.relPath && media.relPath === lock.trackPath) return true;
  if (lock.track && (clip.name === lock.track || clip.id === lock.track || media?.name === lock.track)) {
    return true;
  }
  return false;
}

export function coerceParamString(rawVal, paramDef) {
  if (!paramDef) return rawVal;
  switch (paramDef.type) {
    case 'number':
    case 'duration': {
      const cleaned = String(rawVal).replace(/s$/i, '');
      const n = Number(cleaned);
      return Number.isFinite(n) ? n : rawVal;
    }
    case 'bool': {
      if (rawVal === 'true') return true;
      if (rawVal === 'false') return false;
      return rawVal;
    }
    case 'position': {
      if (typeof rawVal === 'string' && rawVal.trim().startsWith('{')) {
        try {
          return JSON.parse(rawVal);
        } catch {
          return rawVal;
        }
      }
      return rawVal;
    }
    default:
      return rawVal;
  }
}

export function resolveAnchorToken(project, anchor, elemId) {
  const ref = anchor.ref;
  const fps = project?.metadata?.fps || 24;
  if (/^bar(\d+)$/i.test(ref)) {
    const barNum = Number(ref.slice(3));
    if (!Number.isInteger(barNum) || barNum < 1) {
      return {
        error: {
          line: anchor.line,
          column: anchor.column,
          elementId: elemId,
          rule: 'anchor_conflict',
          status: 409,
          message: `Invalid bar anchor "@${ref}".`,
        },
      };
    }
    return { sec: resolveBarStartSec(project, barNum) };
  }
  if (/^drop$/i.test(ref)) {
    const dropSec = resolveDropSec(project);
    if (dropSec === null) {
      return {
        error: {
          line: anchor.line,
          column: anchor.column,
          elementId: elemId,
          rule: 'anchor_conflict',
          status: 409,
          message: `Anchor "@drop" cannot be resolved: no music.lock dropFrame or drop marker is set.`,
        },
      };
    }
    return { sec: dropSec };
  }
  const sec = parseTimeVal(ref, fps);
  if (sec === null) {
    return {
      error: {
        line: anchor.line,
        column: anchor.column,
        elementId: elemId,
        rule: 'syntax_error',
        status: 400,
        message: `Invalid anchor "@${ref}" on element "${elemId}".`,
      },
    };
  }
  return { sec };
}

export function resolveFxClipRef(ref, startSec, endSec, project, laneMap, elemIndex) {
  const direct = elemIndex.findClip(ref);
  if (direct) return direct;
  const lane = laneMap.resolveLane(ref);
  if (!lane) return null;
  const clipsOnLane = (project.timeline.clips || []).filter((c) => c.trackId === lane.trackId);
  if (clipsOnLane.length === 0) return null;
  // Prefer a clip overlapping [startSec, endSec]
  const overlapping = clipsOnLane.find(
    (c) => c.startSec + c.durationSec > startSec - EPS && c.startSec < endSec + EPS,
  );
  return overlapping || clipsOnLane[0];
}

export function transitionsEqual(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  const typeA = a.type === 'xfade' ? 'crossfade' : a.type;
  const typeB = b.type === 'xfade' ? 'crossfade' : b.type;
  return (
    typeA === typeB &&
    Math.abs((a.durationSec || 0) - (b.durationSec || 0)) <= 0.01 &&
    (a.direction || undefined) === (b.direction || undefined)
  );
}

export function getLiveReadonlyMetaValue(clip, key, mediaById) {
  switch (key) {
    case 'take.count':
      return clip.slot ? String((clip.slot.takes || []).length) : null;
    case 'take.list':
      return clip.slot ? (clip.slot.takes || []).map((t) => t.id).join(',') : null;
    case 'slot.grid':
      return clip.slot ? `${clip.slot.gridFrames}f` : null;
    case 'gen.status':
      return clip.generation?.status ?? null;
    case 'gen.engine':
      return clip.generation?.engineId ?? null;
    case 'gen.node':
      return clip.generation?.nodeName ?? null;
    case 'gen.gpu':
      return clip.generation?.gpuLabel ?? null;
    case 'gen.progress':
      return clip.generation?.progress !== undefined ? `${clip.generation.progress}%` : null;
    case 'gen.eta':
      return clip.generation?.eta !== undefined ? String(clip.generation.eta) : null;
    case 'gen.queue_pos':
      return clip.generation?.queuePosition !== undefined
        ? String(clip.generation.queuePosition)
        : null;
    case 'link.app':
      return clip.appLink?.app ?? null;
    case 'link.project':
      return clip.appLink?.project ?? null;
    case 'link.rev':
      return clip.appLink?.revision !== undefined ? String(clip.appLink.revision) : null;
    case 'link.latest_rev':
      return clip.appLink?.latestRevision !== undefined
        ? String(clip.appLink.latestRevision)
        : null;
    case 'overlay.id':
      return clip.overlay?.overlayId ?? null;
    case 'overlay.kind':
      return clip.overlay?.manifest?.kind ?? null;
    case 'overlay.dir':
      return clip.overlay?.overlayDir ?? null;
    case 'media':
      return clip.mediaId ? mediaById.get(clip.mediaId)?.relPath ?? null : null;
    case 'status':
      return clip.status ?? null;
    default:
      return null;
  }
}

// ============================================================================
// High-Level Apply Wrapper (integrates atomically with applyOpsBatch)
// ============================================================================
