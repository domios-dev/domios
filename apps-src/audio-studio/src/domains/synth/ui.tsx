import { EnvelopeMiniGraph, PartialBars, isEnvLike } from './ui/visualizations';
import { useWorkletAudition } from './ui/use-worklet-audition';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  formatDb,
  formatFitMatch,
  formatHz,
  formatSeconds,
  itemName,
  MINUS,
  plural,
} from '../../app/format';
import { useSelection } from '../../app/selection';
import type {
  EngineDef,
  EngineParam,
  Instrument,
  PanelProps,
  ParamValue,
  PluginParameter,
  PluginPin,
  ProjectDoc,
  UiModule,
} from '../../shared/contract';
import { formatPitch, parsePitch, parseWaveScan } from './core/dsp-math';
import { BUILT_IN_ENGINE_MAP } from './core/registry';
import { collectVariantFamily } from './core/variants';

interface PianoKey {
  midi: number;
  name: string;
  black: boolean;
  /** Index among white keys (for white keys: its own slot; for black keys: left adjacent white key slot). */
  whiteIndex: number;
}

const PIANO_KEYS: PianoKey[] = (() => {
  const BLACK_SEMIS = new Set([1, 3, 6, 8, 10]);
  const keys: PianoKey[] = [];
  let whiteIdx = -1;
  for (let midi = 48; midi <= 72; midi++) {
    const semi = ((midi % 12) + 12) % 12;
    const black = BLACK_SEMIS.has(semi);
    if (!black) whiteIdx += 1;
    keys.push({
      midi,
      name: formatPitch(midi),
      black,
      whiteIndex: whiteIdx,
    });
  }
  return keys;
})();

const WHITE_KEYS = PIANO_KEYS.filter((k) => !k.black);
const BLACK_KEYS = PIANO_KEYS.filter((k) => k.black);
const SANS_FONT = 'var(--ct-font-ui, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif)';
const MONO_FONT = 'var(--ct-font-mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace)';

const ENGINE_TITLES: Record<string, string> = {
  additive: 'Additive',
  wavetable: 'Wavetable',
  fm: 'FM',
  subtractive: 'Subtractive',
  sampler: 'Sampler',
};

const GROUP_LABELS: Record<string, string> = {
  amp: 'Amplitude',
  pitch: 'Pitch',
  filter: 'Filter',
  noise: 'Noise',
  lfo: 'LFO',
  osc1: 'Oscillator 1',
  osc2: 'Oscillator 2',
  sub: 'Sub oscillator',
  fm: 'FM routing',
  op1: 'Operator 1',
  op2: 'Operator 2',
  op3: 'Operator 3',
  op4: 'Operator 4',
  wave: 'Wavetable',
  partials: 'Partials',
  sample: 'Sample',
  loop: 'Loop',
  map: 'Key map',
  general: 'General',
  voice: 'Voice',
};

const PARAM_LABELS: Record<string, string> = {
  'amp.gain': 'Gain',
  'amp.env': 'Envelope',
  'amp.velocity': 'Velocity',
  'pitch.tune': 'Tune',
  'pitch.glide': 'Glide',
  'voice.mode': 'Voice mode',
  voices: 'Voices',
  'filter.type': 'Mode',
  'filter.cutoff': 'Cutoff',
  'filter.q': 'Resonance',
  'filter.env': 'Envelope',
  'filter.env_amount': 'Envelope depth',
  'filter.keytrack': 'Key tracking',
  'noise.level': 'Level',
  'noise.color': 'Color',
  'noise.band': 'Passband',
  'noise.env': 'Envelope',
  'lfo.target': 'Target',
  'lfo.rate': 'Rate',
  'lfo.depth': 'Depth',
  'osc1.wave': 'Waveform',
  'osc1.level': 'Level',
  'osc1.octave': 'Octave',
  'osc1.detune': 'Detune',
  'osc1.pw': 'Pulse width',
  'osc2.wave': 'Waveform',
  'osc2.level': 'Level',
  'osc2.octave': 'Octave',
  'osc2.detune': 'Detune',
  'osc2.pw': 'Pulse width',
  'sub.level': 'Level',
  partials: 'Harmonics',
  'partials.phase': 'Phase',
  'fm.algorithm': 'Algorithm',
  'op1.ratio': 'Ratio',
  'op1.level': 'Level',
  'op1.env': 'Envelope',
  'op1.feedback': 'Feedback',
  'op2.ratio': 'Ratio',
  'op2.level': 'Level',
  'op2.env': 'Envelope',
  'op2.feedback': 'Feedback',
  'op3.ratio': 'Ratio',
  'op3.level': 'Level',
  'op3.env': 'Envelope',
  'op3.feedback': 'Feedback',
  'op4.ratio': 'Ratio',
  'op4.level': 'Level',
  'op4.env': 'Envelope',
  'op4.feedback': 'Feedback',
  'wave.scan': 'Scan',
  sample: 'Source sample',
  'sample.root': 'Root note',
  'sample.range': 'Play range',
  'sample.loop': 'Loop mode',
  'loop.range': 'Loop range',
  map: 'Slice map',
};

const ENUM_LABELS: Record<string, string> = {
  off: 'Off',
  lowpass: 'Low-pass',
  highpass: 'High-pass',
  bandpass: 'Band-pass',
  notch: 'Notch',
  sine: 'Sine',
  triangle: 'Triangle',
  saw: 'Saw',
  square: 'Square',
  pulse: 'Pulse',
  white: 'White',
  pink: 'Pink',
  brown: 'Brown',
  pitch: 'Pitch',
  cutoff: 'Cutoff',
  amp: 'Amplitude',
  zero: 'Zero',
  seeded: 'Seeded',
  forward: 'Forward',
  pingpong: 'Ping-pong',
  none: 'None',
  poly: 'Poly',
  mono: 'Mono',
  legato: 'Legato',
};

const LINEAGE_OP_LABELS: Record<string, string> = {
  mutate: 'Mutate',
  breed: 'Breed',
  evolve: 'Evolve',
};

function engineTitle(kind: string, customEngines: Record<string, EngineDef>): string {
  return (
    BUILT_IN_ENGINE_MAP.get(kind)?.title ??
    customEngines[kind]?.title ??
    ENGINE_TITLES[kind] ??
    kind.replace(/[_-]+/g, ' ').replace(/^./, (c) => c.toUpperCase())
  );
}

function groupPrefix(paramPath: string): string {
  if (paramPath === 'partials' || paramPath.startsWith('partials.')) return 'partials';
  if (paramPath === 'map') return 'map';
  const dot = paramPath.indexOf('.');
  return dot > 0 ? paramPath.slice(0, dot) : 'general';
}

function groupLabel(prefix: string): string {
  return GROUP_LABELS[prefix] ?? prefix.replace(/[_-]+/g, ' ').replace(/^./, (c) => c.toUpperCase());
}

function paramLabel(paramPath: string): string {
  if (PARAM_LABELS[paramPath]) return PARAM_LABELS[paramPath];
  const waveFrameMatch = /^wave\.frame\.(\d+)$/.exec(paramPath);
  if (waveFrameMatch) return `Frame ${waveFrameMatch[1]}`;
  const tail = paramPath.includes('.') ? paramPath.slice(paramPath.lastIndexOf('.') + 1) : paramPath;
  return tail.replace(/[_-]+/g, ' ').replace(/^./, (c) => c.toUpperCase());
}

function formatSignedValue(n: number, digits = 1): string {
  const abs = Math.abs(n);
  const raw = abs.toFixed(digits);
  const trimmed = digits > 0 ? raw.replace(/\.?0+$/, '') : raw;
  if (trimmed === '0') return '0';
  return n < 0 ? `${MINUS}${trimmed}` : trimmed;
}

function formatSustain(s: number): string {
  const clamped = Math.max(0, Math.min(1, s));
  const rounded2 = Math.round(clamped * 100) / 100;
  if (Math.abs(rounded2 * 10 - Math.round(rounded2 * 10)) < 1e-6) {
    return rounded2.toFixed(1);
  }
  return rounded2.toFixed(2);
}

function formatCents(n: number): string {
  const s = formatSignedValue(n, 0);
  return `${n > 0 && s !== '0' ? '+' : ''}${s}\u00a0cents`;
}

function formatOwnerValue(
  paramDef: EngineParam | undefined,
  value: ParamValue,
  doc: ProjectDoc,
): string {
  if (!paramDef) {
    if (typeof value === 'object' && value !== null) return JSON.stringify(value);
    return String(value);
  }

  switch (paramDef.type) {
    case 'number':
    case 'integer': {
      const n = typeof value === 'number' ? value : Number(value);
      if (!Number.isFinite(n)) return String(value);
      if (paramDef.unit === 'dB') return formatDb(n);
      if (paramDef.unit === 'Hz') return formatHz(n);
      if (paramDef.unit === 's') return formatSeconds(n, { ms: true });
      if (paramDef.unit === 'c') return formatCents(n);
      if (paramDef.unit === 'st') return `${formatSignedValue(n, 1)}\u00a0st`;
      if (paramDef.type === 'integer') return formatSignedValue(Math.round(n), 0);
      return formatSignedValue(n, 2);
    }

    case 'enum': {
      const raw = String(value);
      if (paramDef.path === 'wave.scan') {
        const parsed = parseWaveScan(raw);
        if (parsed) {
          return `${Math.round(parsed.start * 100)}% → ${Math.round(parsed.end * 100)}% · ${formatSeconds(parsed.time, { ms: true })}`;
        }
      }
      if (paramDef.path === 'fm.algorithm') {
        return raw === 'none' || raw === '' ? 'Parallel' : raw.replace(/>/g, ' → ');
      }
      return ENUM_LABELS[raw] ?? raw.replace(/[_-]+/g, ' ').replace(/^./, (c) => c.toUpperCase());
    }

    case 'envelope': {
      if (!isEnvLike(value)) return String(value);
      const curveLabel = value.curve === 'lin' ? 'Linear' : 'Exponential';
      return `Attack ${formatSeconds(value.a, { ms: true })}, Decay ${formatSeconds(value.d, { ms: true })}, Sustain ${formatSustain(value.s)}, Release ${formatSeconds(value.r, { ms: true })}, Curve · ${curveLabel}`;
    }

    case 'range': {
      const r = value as { lo: number; hi: number };
      if ((paramDef.path === 'sample.range' || paramDef.path === 'loop.range') && r.lo === 0 && r.hi === 0) {
        return paramDef.path === 'loop.range' ? 'Off' : 'Full sample';
      }
      if (paramDef.unit === 'Hz') return `${formatHz(r.lo)}–${formatHz(r.hi)}`;
      if (paramDef.unit === 's') {
        return `${formatSeconds(r.lo, { ms: true })}–${formatSeconds(r.hi, { ms: true })}`;
      }
      return `${formatSignedValue(r.lo, 2)}–${formatSignedValue(r.hi, 2)}`;
    }

    case 'list': {
      const arr = (Array.isArray(value) ? value : []) as Array<[number, number] | [number, number, number]>;
      if (arr.length === 0) return 'None';
      if (paramDef.path === 'partials') return plural(arr.length, 'partial');
      return plural(arr.length, 'harmonic');
    }

    case 'ref': {
      const s = String(value ?? '');
      if (!s) return 'None';
      return itemName(doc, s);
    }

    case 'note': {
      if (typeof value === 'number') return formatPitch(value);
      const parsed = parsePitch(String(value));
      return parsed !== null ? formatPitch(parsed) : String(value);
    }

    case 'map': {
      const mapObj = value as Record<string, { slice: string; gainDb?: number; tuneCents?: number }>;
      const entries = Object.entries(mapObj ?? {});
      if (entries.length === 0) return 'Empty';
      return entries
        .map(([k, e]) => {
          const p = parsePitch(k);
          const note = p !== null ? formatPitch(p) : k;
          const sliceLabel = itemName(doc, e.slice);
          const extra = [
            e.gainDb ? formatDb(e.gainDb) : '',
            e.tuneCents ? formatCents(e.tuneCents) : '',
          ]
            .filter(Boolean)
            .join(', ');
          return `${note} → ${sliceLabel}${extra ? ` (${extra})` : ''}`;
        })
        .join(', ');
    }
  }
}

function CopyIdRow({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    try {
      void navigator.clipboard?.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      // Clipboard unavailable in headless environments
    }
  };

  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
        padding: '3px 0',
        fontSize: 11,
      }}
    >
      <span style={{ color: 'var(--ct-muted-fg)' }}>{label}</span>
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
        <code style={{ fontFamily: MONO_FONT, color: 'var(--ct-fg)' }}>{value}</code>
        <button
          type="button"
          aria-label={`Copy ${label}`}
          onClick={handleCopy}
          className="aus-btn-quiet rounded px-1.5 py-0.5 text-[10px]"
          style={{ cursor: 'pointer' }}
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </span>
    </div>
  );
}

export function InstrumentPanel({ slug, doc, changedIds, api }: PanelProps) {
  const selection = useSelection((s) => s.selection);
  const setSelection = useSelection((s) => s.set);
  const [selectedId, setSelectedId] = useState<string | null>(() => {
    try {
      const target = new URLSearchParams(window.location.search).get('target')?.trim();
      return target ? target.split(':')[0] : null;
    } catch {
      return null;
    }
  });
  const [customEngines, setCustomEngines] = useState<Record<string, EngineDef>>({});
  const [wamSchema, setWamSchema] = useState<{ key: string; def?: EngineDef; error?: string }>();
  const [activeKey, setActiveKey] = useState<number | null>(null);
  const [auditioningVariantId, setAuditioningVariantId] = useState<string | null>(null);
  const variantAudioCtxRef = useRef<AudioContext | null>(null);
  const variantSourceRef = useRef<AudioBufferSourceNode | null>(null);
  const audition = useWorkletAudition(api, doc, selectedId);

  useEffect(() => {
    return () => {
      try {
        variantSourceRef.current?.stop();
      } catch {
        // already stopped
      }
      variantSourceRef.current = null;
      if (variantAudioCtxRef.current) {
        void variantAudioCtxRef.current.close().catch(() => {});
        variantAudioCtxRef.current = null;
      }
    };
  }, []);

  // Follow global item selection when it targets an instrument
  useEffect(() => {
    if (selection?.kind === 'item') {
      const baseId = selection.targetId.split(':')[0];
      if (doc.instruments.some((i) => i.id === baseId)) {
        setSelectedId(baseId);
      }
    }
  }, [selection, doc.instruments]);

  const activeInstrument: Instrument | undefined = useMemo(() => {
    if (selectedId) {
      const found = doc.instruments.find((i) => i.id === selectedId);
      if (found) return found;
    }
    return doc.instruments[0];
  }, [doc.instruments, selectedId]);

  // Fetch non-built-in engine definition via props.api when needed
  useEffect(() => {
    if (!activeInstrument) return;
    const kind = activeInstrument.engine;
    if (kind === 'wam') return;
    if (BUILT_IN_ENGINE_MAP.has(kind) || customEngines[kind]) return;
    let cancelled = false;
    api
      .get<EngineDef>(`engines/${encodeURIComponent(kind)}?project=${encodeURIComponent(slug)}`)
      .then((def) => {
        if (!cancelled && def && def.kind) {
          setCustomEngines((prev) => ({ ...prev, [def.kind]: def }));
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeInstrument, api, slug, customEngines]);

  const pin = activeInstrument?.engine === 'wam' ? activeInstrument.plugin : undefined;
  const pinKey = pin ? JSON.stringify(pin) : '';
  useEffect(() => {
    if (!pin) return;
    let cancelled = false;
    setWamSchema(undefined);
    api.get<{ plugins: Array<{ pin: PluginPin; descriptor: { name: string; parameters: PluginParameter[] } }> }>(`plugins/${encodeURIComponent(pin.id)}`)
      .then(({ plugins }) => {
        const installed = plugins.find((item) => item.pin.version === pin.version && item.pin.sha256 === pin.sha256);
        if (!installed) throw new Error('Pinned plugin is not installed.');
        const def: EngineDef = { kind: 'wam', title: installed.descriptor.name, graph: null, builtIn: false,
          params: installed.descriptor.parameters.map((param) => ({ path: param.id, type: 'number', min: param.min, max: param.max, default: param.default, unit: param.unit, doc: param.name })) };
        if (!cancelled) setWamSchema({ key: pinKey, def });
      }).catch((error: unknown) => { if (!cancelled) setWamSchema({ key: pinKey, error: error instanceof Error ? error.message : String(error) }); });
    return () => { cancelled = true; };
  }, [api, pinKey]);

  const engineDef: EngineDef | undefined = activeInstrument
    ? activeInstrument.engine === 'wam' ? (wamSchema?.key === pinKey ? wamSchema.def : undefined) : BUILT_IN_ENGINE_MAP.get(activeInstrument.engine) ?? customEngines[activeInstrument.engine]
    : undefined;

  const groupedParams = useMemo(() => {
    if (!activeInstrument) return [];
    const paramDefs = new Map<string, EngineParam>(
      (engineDef?.params ?? []).map((p) => [p.path, p]),
    );
    const orderedPaths =
      engineDef && engineDef.params.length > 0
        ? engineDef.params.map((p) => p.path)
        : Object.keys(activeInstrument.params ?? {});

    const groups = new Map<string, Array<{ path: string; def?: EngineParam; value: ParamValue }>>();
    for (const pPath of orderedPaths) {
      const def = paramDefs.get(pPath);
      const val =
        activeInstrument.params && Object.prototype.hasOwnProperty.call(activeInstrument.params, pPath)
          ? activeInstrument.params[pPath]
          : def?.default;
      if (val === undefined) continue;
      // Hide empty unused wavetable frames (3..8) unless populated
      if (pPath.startsWith('wave.frame.') && Array.isArray(val) && val.length === 0) continue;
      const prefix = groupPrefix(pPath);
      const list = groups.get(prefix) ?? [];
      list.push({ path: pPath, def, value: val });
      groups.set(prefix, list);
    }
    return [...groups.entries()];
  }, [activeInstrument, engineDef]);

  const variantFamily = useMemo(() => {
    if (!activeInstrument) return [];
    return collectVariantFamily(doc.instruments, activeInstrument.id);
  }, [doc.instruments, activeInstrument]);

  const handleAuditionVariant = useCallback(
    async (variant: Instrument) => {
      setAuditioningVariantId(variant.id);

      const transportEvent = new CustomEvent('aus:transport', {
        detail: { cmd: 'audition', instrumentId: variant.id, pitch: 60 },
        cancelable: true,
      });
      window.dispatchEvent(transportEvent);

      if (transportEvent.defaultPrevented) {
        return;
      }

      // Fallback: render one note via existing instrument play route and audition that buffer
      try {
        if (typeof fetch !== 'function') return;
        const url = api.url(
          `projects/${encodeURIComponent(slug)}/instruments/${encodeURIComponent(variant.id)}/play`,
        );
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ notes: 'C4:1' }),
        });
        if (!res.ok) return;
        const arrayBuf = await res.arrayBuffer();

        const AudioCtx =
          typeof window !== 'undefined'
            ? (window.AudioContext ??
                (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
            : undefined;
        if (!AudioCtx) return;

        if (!variantAudioCtxRef.current) {
          variantAudioCtxRef.current = new AudioCtx();
        }
        const ctx = variantAudioCtxRef.current;
        if (ctx.state === 'suspended') {
          await ctx.resume().catch(() => {});
        }
        const decoded = await ctx.decodeAudioData(arrayBuf.slice(0));
        try {
          variantSourceRef.current?.stop();
        } catch {
          // ignore
        }
        const src = ctx.createBufferSource();
        src.buffer = decoded;
        src.connect(ctx.destination);
        src.onended = () => {
          if (variantSourceRef.current === src) {
            variantSourceRef.current = null;
            setAuditioningVariantId((cur) => (cur === variant.id ? null : cur));
          }
        };
        variantSourceRef.current = src;
        src.start();
      } catch {
        // Non-fatal fallback failure in headless/stub environments
      }
    },
    [api, slug],
  );

  if (!activeInstrument) {
    return (
      <section
        aria-label="Instrument" data-agent-id="editor:instrument"
        style={{
          padding: 12,
          color: 'var(--ct-muted-fg)',
          background: 'var(--ct-bg)',
          fontSize: 13,
        }}
      >
        <h2 style={{ margin: '0 0 6px', fontSize: 14, color: 'var(--ct-fg)' }}>Instrument</h2>
        <p style={{ margin: 0 }}>No instruments in project yet.</p>
      </section>
    );
  }

  const isChanged = changedIds.has(activeInstrument.id);
  const sourceSample = activeInstrument.source?.sampleId
    ? doc.samples.find((s) => s.id === activeInstrument.source?.sampleId)
    : undefined;
  const sourceSlice =
    sourceSample && activeInstrument.source?.sliceId
      ? sourceSample.slices.find((sl) => sl.id === activeInstrument.source?.sliceId)
      : undefined;
  const activeEngineTitle = engineTitle(activeInstrument.engine, customEngines);
  const parentNames = (activeInstrument.lineage?.parents ?? []).map((pid) => itemName(doc, pid));

  const handleNoteDown = (midi: number) => {
    setActiveKey(midi);
    audition.noteOn(activeInstrument, midi, engineDef);
  };

  const handleNoteUp = (midi: number) => {
    setActiveKey((cur) => (cur === midi ? null : cur));
    audition.noteOff(midi);
  };

  const whiteCount = WHITE_KEYS.length;
  const blackWidthPct = (100 / whiteCount) * 0.62;

  return (
    <section
      data-agent-id="editor:instrument"
      aria-label={`${activeInstrument.name} (${activeEngineTitle})`}
      style={{
        display: 'flex',
        height: '100%',
        background: 'var(--ct-bg)',
        color: 'var(--ct-fg)',
        outline: isChanged ? '2px solid var(--ct-accent)' : undefined,
        overflow: 'hidden',
      }}
    >
      {/* Main instrument inspector column (instrument list lives in the left sidebar) */}
      <div
        style={{
          flex: 1,
          minWidth: 0,
          display: 'flex',
          flexDirection: 'column',
          gap: 12,
          padding: 12,
          overflowY: 'auto',
        }}
      >
        {/* Header: human name, engine meta, fit match summary, lineage summary (no inline IDs) */}
        <header
          data-agent-id={`instrument:${activeInstrument.id}`}
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'baseline',
            justifyContent: 'space-between',
            gap: 8,
            borderBottom: '1px solid var(--ct-border)',
            paddingBottom: 8,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
            <h2 style={{ margin: 0, fontSize: 15, fontWeight: 600, color: 'var(--ct-fg)' }}>
              {activeInstrument.name}
            </h2>
            <span style={{ fontSize: 12, color: 'var(--ct-muted-fg)' }}>{activeEngineTitle}</span>
            {activeInstrument.lineage && (
              <span style={{ fontSize: 12, color: 'var(--ct-muted-fg)' }}>
                · {LINEAGE_OP_LABELS[activeInstrument.lineage.op] ?? activeInstrument.lineage.op} of{' '}
                {parentNames.join(' + ')}
                {activeInstrument.lineage.generation !== undefined
                  ? ` · Gen ${activeInstrument.lineage.generation}`
                  : ''}
              </span>
            )}
          </div>

          {activeInstrument.source && (
            <div style={{ fontSize: 12, color: 'var(--ct-muted-fg)', display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
              {activeInstrument.source.fitError !== undefined && (
                <span
                  data-testid="instrument-fit"
                  style={{ display: 'inline-flex', alignItems: 'baseline', gap: 5 }}
                >
                  <span
                    data-testid="instrument-fit-label"
                    style={{ fontFamily: SANS_FONT, color: 'var(--ct-muted-fg)' }}
                  >
                    Fit
                  </span>
                  <span
                    data-testid="instrument-fit-value"
                    style={{
                      fontFamily: MONO_FONT,
                      fontVariantNumeric: 'tabular-nums',
                      color: 'var(--ct-fg)',
                    }}
                  >
                    {formatFitMatch(activeInstrument.source.fitError)}
                  </span>
                </span>
              )}
              {sourceSample && (
                <span style={{ fontFamily: SANS_FONT }}>
                  from {sourceSample.name}
                  {sourceSlice?.name ? ` · ${sourceSlice.name}` : ''}
                </span>
              )}
            </div>
          )}
        </header>

        {/* Owner variant row: lane-neutral chips, audition on click */}
        {variantFamily.length > 0 && (
          <section aria-label="Variants" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <h3 style={{ margin: 0, fontSize: 11, fontWeight: 600, color: 'var(--ct-muted-fg)' }}>
              Variants ({variantFamily.length})
            </h3>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {variantFamily.map((variant) => {
                const isAuditioning = auditioningVariantId === variant.id;
                const opLabel = variant.lineage?.op
                  ? (LINEAGE_OP_LABELS[variant.lineage.op] ?? variant.lineage.op)
                  : 'Variant';
                const genLabel =
                  variant.lineage?.generation !== undefined ? `Gen ${variant.lineage.generation}` : '';
                return (
                  <div
                    key={variant.id}
                    data-agent-id={`variant:${variant.id}`}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                      padding: '2px 4px',
                      borderRadius: 6,
                      border: isAuditioning ? '1px solid var(--ct-accent)' : '1px solid var(--ct-border)',
                      background: isAuditioning ? 'var(--ct-bg-selected)' : 'var(--ct-surface)',
                    }}
                  >
                    <button
                      type="button"
                      aria-label={`Audition ${variant.name}`}
                      aria-pressed={isAuditioning}
                      onClick={() => void handleAuditionVariant(variant)}
                      className="rounded px-1.5 py-0.5 transition-colors hover:bg-[var(--ct-bg-hover)]"
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                        fontSize: 12,
                        border: 'none',
                        background: 'transparent',
                        color: 'var(--ct-fg)',
                        cursor: 'pointer',
                      }}
                    >
                      <span style={{ fontWeight: 500 }}>{variant.name}</span>
                      <span style={{ fontSize: 11, color: 'var(--ct-muted-fg)' }}>
                        {opLabel}
                        {genLabel ? ` · ${genLabel}` : ''}
                      </span>
                    </button>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* Real mini piano C3–C5 (black keys overlaid, accent pressed state) */}
        <section
          aria-label="Audition keyboard"
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 5,
            ...(variantFamily.length > 0
              ? { borderTop: '1px solid var(--ct-border)', paddingTop: 10 }
              : {}),
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', maxWidth: 560 }}>
            <h3 style={{ margin: 0, fontSize: 11, fontWeight: 600, color: 'var(--ct-muted-fg)' }}>
              Audition piano
            </h3>
            <span style={{ fontSize: 11, fontFamily: MONO_FONT, color: 'var(--ct-muted-fg)' }}>
              C3–C5
            </span>
          </div>
          {activeInstrument.engine === 'wam' && !pin && <p role="alert">WAM instrument is missing its plugin pin.</p>}
          {activeInstrument.engine === 'wam' && wamSchema?.key === pinKey && wamSchema.error && <p role="alert">Plugin descriptor unavailable: {wamSchema.error}</p>}
          {activeInstrument.engine === 'wam' && audition.wamStatus && <p role="status" style={{ margin: 0, fontSize: 11 }}>{audition.wamStatus}</p>}
          <div
            style={{
              position: 'relative',
              display: 'flex',
              width: '100%',
              maxWidth: 560,
              height: 68,
              borderRadius: 6,
              border: '1px solid var(--ct-border)',
              overflow: 'hidden',
              background: 'var(--ct-surface)',
              userSelect: 'none',
            }}
          >
            {WHITE_KEYS.map((k, idx) => {
              const pressed = activeKey === k.midi;
              const showLabel = k.name === 'C3' || k.name === 'C4' || k.name === 'C5';
              return (
                <button
                  key={k.midi}
                  type="button"
                  aria-label={`Play ${k.name}`}
                  aria-pressed={pressed}
                  onPointerDown={() => handleNoteDown(k.midi)}
                  onPointerUp={() => handleNoteUp(k.midi)}
                  onPointerLeave={() => {
                    if (activeKey === k.midi) handleNoteUp(k.midi);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      handleNoteDown(k.midi);
                    }
                  }}
                  onKeyUp={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      handleNoteUp(k.midi);
                    }
                  }}
                  style={{
                    flex: 1,
                    height: '100%',
                    padding: '0 0 4px',
                    display: 'flex',
                    alignItems: 'flex-end',
                    justifyContent: 'center',
                    fontSize: 10,
                    fontFamily: MONO_FONT,
                    border: 'none',
                    borderRight: idx < whiteCount - 1 ? '1px solid var(--ct-border)' : 'none',
                    background: pressed
                      ? 'var(--ct-accent)'
                      : 'light-dark(var(--ct-surface), color-mix(in srgb, var(--ct-fg) 16%, var(--ct-surface)))',
                    color: pressed ? 'var(--ct-on-accent)' : 'var(--ct-muted-fg)',
                    cursor: 'pointer',
                  }}
                >
                  {showLabel ? k.name : ''}
                </button>
              );
            })}

            {BLACK_KEYS.map((k) => {
              const pressed = activeKey === k.midi;
              const leftPct = ((k.whiteIndex + 1) / whiteCount) * 100 - blackWidthPct / 2;
              return (
                <button
                  key={k.midi}
                  type="button"
                  aria-label={`Play ${k.name}`}
                  aria-pressed={pressed}
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    handleNoteDown(k.midi);
                  }}
                  onPointerUp={(e) => {
                    e.stopPropagation();
                    handleNoteUp(k.midi);
                  }}
                  onPointerLeave={() => {
                    if (activeKey === k.midi) handleNoteUp(k.midi);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      handleNoteDown(k.midi);
                    }
                  }}
                  onKeyUp={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      handleNoteUp(k.midi);
                    }
                  }}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: `${leftPct}%`,
                    width: `${blackWidthPct}%`,
                    height: '60%',
                    zIndex: 2,
                    padding: 0,
                    border: '1px solid var(--ct-border)',
                    borderTop: 'none',
                    borderRadius: '0 0 3px 3px',
                    background: pressed
                      ? 'var(--ct-accent)'
                      : 'light-dark(color-mix(in srgb, var(--ct-fg) 88%, var(--ct-bg)), color-mix(in srgb, var(--ct-bg) 92%, black))',
                    color: pressed ? 'var(--ct-on-accent)' : 'var(--ct-muted-fg)',
                    cursor: 'pointer',
                  }}
                />
              );
            })}
          </div>
        </section>

        {/* Read-only flat hairline parameter sections with manifest labels and formatted key/value rows */}
        <div
          data-testid="instrument-param-sections"
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))',
            gap: '14px 28px',
          }}
        >
          {groupedParams.map(([prefix, items]) => (
            <section
              key={prefix}
              aria-label={`${groupLabel(prefix)} parameters`}
              data-section-style="flat"
              style={{
                background: 'transparent',
                borderTop: '1px solid var(--ct-border)',
                borderRight: 'none',
                borderBottom: 'none',
                borderLeft: 'none',
                borderRadius: 0,
                padding: '10px 0 0',
              }}
            >
              <h3
                style={{
                  margin: '0 0 6px',
                  fontSize: 11,
                  fontWeight: 600,
                  color: 'var(--ct-muted-fg)',
                }}
              >
                {groupLabel(prefix)}
              </h3>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                <tbody>
                  {items.map(({ path: pPath, def, value }, itemIdx) => {
                    const rowId = `${activeInstrument.id}:${pPath}`;
                    const label = paramLabel(pPath);
                    const displayVal = formatOwnerValue(def, value, doc);
                    const isEnv = def?.type === 'envelope' && isEnvLike(value);
                    const isAdditivePartials = pPath === 'partials' && Array.isArray(value);
                    return (
                      <tr
                        key={pPath}
                        data-agent-id={rowId}
                        aria-label={`${label}: ${displayVal}`}
                        onClick={() => setSelection({ kind: 'item', targetId: rowId })}
                        className="transition-colors hover:bg-[var(--ct-bg-hover)]"
                        style={{
                          borderTop:
                            itemIdx > 0
                              ? '1px solid var(--ct-border-subtle, var(--ct-border))'
                              : 'none',
                          cursor: 'pointer',
                        }}
                      >
                        <th
                          scope="row"
                          style={{
                            textAlign: 'left',
                            fontWeight: 500,
                            padding: '5px 8px 5px 0',
                            color: 'var(--ct-muted-fg)',
                            verticalAlign: 'top',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {label}
                        </th>
                        <td
                          style={{
                            padding: '5px 0',
                            color: 'var(--ct-fg)',
                            wordBreak: 'break-word',
                          }}
                        >
                          {isEnv ? (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                              <EnvelopeMiniGraph env={value} label={label} />
                              <div
                                style={{
                                  display: 'grid',
                                  gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
                                  gap: '2px 10px',
                                  fontSize: 11,
                                }}
                              >
                                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
                                  <span style={{ color: 'var(--ct-muted-fg)' }}>Attack</span>
                                  <span style={{ fontFamily: MONO_FONT }}>
                                    {formatSeconds(value.a, { ms: true })}
                                  </span>
                                </div>
                                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
                                  <span style={{ color: 'var(--ct-muted-fg)' }}>Decay</span>
                                  <span style={{ fontFamily: MONO_FONT }}>
                                    {formatSeconds(value.d, { ms: true })}
                                  </span>
                                </div>
                                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
                                  <span style={{ color: 'var(--ct-muted-fg)' }}>Sustain</span>
                                  <span style={{ fontFamily: MONO_FONT }}>{formatSustain(value.s)}</span>
                                </div>
                                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
                                  <span style={{ color: 'var(--ct-muted-fg)' }}>Release</span>
                                  <span style={{ fontFamily: MONO_FONT }}>
                                    {formatSeconds(value.r, { ms: true })}
                                  </span>
                                </div>
                              </div>
                              <div style={{ fontSize: 11, color: 'var(--ct-muted-fg)' }}>
                                Curve · {value.curve === 'lin' ? 'Linear' : 'Exponential'}
                              </div>
                            </div>
                          ) : (
                            <>
                              <div
                                style={{
                                  fontFamily:
                                    def?.type === 'enum' || def?.type === 'ref' || def?.type === 'map'
                                      ? undefined
                                      : MONO_FONT,
                                }}
                              >
                                {displayVal}
                              </div>
                              {isAdditivePartials && (
                                <PartialBars
                                  partials={value as Array<[number, number] | [number, number, number]>}
                                />
                              )}
                            </>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </section>
          ))}
        </div>

        {/* Collapsed IDs & technical details with Copy */}
        <details
          style={{
            borderTop: '1px solid var(--ct-border)',
            paddingTop: 8,
            fontSize: 12,
          }}
        >
          <summary
            style={{
              cursor: 'pointer',
              color: 'var(--ct-muted-fg)',
              fontSize: 11,
              fontWeight: 600,
              userSelect: 'none',
            }}
          >
            IDs
          </summary>
          <div style={{ paddingTop: 6, maxWidth: 420 }}>
            <CopyIdRow label="Instrument ID" value={activeInstrument.id} />
            <CopyIdRow label="Engine" value={activeInstrument.engine} />
            <CopyIdRow label="Version" value={`v${activeInstrument.version}`} />
            {activeInstrument.source?.sampleId && (
              <CopyIdRow
                label="Source sample"
                value={
                  activeInstrument.source.sliceId
                    ? `${activeInstrument.source.sampleId}:${activeInstrument.source.sliceId}`
                    : activeInstrument.source.sampleId
                }
              />
            )}
            {activeInstrument.source?.analysisId && (
              <CopyIdRow label="Analysis ID" value={activeInstrument.source.analysisId} />
            )}
            {activeInstrument.source?.fitError !== undefined && (
              <CopyIdRow label="Fit error" value={activeInstrument.source.fitError.toFixed(4)} />
            )}
            {activeInstrument.lineage && (
              <CopyIdRow
                label="Lineage"
                value={`${activeInstrument.lineage.op} of ${activeInstrument.lineage.parents.join(' + ')} seed=${activeInstrument.lineage.seed}${
                  activeInstrument.lineage.amount !== undefined
                    ? ` amount=${activeInstrument.lineage.amount.toFixed(2)}`
                    : ''
                }${activeInstrument.lineage.generation !== undefined ? ` gen=${activeInstrument.lineage.generation}` : ''}`}
              />
            )}
          </div>
        </details>
      </div>
    </section>
  );
}

const uiModule: UiModule = {
  panels: [
    {
      id: 'instrument',
      title: 'Instrument',
      region: 'centre-bottom',
      order: 20,
      component: InstrumentPanel,
    },
  ],
};

export default uiModule;
