import { roundSec, formatDur, formatTimecode } from './common.mjs';

export function trackKindToTfKind(track) {
  if (!track) return 'video';
  if (track.kind === 'scene3d') return 'scenes';
  if (track.kind === 'caption') return 'captions';
  if (track.kind === 'overlay') return 'overlay';
  if (track.kind === 'audio') return 'audio';
  const idLower = String(track.id || '').toLowerCase();
  const nameLower = String(track.name || '').toLowerCase();
  if (idLower.endsWith('.depth') || nameLower.includes('depth')) return 'depth';
  if (idLower.endsWith('.clay') || idLower.endsWith('.guide') || nameLower.includes('guide')) {
    return 'guide';
  }
  return 'video';
}

export function buildLaneMap(project) {
  const tracks = [...(project?.timeline?.tracks || [])].sort(
    (a, b) => (a.order ?? 0) - (b.order ?? 0),
  );
  const videoTracks = tracks.filter((t) => t.kind === 'video');
  const sceneTracks = tracks.filter((t) => t.kind === 'scene3d');
  const overlayTracks = tracks.filter((t) => t.kind === 'overlay');
  const audioTracks = tracks.filter((t) => t.kind === 'audio');
  const captionTracks = tracks.filter((t) => t.kind === 'caption');

  const aliasByTrackId = new Map();
  const trackByAlias = new Map();
  const laneOrderByTrackId = new Map();
  const lanes = [];

  let vCounter = 0;
  for (const t of videoTracks) {
    const isSubLane = /^[A-Z]+\d+\.[A-Za-z0-9_-]+$/.test(t.id);
    const alias = isSubLane ? t.id : `V${++vCounter}`;
    aliasByTrackId.set(t.id, alias);
  }
  for (const t of sceneTracks) {
    const alias = `V${++vCounter}`;
    aliasByTrackId.set(t.id, alias);
  }
  overlayTracks.forEach((t, i) => {
    aliasByTrackId.set(t.id, `OV${i + 1}`);
  });
  audioTracks.forEach((t, i) => {
    aliasByTrackId.set(t.id, `A${i + 1}`);
  });
  captionTracks.forEach((t, i) => {
    aliasByTrackId.set(t.id, `C${i + 1}`);
  });

  // Ensure every track gets an alias
  tracks.forEach((t, idx) => {
    if (!aliasByTrackId.has(t.id)) {
      aliasByTrackId.set(t.id, t.id);
    }
    const alias = aliasByTrackId.get(t.id);
    const tfKind = trackKindToTfKind(t);
    laneOrderByTrackId.set(t.id, idx);
    const info = { track: t, trackId: t.id, alias, tfKind, order: idx };
    lanes.push(info);
    trackByAlias.set(alias, info);
    trackByAlias.set(t.id, info);
    trackByAlias.set(alias.toLowerCase(), info);
    trackByAlias.set(t.id.toLowerCase(), info);
  });

  // If project has caption cues in project.captions.tracks but no caption timeline track, synthesize C1
  const activeCapTrack =
    project?.captions?.tracks?.find((t) => t.id === project.captions.activeTrackId) ||
    project?.captions?.tracks?.[0] ||
    null;
  if (activeCapTrack && captionTracks.length === 0) {
    const synTrack = {
      id: activeCapTrack.id || 'cap_en',
      kind: 'caption',
      name: activeCapTrack.label || 'Captions',
      order: tracks.length,
      visible: true,
      muted: false,
      locked: false,
    };
    const info = {
      track: synTrack,
      trackId: synTrack.id,
      alias: 'C1',
      tfKind: 'captions',
      order: tracks.length,
      syntheticCaption: true,
    };
    lanes.push(info);
    aliasByTrackId.set(synTrack.id, 'C1');
    laneOrderByTrackId.set(synTrack.id, tracks.length);
    trackByAlias.set('C1', info);
    trackByAlias.set('c1', info);
    trackByAlias.set(synTrack.id, info);
  }

  return {
    lanes,
    aliasByTrackId,
    trackByAlias,
    laneOrderByTrackId,
    activeCapTrack,
    resolveLane(ref) {
      if (!ref) return null;
      return trackByAlias.get(ref) || trackByAlias.get(String(ref).toLowerCase()) || null;
    },
  };
}

export function buildElementIndex(project) {
  const clips = project?.timeline?.clips || [];
  const shotIdCounts = new Map();
  for (const c of clips) {
    if (c.slot?.shotId) {
      shotIdCounts.set(c.slot.shotId, (shotIdCounts.get(c.slot.shotId) || 0) + 1);
    }
  }

  const tfIdByClipId = new Map();
  const clipByTfId = new Map();
  const clipById = new Map();

  for (const c of clips) {
    clipById.set(c.id, c);
    const shotId = c.slot?.shotId;
    const useShotId = shotId && shotIdCounts.get(shotId) === 1 && !clipById.has(shotId);
    const tfId = useShotId ? shotId : c.id;
    tfIdByClipId.set(c.id, tfId);
    clipByTfId.set(tfId, c);
    clipByTfId.set(c.id, c);
    if (shotId && shotIdCounts.get(shotId) === 1) {
      clipByTfId.set(shotId, c);
    }
  }

  const cueById = new Map();
  const activeCapTrack =
    project?.captions?.tracks?.find((t) => t.id === project.captions.activeTrackId) ||
    project?.captions?.tracks?.[0] ||
    null;
  for (const cue of activeCapTrack?.cues || []) {
    cueById.set(cue.id, { cue, captionTrackId: activeCapTrack.id });
  }

  const fxById = new Map();
  for (const r of project?.timeline?.effectRegions || []) {
    fxById.set(r.id, r);
  }

  return {
    tfIdByClipId,
    clipByTfId,
    clipById,
    cueById,
    fxById,
    getTfId(clip) {
      return tfIdByClipId.get(clip.id) || clip.id;
    },
    findClip(id) {
      return clipByTfId.get(id) || clipById.get(id) || null;
    },
  };
}

export function resolveMusicState(project) {
  const lock = project?.musicLock;
  if (!lock) return { state: 'unlocked', dropBar: null, dropSec: null };
  const state = lock.state || 'locked';
  const fps = lock.fps || project?.metadata?.fps || 24;
  let dropSec = null;
  let dropBar = null;
  if (typeof lock.dropFrame === 'number' && lock.dropFrame > 0) {
    dropSec = roundSec(lock.dropFrame / fps);
    const bpm = project?.beatGrid?.bpm || 120;
    const barDuration = (4 * 60) / bpm;
    dropBar = Math.max(1, Math.round(dropSec / barDuration) + 1);
  }
  return { state, dropBar, dropSec };
}

export function resolveBarStartSec(project, barNum) {
  const bg = project?.beatGrid;
  const beatIdx = Math.round((barNum - 1) * 4);
  if (Array.isArray(bg?.beats) && bg.beats.length > beatIdx && beatIdx >= 0) {
    const pt = bg.beats[beatIdx];
    const fps = bg.fps || project?.metadata?.fps || 24;
    if (typeof pt === 'number') return roundSec(pt);
    if (pt && typeof pt === 'object') {
      if (pt.timeSec !== undefined) return roundSec(pt.timeSec);
      if (pt.frame !== undefined) return roundSec(pt.frame / fps);
    }
  }
  const bpm = bg?.bpm || 120;
  return roundSec(((barNum - 1) * 4 * 60) / bpm);
}

export function resolveDropSec(project) {
  const lock = project?.musicLock;
  if (lock && typeof lock.dropFrame === 'number') {
    const fps = lock.fps || project?.metadata?.fps || 24;
    return roundSec(lock.dropFrame / fps);
  }
  const dropMarker = (project?.markers || []).find((m) => /\bdrop\b/i.test(m.label || ''));
  if (dropMarker) return roundSec(dropMarker.timeSec);
  return null;
}

export function getProjectTotalDuration(project) {
  let maxEnd = 0;
  for (const c of project?.timeline?.clips || []) {
    maxEnd = Math.max(maxEnd, (c.startSec || 0) + (c.durationSec || 0));
  }
  const activeCap =
    project?.captions?.tracks?.find((t) => t.id === project.captions.activeTrackId) ||
    project?.captions?.tracks?.[0];
  for (const cue of activeCap?.cues || []) {
    maxEnd = Math.max(maxEnd, cue.endSec || 0);
  }
  return roundSec(maxEnd > 0 ? maxEnd : project?.metadata?.durationSec || 0);
}

// ============================================================================
// Lightweight Lint Collector (for # lint footer)
// ============================================================================

export function collectLightweightLint(project, laneMap, elemIndex) {
  const issues = [];
  const clipsByTrack = new Map();
  for (const c of project?.timeline?.clips || []) {
    const arr = clipsByTrack.get(c.trackId) || [];
    arr.push(c);
    clipsByTrack.set(c.trackId, arr);
  }
  for (const [trackId, list] of clipsByTrack.entries()) {
    const lane = laneMap.aliasByTrackId.get(trackId) || trackId;
    const sorted = [...list].sort((a, b) => a.startSec - b.startSec);
    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1];
      const cur = sorted[i];
      const prevEnd = roundSec(prev.startSec + prev.durationSec);
      const diff = roundSec(cur.startSec - prevEnd);
      if (diff > 0.05) {
        issues.push(
          `gap (${formatDur(diff)} between ${elemIndex.getTfId(prev)} and ${elemIndex.getTfId(cur)} on ${lane} at ${formatTimecode(prevEnd)})`,
        );
      } else if (diff < -0.02) {
        issues.push(
          `overlap (${formatDur(Math.abs(diff))} between ${elemIndex.getTfId(prev)} and ${elemIndex.getTfId(cur)} on ${lane})`,
        );
      }
    }
  }
  return issues;
}

// ============================================================================
// Element Formatting (overview / cut / full)
// ============================================================================
