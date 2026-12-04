/**
 * Shared deterministic automation evaluator for offline and worker renders.
 */

import type { AutoPoint } from '../../../../shared/contract';
import { compileExpression, evaluateExpression, type CompiledExpression } from '../../../synth/core/expression';

export interface AutomationTiming { bpm: number; beatsPerBar: number }
const programs = new WeakMap<AutoPoint, { source: string; program: CompiledExpression }>();

export const AUTO_BLOCK_FRAMES = 32;

function expressionValue(point: AutoPoint, previousBeat: number, beat: number, timing: AutomationTiming): number {
  const source = point.expression!;
  let cached = programs.get(point);
  if (!cached || cached.source !== source) {
    cached = { source, program: compileExpression(source) };
    programs.set(point, cached);
  }
  return evaluateExpression(cached.program, {
    t: beat * 60 / timing.bpm,
    beat,
    bar: beat / timing.beatsPerBar,
    phase: (beat - previousBeat) / (point.beat - previousBeat),
  });
}

/** Fill control-rate samples without reducing the precision of breakpoint values. */
export function sampleAutomation(
  points: ReadonlyArray<AutoPoint>,
  startBeat: number,
  beatStep: number,
  output: Float64Array,
  evaluator: typeof evalAutomationAtBeat = evalAutomationAtBeat,
  timing?: AutomationTiming,
): Float64Array {
  for (let i = 0; i < output.length; i++) {
    output[i] = evaluator(points, startBeat + i * beatStep, timing);
  }
  return output;
}

/**
 * Evaluate a sorted automation curve at musical position `beat` (0-based beats).
 * - Holds the first value before `points[0].beat` and the last value after `points[last].beat`.
 * - Curve on point `i` (`lin` | `exp` | `step` | `expression`, default `lin`) defines the interpolation
 *   from `points[i - 1]` to `points[i]`.
 * - Expression `t` is project seconds, `beat`/`x` are project beats, `bar` is
 *   the zero-based bar position, and `phase` runs from 0 to 1 in the segment.
 * - For `exp`: exact geometric interpolation `v0 * (v1 / v0)^t` when both endpoints > 0
 *   (ideal for frequency sweeps); smooth monotonic exponential ramp `(e^(3t)-1)/(e^3-1)`
 *   when either endpoint <= 0 (e.g. drive.amount 0->0.8 or gain dB).
 */
export function evalAutomationAtBeat(
  points: ReadonlyArray<AutoPoint>,
  beat: number,
  timing: AutomationTiming = { bpm: 120, beatsPerBar: 4 },
): number {
  const len = points.length;
  if (len === 0) return 0;
  if (len === 1 || beat < points[0].beat) return points[0].value;
  const last = points[len - 1];
  if (beat >= last.beat) {
    return last.curve === 'expression' && last.expression !== undefined
      ? expressionValue(last, points[len - 2].beat, last.beat, timing) : last.value;
  }

  let lo = 0;
  let hi = len - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].beat <= beat) {
      lo = mid;
    } else {
      hi = mid;
    }
  }

  const p0 = points[lo];
  const p1 = points[lo + 1];
  const p0Value = lo > 0 && p0.curve === 'expression' && p0.expression !== undefined
    ? expressionValue(p0, points[lo - 1].beat, p0.beat, timing) : p0.value;
  if (beat === p0.beat && lo > 0 && p0.curve === 'expression') return p0Value;
  const span = p1.beat - p0.beat;
  if (span <= 1e-12) return p1.value;

  const curve = p1.curve ?? 'lin';
  if (curve === 'step') return p0Value;

  const t = (beat - p0.beat) / span;
  if (curve === 'expression' && p1.expression !== undefined) {
    return expressionValue(p1, p0.beat, beat, timing);
  }
  if (curve === 'exp') {
    if (p0Value > 0 && p1.value > 0) {
      return p0Value * Math.pow(p1.value / p0Value, t);
    }
    const k = 3;
    const denom = Math.exp(k) - 1;
    const shaped = (Math.exp(k * t) - 1) / denom;
    return p0Value + (p1.value - p0Value) * shaped;
  }

  return p0Value + (p1.value - p0Value) * t;
}
