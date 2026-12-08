import type { EngineDef, Instrument, ParamValue, Pcm, VoiceFactory } from '../../../../shared/contract';
import { ampToDb } from '../features';
import { computeStft, downmixToMono } from '../stft';
import type { AnalysisResult, EngineKind, FitPatch } from '../types';
import { fitAdditive } from './additive';
import { fitFm } from './fm';
import { fitSampler } from './sampler';
import { fitSubtractive } from './subtractive';
import { fitWavetable } from './wavetable';

export type FitEngineChoice = 'auto' | EngineKind;

/**
 * Exact set of parameter paths declared in TEXT-FORMATS §2.3 per built-in engine.
 */
export const COMMON_PARAM_PATHS: ReadonlySet<string> = new Set([
  'amp.gain',
  'amp.env',
  'amp.velocity',
  'pitch.tune',
  'pitch.glide',
  'voices',
  'filter.type',
  'filter.cutoff',
  'filter.q',
  'filter.env',
  'filter.env_amount',
  'filter.keytrack',
  'noise.level',
  'noise.color',
  'noise.band',
  'noise.env',
  'lfo.target',
  'lfo.rate',
  'lfo.depth',
]);

export const ENGINE_SPECIFIC_PARAM_PATHS: Record<EngineKind, ReadonlySet<string>> = {
  additive: new Set(['partials', 'partials.phase']),
  wavetable: new Set([
    'wave.frame.1',
    'wave.frame.2',
    'wave.frame.3',
    'wave.frame.4',
    'wave.frame.5',
    'wave.frame.6',
    'wave.frame.7',
    'wave.frame.8',
    'wave.scan',
  ]),
  fm: new Set([
    'fm.algorithm',
    'op1.ratio',
    'op1.level',
    'op1.env',
    'op1.feedback',
    'op2.ratio',
    'op2.level',
    'op2.env',
    'op2.feedback',
    'op3.ratio',
    'op3.level',
    'op3.env',
    'op3.feedback',
    'op4.ratio',
    'op4.level',
    'op4.env',
    'op4.feedback',
  ]),
  subtractive: new Set([
    'osc1.wave',
    'osc1.level',
    'osc1.octave',
    'osc1.detune',
    'osc1.pw',
    'osc2.wave',
    'osc2.level',
    'osc2.octave',
    'osc2.detune',
    'osc2.pw',
    'sub.level',
  ]),
  sampler: new Set(['sample', 'sample.root', 'sample.range', 'sample.loop', 'loop.range']),
};

export function isValidParamPathForEngine(engine: EngineKind, path: string): boolean {
  if (COMMON_PARAM_PATHS.has(path)) return true;
  if (ENGINE_SPECIFIC_PARAM_PATHS[engine].has(path)) return true;
  if (engine === 'sampler' && /^map\.[A-G]#?-?\d+$/.test(path)) return true;
  return false;
}

/**
 * Filter fitted params so we only ever emit paths declared by the target engine
 * (checked against C's EngineDef when available, and always against TEXT-FORMATS §2.3).
 */
export function filterParamsForEngine(
  engine: EngineKind,
  params: Record<string, ParamValue>,
  engineDef?: EngineDef,
): Record<string, ParamValue> {
  const declared = engineDef ? new Set(engineDef.params.map((p) => p.path)) : null;
  const out: Record<string, ParamValue> = {};
  for (const [k, v] of Object.entries(params)) {
    if (!isValidParamPathForEngine(engine, k)) continue;
    if (declared && !declared.has(k) && !(engine === 'sampler' && k.startsWith('map.'))) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Fit an instrument patch from an AnalysisResult for the requested engine (`auto` uses `suggest.engine`).
 */
export function fitInstrument(
  analysis: AnalysisResult,
  choice: FitEngineChoice = 'auto',
  engineDef?: EngineDef,
): FitPatch {
  const engine: EngineKind = choice === 'auto' ? analysis.suggest.engine : choice;
  let raw: FitPatch;
  switch (engine) {
    case 'additive':
      raw = fitAdditive(analysis);
      break;
    case 'subtractive':
      raw = fitSubtractive(analysis);
      break;
    case 'fm':
      raw = fitFm(analysis);
      break;
    case 'wavetable':
      raw = fitWavetable(analysis);
      break;
    case 'sampler':
      raw = fitSampler(analysis);
      break;
  }

  return {
    engine: raw.engine,
    params: filterParamsForEngine(raw.engine, raw.params, engineDef),
  };
}

/**
 * Compute normalized Log-Spectral Distance (LSD) between source PCM and rendered voice PCM.
 * Returns a deterministic error score in [0, 1] where 0 is an identical spectrum and < 0.15 is a close fit.
 */
export function computeLogSpectralDistance(
  sourceMono: Float32Array,
  renderedMono: Float32Array,
  sampleRate: number,
  frameSize = 2048,
  hopSize = 512,
): number {
  const len = Math.min(sourceMono.length, renderedMono.length);
  if (len === 0) return 0;

  const srcNorm = normalizeRms(sourceMono.subarray(0, len));
  const rndNorm = normalizeRms(renderedMono.subarray(0, len));
  if (rndNorm.rms <= 1e-8) return 1;

  const stftSrc = computeStft(srcNorm.data, sampleRate, { frameSize, hopSize });
  const stftRnd = computeStft(rndNorm.data, sampleRate, { frameSize, hopSize });

  const numFrames = Math.min(stftSrc.numFrames, stftRnd.numFrames);
  const numBins = stftSrc.numBins;
  if (numFrames === 0 || numBins < 2) return 0;

  // Dynamic range floor: -60 dB relative to peak bin
  const floorDb = -60;
  let maxSrcMag = 0;
  let maxRndMag = 0;
  for (let f = 0; f < numFrames; f++) {
    const ms = stftSrc.magnitudes[f];
    const mr = stftRnd.magnitudes[f];
    for (let k = 1; k < numBins; k++) {
      if (ms[k] > maxSrcMag) maxSrcMag = ms[k];
      if (mr[k] > maxRndMag) maxRndMag = mr[k];
    }
  }
  if (maxSrcMag <= 1e-9 || maxRndMag <= 1e-9) return 1;

  let sumFrameLsd = 0;
  let activeFrames = 0;
  const invRange = 1 / Math.abs(floorDb);

  for (let f = 0; f < numFrames; f++) {
    const ms = stftSrc.magnitudes[f];
    const mr = stftRnd.magnitudes[f];

    // Skip near-silent frames in source
    let frameMaxSrc = 0;
    for (let k = 1; k < numBins; k++) {
      if (ms[k] > frameMaxSrc) frameMaxSrc = ms[k];
    }
    if (frameMaxSrc < maxSrcMag * 1e-2) continue; // skip frames below -40 dB re peak

    let sqDiffSum = 0;
    const count = numBins - 1;
    for (let k = 1; k < numBins; k++) {
      const dbS = ampToDb(ms[k] / maxSrcMag, floorDb);
      const dbR = ampToDb(mr[k] / maxRndMag, floorDb);
      const d = (dbS - dbR) * invRange;
      sqDiffSum += d * d;
    }
    sumFrameLsd += Math.sqrt(sqDiffSum / count);
    activeFrames++;
  }

  if (activeFrames === 0) return 0;
  const meanLsd = sumFrameLsd / activeFrames;
  return Math.round(meanLsd * 10000) / 10000;
}

function normalizeRms(x: Float32Array): { data: Float32Array; rms: number } {
  let sumSq = 0;
  for (let i = 0; i < x.length; i++) sumSq += x[i] * x[i];
  const rms = x.length > 0 ? Math.sqrt(sumSq / x.length) : 0;
  const out = new Float32Array(x.length);
  if (rms > 1e-9) {
    const scale = 1 / rms;
    for (let i = 0; i < x.length; i++) out[i] = x[i] * scale;
  }
  return { data: out, rms };
}

/**
 * Verify a fitted patch by rendering it through `synth.createVoice` at the measured f0
 * for the source duration and computing log-spectral distance averaged over frames.
 */
export function evaluateFitError(
  patch: FitPatch,
  analysis: AnalysisResult,
  sourcePcm: Pcm,
  createVoice: VoiceFactory,
): number {
  const sampleRate = sourcePcm.sampleRate;
  const sourceMono = downmixToMono(sourcePcm);
  const totalSamples = sourceMono.length;
  if (totalSamples === 0) return 0;

  const tempInstrument: Instrument = {
    id: 'ins_fit_eval',
    name: 'Fit evaluation',
    engine: patch.engine,
    params: patch.params,
    version: 1,
  };

  const midiPitch = analysis.f0.midi ?? 69;
  const voice = createVoice(
    tempInstrument,
    { pitch: midiPitch, velocity: 1.0, seed: 1 },
    sampleRate,
    (sampleId) => (sampleId === analysis.sound.sampleId ? sourcePcm : undefined),
  );

  const outL = new Float32Array(totalSamples);
  const outR = new Float32Array(totalSamples);
  const blockSize = 128; // ADR-001 D3 fixed block size

  // Hold note through body; release near the tail unless partials carry their own t60
  const releaseTailSamples = Math.min(
    Math.floor(totalSamples * 0.25),
    Math.round(Math.min(0.2, analysis.envelope.releaseTailSec) * sampleRate),
  );
  const noteOffSample = Math.max(blockSize, totalSamples - releaseTailSamples);
  let noteOffSent = false;

  for (let offset = 0; offset < totalSamples; offset += blockSize) {
    if (!noteOffSent && offset >= noteOffSample) {
      voice.noteOff();
      noteOffSent = true;
    }
    const frames = Math.min(blockSize, totalSamples - offset);
    voice.render(outL, outR, offset, frames);
    if (voice.finished) break;
  }

  const renderedMono = new Float32Array(totalSamples);
  for (let i = 0; i < totalSamples; i++) {
    renderedMono[i] = 0.5 * (outL[i] + outR[i]);
  }

  return computeLogSpectralDistance(
    sourceMono,
    renderedMono,
    sampleRate,
    analysis.params.frameSize,
    analysis.params.hopSize,
  );
}
