import { BLOCK_SIZE, centsToRatio, clamp, midiToHz, parseFmAlgorithm } from '../dsp-math';
import { EnvAdsrBlock, type EnvSpec } from './env-adsr';
import type { BlockInput, DspBlock } from './types';

export interface FmOpConfig {
  ratio: number;
  level: number;
  env: EnvSpec;
  feedback: number;
}

const TWO_PI = 2.0 * Math.PI;
// Phase modulation index scale (radians at modulator level=1.0).
// At level=0.5, index = 2.0 rad (near global max of Bessel J1, clear f0 +/- f_m sidebands).
const PM_INDEX_SCALE = 4.0;
const FB_SCALE = 2.0;

/**
 * FM phase-modulation operator block.
 * Supports both:
 * 1) Multi-operator matrix driven by an algorithm string ("2>1 3>1") where
 *    operators not modulating any other operator act as carriers.
 * 2) Single-operator mode modulated by `inputs.mod` for custom agent graphs.
 */
export class FmOperatorBlock implements DspBlock {
  readonly outL = new Float64Array(BLOCK_SIZE);
  readonly outR = null;
  readonly finished = false;

  private readonly numOps: number;
  private readonly ratios: Float64Array;
  private readonly levels: Float64Array;
  private readonly feedbacks: Float64Array;
  private readonly envs: EnvAdsrBlock[];
  private readonly phases: Float64Array;
  private readonly prev1: Float64Array;
  private readonly prev2: Float64Array;
  private readonly curOut: Float64Array;

  // Adjacency: modsFor[opIdx] lists 0-based modulator indices feeding opIdx
  private readonly modsFor: number[][];
  private readonly evalOrder: number[];
  private readonly carriers: number[];

  private readonly baseFreqHz: number;
  private readonly sampleRate: number;

  constructor(
    ops: FmOpConfig[],
    algorithm: string,
    pitch: number,
    tuneCents: number,
    sampleRate: number,
  ) {
    this.baseFreqHz = midiToHz(pitch) * centsToRatio(tuneCents);
    this.sampleRate = sampleRate;

    const n = ops.length;
    this.numOps = n;
    this.ratios = new Float64Array(n);
    this.levels = new Float64Array(n);
    this.feedbacks = new Float64Array(n);
    this.envs = [];
    this.phases = new Float64Array(n);
    this.prev1 = new Float64Array(n);
    this.prev2 = new Float64Array(n);
    this.curOut = new Float64Array(n);

    for (let i = 0; i < n; i++) {
      this.ratios[i] = clamp(ops[i].ratio, 0.01, 32);
      this.levels[i] = clamp(ops[i].level, 0, 1);
      this.feedbacks[i] = clamp(ops[i].feedback, 0, 1);
      this.envs.push(new EnvAdsrBlock(ops[i].env, sampleRate));
    }

    const edges = parseFmAlgorithm(algorithm, n) ?? [];
    this.modsFor = Array.from({ length: n }, () => []);
    const isModulator = new Uint8Array(n);

    for (const e of edges) {
      const m = e.mod - 1;
      const c = e.car - 1;
      if (m >= 0 && m < n && c >= 0 && c < n) {
        if (!this.modsFor[c].includes(m)) {
          this.modsFor[c].push(m);
        }
        if (m !== c) {
          isModulator[m] = 1;
        }
      }
    }

    this.carriers = [];
    for (let i = 0; i < n; i++) {
      if (!isModulator[i]) {
        this.carriers.push(i);
      }
    }
    // Safety fallback if a cycle marks every op as modulator: treat op 0 as carrier
    if (this.carriers.length === 0 && n > 0) {
      this.carriers.push(0);
    }

    // Topological evaluation order (modulators before targets)
    const inDeg = new Int32Array(n);
    const outgoing: number[][] = Array.from({ length: n }, () => []);
    for (let c = 0; c < n; c++) {
      for (const m of this.modsFor[c]) {
        if (m !== c) {
          outgoing[m].push(c);
          inDeg[c]++;
        }
      }
    }
    const queue: number[] = [];
    for (let i = 0; i < n; i++) {
      if (inDeg[i] === 0) queue.push(i);
    }
    const order: number[] = [];
    while (queue.length > 0) {
      const u = queue.shift()!;
      order.push(u);
      for (const v of outgoing[u]) {
        inDeg[v]--;
        if (inDeg[v] === 0) queue.push(v);
      }
    }
    // Append any remaining cyclic nodes in deterministic order
    for (let i = 0; i < n; i++) {
      if (!order.includes(i)) order.push(i);
    }
    this.evalOrder = order;
  }

  noteOff(): void {
    for (let i = 0; i < this.envs.length; i++) {
      this.envs[i].noteOff();
    }
  }

  process(frames: number, inputs: Record<string, BlockInput | BlockInput[]>): void {
    const out = this.outL;
    if (this.numOps === 0) {
      out.fill(0, 0, frames);
      return;
    }

    const pitchMod = (inputs.pitchMod as BlockInput | undefined)?.L;
    const extMod = (inputs.mod as BlockInput | undefined)?.L;
    const invSr = 1.0 / this.sampleRate;
    const baseFreq = this.baseFreqHz;
    const evalOrder = this.evalOrder;
    const carriers = this.carriers;
    const modsFor = this.modsFor;

    for (let i = 0; i < frames; i++) {
      const f0 =
        pitchMod && pitchMod[i] !== 0
          ? baseFreq * Math.pow(2.0, (pitchMod[i] * 2.0) / 12.0)
          : baseFreq;

      for (let oi = 0; oi < evalOrder.length; oi++) {
        const k = evalOrder[oi];
        const envVal = this.envs[k].nextSample();
        const level = this.levels[k];

        // Accumulate modulation from upstream operators
        let modSum = 0;
        const mods = modsFor[k];
        for (let mi = 0; mi < mods.length; mi++) {
          const m = mods[mi];
          // Use current-sample output if already computed, else previous sample (cycles)
          modSum += (m === k ? this.prev1[k] : this.curOut[m]) * PM_INDEX_SCALE;
        }
        if (extMod && k === 0) {
          modSum += extMod[i] * PM_INDEX_SCALE;
        }

        const fb = this.feedbacks[k];
        if (fb > 0) {
          modSum += fb * FB_SCALE * 0.5 * (this.prev1[k] + this.prev2[k]);
        }

        const ph = this.phases[k];
        const val = level > 0 ? Math.sin(TWO_PI * ph + modSum) * level * envVal : 0;

        this.prev2[k] = this.prev1[k];
        this.prev1[k] = val;
        this.curOut[k] = val;

        const dt = clamp(f0 * this.ratios[k] * invSr, 0, 0.49);
        let nextPh = ph + dt;
        if (nextPh >= 1.0) nextPh -= Math.floor(nextPh);
        this.phases[k] = nextPh;
      }

      let sum = 0;
      for (let ci = 0; ci < carriers.length; ci++) {
        sum += this.curOut[carriers[ci]];
      }
      out[i] = sum;
    }
  }
}
