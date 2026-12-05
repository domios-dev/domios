import type { Clip, Ask, Lane, MasterBus, Pattern, ProjectDoc, Section } from '../../../shared/contract';
import { formatSelectionLabel } from './selection-label';
import { beatsPerBar, beatsToBarBeat, EPS, formatComp, formatChorus, formatDb, formatDecimal, formatDrive, formatDuration, formatEq, formatFilter, formatGlue, formatPos, formatVelocity, isZeroEq, midiToPitch, quoteString } from './units';

import type { RenderStateInfo } from './print';

const LEGEND_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

function clipSourceKey(clip: Clip): string {
  if (clip.source.kind === 'pattern') return clip.source.patternId;
  return clip.source.sliceId ? `${clip.source.sampleId}:${clip.source.sliceId}` : clip.source.sampleId;
}

export function buildLegend(clips: readonly Clip[]): {
  charForKey: Map<string, string>;
  entries: Array<{ ch: string; key: string }>;
} {
  const charForKey = new Map<string, string>();
  const entries: Array<{ ch: string; key: string }> = [];
  let idx = 0;
  for (const clip of clips) {
    const key = clipSourceKey(clip);
    if (!charForKey.has(key)) {
      const ch = idx < LEGEND_CHARS.length ? LEGEND_CHARS[idx] : '*';
      idx += 1;
      charForKey.set(key, ch);
      entries.push({ ch, key });
    }
  }
  return { charForKey, entries };
}

export function computeGridBarsPerChar(barCount: number): number {
  return Math.max(1, Math.ceil(barCount / 64));
}

export function renderLaneBarGrid(
  laneId: string,
  clips: readonly Clip[],
  startBar: number,
  endBar: number, // exclusive
  sig: readonly [number, number],
  charForKey: Map<string, string>,
  barsPerChar: number,
): string {
  const bpb = beatsPerBar(sig);
  const laneClips = clips.filter((c) => c.laneId === laneId);
  let cells = '';
  for (let bar = startBar; bar < endBar; bar += barsPerChar) {
    const cellStartBeat = (bar - 1) * bpb;
    const cellEndBeat = (Math.min(endBar, bar + barsPerChar) - 1) * bpb;
    const hitChars = new Set<string>();
    for (const c of laneClips) {
      const cEnd = c.startBeat + c.lengthBeats;
      if (c.startBeat < cellEndBeat - EPS && cellStartBeat < cEnd - EPS) {
        hitChars.add(charForKey.get(clipSourceKey(c)) ?? '*');
      }
    }
    if (hitChars.size === 0) cells += '.';
    else if (hitChars.size === 1) cells += [...hitChars][0];
    else cells += '+';
  }
  return `  |${cells}|`;
}

export function formatHeaderLine(doc: ProjectDoc): string {
  const [n, d] = doc.tempo.sig;
  return `@project ${doc.slug} rev ${doc.revision} bpm ${formatDecimal(doc.tempo.bpm, 2)} sig ${n}/${d} bars ${doc.bars} sr ${doc.sampleRate}`;
}

export function formatSectionLine(sec: Section, sig: readonly [number, number]): string {
  return `section ${sec.id} ${quoteString(sec.name)} ${formatPos(sec.startBeat, sig)}..${formatPos(sec.endBeat, sig)}`;
}

export function formatMasterLine(master: MasterBus | undefined): string | null {
  if (!master) return null;
  const parts: string[] = ['master'];
  if (master.gainDb !== undefined && Math.abs(master.gainDb) > EPS) {
    parts.push(`gain=${formatDb(master.gainDb)}`);
  }
  if (master.eq && !isZeroEq(master.eq)) {
    parts.push(`eq=${formatEq(master.eq)}`);
  }
  if (master.mb) {
    const band = (b: NonNullable<MasterBus['mb']>['low']) => `${b.thresholdDb}:${b.ratio}:${b.attackMs}:${b.releaseMs}`;
    parts.push(`mb=${master.mb.lowHz}/${master.mb.highHz},${band(master.mb.low)},${band(master.mb.mid)},${band(master.mb.high)}`);
  }
  if (master.clip) parts.push(`clip=${master.clip.ceilingDb}:${master.clip.knee}`);
  if (master.pump) parts.push(`pump=${master.pump.source}:${master.pump.depth}:${master.pump.attackMs}:${master.pump.releaseMs}`);
  if (master.punch) parts.push(`punch=${master.punch.attack}:${master.punch.sustain}`);
  if (master.parallel) parts.push(`parallel=${master.parallel.thresholdDb}:${master.parallel.ratio}:${master.parallel.mix}`);
  if (master.glue) {
    parts.push(`glue=${formatGlue(master.glue)}`);
  }
  if (master.limit) {
    parts.push(`limit=${formatDecimal(master.limit.ceilingDb, 2)}`);
  }
  if (master.targetLufs !== undefined) {
    parts.push(`target=${formatDecimal(master.targetLufs, 2)}`);
  }
  if (master.width !== undefined) parts.push(`width=${formatDecimal(master.width, 2)}`);
  if (master.tape !== undefined) parts.push(`tape=${formatDecimal(master.tape, 2)}`);
  if (master.noiseDb !== undefined) parts.push(`noise=${formatDb(master.noiseDb)}`);
  return parts.length > 1 ? parts.join(' ') : null;
}

export function formatBusLines(buses: ProjectDoc['buses']): string[] {
  if (!buses) return [];
  const lines: string[]=[];
  if(buses.reverb){const b=buses.reverb;lines.push(`bus reverb type=${b.type} decay=${formatDecimal(b.decay,2)} predelay=${formatDecimal(b.predelayMs,2)}ms damp=${formatDecimal(b.damp,3)} hpf=${formatDecimal(b.hpfHz,2)}Hz gain=${formatDb(b.mixGainDb)} size=${formatDecimal(b.size,3)}`);}
  if(buses.delay){const b=buses.delay;lines.push(`bus delay time=${b.division} feedback=${formatDecimal(b.feedback,3)} tone=${formatDecimal(b.toneHz,2)}Hz pingpong=${b.pingpong}`);}
  return lines;
}

export function formatLaneLine(lane: Lane, includeFx: boolean): string {
  const parts = ['lane', lane.id, quoteString(lane.name), lane.kind];
  if (lane.instrumentId) parts.push(`inst=${lane.instrumentId}`);
  if (Math.abs(lane.gainDb) > EPS) parts.push(`gain=${formatDb(lane.gainDb)}`);
  if (Math.abs(lane.pan) > EPS) parts.push(`pan=${formatDecimal(lane.pan, 2)}`);
  if (lane.mute) parts.push('mute');
  if (lane.solo) parts.push('solo');
  if (includeFx) {
    if (lane.eq && !isZeroEq(lane.eq)) parts.push(`eq=${formatEq(lane.eq)}`);
    if (lane.hpfHz !== undefined) parts.push(`hpf=${formatDecimal(lane.hpfHz, 2)}`);
    if (lane.drive) parts.push(`drive=${formatDrive(lane.drive)}`);
    if (lane.filter) parts.push(`filter=${formatFilter(lane.filter)}`);
    if (lane.chorus) parts.push(`chorus=${formatChorus(lane.chorus)}`);
    if (lane.comp) parts.push(`comp=${formatComp(lane.comp)}`);
    if (lane.sends && (lane.sends.reverb !== undefined || lane.sends.delay !== undefined)) parts.push(`send=reverb:${formatDecimal(lane.sends.reverb ?? 0, 3)},delay:${formatDecimal(lane.sends.delay ?? 0, 3)}`);
    if (lane.duck) parts.push(`duck=${lane.duck.sourceLaneId}:${formatDecimal(lane.duck.depth,3)}:${formatDecimal(lane.duck.releaseMs,2)}`);
  }
  return parts.join(' ');
}

export function formatClipLine(clip: Clip, sig: readonly [number, number]): string {
  const src =
    clip.source.kind === 'pattern'
      ? `pat=${clip.source.patternId}`
      : `smp=${clip.source.sampleId}${clip.source.sliceId ? `:${clip.source.sliceId}` : ''}`;
  const parts = [
    `  clip`,
    clip.id,
    src,
    formatPos(clip.startBeat, sig),
    `len=${formatDuration(clip.lengthBeats, sig)}`,
  ];
  if (Math.abs(clip.offsetBeats) > EPS) {
    parts.push(`offset=${formatDuration(clip.offsetBeats, sig)}`);
  }
  if (clip.loop) parts.push('loop');
  if (Math.abs(clip.gainDb) > EPS) parts.push(`gain=${formatDb(clip.gainDb)}`);
  return parts.join(' ');
}

export function formatPatternLine(pat: Pattern, sig: readonly [number, number]): string {
  const parts = ['pattern', pat.id, quoteString(pat.name)];
  if (pat.instrumentId) parts.push(`inst=${pat.instrumentId}`);
  parts.push(`len=${formatDuration(pat.lengthBeats, sig)}`);
  parts.push(`notes=${pat.notes.length}`);
  if (pat.notes.length > 0) {
    let minP = pat.notes[0].pitch;
    let maxP = pat.notes[0].pitch;
    for (const n of pat.notes) {
      if (n.pitch < minP) minP = n.pitch;
      if (n.pitch > maxP) maxP = n.pitch;
    }
    parts.push(`range=${midiToPitch(minP)}..${midiToPitch(maxP)}`);
  }
  return parts.join(' ');
}

function findKitSliceAnnotation(doc: ProjectDoc, pat: Pattern, pitch: number): string | null {
  const instId = pat.instrumentId;
  if (!instId) return null;
  const inst = doc.instruments.find((i) => i.id === instId);
  if (!inst || inst.engine !== 'sampler') return null;
  const pitchName = midiToPitch(pitch);
  const direct = inst.params[`map.${pitchName}`];
  let sliceId: string | undefined;
  if (typeof direct === 'string') {
    sliceId = direct;
  } else if (inst.params.map && typeof inst.params.map === 'object' && !Array.isArray(inst.params.map)) {
    const entry = (inst.params.map as Record<string, { slice?: string }>)[pitchName];
    if (entry?.slice) sliceId = entry.slice;
  }
  if (!sliceId) return null;
  for (const smp of doc.samples) {
    const slc = smp.slices.find((s) => s.id === sliceId);
    if (slc) {
      return slc.name ? `${slc.id} ${slc.name}` : slc.id;
    }
  }
  return sliceId;
}

export function formatNoteLine(doc: ProjectDoc, pat: Pattern, note: Pattern['notes'][number]): string {
  const sig = doc.tempo.sig;
  const base = `  ${note.id} ${midiToPitch(note.pitch)} ${formatPos(note.startBeat, sig)} ${formatDuration(note.durBeats, sig)} v${formatVelocity(note.velocity)}${note.pitchExpression !== undefined ? ` pitchExpr=${encodeURIComponent(note.pitchExpression)}` : ''}`;
  const ann = findKitSliceAnnotation(doc, pat, note.pitch);
  return ann ? `${base}  # ${ann}` : base;
}

export function formatAskPin(cmt: Ask, sig: readonly [number, number]): string {
  const label = formatSelectionLabel(cmt.selection, sig);
  return `# ▲ ${cmt.id} ${cmt.status} ${label} ${quoteString(cmt.question)}`;
}

export function formatRenderStateLine(rs: RenderStateInfo): string {
  return `# saved rev ${rs.savedRev} render rev ${rs.renderRev} ${rs.status} mix=${rs.mixPath}`;
}

export function clipStartBar(clip: Clip, sig: readonly [number, number]): number {
  return beatsToBarBeat(clip.startBeat, sig).bar;
}

