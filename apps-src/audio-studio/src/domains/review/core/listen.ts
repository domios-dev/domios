import type { Pcm } from '../../../shared/contract';
import { analysePcmWithFeatures } from '../../analysis/core/analyse';
import {
  detectStemMasking,
  findDominantOctaveBands,
  MASKING_ACTIVE_STEM_PEAK_DBFS,
  type StemMaskingInput,
} from '../../analysis/core/masking';
import type { AnalysisResult, OctaveBand, SpectralFeatures } from '../../analysis/core/types';
import { measureLoudness, type LoudnessResult } from '../../render/core/loudness';
import type { BarLyricEntry } from '../../synth/core/phonemes';

export type ListenDetail = 'summary' | 'standard';


export interface ClippingReport {
  clipping: boolean;
  clippedSamples: number;
  peakDbfs: number;
}

export interface LaneListenMetrics {
  laneId: string;
  stem: string;
  laneName?: string;
  loudnessLufs: number;
  /** Sample peak of the lane in the listened window. */
  peakDbfs: number;
  /** RMS of the lane (mono downmix) in the listened window. */
  rmsDbfs: number;
  clipping: boolean;
  clippedSamples: number;
  dominantBands: string[];
  bands: OctaveBand[];
  lyrics?: BarLyricEntry[];
}

export interface MaskingHint {
  band: string;
  stems: [string, string];
  laneIds: [string, string];
  dbA: number;
  dbB: number;
  diffDb: number;
}

export interface ListenAnalysisResult {
  schema: 'aus.listen/1';
  project: string;
  revision: number;
  target: string;
  bars?: string;
  rangeSec?: { startSec: number; endSec: number };
  durationSec: number;
  tailSec?: number;
  sampleRate: number;
  channels: number;
  loudnessLufs: number;
  peakDbfs: number;
  clipping: ClippingReport;
  summary: {
    centroidHz: number;
    rolloff85Hz: number;
    flatness: number;
    noiseRatio: number;
    zcr: number;
    soundClass: string;
  };
  bands: OctaveBand[];
  lanes: LaneListenMetrics[];
  automation?: string[];
  masking: MaskingHint[];
}

const CLIP_SAMPLE_THRESHOLD = 0.999;
const CLIP_PEAK_DBFS = -0.1;

export function detectClipping(pcm: Pcm, peakDbfs: number): ClippingReport {
  let clippedSamples = 0;
  for (const ch of pcm.channels) {
    for (let i = 0; i < ch.length; i++) {
      if (Math.abs(ch[i]) >= CLIP_SAMPLE_THRESHOLD) {
        clippedSamples += 1;
      }
    }
  }
  return {
    clipping: clippedSamples > 0 || peakDbfs >= CLIP_PEAK_DBFS,
    clippedSamples,
    peakDbfs,
  };
}

export interface ListenContext {
  project:string; revision:number; target:string; bars?:string;
  rangeSec?:{startSec:number;endSec:number}; tailSec?:number; automation?:string[];
}

export interface ListenWindowMeasurement {
  analysis:AnalysisResult; clipping:ClippingReport;
  sampleRate:number; channels:number; frames:number;
}
export interface MeasuredListenStem {
  name:string; laneId:string; laneName?:string; lyrics?:BarLyricEntry[];
  loudness:LoudnessResult; measurement:ListenWindowMeasurement;
}
export function measureListenWindow(pcm:Pcm, known?:{loudness?:LoudnessResult;features?:SpectralFeatures}): {
  measurement:ListenWindowMeasurement; loudness:LoudnessResult; features:SpectralFeatures;
} {
  const loudness=known?.loudness ?? measureLoudness(pcm.channels,pcm.sampleRate);
  const {result:analysis,features}=analysePcmWithFeatures(pcm,{},known?.features);
  return { loudness,features,measurement:{
    analysis,clipping:detectClipping(pcm,loudness.peakDbfs),
    sampleRate:pcm.sampleRate,channels:pcm.channels.length,frames:pcm.channels[0]?.length ?? 0,
  }};
}
export function composeListen(params: ListenContext & {
  loudness:LoudnessResult; measurement:ListenWindowMeasurement; stems:MeasuredListenStem[];
}): ListenAnalysisResult {
  const {project,revision,target,bars,rangeSec,loudness,measurement}=params;
  const lanes:LaneListenMetrics[]=[], maskingInputs:StemMaskingInput[]=[];
  for (const stem of params.stems) {
    const loud=stem.loudness, clip=stem.measurement.clipping, ana=stem.measurement.analysis;
    const domBands=loud.peakDbfs>MASKING_ACTIVE_STEM_PEAK_DBFS ? findDominantOctaveBands(ana.bands) : [];
    lanes.push({
      laneId:stem.laneId,stem:stem.name,...(stem.laneName ? {laneName:stem.laneName} : {}),
      loudnessLufs:loud.loudnessLufs,peakDbfs:loud.peakDbfs,rmsDbfs:ana.sound.rmsDbfs,clipping:clip.clipping,
      clippedSamples:clip.clippedSamples,dominantBands:domBands.map(b=>b.label),bands:ana.bands,
      ...(stem.lyrics?.length ? {lyrics:stem.lyrics} : {}),
    });
    maskingInputs.push({laneId:stem.laneId,stem:stem.name,peakDbfs:loud.peakDbfs,bands:ana.bands});
  }
  const durationSec=measurement.sampleRate>0 ? measurement.frames/measurement.sampleRate : 0;
  return {
    schema:'aus.listen/1',project,revision,target,...(bars ? {bars} : {}),...(rangeSec ? {rangeSec} : {}),
    durationSec:Math.round(durationSec*10000)/10000,
    ...(params.tailSec !== undefined && params.tailSec>0.05 ? {tailSec:Math.round(params.tailSec*1000)/1000} : {}),
    sampleRate:measurement.sampleRate,channels:measurement.channels,
    loudnessLufs:loudness.loudnessLufs,peakDbfs:loudness.peakDbfs,clipping:measurement.clipping,
    summary:measurement.analysis.summary,bands:measurement.analysis.bands,lanes,
    ...(params.automation?.length ? {automation:params.automation} : {}),
    masking:detectStemMasking(maskingInputs),
  };
}

function formatBands(bands: OctaveBand[]): string {
  return bands
    .map((b, i) => {
      const db = Math.round(b.db);
      return i === 0 ? `${b.label}:${db}dB` : `${b.label}:${db}`;
    })
    .join(' ');
}

/**
 * Formats ListenAnalysisResult as deterministic read-only `@aus-analysis 1` text (CONTRACT §14.8).
 */
export function formatListenText(result: ListenAnalysisResult, detail: ListenDetail = 'standard'): string {
  const lines: string[] = [];
  lines.push('@aus-analysis 1');
  lines.push(
    `@sound ${result.target} "${result.project}@rev${result.revision}" dur=${result.durationSec.toFixed(3)}s ` +
      `sr=${result.sampleRate} ch=${result.channels} peak=${result.peakDbfs.toFixed(1)}dBFS ` +
      `lufs=${result.loudnessLufs.toFixed(1)}LUFS`,
  );

  const rangeParts: string[] = [];
  if (result.bars) rangeParts.push(`bars=${result.bars}`);
  if (result.rangeSec) {
    rangeParts.push(`range=${result.rangeSec.startSec.toFixed(3)}s..${result.rangeSec.endSec.toFixed(3)}s`);
  }
  const rangeSuffix = rangeParts.length > 0 ? ` ${rangeParts.join(' ')}` : '';
  lines.push(`@analysis listen frame=2048 hop=512 window=hann detail=${detail}${rangeSuffix}`);
  if (result.tailSec !== undefined && result.tailSec > 0.05) {
    lines.push(`# tail=${result.tailSec.toFixed(2)}s (export and render include the release tail)`);
  }

  lines.push(
    `summary: centroid=${Math.round(result.summary.centroidHz)}Hz rolloff85=${Math.round(result.summary.rolloff85Hz)}Hz ` +
      `flatness=${result.summary.flatness.toFixed(2)} noise_ratio=${result.summary.noiseRatio.toFixed(2)} ` +
      `zcr=${result.summary.zcr.toFixed(3)} class=${result.summary.soundClass}`,
  );
  lines.push(
    `loudness: integrated=${result.loudnessLufs.toFixed(1)}LUFS peak=${result.peakDbfs.toFixed(1)}dBFS ` +
      `clipping=${result.clipping.clipping ? `yes (${result.clipping.clippedSamples} samples)` : 'none'}`,
  );
  lines.push(`bands: ${formatBands(result.bands)}`);

  if (result.lanes.length > 0) {
    if (detail === 'summary') {
      const compact = result.lanes
        .map((l) => `${l.stem}=${l.loudnessLufs.toFixed(1)}LUFS/pk${l.peakDbfs.toFixed(1)}/rms${l.rmsDbfs.toFixed(1)}dBFS${l.clipping ? '[CLIP]' : ''}`)
        .join(' ');
      lines.push(`lanes: ${compact}`);
    } else {
      lines.push('lanes:');
      for (const lane of result.lanes) {
        const dom = lane.dominantBands.length > 0 ? ` dominant=${lane.dominantBands.join(',')}` : '';
        const clipText = lane.clipping ? ` clipping=yes(${lane.clippedSamples})` : ' clipping=none';
        lines.push(
          `  ${lane.laneId} ${lane.stem} lufs=${lane.loudnessLufs.toFixed(1)}LUFS ` +
            `peak=${lane.peakDbfs.toFixed(1)}dBFS rms=${lane.rmsDbfs.toFixed(1)}dBFS${clipText}${dom}`,
        );
      }
    }
  }

  const lyricLanes = result.lanes.filter((l) => l.lyrics && l.lyrics.length > 0);
  if (lyricLanes.length > 0) {
    if (detail === 'summary') {
      const compact = lyricLanes
        .map((l) => `${l.laneId} ${l.lyrics!.map((e) => `${e.bar}:"${e.text.replace(/"/g, '\\"')}"`).join(' ')}`)
        .join(' ; ');
      lines.push(`lyrics: ${compact}`);
    } else {
      lines.push('lyrics:');
      for (const lane of lyricLanes) {
        const barStr = lane.lyrics!.map((e) => `${e.bar}:"${e.text.replace(/"/g, '\\"')}"`).join(' ');
        lines.push(`  ${lane.laneId} ${lane.stem} ${barStr}`);
      }
    }
  }

  if (result.automation && result.automation.length > 0) {
    if (detail === 'summary') {
      lines.push(`auto: ${result.automation.join(' ; ')}`);
    } else {
      lines.push('auto:');
      for (const summary of result.automation) {
        lines.push(`  ${summary}`);
      }
    }
  }

  if (result.masking.length === 0) {
    lines.push('masking: none');
  } else if (detail === 'summary') {
    const top = result.masking
      .slice(0, 4)
      .map((m) => `${m.band}(${m.stems[0]}<->${m.stems[1]},${m.diffDb.toFixed(1)}dB)`)
      .join(' ');
    lines.push(`masking: ${top}`);
  } else {
    lines.push('masking:');
    for (const m of result.masking) {
      lines.push(
        `  ${m.band}: ${m.stems[0]} (${m.dbA.toFixed(1)}dB) <-> ${m.stems[1]} (${m.dbB.toFixed(1)}dB) diff=${m.diffDb.toFixed(1)}dB`,
      );
    }
  }

  return `${lines.join('\n')}\n`;
}
