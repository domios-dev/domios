import type {
  AutomationLane,
  Clip,
  Ask,
  Lane,
  MasterBus,
  Pattern,
  ProjectDoc,
  ProjectWithAsks,
  Section,
} from '../../../shared/contract';
import { formatSelectionLabel } from './selection-label';
import {
  beatsPerBar,
  beatsToBarBeat,
  EPS,
  formatAutoLine,
  formatComp,
  formatChorus,
  formatDb,
  formatDecimal,
  formatDrive,
  formatDuration,
  formatEq,
  formatFilter,
  formatGlue,
  formatPos,
  formatVelocity,
  isZeroEq,
  midiToPitch,
  quoteString,
} from './units';

export type DetailLevel = 'overview' | 'arrangement' | 'full';

export interface RenderStateInfo {
  savedRev: number;
  renderRev: number;
  status: 'current' | 'stale' | 'rendering' | 'none';
  mixPath: string;
}

export interface PrintOptions {
  asks?: Ask[];
  detail?: DetailLevel;
  bars?: [number, number]; // 1-based inclusive start, exclusive end
  lanes?: string[];
  pattern?: string;
  section?: string;
  show?: string;
  page?: number; // 1-based
  maxLines?: number;
  maxChars?: number;
  noDegrade?: boolean;
  renderState?: RenderStateInfo;
}

export interface PrintWindowMeta {
  startBar: number;
  endBar: number; // exclusive
  totalEndBar: number; // doc.bars + 1
  page: number;
  totalPages: number;
  lanesShown: number;
  lanesTotal: number;
  clipsShown: number;
  clipsTotal: number;
}

export interface PrintSuccess {
  ok: true;
  text: string;
  lines: number;
  chars: number;
  detail: DetailLevel;
  degraded: string | null;
  window?: PrintWindowMeta;
  nextCmd?: string;
}

export interface PrintError {
  ok: false;
  rule: 'budget_exceeded' | 'unknown_id' | 'invalid_value';
  status: number;
  message: string;
  suggestedFlags?: string;
  linesNeeded?: number;
  charsNeeded?: number;
}

export type PrintResult = PrintSuccess | PrintError;

const DEFAULT_MAX_LINES = 80;
const DEFAULT_MAX_CHARS = 8000;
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

function formatHeaderLine(doc: ProjectDoc): string {
  const [n, d] = doc.tempo.sig;
  return `@project ${doc.slug} rev ${doc.revision} bpm ${formatDecimal(doc.tempo.bpm, 2)} sig ${n}/${d} bars ${doc.bars} sr ${doc.sampleRate}`;
}

function formatSectionLine(sec: Section, sig: readonly [number, number]): string {
  return `section ${sec.id} ${quoteString(sec.name)} ${formatPos(sec.startBeat, sig)}..${formatPos(sec.endBeat, sig)}`;
}

function formatMasterLine(master: MasterBus | undefined): string | null {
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

function formatBusLines(buses: ProjectDoc['buses']): string[] {
  if (!buses) return [];
  const lines: string[]=[];
  if(buses.reverb){const b=buses.reverb;lines.push(`bus reverb type=${b.type} decay=${formatDecimal(b.decay,2)} predelay=${formatDecimal(b.predelayMs,2)}ms damp=${formatDecimal(b.damp,3)} hpf=${formatDecimal(b.hpfHz,2)}Hz gain=${formatDb(b.mixGainDb)} size=${formatDecimal(b.size,3)}`);}
  if(buses.delay){const b=buses.delay;lines.push(`bus delay time=${b.division} feedback=${formatDecimal(b.feedback,3)} tone=${formatDecimal(b.toneHz,2)}Hz pingpong=${b.pingpong}`);}
  return lines;
}

function formatLaneLine(lane: Lane, includeFx: boolean): string {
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

function formatClipLine(clip: Clip, sig: readonly [number, number]): string {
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

function formatPatternLine(pat: Pattern, sig: readonly [number, number]): string {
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

function formatNoteLine(doc: ProjectDoc, pat: Pattern, note: Pattern['notes'][number]): string {
  const sig = doc.tempo.sig;
  const base = `  ${note.id} ${midiToPitch(note.pitch)} ${formatPos(note.startBeat, sig)} ${formatDuration(note.durBeats, sig)} v${formatVelocity(note.velocity)}${note.pitchExpression !== undefined ? ` pitchExpr=${encodeURIComponent(note.pitchExpression)}` : ''}`;
  const ann = findKitSliceAnnotation(doc, pat, note.pitch);
  return ann ? `${base}  # ${ann}` : base;
}

function formatAskPin(cmt: Ask, sig: readonly [number, number]): string {
  const label = formatSelectionLabel(cmt.selection, sig);
  return `# ▲ ${cmt.id} ${cmt.status} ${label} ${quoteString(cmt.question)}`;
}

function formatRenderStateLine(rs: RenderStateInfo): string {
  return `# saved rev ${rs.savedRev} render rev ${rs.renderRev} ${rs.status} mix=${rs.mixPath}`;
}

function clipStartBar(clip: Clip, sig: readonly [number, number]): number {
  return beatsToBarBeat(clip.startBeat, sig).bar;
}

interface RenderSlice {
  detail: DetailLevel;
  startBar: number;
  endBar: number; // exclusive
  lanes: Lane[];
  clips: Clip[];
  automation?: AutomationLane[];
  sections: Section[];
  patterns: Pattern[];
  asks: Ask[];
  elidedPatternIds: Set<string>;
  degraded: string | null;
  windowMeta?: PrintWindowMeta;
  forceFullPatternId?: string;
  includeSections: boolean;
  includeAsks: boolean;
  focusAsk?: string;
}

function renderLines(
  doc: ProjectDoc,
  slice: RenderSlice,
  maxLines: number,
  renderState?: RenderStateInfo,
): { lines: string[]; nextCmd?: string } {
  const sig = doc.tempo.sig;
  const lines: string[] = [];
  lines.push('@aus-arr 1');
  lines.push(formatHeaderLine(doc));
  if (slice.detail !== 'overview') {
    const masterLine = formatMasterLine(doc.master);
    if (masterLine) lines.push(masterLine);
    lines.push(...formatBusLines(doc.buses));
  }
  if (renderState) {
    lines.push(formatRenderStateLine(renderState));
  }

  let nextCmd: string | undefined;

  if (slice.degraded) {
    lines.push(`# degraded=${slice.degraded} (budget ${maxLines} lines)`);
  }

  if (slice.focusAsk) {
    lines.push(slice.focusAsk);
  }

  if (slice.windowMeta) {
    const w = slice.windowMeta;
    let nextPart = '';
    if (w.page < w.totalPages) {
      nextCmd = `aus arrange --page ${w.page + 1}`;
      nextPart = ` next=${quoteString(nextCmd)}`;
    }
    const pagePart = w.totalPages > 1 ? `, page ${w.page}/${w.totalPages}` : '';
    lines.push(
      `# window bars ${w.startBar}..${w.endBar} of ${w.totalEndBar}, lanes ${w.lanesShown}/${w.lanesTotal}, clips ${w.clipsShown}/${w.clipsTotal}${pagePart} detail=${slice.detail}${nextPart}`,
    );
  }

  // Reserve slot for overview header line (we'll fill exact line count once body is built)
  let overviewHeaderIndex = -1;
  let legendText = '';
  let barsPerChar = 1;
  let legendMap = new Map<string, string>();
  if (slice.detail === 'overview') {
    const { charForKey, entries } = buildLegend(doc.clips);
    legendMap = charForKey;
    barsPerChar = computeGridBarsPerChar(slice.endBar - slice.startBar);
    legendText = entries.map((e) => `${e.ch}=${e.key}`).join(' ');
    overviewHeaderIndex = lines.length;
    lines.push(''); // placeholder
  }

  if (slice.elidedPatternIds.size > 0) {
    const firstElided = [...slice.elidedPatternIds][0];
    nextCmd = `aus arrange --pattern ${firstElided}`;
    lines.push(`# next=${quoteString(nextCmd)}`);
  }

  // Sections
  if (slice.includeSections) {
    for (const sec of slice.sections) {
      lines.push(formatSectionLine(sec, sig));
    }
  }

  // Lanes + clips (or overview bar grid)
  const clipsByLane = new Map<string, Clip[]>();
  for (const c of slice.clips) {
    let arr = clipsByLane.get(c.laneId);
    if (!arr) {
      arr = [];
      clipsByLane.set(c.laneId, arr);
    }
    arr.push(c);
  }
  for (const arr of clipsByLane.values()) {
    arr.sort((a, b) => a.startBeat - b.startBeat || a.id.localeCompare(b.id));
  }

  const includeFx = slice.detail !== 'overview';
  for (const lane of slice.lanes) {
    lines.push(formatLaneLine(lane, includeFx));
    if (slice.detail === 'overview') {
      lines.push(
        renderLaneBarGrid(
          lane.id,
          doc.clips,
          slice.startBar,
          slice.endBar,
          sig,
          legendMap,
          barsPerChar,
        ),
      );
    } else {
      const laneClips = clipsByLane.get(lane.id) ?? [];
      for (const clip of laneClips) {
        lines.push(formatClipLine(clip, sig));
      }
    }
  }

  // Automation lines (A20, printed in arrangement and full detail)
  if (slice.detail !== 'overview' && slice.automation && slice.automation.length > 0) {
    for (const autoLane of slice.automation) {
      lines.push(formatAutoLine(autoLane, sig));
    }
  }

  // Patterns (+ lyrics in arrangement/full, + notes if full or --pattern)
  for (const pat of slice.patterns) {
    lines.push(formatPatternLine(pat, sig));
    const showNotes = slice.detail === 'full' || slice.forceFullPatternId === pat.id;
    const showLyrics = slice.detail !== 'overview' || slice.forceFullPatternId === pat.id;
    if (showLyrics && pat.lyrics && pat.lyrics.trim().length > 0) {
      lines.push(`  lyrics ${quoteString(pat.lyrics)}`);
    }
    if (showNotes) {
      if (slice.elidedPatternIds.has(pat.id)) {
        lines.push(`  ~notes ${pat.id} ${pat.notes.length} elided`);
      } else {
        const sortedNotes = [...pat.notes].sort(
          (a, b) => a.startBeat - b.startBeat || a.pitch - b.pitch || a.id.localeCompare(b.id),
        );
        for (const note of sortedNotes) {
          lines.push(formatNoteLine(doc, pat, note));
        }
      }
    }
  }

  // Comments
  if (slice.includeAsks) {
    if (slice.detail === 'overview') {
      const openCount = slice.asks.filter((c) => c.status === 'open').length;
      if (openCount > 0 || slice.asks.length > 0) {
        lines.push(`# asks: ${openCount} open`);
      }
    } else {
      for (const cmt of slice.asks) {
        lines.push(formatAskPin(cmt, sig));
      }
    }
  }

  if (overviewHeaderIndex !== -1) {
    const unit = barsPerChar === 1 ? '1 bar' : `${barsPerChar} bars`;
    const legendPart = legendText ? `  legend ${legendText}` : '';
    lines[overviewHeaderIndex] =
      `# detail=overview lines ${lines.length}/${maxLines} grid: 1 char = ${unit}${legendPart}`;
  }

  return { lines, nextCmd };
}

function fitsBudget(lines: string[], maxLines: number, maxChars: number): boolean {
  if (lines.length > maxLines) return false;
  const chars = lines.join('\n').length;
  return chars <= maxChars;
}

function buildResult(
  lines: string[],
  detail: DetailLevel,
  degraded: string | null,
  windowMeta?: PrintWindowMeta,
  nextCmd?: string,
): PrintSuccess {
  const text = lines.join('\n');
  return {
    ok: true,
    text,
    lines: lines.length,
    chars: text.length,
    detail,
    degraded,
    ...(windowMeta ? { window: windowMeta } : {}),
    ...(nextCmd ? { nextCmd } : {}),
  };
}

function patternsReferencedByClips(doc: ProjectDoc, clips: readonly Clip[]): Pattern[] {
  const ids = new Set<string>();
  for (const c of clips) {
    if (c.source.kind === 'pattern') ids.add(c.source.patternId);
  }
  return doc.patterns.filter((p) => ids.has(p.id));
}

function asksInWindow(
  doc: ProjectWithAsks,
  startBar: number,
  endBar: number,
  laneIds: Set<string>,
  clipIds: Set<string>,
  isFullScope: boolean,
): Ask[] {
  if (isFullScope) return doc.asks;
  const bpb = beatsPerBar(doc.tempo.sig);
  const wStart = (startBar - 1) * bpb;
  const wEnd = (endBar - 1) * bpb;
  return doc.asks.filter((c) => {
    const sel = c.selection;
    if (sel.kind === 'time_range') {
      const overlapsTime = sel.startBeat < wEnd - EPS && wStart < sel.endBeat - EPS;
      if (!overlapsTime) return false;
      if (sel.laneIds && sel.laneIds.length > 0) {
        return sel.laneIds.some((id) => laneIds.has(id));
      }
      return true;
    }
    if (sel.kind === 'clip') return clipIds.has(sel.clipId);
    if (sel.kind === 'notes') return sel.clipId ? clipIds.has(sel.clipId) : true;
    return false;
  });
}

function sectionsInBarWindow(doc: ProjectDoc, startBar: number, endBar: number): Section[] {
  const bpb = beatsPerBar(doc.tempo.sig);
  const wStart = (startBar - 1) * bpb;
  const wEnd = (endBar - 1) * bpb;
  return doc.sections.filter((s) => s.startBeat < wEnd - EPS && wStart < s.endBeat - EPS);
}

interface PageSpec {
  startBar: number;
  endBar: number; // exclusive
  lanes: Lane[];
  clips: Clip[];
  automation?: AutomationLane[];
  sections: Section[];
  patterns: Pattern[];
}

/**
 * Computes deterministic disjoint pages across (barWindow × laneSlice) so that:
 * - Every page fits strictly within maxLines and maxChars
 * - Every clip in `candidateClips` appears on EXACTLY ONE page (no duplicates, no misses)
 */
function buildPages(
  doc: ProjectDoc,
  detail: DetailLevel,
  rangeStartBar: number,
  rangeEndBar: number, // exclusive
  candidateLanes: Lane[],
  candidateClips: Clip[],
  maxLines: number,
  maxChars: number,
  degraded: string | null,
  renderState?: RenderStateInfo,
  focusAsk?: string,
): PageSpec[] {
  const sig = doc.tempo.sig;
  const totalEndBar = doc.bars + 1;
  const pages: PageSpec[] = [];

  const measurePage = (spec: PageSpec, pageNum: number, totalPagesEst: number): string[] => {
    const meta: PrintWindowMeta = {
      startBar: spec.startBar,
      endBar: spec.endBar,
      totalEndBar,
      page: pageNum,
      totalPages: totalPagesEst,
      lanesShown: spec.lanes.length,
      lanesTotal: doc.lanes.length,
      clipsShown: spec.clips.length,
      clipsTotal: doc.clips.length,
    };
    const { lines } = renderLines(
      doc,
      {
        detail,
        startBar: spec.startBar,
        endBar: spec.endBar,
        lanes: spec.lanes,
        clips: spec.clips,
        sections: spec.sections,
        patterns: spec.patterns,
        asks: [],
        elidedPatternIds: new Set(),
        degraded,
        windowMeta: meta,
        includeSections: spec.sections.length > 0,
        includeAsks: false,
        focusAsk,
      },
      maxLines,
      renderState,
    );
    return lines;
  };

  // Helper to check if a single (barWindow, laneSlice) fits in budget (with conservative header length for page 999/999)
  const makeSpec = (sBar: number, eBar: number, lanes: Lane[], includeSections: boolean): PageSpec => {
    const laneSet = new Set(lanes.map((l) => l.id));
    const clips = candidateClips.filter((c) => {
      const sb = clipStartBar(c, sig);
      return sb >= sBar && sb < eBar && laneSet.has(c.laneId);
    });
    const patterns = patternsReferencedByClips(doc, clips);
    const sections = includeSections ? sectionsInBarWindow(doc, sBar, eBar) : [];
    return { startBar: sBar, endBar: eBar, lanes, clips, sections, patterns };
  };

  const fitsSpec = (spec: PageSpec): boolean => {
    const lines = measurePage(spec, 99, 999);
    return fitsBudget(lines, maxLines, maxChars);
  };

  let curBar = rangeStartBar;
  while (curBar < rangeEndBar) {
    // Try packing as many whole bars as fit with ALL candidateLanes
    const singleBarAllLanes = makeSpec(curBar, curBar + 1, candidateLanes, true);
    if (fitsSpec(singleBarAllLanes)) {
      let bestEnd = curBar + 1;
      // Exponential search + binary search for largest endBar that fits
      let step = 1;
      while (bestEnd + step <= rangeEndBar && fitsSpec(makeSpec(curBar, bestEnd + step, candidateLanes, true))) {
        bestEnd += step;
        step *= 2;
      }
      let lo = bestEnd;
      let hi = Math.min(rangeEndBar, bestEnd + step);
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (fitsSpec(makeSpec(curBar, mid, candidateLanes, true))) {
          lo = mid;
        } else {
          hi = mid - 1;
        }
      }
      pages.push(makeSpec(curBar, lo, candidateLanes, true));
      curBar = lo;
      continue;
    }

    // All lanes don't fit even for 1 bar! Partition candidateLanes into disjoint lane slices
    // and try packing multiple whole bars per lane slice (Wait: to guarantee bar windows are aligned,
    // first pick a bar window size that keeps each lane slice comfortably full, or slice lanes for a bar chunk!).
    // Even better: slice candidateLanes into disjoint lane groups G_1..G_r for the full [curBar, chunkEnd) window!
    // Choose a bar chunk starting from curBar: if 1 lane fits across all remaining bars, pack as many lanes & bars as possible.
    // Cleanest invariant: for a fixed bar interval [curBar, chunkEnd), partition candidateLanes into disjoint groups G_1..G_r.
    // Pick chunkEnd as large as possible such that at least 1 lane fits; or if even 1 lane across [curBar, rangeEndBar) doesn't fit, shrink chunkEnd down to curBar + 1.
    let chunkEnd = rangeEndBar;
    // Check if the heaviest single lane fits across [curBar, chunkEnd)
    const maxClipsFitForSingleLane = (eBar: number): boolean => {
      for (const lane of candidateLanes) {
        if (!fitsSpec(makeSpec(curBar, eBar, [lane], false))) return false;
      }
      return true;
    };

    if (!maxClipsFitForSingleLane(chunkEnd)) {
      let lo = curBar + 1;
      let hi = rangeEndBar;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (maxClipsFitForSingleLane(mid)) {
          lo = mid;
        } else {
          hi = mid - 1;
        }
      }
      chunkEnd = lo;
    }

    // Now partition candidateLanes into disjoint slices for [curBar, chunkEnd)
    let laneIdx = 0;
    let firstSliceInChunk = true;
    while (laneIdx < candidateLanes.length) {
      let endLane = laneIdx + 1;
      const includeSecs = firstSliceInChunk && fitsSpec(makeSpec(curBar, chunkEnd, [candidateLanes[laneIdx]], true));
      while (
        endLane < candidateLanes.length &&
        fitsSpec(makeSpec(curBar, chunkEnd, candidateLanes.slice(laneIdx, endLane + 1), includeSecs))
      ) {
        endLane += 1;
      }
      pages.push(makeSpec(curBar, chunkEnd, candidateLanes.slice(laneIdx, endLane), includeSecs));
      laneIdx = endLane;
      firstSliceInChunk = false;
    }

    curBar = chunkEnd;
  }

  return pages;
}

function handleShowElement(doc: ProjectWithAsks, id: string, opts: PrintOptions): PrintResult {
  const maxLines = opts.maxLines ?? DEFAULT_MAX_LINES;
  const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS;
  const sig = doc.tempo.sig;

  const lane = doc.lanes.find((l) => l.id === id);
  if (lane) {
    const laneClips = doc.clips.filter((c) => c.laneId === lane.id);
    const laneAuto = (doc.automation ?? []).filter((a) => a.target === lane.id);
    const pats = patternsReferencedByClips(doc, laneClips);
    const { lines } = renderLines(
      doc,
      {
        detail: 'full',
        startBar: 1,
        endBar: doc.bars + 1,
        lanes: [lane],
        clips: laneClips,
        automation: laneAuto,
        sections: [],
        patterns: pats,
        asks: doc.asks.filter((c) => {
          const sel = c.selection;
          return (
            (sel.kind === 'time_range' && sel.laneIds?.includes(lane.id)) ||
            (sel.kind === 'clip' && laneClips.some((cl) => cl.id === sel.clipId)) ||
            (sel.kind === 'item' && sel.targetId === lane.id)
          );
        }),
        elidedPatternIds: new Set(),
        degraded: null,
        includeSections: false,
        includeAsks: true,
        focusAsk: `# window bars 1..${doc.bars + 1} of ${doc.bars + 1}, lanes 1/${doc.lanes.length}, clips ${laneClips.length}/${doc.clips.length} detail=full`,
      },
      maxLines,
      opts.renderState,
    );
    if (!fitsBudget(lines, maxLines, maxChars) && opts.noDegrade) {
      return {
        ok: false,
        rule: 'budget_exceeded',
        status: 422,
        message: `Showing ${id} requires ${lines.length} lines (budget ${maxLines}). Retry with --max-lines ${lines.length}.`,
        suggestedFlags: `--max-lines ${lines.length}`,
        linesNeeded: lines.length,
        charsNeeded: lines.join('\n').length,
      };
    }
    return buildResult(lines, 'full', null);
  }

  const pat = doc.patterns.find((p) => p.id === id);
  if (pat) {
    const { lines } = renderLines(
      doc,
      {
        detail: 'full',
        startBar: 1,
        endBar: doc.bars + 1,
        lanes: [],
        clips: [],
        sections: [],
        patterns: [pat],
        asks: doc.asks.filter(
          (c) =>
            (c.selection.kind === 'notes' && c.selection.patternId === pat.id) ||
            (c.selection.kind === 'item' && c.selection.targetId === pat.id),
        ),
        elidedPatternIds: new Set(),
        degraded: null,
        forceFullPatternId: pat.id,
        includeSections: false,
        includeAsks: true,
        focusAsk: `# focus pattern=${pat.id}`,
      },
      maxLines,
      opts.renderState,
    );
    return buildResult(lines, 'full', null);
  }

  const clip = doc.clips.find((c) => c.id === id);
  if (clip) {
    const ownerLane = doc.lanes.find((l) => l.id === clip.laneId);
    const pats = patternsReferencedByClips(doc, [clip]);
    const startBar = clipStartBar(clip, sig);
    const endBar = Math.max(startBar + 1, Math.ceil((clip.startBeat + clip.lengthBeats) / beatsPerBar(sig)) + 1);
    const { lines } = renderLines(
      doc,
      {
        detail: 'full',
        startBar,
        endBar,
        lanes: ownerLane ? [ownerLane] : [],
        clips: [clip],
        sections: [],
        patterns: pats,
        asks: doc.asks.filter((c) => c.selection.kind === 'clip' && c.selection.clipId === clip.id),
        elidedPatternIds: new Set(),
        degraded: null,
        includeSections: false,
        includeAsks: true,
        focusAsk: `# focus clip=${clip.id}`,
      },
      maxLines,
      opts.renderState,
    );
    return buildResult(lines, 'full', null);
  }

  const sec = doc.sections.find((s) => s.id === id);
  if (sec) {
    const startBar = beatsToBarBeat(sec.startBeat, sig).bar;
    const endBar = Math.max(startBar + 1, Math.ceil(sec.endBeat / beatsPerBar(sig)) + 1);
    return printArrangement(doc, { ...opts, show: undefined, bars: [startBar, endBar], detail: opts.detail ?? 'arrangement' });
  }

  const cmt = doc.asks.find((c) => c.id === id);
  if (cmt) {
    const lines = ['@aus-arr 1', formatHeaderLine(doc), formatAskPin(cmt, sig)];
    return buildResult(lines, 'arrangement', null);
  }

  return {
    ok: false,
    rule: 'unknown_id',
    status: 404,
    message: `Element "${id}" was not found in project "${doc.slug}".`,
  };
}

/**
 * Pure arrangement printer implementing TEXT-FORMATS §1.1, §1.2, §1.3 and §1.5.
 * Never drops or cuts an element without a declared placeholder or window header.
 */
export function printArrangement(project: ProjectDoc, opts: PrintOptions = {}): PrintResult {
  const doc: ProjectWithAsks = { ...project, asks: opts.asks ?? [] };
  if (opts.show) {
    return handleShowElement(doc, opts.show, opts);
  }

  const maxLines = opts.maxLines ?? DEFAULT_MAX_LINES;
  const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS;
  const requestedDetail: DetailLevel = opts.detail ?? 'arrangement';
  const sig = doc.tempo.sig;
  const bpb = beatsPerBar(sig);
  const totalEndBar = doc.bars + 1;

  // Focus: --section
  let startBar = 1;
  let endBar = totalEndBar;
  let isBarFocused = false;
  if (opts.section) {
    const sec = doc.sections.find((s) => s.id === opts.section);
    if (!sec) {
      return {
        ok: false,
        rule: 'unknown_id',
        status: 404,
        message: `Section "${opts.section}" not found.`,
      };
    }
    startBar = beatsToBarBeat(sec.startBeat, sig).bar;
    endBar = Math.max(startBar + 1, Math.ceil(sec.endBeat / bpb) + 1);
    isBarFocused = true;
  }

  // Focus: --bars a..b
  if (opts.bars) {
    const [a, b] = opts.bars;
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < 1 || b <= a) {
      return {
        ok: false,
        rule: 'invalid_value',
        status: 400,
        message: `Invalid bars window "${a}..${b}"; expected 1-based a..b with b > a.`,
      };
    }
    startBar = a;
    endBar = Math.min(totalEndBar, b);
    isBarFocused = true;
  }

  // Focus: --pattern <patId> (prints that pattern in full regardless of detail!)
  if (opts.pattern && !opts.lanes && !opts.bars && !opts.section && opts.page === undefined) {
    const pat = doc.patterns.find((p) => p.id === opts.pattern);
    if (!pat) {
      return {
        ok: false,
        rule: 'unknown_id',
        status: 404,
        message: `Pattern "${opts.pattern}" not found.`,
      };
    }
    const { lines } = renderLines(
      doc,
      {
        detail: requestedDetail,
        startBar: 1,
        endBar: totalEndBar,
        lanes: [],
        clips: [],
        sections: [],
        patterns: [pat],
        asks: doc.asks.filter((c) => c.selection.kind === 'notes' && c.selection.patternId === pat.id),
        elidedPatternIds: new Set(),
        degraded: null,
        forceFullPatternId: pat.id,
        includeSections: false,
        includeAsks: true,
        focusAsk: `# focus pattern=${pat.id}`,
      },
      maxLines,
      opts.renderState,
    );
    if (!fitsBudget(lines, maxLines, maxChars) && opts.noDegrade) {
      return {
        ok: false,
        rule: 'budget_exceeded',
        status: 422,
        message: `Pattern "${pat.id}" requires ${lines.length} lines (budget ${maxLines}). Retry with --max-lines ${lines.length}.`,
        suggestedFlags: `--max-lines ${lines.length}`,
        linesNeeded: lines.length,
        charsNeeded: lines.join('\n').length,
      };
    }
    return buildResult(lines, 'full', null);
  }

  // Focus: --lane id[,id]
  let candidateLanes = doc.lanes;
  let isLaneFocused = false;
  if (opts.lanes && opts.lanes.length > 0) {
    const wanted = new Set(opts.lanes);
    for (const id of wanted) {
      if (!doc.lanes.some((l) => l.id === id)) {
        return {
          ok: false,
          rule: 'unknown_id',
          status: 404,
          message: `Lane "${id}" not found.`,
        };
      }
    }
    candidateLanes = doc.lanes.filter((l) => wanted.has(l.id));
    isLaneFocused = true;
  }

  const candidateLaneIds = new Set(candidateLanes.map((l) => l.id));
  const candidateClips = doc.clips.filter((c) => {
    if (!candidateLaneIds.has(c.laneId)) return false;
    if (!isBarFocused) return true;
    const sb = clipStartBar(c, sig);
    return sb >= startBar && sb < endBar;
  });

  const isFullUnfilteredScope = !isBarFocused && !isLaneFocused && !opts.pattern;
  const candidateAutomation: AutomationLane[] = (doc.automation ?? []).filter((a) => {
    if (opts.pattern && !isLaneFocused && !isBarFocused) return false;
    if (a.target === 'master') return !isLaneFocused;
    return candidateLaneIds.has(a.target);
  });
  const candidateSections = isBarFocused ? sectionsInBarWindow(doc, startBar, endBar) : doc.sections;
  const candidatePatterns = isFullUnfilteredScope
    ? doc.patterns
    : opts.pattern
      ? doc.patterns.filter((p) => p.id === opts.pattern)
      : patternsReferencedByClips(doc, candidateClips);

  const candidateClipIds = new Set(candidateClips.map((c) => c.id));
  const candidateAsks = asksInWindow(
    doc,
    startBar,
    endBar,
    candidateLaneIds,
    candidateClipIds,
    isFullUnfilteredScope,
  );

  const baseWindowMeta: PrintWindowMeta | undefined =
    isBarFocused || isLaneFocused
      ? {
          startBar,
          endBar,
          totalEndBar,
          page: 1,
          totalPages: 1,
          lanesShown: candidateLanes.length,
          lanesTotal: doc.lanes.length,
          clipsShown: candidateClips.length,
          clipsTotal: doc.clips.length,
        }
      : undefined;

  // If --page is explicitly requested, jump directly to paging at the requested detail (or arrangement if full doesn't fit)
  if (opts.page !== undefined) {
    const pageDetail: DetailLevel = requestedDetail === 'overview' ? 'overview' : 'arrangement';
    const degraded = requestedDetail === 'full' ? 'full->arrangement' : null;
    const pages = buildPages(
      doc,
      pageDetail,
      startBar,
      endBar,
      candidateLanes,
      candidateClips,
      maxLines,
      maxChars,
      degraded,
      opts.renderState,
    );
    const totalPages = Math.max(1, pages.length);
    if (!Number.isInteger(opts.page) || opts.page < 1 || opts.page > totalPages) {
      return {
        ok: false,
        rule: 'invalid_value',
        status: 400,
        message: `Page ${opts.page} is out of range (1..${totalPages}).`,
      };
    }
    const spec = pages[opts.page - 1] ?? {
      startBar,
      endBar,
      lanes: candidateLanes,
      clips: candidateClips,
      sections: candidateSections,
      patterns: candidatePatterns,
    };
    const meta: PrintWindowMeta = {
      startBar: spec.startBar,
      endBar: spec.endBar,
      totalEndBar,
      page: opts.page,
      totalPages,
      lanesShown: spec.lanes.length,
      lanesTotal: doc.lanes.length,
      clipsShown: spec.clips.length,
      clipsTotal: doc.clips.length,
    };
    const { lines, nextCmd } = renderLines(
      doc,
      {
        detail: pageDetail,
        startBar: spec.startBar,
        endBar: spec.endBar,
        lanes: spec.lanes,
        clips: spec.clips,
        sections: spec.sections,
        patterns: spec.patterns,
        asks: [],
        elidedPatternIds: new Set(),
        degraded,
        windowMeta: meta,
        forceFullPatternId: opts.pattern,
        includeSections: spec.sections.length > 0,
        includeAsks: false,
      },
      maxLines,
      opts.renderState,
    );
    return buildResult(lines, pageDetail, degraded, meta, nextCmd);
  }

  // Try requested detail with no degradation first
  const direct = renderLines(
    doc,
    {
      detail: requestedDetail,
      startBar,
      endBar,
      lanes: candidateLanes,
      clips: candidateClips,
      automation: candidateAutomation,
      sections: candidateSections,
      patterns: candidatePatterns,
      asks: candidateAsks,
      elidedPatternIds: new Set(),
      degraded: null,
      windowMeta: baseWindowMeta,
      forceFullPatternId: opts.pattern,
      includeSections: !isLaneFocused,
      includeAsks: true,
    },
    maxLines,
    opts.renderState,
  );
  if (fitsBudget(direct.lines, maxLines, maxChars)) {
    return buildResult(direct.lines, requestedDetail, null, baseWindowMeta, direct.nextCmd);
  }

  // Budget exceeded! If --no-degrade, refuse with smallest fitting flags
  if (opts.noDegrade) {
    const neededLines = direct.lines.length;
    const neededChars = direct.lines.join('\n').length;
    const suggestions: string[] = [];
    if (requestedDetail === 'full') suggestions.push('--detail arrangement');
    else if (requestedDetail === 'arrangement') suggestions.push('--detail overview');
    if (doc.bars > 4) {
      const halfEnd = Math.max(2, Math.floor(doc.bars / 2) + 1);
      suggestions.push(`--bars 1..${halfEnd}`);
    }
    suggestions.push(`--max-lines ${neededLines}`);
    const suggestedFlags = suggestions.join(' or ');
    return {
      ok: false,
      rule: 'budget_exceeded',
      status: 422,
      message: `Output needs ${neededLines} lines (${neededChars} chars), exceeding budget (${maxLines} lines / ${maxChars} chars). Try ${suggestedFlags}.`,
      suggestedFlags,
      linesNeeded: neededLines,
      charsNeeded: neededChars,
    };
  }

  // Degradation ladder (TEXT-FORMATS §1.3):
  // Step 1: full -> full+elide (elide longest patterns one by one until it fits)
  if (requestedDetail === 'full') {
    const sortedByNotes = [...candidatePatterns]
      .filter((p) => p.notes.length > 0 && p.id !== opts.pattern)
      .sort((a, b) => b.notes.length - a.notes.length);
    const elided = new Set<string>();
    for (const pat of sortedByNotes) {
      elided.add(pat.id);
      const attempt = renderLines(
        doc,
        {
          detail: 'full',
          startBar,
          endBar,
          lanes: candidateLanes,
          clips: candidateClips,
          automation: candidateAutomation,
          sections: candidateSections,
          patterns: candidatePatterns,
          asks: candidateAsks,
          elidedPatternIds: elided,
          degraded: 'full+elide',
          windowMeta: baseWindowMeta,
          forceFullPatternId: opts.pattern,
          includeSections: !isLaneFocused,
          includeAsks: true,
        },
        maxLines,
        opts.renderState,
      );
      if (fitsBudget(attempt.lines, maxLines, maxChars)) {
        return buildResult(attempt.lines, 'full', 'full+elide', baseWindowMeta, attempt.nextCmd);
      }
    }

    // Step 2: full -> arrangement
    const arrAttempt = renderLines(
      doc,
      {
        detail: 'arrangement',
        startBar,
        endBar,
        lanes: candidateLanes,
        clips: candidateClips,
        automation: candidateAutomation,
        sections: candidateSections,
        patterns: candidatePatterns,
        asks: candidateAsks,
        elidedPatternIds: new Set(),
        degraded: 'full->arrangement',
        windowMeta: baseWindowMeta,
        includeSections: !isLaneFocused,
        includeAsks: true,
      },
      maxLines,
      opts.renderState,
    );
    if (fitsBudget(arrAttempt.lines, maxLines, maxChars)) {
      return buildResult(arrAttempt.lines, 'arrangement', 'full->arrangement', baseWindowMeta, arrAttempt.nextCmd);
    }
  }

  // Step 3: arrangement (or full) -> overview
  if (requestedDetail === 'arrangement' || requestedDetail === 'full') {
    const ovDegraded = 'arrangement->overview';
    const ovAttempt = renderLines(
      doc,
      {
        detail: 'overview',
        startBar,
        endBar,
        lanes: candidateLanes,
        clips: candidateClips,
        sections: candidateSections,
        patterns: candidatePatterns,
        asks: candidateAsks,
        elidedPatternIds: new Set(),
        degraded: ovDegraded,
        windowMeta: baseWindowMeta,
        includeSections: !isLaneFocused,
        includeAsks: true,
      },
      maxLines,
      opts.renderState,
    );
    if (fitsBudget(ovAttempt.lines, maxLines, maxChars)) {
      return buildResult(ovAttempt.lines, 'overview', ovDegraded, baseWindowMeta, ovAttempt.nextCmd);
    }
  }

  // Step 4: Still over budget -> page by bar windows (and lane slices if needed)
  const pageDetail: DetailLevel = requestedDetail === 'overview' ? 'overview' : 'arrangement';
  const pageDegraded = requestedDetail === 'full' ? 'full->arrangement' : null;
  const pages = buildPages(
    doc,
    pageDetail,
    startBar,
    endBar,
    candidateLanes,
    candidateClips,
    maxLines,
    maxChars,
    pageDegraded,
    opts.renderState,
  );
  const totalPages = Math.max(1, pages.length);
  const first = pages[0];
  const meta: PrintWindowMeta = {
    startBar: first.startBar,
    endBar: first.endBar,
    totalEndBar,
    page: 1,
    totalPages,
    lanesShown: first.lanes.length,
    lanesTotal: doc.lanes.length,
    clipsShown: first.clips.length,
    clipsTotal: doc.clips.length,
  };
  const paged = renderLines(
    doc,
    {
      detail: pageDetail,
      startBar: first.startBar,
      endBar: first.endBar,
      lanes: first.lanes,
      clips: first.clips,
      sections: first.sections,
      patterns: first.patterns,
      asks: [],
      elidedPatternIds: new Set(),
      degraded: pageDegraded,
      windowMeta: meta,
      includeSections: first.sections.length > 0,
      includeAsks: false,
    },
    maxLines,
    opts.renderState,
  );
  return buildResult(paged.lines, pageDetail, pageDegraded, meta, paged.nextCmd);
}
