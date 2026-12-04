import type {
  EngineDef,
  EngineParam,
  Instrument,
  Op,
  ParamValue,
  ProjectDoc,
  Refusal,
} from '../../../shared/contract';
import { formatPitch, parseFmAlgorithm, parsePitch, parseTimeSeconds, parseWaveScan } from './dsp-math';
import { cloneParamValue, defaultParamsForEngine } from './registry';

export interface PrintPatchOptions {
  detail?: 'summary' | 'full';
  doc?: boolean;
  maxLines?: number;
  maxChars?: number;
}

export interface PatchApplyPlan {
  ok: true;
  ops: Op[];
  summary: string;
  targetId: string;
  isNew: boolean;
  setCount: number;
  defaultCount: number;
}

export interface PatchApplyFailure {
  ok: false;
  httpStatus: number;
  refusals: Refusal[];
}

export type PatchApplyResult = PatchApplyPlan | PatchApplyFailure;

/** WAM state remains JSON; parameter names are encoded to keep each line unambiguous. */
export function printWamPatch(doc: ProjectDoc, instrument: Instrument, opts: PrintPatchOptions = {}): string {
  if (!instrument.plugin) throw new Error('WAM instrument has no pinned plugin.');
  const lines = [
    '@aus-patch 1',
    `@instrument ${instrument.id} "${escapeQuoted(instrument.name)}" engine=wam rev ${doc.revision} version ${instrument.version}`,
    `plugin: ${JSON.stringify(instrument.plugin)}`,
    `state: ${JSON.stringify(instrument.pluginState ?? {})}`,
    ...Object.entries(instrument.params).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([id, value]) => `param.${encodeURIComponent(id)}: ${JSON.stringify(value)}`),
  ];
  const text = `${lines.join('\n')}\n`;
  if ((opts.maxLines !== undefined && lines.length > opts.maxLines) || (opts.maxChars !== undefined && text.length > opts.maxChars)) {
    throw new Error('WAM patch exceeds the requested output budget.');
  }
  return text;
}

const REFUSAL_HTTP_STATUS: Record<string, number> = {
  revision_conflict: 409,
  unknown_id: 404,
  unknown_ref: 404,
  unknown_engine: 404,
  owner_read_only: 403,
};

export function httpStatusForRefusal(rule: string): number {
  return REFUSAL_HTTP_STATUS[rule] ?? 400;
}

export function formatRefusal(r: Refusal): string {
  const loc = `line ${r.line ?? 1}, col ${r.col ?? 1}`;
  const idPart = r.id ? ` (${r.id})` : '';
  return `${loc}${idPart}: ${r.rule} — ${r.message}`;
}

function escapeQuoted(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function formatNumberClean(n: number): string {
  if (Object.is(n, -0)) return '0';
  if (Number.isInteger(n)) return String(n);
  return String(Number(n.toFixed(4)));
}

function formatTimeCanonical(sec: number): string {
  if (sec === 0) return '0s';
  if (sec > 0 && sec < 1) {
    const ms = sec * 1000;
    return `${formatNumberClean(ms)}ms`;
  }
  return `${formatNumberClean(sec)}s`;
}

export function formatParamValue(paramDef: EngineParam, value: ParamValue): string {
  if ((paramDef.type as string) === 'boolean') return value === true ? 'true' : 'false';
  switch (paramDef.type) {
    case 'number':
    case 'integer': {
      const n = typeof value === 'number' ? value : Number(value);
      if (paramDef.unit === 's') return formatTimeCanonical(n);
      const unit = paramDef.unit ?? '';
      return `${formatNumberClean(n)}${unit}`;
    }
    case 'enum': {
      return String(value);
    }
    case 'envelope': {
      const e = value as { a: number; d: number; s: number; r: number; curve?: 'exp' | 'lin' };
      const curvePart = e.curve ? ` curve=${e.curve}` : '';
      return `a=${formatTimeCanonical(e.a)} d=${formatTimeCanonical(e.d)} s=${formatNumberClean(e.s)} r=${formatTimeCanonical(e.r)}${curvePart}`;
    }
    case 'range': {
      const r = value as { lo: number; hi: number };
      const u = paramDef.unit ?? '';
      if (u === 's') {
        return `${formatTimeCanonical(r.lo)}..${formatTimeCanonical(r.hi)}`;
      }
      return `${formatNumberClean(r.lo)}${u}..${formatNumberClean(r.hi)}${u}`;
    }
    case 'list': {
      const arr = value as Array<[number, number] | [number, number, number]>;
      if (!arr || arr.length === 0) return 'none';
      return arr
        .map((tuple) => tuple.map((x) => formatNumberClean(x)).join(':'))
        .join(' ');
    }
    case 'ref': {
      const s = String(value ?? '');
      return s === '' ? 'none' : s;
    }
    case 'note': {
      if (typeof value === 'number') return formatPitch(value);
      const parsed = parsePitch(String(value));
      return parsed !== null ? formatPitch(parsed) : String(value);
    }
    case 'map': {
      return '';
    }
  }
}

function formatDocComment(p: EngineParam): string {
  let spec = '';
  if (p.type === 'number' || p.type === 'integer') {
    const range = p.min !== undefined && p.max !== undefined ? `${p.min}..${p.max}` : p.type;
    const unit = p.unit ? ` ${p.unit}` : '';
    spec = `${range}${unit}`;
  } else if (p.type === 'enum') {
    spec = p.values && p.values.length > 0 ? p.values.join('|') : 'string';
  } else if (p.type === 'range') {
    spec = p.min !== undefined && p.max !== undefined ? `${p.min}..${p.max}${p.unit ? ` ${p.unit}` : ''}` : 'range';
  } else if (p.type === 'list') {
    spec = `list<=${p.maxItems ?? 128}`;
  } else {
    spec = p.type;
  }
  const defStr = p.type === 'map' ? '{}' : formatParamValue(p, p.default);
  const docText = p.doc ? ` — ${p.doc}` : '';
  return ` # ${spec}, default ${defStr}${docText}`;
}

/**
 * Print an instrument in `@aus-patch 1` text form.
 */
export function printPatch(
  doc: ProjectDoc,
  instrument: Instrument,
  engine: EngineDef,
  opts: PrintPatchOptions = {},
): string {
  const detail = opts.detail ?? 'full';
  const showDoc = opts.doc === true;
  const maxLines = opts.maxLines;
  const maxChars = opts.maxChars;

  const headerLines: string[] = [
    '@aus-patch 1',
    `@instrument ${instrument.id} "${escapeQuoted(instrument.name)}" engine=${instrument.engine} rev ${doc.revision} version ${instrument.version}`,
  ];

  if (instrument.source) {
    const src = instrument.source;
    const sample = src.sampleId ? doc.samples.find((s) => s.id === src.sampleId) : undefined;
    const parts: string[] = [];
    if (src.analysisId) parts.push(src.analysisId);
    if (src.sampleId) {
      const ref = src.sliceId ? `${src.sampleId}:${src.sliceId}` : src.sampleId;
      parts.push(sample ? `(${ref} "${escapeQuoted(sample.name)}")` : `(${ref})`);
    }
    if (src.range) parts.push(`range=${formatNumberClean(src.range.startSec)}s..${formatNumberClean(src.range.endSec)}s`);
    if (src.fitError !== undefined) parts.push(`fit_error=${formatNumberClean(src.fitError)}`);
    if (parts.length > 0) {
      headerLines.push(`# source: ${parts.join(' ')}`);
    }
  }

  if (instrument.lineage) {
    const lin = instrument.lineage;
    const parentsStr = lin.parents.join(' + ');
    const parts = [`${lin.op} of ${parentsStr}`, `seed=${lin.seed}`];
    if (lin.amount !== undefined) {
      parts.push(`amount=${lin.amount.toFixed(2)}`);
    }
    if (lin.generation !== undefined) {
      parts.push(`gen=${lin.generation}`);
    }
    headerLines.push(`# lineage: ${parts.join(' ')}`);
  }

  const selectedParams =
    detail === 'summary'
      ? engine.params.filter((p) => p.key === true).slice(0, 12)
      : engine.params;

  const buildBody = (maxListItemsPerParam?: number): { lines: string[]; elided: boolean } => {
    const lines: string[] = [];
    let elided = false;

    for (const p of selectedParams) {
      const val =
        instrument.params && Object.prototype.hasOwnProperty.call(instrument.params, p.path)
          ? instrument.params[p.path]
          : p.default;

      if (p.type === 'map') {
        const mapObj = (val && typeof val === 'object' && !Array.isArray(val)
          ? val
          : {}) as Record<string, { slice: string; gainDb?: number; tuneCents?: number }>;
        const entries = Object.entries(mapObj).sort((a, b) => {
          const pa = parsePitch(a[0]) ?? 999;
          const pb = parsePitch(b[0]) ?? 999;
          return pa - pb;
        });
        for (const [noteKey, entry] of entries) {
          const pitch = parsePitch(noteKey);
          const canonicalKey = pitch !== null ? formatPitch(pitch) : noteKey;
          let line = `map.${canonicalKey}: ${entry.slice}`;
          if (entry.gainDb !== undefined && entry.gainDb !== 0) {
            line += ` gain=${formatNumberClean(entry.gainDb)}dB`;
          }
          if (entry.tuneCents !== undefined && entry.tuneCents !== 0) {
            line += ` tune=${formatNumberClean(entry.tuneCents)}c`;
          }
          if (showDoc) line += formatDocComment(p);
          lines.push(line);
        }
        continue;
      }

      if (p.type === 'list') {
        const arr = (Array.isArray(val) ? val : []) as Array<[number, number] | [number, number, number]>;
        if (maxListItemsPerParam !== undefined && arr.length > maxListItemsPerParam) {
          elided = true;
          const kept = arr.slice(0, maxListItemsPerParam);
          const omitted = arr.length - kept.length;
          const keptStr = kept.map((t) => t.map((x) => formatNumberClean(x)).join(':')).join(' ');
          const docSuffix = showDoc ? formatDocComment(p) : '';
          lines.push(`${p.path}: ${keptStr}${docSuffix}`);
          lines.push(`${p.path}: … ${omitted} more elided`);
          continue;
        }
      }

      const formatted = formatParamValue(p, val);
      const docSuffix = showDoc ? formatDocComment(p) : '';
      lines.push(`${p.path}: ${formatted}${docSuffix}`);
    }

    return { lines, elided };
  };

  let body = buildBody(undefined);
  let degradedHeader: string | null = null;

  const totalChars = (h: string[], b: string[], deg: string | null): number => {
    const all = deg ? [...h, deg, ...b] : [...h, ...b];
    return all.join('\n').length + 1;
  };

  const overBudget = (h: string[], b: string[], deg: string | null): boolean => {
    const count = h.length + b.length + (deg ? 1 : 0);
    if (maxLines !== undefined && count > maxLines) return true;
    if (maxChars !== undefined && totalChars(h, b, deg) > maxChars) return true;
    return false;
  };

  // Budget step 1: elide long list parameters (partials / wave.frame.*)
  if (overBudget(headerLines, body.lines, null)) {
    for (const cap of [16, 8, 4, 2]) {
      const candidate = buildBody(cap);
      if (candidate.elided) {
        const budgetDesc = maxChars !== undefined ? `${maxChars} chars` : `${maxLines} lines`;
        const deg = `# degraded=${detail}+elide (budget ${budgetDesc})`;
        body = candidate;
        degradedHeader = deg;
        if (!overBudget(headerLines, body.lines, deg)) break;
      }
    }
  }

  // Budget step 2: if full still exceeds line/char budget, degrade to summary
  if (detail === 'full' && overBudget(headerLines, body.lines, degradedHeader)) {
    const budgetDesc = maxLines !== undefined ? `${maxLines} lines` : `${maxChars} chars`;
    const deg = `# degraded=full->summary (budget ${budgetDesc})`;
    const sumLines: string[] = [];
    for (const p of engine.params.filter((ep) => ep.key === true).slice(0, 12)) {
      const val =
        instrument.params && Object.prototype.hasOwnProperty.call(instrument.params, p.path)
          ? instrument.params[p.path]
          : p.default;
      if (p.type === 'map') {
        const mapObj = (val && typeof val === 'object' ? val : {}) as Record<
          string,
          { slice: string; gainDb?: number; tuneCents?: number }
        >;
        for (const [k, entry] of Object.entries(mapObj)) {
          sumLines.push(`map.${k}: ${entry.slice}`);
        }
      } else {
        sumLines.push(`${p.path}: ${formatParamValue(p, val)}`);
      }
    }
    body = { lines: sumLines, elided: false };
    degradedHeader = deg;
  }

  const outLines = degradedHeader ? [...headerLines, degradedHeader, ...body.lines] : [...headerLines, ...body.lines];
  return `${outLines.join('\n')}\n`;
}

// ---------- Parser helpers ----------

function stripInlineComment(rawLine: string): string {
  // Ignore `#` inside double quotes; only strip ` # ` (space-hash-space) or leading `#`
  const trimmed = rawLine.trimStart();
  if (trimmed.startsWith('#')) return '';
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < rawLine.length; i++) {
    const ch = rawLine[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && inQuotes) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && ch === '#' && i > 0 && rawLine[i - 1] === ' ' && (i + 1 === rawLine.length || rawLine[i + 1] === ' ')) {
      return rawLine.slice(0, i).trimEnd();
    }
  }
  return rawLine.trimEnd();
}

function parseNumberWithUnit(raw: string, expectedUnit?: string): { ok: true; value: number } | { ok: false; message: string } {
  const s = raw.trim();
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+))([a-zA-Z]*)$/.exec(s);
  if (!m) {
    return { ok: false, message: `Cannot parse numeric value "${raw}".` };
  }
  const num = Number(m[1]);
  if (!Number.isFinite(num)) {
    return { ok: false, message: `Value "${raw}" is not a finite number.` };
  }
  const unit = m[2];
  if (!expectedUnit) {
    if (unit !== '') {
      return { ok: false, message: `Unexpected unit "${unit}" on unitless parameter.` };
    }
    return { ok: true, value: num };
  }
  if (unit === '' || unit === expectedUnit) {
    return { ok: true, value: num };
  }
  // Accepted unit conversions per TEXT-FORMATS §0.4
  if (expectedUnit === 'Hz' && unit === 'kHz') return { ok: true, value: num * 1000 };
  if (expectedUnit === 's' && unit === 'ms') return { ok: true, value: num / 1000 };
  if (expectedUnit === 'ms' && unit === 's') return { ok: true, value: num * 1000 };
  if (expectedUnit === 'c' && unit === 'st') return { ok: true, value: num * 100 };
  if (expectedUnit === 'st' && unit === 'c') return { ok: true, value: num / 100 };
  return { ok: false, message: `Invalid unit "${unit}" (expected ${expectedUnit}).` };
}

function parseEnvelopeText(raw: string): { ok: true; value: { a: number; d: number; s: number; r: number; curve: 'exp' | 'lin' } } | { ok: false; rule: string; message: string } {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  let a: number | undefined;
  let d: number | undefined;
  let s: number | undefined;
  let r: number | undefined;
  let curve: 'exp' | 'lin' = 'exp';

  for (const tok of tokens) {
    const eq = tok.indexOf('=');
    if (eq < 0) {
      return { ok: false, rule: 'invalid_value', message: `Invalid envelope token "${tok}" (expected a= d= s= r=).` };
    }
    const k = tok.slice(0, eq);
    const v = tok.slice(eq + 1);
    if (k === 'a' || k === 'd' || k === 'r') {
      const t = parseTimeSeconds(v);
      if (t === null) {
        return { ok: false, rule: 'invalid_value', message: `Invalid envelope time "${v}" for ${k}.` };
      }
      if (t < 0 || t > 30) {
        return { ok: false, rule: 'out_of_range', message: `Envelope ${k}=${v} is outside 0..30s.` };
      }
      if (k === 'a') a = t;
      else if (k === 'd') d = t;
      else r = t;
    } else if (k === 's') {
      const n = Number(v);
      if (!Number.isFinite(n)) {
        return { ok: false, rule: 'invalid_value', message: `Invalid envelope sustain "${v}".` };
      }
      if (n < 0 || n > 1) {
        return { ok: false, rule: 'out_of_range', message: `Envelope sustain ${n} is outside 0..1.` };
      }
      s = n;
    } else if (k === 'curve') {
      if (v !== 'exp' && v !== 'lin') {
        return { ok: false, rule: 'invalid_value', message: `Invalid envelope curve "${v}" (allowed: exp, lin).` };
      }
      curve = v;
    } else {
      return { ok: false, rule: 'invalid_value', message: `Unknown envelope field "${k}".` };
    }
  }

  if (a === undefined || d === undefined || s === undefined || r === undefined) {
    return { ok: false, rule: 'invalid_value', message: 'Envelope requires a, d, s and r fields.' };
  }
  return { ok: true, value: { a, d, s, r, curve } };
}

function parseRangeText(
  raw: string,
  paramDef: EngineParam,
): { ok: true; value: { lo: number; hi: number } } | { ok: false; rule: string; message: string } {
  const parts = raw.trim().split('..');
  if (parts.length !== 2) {
    return { ok: false, rule: 'invalid_value', message: `${paramDef.path} expects "<lo>..<hi>" range.` };
  }
  const loRes = parseNumberWithUnit(parts[0], paramDef.unit);
  if (!loRes.ok) return { ok: false, rule: 'invalid_value', message: `${paramDef.path}: ${loRes.message}` };
  const hiRes = parseNumberWithUnit(parts[1], paramDef.unit);
  if (!hiRes.ok) return { ok: false, rule: 'invalid_value', message: `${paramDef.path}: ${hiRes.message}` };

  if (hiRes.value < loRes.value) {
    return { ok: false, rule: 'invalid_value', message: `${paramDef.path} upper bound (${hiRes.value}) < lower bound (${loRes.value}).` };
  }
  if (paramDef.min !== undefined && loRes.value < paramDef.min) {
    return { ok: false, rule: 'out_of_range', message: `${paramDef.path} lower bound ${loRes.value} is below min ${paramDef.min}.` };
  }
  if (paramDef.max !== undefined && hiRes.value > paramDef.max) {
    return { ok: false, rule: 'out_of_range', message: `${paramDef.path} upper bound ${hiRes.value} exceeds max ${paramDef.max}.` };
  }
  return { ok: true, value: { lo: loRes.value, hi: hiRes.value } };
}

function parseListText(
  raw: string,
  paramDef: EngineParam,
): { ok: true; value: Array<[number, number] | [number, number, number]> } | { ok: false; rule: string; message: string } {
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === 'none') {
    return { ok: true, value: [] };
  }
  const tokens = trimmed.split(/\s+/);
  const maxItems = paramDef.maxItems ?? 128;
  if (tokens.length > maxItems) {
    return {
      ok: false,
      rule: 'too_many_items',
      message: `${paramDef.path} has ${tokens.length} items (maximum ${maxItems}).`,
    };
  }
  const items: Array<[number, number] | [number, number, number]> = [];
  for (const tok of tokens) {
    const segs = tok.split(':');
    if (segs.length !== 2 && segs.length !== 3) {
      return { ok: false, rule: 'invalid_value', message: `${paramDef.path} item "${tok}" must be x:y or x:y:z.` };
    }
    const nums = segs.map((s, idx) => {
      // Allow optional `s` or `ms` on the 3rd element (t60)
      if (idx === 2 && paramDef.path === 'partials') {
        const t = parseTimeSeconds(s);
        return t === null ? Number.NaN : t;
      }
      return Number(s);
    });
    if (nums.some((n) => !Number.isFinite(n))) {
      return { ok: false, rule: 'invalid_value', message: `${paramDef.path} item "${tok}" contains a non-numeric value.` };
    }
    if (paramDef.path === 'partials') {
      if (nums[0] < 0.1 || nums[0] > 64) {
        return { ok: false, rule: 'out_of_range', message: `Partial ratio ${nums[0]} is outside 0.1..64.` };
      }
      if (nums[1] < 0 || nums[1] > 1) {
        return { ok: false, rule: 'out_of_range', message: `Partial amplitude ${nums[1]} is outside 0..1.` };
      }
      if (nums[2] !== undefined && nums[2] < 0) {
        return { ok: false, rule: 'out_of_range', message: `Partial t60 ${nums[2]} must be >= 0.` };
      }
    } else if (paramDef.path.startsWith('wave.frame.')) {
      if (nums[0] < 1 || nums[0] > 1024) {
        return { ok: false, rule: 'out_of_range', message: `Wavetable harmonic ${nums[0]} is outside 1..1024.` };
      }
      if (nums[1] < 0 || nums[1] > 1) {
        return { ok: false, rule: 'out_of_range', message: `Wavetable amplitude ${nums[1]} is outside 0..1.` };
      }
    }
    items.push(nums.length === 3 ? [nums[0], nums[1], nums[2]] : [nums[0], nums[1]]);
  }
  return { ok: true, value: items };
}

function valuesEqual(paramDef: EngineParam, a: ParamValue | undefined, b: ParamValue | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;

  if ((paramDef.type as string) === 'boolean') return a === b;
  switch (paramDef.type) {
    case 'number':
    case 'integer':
      return Math.abs(Number(a) - Number(b)) <= 1e-6;
    case 'enum': {
      if (paramDef.path === 'wave.scan') {
        const sa = parseWaveScan(a);
        const sb = parseWaveScan(b);
        if (!sa || !sb) return String(a) === String(b);
        return (
          Math.abs(sa.start - sb.start) <= 1e-6 &&
          Math.abs(sa.end - sb.end) <= 1e-6 &&
          Math.abs(sa.time - sb.time) <= 1e-6
        );
      }
      if (paramDef.path === 'fm.algorithm') {
        const ea = parseFmAlgorithm(a);
        const eb = parseFmAlgorithm(b);
        if (!ea || !eb) return String(a) === String(b);
        if (ea.length !== eb.length) return false;
        return ea.every((e, i) => e.mod === eb[i].mod && e.car === eb[i].car);
      }
      return String(a) === String(b);
    }
    case 'note': {
      const pa = typeof a === 'number' ? a : parsePitch(String(a));
      const pb = typeof b === 'number' ? b : parsePitch(String(b));
      return pa === pb;
    }
    case 'envelope': {
      const ea = a as { a: number; d: number; s: number; r: number; curve?: 'exp' | 'lin' };
      const eb = b as { a: number; d: number; s: number; r: number; curve?: 'exp' | 'lin' };
      return (
        Math.abs(ea.a - eb.a) <= 1e-6 &&
        Math.abs(ea.d - eb.d) <= 1e-6 &&
        Math.abs(ea.s - eb.s) <= 1e-6 &&
        Math.abs(ea.r - eb.r) <= 1e-6 &&
        (ea.curve ?? 'exp') === (eb.curve ?? 'exp')
      );
    }
    case 'range': {
      const ra = a as { lo: number; hi: number };
      const rb = b as { lo: number; hi: number };
      return Math.abs(ra.lo - rb.lo) <= 1e-6 && Math.abs(ra.hi - rb.hi) <= 1e-6;
    }
    case 'list': {
      const la = a as Array<number[]>;
      const lb = b as Array<number[]>;
      if (!Array.isArray(la) || !Array.isArray(lb) || la.length !== lb.length) return false;
      for (let i = 0; i < la.length; i++) {
        if (la[i].length !== lb[i].length) return false;
        for (let j = 0; j < la[i].length; j++) {
          if (Math.abs(la[i][j] - lb[i][j]) > 1e-6) return false;
        }
      }
      return true;
    }
    case 'map': {
      const ma = a as Record<string, { slice: string; gainDb?: number; tuneCents?: number }>;
      const mb = b as Record<string, { slice: string; gainDb?: number; tuneCents?: number }>;
      const ka = Object.keys(ma).sort();
      const kb = Object.keys(mb).sort();
      if (ka.length !== kb.length) return false;
      for (let i = 0; i < ka.length; i++) {
        if (ka[i] !== kb[i]) return false;
        const va = ma[ka[i]];
        const vb = mb[kb[i]];
        if (va.slice !== vb.slice) return false;
        if (Math.abs((va.gainDb ?? 0) - (vb.gainDb ?? 0)) > 1e-6) return false;
        if (Math.abs((va.tuneCents ?? 0) - (vb.tuneCents ?? 0)) > 1e-6) return false;
      }
      return true;
    }
    case 'ref':
      return String(a) === String(b);
  }
}

interface ParsedHeader {
  id: string;
  name: string;
  engine: string;
  engineCol: number;
  rev?: number;
  revCol?: number;
  version?: number;
  versionCol?: number;
  line: number;
}

function parseInstrumentHeader(lineText: string, lineNo: number): { ok: true; header: ParsedHeader } | { ok: false; refusal: Refusal } {
  // @instrument <insId|+> "<name>" engine=<kind> [rev <N>] [version <v>]
  const m = /^@instrument\s+(\S+)\s+"((?:[^"\\]|\\.)*)"\s*(.*)$/.exec(lineText);
  if (!m) {
    return {
      ok: false,
      refusal: {
        line: lineNo,
        col: 1,
        rule: 'syntax_error',
        message: 'Malformed @instrument header (expected: @instrument <id|+> "<name>" engine=<kind> [rev <N>] [version <v>]).',
      },
    };
  }
  const id = m[1];
  const name = m[2].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  const tail = m[3];
  const tailOffset = lineText.length - tail.length;

  let engine: string | undefined;
  let engineCol = 1;
  let rev: number | undefined;
  let revCol: number | undefined;
  let version: number | undefined;
  let versionCol: number | undefined;

  // Tokenize tail with exact column offsets
  const tokenRe = /\S+/g;
  const toks: Array<{ text: string; col: number }> = [];
  let tm: RegExpExecArray | null;
  while ((tm = tokenRe.exec(tail)) !== null) {
    toks.push({ text: tm[0], col: tailOffset + tm.index + 1 });
  }

  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.text.startsWith('engine=')) {
      engine = t.text.slice('engine='.length);
      engineCol = t.col;
    } else if (t.text === 'rev') {
      const next = toks[++i];
      if (!next || !/^\d+$/.test(next.text)) {
        return {
          ok: false,
          refusal: {
            line: lineNo,
            col: next ? next.col : t.col,
            id,
            rule: 'syntax_error',
            message: 'Expected integer revision after "rev".',
          },
        };
      }
      rev = Number(next.text);
      revCol = next.col;
    } else if (t.text === 'version') {
      const next = toks[++i];
      if (!next || !/^\d+$/.test(next.text)) {
        return {
          ok: false,
          refusal: {
            line: lineNo,
            col: next ? next.col : t.col,
            id,
            rule: 'syntax_error',
            message: 'Expected integer version after "version".',
          },
        };
      }
      version = Number(next.text);
      versionCol = next.col;
    } else {
      return {
        ok: false,
        refusal: {
          line: lineNo,
          col: t.col,
          id,
          rule: 'syntax_error',
          message: `Unexpected header token "${t.text}".`,
        },
      };
    }
  }

  if (!engine) {
    return {
      ok: false,
      refusal: {
        line: lineNo,
        col: 1,
        id,
        rule: 'syntax_error',
        message: 'Missing required "engine=<kind>" in @instrument header.',
      },
    };
  }

  return {
    ok: true,
    header: { id, name, engine, engineCol, rev, revCol, version, versionCol, line: lineNo },
  };
}

/**
 * Parse, validate and diff an `@aus-patch 1` text submission into typed ops
 * (`instrument.add` or `instrument.set`, or 0 ops on unchanged round trip).
 */
export function parseAndDiffPatch(
  text: string,
  doc: ProjectDoc,
  getEngine: (kind: string) => EngineDef | undefined,
  opts: { expectedRevision?: number } = {},
): PatchApplyResult {
  const rawLines = text.replace(/\r\n/g, '\n').split('\n');
  const refusals: Refusal[] = [];

  const fail = (list: Refusal[]): PatchApplyFailure => {
    const primary = list[0];
    return {
      ok: false,
      httpStatus: primary ? httpStatusForRefusal(primary.rule) : 400,
      refusals: list,
    };
  };

  // Find first non-empty, non-comment line for version header
  let lineIdx = 0;
  while (lineIdx < rawLines.length) {
    const cleaned = stripInlineComment(rawLines[lineIdx]).trim();
    if (cleaned.length > 0) break;
    lineIdx++;
  }

  if (lineIdx >= rawLines.length) {
    return fail([
      { line: 1, col: 1, rule: 'unsupported_version', message: 'Missing @aus-patch 1 version header.' },
    ]);
  }

  const versionLineNo = lineIdx + 1;
  const versionLine = stripInlineComment(rawLines[lineIdx]).trim();
  if (versionLine.startsWith('@aus-analysis')) {
    return fail([
      {
        line: versionLineNo,
        col: 1,
        rule: 'readonly_form',
        message: 'Analysis text is read-only; use "aus analysis fit" to build an instrument from it.',
      },
    ]);
  }
  if (versionLine.startsWith('@aus-sheet')) {
    return fail([
      {
        line: versionLineNo,
        col: 1,
        rule: 'readonly_form',
        message: 'Track sheet text is read-only; edit via "aus arrange apply" or "aus instrument apply".',
      },
    ]);
  }
  if (versionLine !== '@aus-patch 1') {
    return fail([
      {
        line: versionLineNo,
        col: 1,
        rule: 'unsupported_version',
        message: `Unsupported patch version "${versionLine}"; expected "@aus-patch 1".`,
      },
    ]);
  }
  lineIdx++;

  // Find @instrument header
  while (lineIdx < rawLines.length) {
    const cleaned = stripInlineComment(rawLines[lineIdx]).trim();
    if (cleaned.length > 0) break;
    lineIdx++;
  }

  if (lineIdx >= rawLines.length) {
    return fail([
      { line: lineIdx + 1, col: 1, rule: 'syntax_error', message: 'Missing @instrument header line.' },
    ]);
  }

  const headerLineNo = lineIdx + 1;
  const headerCleaned = stripInlineComment(rawLines[lineIdx]).trim();
  const headerRes = parseInstrumentHeader(headerCleaned, headerLineNo);
  if (!headerRes.ok) {
    return fail([headerRes.refusal]);
  }
  const header = headerRes.header;
  lineIdx++;

  // Check revision conflict (header rev or explicit expectedRevision)
  const expectedRev = opts.expectedRevision ?? header.rev;
  if (expectedRev !== undefined && expectedRev !== doc.revision) {
    return fail([
      {
        line: header.line,
        col: header.revCol ?? 1,
        id: header.id,
        rule: 'revision_conflict',
        message: `Expected revision ${expectedRev} but live project revision is ${doc.revision}.`,
      },
    ]);
  }

  const isNew = header.id === '+';
  let existing: Instrument | undefined;
  if (!isNew) {
    existing = doc.instruments.find((inst) => inst.id === header.id);
    if (!existing) {
      return fail([
        {
          line: header.line,
          col: 13,
          id: header.id,
          rule: 'unknown_id',
          message: `Instrument "${header.id}" does not exist in project "${doc.slug}".`,
        },
      ]);
    }
    if (header.engine !== existing.engine) {
      return fail([
        {
          line: header.line,
          col: header.engineCol,
          id: header.id,
          rule: 'engine_change',
          message: `${header.id} uses engine ${existing.engine}; create a new instrument for engine ${header.engine}.`,
        },
      ]);
    }
    if (header.version !== undefined && header.version !== existing.version) {
      return fail([
        {
          line: header.line,
          col: header.versionCol ?? 1,
          id: header.id,
          rule: 'readonly_field',
          message: `Instrument version is read-only (current version is ${existing.version}, submitted ${header.version}).`,
        },
      ]);
    }
  }

  if (header.engine === 'wam') {
    if (!existing || !existing.plugin) return fail([{ line: header.line, col: 1, id: header.id, rule: 'invalid_value', message: 'Create a pinned WAM instrument with instrument new before applying its patch.' }]);
    const params: Record<string, number> = Object.create(null);
    let pluginState: Record<string, unknown> | undefined;
    const seen = new Set<string>();
    for (let n = lineIdx; n < rawLines.length; n++) {
      const line = rawLines[n].trim();
      if (!line || line.startsWith('#')) continue;
      const colon = line.indexOf(':');
      if (colon < 1) return fail([{ line: n + 1, col: 1, id: header.id, rule: 'syntax_error', message: 'Expected plugin, state, or param.<id> followed by JSON.' }]);
      const key = line.slice(0, colon).trim();
      if (seen.has(key)) return fail([{ line: n + 1, col: 1, id: header.id, rule: 'invalid_value', message: `Duplicate field "${key}".` }]);
      seen.add(key);
      let value: unknown;
      try { value = JSON.parse(line.slice(colon + 1).trim()); }
      catch { return fail([{ line: n + 1, col: colon + 2, id: header.id, rule: 'invalid_value', message: `Invalid JSON for "${key}".` }]); }
      if (key === 'plugin') {
        const pin = value as Partial<NonNullable<Instrument['plugin']>> | null;
        if (!pin || pin.id !== existing.plugin.id || pin.version !== existing.plugin.version || pin.sha256 !== existing.plugin.sha256) return fail([{ line: n + 1, col: 1, id: header.id, rule: 'readonly_field', message: 'The pinned plugin cannot be changed in a patch.' }]);
      } else if (key === 'state') {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return fail([{ line: n + 1, col: 1, id: header.id, rule: 'invalid_value', message: 'WAM state must be a JSON object.' }]);
        pluginState = value as Record<string, unknown>;
      } else if (key.startsWith('param.')) {
        let paramId: string;
        try { paramId = decodeURIComponent(key.slice(6)); } catch { return fail([{ line: n + 1, col: 1, id: header.id, rule: 'invalid_value', message: 'Invalid encoded parameter id.' }]); }
        if (!paramId || typeof value !== 'number' || !Number.isFinite(value)) return fail([{ line: n + 1, col: 1, id: header.id, rule: 'invalid_value', message: 'WAM parameters require a finite number.' }]);
        if (Object.hasOwn(params, paramId)) return fail([{ line: n + 1, col: 1, id: header.id, rule: 'invalid_value', message: `Duplicate parameter "${paramId}".` }]);
        params[paramId] = value;
      } else return fail([{ line: n + 1, col: 1, id: header.id, rule: 'unknown_param', message: `Unknown WAM patch field "${key}".` }]);
    }
    const changed: Record<string, number> = Object.create(null);
    for (const [key, value] of Object.entries(params)) if (existing.params[key] !== value) changed[key] = value;
    const stateChanged = pluginState !== undefined && JSON.stringify(pluginState) !== JSON.stringify(existing.pluginState ?? {});
    const nameChanged = header.name !== existing.name;
    const setCount = Object.keys(changed).length;
    const ops: Op[] = !setCount && !stateChanged && !nameChanged ? [] : [{ op: 'instrument.set', id: existing.id, ...(nameChanged ? { name: header.name } : {}), ...(setCount ? { params: changed } : {}), ...(stateChanged ? { pluginState } : {}) }];
    return { ok: true, ops, summary: ops.length ? `instrument.set ${existing.id} (${setCount} params changed${stateChanged ? ', state changed' : ''})` : '0 ops (no changes)', targetId: existing.id, isNew: false, setCount, defaultCount: 0 };
  }

  const engine = getEngine(header.engine);
  if (!engine) {
    return fail([
      {
        line: header.line,
        col: header.engineCol,
        id: header.id,
        rule: 'unknown_engine',
        message: `Engine "${header.engine}" is not registered.`,
      },
    ]);
  }

  const paramByPath = new Map<string, EngineParam>();
  for (const p of engine.params) {
    paramByPath.set(p.path, p);
  }
  const hasMapParam = paramByPath.has('map');

  // Build valid ref sets from doc
  const sampleIds = new Set<string>(doc.samples.map((s) => s.id));
  const sliceIds = new Set<string>();
  for (const s of doc.samples) {
    for (const sl of s.slices) {
      sliceIds.add(sl.id);
    }
  }

  // Track parsed parameter values
  const parsedParams = new Map<string, { value: ParamValue; line: number; col: number }>();
  const seenNonMapPaths = new Set<string>();
  const elidedPaths = new Set<string>();
  let mapEdited = false;
  let mapResetToDefault = false;
  const parsedMap: Record<string, { slice: string; gainDb?: number; tuneCents?: number }> = {};
  const seenMapKeys = new Set<string>();

  for (; lineIdx < rawLines.length; lineIdx++) {
    const lineNo = lineIdx + 1;
    const rawLine = rawLines[lineIdx];
    const cleaned = stripInlineComment(rawLine);
    const trimmed = cleaned.trim();
    if (trimmed.length === 0) continue;

    const leadingWs = rawLine.length - rawLine.trimStart().length;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx <= 0) {
      refusals.push({
        line: lineNo,
        col: leadingWs + 1,
        id: header.id,
        rule: 'syntax_error',
        message: `Expected "<param>: <value>", got "${trimmed}".`,
      });
      continue;
    }

    const key = trimmed.slice(0, colonIdx).trim();
    const valRaw = trimmed.slice(colonIdx + 1).trim();
    const keyCol = leadingWs + 1;
    const valCol = leadingWs + colonIdx + 2 + (trimmed.slice(colonIdx + 1).length - trimmed.slice(colonIdx + 1).trimStart().length);

    // Check P10 elided placeholder: `<path>: … <n> more elided` or `... <n> more elided`
    const elidedMatch = /^(?:…|\.\.\.)\s+(\d+)\s+more\s+elided$/.exec(valRaw);
    if (elidedMatch) {
      const elidedCount = Number(elidedMatch[1]);
      const pDef = paramByPath.get(key);
      if (!pDef || pDef.type !== 'list' || isNew || !existing) {
        refusals.push({
          line: lineNo,
          col: valCol,
          id: header.id,
          rule: 'elided_readonly',
          message: `Elided placeholder for "${key}" is read-only and cannot be applied here.`,
        });
        continue;
      }
      const existingArr = Array.isArray(existing.params[key]) ? (existing.params[key] as Array<number[]>) : [];
      const prevEntry = parsedParams.get(key);
      const prefixArr = prevEntry && Array.isArray(prevEntry.value) ? (prevEntry.value as Array<number[]>) : [];
      const expectedElided = existingArr.length - prefixArr.length;
      const prefixMatches =
        expectedElided === elidedCount &&
        prefixArr.every((item, idx) => {
          const orig = existingArr[idx];
          return orig && orig.length === item.length && item.every((v, j) => Math.abs(v - orig[j]) <= 1e-6);
        });

      if (!prefixMatches) {
        refusals.push({
          line: lineNo,
          col: valCol,
          id: header.id,
          rule: 'elided_readonly',
          message: `Elided placeholder for "${key}" was modified; provide the full list to edit it.`,
        });
        continue;
      }
      // Unchanged elided list: drop from parsedParams so it remains untouched
      parsedParams.delete(key);
      elidedPaths.add(key);
      continue;
    }

    // Also catch malformed ellipsis placeholder attempts (e.g. `partials: … edited`)
    if (valRaw.startsWith('…') || valRaw.startsWith('...')) {
      refusals.push({
        line: lineNo,
        col: valCol,
        id: header.id,
        rule: 'elided_readonly',
        message: `Elided placeholder for "${key}" is read-only and cannot be modified.`,
      });
      continue;
    }

    // Handle `map.<note>: <slcId> [gain=<dB>] [tune=<c>]`
    if (key.startsWith('map.')) {
      if (!hasMapParam) {
        refusals.push({
          line: lineNo,
          col: keyCol,
          id: header.id,
          rule: 'unknown_param',
          message: `Engine "${engine.kind}" does not declare a sampler key map.`,
        });
        continue;
      }
      const noteRaw = key.slice('map.'.length);
      const pitch = parsePitch(noteRaw);
      if (pitch === null) {
        refusals.push({
          line: lineNo,
          col: keyCol + 4,
          id: header.id,
          rule: 'invalid_value',
          message: `Invalid map note key "${noteRaw}".`,
        });
        continue;
      }
      const canonicalNote = formatPitch(pitch);
      if (seenMapKeys.has(canonicalNote)) {
        refusals.push({
          line: lineNo,
          col: keyCol,
          id: header.id,
          rule: 'duplicate_id',
          message: `Duplicate map entry for note ${canonicalNote}.`,
        });
        continue;
      }
      seenMapKeys.add(canonicalNote);

      const mToks = valRaw.split(/\s+/).filter(Boolean);
      if (mToks.length === 0) {
        refusals.push({
          line: lineNo,
          col: valCol,
          id: header.id,
          rule: 'invalid_value',
          message: `map.${canonicalNote} requires a slice id.`,
        });
        continue;
      }
      const sliceId = mToks[0];
      if (!sliceIds.has(sliceId) && !sampleIds.has(sliceId)) {
        refusals.push({
          line: lineNo,
          col: valCol,
          id: header.id,
          rule: 'unknown_ref',
          message: `Slice "${sliceId}" does not exist in project "${doc.slug}".`,
        });
        continue;
      }
      const entry: { slice: string; gainDb?: number; tuneCents?: number } = { slice: sliceId };
      let entryBad = false;
      for (let ti = 1; ti < mToks.length; ti++) {
        const tok = mToks[ti];
        if (tok.startsWith('gain=')) {
          const gRes = parseNumberWithUnit(tok.slice(5), 'dB');
          if (!gRes.ok) {
            refusals.push({ line: lineNo, col: valCol, id: header.id, rule: 'invalid_value', message: gRes.message });
            entryBad = true;
          } else if (gRes.value < -60 || gRes.value > 12) {
            refusals.push({ line: lineNo, col: valCol, id: header.id, rule: 'out_of_range', message: `map.${canonicalNote} gain ${gRes.value}dB outside -60..12dB.` });
            entryBad = true;
          } else {
            entry.gainDb = gRes.value;
          }
        } else if (tok.startsWith('tune=')) {
          const tRes = parseNumberWithUnit(tok.slice(5), 'c');
          if (!tRes.ok) {
            refusals.push({ line: lineNo, col: valCol, id: header.id, rule: 'invalid_value', message: tRes.message });
            entryBad = true;
          } else if (tRes.value < -1200 || tRes.value > 1200) {
            refusals.push({ line: lineNo, col: valCol, id: header.id, rule: 'out_of_range', message: `map.${canonicalNote} tune ${tRes.value}c outside -1200..1200c.` });
            entryBad = true;
          } else {
            entry.tuneCents = tRes.value;
          }
        } else {
          refusals.push({ line: lineNo, col: valCol, id: header.id, rule: 'invalid_value', message: `Unknown map attribute "${tok}".` });
          entryBad = true;
        }
      }
      if (!entryBad) {
        parsedMap[canonicalNote] = entry;
        mapEdited = true;
      }
      continue;
    }

    const pDef = paramByPath.get(key);
    if (!pDef) {
      refusals.push({
        line: lineNo,
        col: keyCol,
        id: header.id,
        rule: 'unknown_param',
        message: `Parameter "${key}" is not declared by engine "${engine.kind}".`,
      });
      continue;
    }

    if (seenNonMapPaths.has(key)) {
      refusals.push({
        line: lineNo,
        col: keyCol,
        id: header.id,
        rule: 'duplicate_id',
        message: `Duplicate parameter "${key}" in patch submission.`,
      });
      continue;
    }
    seenNonMapPaths.add(key);

    // `<path>: default` resets parameter to engine default
    if (valRaw === 'default') {
      if (pDef.type === 'map') {
        mapResetToDefault = true;
        mapEdited = true;
      } else {
        parsedParams.set(key, { value: cloneParamValue(pDef.default), line: lineNo, col: valCol });
      }
      continue;
    }

    // Parse by paramDef.type
    switch (pDef.type) {
      case 'number': {
        const res = parseNumberWithUnit(valRaw, pDef.unit);
        if (!res.ok) {
          refusals.push({ line: lineNo, col: valCol, id: header.id, rule: 'invalid_value', message: `${key}: ${res.message}` });
          break;
        }
        if ((pDef.min !== undefined && res.value < pDef.min) || (pDef.max !== undefined && res.value > pDef.max)) {
          refusals.push({
            line: lineNo,
            col: valCol,
            id: header.id,
            rule: 'out_of_range',
            message: `${key} value ${res.value}${pDef.unit ?? ''} is outside ${pDef.min ?? '-inf'}..${pDef.max ?? 'inf'}.`,
          });
          break;
        }
        parsedParams.set(key, { value: res.value, line: lineNo, col: valCol });
        break;
      }
      case 'integer': {
        const res = parseNumberWithUnit(valRaw, pDef.unit);
        if (!res.ok || !Number.isInteger(res.value)) {
          refusals.push({
            line: lineNo,
            col: valCol,
            id: header.id,
            rule: 'invalid_value',
            message: `${key} expects an integer value, got "${valRaw}".`,
          });
          break;
        }
        if ((pDef.min !== undefined && res.value < pDef.min) || (pDef.max !== undefined && res.value > pDef.max)) {
          refusals.push({
            line: lineNo,
            col: valCol,
            id: header.id,
            rule: 'out_of_range',
            message: `${key} value ${res.value} is outside ${pDef.min ?? '-inf'}..${pDef.max ?? 'inf'}.`,
          });
          break;
        }
        parsedParams.set(key, { value: res.value, line: lineNo, col: valCol });
        break;
      }
      case 'enum': {
        if (pDef.values && pDef.values.length > 0) {
          if (!pDef.values.includes(valRaw)) {
            refusals.push({
              line: lineNo,
              col: valCol,
              id: header.id,
              rule: 'invalid_value',
              message: `${key} got "${valRaw}"; allowed values: ${pDef.values.join(', ')}.`,
            });
            break;
          }
          parsedParams.set(key, { value: valRaw, line: lineNo, col: valCol });
        } else if (key === 'wave.scan') {
          const parsed = parseWaveScan(valRaw);
          if (!parsed) {
            refusals.push({
              line: lineNo,
              col: valCol,
              id: header.id,
              rule: 'invalid_value',
              message: `wave.scan must be "start=<0..1> end=<0..1> time=<s>".`,
            });
            break;
          }
          if (parsed.start < 0 || parsed.start > 1 || parsed.end < 0 || parsed.end > 1 || parsed.time < 0) {
            refusals.push({
              line: lineNo,
              col: valCol,
              id: header.id,
              rule: 'out_of_range',
              message: `wave.scan requires start/end in 0..1 and time >= 0.`,
            });
            break;
          }
          parsedParams.set(key, {
            value: `start=${formatNumberClean(parsed.start)} end=${formatNumberClean(parsed.end)} time=${formatTimeCanonical(parsed.time)}`,
            line: lineNo,
            col: valCol,
          });
        } else if (key === 'fm.algorithm') {
          if (parseFmAlgorithm(valRaw, 4) === null) {
            refusals.push({
              line: lineNo,
              col: valCol,
              id: header.id,
              rule: 'invalid_value',
              message: `fm.algorithm "${valRaw}" must be routing edges like "2>1 3>1" using operators 1..4.`,
            });
            break;
          }
          parsedParams.set(key, { value: valRaw, line: lineNo, col: valCol });
        } else {
          parsedParams.set(key, { value: valRaw, line: lineNo, col: valCol });
        }
        break;
      }
      case 'envelope': {
        const res = parseEnvelopeText(valRaw);
        if (!res.ok) {
          refusals.push({ line: lineNo, col: valCol, id: header.id, rule: res.rule, message: `${key}: ${res.message}` });
          break;
        }
        parsedParams.set(key, { value: res.value, line: lineNo, col: valCol });
        break;
      }
      case 'range': {
        const res = parseRangeText(valRaw, pDef);
        if (!res.ok) {
          refusals.push({ line: lineNo, col: valCol, id: header.id, rule: res.rule, message: res.message });
          break;
        }
        parsedParams.set(key, { value: res.value, line: lineNo, col: valCol });
        break;
      }
      case 'list': {
        const res = parseListText(valRaw, pDef);
        if (!res.ok) {
          refusals.push({ line: lineNo, col: valCol, id: header.id, rule: res.rule, message: res.message });
          break;
        }
        parsedParams.set(key, { value: res.value, line: lineNo, col: valCol });
        break;
      }
      case 'ref': {
        if (valRaw === 'none' || valRaw === '') {
          parsedParams.set(key, { value: '', line: lineNo, col: valCol });
          break;
        }
        if (!sampleIds.has(valRaw) && !sliceIds.has(valRaw)) {
          refusals.push({
            line: lineNo,
            col: valCol,
            id: header.id,
            rule: 'unknown_ref',
            message: `Sample or slice "${valRaw}" does not exist in project "${doc.slug}".`,
          });
          break;
        }
        parsedParams.set(key, { value: valRaw, line: lineNo, col: valCol });
        break;
      }
      case 'note': {
        const pitch = parsePitch(valRaw);
        if (pitch === null) {
          refusals.push({
            line: lineNo,
            col: valCol,
            id: header.id,
            rule: 'invalid_value',
            message: `${key} got invalid pitch "${valRaw}" (expected e.g. C4, Db4, m60).`,
          });
          break;
        }
        parsedParams.set(key, { value: pitch, line: lineNo, col: valCol });
        break;
      }
      case 'map': {
        if (valRaw === 'none' || valRaw === '{}') {
          mapResetToDefault = true;
          mapEdited = true;
        } else {
          refusals.push({
            line: lineNo,
            col: valCol,
            id: header.id,
            rule: 'invalid_value',
            message: `Use "map.<note>: <slcId>" lines or "map: default" to edit key maps.`,
          });
        }
        break;
      }
    }
  }

  if (refusals.length > 0) {
    return fail(refusals);
  }

  if (mapEdited) {
    parsedParams.set('map', { value: mapResetToDefault ? {} : parsedMap, line: header.line, col: 1 });
  }

  // Diff into instrument.add or instrument.set
  if (isNew) {
    const params: Record<string, ParamValue> = {};
    for (const [k, entry] of parsedParams) {
      params[k] = entry.value;
    }
    const setCount = Object.keys(params).length;
    const totalParams = engine.params.length;
    const defaultCount = Math.max(0, totalParams - setCount);

    return {
      ok: true,
      ops: [
        {
          op: 'instrument.add',
          name: header.name,
          engine: header.engine,
          params,
        },
      ],
      summary: `instrument.add + "${header.name}" engine=${header.engine} (${setCount} params set, ${defaultCount} at default)`,
      targetId: '+',
      isNew: true,
      setCount,
      defaultCount,
    };
  }

  // Existing instrument: diff changed fields only (absent lines remain unchanged)
  const inst = existing!;
  const defaults = defaultParamsForEngine(engine);
  const changedParams: Record<string, ParamValue> = {};

  for (const [k, entry] of parsedParams) {
    if (elidedPaths.has(k)) continue;
    const pDef = paramByPath.get(k)!;
    const curVal =
      inst.params && Object.prototype.hasOwnProperty.call(inst.params, k)
        ? inst.params[k]
        : defaults[k];
    if (!valuesEqual(pDef, curVal, entry.value)) {
      changedParams[k] = entry.value;
    }
  }

  const nameChanged = header.name !== inst.name;
  const changedKeys = Object.keys(changedParams);

  if (!nameChanged && changedKeys.length === 0) {
    return {
      ok: true,
      ops: [],
      summary: '0 ops (no changes)',
      targetId: inst.id,
      isNew: false,
      setCount: 0,
      defaultCount: 0,
    };
  }

  const setOp: Op = {
    op: 'instrument.set',
    id: inst.id,
    ...(nameChanged ? { name: header.name } : {}),
    ...(changedKeys.length > 0 ? { params: changedParams } : {}),
  };

  return {
    ok: true,
    ops: [setOp],
    summary: `instrument.set ${inst.id} (${changedKeys.length} params changed${nameChanged ? `, renamed to "${header.name}"` : ''})`,
    targetId: inst.id,
    isNew: false,
    setCount: changedKeys.length,
    defaultCount: 0,
  };
}
