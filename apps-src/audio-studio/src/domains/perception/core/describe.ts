import type { Ask, AutoParam, Pcm, ProjectDoc, Refusal, RenderManifest, Selection } from '../../../shared/contract';
import { computeFeatures, OCTAVE_BAND_DEFS } from '../../analysis/core/features';
import { measurementKey, measurementWindow, type RenderMetrics, type DescribeWindowExtras } from '../../analysis/core/render-metrics';
import { detectStemMasking, type StemMaskingInput } from '../../analysis/core/masking';
import { computeStft, downmixToMono } from '../../analysis/core/stft';
import type { OctaveBand, SpectralFeatures } from '../../analysis/core/types';
import { formatAutoSummary } from '../../arrange/core/units';
import { measureLoudness, type LoudnessResult } from '../../render/core/loudness';
import { extractLaneLyricsPerBar, type BarLyricEntry } from '../../synth/core/phonemes';
import {
  buildLaneGridLine,
  buildLaneMelodyLine,
  estimateChordsPerBar,
  estimateKey,
  expandProjectNotes,
  inferLaneRole,
  midiToNoteName,
  primaryLaneSource,
  type ExpandedNote,
  type KeyEstimate,
  type LaneRole,
} from './music';

export type DescribeDetail = 'summary' | 'standard' | 'full';

export type FindingKind =
  | 'clipping'
  | 'masking'
  | 'mud'
  | 'harsh'
  | 'empty-bar'
  | 'abrupt-end'
  | 'level-jump'
  | 'off-key-note'
  | 'empty-pattern'
  | 'silence';

export interface TrackFinding {
  kind: FindingKind;
  where: string;
  detail: string;
}

export interface SonicRenderData {
  manifest: RenderManifest;
  mixPcm: Pcm;
  stemPcms: Map<string, Pcm>; // keyed by laneId (or stem name)
}

export interface DescribeOptions {
  asks?: Ask[];
  detail?: DescribeDetail;
  /** 1-based inclusive bar range [startBar, endBar]. */
  bars?: [number, number];
  laneId?: string;
  maxLines?: number;
  maxChars?: number;
  render?: SonicRenderData | null;
  measurements?: RenderMetrics;
  images?: {
    arrangement?: string;
    mix?: string;
    patterns?: Array<{ id: string; path: string }>;
  };
}

export interface BandLevel {
  label: string;
  db: number;
}

function stereoWidth(pcm: Pcm): number {
  if (pcm.channels.length < 2) return 0;
  const left=pcm.channels[0], right=pcm.channels[1]; let mid=0,side=0;
  for(let i=0;i<Math.min(left.length,right.length);i++){ const m=(left[i]+right[i])*.5,s=(left[i]-right[i])*.5; mid+=m*m; side+=s*s; }
  return mid>0 ? Math.round(Math.sqrt(side/mid)*100)/100 : 0;
}

export interface LaneDescribeInfo {
  id: string;
  name: string;
  kind: 'instrument' | 'audio';
  role: LaneRole;
  roleUncertain: boolean;
  src: string;
  range?: [string, string];
  density?: number;
  lufs?: number;
  sharePct?: number;
  grid: string;
  melody?: string;
  lyrics?: BarLyricEntry[];
  sends?: { reverb?: number; delay?: number };
  duck?: { sourceLaneId: string; depth: number; releaseMs: number };
}

export interface SectionDescribeInfo {
  id: string;
  name: string;
  startBar: number;
  endBar: number;
  energyLufs?: number;
  lanes: string[];
}

export interface AutoSummaryInfo {
  target: string;
  param: AutoParam;
  summary: string;
}

export interface TrackSheetData {
  schema: 'aus.sheet/1';
  slug: string;
  revision: number;
  renderRevision: number | null;
  bpm: number;
  sig: [number, number];
  bars: number;
  windowBars: [number, number];
  durationSec: number;
  tailSec?: number;
  key: {
    tonic: string;
    mode: 'major' | 'minor';
    confidence: number;
    candidates: Array<{ tonic: string; mode: 'major' | 'minor'; confidence: number }>;
  };
  mix?: {
    lufs: number;
    peakDbfs: number;
    lra: number;
    width?: number;
    bands: BandLevel[];
  };
  sections: SectionDescribeInfo[];
  lanes: LaneDescribeInfo[];
  gridResolution: string;
  chords: Array<{ bar: number; chord: string }>;
  energy?: Array<{ bar: number; lufs: number }>;
  automation?: AutoSummaryInfo[];
  findings: TrackFinding[];
  images: {
    arrangement?: string;
    mix?: string;
    patterns?: Array<{ id: string; path: string }>;
  };
  comments: Array<{ id: string; status: string; selection: string; text: string }>;
  infoLines: string[];
}

export const SHEET_READONLY_MESSAGE =
  'Track sheet text is read-only; edit via "aus arrange apply" or "aus instrument apply".';

export function isSheetText(text: string): boolean {
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    return /^@aus-sheet(?:\s|$)/.test(trimmed);
  }
  return false;
}

export function readonlySheetFormRefusal(): Refusal {
  return {
    line: 1,
    col: 1,
    rule: 'readonly_form',
    message: SHEET_READONLY_MESSAGE,
  };
}

export function formatSheetReadonlyHuman(): string {
  return `line 1, col 1: readonly_form — ${SHEET_READONLY_MESSAGE}`;
}

function escapeQuoted(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function formatOneDec(n: number): string {
  if (!Number.isFinite(n)) return '0.0';
  const r = Math.round(n * 10) / 10;
  return Object.is(r, -0) ? '0.0' : r.toFixed(1);
}

function formatBandLabel(raw: string): string {
  return raw.replace(/Hz$/i, '');
}

function formatBarBeat(beat: number, sig: readonly [number, number]): string {
  const bpb = sig[0] > 0 ? sig[0] : 4;
  const bar = Math.floor(beat / bpb) + 1;
  const beatInBar = beat - (bar - 1) * bpb + 1;
  const rounded = Math.round(beatInBar * 1000) / 1000;
  return `${bar}:${Number.isInteger(rounded) ? rounded : rounded}`;
}

export function formatSelectionForSheet(sel: Selection, sig: readonly [number, number]): string {
  switch (sel.kind) {
    case 'ui_region':
      return 'UI area';
    case 'time_range': {
      const a = formatBarBeat(sel.startBeat, sig);
      const b = formatBarBeat(sel.endBeat, sig);
      const lanes = sel.laneIds && sel.laneIds.length > 0 ? ` ${sel.laneIds.join(',')}` : '';
      return `bars ${a}..${b}${lanes}`;
    }
    case 'notes': {
      const via = sel.clipId ? ` (via ${sel.clipId})` : '';
      return `${sel.patternId} notes ${sel.noteIds.join(',')}${via}`;
    }
    case 'clip':
      return sel.clipId;
    case 'spectrogram_region':
      return `${sel.sampleId} ${sel.startSec.toFixed(3)}s..${sel.endSec.toFixed(3)}s ${Math.round(sel.lowHz)}Hz..${Math.round(sel.highHz)}Hz`;
    case 'sample_range':
      return `${sel.sampleId} ${sel.startSec.toFixed(3)}s..${sel.endSec.toFixed(3)}s`;
    case 'item':
      return sel.targetId;
  }
}

function slicePcmRange(pcm: Pcm, startSec: number, endSec: number): Pcm {
  const len = pcm.channels[0]?.length ?? 0;
  const s = Math.max(0, Math.min(len, Math.round(startSec * pcm.sampleRate)));
  const e = Math.max(s, Math.min(len, Math.round(endSec * pcm.sampleRate)));
  return {
    sampleRate: pcm.sampleRate,
    channels: pcm.channels.map((ch) => ch.subarray(s, e)),
  };
}

/**
 * Compute Loudness Range (LRA in LU, EBU Tech 3342 style 95th - 10th percentile
 * over 1-second short-term blocks above -70 LUFS and relative -20 LU gate).
 */
function computeLra(pcm: Pcm): number {
  const len = pcm.channels[0]?.length ?? 0;
  if (len === 0 || pcm.sampleRate <= 0) return 0;
  const winFrames = Math.min(len, Math.max(1, Math.round(1.0 * pcm.sampleRate)));
  const hopFrames = Math.max(1, Math.round(0.25 * pcm.sampleRate));

  const values: number[] = [];
  for (let start = 0; start + winFrames <= len; start += hopFrames) {
    const seg = pcm.channels.map((ch) => ch.subarray(start, start + winFrames));
    const l = measureLoudness(seg, pcm.sampleRate).loudnessLufs;
    if (l > -70) values.push(l);
  }
  if (values.length < 2) return 0;

  // Relative gate: -20 LU below mean power
  const meanPow = values.reduce((acc, db) => acc + Math.pow(10, db / 10), 0) / values.length;
  const relThresh = 10 * Math.log10(meanPow) - 20;
  const gated = values.filter((v) => v >= relThresh).sort((a, b) => a - b);
  if (gated.length < 2) return 0;

  const p10 = gated[Math.floor((gated.length - 1) * 0.1)];
  const p95 = gated[Math.floor((gated.length - 1) * 0.95)];
  return Math.max(0, Math.round((p95 - p10) * 10) / 10);
}

export function describeWindowExtras(pcm:Pcm): DescribeWindowExtras {
  return {lra:computeLra(pcm),width:stereoWidth(pcm)};
}

function computeRawOctaveBands(pcm: Pcm): OctaveBand[] {
  const mono = downmixToMono(pcm);
  if (mono.length === 0) {
    return OCTAVE_BAND_DEFS.map((b) => ({
      label: b.label,
      lowHz: b.lowHz,
      highHz: b.highHz,
      db: -96,
    }));
  }
  const stft = computeStft(mono, pcm.sampleRate);
  const feat = computeFeatures(mono, stft);
  return feat.octaveBands;
}

function computeOctaveBands(pcm: Pcm): BandLevel[] {
  return computeRawOctaveBands(pcm).map((b) => ({
    label: formatBandLabel(b.label),
    db: Math.round(b.db),
  }));
}

/**
 * Compute full structured track sheet data (`TrackSheetData`) from a project document
 * and optional rendered audio (mix + stems).
 */
export function buildTrackSheetData(doc: ProjectDoc, opts: DescribeOptions = {}): TrackSheetData {
  const bpb = doc.tempo.sig[0] > 0 ? doc.tempo.sig[0] : 4;
  const bpm = doc.tempo.bpm > 0 ? doc.tempo.bpm : 120;
  const secPerBeat = (60 / bpm) * (4 / (doc.tempo.sig[1] || 4));
  const secPerBar = bpb * secPerBeat;
  const totalBars = Math.max(1, doc.bars);
  const totalDurationSec = Math.round(totalBars * secPerBar * 10) / 10;

  const startBar = opts.bars ? Math.max(1, Math.min(totalBars, opts.bars[0])) : 1;
  const endBar = opts.bars ? Math.max(startBar, Math.min(totalBars, opts.bars[1])) : totalBars;
  const windowBarCount = endBar - startBar + 1;
  const fromBeat = (startBar - 1) * bpb;
  const toBeat = endBar * bpb;

  const filteredLanes = opts.laneId ? doc.lanes.filter((l) => l.id === opts.laneId) : doc.lanes;
  const laneIdSet = new Set(filteredLanes.map((l) => l.id));

  // Expand all notes in project window for key/chords and per-lane stats
  const allWindowNotes = expandProjectNotes(doc, { fromBeat, toBeat });
  const visibleNotes = opts.laneId ? allWindowNotes.filter((n) => laneIdSet.has(n.laneId)) : allWindowNotes;

  const keyEst: KeyEstimate = estimateKey(allWindowNotes, bpb);
  const chords = estimateChordsPerBar(allWindowNotes, startBar, endBar, bpb, keyEst.useFlats);

  const render = opts.render ?? null;
  const known = <T>(kind:'loudness'|'features'|'extras',target:string,source:Pcm,startSec?:number,endSec?:number): T | undefined => {
    const {start,end}=measurementWindow(source,startSec,endSec);
    return opts.measurements?.get(JSON.stringify(measurementKey(kind,target,start,end,source.sampleRate))) as T | undefined;
  };
  const renderRevision = render ? render.manifest.revision : null;
  const infoLines: string[] = [];
  if (doc.master) {
    const m=doc.master, parts:string[]=[];
    if(m.gainDb !== undefined) parts.push(`gain=${m.gainDb}dB`);
    if(m.eq) parts.push(`eq=${m.eq.lowDb}/${m.eq.midDb}/${m.eq.highDb}`);
    if(m.pump) parts.push(`pump=${m.pump.source}:${m.pump.depth}`);
    if(m.punch) parts.push(`punch=${m.punch.attack}:${m.punch.sustain}`);
    if(m.mb) parts.push(`mb=${m.mb.lowHz}/${m.mb.highHz}`);
    if(m.glue) parts.push(`glue=${m.glue.thresholdDb}:${m.glue.ratio}`);
    if(m.parallel) parts.push(`parallel=${m.parallel.thresholdDb}:${m.parallel.ratio}:${m.parallel.mix}`);
    if(m.tape !== undefined) parts.push(`tape=${m.tape}`);
    if(m.width !== undefined) parts.push(`width=${m.width}`);
    if(m.clip) parts.push(`clip=${m.clip.ceilingDb}:${m.clip.knee}`);
    if(m.limit) parts.push(`limit=${m.limit.ceilingDb}`);
    if(m.targetLufs !== undefined) parts.push(`target=${m.targetLufs}`);
    if(parts.length) infoLines.push(`master: ${parts.join(' ')}`);
  }


  if (opts.bars && (startBar !== 1 || endBar !== totalBars)) {
    infoLines.push(`# window bars ${startBar}..${endBar + 1} of ${totalBars + 1}`);
  }
  if (!render) {
    infoLines.push(`# no render for rev ${doc.revision} — run aus render`);
  } else if (render.manifest.revision !== doc.revision) {
    infoLines.push(`# render rev ${render.manifest.revision} is older than doc rev ${doc.revision} — run aus render`);
  }

  const musicalDurationSec = totalBars * secPerBar;
  let tailSec: number | undefined;
  if (render) {
    const renderDurSec =
      Number.isFinite(render.manifest.durationSec) && render.manifest.durationSec > 0
        ? render.manifest.durationSec
        : (render.mixPcm.channels[0]?.length ?? 0) / (render.mixPcm.sampleRate || 48000);
    const rawTail = renderDurSec - musicalDurationSec;
    if (rawTail > 0.05) {
      tailSec = Math.round(rawTail * 1000) / 1000;
      infoLines.push(`# tail=${tailSec.toFixed(2)}s (export and render include the release tail)`);
    }
  }

  // Sonic measurements from rendered mix & stems
  let mixInfo: TrackSheetData['mix'];
  let barEnergies: Array<{ bar: number; lufs: number }> | undefined;
  const stemLufsByLane = new Map<string, number>();
  const stemMaskingInputs: StemMaskingInput[] = [];

  if (render) {
    const winStartSec = fromBeat * secPerBeat;
    const winEndSec = toBeat * secPerBeat;
    const useFullRender = !opts.bars;
    const mixSlice = useFullRender
      ? render.mixPcm
      : slicePcmRange(render.mixPcm, winStartSec, winEndSec);

    const mixLoud = known<LoudnessResult>('loudness','mix',render.mixPcm,...(useFullRender ? [] : [winStartSec,winEndSec])) ?? measureLoudness(mixSlice.channels, mixSlice.sampleRate);
    const extras=known<DescribeWindowExtras>('extras','mix',render.mixPcm,...(useFullRender ? [] : [winStartSec,winEndSec]));
    const mixLra = extras?.lra ?? computeLra(mixSlice);
    const knownMixFeatures = known<SpectralFeatures>('features','mix',render.mixPcm,...(useFullRender ? [] : [winStartSec,winEndSec]));
    const mixBands = knownMixFeatures ? knownMixFeatures.octaveBands.map(b=>({label:formatBandLabel(b.label),db:Math.round(b.db)})) : computeOctaveBands(mixSlice);
    mixInfo = {
      lufs: Math.round(mixLoud.loudnessLufs * 10) / 10,
      peakDbfs: Math.round(mixLoud.peakDbfs * 10) / 10,
      lra: mixLra,
      ...(doc.master?.width !== undefined ? { width: extras?.width ?? stereoWidth(mixSlice) } : {}),
      bands: mixBands,
    };

    barEnergies = [];
    for (let bar = startBar; bar <= endBar; bar++) {
      const bs = (bar - 1) * secPerBar;
      const be = bar * secPerBar;
      const barSlice = slicePcmRange(render.mixPcm, bs, be);
      const bl = (known<LoudnessResult>('loudness','mix',render.mixPcm,bs,be) ?? measureLoudness(barSlice.channels, barSlice.sampleRate)).loudnessLufs;
      barEnergies.push({ bar, lufs: Math.round(bl * 10) / 10 });
    }

    for (const lane of filteredLanes) {
      const stemPcm = render.stemPcms.get(lane.id) ?? render.stemPcms.get(lane.stem);
      if (!stemPcm) continue;
      const sSlice = useFullRender
        ? stemPcm
        : slicePcmRange(stemPcm, winStartSec, winEndSec);
      const sLoud = known<LoudnessResult>('loudness',`stem:${lane.id}`,stemPcm,...(useFullRender ? [] : [winStartSec,winEndSec])) ?? measureLoudness(sSlice.channels, sSlice.sampleRate);
      const features = known<SpectralFeatures>('features',`stem:${lane.id}`,stemPcm,...(useFullRender ? [] : [winStartSec,winEndSec]));
      stemLufsByLane.set(lane.id, Math.round(sLoud.loudnessLufs * 10) / 10);
      stemMaskingInputs.push({
        laneId: lane.id,
        stem: lane.stem,
        peakDbfs: sLoud.peakDbfs,
        bands: features?.octaveBands ?? computeRawOctaveBands(sSlice),
      });
    }
  }

  // Compute lane share % from linear stem energy
  const stemLinearEnergy = new Map<string, number>();
  let totalStemEnergy = 0;
  for (const [lid, lufs] of stemLufsByLane) {
    const e = lufs > -119 ? Math.pow(10, lufs / 10) : 0;
    stemLinearEnergy.set(lid, e);
    totalStemEnergy += e;
  }

  // Grid resolution: 1 char = 1 beat up to 16 bars, else 1 char = 1 bar
  const beatsPerChar = windowBarCount <= 16 ? 1 : bpb;
  const gridResolution = beatsPerChar === 1 ? '1 char = 1 beat' : '1 char = 1 bar';

  // Sections (T4)
  const sections: SectionDescribeInfo[] = [];
  for (const sec of doc.sections) {
    const secStartBar = Math.floor(sec.startBeat / bpb) + 1;
    const secEndBar = Math.max(secStartBar, Math.ceil(sec.endBeat / bpb));
    if (secEndBar < startBar || secStartBar > endBar) continue;

    // Lanes active inside section
    const activeLanes: string[] = [];
    for (const lane of filteredLanes) {
      const hasClip = doc.clips.some(
        (c) => c.laneId === lane.id && c.startBeat < sec.endBeat && c.startBeat + c.lengthBeats > sec.startBeat,
      );
      if (hasClip) activeLanes.push(lane.id);
    }

    let energyLufs: number | undefined;
    if (render) {
      const startSec=Math.max(sec.startBeat,fromBeat)*secPerBeat, endSec=Math.min(sec.endBeat,toBeat)*secPerBeat;
      const secSlice = slicePcmRange(render.mixPcm,startSec,endSec);
      const loud = known<LoudnessResult>('loudness','mix',render.mixPcm,startSec,endSec) ?? measureLoudness(secSlice.channels,secSlice.sampleRate);
      energyLufs = Math.round(loud.loudnessLufs * 10) / 10;
    }

    sections.push({
      id: sec.id,
      name: sec.name,
      startBar: secStartBar,
      endBar: secEndBar,
      ...(energyLufs !== undefined ? { energyLufs } : {}),
      lanes: activeLanes,
    });
  }

  // Lanes (T5, T6, T9)
  const notesByLane = new Map<string, ExpandedNote[]>();
  for (const n of visibleNotes) {
    let arr = notesByLane.get(n.laneId);
    if (!arr) {
      arr = [];
      notesByLane.set(n.laneId, arr);
    }
    arr.push(n);
  }

  const lanes: LaneDescribeInfo[] = filteredLanes.map((lane) => {
    const laneNotes = notesByLane.get(lane.id) ?? [];
    const roleEst = inferLaneRole(lane, doc, laneNotes, windowBarCount);
    const src = primaryLaneSource(lane, doc);

    let range: [string, string] | undefined;
    let density: number | undefined;
    if (lane.kind === 'instrument' && laneNotes.length > 0 && roleEst.role !== 'drums' && roleEst.role !== 'perc') {
      let minP = 127;
      let maxP = 0;
      for (const n of laneNotes) {
        if (n.pitch < minP) minP = n.pitch;
        if (n.pitch > maxP) maxP = n.pitch;
      }
      range = [midiToNoteName(minP), midiToNoteName(maxP)];
      density = Math.round((laneNotes.length / windowBarCount) * 10) / 10;
    } else if (lane.kind === 'instrument' && laneNotes.length > 0) {
      density = Math.round((laneNotes.length / windowBarCount) * 10) / 10;
    }

    const lufs = stemLufsByLane.get(lane.id);
    const sharePct =
      lufs !== undefined && totalStemEnergy > 0
        ? Math.round(((stemLinearEnergy.get(lane.id) ?? 0) / totalStemEnergy) * 100)
        : undefined;

    const grid = buildLaneGridLine(lane, roleEst.role, doc, laneNotes, startBar, endBar, bpb, beatsPerChar);
    const melody =
      lane.kind === 'instrument' &&
      laneNotes.length > 0 &&
      roleEst.role !== 'drums' &&
      roleEst.role !== 'perc'
        ? buildLaneMelodyLine(laneNotes, startBar, endBar, bpb)
        : undefined;
    const lyrics = extractLaneLyricsPerBar(doc, lane.id, startBar, endBar);

    return {
      id: lane.id,
      name: lane.name,
      kind: lane.kind,
      role: roleEst.role,
      roleUncertain: roleEst.uncertain,
      src,
      ...(lane.sends ? { sends: lane.sends } : {}),
      ...(lane.duck ? { duck: lane.duck } : {}),
      ...(range ? { range } : {}),
      ...(density !== undefined ? { density } : {}),
      ...(lufs !== undefined ? { lufs } : {}),
      ...(sharePct !== undefined ? { sharePct } : {}),
      grid,
      ...(melody ? { melody } : {}),
      ...(lyrics.length > 0 ? { lyrics } : {}),
    };
  });

  // Findings (T10)
  const findings: TrackFinding[] = [];

  for (const clip of doc.clips) {
    if (clip.source.kind !== 'pattern') continue;
    const patternId = clip.source.patternId;
    const pattern = doc.patterns.find((candidate) => candidate.id === patternId);
    if (pattern && pattern.notes.length === 0) {
      findings.push({ kind: 'empty-pattern', where: clip.id, detail: pattern.id });
    }
  }

  if (mixInfo && mixInfo.lufs <= -70) {
    const hasContent = doc.clips.length > 0 || doc.patterns.some((pattern) => pattern.notes.length > 0);
    if (hasContent) {
      const reasons: string[] = [];
      if (doc.lanes.length > 0 && doc.lanes.every((lane) => lane.mute)) reasons.push('all lanes muted');
      const emptyPatternClips = doc.clips.filter((clip) => {
        if (clip.source.kind !== 'pattern') return false;
        const patternId = clip.source.patternId;
        return doc.patterns.find((pattern) => pattern.id === patternId)?.notes.length === 0;
      });
      if (emptyPatternClips.length) reasons.push(`empty patterns in clips ${emptyPatternClips.map((clip) => clip.id).join(', ')}`);
      const zeroedSamples = Number((render?.manifest as unknown as { zeroedSamples?: number } | undefined)?.zeroedSamples ?? 0);
      if (zeroedSamples > 0) reasons.push(`NaN guard zeroed ${zeroedSamples} samples`);
      if (reasons.length === 0) reasons.push('possible NaN guard (zeroed sample count unavailable)');
      findings.push({ kind: 'silence', where: 'mix', detail: `${formatOneDec(mixInfo.lufs)} LUFS; reason=${reasons.join('; ')}` });
    }
  }

  // 1. clipping
  if (mixInfo && mixInfo.peakDbfs >= -0.3) {
    findings.push({
      kind: 'clipping',
      where: 'mix',
      detail: `peak=${formatOneDec(mixInfo.peakDbfs)}dBFS`,
    });
  }

  // 2. masking (shared rule with `aus listen`: dominant bands overlapping within < 3.0 dB)
  if (render && stemMaskingInputs.length >= 2) {
    for (const m of detectStemMasking(stemMaskingInputs)) {
      findings.push({
        kind: 'masking',
        where: `bars ${startBar}..${endBar + 1} ${m.laneIds[0]}×${m.laneIds[1]}`,
        detail: `${formatBandLabel(m.band)}Hz Δ${formatOneDec(m.diffDb)}dB`,
      });
    }
  }

  // 3. mud & 4. harsh from mix octave bands
  if (mixInfo) {
    const bandByLabel = new Map(mixInfo.bands.map((b) => [b.label, b.db]));
    const midAvg = ((bandByLabel.get('500-1k') ?? -60) + (bandByLabel.get('1k-2k') ?? -60)) / 2;
    const lowMid = bandByLabel.get('125-250') ?? -96;
    if (lowMid > -36 && lowMid - midAvg > 6) {
      findings.push({
        kind: 'mud',
        where: 'mix',
        detail: `125-250Hz +${formatOneDec(lowMid - midAvg)}dB vs midrange`,
      });
    }
    const upper2k = bandByLabel.get('2k-4k') ?? -96;
    const upper4k = bandByLabel.get('4k-8k') ?? -96;
    if (upper2k > -36 && upper2k - midAvg > 6) {
      findings.push({
        kind: 'harsh',
        where: 'mix',
        detail: `2k-4kHz +${formatOneDec(upper2k - midAvg)}dB vs midrange`,
      });
    } else if (upper4k > -36 && upper4k - midAvg > 6) {
      findings.push({
        kind: 'harsh',
        where: 'mix',
        detail: `4k-8kHz +${formatOneDec(upper4k - midAvg)}dB vs midrange`,
      });
    }
  }

  // 5. empty-bar (symbolic or sonic silence)
  for (let bar = startBar; bar <= endBar; bar++) {
    const bs = (bar - 1) * bpb;
    const be = bar * bpb;
    const hasAnyClip = doc.clips.some(
      (c) => (!opts.laneId || laneIdSet.has(c.laneId)) && c.startBeat < be && c.startBeat + c.lengthBeats > bs,
    );
    const barEnergy = barEnergies?.find((e) => e.bar === bar);
    if (!hasAnyClip) {
      findings.push({
        kind: 'empty-bar',
        where: `bar ${bar}`,
        detail: '0 clips',
      });
    } else if (barEnergy && barEnergy.lufs <= -70) {
      findings.push({
        kind: 'empty-bar',
        where: `bar ${bar}`,
        detail: `${formatOneDec(barEnergy.lufs)} LUFS`,
      });
    }
  }

  // 6. level-jump between consecutive bars (>= 3.0 dB)
  if (barEnergies && barEnergies.length >= 2) {
    const sectionStarts = new Set(sections.map((s) => s.startBar));
    for (let i = 1; i < barEnergies.length; i++) {
      const prev = barEnergies[i - 1];
      const cur = barEnergies[i];
      if (prev.lufs <= -60 || cur.lufs <= -60) continue;
      const delta = Math.round((cur.lufs - prev.lufs) * 10) / 10;
      if (Math.abs(delta) >= 3.0) {
        const sign = delta >= 0 ? '+' : '';
        const secNote = sectionStarts.has(cur.bar) ? ' (section start, likely intended)' : '';
        findings.push({
          kind: 'level-jump',
          where: `bar ${cur.bar}`,
          detail: `${sign}${formatOneDec(delta)}dB${secNote}`,
        });
      }
    }
  }

  // 7. abrupt-end (rendered mix tail > -24 dBFS in final 10 ms)
  if (render) {
    const mixCh = render.mixPcm.channels;
    const len = Math.min(mixCh[0]?.length ?? 0, opts.bars ? Math.round(toBeat * secPerBeat * render.mixPcm.sampleRate) : Number.POSITIVE_INFINITY);
    const tailFrames = Math.min(len, Math.max(1, Math.round(0.01 * render.mixPcm.sampleRate)));
    if (len > tailFrames) {
      let sq = 0;
      for (let ch = 0; ch < mixCh.length; ch++) {
        for (let i = len - tailFrames; i < len; i++) {
          const s = mixCh[ch][i];
          sq += s * s;
        }
      }
      const rms = Math.sqrt(sq / (tailFrames * mixCh.length));
      const endDb = rms > 1e-9 ? 20 * Math.log10(rms) : -120;
      if (endDb > -24) {
        findings.push({
          kind: 'abrupt-end',
          where: `bar ${endBar}`,
          detail: `end_rms=${formatOneDec(endDb)}dBFS`,
        });
      }
    }
  }

  // 8. off-key-note (when key confidence >= 0.50)
  if (keyEst.confidence >= 0.5) {
    let offKeyCount = 0;
    for (const n of visibleNotes) {
      if (n.isDrum) continue;
      const pc = ((Math.round(n.pitch) % 12) + 12) % 12;
      if (!keyEst.scalePcs.has(pc)) {
        const bar = Math.floor(n.startBeat / bpb) + 1;
        findings.push({
          kind: 'off-key-note',
          where: `${n.laneId} bar ${bar}`,
          detail: `${midiToNoteName(n.pitch)} (outside ${keyEst.tonic} ${keyEst.mode})`,
        });
        offKeyCount++;
        if (offKeyCount >= 5) break;
      }
    }
  }

  // Images (T11) — only list images known to exist
  const images = opts.images ?? {};

  // Open / working comment pins (T12)
  const comments = (opts.asks ?? [])
    .filter((c) => c.status !== 'resolved')
    .map((c) => ({
      id: c.id,
      status: c.status,
      selection: formatSelectionForSheet(c.selection, doc.tempo.sig),
      text: c.question,
    }));

  // Automation summaries (A20)
  const automation: AutoSummaryInfo[] = (doc.automation ?? [])
    .filter((a) => (opts.laneId ? a.target === opts.laneId : a.target === 'master' || laneIdSet.has(a.target)))
    .map((a) => ({
      target: a.target,
      param: a.param,
      summary: formatAutoSummary(a, doc.tempo.sig),
    }));

  return {
    schema: 'aus.sheet/1',
    slug: doc.slug,
    revision: doc.revision,
    renderRevision,
    bpm,
    sig: [doc.tempo.sig[0], doc.tempo.sig[1]],
    bars: totalBars,
    windowBars: [startBar, endBar],
    durationSec: totalDurationSec,
    ...(tailSec !== undefined ? { tailSec } : {}),
    key: {
      tonic: keyEst.tonic,
      mode: keyEst.mode,
      confidence: keyEst.confidence,
      candidates: keyEst.candidates,
    },
    ...(mixInfo ? { mix: mixInfo } : {}),
    sections,
    lanes,
    gridResolution,
    chords,
    ...(barEnergies ? { energy: barEnergies } : {}),
    ...(automation.length > 0 ? { automation } : {}),
    findings,
    images,
    comments,
    infoLines,
  };
}

function renderSheetAtDetail(
  data: TrackSheetData,
  detail: DescribeDetail,
  extraHeaders: string[],
): string[] {
  const lines: string[] = [];

  // T1
  lines.push('@aus-sheet 1');
  // T2
  const renderTok = data.renderRevision !== null ? String(data.renderRevision) : 'none';
  lines.push(
    `@track ${data.slug} rev ${data.revision} render ${renderTok} bpm ${data.bpm} sig ${data.sig[0]}/${data.sig[1]} bars ${data.bars} dur=${formatOneDec(data.durationSec)}s key=${data.key.candidates.map((candidate) => `${candidate.tonic} ${candidate.mode} ${candidate.confidence.toFixed(2)}`).join(' | ')}`,
  );

  // T13 header info lines
  for (const info of extraHeaders) lines.push(info);
  for (const info of data.infoLines) lines.push(info);

  // T3 Mix (only when rendered)
  if (data.mix) {
    const bandsStr = data.mix.bands.map((b) => `${b.label}:${b.db}`).join(' ');
    lines.push(
      `mix: lufs=${formatOneDec(data.mix.lufs)} peak=${formatOneDec(data.mix.peakDbfs)} lra=${formatOneDec(data.mix.lra)}${data.mix.width !== undefined ? ` width=${formatOneDec(data.mix.width)}` : ''} bands ${bandsStr}`,
    );
  }

  // T4 Sections (end-exclusive bar ranges matching --bars per TEXT-FORMATS §6)
  for (const sec of data.sections) {
    const ePart = sec.energyLufs !== undefined ? ` energy=${formatOneDec(sec.energyLufs)}` : '';
    const lanesPart = sec.lanes.length > 0 ? sec.lanes.join(',') : 'none';
    lines.push(
      `section ${sec.id} "${escapeQuoted(sec.name)}" bars ${sec.startBar}..${sec.endBar + 1}${ePart} lanes=${lanesPart}`,
    );
  }

  // T5 Lanes
  for (const lane of data.lanes) {
    const roleTok = lane.roleUncertain ? `role~=${lane.role}` : `role=${lane.role}`;
    const parts = [
      `lane ${lane.id} "${escapeQuoted(lane.name)}" ${lane.kind}`,
      roleTok,
      `src=${lane.src}`,
    ];
    if (lane.range) parts.push(`range=${lane.range[0]}..${lane.range[1]}`);
    if (lane.density !== undefined) parts.push(`density=${formatOneDec(lane.density)}`);
    if (lane.lufs !== undefined) parts.push(`lufs=${formatOneDec(lane.lufs)}`);
    if (lane.sharePct !== undefined) parts.push(`share=${lane.sharePct}%`);
    if (lane.sends) parts.push(`send=reverb:${lane.sends.reverb ?? 0},delay:${lane.sends.delay ?? 0}`);
    if (lane.duck) parts.push(`duck=${lane.duck.sourceLaneId}:${lane.duck.depth}:${lane.duck.releaseMs}ms`);
    lines.push(parts.join(' '));
  }

  // T6 Bar grid (standard, full; end-exclusive bar range matching --bars)
  if (detail === 'standard' || detail === 'full') {
    lines.push(`grid: bars ${data.windowBars[0]}..${data.windowBars[1] + 1} (${data.gridResolution})`);
    for (const lane of data.lanes) {
      lines.push(`  ${lane.id} ${lane.grid}`);
    }
  }

  // T7 Harmony (standard, full)
  if (detail === 'standard' || detail === 'full') {
    const chordStr = data.chords.map((c) => `${c.bar}:${c.chord}`).join(' ');
    lines.push(`chords: ${chordStr}`);
  }

  // T8 Energy (standard, full, when rendered)
  if ((detail === 'standard' || detail === 'full') && data.energy && data.energy.length > 0) {
    const energyStr = data.energy.map((e) => `${e.bar}:${formatOneDec(e.lufs)}`).join(' ');
    lines.push(`energy: ${energyStr}`);
  }

  // T9 Melody (full)
  if (detail === 'full') {
    for (const lane of data.lanes) {
      if (lane.melody) {
        lines.push(`  ${lane.id}.melody: ${lane.melody}`);
      }
    }
  }

  // Lyrics per bar (voice lanes / any lane with pattern lyrics)
  const lanesWithLyrics = data.lanes.filter((l) => l.lyrics && l.lyrics.length > 0);
  if (lanesWithLyrics.length > 0) {
    lines.push('lyrics:');
    for (const lane of lanesWithLyrics) {
      const barStr = lane.lyrics!.map((e) => `${e.bar}:"${escapeQuoted(e.text)}"`).join(' ');
      lines.push(`  ${lane.id} ${barStr}`);
    }
  }

  // Automation summary per lane (A20)
  if (data.automation && data.automation.length > 0) {
    if (detail === 'summary') {
      lines.push(`auto: ${data.automation.map((a) => a.summary).join(' ; ')}`);
    } else {
      lines.push('auto:');
      for (const a of data.automation) {
        lines.push(`  ${a.summary}`);
      }
    }
  }

  // T10 Findings
  if (data.findings.length > 0) {
    lines.push('findings:');
    for (const f of data.findings) {
      lines.push(`  - ${f.kind} ${f.where} ${f.detail}`);
    }
  } else {
    lines.push('findings: none');
  }

  // T11 Images
  const imgParts: string[] = [];
  if (data.images.arrangement) imgParts.push(`arrangement=${data.images.arrangement}`);
  if (data.images.mix) imgParts.push(`mix=${data.images.mix}`);
  if (data.images.patterns) {
    for (const p of data.images.patterns) {
      imgParts.push(`pattern.${p.id}=${p.path}`);
    }
  }
  if (imgParts.length > 0) {
    lines.push(`images: ${imgParts.join(' ')}`);
  } else {
    lines.push('images: none — run aus look arrangement / aus look mix');
  }

  // T12 Comment pins
  for (const c of data.comments) {
    lines.push(`# ▲ ${c.id} ${c.status} ${c.selection} "${escapeQuoted(c.text)}"`);
  }

  return lines;
}

/**
 * Format `TrackSheetData` into `@aus-sheet 1` text obeying TEXT-FORMATS §0.5 budget rules
 * with declared degradation (never silent truncation).
 */
export function formatTrackSheet(
  data: TrackSheetData,
  opts: { detail?: DescribeDetail; maxLines?: number; maxChars?: number } = {},
): string {
  const requestedDetail: DescribeDetail = opts.detail ?? 'standard';
  const maxLines = opts.maxLines ?? 80;
  const maxChars = opts.maxChars ?? 8000;

  const fits = (lines: string[]): boolean => {
    if (lines.length > maxLines) return false;
    const chars = lines.reduce((acc, l) => acc + l.length + 1, 0);
    return chars <= maxChars;
  };

  // Try requested detail first
  let lines = renderSheetAtDetail(data, requestedDetail, []);
  if (fits(lines)) {
    return `${lines.join('\n')}\n`;
  }

  // Degradation ladder: full -> standard -> summary
  const ladder: DescribeDetail[] =
    requestedDetail === 'full'
      ? ['standard', 'summary']
      : requestedDetail === 'standard'
        ? ['summary']
        : [];

  for (const nextDetail of ladder) {
    const notice = `# degraded=${requestedDetail}->${nextDetail} (budget ${maxLines} lines)`;
    lines = renderSheetAtDetail(data, nextDetail, [notice]);
    if (fits(lines)) {
      return `${lines.join('\n')}\n`;
    }
  }

  // Still over budget at summary: explicitly elide tail elements with declared marker
  const finalDetail: DescribeDetail = 'summary';
  const degradedNotice =
    requestedDetail !== finalDetail
      ? `# degraded=${requestedDetail}->${finalDetail} (budget ${maxLines} lines)`
      : `# degraded=${finalDetail}+elide (budget ${maxLines} lines)`;
  const baseLines = renderSheetAtDetail(data, finalDetail, [degradedNotice]);

  if (maxLines <= 3) {
    const kept = baseLines.slice(0, Math.max(1, maxLines - 1));
    const elidedCount = baseLines.length - kept.length;
    kept.push(`# elided ${elidedCount} lines (budget ${maxLines} lines)`);
    return `${kept.join('\n')}\n`;
  }

  const kept: string[] = [];
  let chars = 0;
  const reserveLine = `# elided 0000 lines (budget ${maxLines} lines)`;
  const charLimit = Math.max(80, maxChars - reserveLine.length - 2);
  const lineLimit = Math.max(2, maxLines - 1);

  for (let i = 0; i < baseLines.length; i++) {
    const l = baseLines[i];
    if (kept.length >= lineLimit || (kept.length >= 2 && chars + l.length + 1 > charLimit)) {
      const remaining = baseLines.length - i;
      kept.push(`# elided ${remaining} lines (budget ${maxLines} lines)`);
      break;
    }
    kept.push(l);
    chars += l.length + 1;
  }

  return `${kept.join('\n')}\n`;
}
