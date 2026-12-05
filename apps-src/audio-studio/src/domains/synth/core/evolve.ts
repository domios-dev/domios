import FFT from 'fft.js';
import type { EngineDef, Instrument, Pcm, VoiceFactory } from '../../../shared/contract';
import { clamp } from './dsp-math';
import { deriveSeed, Xorshift32 } from './prng';
import { renderNotes } from './render-notes';
import { breed, mutate } from './variants';

export const MAX_EVOLVE_BUDGET = 400;
export const DEFAULT_EVOLVE_BUDGET = 200;
export const DEFAULT_EVOLVE_POPULATION = 12;
export const EVOLVE_DURATION_SEC = 1.0;
export const EVOLVE_GATE_SEC = 0.7;

export interface EvolveProgress {
  gen: number;
  evals: number;
  best: number;
}

export interface EvolveOptions {
  /** Target audio PCM to match. */
  target: Pcm;
  /** Pitch MIDI note used for candidate renders (default 60 = C4). */
  note?: number;
  /** Maximum candidate evaluations (1..400, default 200). */
  budget?: number;
  /** Offspring per generation λ (2..64, default 12). */
  population?: number;
  /** Deterministic PRNG seed (default 1). */
  seed?: number;
  /** Optional note gate duration inside the 1s render (default 0.7s). */
  gateSec?: number;
  /** Offline voice factory (`ctx.services['synth.createVoice']`). */
  createVoice?: VoiceFactory;
  /** Sample/slice PCM lookup for sampler instruments. */
  pcm?: (sampleId: string) => Pcm | undefined;
  /** Optional progress callback invoked once per generation. */
  onProgress?: (p: EvolveProgress) => void;
}

export interface EvolveResult {
  improved: boolean;
  bestInstrument: Instrument | null;
  startDistance: number;
  finalDistance: number;
  evaluations: number;
  generations: number;
  progress: EvolveProgress[];
  note: number;
  seed: number;
  budget: number;
  population: number;
}

interface MelFilter {
  startBin: number;
  weights: Float32Array;
}

interface FeatureExtractor {
  sampleRate: number;
  frameSize: number;
  hopSize: number;
  numSamples: number;
  numFrames: number;
  numMels: number;
  extract(mono: Float32Array): AudioFeatures;
}

export interface AudioFeatures {
  logMel: Float32Array;
  rmsEnv: Float32Array;
  rmsPeak: number;
}

function hzToMel(hz: number): number {
  return 2595 * Math.log10(1 + hz / 700);
}

function melToHz(mel: number): number {
  return 700 * (Math.pow(10, mel / 2595) - 1);
}

/** Mix multi-channel PCM down to mono Float32Array. */
export function downmixPcmToMono(pcm: Pcm): Float32Array {
  if (pcm.channels.length === 0) return new Float32Array(0);
  if (pcm.channels.length === 1) return pcm.channels[0];
  const len = pcm.channels[0].length;
  const out = new Float32Array(len);
  const inv = 1 / pcm.channels.length;
  for (let c = 0; c < pcm.channels.length; c++) {
    const ch = pcm.channels[c];
    const n = Math.min(len, ch.length);
    for (let i = 0; i < n; i++) {
      out[i] += ch[i] * inv;
    }
  }
  return out;
}

/** Linearly resample mono audio and pad/truncate to exact `targetSamples`. */
function resampleAndFit(mono: Float32Array, srcRate: number, dstRate: number, targetSamples: number): Float32Array {
  const out = new Float32Array(targetSamples);
  if (mono.length === 0 || srcRate <= 0 || dstRate <= 0) return out;
  if (srcRate === dstRate) {
    const n = Math.min(mono.length, targetSamples);
    out.set(mono.subarray(0, n), 0);
    return out;
  }
  const ratio = srcRate / dstRate;
  const maxDst = Math.min(targetSamples, Math.floor(mono.length / ratio));
  for (let i = 0; i < maxDst; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = mono[idx] ?? 0;
    const s1 = mono[idx + 1] ?? s0;
    out[i] = s0 + (s1 - s0) * frac;
  }
  return out;
}

function createFeatureExtractor(sampleRate: number, numSamples: number, numMels = 40): FeatureExtractor {
  const frameSize = sampleRate >= 32000 ? 1024 : 512;
  const hopSize = frameSize >> 1;
  const numBins = (frameSize >> 1) + 1;
  const numFrames = Math.max(1, Math.floor((Math.max(numSamples, frameSize) - frameSize) / hopSize) + 1);

  const window = new Float32Array(frameSize);
  const wScale = (2 * Math.PI) / frameSize;
  for (let i = 0; i < frameSize; i++) {
    window[i] = 0.5 * (1 - Math.cos(wScale * i));
  }

  // Build triangular mel filterbank
  const fMin = 40;
  const fMax = Math.min(10000, sampleRate * 0.49);
  const melMin = hzToMel(fMin);
  const melMax = hzToMel(fMax);
  const melPoints = new Float64Array(numMels + 2);
  for (let m = 0; m < numMels + 2; m++) {
    melPoints[m] = melToHz(melMin + ((melMax - melMin) * m) / (numMels + 1));
  }
  const binFreq = sampleRate / frameSize;

  const filters: MelFilter[] = [];
  for (let m = 0; m < numMels; m++) {
    const fLo = melPoints[m];
    const fMid = melPoints[m + 1];
    const fHi = melPoints[m + 2];
    const startBin = Math.max(1, Math.floor(fLo / binFreq));
    const endBin = Math.min(numBins - 1, Math.ceil(fHi / binFreq));
    const len = Math.max(1, endBin - startBin + 1);
    const weights = new Float32Array(len);
    let weightSum = 0;
    for (let b = startBin; b <= endBin; b++) {
      const f = b * binFreq;
      let w = 0;
      if (f >= fLo && f <= fMid && fMid > fLo) {
        w = (f - fLo) / (fMid - fLo);
      } else if (f > fMid && f <= fHi && fHi > fMid) {
        w = (fHi - f) / (fHi - fMid);
      }
      weights[b - startBin] = w;
      weightSum += w;
    }
    if (weightSum > 0) {
      for (let i = 0; i < weights.length; i++) weights[i] /= weightSum;
    } else {
      const midBin = clamp(Math.round(fMid / binFreq), startBin, endBin);
      weights[midBin - startBin] = 1;
    }
    filters.push({ startBin, weights });
  }

  const fft = new FFT(frameSize);
  const fftIn = new Float64Array(frameSize);
  const fftOut = fft.createComplexArray() as unknown as number[];
  const power = new Float32Array(numBins);

  return {
    sampleRate,
    frameSize,
    hopSize,
    numSamples,
    numFrames,
    numMels,
    extract(mono: Float32Array): AudioFeatures {
      const logMel = new Float32Array(numFrames * numMels);
      const rmsEnv = new Float32Array(numFrames);
      let rmsPeak = 0;

      for (let f = 0; f < numFrames; f++) {
        const start = f * hopSize;
        let sqSum = 0;
        for (let i = 0; i < frameSize; i++) {
          const s = start + i < mono.length ? mono[start + i] : 0;
          sqSum += s * s;
          fftIn[i] = s * window[i];
        }
        const rms = Math.sqrt(sqSum / frameSize);
        rmsEnv[f] = rms;
        if (rms > rmsPeak) rmsPeak = rms;

        fft.realTransform(fftOut, fftIn);
        for (let b = 0; b < numBins; b++) {
          const re = fftOut[2 * b];
          const im = fftOut[2 * b + 1];
          power[b] = (re * re + im * im) / frameSize;
        }

        const base = f * numMels;
        for (let m = 0; m < numMels; m++) {
          const flt = filters[m];
          const w = flt.weights;
          let melPow = 0;
          for (let j = 0; j < w.length; j++) {
            melPow += w[j] * power[flt.startBin + j];
          }
          logMel[base + m] = Math.log(1e-5 + Math.sqrt(Math.max(0, melPow)));
        }
      }

      return { logMel, rmsEnv, rmsPeak };
    },
  };
}

/**
 * Compute log-mel spectrogram L1 + amplitude-envelope distance between two feature sets.
 */
export function computeFeatureDistance(cand: AudioFeatures, target: AudioFeatures): number {
  const nMel = Math.min(cand.logMel.length, target.logMel.length);
  let melSum = 0;
  for (let i = 0; i < nMel; i++) {
    melSum += Math.abs(cand.logMel[i] - target.logMel[i]);
  }
  const melL1 = nMel > 0 ? melSum / (nMel * 5.0) : 0;

  const nEnv = Math.min(cand.rmsEnv.length, target.rmsEnv.length);
  const envScale = Math.max(target.rmsPeak, 0.05);
  let envSum = 0;
  for (let i = 0; i < nEnv; i++) {
    envSum += Math.abs(cand.rmsEnv[i] - target.rmsEnv[i]) / envScale;
  }
  const envShape = nEnv > 0 ? envSum / nEnv : 0;
  const peakTerm = Math.abs(Math.log(1e-4 + cand.rmsPeak) - Math.log(1e-4 + target.rmsPeak)) / 5.0;
  const envDist = 0.75 * envShape + 0.25 * peakTerm;

  return 0.75 * melL1 + 0.25 * envDist;
}

/**
 * Compute log-mel + amplitude-envelope distance directly between two mono waveforms at `sampleRate`.
 */
export function computeAudioDistance(
  candidateMono: Float32Array,
  targetMono: Float32Array,
  sampleRate: number,
): number {
  const n = Math.max(candidateMono.length, targetMono.length);
  const extractor = createFeatureExtractor(sampleRate, n);
  return computeFeatureDistance(extractor.extract(candidateMono), extractor.extract(targetMono));
}

function renderMonoNote(
  instrument: Instrument,
  engineDef: EngineDef,
  pitch: number,
  sampleRate: number,
  durationSec: number,
  gateSec: number,
  noteSeed: number,
  createVoice?: VoiceFactory,
  pcm?: (sampleId: string) => Pcm | undefined,
): Float32Array {
  const rendered = renderNotes(
    instrument,
    [{ pitch, startSec: 0, durSec: gateSec, velocity: 0.85, seed: noteSeed }],
    {
      sampleRate,
      durationSec,
      engine: engineDef,
      createVoice,
      pcm,
    },
  );
  const n = rendered.frames;
  const mono = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    mono[i] = 0.5 * (rendered.left[i] + rendered.right[i]);
  }
  return mono;
}

/**
 * Single-threaded (μ, λ) evolution strategy over instrument parameters,
 * minimising log-mel spectrogram L1 + amplitude-envelope distance against a target sample.
 * Strict CPU budget (<= 400 evaluations, 1s note renders). Never returns a result worse than start.
 */
export function evolveInstrument(
  startInstrument: Instrument,
  engineDef: EngineDef,
  opts: EvolveOptions,
): EvolveResult {
  const budget = clamp(Math.round(opts.budget ?? DEFAULT_EVOLVE_BUDGET), 1, MAX_EVOLVE_BUDGET);
  const population = clamp(Math.round(opts.population ?? DEFAULT_EVOLVE_POPULATION), 2, 64);
  const seed = Number.isFinite(opts.seed) ? Math.trunc(opts.seed!) : 1;
  const note = clamp(Math.round(opts.note ?? 60), 0, 127);
  const gateSec = clamp(opts.gateSec ?? EVOLVE_GATE_SEC, 0.1, EVOLVE_DURATION_SEC);

  // Use up to 24 kHz for lightweight, accurate mel-spectrogram evaluation
  const srcRate = opts.target.sampleRate > 0 ? opts.target.sampleRate : 48000;
  const evalRate = srcRate > 24000 ? 24000 : srcRate;
  const evalSamples = Math.max(512, Math.round(EVOLVE_DURATION_SEC * evalRate));

  const targetMonoRaw = downmixPcmToMono(opts.target);
  const targetMono = resampleAndFit(targetMonoRaw, srcRate, evalRate, evalSamples);

  const extractor = createFeatureExtractor(evalRate, evalSamples);
  const targetFeatures = extractor.extract(targetMono);
  const noteSeed = deriveSeed(seed, 0x1a2b3c4d);

  const evaluate = (inst: Instrument): number => {
    const mono = renderMonoNote(
      inst,
      engineDef,
      note,
      evalRate,
      EVOLVE_DURATION_SEC,
      gateSec,
      noteSeed,
      opts.createVoice,
      opts.pcm,
    );
    return computeFeatureDistance(extractor.extract(mono), targetFeatures);
  };

  const startDistance = evaluate(startInstrument);
  let bestInst = startInstrument;
  let bestDist = startDistance;

  const mutablePaths = engineDef.params
    .filter((p) => p.type !== 'ref' && p.path !== 'voices')
    .map((p) => p.path);

  const mu = Math.max(2, Math.floor(population / 3));
  let parents: Array<{ inst: Instrument; dist: number }> = [{ inst: startInstrument, dist: startDistance }];
  let sigma = 0.35;
  let evaluations = 0;
  let gen = 0;
  const progress: EvolveProgress[] = [];

  const pickParent = (rng: Xorshift32): Instrument => {
    if (parents.length === 1) return parents[0].inst;
    // Rank-biased selection favoring top parents
    const u = rng.nextFloat();
    const idx = Math.min(parents.length - 1, Math.floor(u * u * parents.length));
    return parents[idx].inst;
  };

  while (evaluations < budget && mutablePaths.length > 0) {
    gen += 1;
    const genCount = Math.min(population, budget - evaluations);
    const offspring: Array<{ inst: Instrument; dist: number }> = [];
    let genImproved = false;

    for (let i = 0; i < genCount; i++) {
      const childSeed = deriveSeed(seed, gen * 1009 + i + 1);
      const rng = new Xorshift32(childSeed);
      let candidate: Instrument;

      if (i % 6 === 0 && parents.length >= 2) {
        // Recombination of two parents from the elite pool
        const pA = parents[0].inst;
        const idxB = 1 + Math.floor(rng.nextFloat() * (parents.length - 1));
        const pB = parents[Math.min(idxB, parents.length - 1)].inst;
        candidate = breed(pA, pB, engineDef, {
          seed: childSeed,
          mix: 0.3 + rng.nextFloat() * 0.4,
          mutationAmount: clamp(sigma * 0.5, 0.04, 0.3),
        });
      } else if (i % 3 === 1) {
        // Focused coordinate/block mutation: perturb 1..3 parameters without disturbing the rest
        const parent = pickParent(rng);
        const kCount = Math.min(mutablePaths.length, 1 + Math.floor(rng.nextFloat() * 3));
        const picked: string[] = [];
        for (let k = 0; k < kCount; k++) {
          const pIdx = Math.floor(rng.nextFloat() * mutablePaths.length);
          const pathName = mutablePaths[Math.min(pIdx, mutablePaths.length - 1)];
          if (!picked.includes(pathName)) picked.push(pathName);
        }
        candidate = mutate(parent, engineDef, {
          amount: clamp(sigma * 1.35, 0.06, 0.9),
          seed: childSeed,
          only: picked,
        });
      } else if (i % 3 === 2) {
        // Fine local search around a top parent
        const parent = pickParent(rng);
        candidate = mutate(parent, engineDef, {
          amount: clamp(sigma * 0.45, 0.03, 0.45),
          seed: childSeed,
          keep: ['voices'],
        });
      } else {
        // Global exploration step
        const parent = pickParent(rng);
        candidate = mutate(parent, engineDef, {
          amount: sigma,
          seed: childSeed,
          keep: ['voices'],
        });
      }

      const dist = evaluate(candidate);
      evaluations += 1;
      offspring.push({ inst: candidate, dist });

      if (dist < bestDist) {
        bestDist = dist;
        bestInst = candidate;
        genImproved = true;
      }
    }

    // Adapt step size
    if (genImproved) {
      sigma = Math.min(0.55, sigma * 1.05);
    } else {
      sigma = Math.max(0.04, sigma * 0.8);
    }

    // Select next generation's μ parents: top offspring + keep all-time best if not superseded
    offspring.sort((a, b) => a.dist - b.dist);
    const nextParents: Array<{ inst: Instrument; dist: number }> = [];
    if (offspring.length === 0 || bestDist < offspring[0].dist) {
      nextParents.push({ inst: bestInst, dist: bestDist });
    }
    for (const child of offspring) {
      if (nextParents.length >= mu) break;
      nextParents.push(child);
    }
    parents = nextParents;

    const p: EvolveProgress = { gen, evals: evaluations, best: bestDist };
    progress.push(p);
    opts.onProgress?.(p);
  }

  const improved = bestDist < startDistance - 1e-9;
  const bestInstrument: Instrument | null = improved
    ? {
        id: startInstrument.id,
        name: `${startInstrument.name} · evolved`,
        engine: startInstrument.engine,
        params: bestInst.params,
        lineage: {
          op: 'evolve',
          parents: [startInstrument.id],
          seed,
          generation: (startInstrument.lineage?.generation ?? 0) + 1,
        },
        version: 1,
      }
    : null;

  return {
    improved,
    bestInstrument,
    startDistance,
    finalDistance: improved ? bestDist : startDistance,
    evaluations,
    generations: gen,
    progress,
    note,
    seed,
    budget,
    population,
  };
}
