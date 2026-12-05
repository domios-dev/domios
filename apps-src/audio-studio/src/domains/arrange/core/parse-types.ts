import type { AutoParam, AutoPoint, DelayBus, Lane, MasterBus, Refusal, ReverbBus } from '../../../shared/contract';
import type { DetailLevel } from './print';

export interface Loc {
  line: number; // 1-based
  col: number; // 1-based
}

export interface ParsedHeader {
  line: number;
  slug: string;
  slugCol: number;
  revision: number;
  revCol: number;
  bpm: number;
  bpmCol: number;
  sig: [number, number];
  sigCol: number;
  bars: number;
  barsCol: number;
  sampleRate: number;
  srCol: number;
}

export interface ParsedSection {
  id: string; // secN or '+'
  line: number;
  col: number;
  name: string;
  startBeat: number;
  endBeat: number;
}

export interface ParsedBarGrid {
  raw: string; // e.g. '|AAAA....|'
  line: number;
  col: number;
}

export interface ParsedClip {
  id: string; // clipN or '+'
  laneId: string; // parent lane id (or temp lane ref)
  line: number;
  col: number;
  source: { kind: 'pattern'; patternId: string } | { kind: 'sample'; sampleId: string; sliceId?: string };
  sourceCol: number;
  startBeat: number;
  startCol: number;
  lengthBeats: number;
  lenCol: number;
  offsetBeats: number;
  loop: boolean;
  gainDb: number;
}

export interface ParsedMaster {
  line: number;
  col: number;
  gainDb?: number | null;
  eq?: MasterBus['eq'] | null;
  glue?: MasterBus['glue'] | null;
  pump?: MasterBus['pump'] | null;
  punch?: MasterBus['punch'] | null;
  parallel?: MasterBus['parallel'] | null;
  mb?: MasterBus['mb'] | null;
  clip?: MasterBus['clip'] | null;
  limit?: MasterBus['limit'] | null;
  targetLufs?: number | null;
  width?: number | null;
  tape?: number | null;
  noiseDb?: number | null;
}

export interface ParsedBuses {
  line: number;
  col: number;
  reverb?: ReverbBus | null;
  delay?: DelayBus | null;
}

export interface ParsedLane {
  id: string; // laneN or '+'
  line: number;
  col: number;
  name: string;
  kind: 'instrument' | 'audio';
  kindCol: number;
  instrumentId?: string;
  instCol?: number;
  gainDb: number;
  pan: number;
  mute: boolean;
  solo: boolean;
  /** Tri-state channel strip fields: undefined = omitted (leave unchanged), null = explicitly off. */
  eq?: Lane['eq'] | null;
  hpfHz?: number | null;
  drive?: Lane['drive'] | null;
  filter?: Lane['filter'] | null;
  chorus?: Lane['chorus'] | null;
  comp?: Lane['comp'] | null;
  sends?: Lane['sends'] | null;
  duck?: Lane['duck'] | null;
  clips: ParsedClip[];
  barGrid?: ParsedBarGrid;
}

export interface ParsedAutomation {
  line: number;
  col: number;
  target: string;
  targetCol: number;
  param: AutoParam;
  paramCol: number;
  points: AutoPoint[];
}

export interface ParsedNote {
  id: string; // nN or '+'
  patternId: string;
  line: number;
  col: number;
  pitch: number;
  startBeat: number;
  durBeats: number;
  velocity: number;
  pitchExpression?: string;
}

export interface ParsedElidedNotes {
  patternId: string;
  count: number;
  line: number;
  col: number;
}

export interface ParsedPattern {
  id: string; // patN or '+'
  line: number;
  col: number;
  name: string;
  instrumentId?: string;
  instCol?: number;
  lengthBeats: number;
  lenCol: number;
  notesSummary?: { count: number; col: number };
  rangeSummary?: { raw: string; col: number };
  lyrics?: string;
  lyricsLine?: number;
  lyricsCol?: number;
  notes: ParsedNote[];
  elided?: ParsedElidedNotes;
}

export interface ParsedWindowHint {
  startBar: number;
  endBar: number;
  lanesShown?: number;
  lanesTotal?: number;
  detail?: DetailLevel;
}

export interface ParsedArrangement {
  versionLine: number | null;
  header: ParsedHeader | null;
  master: ParsedMaster | null;
  buses: ParsedBuses | null;
  detailHint: DetailLevel | null;
  degradedHint: string | null;
  gridBarsPerChar: number | null;
  windowHint: ParsedWindowHint | null;
  focusPatternId: string | null;
  focusClipId: string | null;
  sections: ParsedSection[];
  lanes: ParsedLane[];
  automation: ParsedAutomation[];
  patterns: ParsedPattern[];
  errors: Refusal[];
}

