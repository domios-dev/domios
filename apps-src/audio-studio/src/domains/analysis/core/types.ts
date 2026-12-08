import type { ParamValue } from '../../../shared/contract';

export type SoundClass =
  | 'pitched-sustained'
  | 'pitched-percussive'
  | 'unpitched-percussive'
  | 'noise'
  | 'mixed';

export type NoiseColor = 'white' | 'pink' | 'brown';
export type EngineKind = 'additive' | 'wavetable' | 'fm' | 'subtractive' | 'sampler';
export type AnalysisDetail = 'summary' | 'standard' | 'full';

export interface TimeRange {
  startSec: number;
  endSec: number;
}

export interface AnalysisParams {
  frameSize: number;
  hopSize: number;
  window: 'hann';
  range?: TimeRange;
}

export interface SoundMeta {
  sampleId: string;
  sliceId?: string;
  name: string;
  durationSec: number;
  sourceDurationSec?: number;
  sampleRate: number;
  channels: number;
  peakDbfs: number;
  rmsDbfs: number;
}

export interface OctaveBand {
  label: string;
  lowHz: number;
  highHz: number;
  db: number;
}

export interface SpectralFeatures {
  centroidHz: number;
  rolloff85Hz: number;
  flatness: number;
  zcr: number;
  peakDbfs: number;
  rmsDbfs: number;
  octaveBands: OctaveBand[];
  centroidTrack: Array<{ t: number; hz: number }>;
}

export interface PitchPoint {
  t: number;
  hz: number | null;
  confidence: number;
  voiced: boolean;
}

export interface PitchSummary {
  medianHz: number | null;
  note: string | null;
  midi: number | null;
  cents: number | null;
  confidence: number;
  voiced: number;
  driftCents: number | null;
  vibrato: { rateHz: number; depthCents: number } | null;
  track: PitchPoint[];
}

export interface PartialTrackPoint {
  t: number;
  hz: number;
  db: number;
  amp: number;
}

export interface PartialInfo {
  index: number;
  freqHz: number;
  ratio: number;
  levelDb: number;
  amp: number;
  t60Sec: number | null;
  track: PartialTrackPoint[];
}

export interface RmsPoint {
  t: number;
  db: number;
}

export interface EnvelopeInfo {
  attackMs: number;
  peakAtMs: number;
  decay20dBMs: number;
  sustainDb: number;
  sustainLevel: number;
  releaseTailSec: number;
  rmsTrack: RmsPoint[];
  sustainRegion: TimeRange | null;
}

export interface NoiseInfo {
  ratio: number;
  bandLoHz: number;
  bandHiHz: number;
  color: NoiseColor;
  slopeDbPerOct: number;
}

export interface OnsetsInfo {
  timesSec: number[];
  tempo: { bpm: number; confidence: number } | null;
}

export interface SuggestInfo {
  engine: EngineKind;
  reason: string;
}

export interface AnalysisImages {
  spectrogram?: string;
  waveform?: string;
}

export interface AnalysisSummary {
  centroidHz: number;
  rolloff85Hz: number;
  flatness: number;
  noiseRatio: number;
  zcr: number;
  soundClass: SoundClass;
}

export interface AnalysisResult {
  schema: 'aus.analysis/1';
  analysisId: string;
  sound: SoundMeta;
  params: AnalysisParams;
  summary: AnalysisSummary;
  f0: PitchSummary;
  partials: PartialInfo[];
  envelope: EnvelopeInfo;
  noise: NoiseInfo;
  bands: OctaveBand[];
  onsets: OnsetsInfo;
  centroidTrack: Array<{ t: number; hz: number }>;
  images: AnalysisImages;
  suggest: SuggestInfo;
}

export interface StftResult {
  sampleRate: number;
  frameSize: number;
  hopSize: number;
  window: 'hann';
  numBins: number;
  numFrames: number;
  durationSec: number;
  /** Center time in seconds for each frame (frame i is centered at i * hopSize / sampleRate). */
  times: Float64Array;
  /** Sinusoid-calibrated peak amplitude magnitudes per frame (length numBins). */
  magnitudes: Float32Array[];
  /** One-sided power spectrum per frame (Parseval-normalized so sum_k weight_k * power[k] = frame mean-square). */
  powers: Float32Array[];
  /** Hann window energy sum(w^2). */
  windowEnergy: number;
  /** Hann window sum(w). */
  windowSum: number;
}

export interface FitPatch {
  engine: EngineKind;
  params: Record<string, ParamValue>;
}
