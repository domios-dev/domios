import type { LaneChorus } from '../../../../shared/contract';

/** Deterministic two-tap stereo ensemble chorus. Delay buffers are local to the render. */
export function applyChorusStereo(left: Float64Array, right: Float64Array, params: LaneChorus, sampleRate: number): void {
  const n = Math.min(left.length, right.length);
  const depth = Math.max(0, Math.min(20, params.depthMs)) * sampleRate / 1000;
  const mix = Math.max(0, Math.min(1, params.mix));
  const rate = Math.max(0.01, Math.min(8, params.rateHz));
  if (!n || !depth || !mix || !(sampleRate > 0)) return;
  const dryL = left.slice(0, n);
  const dryR = right.slice(0, n);
  const ringL = new Float64Array(Math.ceil(depth * 3) + 4);
  const ringR = new Float64Array(ringL.length);
  const mask = ringL.length;
  const base = Math.max(1, Math.ceil(depth * 2));
  for (let i = 0; i < n; i++) {
    ringL[i % mask] = dryL[i];
    ringR[i % mask] = dryR[i];
    const phase = 2 * Math.PI * rate * i / sampleRate;
    const dL = base + depth * Math.sin(phase);
    const dR = base + depth * Math.sin(phase + Math.PI / 2);
    const read = (ring: Float64Array, delay: number): number => {
      const pos = (i - delay + mask * 2) % mask;
      const lo = Math.floor(pos);
      const t = pos - lo;
      return ring[lo] * (1 - t) + ring[(lo + 1) % mask] * t;
    };
    left[i] = dryL[i] * (1 - mix) + read(ringR, dR) * mix;
    right[i] = dryR[i] * (1 - mix) + read(ringL, dL) * mix;
  }
}
