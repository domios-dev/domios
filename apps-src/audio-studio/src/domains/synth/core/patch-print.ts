import type { EngineDef, EngineParam, Instrument, ParamValue, ProjectDoc } from '../../../shared/contract';
import { formatPitch, parsePitch } from './dsp-math';

export interface PrintPatchOptions {
  detail?: 'summary' | 'full';
  doc?: boolean;
  maxLines?: number;
  maxChars?: number;
}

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

function escapeQuoted(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export function formatNumberClean(n: number): string {
  if (Object.is(n, -0)) return '0';
  if (Number.isInteger(n)) return String(n);
  return String(Number(n.toFixed(4)));
}

export function formatTimeCanonical(sec: number): string {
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

