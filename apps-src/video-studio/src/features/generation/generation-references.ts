import { API_ROUTES, type LintIssue } from '../../shared/api-contract';
import type { CameraPathPoint, ClipRef, FrameIndexing, GateConfig, Generation, MediaAsset, ShotCard, TimelineClip } from '../../shared/schema';
import type { GenerationEngineManifest, ResolvedClipRefItem, ResolvedShotCardDisplay, ResolvedShotGateVerdict } from './generation-adapter';
import { humanizeIdentifier } from './generation-labels';

const BASE_REF_ROLE_LABELS: Record<string, string> = {
  original_reference: 'Original reference',
  start_frame: 'Start frame',
  end_frame: 'End frame',
  keyframe: 'Keyframe',
  style: 'Style',
  character: 'Character',
  video: 'Video',
  structure_pass: 'Video',
  structure_video: 'Video',
  camera: 'Camera path',
  camera_path: 'Camera path',
  depth: 'Depth',
  normals: 'Normals',
  mask: 'Mask',
  audio: 'Audio',
  other: 'Reference',
};

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|avif|svg)$/i;
const VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v|mkv)$/i;
const AUDIO_EXT_RE = /\.(wav|mp3|ogg|flac|m4a|aac)$/i;
const CAMERA_EXT_RE = /(\.camera\.json|camera[_-]?path\.json|\.cam\.json)$/i;

// ============================================================================
// Adapter-Driven Read-Only References, Keyframe Mapping & Camera Path Helpers
// ============================================================================

export function resolveRefRoleLabel(
  ref: ClipRef,
  adapter?: GenerationEngineManifest | null,
): string {
  const inputs = adapter?.inputs ?? [];
  const matchedSlot = inputs.find(
    (slot) =>
      (ref.slotId && slot.id === ref.slotId) ||
      slot.id === ref.role ||
      (slot.role && slot.role === ref.role),
  );
  if (matchedSlot) {
    return matchedSlot.name || matchedSlot.label || humanizeIdentifier(matchedSlot.id);
  }
  const key = ref.role.toLowerCase();
  if (BASE_REF_ROLE_LABELS[key]) return BASE_REF_ROLE_LABELS[key];
  return humanizeIdentifier(ref.role);
}

export function formatKeyframeSourceMapping(
  ref: ClipRef,
  frameIndexing?: Partial<FrameIndexing> | null,
): string | null {
  if (ref.keyframeIndex === undefined) return null;
  const seqBase = frameIndexing?.sequenceIndexBase ?? 1;
  const kfBase = frameIndexing?.keyframeIndexBase ?? 0;
  const expectedOffset = seqBase - kfBase;
  const seqFrame =
    ref.sourceSequenceFrame ?? ref.sourceClayFrame ?? ref.keyframeIndex + expectedOffset;
  const kfTag = `kf-f${String(ref.keyframeIndex).padStart(3, '0')}`;
  const seqTag = `seq/${String(seqFrame).padStart(4, '0')}.png`;
  return `${kfTag} -> ${seqTag}`;
}

export function formatCameraPathSummary(ref: ClipRef): string | null {
  const meta = ref.cameraMeta;
  if (!meta) return null;
  const parts: string[] = [];
  const count = meta.frameCount ?? meta.points?.length;
  if (typeof count === 'number' && count > 0) {
    parts.push(`${count} frames`);
  }
  let fovMin = meta.fovMin;
  let fovMax = meta.fovMax;
  if ((fovMin === undefined || fovMax === undefined) && meta.points?.length) {
    const fovs = meta.points
      .map((p) => p.fov)
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    if (fovs.length > 0) {
      fovMin = Math.min(...fovs);
      fovMax = Math.max(...fovs);
    }
  }
  if (typeof fovMin === 'number' && typeof fovMax === 'number') {
    const lo = Math.round(fovMin);
    const hi = Math.round(fovMax);
    parts.push(lo === hi ? `FOV ${lo}°` : `FOV ${lo}–${hi}°`);
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

export function classifyClipRefKind(
  ref: ClipRef,
  mediaBin: readonly MediaAsset[] = [],
): ResolvedClipRefItem['kind'] {
  const roleLower = ref.role.toLowerCase();
  if (roleLower === 'camera' || roleLower === 'camera_path' || CAMERA_EXT_RE.test(ref.path)) {
    return 'camera';
  }
  if (roleLower === 'audio' || AUDIO_EXT_RE.test(ref.path)) {
    return 'audio';
  }
  if (
    roleLower === 'video' ||
    roleLower === 'structure_pass' ||
    roleLower === 'structure_video' ||
    VIDEO_EXT_RE.test(ref.path) ||
    ref.mimeType?.startsWith('video/')
  ) {
    return 'video';
  }
  const linkedAsset = ref.mediaId ? mediaBin.find((m) => m.id === ref.mediaId) : undefined;
  if (linkedAsset?.kind === 'video') return 'video';
  if (linkedAsset?.kind === 'audio') return 'audio';
  if (
    linkedAsset?.kind === 'image' ||
    IMAGE_EXT_RE.test(ref.path) ||
    ref.path.startsWith('data:image/') ||
    ref.mimeType?.startsWith('image/')
  ) {
    return 'image';
  }
  if (
    roleLower === 'original_reference' ||
    roleLower === 'start_frame' ||
    roleLower === 'end_frame' ||
    roleLower === 'keyframe' ||
    roleLower === 'style' ||
    roleLower === 'character' ||
    roleLower === 'depth' ||
    roleLower === 'normals' ||
    roleLower === 'mask'
  ) {
    return 'image';
  }
  return 'other';
}

export function resolveClipRefUrls(
  projectSlug: string,
  ref: ClipRef,
  mediaBin: readonly MediaAsset[] = [],
): { thumbUrl: string | null; previewUrl: string | null } {
  const isDirectUrl = (p?: string) =>
    Boolean(
      p &&
        (p.startsWith('data:') ||
          p.startsWith('blob:') ||
          p.startsWith('http://') ||
          p.startsWith('https://') ||
          p.startsWith('./') ||
          p.startsWith('/')),
    );

  const directThumb = isDirectUrl(ref.thumbPath) ? ref.thumbPath! : null;
  const directPath = isDirectUrl(ref.path) ? ref.path : null;

  const asset =
    (ref.mediaId ? mediaBin.find((m) => m.id === ref.mediaId) : undefined) ??
    mediaBin.find(
      (m) => m.relPath.replace(/\\/g, '/') === ref.path.replace(/\\/g, '/'),
    ) ??
    null;

  if (asset) {
    const streamUrl = API_ROUTES.mediaStream(projectSlug, asset.id);
    const thumbUrl =
      directThumb ||
      (asset.thumbRelPath
        ? API_ROUTES.mediaThumb(projectSlug, asset.id)
        : asset.kind === 'image' || asset.kind === 'generated'
          ? streamUrl
          : null);
    return {
      thumbUrl,
      previewUrl: directPath || streamUrl,
    };
  }

  return {
    thumbUrl: directThumb || (directPath && !CAMERA_EXT_RE.test(directPath) ? directPath : null),
    previewUrl: directPath,
  };
}

export function hasOriginalRefHashMismatch(
  clip: TimelineClip | null,
  refs: readonly ClipRef[],
  lintIssues: readonly LintIssue[] = [],
): boolean {
  const pinnedOrig = refs.find((r) => r.role === 'original_reference');
  if (pinnedOrig?.sha256 && clip) {
    const activeTake = clip.activeTakeId
      ? clip.takes?.find((t) => t.id === clip.activeTakeId)
      : clip.takes?.[clip.takes.length - 1];
    if (activeTake?.originalRefHash && activeTake.originalRefHash !== pinnedOrig.sha256) {
      return true;
    }
    if (
      clip.generation?.originalRefHash &&
      clip.generation.originalRefHash !== pinnedOrig.sha256
    ) {
      return true;
    }
  }
  if (clip) {
    return lintIssues.some(
      (i) => i.code === 'original_reference_hash_mismatch' && i.clipId === clip.id,
    );
  }
  return false;
}

export function resolveClipReferences(params: {
  projectSlug: string;
  clip: TimelineClip | null;
  refs: readonly ClipRef[];
  adapter?: GenerationEngineManifest | null;
  mediaBin?: readonly MediaAsset[];
  frameIndexing?: Partial<FrameIndexing> | null;
  lintIssues?: readonly LintIssue[];
}): ResolvedClipRefItem[] {
  const {
    projectSlug,
    clip,
    refs,
    adapter = null,
    mediaBin = [],
    frameIndexing = null,
    lintIssues = [],
  } = params;

  const seqBase = frameIndexing?.sequenceIndexBase ?? 1;
  const kfBase = frameIndexing?.keyframeIndexBase ?? 0;
  const expectedOffset = seqBase - kfBase;

  const adapterInputs = adapter?.inputs ?? [];
  const getManifestSlotOrder = (ref: ClipRef): number => {
    if (adapterInputs.length === 0) return Number.MAX_SAFE_INTEGER;
    const idx = adapterInputs.findIndex(
      (slot) =>
        (ref.slotId && slot.id === ref.slotId) ||
        slot.id === ref.role ||
        (slot.role && slot.role === ref.role),
    );
    return idx === -1 ? Number.MAX_SAFE_INTEGER : idx;
  };

  const orderedRefs =
    adapterInputs.length > 0
      ? refs
          .map((ref, originalIndex) => ({
            ref,
            originalIndex,
            slotOrder: getManifestSlotOrder(ref),
          }))
          .sort((a, b) =>
            a.slotOrder !== b.slotOrder
              ? a.slotOrder - b.slotOrder
              : a.originalIndex - b.originalIndex,
          )
          .map((entry) => entry.ref)
      : refs;

  const formatOffByOneCopy = (kfIdx: number, expectedSeq: number): string => {
    const fTag = `f${String(kfIdx).padStart(3, '0')}`;
    const seqFile = `seq/${String(expectedSeq).padStart(4, '0')}.png`;
    return `Keyframe kf-${fTag} doesn't match its source frame (${fTag} = ${seqFile}).`;
  };

  return orderedRefs.map((ref) => {
    const roleLabel = resolveRefRoleLabel(ref, adapter);
    const displayName =
      ref.label || ref.path.split(/[\\/]/).pop() || ref.path;
    const isPinnedOriginal =
      ref.role === 'original_reference' && ref.pinned !== false;
    const kind = classifyClipRefKind(ref, mediaBin);
    const { thumbUrl, previewUrl } = resolveClipRefUrls(projectSlug, ref, mediaBin);
    const sourceFrameMapping = formatKeyframeSourceMapping(ref, frameIndexing);

    // Check lint issues (sobel_frame_off_by_one / keyframe_clay_off_by_one) or direct offset mismatch
    let offByOneWarning: string | null = null;
    const matchedLint = lintIssues.find(
      (issue) =>
        (issue.code === 'sobel_frame_off_by_one' ||
          issue.code === 'keyframe_clay_off_by_one') &&
        (!clip || !issue.clipId || issue.clipId === clip.id) &&
        (!issue.details?.refId || issue.details.refId === ref.id),
    );
    if (matchedLint) {
      if (ref.keyframeIndex !== undefined) {
        const expectedSeq = ref.keyframeIndex + expectedOffset;
        offByOneWarning = formatOffByOneCopy(ref.keyframeIndex, expectedSeq);
      } else {
        offByOneWarning =
          matchedLint.message?.trim() ||
          "Keyframe doesn't match its source frame.";
      }
    } else if (ref.keyframeIndex !== undefined) {
      const expectedSeq = ref.keyframeIndex + expectedOffset;
      if (ref.sobelFrameIndex !== undefined && ref.sobelFrameIndex !== expectedSeq) {
        offByOneWarning = formatOffByOneCopy(ref.keyframeIndex, expectedSeq);
      } else {
        const actualSeq = ref.sourceSequenceFrame ?? ref.sourceClayFrame;
        if (actualSeq !== undefined && actualSeq !== expectedSeq) {
          offByOneWarning = formatOffByOneCopy(ref.keyframeIndex, expectedSeq);
        }
      }
    }

    const isRangeOnly = Boolean(
      ref.rangeOnly ||
        (ref.tIn !== undefined && ref.tOut !== undefined) ||
        ref.timeSec !== undefined,
    );

    return {
      ref,
      roleLabel,
      displayName,
      isPinnedOriginal,
      kind,
      thumbUrl,
      previewUrl,
      sourceFrameMapping,
      offByOneWarning,
      cameraSummary: kind === 'camera' ? formatCameraPathSummary(ref) : null,
      cameraPoints: ref.cameraMeta?.points ?? [],
      isRangeOnly,
      rangeTIn: ref.tIn ?? ref.timeSec,
      rangeTOut: ref.tOut ?? ref.tIn ?? ref.timeSec,
    };
  });
}

// ============================================================================
// Shot Card Resolution (100% Generic — Zero Hardcoded Gate Names)
// ============================================================================

export function inferVerdictTone(verdict?: string | null): 'ok' | 'warn' | 'err' | 'muted' {
  if (!verdict) return 'muted';
  const v = verdict.trim().toLowerCase();
  if (/^(pass|passed|approved|ok|go|ready|done)\b/.test(v)) return 'ok';
  if (/^(fail|failed|reject|rejected|block|blocked|no-go|error)\b/.test(v)) return 'err';
  if (/^(warn|warning|review|needs|pending|hold|revise)\b/.test(v)) return 'warn';
  return 'muted';
}

export function resolveShotCardDisplay(
  shotCard: ShotCard | null | undefined,
  generation?: Generation | null,
  configuredGates: readonly GateConfig[] = [],
): ResolvedShotCardDisplay | null {
  if (!shotCard) return null;

  const stage = shotCard.stage?.trim() || null;
  const taskKey = (shotCard.taskKey || shotCard.task)?.trim() || null;
  const verdict =
    (shotCard.verdict || shotCard.criticVerdict || generation?.gateVerdict)?.trim() || null;
  const summary = (shotCard.summary || shotCard.idea)?.trim() || null;
  const ownerAgent = shotCard.ownerAgent?.trim() || null;
  const version = shotCard.version?.trim() || null;
  const notes = shotCard.notes?.trim() || null;

  const gates: ResolvedShotGateVerdict[] = [];
  const seenNames = new Set<string>();

  if (Array.isArray(shotCard.gateVerdicts)) {
    shotCard.gateVerdicts.forEach((entry, idx) => {
      if (!entry?.name || !entry?.verdict) return;
      const key = entry.gateId || `${entry.name}_${idx}`;
      seenNames.add(entry.name.toLowerCase());
      gates.push({
        key,
        name: entry.name,
        stage: entry.stage,
        verdict: entry.verdict,
        tone: inferVerdictTone(entry.verdict),
      });
    });
  } else if (shotCard.gateVerdicts && typeof shotCard.gateVerdicts === 'object') {
    for (const [gateKey, gateVerdict] of Object.entries(shotCard.gateVerdicts)) {
      if (typeof gateVerdict !== 'string' || !gateVerdict.trim()) continue;
      const cfg = configuredGates.find(
        (g) => g.id === gateKey || g.name.toLowerCase() === gateKey.toLowerCase(),
      );
      const displayName = cfg?.name || humanizeIdentifier(gateKey);
      seenNames.add(displayName.toLowerCase());
      gates.push({
        key: gateKey,
        name: displayName,
        stage: cfg?.stage,
        verdict: gateVerdict.trim(),
        tone: inferVerdictTone(gateVerdict),
      });
    }
  }

  // If no explicit gateVerdicts map, map configured gate for current stage if verdict exists
  if (gates.length === 0 && verdict) {
    const matchedGate = stage
      ? configuredGates.find((g) => g.stage.toLowerCase() === stage.toLowerCase())
      : undefined;
    const label = matchedGate?.name || (stage ? `${stage} verdict` : 'Verdict');
    if (!seenNames.has(label.toLowerCase())) {
      gates.push({
        key: matchedGate?.id || 'stage_verdict',
        name: label,
        stage: matchedGate?.stage ?? stage ?? undefined,
        verdict,
        tone: inferVerdictTone(verdict),
      });
    }
  }

  const barSecondLineParts = [stage, taskKey, verdict].filter(
    (p): p is string => Boolean(p),
  );

  return {
    barSecondLine: barSecondLineParts.length > 0 ? barSecondLineParts.join(' · ') : null,
    stage,
    taskKey,
    verdict,
    verdictTone: inferVerdictTone(verdict),
    summary,
    ownerAgent,
    version,
    notes,
    gates,
  };
}

// ============================================================================
// Calm Failure Sentence & Camera SVG Polyline Normalization
// ============================================================================

export function buildCalmGenerationFailureSentence(reason?: string | null): string {
  const raw = (reason || '').replace(/\s+/g, ' ').trim();
  if (!raw) return 'Generation stopped before finishing.';
  const lower = raw.toLowerCase();
  if (lower.includes('out of memory') || lower.includes('oom') || lower.includes('vram')) {
    return 'Generation ran out of GPU memory on the render node.';
  }
  if (lower.includes('timeout') || lower.includes('timed out')) {
    return 'Generation timed out while waiting for the render node.';
  }
  if (lower.includes('econnrefused') || lower.includes('unreachable') || lower.includes('offline')) {
    return 'The configured render node could not be reached.';
  }
  if (lower.includes('cancel')) {
    return 'Generation was cancelled before completion.';
  }
  const firstSentence = raw.split(/(?<=[.!?])\s+/)[0] || raw;
  const clipped =
    firstSentence.length > 140
      ? `${firstSentence.slice(0, 137).trimEnd()}…`
      : firstSentence;
  return /[.!?…]$/.test(clipped) ? clipped : `${clipped}.`;
}

export interface NormalizedSvgCameraPath {
  polylinePoints: string;
  mappedPoints: Array<{ sx: number; sy: number; t?: number; fov?: number }>;
}

export function normalizeCameraPathToSvg(
  points: readonly CameraPathPoint[],
  width = 320,
  height = 180,
  pad = 22,
): NormalizedSvgCameraPath {
  if (!points || points.length === 0) {
    return { polylinePoints: '', mappedPoints: [] };
  }
  const xs = points.map((p) => p.x);
  // Top-view projection uses (x, z) when z is present, otherwise (x, y)
  const ys = points.map((p) => (typeof p.z === 'number' ? p.z : p.y ?? 0));
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const spanX = Math.max(1e-4, maxX - minX);
  const spanY = Math.max(1e-4, maxY - minY);
  const usableW = Math.max(10, width - pad * 2);
  const usableH = Math.max(10, height - pad * 2);
  const scale = Math.min(usableW / spanX, usableH / spanY);
  const offsetX = pad + (usableW - spanX * scale) / 2;
  const offsetY = pad + (usableH - spanY * scale) / 2;

  const mappedPoints = points.map((p, idx) => {
    const sx = Number((offsetX + (xs[idx] - minX) * scale).toFixed(1));
    const sy = Number((height - (offsetY + (ys[idx] - minY) * scale)).toFixed(1));
    return { sx, sy, t: p.t, fov: p.fov };
  });

  return {
    polylinePoints: mappedPoints.map((pt) => `${pt.sx},${pt.sy}`).join(' '),
    mappedPoints,
  };
}
