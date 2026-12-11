import { z } from 'zod';
import additiveJson from '../../../../engines/additive.engine.json';
import fmJson from '../../../../engines/fm.engine.json';
import samplerJson from '../../../../engines/sampler.engine.json';
import subtractiveJson from '../../../../engines/subtractive.engine.json';
import voiceJson from '../../../../engines/voice.engine.json';
import wavetableJson from '../../../../engines/wavetable.engine.json';
import type { EngineDef, EngineParam, ParamValue, Refusal } from '../../../shared/contract';
import { KNOWN_BLOCK_TYPE_SET } from './blocks';
import { parseFmAlgorithm, parsePitch, parseWaveScan } from './dsp-math';

const EnvelopeSchema = z.object({
  a: z.number().min(0).max(30),
  d: z.number().min(0).max(30),
  s: z.number().min(0).max(1),
  r: z.number().min(0).max(30),
  curve: z.enum(['exp', 'lin']).optional(),
});

const RangeSchema = z.object({
  lo: z.number(),
  hi: z.number(),
});

const MapEntrySchema = z.object({
  slice: z.string().min(1),
  gainDb: z.number().min(-60).max(12).optional(),
  tuneCents: z.number().min(-1200).max(1200).optional(),
});

const TupleItemSchema = z.union([
  z.tuple([z.number(), z.number()]),
  z.tuple([z.number(), z.number(), z.number()]),
]);

export const ParamValueSchema: z.ZodType<ParamValue> = z.union([
  z.number(),
  z.string(),
  z.boolean(),
  EnvelopeSchema,
  z.array(TupleItemSchema),
  RangeSchema,
  z.record(z.string(), MapEntrySchema),
]);

export const EngineParamSchema = z.object({
  path: z.string().min(1).regex(/^[a-zA-Z0-9_.-]+$/),
  type: z.enum(['number', 'enum', 'boolean', 'envelope', 'list', 'range', 'ref', 'map', 'note', 'integer']),
  min: z.number().optional(),
  max: z.number().optional(),
  unit: z.string().optional(),
  values: z.array(z.string()).optional(),
  default: ParamValueSchema,
  key: z.boolean().optional(),
  doc: z.string().optional(),
  maxItems: z.number().int().positive().optional(),
});

export const GraphNodeSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  params: z.record(z.string(), z.unknown()).optional(),
  inputs: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
});

export const EngineGraphSchema = z.object({
  nodes: z.array(GraphNodeSchema).min(1),
  output: z.string().min(1),
  doneWhen: z.array(z.string()).optional(),
  doneWhenMode: z.enum(['all', 'any']).optional(),
});

export const EngineDefSchema = z.object({
  kind: z.string().min(1).regex(/^[a-z][a-z0-9_-]*$/),
  title: z.string().min(1),
  builtIn: z.boolean().optional(),
  params: z.array(EngineParamSchema),
  graph: EngineGraphSchema,
});

export type EngineValidationResult =
  | { ok: true; engine: EngineDef }
  | { ok: false; refusal: Refusal };

/**
 * Validate raw engine JSON with Zod + fixed block library check.
 * Any unknown block type returns refusal rule `unknown_block`.
 */
export function validateEngineDef(raw: unknown, builtIn = false): EngineValidationResult {
  const parsed = EngineDefSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path?.join('.') || 'engine';
    return {
      ok: false,
      refusal: {
        rule: 'invalid_value',
        message: `Invalid engine definition at ${path}: ${issue?.message ?? 'schema mismatch'}.`,
      },
    };
  }

  const data = parsed.data;
  const nodeIds = new Set<string>();
  for (const node of data.graph.nodes) {
    if (!KNOWN_BLOCK_TYPE_SET.has(node.type)) {
      return {
        ok: false,
        refusal: {
          rule: 'unknown_block',
          message: `Unknown DSP block type "${node.type}" in node "${node.id}". Allowed blocks: ${[...KNOWN_BLOCK_TYPE_SET].join(', ')}.`,
        },
      };
    }
    if (nodeIds.has(node.id)) {
      return {
        ok: false,
        refusal: {
          rule: 'invalid_value',
          message: `Duplicate graph node id "${node.id}".`,
        },
      };
    }
    nodeIds.add(node.id);
  }

  if (!nodeIds.has(data.graph.output)) {
    return {
      ok: false,
      refusal: {
        rule: 'invalid_value',
        message: `Graph output node "${data.graph.output}" does not exist in graph.nodes.`,
      },
    };
  }

  for (const node of data.graph.nodes) {
    if (!node.inputs) continue;
    for (const [port, rawRef] of Object.entries(node.inputs)) {
      const refs = Array.isArray(rawRef) ? rawRef : [rawRef];
      for (const r of refs) {
        const targetId = r.split(':')[0];
        if (!nodeIds.has(targetId)) {
          return {
            ok: false,
            refusal: {
              rule: 'invalid_value',
              message: `Node "${node.id}" input "${port}" references unknown node "${targetId}".`,
            },
          };
        }
      }
    }
  }

  // Check duplicate param paths
  const paramPaths = new Set<string>();
  for (const p of data.params) {
    if (paramPaths.has(p.path)) {
      return {
        ok: false,
        refusal: {
          rule: 'invalid_value',
          message: `Duplicate parameter path "${p.path}" in engine "${data.kind}".`,
        },
      };
    }
    paramPaths.add(p.path);
  }

  return {
    ok: true,
    engine: {
      kind: data.kind,
      title: data.title,
      params: [
        ...data.params as EngineParam[],
        ...(!paramPaths.has('voice.mode') ? [{ path: 'voice.mode', type: 'enum' as const, values: ['poly', 'mono', 'legato'], default: 'poly', doc: 'Voice allocation mode' }] : []),
        ...(!paramPaths.has('pitch.glide') ? [{ path: 'pitch.glide', type: 'number' as const, min: 0, max: 2, unit: 's', default: 0, doc: 'Portamento glide time' }] : []),
      ],
      graph: data.graph,
      builtIn,
    },
  };
}

function loadBuiltIn(raw: unknown): EngineDef {
  const res = validateEngineDef(raw, true);
  if (!res.ok) {
    throw new Error(`Built-in engine invalid (${res.refusal.rule}): ${res.refusal.message}`);
  }
  return res.engine;
}

export const BUILT_IN_ENGINES: readonly EngineDef[] = [
  loadBuiltIn(additiveJson),
  loadBuiltIn(wavetableJson),
  loadBuiltIn(fmJson),
  loadBuiltIn(subtractiveJson),
  loadBuiltIn(samplerJson),
  loadBuiltIn(voiceJson),
];

export const BUILT_IN_ENGINE_MAP: ReadonlyMap<string, EngineDef> = new Map(
  BUILT_IN_ENGINES.map((e) => [e.kind, e]),
);

/** Deep-clone a ParamValue so defaults are never shared mutably. */
export function cloneParamValue(v: ParamValue): ParamValue {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) {
    return v.map((tuple) => [...tuple] as [number, number] | [number, number, number]);
  }
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v)) {
    out[k] = val && typeof val === 'object' ? { ...(val as Record<string, unknown>) } : val;
  }
  return out as ParamValue;
}

/** Build a fresh default params object for an engine. */
export function defaultParamsForEngine(engine: EngineDef): Record<string, ParamValue> {
  const params: Record<string, ParamValue> = {};
  for (const p of engine.params) {
    params[p.path] = cloneParamValue(p.default);
  }
  return params;
}

/**
 * Validate a single parameter value against its EngineParam declaration.
 * Returns null if valid, or { rule, message } if invalid.
 */
export function validateParamValue(
  paramDef: EngineParam,
  value: unknown,
  refs?: { sampleIds: ReadonlySet<string>; sliceIds: ReadonlySet<string> },
): { rule: string; message: string } | null {
  if ((paramDef.type as string) === 'boolean') {
    return typeof value === 'boolean' ? null : { rule: 'invalid_value', message: `${paramDef.path} expects a boolean.` };
  }
  switch (paramDef.type) {
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return { rule: 'invalid_value', message: `${paramDef.path} expects a finite number.` };
      }
      if (paramDef.min !== undefined && value < paramDef.min) {
        return { rule: 'out_of_range', message: `${paramDef.path} value ${value} is below min ${paramDef.min}.` };
      }
      if (paramDef.max !== undefined && value > paramDef.max) {
        return { rule: 'out_of_range', message: `${paramDef.path} value ${value} exceeds max ${paramDef.max}.` };
      }
      return null;
    }
    case 'integer': {
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        return { rule: 'invalid_value', message: `${paramDef.path} expects an integer.` };
      }
      if (paramDef.min !== undefined && value < paramDef.min) {
        return { rule: 'out_of_range', message: `${paramDef.path} value ${value} is below min ${paramDef.min}.` };
      }
      if (paramDef.max !== undefined && value > paramDef.max) {
        return { rule: 'out_of_range', message: `${paramDef.path} value ${value} exceeds max ${paramDef.max}.` };
      }
      return null;
    }
    case 'enum': {
      if (typeof value !== 'string') {
        return { rule: 'invalid_value', message: `${paramDef.path} expects a string value.` };
      }
      if (paramDef.values && paramDef.values.length > 0) {
        if (!paramDef.values.includes(value)) {
          return {
            rule: 'invalid_value',
            message: `${paramDef.path} got "${value}"; allowed values: ${paramDef.values.join(', ')}.`,
          };
        }
        return null;
      }
      // Special structured string params without fixed enum list
      if (paramDef.path === 'wave.scan') {
        const parsed = parseWaveScan(value);
        if (!parsed) {
          return { rule: 'invalid_value', message: `${paramDef.path} must be "start=<0..1> end=<0..1> time=<s>".` };
        }
        if (parsed.start < 0 || parsed.start > 1 || parsed.end < 0 || parsed.end > 1 || parsed.time < 0) {
          return { rule: 'out_of_range', message: `${paramDef.path} values must have start/end in 0..1 and time >= 0.` };
        }
      } else if (paramDef.path === 'fm.algorithm') {
        if (parseFmAlgorithm(value, 4) === null) {
          return { rule: 'invalid_value', message: `${paramDef.path} must be routing edges like "2>1 3>1" with operators 1..4.` };
        }
      }
      return null;
    }
    case 'envelope': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return { rule: 'invalid_value', message: `${paramDef.path} expects an envelope { a, d, s, r, curve? }.` };
      }
      const o = value as Record<string, unknown>;
      for (const k of ['a', 'd', 's', 'r'] as const) {
        if (typeof o[k] !== 'number' || !Number.isFinite(o[k])) {
          return { rule: 'invalid_value', message: `${paramDef.path}.${k} must be a number.` };
        }
      }
      if ((o.a as number) < 0 || (o.a as number) > 30 || (o.d as number) < 0 || (o.d as number) > 30 || (o.r as number) < 0 || (o.r as number) > 30) {
        return { rule: 'out_of_range', message: `${paramDef.path} attack/decay/release must be within 0..30s.` };
      }
      if ((o.s as number) < 0 || (o.s as number) > 1) {
        return { rule: 'out_of_range', message: `${paramDef.path} sustain must be within 0..1.` };
      }
      if (o.curve !== undefined && o.curve !== 'exp' && o.curve !== 'lin') {
        return { rule: 'invalid_value', message: `${paramDef.path} curve must be "exp" or "lin".` };
      }
      return null;
    }
    case 'range': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return { rule: 'invalid_value', message: `${paramDef.path} expects a range { lo, hi }.` };
      }
      const r = value as Record<string, unknown>;
      if (typeof r.lo !== 'number' || typeof r.hi !== 'number' || !Number.isFinite(r.lo) || !Number.isFinite(r.hi)) {
        return { rule: 'invalid_value', message: `${paramDef.path} range bounds must be numbers.` };
      }
      if (r.hi < r.lo) {
        return { rule: 'invalid_value', message: `${paramDef.path} range upper bound (${r.hi}) cannot be less than lower bound (${r.lo}).` };
      }
      if (paramDef.min !== undefined && r.lo < paramDef.min) {
        return { rule: 'out_of_range', message: `${paramDef.path} lower bound ${r.lo} is below min ${paramDef.min}.` };
      }
      if (paramDef.max !== undefined && r.hi > paramDef.max) {
        return { rule: 'out_of_range', message: `${paramDef.path} upper bound ${r.hi} exceeds max ${paramDef.max}.` };
      }
      return null;
    }
    case 'list': {
      if (!Array.isArray(value)) {
        return { rule: 'invalid_value', message: `${paramDef.path} expects a list of tuples.` };
      }
      const maxItems = paramDef.maxItems ?? 128;
      if (value.length > maxItems) {
        return { rule: 'too_many_items', message: `${paramDef.path} has ${value.length} items (maximum ${maxItems}).` };
      }
      for (let i = 0; i < value.length; i++) {
        const item = value[i];
        if (!Array.isArray(item) || (item.length !== 2 && item.length !== 3)) {
          return { rule: 'invalid_value', message: `${paramDef.path}[${i}] must be a 2- or 3-number tuple.` };
        }
        for (const n of item) {
          if (typeof n !== 'number' || !Number.isFinite(n)) {
            return { rule: 'invalid_value', message: `${paramDef.path}[${i}] contains a non-numeric value.` };
          }
        }
        if (paramDef.path === 'partials') {
          if (item[0] < 0.1 || item[0] > 64) {
            return { rule: 'out_of_range', message: `${paramDef.path}[${i}] ratio ${item[0]} must be in 0.1..64.` };
          }
          if (item[1] < 0 || item[1] > 1) {
            return { rule: 'out_of_range', message: `${paramDef.path}[${i}] amplitude ${item[1]} must be in 0..1.` };
          }
          if (item[2] !== undefined && item[2] < 0) {
            return { rule: 'out_of_range', message: `${paramDef.path}[${i}] t60 ${item[2]} must be >= 0.` };
          }
        } else if (paramDef.path.startsWith('wave.frame.')) {
          if (item[0] < 1 || item[0] > 1024) {
            return { rule: 'out_of_range', message: `${paramDef.path}[${i}] harmonic ${item[0]} must be in 1..1024.` };
          }
          if (item[1] < 0 || item[1] > 1) {
            return { rule: 'out_of_range', message: `${paramDef.path}[${i}] amplitude ${item[1]} must be in 0..1.` };
          }
        }
      }
      return null;
    }
    case 'ref': {
      if (typeof value !== 'string') {
        return { rule: 'invalid_value', message: `${paramDef.path} expects a reference id string.` };
      }
      if (value === '') return null;
      if (refs && !refs.sampleIds.has(value) && !refs.sliceIds.has(value)) {
        return { rule: 'unknown_ref', message: `${paramDef.path} references unknown id "${value}".` };
      }
      return null;
    }
    case 'note': {
      if (typeof value === 'number') {
        if (!Number.isInteger(value) || value < 0 || value > 127) {
          return { rule: 'out_of_range', message: `${paramDef.path} MIDI note ${value} must be an integer in 0..127.` };
        }
        return null;
      }
      if (typeof value === 'string') {
        if (parsePitch(value) === null) {
          return { rule: 'invalid_value', message: `${paramDef.path} got invalid pitch "${value}".` };
        }
        return null;
      }
      return { rule: 'invalid_value', message: `${paramDef.path} expects a pitch name or MIDI note.` };
    }
    case 'map': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return { rule: 'invalid_value', message: `${paramDef.path} expects a key-to-slice map object.` };
      }
      for (const [k, entry] of Object.entries(value as Record<string, unknown>)) {
        if (parsePitch(k) === null) {
          return { rule: 'invalid_value', message: `${paramDef.path}.${k} has invalid pitch key "${k}".` };
        }
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          return { rule: 'invalid_value', message: `${paramDef.path}.${k} entry must be an object with slice id.` };
        }
        const e = entry as Record<string, unknown>;
        if (typeof e.slice !== 'string' || !e.slice) {
          return { rule: 'invalid_value', message: `${paramDef.path}.${k} requires a slice id.` };
        }
        if (refs && !refs.sliceIds.has(e.slice) && !refs.sampleIds.has(e.slice)) {
          return { rule: 'unknown_ref', message: `${paramDef.path}.${k} references unknown slice "${e.slice}".` };
        }
        if (e.gainDb !== undefined && (typeof e.gainDb !== 'number' || e.gainDb < -60 || e.gainDb > 12)) {
          return { rule: 'out_of_range', message: `${paramDef.path}.${k} gain must be within -60..12 dB.` };
        }
        if (e.tuneCents !== undefined && (typeof e.tuneCents !== 'number' || e.tuneCents < -1200 || e.tuneCents > 1200)) {
          return { rule: 'out_of_range', message: `${paramDef.path}.${k} tune must be within -1200..1200 cents.` };
        }
      }
      return null;
    }
  }
}

/**
 * Pure in-memory engine registry (safe for browser / AudioWorklet / Node).
 */
export class EngineRegistry {
  private readonly customByProject = new Map<string, Map<string, EngineDef>>();
  private readonly globalCustom = new Map<string, EngineDef>();

  listSync(project?: string): EngineDef[] {
    const map = new Map<string, EngineDef>(BUILT_IN_ENGINE_MAP);
    for (const [k, v] of this.globalCustom) map.set(k, v);
    if (project) {
      const projMap = this.customByProject.get(project);
      if (projMap) {
        for (const [k, v] of projMap) map.set(k, v);
      }
    }
    return [...map.values()];
  }

  getSync(kind: string, project?: string): EngineDef | undefined {
    if (project) {
      const projMap = this.customByProject.get(project);
      const found = projMap?.get(kind);
      if (found) return found;
    }
    const builtIn = BUILT_IN_ENGINE_MAP.get(kind);
    if (builtIn) return builtIn;
    const globalFound = this.globalCustom.get(kind);
    if (globalFound) return globalFound;
    // Fallback: search across loaded project caches when project is omitted (e.g., createVoice)
    for (const projMap of this.customByProject.values()) {
      const found = projMap.get(kind);
      if (found) return found;
    }
    return undefined;
  }

  register(raw: unknown, project?: string): EngineValidationResult {
    const res = validateEngineDef(raw, false);
    if (!res.ok) return res;
    if (BUILT_IN_ENGINE_MAP.has(res.engine.kind)) {
      return {
        ok: false,
        refusal: {
          rule: 'readonly_field',
          message: `Cannot override built-in engine "${res.engine.kind}". Choose a distinct kind.`,
        },
      };
    }
    if (project) {
      let projMap = this.customByProject.get(project);
      if (!projMap) {
        projMap = new Map();
        this.customByProject.set(project, projMap);
      }
      projMap.set(res.engine.kind, res.engine);
    } else {
      this.globalCustom.set(res.engine.kind, res.engine);
    }
    return res;
  }

  setProjectEngine(project: string, engine: EngineDef): void {
    let projMap = this.customByProject.get(project);
    if (!projMap) {
      projMap = new Map();
      this.customByProject.set(project, projMap);
    }
    projMap.set(engine.kind, engine);
  }

  clearProject(project: string): void {
    this.customByProject.delete(project);
  }

  clearAllProjects(): void {
    this.customByProject.clear();
  }
}
