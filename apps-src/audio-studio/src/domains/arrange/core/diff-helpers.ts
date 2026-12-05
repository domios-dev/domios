import type { AutoPoint, Clip, Lane, MasterBus, Pattern } from '../../../shared/contract';
import type { ParsedClip } from './parse';
import { EPS, isZeroEq, LANE_COMP_DEFAULT_ATTACK_MS, LANE_COMP_DEFAULT_RELEASE_MS, midiToPitch, formatPos, formatDuration, formatDb } from './units';

export function sameSource(a: Clip['source'], b: Clip['source']): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'pattern' && b.kind === 'pattern') return a.patternId === b.patternId;
  if (a.kind === 'sample' && b.kind === 'sample') {
    return a.sampleId === b.sampleId && (a.sliceId ?? undefined) === (b.sliceId ?? undefined);
  }
  return false;
}

export function sameEq(a: Lane['eq'] | undefined, b: Lane['eq'] | null | undefined): boolean {
  const normA = a && !isZeroEq(a) ? a : undefined;
  const normB = b && !isZeroEq(b) ? b : undefined;
  if (!normA && !normB) return true;
  if (!normA || !normB) return false;
  return (
    Math.abs(normA.lowDb - normB.lowDb) <= EPS &&
    Math.abs(normA.midDb - normB.midDb) <= EPS &&
    Math.abs(normA.highDb - normB.highDb) <= EPS
  );
}

export function sameOptNum(a: number | undefined, b: number | null | undefined): boolean {
  const normA = a ?? undefined;
  const normB = b ?? undefined;
  if (normA === undefined && normB === undefined) return true;
  if (normA === undefined || normB === undefined) return false;
  return Math.abs(normA - normB) <= EPS;
}

export function sameComp(a: Lane['comp'] | undefined, b: Lane['comp'] | null | undefined): boolean {
  const normA = a ?? undefined;
  const normB = b ?? undefined;
  if (!normA && !normB) return true;
  if (!normA || !normB) return false;
  return (
    Math.abs(normA.thresholdDb - normB.thresholdDb) <= EPS &&
    Math.abs(normA.ratio - normB.ratio) <= EPS &&
    Math.abs((normA.attackMs ?? LANE_COMP_DEFAULT_ATTACK_MS) - (normB.attackMs ?? LANE_COMP_DEFAULT_ATTACK_MS)) <= EPS &&
    Math.abs((normA.releaseMs ?? LANE_COMP_DEFAULT_RELEASE_MS) - (normB.releaseMs ?? LANE_COMP_DEFAULT_RELEASE_MS)) <= EPS
  );
}

export function canonicalObject(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map((key) => `${JSON.stringify(key)}:${canonicalObject(obj[key])}`).join(',')}}`;
}

export function sameGlue(a: MasterBus['glue'] | undefined, b: MasterBus['glue'] | null | undefined): boolean {
  const normA = a ?? undefined;
  const normB = b ?? undefined;
  if (!normA && !normB) return true;
  if (!normA || !normB) return false;
  return Math.abs(normA.thresholdDb - normB.thresholdDb) <= EPS && Math.abs(normA.ratio - normB.ratio) <= EPS;
}

export function sameLimit(a: MasterBus['limit'] | undefined, b: MasterBus['limit'] | null | undefined): boolean {
  const normA = a ?? undefined;
  const normB = b ?? undefined;
  if (!normA && !normB) return true;
  if (!normA || !normB) return false;
  return Math.abs(normA.ceilingDb - normB.ceilingDb) <= EPS;
}

export function sameDrive(a: Lane['drive'] | undefined, b: Lane['drive'] | null | undefined): boolean {
  const normA = a ?? undefined;
  const normB = b ?? undefined;
  if (!normA && !normB) return true;
  if (!normA || !normB) return false;
  return (
    normA.mode === normB.mode &&
    Math.abs(normA.amount - normB.amount) <= EPS &&
    sameOptNum(normA.toneHz, normB.toneHz) &&
    Math.abs((normA.downsample ?? 1) - (normB.downsample ?? 1)) <= EPS
  );
}

export function sameFilter(a: Lane['filter'] | undefined, b: Lane['filter'] | null | undefined): boolean {
  const normA = a ?? undefined;
  const normB = b ?? undefined;
  if (!normA && !normB) return true;
  if (!normA || !normB) return false;
  return (
    normA.mode === normB.mode &&
    Math.abs(normA.cutoffHz - normB.cutoffHz) <= EPS &&
    Math.abs(normA.res - normB.res) <= EPS
  );
}

export function sameChorus(a: Lane['chorus'] | undefined, b: Lane['chorus'] | null | undefined): boolean {
  const x = a ?? undefined, y = b ?? undefined;
  return (!x && !y) || Boolean(x && y && Math.abs(x.rateHz - y.rateHz) <= EPS && Math.abs(x.depthMs - y.depthMs) <= EPS && Math.abs(x.mix - y.mix) <= EPS);
}

export function sameAutoPoints(a: ReadonlyArray<AutoPoint>, b: ReadonlyArray<AutoPoint>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (Math.abs(a[i].beat - b[i].beat) > EPS) return false;
    if (Math.abs(a[i].value - b[i].value) > EPS) return false;
    if (i > 0 && (a[i].curve ?? 'lin') !== (b[i].curve ?? 'lin')) return false;
    if (i > 0 && a[i].expression !== b[i].expression) return false;
  }
  return true;
}

export function formatSourceShort(src: Clip['source']): string {
  if (src.kind === 'pattern') return `pat=${src.patternId}`;
  return src.sliceId ? `smp=${src.sampleId}:${src.sliceId}` : `smp=${src.sampleId}`;
}

export function expectedPatternRange(pat: Pattern): string | undefined {
  if (pat.notes.length === 0) return undefined;
  let minP = pat.notes[0].pitch;
  let maxP = pat.notes[0].pitch;
  for (const n of pat.notes) {
    if (n.pitch < minP) minP = n.pitch;
    if (n.pitch > maxP) maxP = n.pitch;
  }
  return `${midiToPitch(minP)}..${midiToPitch(maxP)}`;
}

export function describeClipSet(oldClip: Clip, nextClip: ParsedClip, sig: readonly [number, number]): string {
  const parts: string[] = [];
  if (oldClip.laneId !== nextClip.laneId) {
    parts.push(`lane ${oldClip.laneId}→${nextClip.laneId}`);
  }
  if (!sameSource(oldClip.source, nextClip.source)) {
    parts.push(`${formatSourceShort(oldClip.source)}→${formatSourceShort(nextClip.source)}`);
  }
  if (Math.abs(oldClip.startBeat - nextClip.startBeat) > EPS) {
    parts.push(`${formatPos(oldClip.startBeat, sig)}→${formatPos(nextClip.startBeat, sig)}`);
  }
  if (Math.abs(oldClip.lengthBeats - nextClip.lengthBeats) > EPS) {
    parts.push(`len ${formatDuration(oldClip.lengthBeats, sig)}→${formatDuration(nextClip.lengthBeats, sig)}`);
  }
  if (Math.abs(oldClip.offsetBeats - nextClip.offsetBeats) > EPS) {
    parts.push(`offset ${formatDuration(oldClip.offsetBeats, sig)}→${formatDuration(nextClip.offsetBeats, sig)}`);
  }
  if (oldClip.loop !== nextClip.loop) {
    parts.push(`loop ${oldClip.loop}→${nextClip.loop}`);
  }
  if (Math.abs(oldClip.gainDb - nextClip.gainDb) > EPS) {
    parts.push(`gain ${formatDb(oldClip.gainDb)}→${formatDb(nextClip.gainDb)}`);
  }
  return `clip.set ${oldClip.id} ${parts.join(' ')}`.trim();
}
