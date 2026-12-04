import type { AutoParam, AutoPoint, AuxBuses, DelayBus, Lane, MasterBus, Refusal, ReverbBus } from '../../../shared/contract';
import {
  EPS,
  isAutoParam,
  parseAutoPointToken,
  parseCompAttr,
  parseChorusAttr,
  parseDb,
  parseDriveAttr,
  parseDuration,
  parseEqAttr,
  parseFilterAttr,
  parseGlueAttr,
  parseHpfAttr,
  parseLimitAttr,
  parseMasterGainAttr,
  parsePitch,
  parsePos,
  parseTargetAttr,
  unquoteString,
} from './units';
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

interface Token {
  text: string;
  col: number; // 1-based column
}

/**
 * Strips trailing ` # ` annotation outside double-quoted strings and tokenizes keeping exact 1-based column offsets.
 */
function tokenizeLine(rawLine: string): { tokens: Token[]; unterminatedQuoteCol?: number } {
  const tokens: Token[] = [];
  let i = 0;
  const len = rawLine.length;

  while (i < len) {
    // Skip whitespace
    while (i < len && (rawLine[i] === ' ' || rawLine[i] === '\t')) i++;
    if (i >= len) break;

    // Trailing annotation: space-hash-space (or space-hash at EOL)
    if (rawLine[i] === '#' && (i === 0 || rawLine[i - 1] === ' ' || rawLine[i - 1] === '\t')) {
      if (i + 1 >= len || rawLine[i + 1] === ' ' || rawLine[i + 1] === '\t') {
        break;
      }
    }

    const start = i;
    if (rawLine[i] === '"') {
      i++;
      let closed = false;
      while (i < len) {
        if (rawLine[i] === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (rawLine[i] === '"') {
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        return { tokens, unterminatedQuoteCol: start + 1 };
      }
      tokens.push({ text: rawLine.slice(start, i), col: start + 1 });
    } else {
      while (i < len && rawLine[i] !== ' ' && rawLine[i] !== '\t') {
        i++;
      }
      tokens.push({ text: rawLine.slice(start, i), col: start + 1 });
    }
  }

  return { tokens };
}

function parseInfoComment(trimmed: string, result: ParsedArrangement): void {
  // # window bars 1..9 of 33, lanes 4/4, clips 12/40, page 1/4 detail=arrangement ...
  const winMatch = /^#\s+window\s+bars\s+(\d+)\.\.(\d+)/.exec(trimmed);
  if (winMatch) {
    const startBar = Number(winMatch[1]);
    const endBar = Number(winMatch[2]);
    const lanesMatch = /lanes\s+(\d+)\/(\d+)/.exec(trimmed);
    const detailMatch = /detail=(overview|arrangement|full)/.exec(trimmed);
    result.windowHint = {
      startBar,
      endBar,
      lanesShown: lanesMatch ? Number(lanesMatch[1]) : undefined,
      lanesTotal: lanesMatch ? Number(lanesMatch[2]) : undefined,
      detail: detailMatch ? (detailMatch[1] as DetailLevel) : undefined,
    };
    if (detailMatch) result.detailHint = detailMatch[1] as DetailLevel;
  }

  // # detail=overview lines 13/80 grid: 1 char = 1 bar ...
  const detMatch = /^#\s+detail=(overview|arrangement|full)\b/.exec(trimmed);
  if (detMatch) {
    result.detailHint = detMatch[1] as DetailLevel;
  }

  const gridMatch = /grid:\s+1\s+char\s*=\s*(\d+)\s+bars?/.exec(trimmed);
  if (gridMatch) {
    result.gridBarsPerChar = Number(gridMatch[1]);
  }

  // # degraded=full+elide (budget 80 lines)
  const degMatch = /^#\s+degraded=([^\s]+)/.exec(trimmed);
  if (degMatch) {
    result.degradedHint = degMatch[1];
    if (degMatch[1].endsWith('->overview')) result.detailHint = 'overview';
    else if (degMatch[1].endsWith('->arrangement')) result.detailHint = 'arrangement';
    else if (degMatch[1].startsWith('full')) result.detailHint = 'full';
  }

  // # focus pattern=pat1 | # focus clip=clip1
  const focusPat = /^#\s+focus\s+pattern=([^\s]+)/.exec(trimmed);
  if (focusPat) result.focusPatternId = focusPat[1];
  const focusClip = /^#\s+focus\s+clip=([^\s]+)/.exec(trimmed);
  if (focusClip) result.focusClipId = focusClip[1];
}

function isValidId(id: string, prefix: string): boolean {
  if (id === '+') return true;
  return new RegExp(`^${prefix}\\d+$`).test(id);
}

/**
 * Parses `@aus-arr 1` arrangement text, collecting ALL syntax and value errors with 1-based line and col.
 */
export function parseArrangement(text: string, fallbackSig: readonly [number, number] = [4, 4]): ParsedArrangement {
  const result: ParsedArrangement = {
    versionLine: null,
    header: null,
    master: null,
    buses: null,
    detailHint: null,
    degradedHint: null,
    gridBarsPerChar: null,
    windowHint: null,
    focusPatternId: null,
    focusClipId: null,
    sections: [],
    lanes: [],
    automation: [],
    patterns: [],
    errors: [],
  };

  const rawLines = text.split(/\r?\n/);
  const seenIds = new Map<string, Loc>();
  const seenAutoKeys = new Map<string, Loc>();
  let activeSig: [number, number] = [fallbackSig[0], fallbackSig[1]];
  let seenFirstNonComment = false;
  let currentParent: { kind: 'lane'; lane: ParsedLane } | { kind: 'pattern'; pattern: ParsedPattern } | null = null;

  const pushErr = (line: number, col: number, rule: string, message: string, id?: string) => {
    result.errors.push({ line, col, ...(id ? { id } : {}), rule, message });
  };

  const registerId = (id: string, line: number, col: number): boolean => {
    if (id === '+') return true;
    const prev = seenIds.get(id);
    if (prev) {
      pushErr(line, col, 'duplicate_id', `Duplicate id "${id}" (first seen at line ${prev.line}).`, id);
      return false;
    }
    seenIds.set(id, { line, col });
    return true;
  };

  for (let i = 0; i < rawLines.length; i++) {
    const lineNum = i + 1;
    const rawLine = rawLines[i];
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('#')) {
      parseInfoComment(trimmed, result);
      continue;
    }

    const indent = rawLine.length - rawLine.trimStart().length;
    const { tokens, unterminatedQuoteCol } = tokenizeLine(rawLine);
    if (unterminatedQuoteCol !== undefined) {
      pushErr(lineNum, unterminatedQuoteCol, 'syntax_error', 'Unterminated quoted string.');
      continue;
    }
    if (tokens.length === 0) continue;

    const first = tokens[0];

    // Check version line first
    if (!seenFirstNonComment) {
      seenFirstNonComment = true;
      if (first.text === '@aus-arr') {
        if (tokens.length === 2 && tokens[1].text === '1') {
          result.versionLine = lineNum;
          continue;
        }
        pushErr(
          lineNum,
          tokens[1]?.col ?? first.col,
          'unsupported_version',
          `Unsupported arrangement format version "${tokens.slice(1).map((t) => t.text).join(' ')}"; expected "@aus-arr 1".`,
        );
        continue;
      } else {
        pushErr(
          lineNum,
          first.col,
          'unsupported_version',
          `Missing or unsupported version line; expected "@aus-arr 1" on first line.`,
        );
        // If it's another @ form like @aus-patch 1 or @aus-analysis 1, don't also emit syntax_error
        if (first.text.startsWith('@aus-')) continue;
      }
    }

    // Reserved keyword `tempo` (TEXT-FORMATS §5.1)
    if (first.text === 'tempo') {
      pushErr(
        lineNum,
        first.col,
        'unsupported_in_v1',
        'Tempo changes are not supported in v1; change tempo via the @project header bpm field.',
      );
      continue;
    }

    // A2 Project header
    if (first.text === '@project') {
      currentParent = null;
      // @project <slug> rev <N> bpm <bpm> sig <n>/<d> bars <N> sr <Hz>
      if (tokens.length < 12) {
        pushErr(lineNum, first.col, 'syntax_error', 'Malformed @project header; expected "@project <slug> rev <N> bpm <bpm> sig <n>/<d> bars <N> sr <Hz>".');
        continue;
      }
      const slugTok = tokens[1];
      let rev: number | null = null;
      let revCol = 1;
      let bpm: number | null = null;
      let bpmCol = 1;
      let sig: [number, number] | null = null;
      let sigCol = 1;
      let bars: number | null = null;
      let barsCol = 1;
      let sr: number | null = null;
      let srCol = 1;
      let headerOk = true;

      for (let t = 2; t < tokens.length; t += 2) {
        const key = tokens[t];
        const val = tokens[t + 1];
        if (!val) {
          pushErr(lineNum, key.col, 'syntax_error', `Missing value for header field "${key.text}".`);
          headerOk = false;
          break;
        }
        switch (key.text) {
          case 'rev': {
            revCol = val.col;
            if (!/^\d+$/.test(val.text)) {
              pushErr(lineNum, val.col, 'invalid_value', `Invalid revision "${val.text}".`);
              headerOk = false;
            } else {
              rev = Number(val.text);
            }
            break;
          }
          case 'bpm': {
            bpmCol = val.col;
            const num = Number(val.text);
            if (!Number.isFinite(num)) {
              pushErr(lineNum, val.col, 'invalid_value', `Invalid bpm "${val.text}".`);
              headerOk = false;
            } else if (num < 20 || num > 300) {
              pushErr(lineNum, val.col, 'out_of_range', `BPM ${num} is out of range (20..300).`);
              headerOk = false;
            } else {
              bpm = num;
            }
            break;
          }
          case 'sig': {
            sigCol = val.col;
            const m = /^(\d+)\/(\d+)$/.exec(val.text);
            if (!m) {
              pushErr(lineNum, val.col, 'invalid_value', `Invalid time signature "${val.text}"; expected <n>/<d>.`);
              headerOk = false;
            } else {
              const n = Number(m[1]);
              const d = Number(m[2]);
              if (n < 1 || n > 16 || ![2, 4, 8, 16].includes(d)) {
                pushErr(lineNum, val.col, 'out_of_range', `Time signature ${n}/${d} is out of range (n: 1..16, d: 2|4|8|16).`);
                headerOk = false;
              } else {
                sig = [n, d];
                activeSig = [n, d];
              }
            }
            break;
          }
          case 'bars': {
            barsCol = val.col;
            if (!/^-?\d+$/.test(val.text)) {
              pushErr(lineNum, val.col, 'invalid_value', `Invalid bars "${val.text}".`);
              headerOk = false;
            } else {
              const num = Number(val.text);
              if (num < 1 || num > 1024) {
                pushErr(lineNum, val.col, 'out_of_range', `Bars ${num} is out of range (1..1024).`);
                headerOk = false;
              } else {
                bars = num;
              }
            }
            break;
          }
          case 'sr': {
            srCol = val.col;
            if (!/^\d+$/.test(val.text)) {
              pushErr(lineNum, val.col, 'invalid_value', `Invalid sample rate "${val.text}".`);
              headerOk = false;
            } else {
              sr = Number(val.text);
            }
            break;
          }
          default:
            pushErr(lineNum, key.col, 'syntax_error', `Unknown @project header field "${key.text}".`);
            headerOk = false;
        }
      }

      if (headerOk && rev !== null && bpm !== null && sig !== null && bars !== null && sr !== null) {
        result.header = {
          line: lineNum,
          slug: slugTok.text,
          slugCol: slugTok.col,
          revision: rev,
          revCol,
          bpm,
          bpmCol,
          sig,
          sigCol,
          bars,
          barsCol,
          sampleRate: sr,
          srCol,
        };
      } else if (headerOk) {
        pushErr(lineNum, first.col, 'syntax_error', 'Incomplete @project header; rev, bpm, sig, bars, and sr are required.');
      }
      continue;
    }

    // A16 Master line: master [gain=<dB>] [eq=<l>/<m>/<h>dB] [glue=<thrDb>:<ratio>] [limit=<ceilingDb>] [target=<LUFS>]
    if (indent === 0 && first.text === 'master') {
      currentParent = null;
      if (result.master !== null) {
        pushErr(lineNum, first.col, 'duplicate_id', `Duplicate master line (first seen at line ${result.master.line}).`, 'master');
        continue;
      }
      const parsedMaster: ParsedMaster = { line: lineNum, col: first.col };
      let ok = true;

      for (let t = 1; t < tokens.length; t++) {
        const tok = tokens[t];
        if (tok.text.startsWith('gain=')) {
          const res = parseMasterGainAttr(tok.text.slice(5));
          if (!res.ok) {
            pushErr(lineNum, tok.col + 5, res.rule, res.message, 'master');
            ok = false;
          } else {
            parsedMaster.gainDb = res.value;
          }
        } else if (tok.text.startsWith('eq=')) {
          const res = parseEqAttr(tok.text.slice(3));
          if (!res.ok) {
            pushErr(lineNum, tok.col + 3, res.rule, res.message, 'master');
            ok = false;
          } else {
            parsedMaster.eq = res.value;
          }
        } else if (tok.text.startsWith('glue=')) {
          const res = parseGlueAttr(tok.text.slice(5));
          if (!res.ok) {
            pushErr(lineNum, tok.col + 5, res.rule, res.message, 'master');
            ok = false;
          } else {
            parsedMaster.glue = res.value;
          }
        } else if (tok.text.startsWith('limit=')) {
          const res = parseLimitAttr(tok.text.slice(6));
          if (!res.ok) {
            pushErr(lineNum, tok.col + 6, res.rule, res.message, 'master');
            ok = false;
          } else {
            parsedMaster.limit = res.value;
          }
        } else if (tok.text.startsWith('target=')) {
          const res = parseTargetAttr(tok.text.slice(7));
          if (!res.ok) {
            pushErr(lineNum, tok.col + 7, res.rule, res.message, 'master');
            ok = false;
          } else {
            parsedMaster.targetLufs = res.value;
          }
        } else if (tok.text.startsWith('clip=')) {
          const raw = tok.text.slice(5);
          if (raw === 'off') parsedMaster.clip = null;
          else {
            const parts = raw.split(':'), vals = parts.map(Number);
            if (parts.length !== 2 || parts.some((x) => !x) || vals.some((v) => !Number.isFinite(v)) || vals[0] < -24 || vals[0] > 0 || vals[1] < 0 || vals[1] > 1) { pushErr(lineNum, tok.col, 'invalid_value', 'Invalid clip value.', 'master'); ok = false; }
            else parsedMaster.clip = { ceilingDb: vals[0], knee: vals[1] };
          }
        } else if (tok.text.startsWith('mb=')) {
          const raw = tok.text.slice(3);
          if (raw === 'off') parsedMaster.mb = null;
          else {
            const fields = raw.split(','), cross = (fields[0] ?? '').split('/').map(Number);
            const bands = fields.slice(1).map((part) => part.split(':').map(Number));
            const valid = fields.length === 4 && cross.length === 2 && cross.every(Number.isFinite) && cross[0] >= 20 && cross[0] <= 5000 && cross[1] >= 40 && cross[1] <= 20000 && cross[0] < cross[1] && bands.every((b) => b.length === 4 && b.every(Number.isFinite) && b[0] >= -60 && b[0] <= 0 && b[1] >= 1 && b[1] <= 20 && b[2] >= .1 && b[2] <= 200 && b[3] >= 1 && b[3] <= 5000);
            if (!valid) { pushErr(lineNum, tok.col, 'invalid_value', 'Invalid multiband value.', 'master'); ok = false; }
            else {
              const band = (b: number[]) => ({ thresholdDb: b[0], ratio: b[1], attackMs: b[2], releaseMs: b[3] });
              parsedMaster.mb = { lowHz: cross[0], highHz: cross[1], low: band(bands[0]), mid: band(bands[1]), high: band(bands[2]) };
            }
          }
        } else if (/^(pump|punch|parallel)=/.test(tok.text)) {
          const [name, raw] = tok.text.split('=');
          if (raw === 'off') {
            if (name === 'pump') parsedMaster.pump = null;
            else if (name === 'punch') parsedMaster.punch = null;
            else parsedMaster.parallel = null;
          } else {
            const fields = raw.split(':');
            const nums = fields.slice(name === 'pump' ? 1 : 0).map(Number);
            const valid = fields.every((x) => x.length > 0) && nums.every(Number.isFinite);
            if (name === 'pump' && valid && fields.length === 4 && nums[0] >= 0 && nums[0] <= 1 && nums[1] >= 0 && nums[1] <= 1000 && nums[2] >= 1 && nums[2] <= 5000) parsedMaster.pump = { source: fields[0], depth: nums[0], attackMs: nums[1], releaseMs: nums[2] };
            else if (name === 'punch' && valid && fields.length === 2 && nums.every((v) => v >= -1 && v <= 1)) parsedMaster.punch = { attack: nums[0], sustain: nums[1] };
            else if (name === 'parallel' && valid && fields.length === 3 && nums[0] >= -60 && nums[0] <= 0 && nums[1] >= 1 && nums[1] <= 20 && nums[2] >= 0 && nums[2] <= 1) parsedMaster.parallel = { thresholdDb: nums[0], ratio: nums[1], mix: nums[2] };
            else { pushErr(lineNum, tok.col, 'invalid_value', `Invalid ${name} value "${raw}".`, 'master'); ok = false; }
          }
        } else if (/^(width|tape|noise)=/.test(tok.text)) {
          const [key, raw] = tok.text.split('=');
          const value = Number(raw.replace(/dB$/i, ''));
          const limits = key === 'width' ? [0,2] : key === 'tape' ? [0,1] : [-120,0];
          if (!Number.isFinite(value) || value < limits[0] || value > limits[1]) {
            pushErr(lineNum, tok.col, 'out_of_range', `${key} must be between ${limits[0]} and ${limits[1]}.`, 'master'); ok = false;
          } else if (key === 'width') parsedMaster.width = value;
          else if (key === 'tape') parsedMaster.tape = value;
          else parsedMaster.noiseDb = value;
        } else {
          pushErr(lineNum, tok.col, 'syntax_error', `Unknown master attribute "${tok.text}".`, 'master');
          ok = false;
        }
      }

      if (ok) {
        result.master = parsedMaster;
      }
      continue;
    }

    // A17 Aux returns. Each line fully describes or clears one return.
    if (indent === 0 && first.text === 'bus') {
      currentParent = null;
      const kind=tokens[1]?.text;
      if ((kind!=='reverb'&&kind!=='delay') || tokens.length<3) {
        pushErr(lineNum,first.col,'syntax_error','Malformed bus line; expected bus reverb|delay <attributes|off>.'); continue;
      }
      const buses=result.buses ?? {line:lineNum,col:first.col};
      if (kind==='reverb' && buses.reverb!==undefined || kind==='delay' && buses.delay!==undefined) {
        pushErr(lineNum,tokens[1].col,'duplicate_id',`Duplicate ${kind} bus line.`,kind); continue;
      }
      if (tokens[2].text==='off' && tokens.length===3) {
        if(kind==='reverb') buses.reverb=null; else buses.delay=null;
        result.buses=buses; continue;
      }
      const attrs=new Map<string,string>(); let ok=true;
      for(let t=2;t<tokens.length;t++) {
        const eq=tokens[t].text.indexOf('=');
        if(eq<1){pushErr(lineNum,tokens[t].col,'syntax_error',`Invalid ${kind} bus attribute "${tokens[t].text}".`,kind);ok=false;continue;}
        const key=tokens[t].text.slice(0,eq),value=tokens[t].text.slice(eq+1);
        if(attrs.has(key)){pushErr(lineNum,tokens[t].col,'duplicate_id',`Duplicate ${kind} bus attribute "${key}".`,kind);ok=false;}
        attrs.set(key,value);
      }
      const numeric=(key:string,min:number,max:number,suffix='')=>{
        const raw=attrs.get(key); const value=raw===undefined?NaN:Number(suffix?raw.replace(new RegExp(`${suffix}$`,'i'),''):raw);
        if(!Number.isFinite(value)||value<min||value>max){pushErr(lineNum,first.col,'out_of_range',`${kind} bus ${key} must be between ${min} and ${max}.`,kind);ok=false;}
        return value;
      };
      if(kind==='reverb'){
        const type=attrs.get('type');
        if(type!=='room'&&type!=='plate'&&type!=='hall'){pushErr(lineNum,first.col,'invalid_value','Reverb type must be room, plate, or hall.','reverb');ok=false;}
        const value:ReverbBus={type:type==='plate'||type==='hall'?type:'room',decay:numeric('decay',.1,30),predelayMs:numeric('predelay',0,500,'ms'),damp:numeric('damp',0,1),hpfHz:numeric('hpf',20,1000,'hz'),mixGainDb:numeric('gain',-60,12,'db'),size:numeric('size',.25,2)};
        if(ok) buses.reverb=value;
      } else {
        const division=attrs.get('time')??''; const feedback=numeric('feedback',0,.95); const toneHz=numeric('tone',20,20000,'hz'); const pingpongRaw=attrs.get('pingpong');
        if(!/^1\/\d+(d|t)?$/.test(division)){pushErr(lineNum,first.col,'invalid_value',`Invalid delay division "${division}".`,'delay');ok=false;}
        if(pingpongRaw!=='true'&&pingpongRaw!=='false'){pushErr(lineNum,first.col,'invalid_value','Delay pingpong must be true or false.','delay');ok=false;}
        if(ok) buses.delay={division,feedback,toneHz,pingpong:pingpongRaw==='true'};
      }
      if(ok) result.buses=buses;
      continue;
    }

    // A4 Section
    if (indent === 0 && first.text === 'section') {
      currentParent = null;
      if (tokens.length !== 4) {
        pushErr(lineNum, first.col, 'syntax_error', 'Malformed section line; expected: section <id|+> "<name>" @<pos>..@<pos>.');
        continue;
      }
      const idTok = tokens[1];
      const nameTok = tokens[2];
      const rangeTok = tokens[3];
      if (!isValidId(idTok.text, 'sec')) {
        pushErr(lineNum, idTok.col, 'invalid_value', `Invalid section id "${idTok.text}".`, idTok.text);
        continue;
      }
      const nameRes = unquoteString(nameTok.text);
      if (!nameRes.ok) {
        pushErr(lineNum, nameTok.col, nameRes.rule, nameRes.message, idTok.text);
        continue;
      }
      const parts = rangeTok.text.split('..');
      if (parts.length !== 2) {
        pushErr(lineNum, rangeTok.col, 'invalid_value', `Invalid section range "${rangeTok.text}"; expected @<pos>..@<pos>.`, idTok.text);
        continue;
      }
      const startRes = parsePos(parts[0], activeSig);
      if (!startRes.ok) {
        pushErr(lineNum, rangeTok.col, startRes.rule, startRes.message, idTok.text);
        continue;
      }
      const endRes = parsePos(parts[1], activeSig);
      if (!endRes.ok) {
        pushErr(lineNum, rangeTok.col + parts[0].length + 2, endRes.rule, endRes.message, idTok.text);
        continue;
      }
      if (endRes.value <= startRes.value + EPS) {
        pushErr(lineNum, rangeTok.col, 'invalid_value', `Section end must be greater than start (${rangeTok.text}).`, idTok.text);
        continue;
      }
      if (!registerId(idTok.text, lineNum, idTok.col)) continue;
      result.sections.push({
        id: idTok.text,
        line: lineNum,
        col: idTok.col,
        name: nameRes.value,
        startBeat: startRes.value,
        endBeat: endRes.value,
      });
      continue;
    }

    // A5 Lane
    if (indent === 0 && first.text === 'lane') {
      currentParent = null;
      if (tokens.length < 4) {
        pushErr(lineNum, first.col, 'syntax_error', 'Malformed lane line; expected: lane <id|+> "<name>" <instrument|audio> [attrs].');
        continue;
      }
      const idTok = tokens[1];
      const nameTok = tokens[2];
      const kindTok = tokens[3];
      if (!isValidId(idTok.text, 'lane')) {
        pushErr(lineNum, idTok.col, 'invalid_value', `Invalid lane id "${idTok.text}".`, idTok.text);
        continue;
      }
      const nameRes = unquoteString(nameTok.text);
      if (!nameRes.ok) {
        pushErr(lineNum, nameTok.col, nameRes.rule, nameRes.message, idTok.text);
        continue;
      }
      if (kindTok.text !== 'instrument' && kindTok.text !== 'audio') {
        pushErr(lineNum, kindTok.col, 'invalid_value', `Invalid lane kind "${kindTok.text}"; expected "instrument" or "audio".`, idTok.text);
        continue;
      }

      let instrumentId: string | undefined;
      let instCol: number | undefined;
      let gainDb = 0;
      let pan = 0;
      let mute = false;
      let solo = false;
      let eq: Lane['eq'] | null | undefined = undefined;
      let hpfHz: number | null | undefined = undefined;
      let drive: Lane['drive'] | null | undefined = undefined;
      let filter: Lane['filter'] | null | undefined = undefined;
      let chorus: Lane['chorus'] | null | undefined = undefined;
      let comp: Lane['comp'] | null | undefined = undefined;
      let sends: Lane['sends'] | null | undefined = undefined;
      let duck: Lane['duck'] | null | undefined = undefined;
      let ok = true;

      for (let t = 4; t < tokens.length; t++) {
        const tok = tokens[t];
        if (tok.text === 'mute') {
          mute = true;
        } else if (tok.text === 'solo') {
          solo = true;
        } else if (tok.text.startsWith('inst=')) {
          instrumentId = tok.text.slice(5);
          instCol = tok.col + 5;
          if (!instrumentId) {
            pushErr(lineNum, tok.col, 'invalid_value', 'Empty inst= value.', idTok.text);
            ok = false;
          }
        } else if (tok.text.startsWith('gain=')) {
          const dbRes = parseDb(tok.text.slice(5));
          if (!dbRes.ok) {
            pushErr(lineNum, tok.col + 5, dbRes.rule, dbRes.message, idTok.text);
            ok = false;
          } else if (dbRes.value < -60 - EPS || dbRes.value > 12 + EPS) {
            pushErr(lineNum, tok.col + 5, 'out_of_range', `Lane gain ${dbRes.value}dB is out of range (-60..+12 dB).`, idTok.text);
            ok = false;
          } else {
            gainDb = dbRes.value;
          }
        } else if (tok.text.startsWith('pan=')) {
          const val = Number(tok.text.slice(4));
          if (!Number.isFinite(val)) {
            pushErr(lineNum, tok.col + 4, 'invalid_value', `Invalid pan "${tok.text.slice(4)}".`, idTok.text);
            ok = false;
          } else if (val < -1 - EPS || val > 1 + EPS) {
            pushErr(lineNum, tok.col + 4, 'out_of_range', `Lane pan ${val} is out of range (-1..1).`, idTok.text);
            ok = false;
          } else {
            pan = val;
          }
        } else if (tok.text.startsWith('eq=')) {
          const eqRes = parseEqAttr(tok.text.slice(3));
          if (!eqRes.ok) {
            pushErr(lineNum, tok.col + 3, eqRes.rule, eqRes.message, idTok.text);
            ok = false;
          } else {
            eq = eqRes.value;
          }
        } else if (tok.text.startsWith('hpf=')) {
          const hpfRes = parseHpfAttr(tok.text.slice(4));
          if (!hpfRes.ok) {
            pushErr(lineNum, tok.col + 4, hpfRes.rule, hpfRes.message, idTok.text);
            ok = false;
          } else {
            hpfHz = hpfRes.value;
          }
        } else if (tok.text.startsWith('drive=')) {
          const driveRes = parseDriveAttr(tok.text.slice(6));
          if (!driveRes.ok) {
            pushErr(lineNum, tok.col + 6, driveRes.rule, driveRes.message, idTok.text);
            ok = false;
          } else {
            drive = driveRes.value;
          }
        } else if (tok.text.startsWith('filter=')) {
          const filterRes = parseFilterAttr(tok.text.slice(7));
          if (!filterRes.ok) {
            pushErr(lineNum, tok.col + 7, filterRes.rule, filterRes.message, idTok.text);
            ok = false;
          } else {
            filter = filterRes.value;
          }
        } else if (tok.text.startsWith('chorus=')) {
          const chorusRes = parseChorusAttr(tok.text.slice(7));
          if (!chorusRes.ok) {
            pushErr(lineNum, tok.col + 7, chorusRes.rule, chorusRes.message, idTok.text);
            ok = false;
          } else chorus = chorusRes.value;
        } else if (tok.text.startsWith('comp=')) {
          const compRes = parseCompAttr(tok.text.slice(5));
          if (!compRes.ok) {
            pushErr(lineNum, tok.col + 5, compRes.rule, compRes.message, idTok.text);
            ok = false;
          } else {
            comp = compRes.value;
          }
        } else if (tok.text.startsWith('send=')) {
          const value: NonNullable<Lane['sends']> = {};
          for (const pair of tok.text.slice(5).split(',')) {
            const m=/^(reverb|delay):([0-9]*\.?[0-9]+)$/.exec(pair); const n=m?Number(m[2]):NaN;
            if(!m || n<0 || n>1) { pushErr(lineNum,tok.col,'invalid_value','send expects reverb:<0..1>,delay:<0..1>.',idTok.text); ok=false; break; }
            value[m[1] as 'reverb'|'delay']=n;
          }
          sends=value;
        } else if (tok.text.startsWith('duck=')) {
          const m=/^([^:]+):([0-9]*\.?[0-9]+):([0-9]*\.?[0-9]+)$/.exec(tok.text.slice(5));
          if(!m || Number(m[2])>1 || Number(m[3])<=0) { pushErr(lineNum,tok.col,'invalid_value','duck expects <sourceLaneId>:<depth 0..1>:<releaseMs>.',idTok.text); ok=false; }
          else duck={sourceLaneId:m[1],depth:Number(m[2]),releaseMs:Number(m[3])};
        } else {
          pushErr(lineNum, tok.col, 'syntax_error', `Unknown lane attribute "${tok.text}".`, idTok.text);
          ok = false;
        }
      }

      const lane: ParsedLane = {
        id: idTok.text,
        line: lineNum,
        col: idTok.col,
        name: nameRes.value,
        kind: kindTok.text,
        kindCol: kindTok.col,
        ...(instrumentId !== undefined ? { instrumentId, instCol } : {}),
        gainDb,
        pan,
        mute,
        solo,
        ...(eq !== undefined ? { eq } : {}),
        ...(hpfHz !== undefined ? { hpfHz } : {}),
        ...(drive !== undefined ? { drive } : {}),
        ...(filter !== undefined ? { filter } : {}),
        ...(chorus !== undefined ? { chorus } : {}),
        ...(comp !== undefined ? { comp } : {}),
        ...(sends !== undefined ? { sends } : {}),
        ...(duck !== undefined ? { duck } : {}),
        clips: [],
      };
      currentParent = { kind: 'lane', lane };
      if (!ok) continue;
      if (!registerId(idTok.text, lineNum, idTok.col)) continue;
      result.lanes.push(lane);
      continue;
    }

    // A20 Automation: auto <target> <param> <bar>:<beat>=<val>[:<lin|exp|step>] ...
    if (indent === 0 && first.text === 'auto') {
      currentParent = null;
      if (tokens.length < 3) {
        pushErr(
          lineNum,
          first.col,
          'syntax_error',
          'Malformed auto line; expected: auto <laneId|master> <param> <bar>:<beat>=<val>[:<curve>] ...',
        );
        continue;
      }

      let target: string;
      let targetCol: number;
      let paramRaw: string;
      let paramCol: number;
      let ptStartIdx: number;

      // Accept shorthand `auto master.gain 1:1=0dB ...` as well as canonical `auto master master.gain ...` and `auto master gain ...`
      if (tokens[1].text === 'master.gain') {
        target = 'master';
        targetCol = tokens[1].col;
        paramRaw = 'master.gain';
        paramCol = tokens[1].col;
        ptStartIdx = 2;
      } else {
        if (tokens.length < 4) {
          pushErr(
            lineNum,
            first.col,
            'syntax_error',
            'Malformed auto line; expected: auto <laneId|master> <param> <bar>:<beat>=<val>[:<curve>] ...',
          );
          continue;
        }
        target = tokens[1].text;
        targetCol = tokens[1].col;
        paramRaw = target === 'master' && tokens[2].text === 'gain' ? 'master.gain' : tokens[2].text;
        paramCol = tokens[2].col;
        ptStartIdx = 3;
      }

      if (!isAutoParam(paramRaw)) {
        pushErr(
          lineNum,
          paramCol,
          'invalid_value',
          `Unknown automation parameter "${paramRaw}"; expected filter.cutoff, filter.res, drive.amount, gain, pan, or master.gain.`,
          target,
        );
        continue;
      }
      const param: AutoParam = paramRaw;

      if (param.startsWith('master.') && target !== 'master') {
        pushErr(
          lineNum,
          targetCol,
          'invalid_value',
          `Automation parameter "master.gain" requires target "master" (got "${target}").`,
          target,
        );
        continue;
      }
      if (!param.startsWith('master.') && target === 'master') {
        pushErr(
          lineNum,
          paramCol,
          'invalid_value',
          `Automation parameter "${param}" targets a lane, not "master".`,
          target,
        );
        continue;
      }

      const autoKey = `${target}::${param}`;
      const prevAuto = seenAutoKeys.get(autoKey);
      if (prevAuto) {
        pushErr(
          lineNum,
          first.col,
          'duplicate_id',
          `Duplicate automation line for ${target} ${param} (first seen at line ${prevAuto.line}).`,
          target,
        );
        continue;
      }

      const points: AutoPoint[] = [];
      let ptsOk = true;
      for (let t = ptStartIdx; t < tokens.length; t++) {
        const tok = tokens[t];
        const ptRes = parseAutoPointToken(tok.text, param, activeSig);
        if (!ptRes.ok) {
          pushErr(lineNum, tok.col, ptRes.rule, ptRes.message, target);
          ptsOk = false;
        } else {
          points.push(ptRes.value);
        }
      }
      if (!ptsOk || points.length === 0) {
        if (ptsOk && points.length === 0) {
          pushErr(lineNum, first.col, 'syntax_error', 'Automation line requires at least one breakpoint.', target);
        }
        continue;
      }

      points.sort((a, b) => a.beat - b.beat);
      let dupBeat = false;
      for (let p = 1; p < points.length; p++) {
        if (Math.abs(points[p].beat - points[p - 1].beat) <= EPS) {
          pushErr(
            lineNum,
            first.col,
            'invalid_value',
            `Duplicate automation breakpoint at beat ${points[p].beat} on ${target} ${param}.`,
            target,
          );
          dupBeat = true;
          break;
        }
      }
      if (dupBeat) continue;
      if (points[0].curve === 'expression') {
        pushErr(lineNum, first.col, 'invalid_value', 'The first automation point cannot have an incoming expression.', target);
        continue;
      }

      const normalizedPoints: AutoPoint[] = points.map((pt, idx) =>
        idx === 0
          ? { beat: pt.beat, value: pt.value }
          : { beat: pt.beat, value: pt.value, curve: pt.curve ?? 'lin', ...(pt.expression !== undefined ? { expression: pt.expression } : {}) },
      );

      seenAutoKeys.set(autoKey, { line: lineNum, col: first.col });
      result.automation.push({
        line: lineNum,
        col: first.col,
        target,
        targetCol,
        param,
        paramCol,
        points: normalizedPoints,
      });
      continue;
    }

    // A8 Pattern
    if (indent === 0 && first.text === 'pattern') {
      currentParent = null;
      if (tokens.length < 4) {
        pushErr(lineNum, first.col, 'syntax_error', 'Malformed pattern line; expected: pattern <id|+> "<name>" [inst=<id>] len=<dur>.');
        continue;
      }
      const idTok = tokens[1];
      const nameTok = tokens[2];
      if (!isValidId(idTok.text, 'pat')) {
        pushErr(lineNum, idTok.col, 'invalid_value', `Invalid pattern id "${idTok.text}".`, idTok.text);
        continue;
      }
      const nameRes = unquoteString(nameTok.text);
      if (!nameRes.ok) {
        pushErr(lineNum, nameTok.col, nameRes.rule, nameRes.message, idTok.text);
        continue;
      }

      let instrumentId: string | undefined;
      let instCol: number | undefined;
      let lengthBeats: number | null = null;
      let lenCol = 1;
      let notesSummary: { count: number; col: number } | undefined;
      let rangeSummary: { raw: string; col: number } | undefined;
      let ok = true;

      for (let t = 3; t < tokens.length; t++) {
        const tok = tokens[t];
        if (tok.text.startsWith('inst=')) {
          instrumentId = tok.text.slice(5);
          instCol = tok.col + 5;
        } else if (tok.text.startsWith('len=')) {
          lenCol = tok.col + 4;
          const durRes = parseDuration(tok.text.slice(4), activeSig);
          if (!durRes.ok) {
            pushErr(lineNum, lenCol, durRes.rule, durRes.message, idTok.text);
            ok = false;
          } else if (durRes.value <= EPS) {
            pushErr(lineNum, lenCol, 'out_of_range', 'Pattern length must be > 0.', idTok.text);
            ok = false;
          } else {
            lengthBeats = durRes.value;
          }
        } else if (tok.text.startsWith('notes=')) {
          const nStr = tok.text.slice(6);
          if (!/^\d+$/.test(nStr)) {
            pushErr(lineNum, tok.col + 6, 'invalid_value', `Invalid notes summary "${nStr}".`, idTok.text);
            ok = false;
          } else {
            notesSummary = { count: Number(nStr), col: tok.col };
          }
        } else if (tok.text.startsWith('range=')) {
          rangeSummary = { raw: tok.text.slice(6), col: tok.col };
        } else {
          pushErr(lineNum, tok.col, 'syntax_error', `Unknown pattern attribute "${tok.text}".`, idTok.text);
          ok = false;
        }
      }

      if (ok && lengthBeats === null) {
        pushErr(lineNum, first.col, 'syntax_error', 'Pattern line requires len=<dur>.', idTok.text);
        ok = false;
      }
      if (!ok || lengthBeats === null) continue;
      if (!registerId(idTok.text, lineNum, idTok.col)) continue;

      const pattern: ParsedPattern = {
        id: idTok.text,
        line: lineNum,
        col: idTok.col,
        name: nameRes.value,
        ...(instrumentId !== undefined ? { instrumentId, instCol } : {}),
        lengthBeats,
        lenCol,
        ...(notesSummary ? { notesSummary } : {}),
        ...(rangeSummary ? { rangeSummary } : {}),
        notes: [],
      };
      result.patterns.push(pattern);
      currentParent = { kind: 'pattern', pattern };
      continue;
    }

    // Indented children
    if (indent > 0 && currentParent?.kind === 'lane') {
      // A6 Bar grid: |<chars>|
      if (tokens.length === 1 && first.text.startsWith('|') && first.text.endsWith('|') && first.text.length >= 3) {
        currentParent.lane.barGrid = { raw: first.text, line: lineNum, col: first.col };
        continue;
      }

      // A7 Clip: clip <id|+> (pat=<id> | smp=<id>[:<slcId>]) @<pos> len=<dur> [offset=<dur>] [loop] [gain=<dB>]
      if (first.text === 'clip') {
        if (tokens.length < 5) {
          pushErr(lineNum, first.col, 'syntax_error', 'Malformed clip line; expected: clip <id|+> pat=|smp= @<pos> len=<dur>.');
          continue;
        }
        const idTok = tokens[1];
        const srcTok = tokens[2];
        const posTok = tokens[3];

        if (!isValidId(idTok.text, 'clip')) {
          pushErr(lineNum, idTok.col, 'invalid_value', `Invalid clip id "${idTok.text}".`, idTok.text);
          continue;
        }

        let source: ParsedClip['source'] | null = null;
        if (srcTok.text.startsWith('pat=')) {
          const patId = srcTok.text.slice(4);
          if (!patId) {
            pushErr(lineNum, srcTok.col, 'invalid_value', 'Empty pat= reference.', idTok.text);
          } else {
            source = { kind: 'pattern', patternId: patId };
          }
        } else if (srcTok.text.startsWith('smp=')) {
          const smpSpec = srcTok.text.slice(4);
          const [sampleId, sliceId] = smpSpec.split(':');
          if (!sampleId) {
            pushErr(lineNum, srcTok.col, 'invalid_value', 'Empty smp= reference.', idTok.text);
          } else {
            source = sliceId ? { kind: 'sample', sampleId, sliceId } : { kind: 'sample', sampleId };
          }
        } else {
          pushErr(lineNum, srcTok.col, 'invalid_value', `Invalid clip source "${srcTok.text}"; expected pat=<id> or smp=<id>[:<slcId>].`, idTok.text);
        }

        const posRes = parsePos(posTok.text, activeSig);
        if (!posRes.ok) {
          pushErr(lineNum, posTok.col, posRes.rule, posRes.message, idTok.text);
        }

        let lengthBeats: number | null = null;
        let lenCol = 1;
        let offsetBeats = 0;
        let loop = false;
        let gainDb = 0;
        let attrsOk = true;

        for (let t = 4; t < tokens.length; t++) {
          const tok = tokens[t];
          if (tok.text === 'loop') {
            loop = true;
          } else if (tok.text.startsWith('len=')) {
            lenCol = tok.col + 4;
            const durRes = parseDuration(tok.text.slice(4), activeSig);
            if (!durRes.ok) {
              pushErr(lineNum, lenCol, durRes.rule, durRes.message, idTok.text);
              attrsOk = false;
            } else if (durRes.value <= EPS) {
              pushErr(lineNum, lenCol, 'out_of_range', 'Clip length must be > 0.', idTok.text);
              attrsOk = false;
            } else {
              lengthBeats = durRes.value;
            }
          } else if (tok.text.startsWith('offset=')) {
            const offRes = parseDuration(tok.text.slice(7), activeSig);
            if (!offRes.ok) {
              pushErr(lineNum, tok.col + 7, offRes.rule, offRes.message, idTok.text);
              attrsOk = false;
            } else if (offRes.value < -EPS) {
              pushErr(lineNum, tok.col + 7, 'out_of_range', 'Clip offset must be >= 0.', idTok.text);
              attrsOk = false;
            } else {
              offsetBeats = offRes.value;
            }
          } else if (tok.text.startsWith('gain=')) {
            const dbRes = parseDb(tok.text.slice(5));
            if (!dbRes.ok) {
              pushErr(lineNum, tok.col + 5, dbRes.rule, dbRes.message, idTok.text);
              attrsOk = false;
            } else if (dbRes.value < -60 - EPS || dbRes.value > 12 + EPS) {
              pushErr(lineNum, tok.col + 5, 'out_of_range', `Clip gain ${dbRes.value}dB is out of range (-60..+12 dB).`, idTok.text);
              attrsOk = false;
            } else {
              gainDb = dbRes.value;
            }
          } else {
            pushErr(lineNum, tok.col, 'syntax_error', `Unknown clip attribute "${tok.text}".`, idTok.text);
            attrsOk = false;
          }
        }

        if (attrsOk && lengthBeats === null) {
          pushErr(lineNum, first.col, 'syntax_error', 'Clip line requires len=<dur>.', idTok.text);
          attrsOk = false;
        }
        if (!source || !posRes.ok || !attrsOk || lengthBeats === null) continue;
        if (!registerId(idTok.text, lineNum, idTok.col)) continue;

        currentParent.lane.clips.push({
          id: idTok.text,
          laneId: currentParent.lane.id,
          line: lineNum,
          col: first.col,
          source,
          sourceCol: srcTok.col,
          startBeat: posRes.value,
          startCol: posTok.col,
          lengthBeats,
          lenCol,
          offsetBeats,
          loop,
          gainDb,
        });
        continue;
      }
    }

    if (indent > 0 && currentParent?.kind === 'pattern') {
      // A17 Pattern lyrics: lyrics "<text>" (TEXT-FORMATS §8)
      if (first.text === 'lyrics') {
        if (tokens.length !== 2) {
          pushErr(
            lineNum,
            first.col,
            'syntax_error',
            'Malformed lyrics line; expected: lyrics "<text>".',
            currentParent.pattern.id,
          );
          continue;
        }
        if (currentParent.pattern.lyrics !== undefined) {
          pushErr(
            lineNum,
            first.col,
            'duplicate_id',
            `Duplicate lyrics line on pattern "${currentParent.pattern.id}".`,
            currentParent.pattern.id,
          );
          continue;
        }
        const lyricsRes = unquoteString(tokens[1].text);
        if (!lyricsRes.ok) {
          pushErr(lineNum, tokens[1].col, lyricsRes.rule, lyricsRes.message, currentParent.pattern.id);
          continue;
        }
        currentParent.pattern.lyrics = lyricsRes.value;
        currentParent.pattern.lyricsLine = lineNum;
        currentParent.pattern.lyricsCol = first.col;
        continue;
      }

      // A10 Elided notes placeholder: ~notes <patId> <count> elided
      if (first.text === '~notes') {
        if (tokens.length !== 4 || tokens[3].text !== 'elided' || !/^\d+$/.test(tokens[2].text)) {
          pushErr(
            lineNum,
            first.col,
            'elided_readonly',
            'Elided notes placeholder cannot be edited; use "aus arrange --pattern <patId>" to edit notes.',
            currentParent.pattern.id,
          );
          continue;
        }
        currentParent.pattern.elided = {
          patternId: tokens[1].text,
          count: Number(tokens[2].text),
          line: lineNum,
          col: first.col,
        };
        continue;
      }

      // A9 Note: <id|+> <pitch> @<pos> <dur> v<vel>
      if (isValidId(first.text, 'n')) {
        if (tokens.length < 5 || tokens.length > 6) {
          pushErr(lineNum, first.col, 'syntax_error', 'Malformed note line; expected: <id|+> <pitch> @<pos> <dur> v<vel>.', first.text);
          continue;
        }
        const idTok = tokens[0];
        const pitchTok = tokens[1];
        const posTok = tokens[2];
        const durTok = tokens[3];
        const velTok = tokens[4];
        let pitchExpression: string | undefined;
        if (tokens.length === 6) {
          if (!tokens[5].text.startsWith('pitchExpr=')) {
            pushErr(lineNum, tokens[5].col, 'syntax_error', 'Expected pitchExpr=<encoded expression>.', idTok.text);
            continue;
          }
          try { pitchExpression = decodeURIComponent(tokens[5].text.slice(10)); }
          catch { pushErr(lineNum, tokens[5].col, 'invalid_value', 'Invalid encoded pitch expression.', idTok.text); continue; }
        }

        const pitchRes = parsePitch(pitchTok.text);
        if (!pitchRes.ok) pushErr(lineNum, pitchTok.col, pitchRes.rule, pitchRes.message, idTok.text);

        const posRes = parsePos(posTok.text, activeSig);
        if (!posRes.ok) pushErr(lineNum, posTok.col, posRes.rule, posRes.message, idTok.text);

        const durRes = parseDuration(durTok.text, activeSig);
        let durOk = false;
        if (!durRes.ok) {
          pushErr(lineNum, durTok.col, durRes.rule, durRes.message, idTok.text);
        } else if (durRes.value <= EPS) {
          pushErr(lineNum, durTok.col, 'out_of_range', 'Note duration must be > 0.', idTok.text);
        } else {
          durOk = true;
        }

        let velocity: number | null = null;
        if (!velTok.text.startsWith('v')) {
          pushErr(lineNum, velTok.col, 'invalid_value', `Invalid velocity "${velTok.text}"; expected v<0..1>.`, idTok.text);
        } else {
          const v = Number(velTok.text.slice(1));
          if (!Number.isFinite(v)) {
            pushErr(lineNum, velTok.col, 'invalid_value', `Invalid velocity "${velTok.text}".`, idTok.text);
          } else if (v < 0 - EPS || v > 1 + EPS) {
            pushErr(lineNum, velTok.col, 'out_of_range', `Velocity ${v} is out of range (0.00..1.00).`, idTok.text);
          } else {
            velocity = v;
          }
        }

        if (!pitchRes.ok || !posRes.ok || !durOk || !durRes.ok || velocity === null) continue;
        if (!registerId(idTok.text, lineNum, idTok.col)) continue;

        currentParent.pattern.notes.push({
          id: idTok.text,
          patternId: currentParent.pattern.id,
          line: lineNum,
          col: idTok.col,
          pitch: pitchRes.value,
          startBeat: posRes.value,
          durBeats: durRes.value,
          velocity,
          ...(pitchExpression !== undefined ? { pitchExpression } : {}),
        });
        continue;
      }
    }

    // Anything else is a syntax_error
    pushErr(lineNum, first.col, 'syntax_error', `Unrecognized arrangement line starting with "${first.text}".`);
  }

  if (!seenFirstNonComment) {
    pushErr(1, 1, 'unsupported_version', 'Empty arrangement text; expected "@aus-arr 1".');
  }

  return result;
}
