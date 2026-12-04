export { EnvAdsrBlock, normalizeEnvSpec, type EnvSpec } from './env-adsr';
export { FilterSvfBlock, SvfCore, type FilterType } from './filter-svf';
export { FmOperatorBlock, type FmOpConfig } from './fm-operator';
export { LfoBlock, type LfoTarget } from './lfo';
export { MixBlock } from './mix';
export { NoiseBlock, type NoiseColor } from './noise';
export { OscAdditiveBlock, type PartialTuple } from './osc-additive';
export { OscBasicBlock, type BasicWave } from './osc-basic';
export { buildWavetableFrame, OscWavetableBlock, type HarmonicTuple } from './osc-wavetable';
export { SamplerBlock, type LoopMode, type SamplerKeyEntry } from './sampler';
export type { BlockBuildContext, BlockInput, DspBlock } from './types';
export { VcaBlock } from './vca';
export { VoiceFormantBlock, type VoiceCarrierMode, type VoiceFormantOptions } from './voice-formant';

export const KNOWN_BLOCK_TYPES = [
  'osc.basic',
  'osc.additive',
  'osc.wavetable',
  'fm.operator',
  'noise',
  'filter.svf',
  'env.adsr',
  'lfo',
  'vca',
  'sampler',
  'mix',
  'voice.formant',
] as const;

export type KnownBlockType = (typeof KNOWN_BLOCK_TYPES)[number];

export const KNOWN_BLOCK_TYPE_SET: ReadonlySet<string> = new Set(KNOWN_BLOCK_TYPES);
