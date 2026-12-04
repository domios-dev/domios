import type { Pcm } from '../../../shared/contract';
import { classifyAndSuggest } from './classify';
import { computeEnvelope } from './envelope';
import { computeFeatures } from './features';
import { computeNoise } from './noise';
import { computeOnsets } from './onsets';
import { computePartials } from './partials';
import { computeStft, DEFAULT_FRAME_SIZE, DEFAULT_HOP_SIZE, downmixToMono } from './stft';
import { computeYin } from './yin';
import type { AnalysisImages, AnalysisResult, SpectralFeatures, TimeRange } from './types';

export interface AnalyseOptions {
  analysisId?: string;
  sampleId?: string;
  sliceId?: string;
  name?: string;
  frameSize?: number;
  hopSize?: number;
  range?: TimeRange;
  images?: AnalysisImages;
}

/**
 * Run full deterministic audio analysis on decoded PCM and return full-precision AnalysisResult JSON.
 */
export function analysePcm(pcm: Pcm, opts: AnalyseOptions = {}): AnalysisResult {
  return analysePcmWithFeatures(pcm,opts).result;
}

/** Reuse previously computed spectral features for the same PCM window and STFT settings. */
export function analysePcmWithFeatures(pcm:Pcm, opts:AnalyseOptions = {}, knownFeatures?:SpectralFeatures): {result:AnalysisResult;features:SpectralFeatures} {
  const frameSize = opts.frameSize ?? DEFAULT_FRAME_SIZE;
  const hopSize = opts.hopSize ?? DEFAULT_HOP_SIZE;
  const sampleRate = pcm.sampleRate;
  const channels = pcm.channels.length;
  const fullMono = downmixToMono(pcm);

  // Slice PCM if a range is specified (still recording full parameters)
  const fullDur = sampleRate > 0 ? fullMono.length / sampleRate : 0;
  let mono = fullMono;
  let range: TimeRange | undefined;
  if (opts.range) {
    const startSec = Math.max(0, opts.range.startSec);
    const endSec = Math.min(fullDur, Math.max(startSec, opts.range.endSec));
    const sIdx = Math.floor(startSec * sampleRate);
    const eIdx = Math.min(fullMono.length, Math.ceil(endSec * sampleRate));
    mono = fullMono.subarray(sIdx, eIdx);
    range = { startSec, endSec };
  }

  const durationSec = sampleRate > 0 ? mono.length / sampleRate : 0;

  const stft = computeStft(mono, sampleRate, { frameSize, hopSize });
  const features = knownFeatures ?? computeFeatures(mono, stft);
  const envelope = computeEnvelope(mono, stft);
  const f0 = computeYin(mono, sampleRate, { hopSize });
  const partials = computePartials(stft, f0, { peakAtSec: envelope.peakAtMs / 1000 });
  const noise = computeNoise(stft, partials);
  const onsets = computeOnsets(mono, stft);
  const { soundClass, suggest } = classifyAndSuggest({
    features,
    f0,
    partials,
    envelope,
    noise,
    onsets,
    durationSec,
  });

  const result: AnalysisResult = {
    schema: 'aus.analysis/1',
    analysisId: opts.analysisId ?? 'ana1',
    sound: {
      sampleId: opts.sampleId ?? 'smp1',
      ...(opts.sliceId ? { sliceId: opts.sliceId } : {}),
      name: opts.name ?? 'untitled.wav',
      durationSec,
      ...(range ? { sourceDurationSec: fullDur } : {}),
      sampleRate,
      channels,
      peakDbfs: features.peakDbfs,
      rmsDbfs: features.rmsDbfs,
    },
    params: {
      frameSize,
      hopSize,
      window: 'hann',
      ...(range ? { range } : {}),
    },
    summary: {
      centroidHz: features.centroidHz,
      rolloff85Hz: features.rolloff85Hz,
      flatness: features.flatness,
      noiseRatio: noise.ratio,
      zcr: features.zcr,
      soundClass,
    },
    f0,
    partials,
    envelope,
    noise,
    bands: features.octaveBands,
    onsets,
    centroidTrack: features.centroidTrack,
    images: opts.images ?? {},
    suggest,
  };
  return {result,features};
}
