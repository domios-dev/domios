import type { Pcm } from '../../../shared/contract';
import type { LoudnessResult } from '../../render/core/loudness';
import type { SpectralFeatures } from './types';

export type RenderMetricKind = 'loudness' | 'features' | 'analysis' | 'extras';
export function measurementKey(kind:RenderMetricKind, target:string, start:number, end:number, sampleRate:number) {
  return {version:1,kind,target,start,end,sampleRate};
}
export function measurementWindow(pcm:Pcm, startSec?:number, endSec?:number): {start:number;end:number} {
  const len=pcm.channels[0]?.length ?? 0;
  const start=startSec === undefined ? 0 : Math.max(0,Math.min(len,Math.round(startSec*pcm.sampleRate)));
  const end=endSec === undefined ? len : Math.max(start,Math.min(len,Math.round(endSec*pcm.sampleRate)));
  return {start,end};
}
export interface DescribeWindowExtras { lra:number; width:number }
export type RenderMetric = LoudnessResult | SpectralFeatures | DescribeWindowExtras;
export type RenderMetrics = Map<string, RenderMetric>;
