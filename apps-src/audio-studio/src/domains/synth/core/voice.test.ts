import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createServerApp } from '../../../../server/app';
import type { Instrument, ProjectDoc } from '../../../shared/contract';
import { computeStft, downmixToMono } from '../../analysis/core/stft';
import { buildTrackSheetData, formatTrackSheet } from '../../perception/core/describe';
import { renderProject } from '../../render/core/mix';
import { scheduleProject } from '../../render/core/schedule';
import sequencerCli from '../../sequencer/cli.mjs';
import synthCli from '../cli.mjs';
import { VOWEL_FORMANTS } from './formants';
import { parseAndDiffPatch, printPatch } from './patch-text';
import { assignLyricsToNotes, parseLyricsToTokens, syllableToPhonemes } from './phonemes';
import { findBuiltInPreset } from './presets';
import { BUILT_IN_ENGINE_MAP, BUILT_IN_ENGINES, defaultParamsForEngine } from './registry';
import { encodeWav24, parseNotesString, renderNotes, type RenderNote } from './render-notes';

const SR = 48000;
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-voice-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function sha256(bytes: Uint8Array): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function rmsDb(buf: Float32Array, start = 0, end = buf.length): number {
  let sum = 0;
  const n = Math.max(1, end - start);
  for (let i = start; i < end; i++) {
    sum += buf[i] * buf[i];
  }
  const rms = Math.sqrt(sum / n);
  return rms > 1e-12 ? 20 * Math.log10(rms) : -120;
}

/**
 * Estimate dominant spectral peak frequency inside [loHz, hiHz] using the existing
 * analysis core's STFT (`computeStft`), averaged over the syllable's steady-state frames.
 */
function measureFormantBandPeakHz(
  mono: Float32Array,
  sampleRate: number,
  startSec: number,
  endSec: number,
  loHz: number,
  hiHz: number,
): number {
  const s = Math.max(0, Math.round(startSec * sampleRate));
  const e = Math.min(mono.length, Math.round(endSec * sampleRate));
  const slice = mono.subarray(s, e);
  const stft = computeStft(slice, sampleRate, { frameSize: 2048, hopSize: 512 });

  const binHz = sampleRate / stft.frameSize;
  const avgPower = new Float64Array(stft.numBins);
  for (let f = 0; f < stft.numFrames; f++) {
    const p = stft.powers[f];
    for (let k = 0; k < stft.numBins; k++) {
      avgPower[k] += p[k];
    }
  }

  // Smooth power spectrum across ±3 bins (~±70 Hz) to recover the formant envelope over F0 harmonics
  const smooth = new Float64Array(stft.numBins);
  const halfWin = 3;
  for (let k = 0; k < stft.numBins; k++) {
    let acc = 0;
    let wSum = 0;
    for (let d = -halfWin; d <= halfWin; d++) {
      const idx = k + d;
      if (idx >= 0 && idx < stft.numBins) {
        const w = halfWin + 1 - Math.abs(d);
        acc += avgPower[idx] * w;
        wSum += w;
      }
    }
    smooth[k] = wSum > 0 ? acc / wSum : 0;
  }

  const kLo = Math.max(1, Math.floor(loHz / binHz));
  const kHi = Math.min(stft.numBins - 1, Math.ceil(hiHz / binHz));
  let bestBin = kLo;
  let bestVal = -1;
  for (let k = kLo; k <= kHi; k++) {
    if (smooth[k] > bestVal) {
      bestVal = smooth[k];
      bestBin = k;
    }
  }
  return bestBin * binHz;
}

function makeVoiceInstrument(overrides: Record<string, any> = {}): Instrument {
  const engine = BUILT_IN_ENGINE_MAP.get('voice')!;
  return {
    id: 'ins_voice',
    name: 'Test voice',
    engine: 'voice',
    params: {
      ...defaultParamsForEngine(engine),
      ...overrides,
    },
    version: 1,
  };
}

function makeCliApi(app: { request: (input: string, init?: RequestInit) => Response | Promise<Response> }, project: string) {
  const printed: Array<{ value: unknown; text: string }> = [];
  const api = {
    project,
    cwd: process.cwd(),
    actor: { kind: 'agent', label: 'test' },
    json: false,
    requireProject() {
      return project;
    },
    async get(p: string) {
      const res = await app.request(`http://localhost/api/${p}`);
      const data = await res.json();
      if (!res.ok) throw Object.assign(new Error(data?.message ?? 'GET failed'), { status: res.status, body: data });
      return data;
    },
    async post(p: string, body?: unknown) {
      const res = await app.request(`http://localhost/api/${p}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
      const data = await res.json();
      if (!res.ok) throw Object.assign(new Error(data?.message ?? 'POST failed'), { status: res.status, body: data });
      return data;
    },
    async postBytes(p: string, body?: unknown) {
      const res = await app.request(`http://localhost/api/${p}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw Object.assign(new Error((data as { message?: string })?.message ?? 'POST failed'), { status: res.status, body: data });
      }
      return new Uint8Array(await res.arrayBuffer());
    },
    async ops(opsList: unknown[], opts?: { dryRun?: boolean }) {
      const doc = await api.get(`projects/${encodeURIComponent(project)}`);
      return api.post(`projects/${encodeURIComponent(project)}/ops`, {
        expectedRevision: doc.revision,
        actor: api.actor,
        ops: opsList,
        dryRun: Boolean(opts?.dryRun),
      });
    },
    print(value: unknown, human?: string | (() => string)) {
      const text = typeof human === 'function' ? human() : human ?? JSON.stringify(value);
      printed.push({ value, text });
    },
    fail(message: string, code = 1): never {
      throw Object.assign(new Error(message), { exitCode: code });
    },
  };
  return { api, printed };
}

describe('Robot voice engine, phonemes, presets, and intelligibility', () => {
  it('registers built-in voice engine with required params and round-trips @aus-patch 1', () => {
    const voice = BUILT_IN_ENGINE_MAP.get('voice');
    expect(voice).toBeDefined();
    expect(voice!.builtIn).toBe(true);
    expect(BUILT_IN_ENGINES.some((e) => e.kind === 'voice')).toBe(true);

    const paramPaths = new Set(voice!.params.map((p) => p.path));
    for (const required of ['formantShift', 'buzz', 'talkbox', 'glideMs', 'consonant', 'vibrato', 'amp.env', 'amp.gain']) {
      expect(paramPaths.has(required), `missing param ${required}`).toBe(true);
    }

    const inst = makeVoiceInstrument({ formantShift: -2, buzz: 0.85, talkbox: 0.9, glideMs: 24, consonant: 0.5, vibrato: 0.2 });
    const doc: ProjectDoc = {
      schema: 'aus.project/1',
      slug: 'vox-test',
      title: 'Vox',
      revision: 3,
      sampleRate: SR,
      tempo: { bpm: 120, sig: [4, 4] },
      bars: 4,
      nextId: { ins: 1 },
      samples: [],
      instruments: [inst],
      patterns: [],
      sections: [],
      lanes: [],
      clips: [],

    };
    const printed = printPatch(doc, inst, voice!, { detail: 'full', doc: true });
    expect(printed).toContain('formantShift: -2st');
    expect(printed).toContain('glideMs: 24ms');
    const diff = parseAndDiffPatch(printed, doc, (k) => BUILT_IN_ENGINE_MAP.get(k));
    expect(diff.ok).toBe(true);
    if (diff.ok) {
      expect(diff.ops).toHaveLength(0);
    }
  });

  it('ships robot-talkbox, vocoder-choir, and chant-mono presets that render audibly', () => {
    for (const id of ['robot-talkbox', 'vocoder-choir', 'chant-mono'] as const) {
      const preset = findBuiltInPreset(id);
      expect(preset, `preset ${id} missing`).toBeDefined();
      expect(preset!.engine).toBe('voice');
      const inst = makeVoiceInstrument(preset!.params);
      const rendered = renderNotes(
        inst,
        [
          { pitch: 48, startSec: 0, durSec: 0.45, velocity: 0.9 },
          { pitch: 52, startSec: 0.5, durSec: 0.45, velocity: 0.9 },
        ],
        { sampleRate: SR, durationSec: 1.0, lyrics: 'hello' },
      );
      expect(rmsDb(rendered.left)).toBeGreaterThan(-35);
    }
  });

  it('converts English lyrics to syllables/phonemes and handles "-", "_", and chord sharing', () => {
    expect(syllableToPhonemes('one')).toEqual(['W', 'AH', 'N']);
    expect(syllableToPhonemes('two')).toEqual(['T', 'UW']);
    expect(syllableToPhonemes('three')).toEqual(['TH', 'R', 'IY']);
    expect(syllableToPhonemes('four')).toEqual(['F', 'AO', 'R']);

    const tokens = parseLyricsToTokens('hello - _ ro-bot');
    expect(tokens.map((t) => (t.kind === 'syllable' ? t.text : t.kind))).toEqual([
      'hel',
      'lo',
      'hold',
      'rest',
      'ro',
      'bot',
    ]);

    // Chord notes at identical start time share one syllable
    const chordNotes = [
      { startBeat: 0, pitch: 48 },
      { startBeat: 0, pitch: 52 },
      { startBeat: 0, pitch: 55 },
      { startBeat: 2, pitch: 50 },
      { startBeat: 2, pitch: 53 },
    ];
    const assigned = assignLyricsToNotes(chordNotes, (n) => n.startBeat, 'hello');
    expect(assigned[0].lyric).toBe('hel');
    expect(assigned[1].lyric).toBe('hel');
    expect(assigned[2].lyric).toBe('hel');
    expect(assigned[3].lyric).toBe('lo');
    expect(assigned[4].lyric).toBe('lo');

    // '_' rest silences the note while '-' holds the previous vowel audibly
    const inst = makeVoiceInstrument({ talkbox: 0.9, glideMs: 15 });
    const rendered = renderNotes(
      inst,
      [
        { pitch: 48, startSec: 0.0, durSec: 0.35, velocity: 0.9 },
        { pitch: 48, startSec: 0.5, durSec: 0.35, velocity: 0.9 },
        { pitch: 48, startSec: 1.0, durSec: 0.35, velocity: 0.9 },
      ],
      { sampleRate: SR, durationSec: 1.5, lyrics: 'three - _' },
    );
    expect(rmsDb(rendered.left, Math.round(0.1 * SR), Math.round(0.3 * SR))).toBeGreaterThan(-35);
    expect(rmsDb(rendered.left, Math.round(0.6 * SR), Math.round(0.8 * SR))).toBeGreaterThan(-35);
    // Rest window (after previous note's short release finishes) is silent
    expect(rmsDb(rendered.left, Math.round(1.15 * SR), Math.round(1.35 * SR))).toBeLessThan(-60);
  });

  it('intelligibility check: "one two three four" vowel F1/F2 regions track textbook targets via analysis core', () => {
    const inst = makeVoiceInstrument({
      formantShift: 0,
      buzz: 0.85,
      talkbox: 0.95,
      glideMs: 18,
      consonant: 0.35,
      vibrato: 0,
      'amp.gain': -4,
      'amp.env': { a: 0.005, d: 0.05, s: 0.95, r: 0.06, curve: 'exp' },
    });

    // Baritone fundamental C3 (130.8 Hz) provides dense harmonic spacing for crisp formant peaks
    const notes: RenderNote[] = [
      { pitch: 48, startSec: 0.0, durSec: 0.46, velocity: 0.95 },
      { pitch: 48, startSec: 0.5, durSec: 0.46, velocity: 0.95 },
      { pitch: 48, startSec: 1.0, durSec: 0.46, velocity: 0.95 },
      { pitch: 48, startSec: 1.5, durSec: 0.46, velocity: 0.95 },
    ];

    const rendered = renderNotes(inst, notes, {
      sampleRate: SR,
      durationSec: 2.05,
      lyrics: 'one two three four',
    });

    const mono = downmixToMono({ sampleRate: SR, channels: [rendered.left, rendered.right] });

    // Steady-state vowel windows (middle 35%..72% of each 0.46s note)
    const syllables: Array<{
      word: string;
      startSec: number;
      endSec: number;
      targetF1: number;
      targetF2: number;
      f1Window: [number, number];
      f2Window: [number, number];
    }> = [
      { word: 'one', startSec: 0.16, endSec: 0.34, targetF1: VOWEL_FORMANTS.AH.f[0], targetF2: VOWEL_FORMANTS.AH.f[1], f1Window: [420, 880], f2Window: [920, 1550] },
      { word: 'two', startSec: 0.66, endSec: 0.84, targetF1: VOWEL_FORMANTS.UW.f[0], targetF2: VOWEL_FORMANTS.UW.f[1], f1Window: [180, 520], f2Window: [650, 1250] },
      { word: 'three', startSec: 1.16, endSec: 1.34, targetF1: VOWEL_FORMANTS.IY.f[0], targetF2: VOWEL_FORMANTS.IY.f[1], f1Window: [180, 520], f2Window: [1800, 2700] },
      { word: 'four', startSec: 1.66, endSec: 1.84, targetF1: VOWEL_FORMANTS.AO.f[0], targetF2: VOWEL_FORMANTS.AO.f[1], f1Window: [380, 740], f2Window: [740, 1180] },
    ];

    const measured: Record<string, { f1: number; f2: number }> = {};
    for (const s of syllables) {
      const f1 = measureFormantBandPeakHz(mono, SR, s.startSec, s.endSec, s.f1Window[0], s.f1Window[1]);
      const f2 = measureFormantBandPeakHz(mono, SR, s.startSec, s.endSec, s.f2Window[0], s.f2Window[1]);
      measured[s.word] = { f1, f2 };

      // Peaks must land within ~180 Hz (F1) / ~240 Hz (F2) of the textbook vowel target (accounting for 131 Hz harmonic grid)
      expect(Math.abs(f1 - s.targetF1), `${s.word} F1=${f1.toFixed(0)}Hz vs target ${s.targetF1}Hz`).toBeLessThan(180);
      expect(Math.abs(f2 - s.targetF2), `${s.word} F2=${f2.toFixed(0)}Hz vs target ${s.targetF2}Hz`).toBeLessThan(240);
    }

    // Cross-vowel acoustic separation checks
    expect(measured.three.f2).toBeGreaterThan(measured.two.f2 + 1000); // IY vs UW front/back contrast
    expect(measured.one.f1).toBeGreaterThan(measured.two.f1 + 180); // AH vs UW open/close contrast
    expect(measured.four.f1).toBeGreaterThan(measured.three.f1 + 150); // AO vs IY open/close contrast
  });

  it('determinism check: produces byte-identical 24-bit WAV across two renders', () => {
    const preset = findBuiltInPreset('robot-talkbox')!;
    const inst = makeVoiceInstrument(preset.params);
    const { notes, totalBeats } = parseNotesString('C3:1,D3:1,E3:1,G3:1', 120);
    const durSec = (totalBeats * 60) / 120;

    const r1 = renderNotes(inst, notes, { sampleRate: SR, durationSec: durSec, lyrics: 'one two three four' });
    const r2 = renderNotes(inst, notes, { sampleRate: SR, durationSec: durSec, lyrics: 'one two three four' });

    const wav1 = encodeWav24(r1.left, r1.right, SR);
    const wav2 = encodeWav24(r2.left, r2.right, SR);

    expect(wav1.byteLength).toBeGreaterThan(44);
    expect(wav1.byteLength).toBe(wav2.byteLength);
    expect(sha256(wav1)).toBe(sha256(wav2));
    expect(Buffer.compare(Buffer.from(wav1), Buffer.from(wav2))).toBe(0);
  });

  it('end-to-end CLI & render: aus pattern lyrics, aus instrument play --lyrics, aus describe & aus listen words per bar', async () => {
    const dir = await makeTempDir();
    const { app, store, ctx } = await createServerApp({ workspaceDir: dir });
    await store.create('voxdemo', 'Vox Demo');
    const { api, printed } = makeCliApi(app, 'voxdemo');

    // 1. Create robot-talkbox instrument via CLI
    await synthCli.nouns.instrument.verbs.new.run({ _: [], flags: { preset: 'robot-talkbox', name: 'Lead Vox' } }, api);

    // 2. Preview via `aus instrument play <ins> --lyrics "hello world" --notes C4,D4 --out ...`
    const outWav = path.join(dir, 'preview.wav');
    await synthCli.nouns.instrument.verbs.play.run(
      { _: ['ins1'], flags: { lyrics: 'hello world', notes: 'C4,D4', out: outWav } },
      api,
    );
    const wavBuf = await fs.readFile(outWav);
    expect(wavBuf.byteLength).toBeGreaterThan(44);
    expect(wavBuf.subarray(0, 4).toString('ascii')).toBe('RIFF');

    // 3. Create pattern, add notes, set lyrics via `aus pattern lyrics pat1 "one two three four"`
    await api.ops([
      { op: 'project.set', bpm: 120, bars: 2 },
      { op: 'pattern.add', name: 'Vox Hook', lengthBeats: 8, instrumentId: 'ins1' },
      {
        op: 'note.add',
        patternId: 'pat1',
        notes: [
          { pitch: 48, startBeat: 0, durBeats: 2, velocity: 0.9 },
          { pitch: 50, startBeat: 2, durBeats: 2, velocity: 0.9 },
          { pitch: 52, startBeat: 4, durBeats: 2, velocity: 0.9 },
          { pitch: 55, startBeat: 6, durBeats: 2, velocity: 0.9 },
        ],
      },
      { op: 'lane.add', name: 'Robot vocal', kind: 'instrument', instrumentId: 'ins1' },
      { op: 'clip.add', laneId: 'lane1', startBeat: 0, lengthBeats: 8, source: { kind: 'pattern', patternId: 'pat1' } },
    ]);

    await sequencerCli.nouns.pattern.verbs.lyrics.run({ _: ['pat1', 'one two three four'], flags: {} }, api);
    const doc = await store.get('voxdemo');
    expect(doc.patterns[0].lyrics).toBe('one two three four');

    // 4. Verify scheduleProject attaches lyrics to scheduled notes and renderProject is deterministic
    const sched = scheduleProject(doc);
    expect(sched.notes.map((n) => n.lyric)).toEqual(['one', 'two', 'three', 'four']);

    const createVoice = ctx.services['synth.createVoice']!;
    const renderA = await renderProject(doc, { stems: true }, { createVoice });
    const renderB = await renderProject(doc, { stems: true }, { createVoice });
    expect(sha256(renderA.mix)).toBe(sha256(renderB.mix));

    // 5. Verify `aus describe` prints words per bar
    const sheetData = buildTrackSheetData(doc);
    expect(sheetData.lanes[0].lyrics).toEqual([
      { bar: 1, text: 'one two' },
      { bar: 2, text: 'three four' },
    ]);
    const sheetText = formatTrackSheet(sheetData, { detail: 'standard' });
    expect(sheetText).toContain('lyrics:');
    expect(sheetText).toContain('lane1 1:"one two" 2:"three four"');

    // 6. Save, render via server endpoint, and verify `aus listen` prints words per bar
    const renderRes = await app.request('http://localhost/api/projects/voxdemo/render', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ wait: true }),
    });
    expect(renderRes.status).toBe(200);

    const listenRes = await app.request('http://localhost/api/projects/voxdemo/listen?detail=standard');
    expect(listenRes.status).toBe(200);
    const listenText = await listenRes.text();
    expect(listenText).toContain('lyrics:');
    expect(listenText).toContain('1:"one two" 2:"three four"');

    // 7. Clear lyrics via `aus pattern lyrics pat1 --clear`
    await sequencerCli.nouns.pattern.verbs.lyrics.run({ _: ['pat1'], flags: { clear: true } }, api);
    const docAfterClear = await store.get('voxdemo');
    expect(docAfterClear.patterns[0].lyrics).toBeUndefined();
    expect(printed.length).toBeGreaterThan(0);
  });
});
