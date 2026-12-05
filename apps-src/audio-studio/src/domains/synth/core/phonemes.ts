/**
 * Pure TypeScript English text -> syllables -> phonemes engine for the `voice` synth.
 * Hand-written letter-to-sound rules and small override lexicon (no third-party voice data).
 * Deterministic, browser/AudioWorklet-safe (no Node/DOM APIs).
 */

import type { ProjectDoc } from '../../../shared/contract';

export type VowelPhoneme =
  | 'IY'
  | 'IH'
  | 'EH'
  | 'AE'
  | 'AA'
  | 'AO'
  | 'UH'
  | 'UW'
  | 'AH'
  | 'ER'
  | 'EY'
  | 'AY'
  | 'OY'
  | 'AW'
  | 'OW';

export type ConsonantPhoneme =
  | 'P'
  | 'B'
  | 'T'
  | 'D'
  | 'K'
  | 'G'
  | 'F'
  | 'V'
  | 'TH'
  | 'DH'
  | 'S'
  | 'Z'
  | 'SH'
  | 'ZH'
  | 'HH'
  | 'CH'
  | 'JH'
  | 'M'
  | 'N'
  | 'NG'
  | 'L'
  | 'R'
  | 'W'
  | 'Y';

export type Phoneme = VowelPhoneme | ConsonantPhoneme;

export const VOWEL_PHONEME_SET: ReadonlySet<Phoneme> = new Set<VowelPhoneme>([
  'IY',
  'IH',
  'EH',
  'AE',
  'AA',
  'AO',
  'UH',
  'UW',
  'AH',
  'ER',
  'EY',
  'AY',
  'OY',
  'AW',
  'OW',
]);

export function isVowelPhoneme(p: Phoneme): p is VowelPhoneme {
  return VOWEL_PHONEME_SET.has(p);
}

export type LyricToken =
  | {
      kind: 'syllable';
      /** Display text for this syllable (lowercase clean text). */
      text: string;
      /** Parent word text. */
      word: string;
      /** 0-based syllable index within `word`. */
      syllableIndex: number;
      /** Total syllables in `word`. */
      wordSyllables: number;
      /** Phonemes for this syllable. */
      phonemes: Phoneme[];
    }
  | { kind: 'hold' }
  | { kind: 'rest' };

interface LexiconEntry {
  /** Display syllable chunks and their phoneme sequences. */
  syllables: ReadonlyArray<{ text: string; phonemes: readonly Phoneme[] }>;
}

/**
 * Small hand-written English override lexicon for irregular high-frequency words,
 * numbers, and musical/electronic song vocabulary.
 */
const OVERRIDE_LEXICON: Readonly<Record<string, LexiconEntry>> = {
  // Numbers
  zero: { syllables: [{ text: 'ze', phonemes: ['Z', 'IY'] }, { text: 'ro', phonemes: ['R', 'OW'] }] },
  one: { syllables: [{ text: 'one', phonemes: ['W', 'AH', 'N'] }] },
  two: { syllables: [{ text: 'two', phonemes: ['T', 'UW'] }] },
  three: { syllables: [{ text: 'three', phonemes: ['TH', 'R', 'IY'] }] },
  four: { syllables: [{ text: 'four', phonemes: ['F', 'AO', 'R'] }] },
  five: { syllables: [{ text: 'five', phonemes: ['F', 'AY', 'V'] }] },
  six: { syllables: [{ text: 'six', phonemes: ['S', 'IH', 'K', 'S'] }] },
  seven: { syllables: [{ text: 'se', phonemes: ['S', 'EH'] }, { text: 'ven', phonemes: ['V', 'AH', 'N'] }] },
  eight: { syllables: [{ text: 'eight', phonemes: ['EY', 'T'] }] },
  nine: { syllables: [{ text: 'nine', phonemes: ['N', 'AY', 'N'] }] },
  ten: { syllables: [{ text: 'ten', phonemes: ['T', 'EH', 'N'] }] },

  // Common function words & pronouns
  a: { syllables: [{ text: 'a', phonemes: ['AH'] }] },
  an: { syllables: [{ text: 'an', phonemes: ['AE', 'N'] }] },
  the: { syllables: [{ text: 'the', phonemes: ['DH', 'AH'] }] },
  to: { syllables: [{ text: 'to', phonemes: ['T', 'UW'] }] },
  too: { syllables: [{ text: 'too', phonemes: ['T', 'UW'] }] },
  do: { syllables: [{ text: 'do', phonemes: ['D', 'UW'] }] },
  of: { syllables: [{ text: 'of', phonemes: ['AH', 'V'] }] },
  off: { syllables: [{ text: 'off', phonemes: ['AO', 'F'] }] },
  on: { syllables: [{ text: 'on', phonemes: ['AA', 'N'] }] },
  in: { syllables: [{ text: 'in', phonemes: ['IH', 'N'] }] },
  it: { syllables: [{ text: 'it', phonemes: ['IH', 'T'] }] },
  is: { syllables: [{ text: 'is', phonemes: ['IH', 'Z'] }] },
  are: { syllables: [{ text: 'are', phonemes: ['AA', 'R'] }] },
  be: { syllables: [{ text: 'be', phonemes: ['B', 'IY'] }] },
  we: { syllables: [{ text: 'we', phonemes: ['W', 'IY'] }] },
  me: { syllables: [{ text: 'me', phonemes: ['M', 'IY'] }] },
  he: { syllables: [{ text: 'he', phonemes: ['HH', 'IY'] }] },
  she: { syllables: [{ text: 'she', phonemes: ['SH', 'IY'] }] },
  i: { syllables: [{ text: 'i', phonemes: ['AY'] }] },
  my: { syllables: [{ text: 'my', phonemes: ['M', 'AY'] }] },
  you: { syllables: [{ text: 'you', phonemes: ['Y', 'UW'] }] },
  your: { syllables: [{ text: 'your', phonemes: ['Y', 'AO', 'R'] }] },
  our: { syllables: [{ text: 'our', phonemes: ['AW', 'ER'] }] },
  they: { syllables: [{ text: 'they', phonemes: ['DH', 'EY'] }] },
  this: { syllables: [{ text: 'this', phonemes: ['DH', 'IH', 'S'] }] },
  that: { syllables: [{ text: 'that', phonemes: ['DH', 'AE', 'T'] }] },
  all: { syllables: [{ text: 'all', phonemes: ['AO', 'L'] }] },
  for: { syllables: [{ text: 'for', phonemes: ['F', 'AO', 'R'] }] },
  from: { syllables: [{ text: 'from', phonemes: ['F', 'R', 'AH', 'M'] }] },
  with: { syllables: [{ text: 'with', phonemes: ['W', 'IH', 'TH'] }] },
  out: { syllables: [{ text: 'out', phonemes: ['AW', 'T'] }] },
  up: { syllables: [{ text: 'up', phonemes: ['AH', 'P'] }] },
  down: { syllables: [{ text: 'down', phonemes: ['D', 'AW', 'N'] }] },
  no: { syllables: [{ text: 'no', phonemes: ['N', 'OW'] }] },
  so: { syllables: [{ text: 'so', phonemes: ['S', 'OW'] }] },
  go: { syllables: [{ text: 'go', phonemes: ['G', 'OW'] }] },
  now: { syllables: [{ text: 'now', phonemes: ['N', 'AW'] }] },
  know: { syllables: [{ text: 'know', phonemes: ['N', 'OW'] }] },
  new: { syllables: [{ text: 'new', phonemes: ['N', 'UW'] }] },
  who: { syllables: [{ text: 'who', phonemes: ['HH', 'UW'] }] },
  what: { syllables: [{ text: 'what', phonemes: ['W', 'AH', 'T'] }] },
  where: { syllables: [{ text: 'where', phonemes: ['W', 'EH', 'R'] }] },
  when: { syllables: [{ text: 'when', phonemes: ['W', 'EH', 'N'] }] },
  why: { syllables: [{ text: 'why', phonemes: ['W', 'AY'] }] },
  how: { syllables: [{ text: 'how', phonemes: ['HH', 'AW'] }] },
  come: { syllables: [{ text: 'come', phonemes: ['K', 'AH', 'M'] }] },
  some: { syllables: [{ text: 'some', phonemes: ['S', 'AH', 'M'] }] },
  done: { syllables: [{ text: 'done', phonemes: ['D', 'AH', 'N'] }] },
  have: { syllables: [{ text: 'have', phonemes: ['HH', 'AE', 'V'] }] },
  give: { syllables: [{ text: 'give', phonemes: ['G', 'IH', 'V'] }] },
  live: { syllables: [{ text: 'live', phonemes: ['L', 'IH', 'V'] }] },
  love: { syllables: [{ text: 'love', phonemes: ['L', 'AH', 'V'] }] },
  move: { syllables: [{ text: 'move', phonemes: ['M', 'UW', 'V'] }] },
  through: { syllables: [{ text: 'through', phonemes: ['TH', 'R', 'UW'] }] },
  here: { syllables: [{ text: 'here', phonemes: ['HH', 'IH', 'R'] }] },
  there: { syllables: [{ text: 'there', phonemes: ['DH', 'EH', 'R'] }] },
  more: { syllables: [{ text: 'more', phonemes: ['M', 'AO', 'R'] }] },
  just: { syllables: [{ text: 'just', phonemes: ['JH', 'AH', 'S', 'T'] }] },

  // Contractions
  "don't": { syllables: [{ text: "don't", phonemes: ['D', 'OW', 'N', 'T'] }] },
  "can't": { syllables: [{ text: "can't", phonemes: ['K', 'AE', 'N', 'T'] }] },
  "won't": { syllables: [{ text: "won't", phonemes: ['W', 'OW', 'N', 'T'] }] },
  "it's": { syllables: [{ text: "it's", phonemes: ['IH', 'T', 'S'] }] },
  "we're": { syllables: [{ text: "we're", phonemes: ['W', 'IH', 'R'] }] },
  "you're": { syllables: [{ text: "you're", phonemes: ['Y', 'AO', 'R'] }] },
  "i'm": { syllables: [{ text: "i'm", phonemes: ['AY', 'M'] }] },
  "let's": { syllables: [{ text: "let's", phonemes: ['L', 'EH', 'T', 'S'] }] },

  // Vocalizations & interjections
  ah: { syllables: [{ text: 'ah', phonemes: ['AA'] }] },
  oh: { syllables: [{ text: 'oh', phonemes: ['OW'] }] },
  ooh: { syllables: [{ text: 'ooh', phonemes: ['UW'] }] },
  oo: { syllables: [{ text: 'oo', phonemes: ['UW'] }] },
  ee: { syllables: [{ text: 'ee', phonemes: ['IY'] }] },
  eh: { syllables: [{ text: 'eh', phonemes: ['EH'] }] },
  uh: { syllables: [{ text: 'uh', phonemes: ['AH'] }] },
  yeah: { syllables: [{ text: 'yeah', phonemes: ['Y', 'AE'] }] },
  hey: { syllables: [{ text: 'hey', phonemes: ['HH', 'EY'] }] },
  la: { syllables: [{ text: 'la', phonemes: ['L', 'AA'] }] },
  da: { syllables: [{ text: 'da', phonemes: ['D', 'AA'] }] },
  na: { syllables: [{ text: 'na', phonemes: ['N', 'AA'] }] },
  ba: { syllables: [{ text: 'ba', phonemes: ['B', 'AA'] }] },

  // Greetings, electronic & song vocabulary
  hello: { syllables: [{ text: 'hel', phonemes: ['HH', 'EH'] }, { text: 'lo', phonemes: ['L', 'OW'] }] },
  world: { syllables: [{ text: 'world', phonemes: ['W', 'ER', 'L', 'D'] }] },
  word: { syllables: [{ text: 'word', phonemes: ['W', 'ER', 'D'] }] },
  work: { syllables: [{ text: 'work', phonemes: ['W', 'ER', 'K'] }] },
  robot: { syllables: [{ text: 'ro', phonemes: ['R', 'OW'] }, { text: 'bot', phonemes: ['B', 'AA', 'T'] }] },
  rock: { syllables: [{ text: 'rock', phonemes: ['R', 'AA', 'K'] }] },
  lock: { syllables: [{ text: 'lock', phonemes: ['L', 'AA', 'K'] }] },
  lift: { syllables: [{ text: 'lift', phonemes: ['L', 'IH', 'F', 'T'] }] },
  around: { syllables: [{ text: 'a', phonemes: ['AH'] }, { text: 'round', phonemes: ['R', 'AW', 'N', 'D'] }] },
  sound: { syllables: [{ text: 'sound', phonemes: ['S', 'AW', 'N', 'D'] }] },
  voice: { syllables: [{ text: 'voice', phonemes: ['V', 'OY', 'S'] }] },
  music: { syllables: [{ text: 'mu', phonemes: ['M', 'Y', 'UW'] }, { text: 'sic', phonemes: ['Z', 'IH', 'K'] }] },
  house: { syllables: [{ text: 'house', phonemes: ['HH', 'AW', 'S'] }] },
  dance: { syllables: [{ text: 'dance', phonemes: ['D', 'AE', 'N', 'S'] }] },
  touch: { syllables: [{ text: 'touch', phonemes: ['T', 'AH', 'CH'] }] },
  feel: { syllables: [{ text: 'feel', phonemes: ['F', 'IY', 'L'] }] },
  groove: { syllables: [{ text: 'groove', phonemes: ['G', 'R', 'UW', 'V'] }] },
  beat: { syllables: [{ text: 'beat', phonemes: ['B', 'IY', 'T'] }] },
  time: { syllables: [{ text: 'time', phonemes: ['T', 'AY', 'M'] }] },
  night: { syllables: [{ text: 'night', phonemes: ['N', 'AY', 'T'] }] },
  light: { syllables: [{ text: 'light', phonemes: ['L', 'AY', 'T'] }] },
  bright: { syllables: [{ text: 'bright', phonemes: ['B', 'R', 'AY', 'T'] }] },
  high: { syllables: [{ text: 'high', phonemes: ['HH', 'AY'] }] },
  sky: { syllables: [{ text: 'sky', phonemes: ['S', 'K', 'AY'] }] },
  fly: { syllables: [{ text: 'fly', phonemes: ['F', 'L', 'AY'] }] },
  harder: { syllables: [{ text: 'har', phonemes: ['HH', 'AA', 'R'] }, { text: 'der', phonemes: ['D', 'ER'] }] },
  better: { syllables: [{ text: 'bet', phonemes: ['B', 'EH', 'T'] }, { text: 'ter', phonemes: ['T', 'ER'] }] },
  faster: { syllables: [{ text: 'fas', phonemes: ['F', 'AE', 'S'] }, { text: 'ter', phonemes: ['T', 'ER'] }] },
  stronger: { syllables: [{ text: 'stron', phonemes: ['S', 'T', 'R', 'AO', 'NG'] }, { text: 'ger', phonemes: ['G', 'ER'] }] },
  together: {
    syllables: [
      { text: 'to', phonemes: ['T', 'UW'] },
      { text: 'ge', phonemes: ['G', 'EH'] },
      { text: 'ther', phonemes: ['DH', 'ER'] },
    ],
  },
  forever: {
    syllables: [
      { text: 'for', phonemes: ['F', 'AO', 'R'] },
      { text: 'e', phonemes: ['EH'] },
      { text: 'ver', phonemes: ['V', 'ER'] },
    ],
  },
  vocoder: {
    syllables: [
      { text: 'vo', phonemes: ['V', 'OW'] },
      { text: 'co', phonemes: ['K', 'OW'] },
      { text: 'der', phonemes: ['D', 'ER'] },
    ],
  },
  talkbox: {
    syllables: [
      { text: 'talk', phonemes: ['T', 'AO', 'K'] },
      { text: 'box', phonemes: ['B', 'AA', 'K', 'S'] },
    ],
  },
  human: { syllables: [{ text: 'hu', phonemes: ['HH', 'Y', 'UW'] }, { text: 'man', phonemes: ['M', 'AH', 'N'] }] },
  machine: { syllables: [{ text: 'ma', phonemes: ['M', 'AH'] }, { text: 'chine', phonemes: ['SH', 'IY', 'N'] }] },
  electric: {
    syllables: [
      { text: 'e', phonemes: ['IY'] },
      { text: 'lec', phonemes: ['L', 'EH', 'K'] },
      { text: 'tric', phonemes: ['T', 'R', 'IH', 'K'] },
    ],
  },
  digital: {
    syllables: [
      { text: 'di', phonemes: ['D', 'IH'] },
      { text: 'gi', phonemes: ['JH', 'IH'] },
      { text: 'tal', phonemes: ['T', 'AH', 'L'] },
    ],
  },
  tonight: { syllables: [{ text: 'to', phonemes: ['T', 'UW'] }, { text: 'night', phonemes: ['N', 'AY', 'T'] }] },
  after: { syllables: [{ text: 'af', phonemes: ['AE', 'F'] }, { text: 'ter', phonemes: ['T', 'ER'] }] },
  over: { syllables: [{ text: 'o', phonemes: ['OW'] }, { text: 'ver', phonemes: ['V', 'ER'] }] },
  under: { syllables: [{ text: 'un', phonemes: ['AH', 'N'] }, { text: 'der', phonemes: ['D', 'ER'] }] },
  never: { syllables: [{ text: 'ne', phonemes: ['N', 'EH'] }, { text: 'ver', phonemes: ['V', 'ER'] }] },
  every: { syllables: [{ text: 'ev', phonemes: ['EH', 'V'] }, { text: 'ry', phonemes: ['R', 'IY'] }] },
  body: { syllables: [{ text: 'bo', phonemes: ['B', 'AA'] }, { text: 'dy', phonemes: ['D', 'IY'] }] },
  ready: { syllables: [{ text: 'rea', phonemes: ['R', 'EH'] }, { text: 'dy', phonemes: ['D', 'IY'] }] },
  party: { syllables: [{ text: 'par', phonemes: ['P', 'AA', 'R'] }, { text: 'ty', phonemes: ['T', 'IY'] }] },
  energy: {
    syllables: [
      { text: 'en', phonemes: ['EH', 'N'] },
      { text: 'er', phonemes: ['ER'] },
      { text: 'gy', phonemes: ['JH', 'IY'] },
    ],
  },
  techno: { syllables: [{ text: 'tech', phonemes: ['T', 'EH', 'K'] }, { text: 'no', phonemes: ['N', 'OW'] }] },
  disco: { syllables: [{ text: 'dis', phonemes: ['D', 'IH', 'S'] }, { text: 'co', phonemes: ['K', 'OW'] }] },
  funky: { syllables: [{ text: 'fun', phonemes: ['F', 'AH', 'NG'] }, { text: 'ky', phonemes: ['K', 'IY'] }] },
  super: { syllables: [{ text: 'su', phonemes: ['S', 'UW'] }, { text: 'per', phonemes: ['P', 'ER'] }] },
  power: { syllables: [{ text: 'pow', phonemes: ['P', 'AW'] }, { text: 'er', phonemes: ['ER'] }] },
  future: { syllables: [{ text: 'fu', phonemes: ['F', 'Y', 'UW'] }, { text: 'ture', phonemes: ['CH', 'ER'] }] },
  rhythm: { syllables: [{ text: 'rhy', phonemes: ['R', 'IH'] }, { text: 'thm', phonemes: ['DH', 'AH', 'M'] }] },
  signal: { syllables: [{ text: 'sig', phonemes: ['S', 'IH', 'G'] }, { text: 'nal', phonemes: ['N', 'AH', 'L'] }] },
  system: { syllables: [{ text: 'sys', phonemes: ['S', 'IH', 'S'] }, { text: 'tem', phonemes: ['T', 'AH', 'M'] }] },
  people: { syllables: [{ text: 'peo', phonemes: ['P', 'IY'] }, { text: 'ple', phonemes: ['P', 'AH', 'L'] }] },
  little: { syllables: [{ text: 'lit', phonemes: ['L', 'IH', 'T'] }, { text: 'tle', phonemes: ['T', 'AH', 'L'] }] },
  water: { syllables: [{ text: 'wa', phonemes: ['W', 'AO'] }, { text: 'ter', phonemes: ['T', 'ER'] }] },
  fire: { syllables: [{ text: 'fi', phonemes: ['F', 'AY'] }, { text: 're', phonemes: ['ER'] }] },
  heart: { syllables: [{ text: 'heart', phonemes: ['HH', 'AA', 'R', 'T'] }] },
  soul: { syllables: [{ text: 'soul', phonemes: ['S', 'OW', 'L'] }] },
  mind: { syllables: [{ text: 'mind', phonemes: ['M', 'AY', 'N', 'D'] }] },
  hands: { syllables: [{ text: 'hands', phonemes: ['HH', 'AE', 'N', 'D', 'Z'] }] },
  eyes: { syllables: [{ text: 'eyes', phonemes: ['AY', 'Z'] }] },
  words: { syllables: [{ text: 'words', phonemes: ['W', 'ER', 'D', 'Z'] }] },
  sing: { syllables: [{ text: 'sing', phonemes: ['S', 'IH', 'NG'] }] },
  song: { syllables: [{ text: 'song', phonemes: ['S', 'AO', 'NG'] }] },
  bring: { syllables: [{ text: 'bring', phonemes: ['B', 'R', 'IH', 'NG'] }] },
  good: { syllables: [{ text: 'good', phonemes: ['G', 'UH', 'D'] }] },
  could: { syllables: [{ text: 'could', phonemes: ['K', 'UH', 'D'] }] },
  would: { syllables: [{ text: 'would', phonemes: ['W', 'UH', 'D'] }] },
  should: { syllables: [{ text: 'should', phonemes: ['SH', 'UH', 'D'] }] },
  put: { syllables: [{ text: 'put', phonemes: ['P', 'UH', 'T'] }] },
  push: { syllables: [{ text: 'push', phonemes: ['P', 'UH', 'SH'] }] },
  pull: { syllables: [{ text: 'pull', phonemes: ['P', 'UH', 'L'] }] },
  full: { syllables: [{ text: 'full', phonemes: ['F', 'UH', 'L'] }] },
  walk: { syllables: [{ text: 'walk', phonemes: ['W', 'AO', 'K'] }] },
  talk: { syllables: [{ text: 'talk', phonemes: ['T', 'AO', 'K'] }] },
  call: { syllables: [{ text: 'call', phonemes: ['K', 'AO', 'L'] }] },
  fall: { syllables: [{ text: 'fall', phonemes: ['F', 'AO', 'L'] }] },
  hold: { syllables: [{ text: 'hold', phonemes: ['HH', 'OW', 'L', 'D'] }] },
  cold: { syllables: [{ text: 'cold', phonemes: ['K', 'OW', 'L', 'D'] }] },
  gold: { syllables: [{ text: 'gold', phonemes: ['G', 'OW', 'L', 'D'] }] },
  old: { syllables: [{ text: 'old', phonemes: ['OW', 'L', 'D'] }] },
  break: { syllables: [{ text: 'break', phonemes: ['B', 'R', 'EY', 'K'] }] },
  great: { syllables: [{ text: 'great', phonemes: ['G', 'R', 'EY', 'T'] }] },
  head: { syllables: [{ text: 'head', phonemes: ['HH', 'EH', 'D'] }] },
  dead: { syllables: [{ text: 'dead', phonemes: ['D', 'EH', 'D'] }] },
  said: { syllables: [{ text: 'said', phonemes: ['S', 'EH', 'D'] }] },
  check: { syllables: [{ text: 'check', phonemes: ['CH', 'EH', 'K'] }] },
  turn: { syllables: [{ text: 'turn', phonemes: ['T', 'ER', 'N'] }] },
  burn: { syllables: [{ text: 'burn', phonemes: ['B', 'ER', 'N'] }] },
  first: { syllables: [{ text: 'first', phonemes: ['F', 'ER', 'S', 'T'] }] },
  pulse: { syllables: [{ text: 'pulse', phonemes: ['P', 'AH', 'L', 'S'] }] },
  bass: { syllables: [{ text: 'bass', phonemes: ['B', 'EY', 'S'] }] },
  drop: { syllables: [{ text: 'drop', phonemes: ['D', 'R', 'AA', 'P'] }] },
  stop: { syllables: [{ text: 'stop', phonemes: ['S', 'T', 'AA', 'P'] }] },
  clock: { syllables: [{ text: 'clock', phonemes: ['K', 'L', 'AA', 'K'] }] },
  shock: { syllables: [{ text: 'shock', phonemes: ['SH', 'AA', 'K'] }] },
  run: { syllables: [{ text: 'run', phonemes: ['R', 'AH', 'N'] }] },
  sun: { syllables: [{ text: 'sun', phonemes: ['S', 'AH', 'N'] }] },
  fun: { syllables: [{ text: 'fun', phonemes: ['F', 'AH', 'N'] }] },
  day: { syllables: [{ text: 'day', phonemes: ['D', 'EY'] }] },
  way: { syllables: [{ text: 'way', phonemes: ['W', 'EY'] }] },
  say: { syllables: [{ text: 'say', phonemes: ['S', 'EY'] }] },
  play: { syllables: [{ text: 'play', phonemes: ['P', 'L', 'EY'] }] },
  stay: { syllables: [{ text: 'stay', phonemes: ['S', 'T', 'EY'] }] },
  make: { syllables: [{ text: 'make', phonemes: ['M', 'EY', 'K'] }] },
  take: { syllables: [{ text: 'take', phonemes: ['T', 'EY', 'K'] }] },
  wake: { syllables: [{ text: 'wake', phonemes: ['W', 'EY', 'K'] }] },
  shake: { syllables: [{ text: 'shake', phonemes: ['SH', 'EY', 'K'] }] },
  wave: { syllables: [{ text: 'wave', phonemes: ['W', 'EY', 'V'] }] },
  space: { syllables: [{ text: 'space', phonemes: ['S', 'P', 'EY', 'S'] }] },
  face: { syllables: [{ text: 'face', phonemes: ['F', 'EY', 'S'] }] },
  place: { syllables: [{ text: 'place', phonemes: ['P', 'L', 'EY', 'S'] }] },
  free: { syllables: [{ text: 'free', phonemes: ['F', 'R', 'IY'] }] },
  see: { syllables: [{ text: 'see', phonemes: ['S', 'IY'] }] },
  dream: { syllables: [{ text: 'dream', phonemes: ['D', 'R', 'IY', 'M'] }] },
  stream: { syllables: [{ text: 'stream', phonemes: ['S', 'T', 'R', 'IY', 'M'] }] },
  deep: { syllables: [{ text: 'deep', phonemes: ['D', 'IY', 'P'] }] },
  keep: { syllables: [{ text: 'keep', phonemes: ['K', 'IY', 'P'] }] },
  sleep: { syllables: [{ text: 'sleep', phonemes: ['S', 'L', 'IY', 'P'] }] },
  loop: { syllables: [{ text: 'loop', phonemes: ['L', 'UW', 'P'] }] },
  cool: { syllables: [{ text: 'cool', phonemes: ['K', 'UW', 'L'] }] },
  moon: { syllables: [{ text: 'moon', phonemes: ['M', 'UW', 'N'] }] },
  soon: { syllables: [{ text: 'soon', phonemes: ['S', 'UW', 'N'] }] },
  boom: { syllables: [{ text: 'boom', phonemes: ['B', 'UW', 'M'] }] },
  zoom: { syllables: [{ text: 'zoom', phonemes: ['Z', 'UW', 'M'] }] },
  room: { syllables: [{ text: 'room', phonemes: ['R', 'UW', 'M'] }] },
  true: { syllables: [{ text: 'true', phonemes: ['T', 'R', 'UW'] }] },
  blue: { syllables: [{ text: 'blue', phonemes: ['B', 'L', 'UW'] }] },
  flow: { syllables: [{ text: 'flow', phonemes: ['F', 'L', 'OW'] }] },
  glow: { syllables: [{ text: 'glow', phonemes: ['G', 'L', 'OW'] }] },
  slow: { syllables: [{ text: 'slow', phonemes: ['S', 'L', 'OW'] }] },
  show: { syllables: [{ text: 'show', phonemes: ['SH', 'OW'] }] },
  low: { syllables: [{ text: 'low', phonemes: ['L', 'OW'] }] },
  star: { syllables: [{ text: 'star', phonemes: ['S', 'T', 'AA', 'R'] }] },
  far: { syllables: [{ text: 'far', phonemes: ['F', 'AA', 'R'] }] },
  dark: { syllables: [{ text: 'dark', phonemes: ['D', 'AA', 'R', 'K'] }] },
  spark: { syllables: [{ text: 'spark', phonemes: ['S', 'P', 'AA', 'R', 'K'] }] },
};

const VALID_ONSETS = new Set([
  'bl', 'br', 'ch', 'cl', 'cr', 'dr', 'fl', 'fr', 'gh', 'gl', 'gr', 'kn',
  'ph', 'pl', 'pr', 'qu', 'sc', 'sh', 'sk', 'sl', 'sm', 'sn', 'sp', 'st',
  'sw', 'th', 'tr', 'tw', 'wh', 'wr', 'scr', 'shr', 'spl', 'spr', 'str', 'thr',
]);

function isOrthoVowel(ch: string, index: number, word: string): boolean {
  if (ch === 'a' || ch === 'e' || ch === 'i' || ch === 'o' || ch === 'u') return true;
  if (ch === 'y' && index > 0 && !isOrthoVowelSimple(word[index - 1])) return true;
  return false;
}

function isOrthoVowelSimple(ch: string): boolean {
  return ch === 'a' || ch === 'e' || ch === 'i' || ch === 'o' || ch === 'u';
}

/**
 * Rule-based English orthographic syllabifier for words not in the override lexicon.
 * Splits a clean lowercase alphabetic word into 1+ syllables using vowel clusters
 * and maximal valid English onsets.
 */
export function syllabifyWord(rawWord: string): string[] {
  const word = rawWord.toLowerCase().replace(/[^a-z']/g, '');
  if (!word) return [];
  if (word.length <= 3) return [word];

  // Locate vowel clusters [start, end)
  const clusters: Array<{ start: number; end: number }> = [];
  let i = 0;
  while (i < word.length) {
    if (isOrthoVowel(word[i], i, word)) {
      const start = i;
      i++;
      while (i < word.length && isOrthoVowel(word[i], i, word)) {
        i++;
      }
      clusters.push({ start, end: i });
    } else {
      i++;
    }
  }

  // Drop silent trailing 'e' cluster when there is an earlier vowel (e.g. "make", "time", "house")
  // Keep "-le" syllabic endings like "table", "little"
  if (clusters.length > 1) {
    const last = clusters[clusters.length - 1];
    if (last.start === word.length - 1 && word[last.start] === 'e') {
      const prevCh = word[last.start - 1];
      const prevPrevCh = word[last.start - 2];
      const isSyllabicLe = prevCh === 'l' && prevPrevCh !== undefined && !isOrthoVowelSimple(prevPrevCh);
      if (!isSyllabicLe) {
        clusters.pop();
      }
    }
  }

  // Drop silent '-ed' when not preceded by t/d (e.g. "locked", "jumped")
  if (clusters.length > 1 && word.endsWith('ed') && word.length > 3) {
    const last = clusters[clusters.length - 1];
    const before = word[word.length - 3];
    if (last.start === word.length - 2 && before !== 't' && before !== 'd') {
      clusters.pop();
    }
  }

  if (clusters.length <= 1) return [word];

  const splits: number[] = [];
  for (let c = 0; c < clusters.length - 1; c++) {
    const consStart = clusters[c].end;
    const consEnd = clusters[c + 1].start;
    const cons = word.slice(consStart, consEnd);
    if (cons.length <= 1) {
      splits.push(consStart);
    } else if (cons.length === 2) {
      if (VALID_ONSETS.has(cons)) {
        splits.push(consStart);
      } else {
        splits.push(consStart + 1);
      }
    } else {
      const last3 = cons.slice(-3);
      const last2 = cons.slice(-2);
      if (VALID_ONSETS.has(last3)) {
        splits.push(consEnd - 3);
      } else if (VALID_ONSETS.has(last2)) {
        splits.push(consEnd - 2);
      } else {
        splits.push(consEnd - 1);
      }
    }
  }

  const out: string[] = [];
  let prev = 0;
  for (const sp of splits) {
    if (sp > prev) {
      out.push(word.slice(prev, sp));
      prev = sp;
    }
  }
  if (prev < word.length) {
    out.push(word.slice(prev));
  }
  return out.length > 0 ? out : [word];
}

/**
 * Pure rule-based English letter-to-sound converter for a single syllable or word.
 * Always emits at least one vowel phoneme so every syllable has a resonant nucleus.
 */
export function rulesToPhonemes(raw: string): Phoneme[] {
  const s = raw.toLowerCase().replace(/[^a-z]/g, '');
  if (!s) return ['AH'];

  const out: Phoneme[] = [];
  const len = s.length;

  // Detect silent final 'e' (VCe pattern: e.g. "make", "time", "code", "tune")
  const hasSilentFinalE =
    len >= 3 &&
    s[len - 1] === 'e' &&
    !isOrthoVowelSimple(s[len - 2]) &&
    s[len - 2] !== 'l' &&
    /[aeiou]/.test(s.slice(0, len - 2));

  const effectiveLen = hasSilentFinalE ? len - 1 : len;

  let i = 0;
  while (i < effectiveLen) {
    const rest = s.slice(i, effectiveLen);
    const ch = s[i];
    const next = i + 1 < effectiveLen ? s[i + 1] : '';
    const next2 = i + 2 < effectiveLen ? s[i + 2] : '';

    // 4-letter / 3-letter suffixes & trigraphs
    if (rest.startsWith('tion')) {
      out.push('SH', 'AH', 'N');
      i += 4;
      continue;
    }
    if (rest.startsWith('sion')) {
      out.push('ZH', 'AH', 'N');
      i += 4;
      continue;
    }
    if (rest.startsWith('ough')) {
      out.push('OW');
      i += 4;
      continue;
    }
    if (rest.startsWith('igh')) {
      out.push('AY');
      i += 3;
      continue;
    }
    if (rest.startsWith('tch')) {
      out.push('CH');
      i += 3;
      continue;
    }
    if (rest.startsWith('dge')) {
      out.push('JH');
      i += 3;
      continue;
    }
    if (rest.startsWith('ear')) {
      out.push('IH', 'R');
      i += 3;
      continue;
    }
    if (rest.startsWith('air')) {
      out.push('EH', 'R');
      i += 3;
      continue;
    }
    if (rest.startsWith('eer')) {
      out.push('IH', 'R');
      i += 3;
      continue;
    }

    // Consonant digraphs
    if (ch === 'c' && next === 'h') {
      out.push('CH');
      i += 2;
      continue;
    }
    if (ch === 's' && next === 'h') {
      out.push('SH');
      i += 2;
      continue;
    }
    if (ch === 't' && next === 'h') {
      // Initial "th" in short function-like stems vs voiceless dental fricative
      out.push('TH');
      i += 2;
      continue;
    }
    if (ch === 'p' && next === 'h') {
      out.push('F');
      i += 2;
      continue;
    }
    if (ch === 'w' && next === 'h') {
      out.push('W');
      i += 2;
      continue;
    }
    if (ch === 'n' && next === 'g') {
      out.push('NG');
      i += 2;
      continue;
    }
    if (ch === 'c' && next === 'k') {
      out.push('K');
      i += 2;
      continue;
    }
    if (ch === 'q' && next === 'u') {
      out.push('K', 'W');
      i += 2;
      continue;
    }
    if (ch === 'k' && next === 'n' && i === 0) {
      out.push('N');
      i += 2;
      continue;
    }
    if (ch === 'w' && next === 'r' && i === 0) {
      out.push('R');
      i += 2;
      continue;
    }
    if (ch === 'g' && next === 'h') {
      if (i === 0) out.push('G');
      i += 2;
      continue;
    }

    // Vowel digraphs
    if (ch === 'e' && next === 'e') {
      out.push('IY');
      i += 2;
      continue;
    }
    if (ch === 'e' && next === 'a') {
      out.push('IY');
      i += 2;
      continue;
    }
    if (ch === 'o' && next === 'o') {
      out.push('UW');
      i += 2;
      continue;
    }
    if (ch === 'a' && (next === 'i' || next === 'y')) {
      out.push('EY');
      i += 2;
      continue;
    }
    if (ch === 'a' && (next === 'u' || next === 'w')) {
      out.push('AO');
      i += 2;
      continue;
    }
    if (ch === 'o' && (next === 'a' || next === 'e')) {
      out.push('OW');
      i += 2;
      continue;
    }
    if (ch === 'o' && (next === 'i' || next === 'y')) {
      out.push('OY');
      i += 2;
      continue;
    }
    if (ch === 'o' && next === 'u') {
      out.push('AW');
      i += 2;
      continue;
    }
    if (ch === 'o' && next === 'w') {
      // Word-final -ow mostly OW ("glow", "slow", "know"); before n/l/d often AW
      out.push(next2 === 'n' || next2 === 'l' || next2 === 'd' ? 'AW' : 'OW');
      i += 2;
      continue;
    }
    if (ch === 'e' && (next === 'w' || next === 'u')) {
      out.push('UW');
      i += 2;
      continue;
    }
    if (ch === 'u' && (next === 'e' || next === 'i')) {
      out.push('UW');
      i += 2;
      continue;
    }
    if (ch === 'i' && next === 'e') {
      out.push(i + 2 === effectiveLen ? 'AY' : 'IY');
      i += 2;
      continue;
    }
    if (ch === 'e' && next === 'i') {
      out.push('EY');
      i += 2;
      continue;
    }
    if (ch === 'e' && next === 'y') {
      out.push(i + 2 === effectiveLen ? 'IY' : 'EY');
      i += 2;
      continue;
    }

    // R-colored vowels
    if (next === 'r' && (ch === 'a' || ch === 'e' || ch === 'i' || ch === 'o' || ch === 'u')) {
      if (ch === 'a') {
        out.push('AA', 'R');
      } else if (ch === 'o') {
        out.push('AO', 'R');
      } else {
        out.push('ER');
      }
      i += 2;
      continue;
    }

    // Double consonant collapse
    if (next === ch && !isOrthoVowelSimple(ch)) {
      i += 1;
      continue;
    }

    // Single vowels (accounting for silent final 'e' lengthening or open syllable at end)
    const isStressedBeforeFinalE = hasSilentFinalE && i === effectiveLen - 2;
    const isOpenFinal = i === effectiveLen - 1 && effectiveLen >= 2;
    if (ch === 'a') {
      if (isStressedBeforeFinalE) out.push('EY');
      else if (next === 'l' && (next2 === 'l' || next2 === '' || next2 === 'k')) out.push('AO');
      else if (isOpenFinal) out.push('AA');
      else out.push('AE');
      i += 1;
      continue;
    }
    if (ch === 'e') {
      if (isStressedBeforeFinalE || isOpenFinal) out.push('IY');
      else out.push('EH');
      i += 1;
      continue;
    }
    if (ch === 'i') {
      if (isStressedBeforeFinalE) out.push('AY');
      else if (isOpenFinal) out.push('IY');
      else out.push('IH');
      i += 1;
      continue;
    }
    if (ch === 'o') {
      if (isStressedBeforeFinalE || isOpenFinal) out.push('OW');
      else out.push('AA');
      i += 1;
      continue;
    }
    if (ch === 'u') {
      if (isStressedBeforeFinalE || isOpenFinal) out.push('UW');
      else out.push('AH');
      i += 1;
      continue;
    }
    if (ch === 'y') {
      if (i === 0) out.push('Y');
      else if (i === effectiveLen - 1) out.push(effectiveLen <= 3 ? 'AY' : 'IY');
      else out.push('IH');
      i += 1;
      continue;
    }

    // Single consonants
    switch (ch) {
      case 'b': out.push('B'); break;
      case 'c': out.push(next === 'e' || next === 'i' || next === 'y' ? 'S' : 'K'); break;
      case 'd': out.push('D'); break;
      case 'f': out.push('F'); break;
      case 'g': out.push(next === 'e' || next === 'i' || next === 'y' ? 'JH' : 'G'); break;
      case 'h': out.push('HH'); break;
      case 'j': out.push('JH'); break;
      case 'k': out.push('K'); break;
      case 'l': out.push('L'); break;
      case 'm': out.push('M'); break;
      case 'n': out.push('N'); break;
      case 'p': out.push('P'); break;
      case 'q': out.push('K'); break;
      case 'r': out.push('R'); break;
      case 's': out.push('S'); break;
      case 't': out.push('T'); break;
      case 'v': out.push('V'); break;
      case 'w': out.push('W'); break;
      case 'x': out.push('K', 'S'); break;
      case 'z': out.push('Z'); break;
    }
    i += 1;
  }

  // Ensure every syllable contains at least one vowel nucleus
  if (!out.some(isVowelPhoneme)) {
    out.push('AH');
  }
  return out;
}

/**
 * Convert a single syllable token text to its phoneme sequence.
 */
export function syllableToPhonemes(syllable: string): Phoneme[] {
  const cleaned = syllable.trim().toLowerCase().replace(/^[^a-z0-9']+|[^a-z0-9']+$/g, '');
  if (!cleaned) return ['AA'];
  const lex = OVERRIDE_LEXICON[cleaned];
  if (lex) {
    const flat: Phoneme[] = [];
    for (const s of lex.syllables) {
      for (const p of s.phonemes) flat.push(p);
    }
    return flat.length > 0 ? flat : ['AA'];
  }
  return rulesToPhonemes(cleaned);
}

/**
 * Parse a lyric string into an ordered stream of syllable, hold ('-'), and rest ('_') tokens.
 *
 * Rules:
 * - Whitespace separates words/control tokens.
 * - Standalone `-` holds the previous vowel across the next note.
 * - Standalone `_` marks a rest (silences that note).
 * - Hyphens inside a word (`ro-bot`) split explicit syllables.
 * - Multi-syllable words without hyphens are split via the override lexicon or English syllabifier.
 * - Punctuation (`,.!?;:"()[]`) is ignored.
 */
export function parseLyricsToTokens(lyrics: string | undefined | null): LyricToken[] {
  if (!lyrics || !lyrics.trim()) return [];
  const rawTokens = lyrics.trim().split(/\s+/).filter(Boolean);
  const out: LyricToken[] = [];

  for (const raw of rawTokens) {
    if (raw === '-' || raw === '--') {
      out.push({ kind: 'hold' });
      continue;
    }
    if (raw === '_') {
      out.push({ kind: 'rest' });
      continue;
    }

    // Strip leading/trailing punctuation while keeping internal hyphens and apostrophes
    const stripped = raw.replace(/^[^a-zA-Z0-9_-]+|[^a-zA-Z0-9_-]+$/g, '');
    if (!stripped) continue;
    if (stripped === '-' || stripped === '--') {
      out.push({ kind: 'hold' });
      continue;
    }
    if (stripped === '_') {
      out.push({ kind: 'rest' });
      continue;
    }

    const lower = stripped.toLowerCase();

    // Explicit hyphenation inside word (e.g. "ro-bot", "hel-lo")
    if (lower.includes('-')) {
      const parts = lower.split('-').filter((p) => p.length > 0);
      const cleanWord = parts.join('');
      const lexWhole = OVERRIDE_LEXICON[cleanWord];
      for (let idx = 0; idx < parts.length; idx++) {
        const part = parts[idx];
        const phonemes =
          lexWhole && lexWhole.syllables.length === parts.length
            ? [...lexWhole.syllables[idx].phonemes]
            : syllableToPhonemes(part);
        out.push({
          kind: 'syllable',
          text: part,
          word: cleanWord,
          syllableIndex: idx,
          wordSyllables: parts.length,
          phonemes,
        });
      }
      continue;
    }

    // Override lexicon lookup (supports multi-syllable words with exact syllable splits)
    const lex = OVERRIDE_LEXICON[lower];
    if (lex) {
      const count = lex.syllables.length;
      for (let idx = 0; idx < count; idx++) {
        const entry = lex.syllables[idx];
        out.push({
          kind: 'syllable',
          text: entry.text,
          word: lower,
          syllableIndex: idx,
          wordSyllables: count,
          phonemes: [...entry.phonemes],
        });
      }
      continue;
    }

    // Rule-based syllabifier + LTS rules
    const syls = syllabifyWord(lower);
    for (let idx = 0; idx < syls.length; idx++) {
      const syl = syls[idx];
      out.push({
        kind: 'syllable',
        text: syl,
        word: lower,
        syllableIndex: idx,
        wordSyllables: syls.length,
        phonemes: rulesToPhonemes(syl),
      });
    }
  }

  return out;
}

export interface AssignedNoteLyric {
  /** Token assigned to this note, or null if no lyrics are present. */
  token: LyricToken | null;
  /** Literal lyric string passed into NoteEvent.lyric ('-' for hold, syllable text for syllable, undefined for rest/none). */
  lyric?: string;
  /** Previous sung syllable text so glides and '-' holds transition smoothly. */
  prevLyric?: string;
  /** True when the note maps to '_' (rest) and should remain silent. */
  isRest: boolean;
}

/**
 * Assign lyric tokens to a time-sorted sequence of notes.
 * Simultaneous chord notes (start time within `groupEps`) share the same syllable onset
 * so polyphonic chords (e.g. `vocoder-choir`) sing the same syllable in harmony.
 * When a pattern has more note onsets than lyric tokens, tokens cycle from the start.
 */
export function assignLyricsToNotes<T>(
  notes: readonly T[],
  getStartTime: (note: T) => number,
  lyrics: string | undefined | null,
  groupEps = 1e-4,
): AssignedNoteLyric[] {
  const tokens = parseLyricsToTokens(lyrics);
  if (tokens.length === 0 || notes.length === 0) {
    return notes.map(() => ({ token: null, isRest: false }));
  }

  // Build stable time-sorted index order
  const indices = notes.map((_, idx) => idx);
  indices.sort((a, b) => getStartTime(notes[a]) - getStartTime(notes[b]) || a - b);

  // Group simultaneous notes into chordal onsets
  const groups: number[][] = [];
  for (const idx of indices) {
    const t = getStartTime(notes[idx]);
    const lastGroup = groups[groups.length - 1];
    if (lastGroup && Math.abs(t - getStartTime(notes[lastGroup[0]])) <= groupEps) {
      lastGroup.push(idx);
    } else {
      groups.push([idx]);
    }
  }

  const assigned: AssignedNoteLyric[] = new Array(notes.length);
  let lastSungSyllable: string | undefined;

  for (let g = 0; g < groups.length; g++) {
    const token = tokens[g % tokens.length];
    let entry: AssignedNoteLyric;

    if (token.kind === 'rest') {
      entry = { token, isRest: true };
    } else if (token.kind === 'hold') {
      entry = {
        token,
        lyric: '-',
        prevLyric: lastSungSyllable,
        isRest: false,
      };
    } else {
      entry = {
        token,
        lyric: token.text,
        prevLyric: lastSungSyllable,
        isRest: false,
      };
      lastSungSyllable = token.text;
    }

    for (const noteIdx of groups[g]) {
      assigned[noteIdx] = entry;
    }
  }

  return assigned;
}

export interface BarLyricEntry {
  bar: number;
  text: string;
}

/**
 * Extract per-bar sung words/syllables for a lane over 1-based inclusive [startBar..endBar].
 * Used by both `aus describe` and `aus listen` so agents can "hear" exact lyric placement.
 */
export function extractLaneLyricsPerBar(
  doc: ProjectDoc,
  laneId: string,
  startBar: number,
  endBar: number,
): BarLyricEntry[] {
  const bpb = doc.tempo.sig[0] > 0 ? doc.tempo.sig[0] : 4;
  const fromBeat = (startBar - 1) * bpb;
  const toBeat = endBar * bpb;
  const EPS = 1e-6;

  const patternById = new Map(doc.patterns.map((p) => [p.id, p]));
  const events: Array<{ absBeat: number; token: LyricToken }> = [];

  for (const clip of doc.clips) {
    if (clip.laneId !== laneId || clip.source.kind !== 'pattern') continue;
    const pat = patternById.get(clip.source.patternId);
    if (!pat || !pat.lyrics?.trim() || pat.lengthBeats <= 0 || pat.notes.length === 0) continue;

    const clipStart = clip.startBeat;
    const clipLen = clip.lengthBeats;
    const clipEnd = clipStart + clipLen;
    if (clipEnd <= fromBeat + EPS || clipStart >= toBeat - EPS) continue;

    const sortedNotes = [...pat.notes].sort(
      (a, b) => a.startBeat - b.startBeat || a.pitch - b.pitch || a.id.localeCompare(b.id),
    );
    const assigned = assignLyricsToNotes(sortedNotes, (n) => n.startBeat, pat.lyrics);

    // Deduplicate simultaneous chord notes per pattern cycle
    const onsets: Array<{ startBeat: number; token: LyricToken }> = [];
    for (let i = 0; i < sortedNotes.length; i++) {
      const a = assigned[i];
      if (!a.token) continue;
      const last = onsets[onsets.length - 1];
      if (last && Math.abs(sortedNotes[i].startBeat - last.startBeat) <= 1e-4) continue;
      onsets.push({ startBeat: sortedNotes[i].startBeat, token: a.token });
    }

    const patLen = pat.lengthBeats;
    const offset = clip.offsetBeats || 0;
    const maxCycles = clip.loop ? Math.ceil((clipLen + offset) / patLen) : 1;

    for (let cycle = 0; cycle < maxCycles; cycle++) {
      const cycleBase = cycle * patLen - offset;
      for (const onset of onsets) {
        const localStart = cycleBase + onset.startBeat;
        if (localStart < -EPS || localStart >= clipLen - EPS) continue;
        const absBeat = clipStart + localStart;
        if (absBeat < fromBeat - EPS || absBeat >= toBeat - EPS) continue;
        events.push({ absBeat, token: onset.token });
      }
    }
  }

  if (events.length === 0) return [];
  events.sort((a, b) => a.absBeat - b.absBeat);

  const byBar = new Map<number, LyricToken[]>();
  for (const ev of events) {
    const bar = Math.floor((ev.absBeat + EPS) / bpb) + 1;
    if (bar < startBar || bar > endBar) continue;
    let list = byBar.get(bar);
    if (!list) {
      list = [];
      byBar.set(bar, list);
    }
    list.push(ev.token);
  }

  const result: BarLyricEntry[] = [];
  for (let bar = startBar; bar <= endBar; bar++) {
    const toks = byBar.get(bar);
    if (!toks || toks.length === 0) continue;
    const parts: string[] = [];
    for (let i = 0; i < toks.length; i++) {
      const tok = toks[i];
      if (tok.kind === 'rest') {
        parts.push('_');
      } else if (tok.kind === 'hold') {
        parts.push('-');
      } else {
        // Rejoin consecutive syllables of the same multi-syllable word with a hyphen ("hel-lo")
        const prev = i > 0 ? toks[i - 1] : undefined;
        if (
          prev &&
          prev.kind === 'syllable' &&
          prev.word === tok.word &&
          tok.syllableIndex === prev.syllableIndex + 1 &&
          parts.length > 0
        ) {
          parts[parts.length - 1] = `${parts[parts.length - 1]}-${tok.text}`;
        } else {
          parts.push(tok.text);
        }
      }
    }
    if (parts.length > 0) {
      result.push({ bar, text: parts.join(' ') });
    }
  }

  return result;
}
