import type { EngineDef, EngineParam, Instrument, ParamValue } from '../../../shared/contract';
import { clamp, parseFmAlgorithm, parsePitch, parseWaveScan } from './dsp-math';
import { formatParamValue } from './patch-text';
import { deriveSeed, hashString, Xorshift32 } from './prng';
import { BUILT_IN_ENGINE_MAP, cloneParamValue, defaultParamsForEngine, validateParamValue } from './registry';

const MUTATION_SCALE = 0.35;

const FM_ALGORITHMS = [
  '2>1',
  '2>1 3>1',
  '3>2 2>1',
  '4>3 3>2 2>1',
  '2>1 4>3',
  '2>1 3>1 4>1',
  '4>2 4>3 2>1 3>1',
  'none',
] as const;

export class VariantError extends Error {
  readonly rule: string;

  constructor(rule: string, message: string) {
    super(message);
    this.name = 'VariantError';
    this.rule = rule;
  }
}

export interface MutateOptions {
  /** Mutation strength in [0, 1]. */
  amount: number;
  /** Deterministic integer seed. */
  seed: number;
  /** Optional parameter paths to keep unchanged (exact path or prefix ending with `.*`). */
  keep?: string[];
  /** Optional subset of parameter paths to mutate (when set, all others stay unchanged). */
  only?: string[];
  /** Optional variant name override. */
  name?: string;
}

export interface BreedOptions {
  /** Deterministic integer seed. */
  seed: number;
  /** Crossover bias in [0, 1] (0 favors parent a, 1 favors parent b, default 0.5). */
  mix?: number;
  /** Small post-crossover mutation amount in [0, 1] (default 0.08). */
  mutationAmount?: number;
  /** Engine definition (falls back to built-in engine map when omitted). */
  engineDef?: EngineDef;
  /** Optional variant name override. */
  name?: string;
}

export interface ParamDelta {
  path: string;
  before: string;
  after: string;
}

export interface VariantTreeNode {
  id: string;
  name: string;
  engine: string;
  version: number;
  lineage?: Instrument['lineage'];
  fitError?: number;
  likes: number;
  children: VariantTreeNode[];
}

function nextGaussian(rng: Xorshift32): number {
  const u1 = Math.max(1e-12, rng.nextFloat());
  const u2 = rng.nextFloat();
  return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
}

function isLogUnit(unit?: string): boolean {
  return unit === 'Hz' || unit === 'kHz' || unit === 's' || unit === 'ms';
}

function roundClean(val: number, min: number, max: number, decimals = 6): number {
  const clamped = clamp(val, min, max);
  const rounded = Number(clamped.toFixed(decimals));
  if (Object.is(rounded, -0)) return 0;
  return clamp(rounded, min, max);
}

function toNormalized(val: number, min: number, max: number, logSpace: boolean): number {
  if (max <= min) return 0;
  const c = clamp(val, min, max);
  if (!logSpace) {
    return (c - min) / (max - min);
  }
  const eps = min > 0 ? 0 : max <= 5 ? 0.005 : 0.01;
  const lo = Math.log(min + eps);
  const hi = Math.log(max + eps);
  if (hi <= lo) return 0;
  return clamp((Math.log(c + eps) - lo) / (hi - lo), 0, 1);
}

function fromNormalized(u: number, min: number, max: number, logSpace: boolean): number {
  const uc = clamp(u, 0, 1);
  if (max <= min) return min;
  if (!logSpace) {
    return roundClean(min + uc * (max - min), min, max);
  }
  const eps = min > 0 ? 0 : max <= 5 ? 0.005 : 0.01;
  const lo = Math.log(min + eps);
  const hi = Math.log(max + eps);
  const raw = Math.exp(lo + uc * (hi - lo)) - eps;
  if (min === 0 && raw < 1e-6) return 0;
  return roundClean(raw, min, max);
}

function perturbScalar(
  val: number,
  min: number,
  max: number,
  logSpace: boolean,
  sigma: number,
  rng: Xorshift32,
): number {
  if (sigma <= 0 || max <= min) return clamp(val, min, max);
  const u = toNormalized(val, min, max, logSpace);
  const uNext = clamp(u + nextGaussian(rng) * sigma, 0, 1);
  return fromNormalized(uNext, min, max, logSpace);
}

function blendScalar(
  va: number,
  vb: number,
  min: number,
  max: number,
  logSpace: boolean,
  mix: number,
): number {
  if (max <= min) return min;
  const ua = toNormalized(va, min, max, logSpace);
  const ub = toNormalized(vb, min, max, logSpace);
  return fromNormalized(ua * (1 - mix) + ub * mix, min, max, logSpace);
}

function matchesPathFilter(paramPath: string, patterns: readonly string[]): boolean {
  for (const raw of patterns) {
    const pat = raw.trim();
    if (!pat) continue;
    if (pat === paramPath) return true;
    if (pat.endsWith('.*')) {
      const prefix = pat.slice(0, -1); // includes trailing dot
      if (paramPath.startsWith(prefix)) return true;
    } else if (paramPath.startsWith(`${pat}.`)) {
      return true;
    }
  }
  return false;
}

function mutateParamValue(
  paramDef: EngineParam,
  currentValue: ParamValue,
  amount: number,
  rng: Xorshift32,
): ParamValue {
  const effAmount = paramDef.key ? amount * 0.5 : amount;
  if (effAmount <= 0) return cloneParamValue(currentValue);
  const sigma = effAmount * MUTATION_SCALE;

  if ((paramDef.type as string) === 'boolean') return rng.nextFloat() < effAmount / 4 ? currentValue !== true : currentValue;

  switch (paramDef.type) {
    case 'number': {
      const cur = typeof currentValue === 'number' && Number.isFinite(currentValue) ? currentValue : Number(paramDef.default) || 0;
      const min = paramDef.min ?? Math.min(cur - 1, 0);
      const max = paramDef.max ?? Math.max(cur + 1, 1);
      return perturbScalar(cur, min, max, isLogUnit(paramDef.unit), sigma, rng);
    }

    case 'integer': {
      const cur = typeof currentValue === 'number' && Number.isFinite(currentValue) ? Math.round(currentValue) : Math.round(Number(paramDef.default) || 0);
      const min = paramDef.min !== undefined ? Math.ceil(paramDef.min) : cur - 1;
      const max = paramDef.max !== undefined ? Math.floor(paramDef.max) : cur + 1;
      const perturbed = perturbScalar(cur, min, max, false, sigma, rng);
      return clamp(Math.round(perturbed), min, max);
    }

    case 'enum': {
      const cur = String(currentValue ?? paramDef.default);
      if (paramDef.values && paramDef.values.length > 1) {
        if (rng.nextFloat() < effAmount / 4) {
          const others = paramDef.values.filter((v) => v !== cur);
          if (others.length > 0) {
            const idx = Math.floor(rng.nextFloat() * others.length);
            return others[Math.min(idx, others.length - 1)];
          }
        }
        return cur;
      }

      if (paramDef.path === 'wave.scan') {
        const parsed = parseWaveScan(cur) ?? { start: 0, end: 1, time: 1 };
        const s = roundClean(perturbScalar(parsed.start, 0, 1, false, sigma, rng), 0, 1, 4);
        const e = roundClean(perturbScalar(parsed.end, 0, 1, false, sigma, rng), 0, 1, 4);
        const t = roundClean(perturbScalar(parsed.time, 0, 10, true, sigma, rng), 0, 10, 4);
        return `start=${s} end=${e} time=${t}s`;
      }

      if (paramDef.path === 'fm.algorithm') {
        if (rng.nextFloat() < effAmount / 4) {
          const others = FM_ALGORITHMS.filter((alg) => alg !== cur);
          const idx = Math.floor(rng.nextFloat() * others.length);
          const picked = others[Math.min(idx, others.length - 1)];
          if (parseFmAlgorithm(picked, 4) !== null) return picked;
        }
        return cur;
      }

      return cur;
    }

    case 'envelope': {
      const base = (
        currentValue && typeof currentValue === 'object' && !Array.isArray(currentValue)
          ? currentValue
          : paramDef.default
      ) as { a: number; d: number; s: number; r: number; curve?: 'exp' | 'lin' };
      const a = perturbScalar(base.a, 0, 30, true, sigma, rng);
      const d = perturbScalar(base.d, 0, 30, true, sigma, rng);
      const s = perturbScalar(base.s, 0, 1, false, sigma, rng);
      const r = perturbScalar(base.r, 0, 30, true, sigma, rng);
      let curve: 'exp' | 'lin' = base.curve === 'lin' ? 'lin' : 'exp';
      if (rng.nextFloat() < effAmount / 4) {
        curve = curve === 'exp' ? 'lin' : 'exp';
      }
      return { a, d, s, r, curve };
    }

    case 'range': {
      const base = (
        currentValue && typeof currentValue === 'object' && !Array.isArray(currentValue)
          ? currentValue
          : paramDef.default
      ) as { lo: number; hi: number };
      const min = paramDef.min ?? 0;
      const max = paramDef.max ?? Math.max(base.hi, 1);
      // Preserve sentinel 0..0 ("full sample" / "off") on sample/loop range params
      if ((paramDef.path === 'sample.range' || paramDef.path === 'loop.range') && base.lo === 0 && base.hi === 0) {
        return { lo: 0, hi: 0 };
      }
      const logSpace = isLogUnit(paramDef.unit);
      let lo = perturbScalar(base.lo, min, max, logSpace, sigma, rng);
      let hi = perturbScalar(base.hi, min, max, logSpace, sigma, rng);
      if (lo > hi) {
        const tmp = lo;
        lo = hi;
        hi = tmp;
      }
      return { lo, hi };
    }

    case 'list': {
      const list = Array.isArray(currentValue)
        ? (currentValue as Array<[number, number] | [number, number, number]>)
        : [];
      const maxItems = paramDef.maxItems ?? 128;
      const capped = list.slice(0, maxItems);
      const out: Array<[number, number] | [number, number, number]> = [];
      for (const item of capped) {
        if (paramDef.path === 'partials') {
          const ratio = perturbScalar(item[0], 0.1, 64, true, sigma * 0.15, rng);
          const amp = perturbScalar(item[1], 0, 1, false, sigma, rng);
          if (item.length === 3) {
            const t60 = perturbScalar(item[2], 0, 30, true, sigma, rng);
            out.push([ratio, amp, t60]);
          } else {
            out.push([ratio, amp]);
          }
        } else if (paramDef.path.startsWith('wave.frame.')) {
          const harmonic = clamp(Math.round(item[0]), 1, 1024);
          const amp = perturbScalar(item[1], 0, 1, false, sigma, rng);
          out.push(item.length === 3 ? [harmonic, amp, item[2]] : [harmonic, amp]);
        } else {
          const x = perturbScalar(item[0], 0, Math.max(1, item[0] * 2), false, sigma, rng);
          const y = perturbScalar(item[1], 0, 1, false, sigma, rng);
          if (item.length === 3) {
            const z = perturbScalar(item[2], 0, Math.max(1, item[2] * 2), false, sigma, rng);
            out.push([x, y, z]);
          } else {
            out.push([x, y]);
          }
        }
      }
      return out;
    }

    case 'note': {
      const midi =
        typeof currentValue === 'number'
          ? currentValue
          : (parsePitch(String(currentValue)) ?? 60);
      const delta = nextGaussian(rng) * sigma * 12;
      return clamp(Math.round(midi + delta), 0, 127);
    }

    case 'map': {
      const src = (
        currentValue && typeof currentValue === 'object' && !Array.isArray(currentValue)
          ? currentValue
          : {}
      ) as Record<string, { slice: string; gainDb?: number; tuneCents?: number }>;
      const out: Record<string, { slice: string; gainDb?: number; tuneCents?: number }> = {};
      for (const [k, entry] of Object.entries(src)) {
        const nextEntry: { slice: string; gainDb?: number; tuneCents?: number } = { slice: entry.slice };
        if (entry.gainDb !== undefined) {
          nextEntry.gainDb = perturbScalar(entry.gainDb, -60, 12, false, sigma, rng);
        }
        if (entry.tuneCents !== undefined) {
          nextEntry.tuneCents = perturbScalar(entry.tuneCents, -1200, 1200, false, sigma, rng);
        }
        out[k] = nextEntry;
      }
      return out;
    }

    case 'ref': {
      return typeof currentValue === 'string' ? currentValue : '';
    }
  }
}

function crossoverParamValue(
  paramDef: EngineParam,
  valA: ParamValue,
  valB: ParamValue,
  mix: number,
  rng: Xorshift32,
): ParamValue {
  if ((paramDef.type as string) === 'boolean') return cloneParamValue(rng.nextFloat() < mix ? valB : valA);
  switch (paramDef.type) {
    case 'number': {
      const a = typeof valA === 'number' && Number.isFinite(valA) ? valA : Number(paramDef.default) || 0;
      const b = typeof valB === 'number' && Number.isFinite(valB) ? valB : Number(paramDef.default) || 0;
      const min = paramDef.min ?? Math.min(a, b, 0);
      const max = paramDef.max ?? Math.max(a, b, 1);
      // Mix between interpolated blend and discrete parent selection so children vary across seeds
      if (rng.nextFloat() < 0.5) {
        return blendScalar(a, b, min, max, isLogUnit(paramDef.unit), mix);
      }
      return clamp(rng.nextFloat() < mix ? b : a, min, max);
    }

    case 'integer': {
      const a = typeof valA === 'number' && Number.isFinite(valA) ? Math.round(valA) : Math.round(Number(paramDef.default) || 0);
      const b = typeof valB === 'number' && Number.isFinite(valB) ? Math.round(valB) : Math.round(Number(paramDef.default) || 0);
      const min = paramDef.min !== undefined ? Math.ceil(paramDef.min) : Math.min(a, b);
      const max = paramDef.max !== undefined ? Math.floor(paramDef.max) : Math.max(a, b);
      if (rng.nextFloat() < 0.5) {
        return clamp(Math.round(a * (1 - mix) + b * mix), min, max);
      }
      return clamp(rng.nextFloat() < mix ? b : a, min, max);
    }

    case 'enum': {
      if (paramDef.path === 'wave.scan') {
        const sa = parseWaveScan(valA);
        const sb = parseWaveScan(valB);
        if (sa && sb && rng.nextFloat() < 0.5) {
          const s = roundClean(sa.start * (1 - mix) + sb.start * mix, 0, 1, 4);
          const e = roundClean(sa.end * (1 - mix) + sb.end * mix, 0, 1, 4);
          const t = roundClean(blendScalar(sa.time, sb.time, 0, 10, true, mix), 0, 10, 4);
          return `start=${s} end=${e} time=${t}s`;
        }
      }
      return cloneParamValue(rng.nextFloat() < mix ? valB : valA);
    }

    case 'envelope': {
      const ea = valA as { a: number; d: number; s: number; r: number; curve?: 'exp' | 'lin' };
      const eb = valB as { a: number; d: number; s: number; r: number; curve?: 'exp' | 'lin' };
      const pickOrBlend = (x: number, y: number, min: number, max: number, logSpace: boolean) =>
        rng.nextFloat() < 0.5
          ? blendScalar(x, y, min, max, logSpace, mix)
          : clamp(rng.nextFloat() < mix ? y : x, min, max);
      return {
        a: pickOrBlend(ea.a, eb.a, 0, 30, true),
        d: pickOrBlend(ea.d, eb.d, 0, 30, true),
        s: pickOrBlend(ea.s, eb.s, 0, 1, false),
        r: pickOrBlend(ea.r, eb.r, 0, 30, true),
        curve: rng.nextFloat() < mix ? (eb.curve ?? 'exp') : (ea.curve ?? 'exp'),
      };
    }

    case 'range': {
      const ra = valA as { lo: number; hi: number };
      const rb = valB as { lo: number; hi: number };
      if ((paramDef.path === 'sample.range' || paramDef.path === 'loop.range') && ra.lo === 0 && ra.hi === 0 && rb.lo === 0 && rb.hi === 0) {
        return { lo: 0, hi: 0 };
      }
      const min = paramDef.min ?? 0;
      const max = paramDef.max ?? Math.max(ra.hi, rb.hi, 1);
      const logSpace = isLogUnit(paramDef.unit);
      let lo = blendScalar(ra.lo, rb.lo, min, max, logSpace, mix);
      let hi = blendScalar(ra.hi, rb.hi, min, max, logSpace, mix);
      if (lo > hi) {
        const tmp = lo;
        lo = hi;
        hi = tmp;
      }
      return { lo, hi };
    }

    case 'list': {
      const la = (Array.isArray(valA) ? valA : []) as Array<[number, number] | [number, number, number]>;
      const lb = (Array.isArray(valB) ? valB : []) as Array<[number, number] | [number, number, number]>;
      const maxItems = paramDef.maxItems ?? 128;
      const len = Math.min(maxItems, Math.max(la.length, lb.length));
      const out: Array<[number, number] | [number, number, number]> = [];
      for (let i = 0; i < len; i++) {
        const ia = la[i];
        const ib = lb[i];
        if (ia && ib) {
          if (paramDef.path === 'partials') {
            const ratio = blendScalar(ia[0], ib[0], 0.1, 64, true, mix);
            const amp = blendScalar(ia[1], ib[1], 0, 1, false, mix);
            if (ia.length === 3 || ib.length === 3) {
              const t60a = ia.length === 3 ? ia[2] : 1.0;
              const t60b = ib.length === 3 ? ib[2] : 1.0;
              out.push([ratio, amp, blendScalar(t60a, t60b, 0, 30, true, mix)]);
            } else {
              out.push([ratio, amp]);
            }
          } else if (paramDef.path.startsWith('wave.frame.')) {
            const picked = rng.nextFloat() < mix ? ib : ia;
            const amp = blendScalar(ia[1], ib[1], 0, 1, false, mix);
            out.push([clamp(Math.round(picked[0]), 1, 1024), amp]);
          } else {
            out.push([...(rng.nextFloat() < mix ? ib : ia)] as [number, number] | [number, number, number]);
          }
        } else if (ia) {
          if (rng.nextFloat() >= mix) out.push([...ia] as [number, number] | [number, number, number]);
        } else if (ib) {
          if (rng.nextFloat() < mix) out.push([...ib] as [number, number] | [number, number, number]);
        }
      }
      return out;
    }

    case 'note': {
      const ma = typeof valA === 'number' ? valA : (parsePitch(String(valA)) ?? 60);
      const mb = typeof valB === 'number' ? valB : (parsePitch(String(valB)) ?? 60);
      return clamp(Math.round(rng.nextFloat() < mix ? mb : ma), 0, 127);
    }

    case 'ref':
    case 'map': {
      return cloneParamValue(rng.nextFloat() < mix ? valB : valA);
    }
  }
}

/**
 * Pure, deterministic mutation of an instrument against its engine definition.
 * Every numeric, envelope, enum, list, range, note, and map parameter stays
 * valid against the engine schema. Params flagged `key` move at half `amount`.
 */
export function mutate(
  instrument: Instrument,
  engineDef: EngineDef,
  opts: MutateOptions,
): Instrument {
  if (instrument.engine !== engineDef.kind) {
    throw new VariantError(
      'engine_mismatch',
      `Instrument "${instrument.id}" uses engine "${instrument.engine}", not "${engineDef.kind}".`,
    );
  }

  const amount = clamp(Number.isFinite(opts.amount) ? opts.amount : 0.2, 0, 1);
  const seed = Number.isFinite(opts.seed) ? Math.trunc(opts.seed) : 1;
  const keep = opts.keep ?? [];
  const only = opts.only;

  const baseParams = defaultParamsForEngine(engineDef);
  const nextParams: Record<string, ParamValue> = {};

  for (const paramDef of engineDef.params) {
    const curVal =
      instrument.params && Object.prototype.hasOwnProperty.call(instrument.params, paramDef.path)
        ? instrument.params[paramDef.path]
        : baseParams[paramDef.path];

    const isKept = keep.length > 0 && matchesPathFilter(paramDef.path, keep);
    const isIncluded = !only || matchesPathFilter(paramDef.path, only);

    if (isKept || !isIncluded || amount === 0) {
      nextParams[paramDef.path] = cloneParamValue(curVal);
      continue;
    }

    const paramSeed = deriveSeed(seed, hashString(paramDef.path));
    const rng = new Xorshift32(paramSeed);
    const candidate = mutateParamValue(paramDef, curVal, amount, rng);

    // Defensive schema guard: never emit an invalid param value
    if (validateParamValue(paramDef, candidate) === null) {
      nextParams[paramDef.path] = candidate;
    } else {
      nextParams[paramDef.path] = cloneParamValue(curVal);
    }
  }

  const generation = (instrument.lineage?.generation ?? 0) + 1;

  return {
    id: instrument.id,
    name: opts.name ?? instrument.name,
    engine: instrument.engine,
    params: nextParams,
    ...(instrument.source ? { source: { ...instrument.source } } : {}),
    lineage: {
      op: 'mutate',
      parents: [instrument.id],
      seed,
      amount,
      generation,
    },
    version: 1,
  };
}

/**
 * Pure, deterministic crossover + small mutation of two instruments sharing the same engine.
 * Throws VariantError('engine_mismatch') if engines differ.
 */
export function breed(
  a: Instrument,
  b: Instrument,
  engineDefOrOpts: EngineDef | BreedOptions,
  maybeOpts?: BreedOptions,
): Instrument {
  if (a.engine !== b.engine) {
    throw new VariantError(
      'engine_mismatch',
      `Cannot breed "${a.id}" (${a.engine}) with "${b.id}" (${b.engine}): instruments must use the same engine.`,
    );
  }

  let engineDef: EngineDef | undefined;
  let opts: BreedOptions;
  if (maybeOpts !== undefined) {
    engineDef = engineDefOrOpts as EngineDef;
    opts = maybeOpts;
  } else if ('kind' in engineDefOrOpts && 'params' in engineDefOrOpts) {
    engineDef = engineDefOrOpts as EngineDef;
    opts = { seed: 1 };
  } else {
    opts = engineDefOrOpts as BreedOptions;
    engineDef = opts.engineDef ?? BUILT_IN_ENGINE_MAP.get(a.engine);
  }

  if (!engineDef) {
    throw new VariantError('unknown_engine', `Engine "${a.engine}" definition is required for breeding.`);
  }
  if (engineDef.kind !== a.engine) {
    throw new VariantError(
      'engine_mismatch',
      `Engine definition "${engineDef.kind}" does not match parent engine "${a.engine}".`,
    );
  }

  const seed = Number.isFinite(opts.seed) ? Math.trunc(opts.seed) : 1;
  const mix = clamp(opts.mix !== undefined && Number.isFinite(opts.mix) ? opts.mix : 0.5, 0, 1);
  const mutationAmount = clamp(
    opts.mutationAmount !== undefined && Number.isFinite(opts.mutationAmount) ? opts.mutationAmount : 0.08,
    0,
    1,
  );

  const defaults = defaultParamsForEngine(engineDef);
  const crossedParams: Record<string, ParamValue> = {};

  for (const paramDef of engineDef.params) {
    const valA =
      a.params && Object.prototype.hasOwnProperty.call(a.params, paramDef.path)
        ? a.params[paramDef.path]
        : defaults[paramDef.path];
    const valB =
      b.params && Object.prototype.hasOwnProperty.call(b.params, paramDef.path)
        ? b.params[paramDef.path]
        : defaults[paramDef.path];

    const paramSeed = deriveSeed(seed, hashString(`breed:${paramDef.path}`));
    const rng = new Xorshift32(paramSeed);
    const crossed = crossoverParamValue(paramDef, valA, valB, mix, rng);

    if (validateParamValue(paramDef, crossed) === null) {
      crossedParams[paramDef.path] = crossed;
    } else {
      crossedParams[paramDef.path] = cloneParamValue(valA);
    }
  }

  const intermediate: Instrument = {
    id: a.id,
    name: opts.name ?? `${a.name} × ${b.name}`,
    engine: a.engine,
    params: crossedParams,
    version: 1,
  };

  // Apply small mutation pass so breeding explores around the crossover point
  const mutated =
    mutationAmount > 0
      ? mutate(intermediate, engineDef, {
          amount: mutationAmount,
          seed: deriveSeed(seed, 0x517cc1b7),
          name: intermediate.name,
        })
      : intermediate;

  const generation = Math.max(a.lineage?.generation ?? 0, b.lineage?.generation ?? 0) + 1;

  return {
    id: a.id,
    name: opts.name ?? `${a.name} × ${b.name}`,
    engine: a.engine,
    params: mutated.params,
    lineage: {
      op: 'breed',
      parents: [a.id, b.id],
      seed,
      amount: mix,
      generation,
    },
    version: 1,
  };
}

/**
 * Compute human-readable parameter deltas between two parameter maps for dry-run reporting.
 */
export function diffParams(
  before: Record<string, ParamValue>,
  after: Record<string, ParamValue>,
  engineDef: EngineDef,
): ParamDelta[] {
  const deltas: ParamDelta[] = [];
  for (const p of engineDef.params) {
    const bVal = Object.prototype.hasOwnProperty.call(before, p.path) ? before[p.path] : p.default;
    const aVal = Object.prototype.hasOwnProperty.call(after, p.path) ? after[p.path] : p.default;
    const bStr = p.type === 'map' ? JSON.stringify(bVal) : formatParamValue(p, bVal);
    const aStr = p.type === 'map' ? JSON.stringify(aVal) : formatParamValue(p, aVal);
    if (bStr !== aStr) {
      deltas.push({ path: p.path, before: bStr, after: aStr });
    }
  }
  return deltas;
}

/**
 * Count comments tagged with `like` targeting each instrument item id.
 */
export function countInstrumentLikes(
  comments: ReadonlyArray<{ selection: { kind: string; targetId?: string }; tags?: string[] }>,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const c of comments) {
    if (c.selection.kind !== 'item' || !c.selection.targetId) continue;
    const tags = Array.isArray((c as { tags?: string[] }).tags) ? (c as { tags?: string[] }).tags! : [];
    if (tags.includes('like')) {
      counts.set(c.selection.targetId, (counts.get(c.selection.targetId) ?? 0) + 1);
    }
  }
  return counts;
}

/**
 * Collect all descendant variant IDs of `rootId` (transitively, excluding `rootId` itself).
 */
export function collectDescendantIds(instruments: readonly Instrument[], rootId: string): string[] {
  const childrenByParent = new Map<string, string[]>();
  for (const inst of instruments) {
    for (const parentId of inst.lineage?.parents ?? []) {
      const list = childrenByParent.get(parentId) ?? [];
      list.push(inst.id);
      childrenByParent.set(parentId, list);
    }
  }

  const visited = new Set<string>([rootId]);
  const result: string[] = [];
  const queue: string[] = [...(childrenByParent.get(rootId) ?? [])];

  while (queue.length > 0) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);
    result.push(id);
    for (const child of childrenByParent.get(id) ?? []) {
      if (!visited.has(child)) queue.push(child);
    }
  }

  return result;
}

/**
 * Build the lineage tree rooted at `rootId` with fit distances and owner like counts.
 */
export function buildVariantTree(
  instruments: readonly Instrument[],
  comments: ReadonlyArray<{ selection: { kind: string; targetId?: string }; tags?: string[] }>,
  rootId: string,
): VariantTreeNode | null {
  const byId = new Map(instruments.map((i) => [i.id, i]));
  const root = byId.get(rootId);
  if (!root) return null;

  const likesById = countInstrumentLikes(comments);
  const childrenByParent = new Map<string, Instrument[]>();
  for (const inst of instruments) {
    for (const parentId of inst.lineage?.parents ?? []) {
      const list = childrenByParent.get(parentId) ?? [];
      list.push(inst);
      childrenByParent.set(parentId, list);
    }
  }

  const seen = new Set<string>();
  const build = (inst: Instrument): VariantTreeNode => {
    seen.add(inst.id);
    const directChildren = (childrenByParent.get(inst.id) ?? []).filter((c) => !seen.has(c.id));
    return {
      id: inst.id,
      name: inst.name,
      engine: inst.engine,
      version: inst.version,
      ...(inst.lineage ? { lineage: inst.lineage } : {}),
      ...(inst.source?.fitError !== undefined ? { fitError: inst.source.fitError } : {}),
      likes: likesById.get(inst.id) ?? 0,
      children: directChildren.map((c) => build(c)),
    };
  };

  return build(root);
}

/**
 * Collect the full variant family for an instrument (for the owner UI variant row).
 * Returns all variant instruments (those with `lineage`) connected to `instrumentId`,
 * or empty array if `instrumentId` neither has variants nor is one.
 */
export function collectVariantFamily(instruments: readonly Instrument[], instrumentId: string): Instrument[] {
  const byId = new Map(instruments.map((i) => [i.id, i]));
  const selected = byId.get(instrumentId);
  if (!selected) return [];

  const hasDirectChildren = instruments.some((i) => i.lineage?.parents.includes(instrumentId));
  const isVariant = Boolean(selected.lineage && selected.lineage.parents.length > 0);
  if (!hasDirectChildren && !isVariant) return [];

  // Walk up to root ancestors
  const roots = new Set<string>();
  const upQueue = [instrumentId];
  const upVisited = new Set<string>();
  while (upQueue.length > 0) {
    const id = upQueue.shift()!;
    if (upVisited.has(id)) continue;
    upVisited.add(id);
    const inst = byId.get(id);
    const parents = inst?.lineage?.parents ?? [];
    const existingParents = parents.filter((p) => byId.has(p));
    if (existingParents.length === 0) {
      roots.add(id);
    } else {
      for (const p of existingParents) upQueue.push(p);
    }
  }

  // Collect all descendants of all roots (plus any root that itself has lineage)
  const familyIds = new Set<string>();
  for (const r of roots) {
    const rInst = byId.get(r);
    if (rInst?.lineage) familyIds.add(r);
    for (const d of collectDescendantIds(instruments, r)) {
      familyIds.add(d);
    }
  }

  return instruments.filter((i) => familyIds.has(i.id));
}
