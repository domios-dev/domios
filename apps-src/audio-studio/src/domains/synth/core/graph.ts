import type { EngineDef, Instrument, NoteEvent, ParamValue, Pcm, Voice } from '../../../shared/contract';
import {
  type BasicWave,
  type BlockInput,
  type DspBlock,
  EnvAdsrBlock,
  FilterSvfBlock,
  type FilterType,
  FmOperatorBlock,
  type FmOpConfig,
  type HarmonicTuple,
  KNOWN_BLOCK_TYPE_SET,
  LfoBlock,
  type LfoTarget,
  type LoopMode,
  MixBlock,
  NoiseBlock,
  type NoiseColor,
  normalizeEnvSpec,
  OscAdditiveBlock,
  OscBasicBlock,
  OscWavetableBlock,
  type PartialTuple,
  SamplerBlock,
  type SamplerKeyEntry,
  VcaBlock,
  type VoiceCarrierMode,
  VoiceFormantBlock,
} from './blocks';
import { BLOCK_SIZE } from './dsp-math';

export interface GraphNodeDef {
  id: string;
  type: string;
  params?: Record<string, unknown>;
  inputs?: Record<string, string | string[]>;
}

export interface EngineGraphDef {
  nodes: GraphNodeDef[];
  output: string;
  doneWhen?: string[];
  doneWhenMode?: 'all' | 'any';
}

interface CompiledNode {
  id: string;
  type: string;
  block: DspBlock;
  inputSpecs: Array<{
    port: string;
    refs: Array<{ nodeIndex: number; subPort?: string }>;
    isArray: boolean;
  }>;
}

function deepEqualParam(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqualParam(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a as Record<string, unknown>);
    const kb = Object.keys(b as Record<string, unknown>);
    if (ka.length !== kb.length) return false;
    for (const k of ka) {
      if (!deepEqualParam((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function topoSortNodes(nodes: GraphNodeDef[]): GraphNodeDef[] {
  const byId = new Map<string, GraphNodeDef>();
  const indexById = new Map<string, number>();
  for (let i = 0; i < nodes.length; i++) {
    byId.set(nodes[i].id, nodes[i]);
    indexById.set(nodes[i].id, i);
  }

  const inDeg = new Int32Array(nodes.length);
  const dependents: number[][] = Array.from({ length: nodes.length }, () => []);

  for (let i = 0; i < nodes.length; i++) {
    const inp = nodes[i].inputs;
    if (!inp) continue;
    const seen = new Set<number>();
    for (const refVal of Object.values(inp)) {
      const list = Array.isArray(refVal) ? refVal : [refVal];
      for (const ref of list) {
        const targetId = ref.split(':')[0];
        const depIdx = indexById.get(targetId);
        if (depIdx !== undefined && depIdx !== i && !seen.has(depIdx)) {
          seen.add(depIdx);
          dependents[depIdx].push(i);
          inDeg[i]++;
        }
      }
    }
  }

  const queue: number[] = [];
  for (let i = 0; i < nodes.length; i++) {
    if (inDeg[i] === 0) queue.push(i);
  }

  const sorted: GraphNodeDef[] = [];
  while (queue.length > 0) {
    const u = queue.shift()!;
    sorted.push(nodes[u]);
    for (const v of dependents[u]) {
      inDeg[v]--;
      if (inDeg[v] === 0) queue.push(v);
    }
  }

  // Fallback for any remaining nodes
  if (sorted.length < nodes.length) {
    for (const n of nodes) {
      if (!sorted.includes(n)) sorted.push(n);
    }
  }
  return sorted;
}

class GraphVoice implements Voice {
  private readonly nodes: CompiledNode[];
  private readonly outputIndex: number;
  private readonly doneIndices: number[];
  private readonly doneMode: 'all' | 'any';
  private readonly kitSamplerIndex: number;
  private readonly inputsScratch: Record<string, BlockInput | BlockInput[]> = {};

  private isFinished = false;
  private readonly pitchModBuffer = new Float64Array(BLOCK_SIZE);
  private readonly kitPitchBuffer = new Float64Array(BLOCK_SIZE);
  private readonly pitchOffsetBuffer = new Float64Array(BLOCK_SIZE);
  private currentPitch: number;
  private targetPitch: number;
  private pitchStep = 0;
  private pitchFrames = 0;
  private externalPitchOffset = 0;
  private readonly initialPitch: number;
  private readonly sampleRate: number;

  get pitch(): number { return this.currentPitch; }
  setPitchOffset(semitones: number): void {
    this.externalPitchOffset = Number.isFinite(semitones) ? Math.max(-96, Math.min(96, semitones)) : 0;
  }
  setPitch(target: number, glideSec: number, from = this.currentPitch): void {
    this.currentPitch = from;
    this.targetPitch = target;
    this.pitchFrames = Math.max(0, Math.round(glideSec * this.sampleRate));
    this.pitchStep = this.pitchFrames ? (target - from) / this.pitchFrames : 0;
    if (!this.pitchFrames) this.currentPitch = target;
  }

  constructor(
    nodes: CompiledNode[],
    outputIndex: number,
    doneIndices: number[],
    doneMode: 'all' | 'any',
    kitSamplerIndex: number,
    pitch: number,
    sampleRate: number,
  ) {
    this.initialPitch = this.currentPitch = this.targetPitch = pitch;
    this.sampleRate = sampleRate;
    this.nodes = nodes;
    this.outputIndex = outputIndex;
    this.doneIndices = doneIndices;
    this.doneMode = doneMode;
    this.kitSamplerIndex = kitSamplerIndex;
    this.checkFinished();
  }

  get finished(): boolean {
    return this.isFinished;
  }

  noteOff(): void {
    for (let i = 0; i < this.nodes.length; i++) {
      this.nodes[i].block.noteOff();
    }
    this.checkFinished();
  }

  private checkFinished(): void {
    if (this.isFinished) return;
    if (this.kitSamplerIndex >= 0) {
      if (this.nodes[this.kitSamplerIndex].block.finished) {
        this.isFinished = true;
      }
      return;
    }
    if (this.doneIndices.length === 0) return;
    if (this.doneMode === 'any') {
      for (let i = 0; i < this.doneIndices.length; i++) {
        if (this.nodes[this.doneIndices[i]].block.finished) {
          this.isFinished = true;
          return;
        }
      }
    } else {
      for (let i = 0; i < this.doneIndices.length; i++) {
        if (!this.nodes[this.doneIndices[i]].block.finished) {
          return;
        }
      }
      this.isFinished = true;
    }
  }

  render(outL: Float32Array, outR: Float32Array, offset: number, frames: number): void {
    if (this.isFinished || frames <= 0 || this.outputIndex < 0) return;

    let pos = 0;
    while (pos < frames && !this.isFinished) {
      const chunk = Math.min(BLOCK_SIZE, frames - pos);
      const nodes = this.nodes;
      const pitchActive = this.pitchFrames > 0 || this.currentPitch !== this.initialPitch || this.externalPitchOffset !== 0;
      if (pitchActive) {
        for (let i = 0; i < chunk; i++) {
          this.pitchOffsetBuffer[i] = this.currentPitch - this.initialPitch + this.externalPitchOffset;
          if (this.pitchFrames > 0) {
            this.currentPitch += this.pitchStep;
            if (--this.pitchFrames === 0) this.currentPitch = this.targetPitch;
          }
        }
      }

      for (let ni = 0; ni < nodes.length; ni++) {
        const node = nodes[ni];
        const scratch = this.inputsScratch;
        // Clear previous keys
        for (const k in scratch) {
          delete scratch[k];
        }

        const specs = node.inputSpecs;
        for (let si = 0; si < specs.length; si++) {
          const spec = specs[si];
          if (spec.isArray) {
            const arr: BlockInput[] = [];
            for (let ri = 0; ri < spec.refs.length; ri++) {
              const ref = spec.refs[ri];
              const srcBlock = nodes[ref.nodeIndex].block;
              if (ref.subPort && srcBlock.ports && srcBlock.ports[ref.subPort]) {
                arr.push({ L: srcBlock.ports[ref.subPort], R: null });
              } else {
                arr.push({ L: srcBlock.outL, R: srcBlock.outR });
              }
            }
            scratch[spec.port] = arr;
          } else if (spec.refs.length > 0) {
            const ref = spec.refs[0];
            const srcBlock = nodes[ref.nodeIndex].block;
            if (ref.subPort && srcBlock.ports && srcBlock.ports[ref.subPort]) {
              scratch[spec.port] = { L: srcBlock.ports[ref.subPort], R: null };
            } else {
              scratch[spec.port] = { L: srcBlock.outL, R: srcBlock.outR };
            }
          }
        }

        if (pitchActive) {
          if (node.type === 'filter.svf') {
            scratch.keyPitch = { L: this.pitchOffsetBuffer, R: null };
          } else if (node.type === 'osc.basic' || node.type === 'osc.additive' || node.type === 'osc.wavetable' || node.type === 'fm.operator' || node.type === 'sampler' || node.type === 'voice.formant') {
            const existing = (scratch.pitchMod as BlockInput | undefined)?.L;
            for (let i = 0; i < chunk; i++) this.pitchModBuffer[i] = (existing?.[i] ?? 0) + this.pitchOffsetBuffer[i] / 2;
            scratch.pitchMod = { L: this.pitchModBuffer, R: null };
            if (node.type === 'sampler' && this.externalPitchOffset !== 0) {
              this.kitPitchBuffer.fill(this.externalPitchOffset / 2, 0, chunk);
              scratch.kitPitch = { L: this.kitPitchBuffer, R: null };
            }
          }
        }
        node.block.process(chunk, scratch);
      }

      const outBlock = nodes[this.outputIndex].block;
      const srcL = outBlock.outL;
      const srcR = outBlock.outR ?? srcL;
      const base = offset + pos;
      for (let i = 0; i < chunk; i++) {
        outL[base + i] += srcL[i];
        outR[base + i] += srcR[i];
      }

      pos += chunk;
      this.checkFinished();
    }
  }
}

/**
 * Instantiate a deterministic Voice from an EngineDef graph and Instrument params.
 * Never evaluates agent-supplied code — only instantiates known DSP blocks.
 */
export function createVoiceFromGraph(
  engine: EngineDef,
  instrument: Instrument,
  note: NoteEvent,
  sampleRate: number,
  pcm: (sampleId: string) => Pcm | undefined,
): Voice {
  const graph = engine.graph as EngineGraphDef;
  if (!graph || !Array.isArray(graph.nodes)) {
    throw new Error(`Engine "${engine.kind}" has an invalid graph definition.`);
  }

  // Build default param map from engine schema
  const defaultMap = new Map<string, ParamValue>();
  const declaredPaths = new Set<string>();
  for (const p of engine.params) {
    declaredPaths.add(p.path);
    defaultMap.set(p.path, p.default);
  }

  const getParam = (path: string): unknown => {
    if (instrument.params && Object.prototype.hasOwnProperty.call(instrument.params, path)) {
      return instrument.params[path];
    }
    return defaultMap.get(path);
  };

  const resolveBinding = (binding: unknown, fallback?: unknown): unknown => {
    if (binding === undefined) return fallback;
    if (binding !== null && typeof binding === 'object' && !Array.isArray(binding)) {
      const obj = binding as Record<string, unknown>;
      if ('const' in obj) return obj.const;
      return binding;
    }
    if (typeof binding === 'string') {
      if (declaredPaths.has(binding) || (instrument.params && binding in instrument.params)) {
        const v = getParam(binding);
        return v !== undefined ? v : fallback;
      }
      return binding;
    }
    return binding;
  };

  const numBinding = (binding: unknown, fallback: number): number => {
    const v = resolveBinding(binding, fallback);
    return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  };

  const strBinding = (binding: unknown, fallback: string): string => {
    const v = resolveBinding(binding, fallback);
    return typeof v === 'string' ? v : fallback;
  };

  const tuneCents = numBinding('pitch.tune', 0);
  const sortedDefs = topoSortNodes(graph.nodes);

  // First pass: instantiate all blocks in topological order so we know if any sampler is in kit mode
  const blocks: DspBlock[] = [];
  const indexById = new Map<string, number>();
  let kitSamplerIndex = -1;

  const isDefaultAmpEnv = (): boolean => {
    const cur = getParam('amp.env');
    const def = defaultMap.get('amp.env');
    if (cur === undefined) return true;
    return deepEqualParam(cur, def);
  };

  for (let i = 0; i < sortedDefs.length; i++) {
    const def = sortedDefs[i];
    if (!KNOWN_BLOCK_TYPE_SET.has(def.type)) {
      throw new Error(`unknown_block: block type "${def.type}" is not in the fixed DSP library.`);
    }
    const p = def.params ?? {};
    let block: DspBlock;

    switch (def.type) {
      case 'env.adsr': {
        const envVal = resolveBinding(p.env, { a: 0.005, d: 0.2, s: 0.7, r: 0.3, curve: 'exp' });
        block = new EnvAdsrBlock(normalizeEnvSpec(envVal), sampleRate);
        break;
      }
      case 'lfo': {
        const target = strBinding(p.target, 'off') as LfoTarget;
        const rate = numBinding(p.rate, 5);
        const depth = numBinding(p.depth, 0);
        block = new LfoBlock(target, rate, depth, sampleRate);
        break;
      }
      case 'osc.basic': {
        const wave = strBinding(p.wave, 'sine') as BasicWave;
        const level = numBinding(p.level, 1);
        const octave = numBinding(p.octave, 0);
        const detune = numBinding(p.detune, 0);
        const tune = p.tune !== undefined ? numBinding(p.tune, tuneCents) : tuneCents;
        const pw = numBinding(p.pw, 0.5);
        const unisonVoices = numBinding(p.unisonVoices, 1);
        const unisonDetune = numBinding(p.unisonDetune, 0);
        const unisonSpread = numBinding(p.unisonSpread, 0);
        const unisonBlend = numBinding(p.unisonBlend, 0);
        const drift = numBinding(p.drift, 0);
        const pitchEnvAmount = numBinding(p.pitchEnvAmount, 0);
        const ratio = numBinding(p.ratio, 1);
        const syncEnabled = resolveBinding(p.sync, false) === true;
        const syncEnv = numBinding(p.syncEnv, 0);
        block = new OscBasicBlock(wave, level, note.pitch, octave, detune, tune, pw, sampleRate, unisonVoices, unisonDetune, unisonSpread, note.seed, drift, pitchEnvAmount, ratio, syncEnabled, syncEnv, unisonBlend);
        break;
      }
      case 'osc.additive': {
        const partialsRaw = resolveBinding(p.partials, [[1, 1]]);
        const partials = Array.isArray(partialsRaw) ? (partialsRaw as PartialTuple[]) : [[1, 1] as PartialTuple];
        const phaseMode = strBinding(p.phase, 'zero') === 'seeded' ? 'seeded' : 'zero';
        const tune = p.tune !== undefined ? numBinding(p.tune, tuneCents) : tuneCents;
        block = new OscAdditiveBlock(partials, phaseMode, note.pitch, tune, note.seed, sampleRate);
        break;
      }
      case 'osc.wavetable': {
        const frameBindings = Array.isArray(p.frames)
          ? p.frames
          : ['wave.frame.1', 'wave.frame.2', 'wave.frame.3', 'wave.frame.4', 'wave.frame.5', 'wave.frame.6', 'wave.frame.7', 'wave.frame.8'];
        const framesList: HarmonicTuple[][] = [];
        for (const fb of frameBindings) {
          const val = resolveBinding(fb, []);
          if (Array.isArray(val) && val.length > 0) {
            framesList.push(val as HarmonicTuple[]);
          }
        }
        const scan = resolveBinding(p.scan, 'start=0 end=1 time=1s');
        const tune = p.tune !== undefined ? numBinding(p.tune, tuneCents) : tuneCents;
        block = new OscWavetableBlock(framesList, scan, note.pitch, tune, sampleRate);
        break;
      }
      case 'fm.operator': {
        const tune = p.tune !== undefined ? numBinding(p.tune, tuneCents) : tuneCents;
        if (Array.isArray(p.operators)) {
          const algorithm = strBinding(p.algorithm, '2>1');
          const opConfigs: FmOpConfig[] = [];
          for (const opSpec of p.operators as Array<Record<string, unknown>>) {
            opConfigs.push({
              ratio: numBinding(opSpec.ratio, 1),
              level: numBinding(opSpec.level, 0),
              env: normalizeEnvSpec(resolveBinding(opSpec.env, { a: 0.005, d: 0.3, s: 0.5, r: 0.3, curve: 'exp' })),
              feedback: numBinding(opSpec.feedback, 0),
            });
          }
          block = new FmOperatorBlock(opConfigs, algorithm, note.pitch, tune, sampleRate);
        } else {
          // Single-operator mode for custom agent graphs
          const opConfig: FmOpConfig = {
            ratio: numBinding(p.ratio, 1),
            level: numBinding(p.level, 1),
            env: normalizeEnvSpec(resolveBinding(p.env, { a: 0, d: 0, s: 1, r: 0, curve: 'lin' })),
            feedback: numBinding(p.feedback, 0),
          };
          block = new FmOperatorBlock([opConfig], '', note.pitch, tune, sampleRate);
        }
        break;
      }
      case 'noise': {
        const level = numBinding(p.level, 0);
        const color = strBinding(p.color, 'white') as NoiseColor;
        const bandRaw = resolveBinding(p.band, { lo: 20, hi: 20000 }) as { lo?: number; hi?: number } | undefined;
        const lo = typeof bandRaw?.lo === 'number' ? bandRaw.lo : 20;
        const hi = typeof bandRaw?.hi === 'number' ? bandRaw.hi : 20000;
        block = new NoiseBlock(level, color, lo, hi, note.seed, sampleRate);
        break;
      }
      case 'filter.svf': {
        const mode = strBinding(p.type, 'off') as FilterType;
        const cutoff = numBinding(p.cutoff, 20000);
        const q = numBinding(p.q, 0.7);
        const envAmount = numBinding(p.envAmount, 0);
        const keytrack = numBinding(p.keytrack, 0);
        const drive = numBinding(p.drive, 0);
        block = new FilterSvfBlock(mode, cutoff, q, envAmount, keytrack, note.pitch, sampleRate, drive, numBinding('drift', 0), note.seed);
        break;
      }
      case 'vca': {
        const gainDb = numBinding(p.gain, -6);
        const velSens = numBinding(p.velocity, 0.8);
        const bypassEnv = kitSamplerIndex >= 0 && isDefaultAmpEnv();
        block = new VcaBlock(gainDb, velSens, note.velocity, bypassEnv);
        break;
      }
      case 'sampler': {
        const sampleId = strBinding(p.sample, '');
        const rootParam = resolveBinding(p.root, 60);
        const range = resolveBinding(p.range, undefined) as { lo: number; hi: number } | undefined;
        const loopMode = strBinding(p.loop, 'off') as LoopMode;
        const loopRange = resolveBinding(p.loopRange, undefined) as { lo: number; hi: number } | undefined;
        const keyMap = resolveBinding(p.map, undefined) as Record<string, SamplerKeyEntry> | undefined;
        const tune = p.tune !== undefined ? numBinding(p.tune, tuneCents) : tuneCents;
        const smpBlock = new SamplerBlock(
          sampleId,
          rootParam,
          range,
          loopMode,
          loopRange,
          keyMap,
          note.pitch,
          tune,
          sampleRate,
          pcm,
        );
        if (smpBlock.kitBypassDefaultEnv && isDefaultAmpEnv()) {
          kitSamplerIndex = i;
        }
        block = smpBlock;
        break;
      }
      case 'mix': {
        const gains: number[] = [];
        if (Array.isArray(p.gains)) {
          for (const g of p.gains) {
            gains.push(numBinding(g, 1));
          }
        }
        block = new MixBlock(gains);
        break;
      }
      case 'voice.formant': {
        const carrierRaw = strBinding(p.carrier, 'blend');
        const carrier: VoiceCarrierMode =
          carrierRaw === 'saw' || carrierRaw === 'pulse' || carrierRaw === 'blend' ? carrierRaw : 'blend';
        const formantShift = numBinding(p.formantShift, 0);
        const buzz = numBinding(p.buzz, 0.75);
        const talkbox = numBinding(p.talkbox, 0.85);
        const glideMs = numBinding(p.glideMs, 28);
        const consonant = numBinding(p.consonant, 0.45);
        const vibrato = numBinding(p.vibrato, 0.15);
        const tune = p.tune !== undefined ? numBinding(p.tune, tuneCents) : tuneCents;
        block = new VoiceFormantBlock({
          carrier,
          formantShift,
          buzz,
          talkbox,
          glideMs,
          consonant,
          vibrato,
          pitch: note.pitch,
          tuneCents: tune,
          seed: note.seed,
          sampleRate,
          lyric: note.lyric,
          prevLyric: note.prevLyric,
          durSec: note.durSec,
        });
        break;
      }
      default:
        throw new Error(`unknown_block: block type "${def.type}" is not supported.`);
    }

    blocks.push(block);
    indexById.set(def.id, i);
  }

  // Second pass: compile input index lookups
  const compiledNodes: CompiledNode[] = sortedDefs.map((def, i) => {
    const inputSpecs: CompiledNode['inputSpecs'] = [];
    if (def.inputs) {
      for (const [port, rawRef] of Object.entries(def.inputs)) {
        const isArray = Array.isArray(rawRef);
        const list = isArray ? rawRef : [rawRef];
        const refs: Array<{ nodeIndex: number; subPort?: string }> = [];
        for (const r of list) {
          const [targetId, subPort] = r.split(':');
          const nodeIndex = indexById.get(targetId);
          if (nodeIndex !== undefined) {
            refs.push({ nodeIndex, subPort });
          }
        }
        inputSpecs.push({ port, refs, isArray });
      }
    }
    return { id: def.id, type: def.type, block: blocks[i], inputSpecs };
  });

  const outputIndex = indexById.get(graph.output) ?? compiledNodes.length - 1;
  const doneIndices: number[] = [];
  if (Array.isArray(graph.doneWhen)) {
    for (const id of graph.doneWhen) {
      const idx = indexById.get(id);
      if (idx !== undefined) doneIndices.push(idx);
    }
  } else {
    // Default: wait for all env.adsr nodes if doneWhen omitted
    for (let i = 0; i < compiledNodes.length; i++) {
      if (compiledNodes[i].type === 'env.adsr') {
        doneIndices.push(i);
      }
    }
  }

  const doneMode = graph.doneWhenMode ?? 'all';
  return new GraphVoice(compiledNodes, outputIndex, doneIndices, doneMode, kitSamplerIndex, note.pitch, sampleRate);
}
