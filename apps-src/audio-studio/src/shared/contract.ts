import type { Hono } from 'hono';
import type { ZodType } from 'zod';

// ---------- ids ----------
export const ID_PREFIXES = ['smp', 'slc', 'ins', 'pat', 'n', 'lane', 'clip', 'sec', 'cmt', 'ask', 'ana'] as const;
export type IdPrefix = (typeof ID_PREFIXES)[number];

// ---------- document ----------
export interface ProjectDoc {
  schema: 'aus.project/1';
  slug: string;
  title: string;
  revision: number;
  sampleRate: number;
  tempo: { bpm: number; sig: [number, number] };
  bars: number;
  nextId: Partial<Record<IdPrefix, number>>;
  samples: Sample[];
  instruments: Instrument[];
  patterns: Pattern[];
  sections: Section[];
  lanes: Lane[];
  clips: Clip[];
  /** Master bus (TEXT-FORMATS §7, A16). Absent = no master processing. */
  master?: MasterBus;
  buses?: AuxBuses;
  /** Parameter automation curves (TEXT-FORMATS §7, A20). Absent = no automation. */
  automation?: AutomationLane[];
}
export type ProjectWithAsks = ProjectDoc & { asks: Ask[] };
export interface MasterBus {
  gainDb?: number;
  eq?: { lowDb: number; midDb: number; highDb: number };
  glue?: { thresholdDb: number; ratio: number };
  pump?: { source: string; depth: number; attackMs: number; releaseMs: number };
  punch?: { attack: number; sustain: number };
  parallel?: { thresholdDb: number; ratio: number; mix: number };
  mb?: { lowHz: number; highHz: number; low: MasterBand; mid: MasterBand; high: MasterBand };
  clip?: { ceilingDb: number; knee: number };
  limit?: { ceilingDb: number };
  targetLufs?: number;
  width?: number;
  tape?: number;
  noiseDb?: number;
}

export interface MasterBand { thresholdDb: number; ratio: number; attackMs: number; releaseMs: number }

export interface SendBuses { reverb?: number; delay?: number }
export interface Ducking { sourceLaneId: string; depth: number; releaseMs: number }
export interface ReverbBus { type: 'room' | 'plate' | 'hall'; decay: number; predelayMs: number; damp: number; hpfHz: number; mixGainDb: number; size: number }
export interface DelayBus { division: string; feedback: number; toneHz: number; pingpong: boolean }
export interface AuxBuses { reverb?: ReverbBus; delay?: DelayBus }

export type DriveMode = 'tanh' | 'hard' | 'fold' | 'crush';
export interface LaneDrive {
  mode: DriveMode;
  /** Drive amount in [0, 1]. For `crush`, maps linearly to 16..4 bits. */
  amount: number;
  /** Optional post-drive tone LPF cutoff in Hz (200..20000). */
  toneHz?: number;
  /** Optional sample-rate downsample factor for `crush` (1..64). */
  downsample?: number;
}

export type FilterMode = 'lp' | 'hp' | 'bp';
export interface LaneFilter {
  mode: FilterMode;
  /** Cutoff frequency in Hz (20..20000). */
  cutoffHz: number;
  /** Resonance in [0, 1]. Near 1 allows clamped self-oscillation. */
  res: number;
}
export interface LaneChorus { rateHz: number; depthMs: number; mix: number }

export type AutoCurve = 'lin' | 'exp' | 'step' | 'expression';
export type AutoParam =
  | 'filter.cutoff'
  | 'filter.res'
  | 'drive.amount'
  | 'gain'
  | 'pan'
  | 'pitch'
  | 'master.gain'
  | 'master.pump.depth'
  | 'master.punch.attack'
  | 'master.glue.threshold'
  | 'master.mb.low.threshold'
  | 'master.width'
  | `lane.ins${number}.${string}`;
export interface AutoPoint {
  /** Musical position in 0-based beats. */
  beat: number;
  /** Parameter value in native units (Hz, dB, or normalized). */
  value: number;
  /** Curve arriving at this point from the previous point (default 'lin'). */
  curve?: AutoCurve;
  /** Expression for the segment arriving at this point, when curve is expression. */
  expression?: string;
}
export interface AutomationLane {
  /** Target lane id (e.g. 'lane2') or 'master' for `master.gain`. */
  target: string;
  param: AutoParam;
  /** Breakpoints sorted by beat ascending. */
  points: AutoPoint[];
}

export interface Sample {
  id: string; name: string;
  file: string;            // relative to the project dir, e.g. media/3f2a9c1b.wav
  sha256: string; durationSec: number; sampleRate: number; channels: number;
  rootNote?: number;       // MIDI
  trim?: { startSec: number; endSec: number };
  loop?: { startSec: number; endSec: number };
  slices: Slice[];
  tags: string[];
  /** Provenance of a derived sample (CONTRACT §15.1): what it was cut/bounced/processed from. */
  derivedFrom?: {
    source: { sampleId: string; sliceId?: string } | { render: { revision: number; stem?: string } };
    ops: Array<{ op: string; [param: string]: unknown }>;
  };
}
export interface Slice { id: string; name?: string; startSec: number; endSec: number; gainDb?: number }

export interface PluginPin { id: string; version: string; sha256: string }
export interface PluginParameter { id: string; name: string; unit?: string; min: number; max: number; default: number }
export interface PluginInsert { slot: number; plugin: PluginPin; params: Record<string, number>; state: Record<string, unknown> }

export interface Instrument {
  id: string; name: string;
  plugin?: PluginPin;                     // exact installed WAM artifact
  pluginState?: Record<string, unknown>;
  engine: string;                          // engine kind, e.g. additive | wavetable | fm | subtractive | sampler | custom
  params: Record<string, ParamValue>;      // keys are engine param paths (TEXT-FORMATS §2.3)
  source?: { sampleId?: string; sliceId?: string; range?: { startSec: number; endSec: number }; analysisId?: string; fitError?: number };
  /** How a variant was made (task J): mutate / breed / evolve. */
  lineage?: { op: 'mutate' | 'breed' | 'evolve'; parents: string[]; seed: number; amount?: number; generation?: number };
  version: number;
}
export type ParamValue =
  | number | string | boolean
  | { a: number; d: number; s: number; r: number; curve?: 'exp' | 'lin' }      // envelope (seconds, level)
  | Array<[number, number] | [number, number, number]>                          // tuple lists (partials, frames)
  | { lo: number; hi: number }                                                  // ranges
  | Record<string, { slice: string; gainDb?: number; tuneCents?: number }>;     // sampler key map

export interface Pattern { id: string; name: string; instrumentId?: string; lengthBeats: number; notes: Note[]; lyrics?: string }
export interface Note { id: string; pitch: number; startBeat: number; durBeats: number; velocity: number; pitchExpression?: string }

export interface Section { id: string; name: string; startBeat: number; endBeat: number }

export interface Lane {
  id: string; name: string; kind: 'instrument' | 'audio';
  instrumentId?: string; gainDb: number; pan: number; mute: boolean; solo: boolean;
  stem: string;            // stable stem name (CONTRACT §7.2)
  inserts?: PluginInsert[];
  /** Channel strip (TEXT-FORMATS §7, A13–A15, A18–A19). Absent fields = off. */
  eq?: { lowDb: number; midDb: number; highDb: number };
  hpfHz?: number;
  drive?: LaneDrive;
  filter?: LaneFilter;
  chorus?: LaneChorus;
  comp?: { thresholdDb: number; ratio: number; attackMs?: number; releaseMs?: number };
  sends?: SendBuses;
  duck?: Ducking;
}
export interface Clip {
  id: string; laneId: string; startBeat: number; lengthBeats: number;
  source: { kind: 'pattern'; patternId: string } | { kind: 'sample'; sampleId: string; sliceId?: string };
  offsetBeats: number; loop: boolean; gainDb: number;
}

export type Selection =
  | { kind: 'ui_region'; left: number; top: number; width: number; height: number }
  | { kind: 'time_range'; startBeat: number; endBeat: number; startSec: number; endSec: number; laneIds?: string[] }
  | { kind: 'notes'; patternId: string; noteIds: string[]; clipId?: string }
  | { kind: 'clip'; clipId: string }
  | { kind: 'spectrogram_region'; sampleId: string; startSec: number; endSec: number; lowHz: number; highHz: number }
  | { kind: 'sample_range'; sampleId: string; startSec: number; endSec: number }
  | { kind: 'item'; targetId: string };

export interface Ask {
  id: string; author: Actor; createdAt: string; question: string;
  status: 'open' | 'answered' | 'resolved';
  selection: Selection; revision: number;
  context: Record<string, unknown>; capturedStill: string | null; tags?: string[];
  replies: Array<{ author: Actor; at: string; text: string }>;
}

// ---------- ops ----------
export interface Actor { kind: 'agent' | 'owner' | 'system'; tab?: string; task?: string; label?: string }
export interface Op { op: string; [field: string]: unknown }
export interface OpsRequest { expectedRevision: number; actor: Actor; ops: Op[]; dryRun?: boolean; note?: string }
export interface Refusal { index?: number; op?: string; id?: string; rule: string; message: string; line?: number; col?: number }
export interface OpsResult {
  revision: number; entryId: string | null; applied: number; dryRun: boolean;
  diff: { added: string[]; updated: string[]; removed: string[] };
  summary: string; newIds: Record<string, string>;
}
export interface ApplyContext {
  actor: Actor;
  newId(prefix: IdPrefix): string;
  refuse(rule: string, message: string, id?: string): never;
  services: Services;
  prepared?: unknown;
}
export interface OpHandler<T extends Op = Op> {
  schema: ZodType<T>;
  ownerAllowed?: boolean;
  apply(draft: ProjectDoc, op: T, ctx: ApplyContext): void;
}

// ---------- server ----------
export interface StudioConfig {
  workspaceDir: string; projectsRoot: string; renderRoot: string;
  sampleRate: number; autosaveIdleSec: number; renderKeep: number; undoRetention?: number;
  cache: { laneBytes: number };
  ffmpegPath: string | null; browserPath: string | null;
}
export type StudioEvent =
  | { type: 'ops_applied'; project: string; revision: number; entryId: string; actor: Actor; diff: OpsResult['diff']; summary?: string; title?: string; patches?: Array<{ op: 'add' | 'remove' | 'replace'; path: Array<string | number>; value?: unknown }> }
  | { type: 'project_created'; project: string; title?: string; revision?: number }
  | { type: 'project_saved'; project: string; revision: number }
  | { type: 'render_started' | 'render_done' | 'render_failed'; project: string; revision: number; latest?: RenderManifest; error?: string }
  | { type: 'render_progress'; project: string; revision: number; job: { state: 'idle' | 'rendering' | 'done' | 'failed'; stage: 'prepare' | 'render' | 'master' | 'encode'; progress: number; etaSec: number | null; level: { peakDb: number; rmsDb: number } | null } }
  | { type: 'analysis_done'; project: string; sampleId: string; analysisId: string }
  | { type: 'ask_created'; project: string; askId: string }
  | { type: 'asks_changed'; project: string }
  | { type: 'open_project'; project: string; target?: string };
export interface EventBus { emit(e: StudioEvent): void; on<T extends StudioEvent['type']>(type: T, fn: (e: Extract<StudioEvent, { type: T }>) => void): () => void }
export interface ProjectListItem {
  slug: string; title: string; revision: number;
  /** Project document mtime, ms since epoch. */
  updatedAt?: number;
  /** Absolute project folder. */
  dir?: string;
}
export interface ProjectStore {
  list(): Promise<ProjectListItem[]>;
  create(slug: string, title?: string): Promise<ProjectDoc>;
  get(slug: string): Promise<ProjectDoc>;
  getAsks(slug: string): Promise<Ask[]>;
  dir(slug: string): string;
  applyOps(slug: string, req: OpsRequest): Promise<OpsResult>;
  undo(slug: string, entryId: string, expectedRevision: number, actor: Actor): Promise<OpsResult>;
  snapshot(slug: string, revision: number): Promise<ProjectDoc>;   // saved revision snapshot (CONTRACT §7.1)
}
export interface ServerContext { config: StudioConfig; store: ProjectStore; events: EventBus; services: Services }
export interface DomainModule {
  id: 'library' | 'arrange' | 'synth' | 'analysis' | 'sequencer' | 'render' | 'plugin' | 'essence';
  ops?: Record<string, OpHandler<any>>;
  routes?: (app: Hono, ctx: ServerContext) => void;
  init?: (ctx: ServerContext) => void | Promise<void>;
}

// ---------- cross-domain services ----------
export interface Pcm { sampleRate: number; channels: Float32Array[] }
export interface NoteEvent { pitch: number; velocity: number; seed: number; lyric?: string; prevLyric?: string; durSec?: number }
export interface Voice {
  /** Adds (+=) `frames` frames into outL/outR starting at `offset`. */
  render(outL: Float32Array, outR: Float32Array, offset: number, frames: number): void;
  noteOff(): void;
  /** Add a lane or note pitch offset, in semitones, to any internal glide. */
  setPitchOffset?(semitones: number): void;
  readonly finished: boolean;
}
export type VoiceFactory = (instrument: Instrument, note: NoteEvent, sampleRate: number, pcm: (sampleId: string) => Pcm | undefined) => Voice;
export interface EngineDef { kind: string; title: string; params: EngineParam[]; graph: unknown; builtIn: boolean }
export interface EngineParam { path: string; type: 'number' | 'enum' | 'envelope' | 'list' | 'range' | 'ref' | 'map' | 'note' | 'integer'; min?: number; max?: number; unit?: string; values?: string[]; default: ParamValue; key?: boolean; doc?: string; maxItems?: number }
export interface RenderManifest {
  schema: 'aus.render/1'; project: string; revision: number; path: string;
  durationSec: number; sampleRate: number; bitDepth: 16 | 24 | 32;
  loudnessLufs: number; peakDbfs: number;
  stems: Array<{ name: string; lane: string; path: string; silent?: boolean }>;
  renderedAt: string; sha256: string;
  laneCache?: { hits: string[]; misses: string[] };
}
export type ExportFormat = 'wav' | 'flac' | 'mp3';
/** What `POST /projects/:slug/export` can write on this server (`GET /health`). */
export interface ExportCapabilities { wav: true; flac: boolean; mp3: boolean; stems: true; midi: true }
export interface Services {
  'library.prepareOps'?: (doc: ProjectDoc, request: OpsRequest) => Promise<Map<number, unknown>>;
  'library.pcm'?: (project: string, sampleId: string, sliceId?: string) => Promise<Pcm>;
  'synth.createVoice'?: VoiceFactory;
  'plugin.resolve'?: (pin: PluginPin) => { kind: 'instrument' | 'effect'; parameters: PluginParameter[]; state: Record<string, unknown> };
  'synth.engines'?: { list(project?: string): Promise<EngineDef[]>; get(kind: string, project?: string): Promise<EngineDef | undefined> };
  'analysis.analyse'?: (project: string, sampleId: string, sliceId?: string) => Promise<{ analysisId: string; json: unknown; text: string }>;
  'render.ensureStems'?: (slug: string, revision: number) => Promise<RenderManifest>;
  'render.renderProject'?: (doc: ProjectDoc, opts: { fromBeat?: number; toBeat?: number; stems?: boolean; bits?: 16 | 24 | 32; signal?: AbortSignal; analysisSections?: Array<{ startBeat: number; endBeat: number }> }) => Promise<{ masterTelemetry?: Array<{ pumpDepth: number | null; limiterAvgDb: number; limiterMaxDb: number }>; mix: Uint8Array; stems: Array<{ name: string; lane: string; wav: Uint8Array }>; durationSec: number; loudnessLufs: number; peakDbfs: number }>;
}

// ---------- UI / CLI module shapes ----------
export interface PanelDef { id: string; title: string; region: 'left' | 'centre-top' | 'centre-bottom' | 'right'; order: number; component: unknown }
export interface UiModule { panels: PanelDef[] }
// CLI modules are plain ESM: export default { nouns: { <noun>: { summary, verbs: { <verb>: { summary, usage, examples: string[], run(args, api) } } } } }

// ---------- module wiring (CONTRACT §13) ----------
/** Browser-side API every panel receives. All paths are relative to `./api/` (no leading `/api`). */
export interface UiApi {
  url(path: string): string;                                   // './api/' + path, for <img src>, <audio src>, EventSource
  get<T = unknown>(path: string): Promise<T>;                  // JSON GET; throws ApiError
  getText(path: string): Promise<string>;
  post<T = unknown>(path: string, body?: unknown): Promise<T>; // JSON POST; throws ApiError
  /** POST projects/<slug>/ops for the current project at the current revision; actor is always { kind: 'owner' } in the UI. */
  ops(ops: Op[], opts?: { dryRun?: boolean }): Promise<OpsResult>;
}
export interface ApiError extends Error { status: number; body: unknown }
/** Props the shell passes to every PanelDef.component (React component). */
export interface PanelProps {
  slug: string;                 // current project slug
  doc: ProjectDoc;              // latest document (re-rendered on every ops_applied)
  revision: number;
  changedIds: ReadonlySet<string>; // ids changed by the last agent batch, for the brief outline highlight
  api: UiApi;
}

/** Parsed CLI arguments: positionals after `<noun> <verb>` in `_`, flags by long name without dashes. */
export interface CliArgs {
  _: string[];
  flags: Record<string, string | boolean | string[]>; // `--x y` / `--x=y` → string; bare `--x` → true; repeated → string[]
}
/** Runtime the CLI core hands to every verb's run(args, api). Paths are relative to the backend's `/api/`. */
export interface CliApi {
  project: string | undefined;  // resolved per CONTRACT §6 (flag, AUS_PROJECT, .aus-context.json, only project)
  requireProject(): string;     // throws the standard "no project selected" usage error (exit 2)
  json: boolean;                // --json given
  get<T = unknown>(path: string): Promise<T>;
  getText(path: string): Promise<string>;
  getBytes(path: string): Promise<Uint8Array>;
  post<T = unknown>(path: string, body?: unknown): Promise<T>;
  postBytes(path: string, body?: unknown): Promise<Uint8Array>;
  /** Ops on api.requireProject(): reads the live revision unless flags['expect-rev'] is set; actor = agent with tab/task from env. Maps 409/403/400 to the standard one-sentence errors. */
  ops(ops: Op[], opts?: { dryRun?: boolean; note?: string }): Promise<OpsResult>;
  /** Subscribe to SSE events/?project=…; resolves when the stream closes or the returned stop() is called. */
  events(onEvent: (e: StudioEvent) => void): { stop(): void; done: Promise<void> };
  print(value: unknown, human?: string | (() => string)): void; // prints JSON when api.json, else the human form
  fail(message: string, exitCode?: 1 | 2 | 3): never;           // one sentence to stderr, exits
}
export type CliRun = (args: CliArgs, api: CliApi) => Promise<void> | void;
