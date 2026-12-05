import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createServerApp } from '../../../server/app';
import type { Pcm, ProjectDoc, ProjectWithAsks, RenderManifest } from '../../shared/contract';
import { encodeWav } from '../library/core/wav';
import { measureLoudness } from '../render/core/loudness';
import perceptionCli from './cli.mjs';
import { estimateKey } from './core/music';
import {
  buildTrackSheetData,
  formatTrackSheet,
  isSheetText,
  readonlySheetFormRefusal,
  type SonicRenderData,
} from './core/describe';

const GOLDEN_DIR = path.join(import.meta.dirname, '__goldens__');
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-describe-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

/**
 * Deterministic 4-bar I-vi-IV-V fixture in C major (C, Am, F, G) at 240 BPM (1 bar = 1.0s).
 */
function makeProgressionFixture(): { doc: ProjectWithAsks; render: SonicRenderData } {
  const doc: ProjectWithAsks = {
    schema: 'aus.project/1',
    slug: 'pop-prog',
    title: 'Pop Progression',
    revision: 7,
    sampleRate: 48000,
    tempo: { bpm: 240, sig: [4, 4] },
    bars: 4,
    nextId: { smp: 2, ins: 3, pat: 4, lane: 4, clip: 5, sec: 3, cmt: 2 },
    samples: [
      {
        id: 'smp1',
        name: 'Drum Loop',
        file: 'media/drums.wav',
        sha256: 'abc123',
        durationSec: 1.0,
        sampleRate: 48000,
        channels: 1,
        slices: [],
        tags: ['drum'],
      },
    ],
    instruments: [
      { id: 'ins1', name: 'Keys Pad', engine: 'subtractive', params: {}, version: 1 },
      { id: 'ins2', name: 'Sub Bass', engine: 'subtractive', params: {}, version: 1 },
    ],
    patterns: [
      {
        id: 'pat1',
        name: 'Chords I-vi-IV-V',
        instrumentId: 'ins1',
        lengthBeats: 16,
        notes: [
          // Bar 1: C major (C4, E4, G4)
          { id: 'n1', pitch: 60, startBeat: 0, durBeats: 3.5, velocity: 0.8 },
          { id: 'n2', pitch: 64, startBeat: 0, durBeats: 3.5, velocity: 0.8 },
          { id: 'n3', pitch: 67, startBeat: 0, durBeats: 3.5, velocity: 0.8 },
          // Bar 2: A minor (A3, C4, E4)
          { id: 'n4', pitch: 57, startBeat: 4, durBeats: 3.5, velocity: 0.8 },
          { id: 'n5', pitch: 60, startBeat: 4, durBeats: 3.5, velocity: 0.8 },
          { id: 'n6', pitch: 64, startBeat: 4, durBeats: 3.5, velocity: 0.8 },
          // Bar 3: F major (F3, A3, C4)
          { id: 'n7', pitch: 53, startBeat: 8, durBeats: 3.5, velocity: 0.85 },
          { id: 'n8', pitch: 57, startBeat: 8, durBeats: 3.5, velocity: 0.85 },
          { id: 'n9', pitch: 60, startBeat: 8, durBeats: 3.5, velocity: 0.85 },
          // Bar 4: G major (G3, B3, D4)
          { id: 'n10', pitch: 55, startBeat: 12, durBeats: 3.5, velocity: 0.85 },
          { id: 'n11', pitch: 59, startBeat: 12, durBeats: 3.5, velocity: 0.85 },
          { id: 'n12', pitch: 62, startBeat: 12, durBeats: 3.5, velocity: 0.85 },
        ],
      },
      {
        id: 'pat2',
        name: 'Bass Line',
        instrumentId: 'ins2',
        lengthBeats: 16,
        notes: [
          { id: 'n13', pitch: 36, startBeat: 0, durBeats: 2, velocity: 0.9 },
          { id: 'n14', pitch: 36, startBeat: 2, durBeats: 1.5, velocity: 0.8 },
          { id: 'n15', pitch: 45, startBeat: 4, durBeats: 2, velocity: 0.9 },
          { id: 'n16', pitch: 45, startBeat: 6, durBeats: 1.5, velocity: 0.8 },
          { id: 'n17', pitch: 41, startBeat: 8, durBeats: 2, velocity: 0.95 },
          { id: 'n18', pitch: 41, startBeat: 10, durBeats: 1.5, velocity: 0.85 },
          { id: 'n19', pitch: 43, startBeat: 12, durBeats: 2, velocity: 0.95 },
          { id: 'n20', pitch: 43, startBeat: 14, durBeats: 1.5, velocity: 0.85 },
        ],
      },
    ],
    sections: [
      { id: 'sec1', name: 'Intro', startBeat: 0, endBeat: 8 },
      { id: 'sec2', name: 'Main', startBeat: 8, endBeat: 16 },
    ],
    lanes: [
      { id: 'lane1', name: 'Keys', kind: 'instrument', instrumentId: 'ins1', gainDb: 0, pan: 0, mute: false, solo: false, stem: 'keys' },
      { id: 'lane2', name: 'Bass', kind: 'instrument', instrumentId: 'ins2', gainDb: 0, pan: 0, mute: false, solo: false, stem: 'bass' },
      { id: 'lane3', name: 'Drums', kind: 'audio', gainDb: 0, pan: 0, mute: false, solo: false, stem: 'drums' },
    ],
    clips: [
      { id: 'clip1', laneId: 'lane1', startBeat: 0, lengthBeats: 16, source: { kind: 'pattern', patternId: 'pat1' }, offsetBeats: 0, loop: false, gainDb: 0 },
      { id: 'clip2', laneId: 'lane2', startBeat: 0, lengthBeats: 16, source: { kind: 'pattern', patternId: 'pat2' }, offsetBeats: 0, loop: false, gainDb: 0 },
      { id: 'clip3', laneId: 'lane3', startBeat: 8, lengthBeats: 8, source: { kind: 'sample', sampleId: 'smp1' }, offsetBeats: 0, loop: true, gainDb: 0 },
    ],
    asks: [
      {
        id: 'cmt1',
        author: { kind: 'owner' },
        createdAt: '2026-01-01T00:00:00.000Z',
        question: 'Lift the chorus entry', context: {}, capturedStill: null,
        status: 'open',
        selection: { kind: 'time_range', startBeat: 8, endBeat: 16, startSec: 2, endSec: 4, laneIds: ['lane3'] },
        revision: 7,
        replies: [],
      },
    ],
  };

  // Synthetic deterministic render audio: 4 bars = 4.0s at 240 BPM (use 16 kHz for ultra-fast deterministic test)
  const sr = 16000;
  const totalFrames = sr * 4;
  const keysCh = new Float32Array(totalFrames);
  const bassCh = new Float32Array(totalFrames);
  const drumsCh = new Float32Array(totalFrames);
  const mixCh = new Float32Array(totalFrames);

  // Fade out final 30ms smoothly so no unintended abrupt-end
  const fadeStart = totalFrames - Math.round(0.03 * sr);
  for (let i = 0; i < totalFrames; i++) {
    const t = i / sr;
    const isMain = t >= 2.0; // bars 3..4
    const fade = i >= fadeStart ? (totalFrames - i) / (totalFrames - fadeStart) : 1;
    // Keys around 523 Hz (quiet in Intro, louder in Main)
    const kAmp = (isMain ? 0.25 : 0.12) * fade;
    keysCh[i] = kAmp * Math.sin(2 * Math.PI * 523.25 * t);
    // Bass around 65.4 Hz
    const bAmp = (isMain ? 0.22 : 0.14) * fade;
    bassCh[i] = bAmp * Math.sin(2 * Math.PI * 65.41 * t);
    // Drums active in bars 3..4 around 1800 Hz
    const dAmp = isMain ? 0.22 * fade : 0;
    drumsCh[i] = dAmp * Math.sin(2 * Math.PI * 1800 * t);
    mixCh[i] = keysCh[i] + bassCh[i] + drumsCh[i];
  }

  const mixPcm: Pcm = { sampleRate: sr, channels: [mixCh, mixCh] };
  const stemPcms = new Map<string, Pcm>([
    ['lane1', { sampleRate: sr, channels: [keysCh, keysCh] }],
    ['keys', { sampleRate: sr, channels: [keysCh, keysCh] }],
    ['lane2', { sampleRate: sr, channels: [bassCh, bassCh] }],
    ['bass', { sampleRate: sr, channels: [bassCh, bassCh] }],
    ['lane3', { sampleRate: sr, channels: [drumsCh, drumsCh] }],
    ['drums', { sampleRate: sr, channels: [drumsCh, drumsCh] }],
  ]);

  const manifest: RenderManifest = {
    schema: 'aus.render/1',
    project: 'pop-prog',
    revision: 7,
    path: 'pop-prog/7/mix.wav',
    durationSec: 4.0,
    sampleRate: sr,
    bitDepth: 24,
    loudnessLufs: -15.0,
    peakDbfs: -4.0,
    stems: [
      { name: 'keys', lane: 'lane1', path: 'pop-prog/7/stems/keys.wav' },
      { name: 'bass', lane: 'lane2', path: 'pop-prog/7/stems/bass.wav' },
      { name: 'drums', lane: 'lane3', path: 'pop-prog/7/stems/drums.wav' },
    ],
    renderedAt: '2026-01-01T00:00:00.000Z',
    sha256: '0000',
  };

  return { doc, render: { manifest, mixPcm, stemPcms } };
}

describe('aus describe (@aus-sheet 1) — T1..T13, harmony, budget, goldens, readonly_form', () => {
  it('describes migrated projects with asks and no comments field', () => {
    const { doc } = makeProgressionFixture();
    expect('comments' in doc).toBe(false);
    const sheet = buildTrackSheetData(doc, { asks: doc.asks });
    expect(sheet.comments).toEqual([expect.objectContaining({ id: 'cmt1', text: 'Lift the chorus entry' })]);
  });
  it('summarizes the configured master processors on one line', () => {
    const { doc } = makeProgressionFixture();
    doc.master = { pump: { source: 'lane2', depth: .6, attackMs: 2, releaseMs: 150 }, punch: { attack: .3, sustain: 0 }, clip: { ceilingDb: -1, knee: .5 } };
    const text = formatTrackSheet(buildTrackSheetData(doc), { detail: 'standard' });
    expect(text).toContain('master: pump=lane2:0.6 punch=0.3:0 clip=-1:0.5');
  });

  it('prefers a lowest and most frequent relative-minor tonic and prints the top two key candidates', () => {
    const notes = [
      ...Array.from({ length: 8 }, (_, i) => ({ laneId: 'lane1', clipId: 'clip1', patternId: 'pat1', pitch: 44, startBeat: i * 2, endBeat: i * 2 + 1.5, durBeats: 1.5, velocity: 0.9, isDrum: false })),
      ...[57, 60, 63, 66, 57, 60, 63, 66].map((pitch, i) => ({ laneId: 'lane1', clipId: 'clip1', patternId: 'pat1', pitch, startBeat: i * 2 + 1, endBeat: i * 2 + 1.5, durBeats: 0.5, velocity: 0.8, isDrum: false })),
    ];
    const key = estimateKey(notes);
    expect(key.tonic).toBe('G#');
    expect(key.mode).toBe('minor');
    expect(key.candidates).toHaveLength(2);
    expect(key.candidates[1]).toMatchObject({ tonic: 'B', mode: 'major' });
    expect(estimateKey([]).candidates).toHaveLength(2);
  });

  it('finds empty-pattern clips and diagnoses a silent render despite symbolic content', () => {
    const { doc, render } = makeProgressionFixture();
    doc.patterns[0].notes = [];
    render.mixPcm.channels.forEach((channel) => channel.fill(0));
    const data = buildTrackSheetData(doc, { render });
    expect(data.findings).toContainEqual({ kind: 'empty-pattern', where: 'clip1', detail: 'pat1' });
    expect(data.findings.find((finding) => finding.kind === 'silence')?.detail).toContain('empty patterns in clips clip1');
    expect(formatTrackSheet(data, { detail: 'standard' })).toContain('empty-pattern clip1 pat1');
  });

  it('computes key (C major), chords (I-vi-IV-V: C Am F G), roles, per-bar energy, findings, and matches golden files', async () => {
    const { doc, render } = makeProgressionFixture();
    const data = buildTrackSheetData(doc, {
      render, asks: doc.asks,
      images: {
        arrangement: 'renders/pop-prog/images/arrangement-r7.png',
        mix: 'renders/pop-prog/images/mix-r7.spectrogram.png',
      },
    });

    expect(data.key.tonic).toBe('C');
    expect(data.key.mode).toBe('major');
    expect(data.key.confidence).toBeGreaterThanOrEqual(0.75);
    expect(data.chords).toEqual([
      { bar: 1, chord: 'C' },
      { bar: 2, chord: 'Am' },
      { bar: 3, chord: 'F' },
      { bar: 4, chord: 'G' },
    ]);
    expect(data.lanes.map((l) => [l.id, l.role])).toEqual([
      ['lane1', 'pad'],
      ['lane2', 'bass'],
      ['lane3', 'drums'],
    ]);
    expect(data.energy).toHaveLength(4);
    expect(data.energy![2].lufs).toBeGreaterThan(data.energy![1].lufs + 3);
    expect(data.findings.some((f) => f.kind === 'level-jump' && f.where === 'bar 3')).toBe(true);

    const summary = formatTrackSheet(data, { detail: 'summary' });
    const standard = formatTrackSheet(data, { detail: 'standard' });
    const full = formatTrackSheet(data, { detail: 'full' });

    if (process.env.UPDATE_GOLDENS === '1') {
      await fs.mkdir(GOLDEN_DIR, { recursive: true });
      await fs.writeFile(path.join(GOLDEN_DIR, 'pop-prog.summary.txt'), summary, 'utf8');
      await fs.writeFile(path.join(GOLDEN_DIR, 'pop-prog.standard.txt'), standard, 'utf8');
      await fs.writeFile(path.join(GOLDEN_DIR, 'pop-prog.full.txt'), full, 'utf8');
    }

    // Golden-file checks (exact byte equality)
    const goldenSummary = await fs.readFile(path.join(GOLDEN_DIR, 'pop-prog.summary.txt'), 'utf8');
    const goldenStandard = await fs.readFile(path.join(GOLDEN_DIR, 'pop-prog.standard.txt'), 'utf8');
    const goldenFull = await fs.readFile(path.join(GOLDEN_DIR, 'pop-prog.full.txt'), 'utf8');

    expect(summary).toBe(goldenSummary.replace(/\r\n/g, '\n'));
    expect(standard).toBe(goldenStandard.replace(/\r\n/g, '\n'));
    expect(full).toBe(goldenFull.replace(/\r\n/g, '\n'));

    // Check every T1..T13 element presence across full
    expect(full).toContain('@aus-sheet 1');
    expect(full).toContain('@track pop-prog rev 7 render 7 bpm 240 sig 4/4 bars 4 dur=4.0s key=C major');
    expect(full).toContain('mix: lufs=');
    expect(full).toContain('section sec1 "Intro" bars 1..3');
    expect(full).toContain('lane lane1 "Keys" instrument');
    expect(full).toContain('grid: bars 1..5 (1 char = 1 beat)');
    expect(full).toContain('chords: 1:C 2:Am 3:F 4:G');
    expect(full).toContain('energy: 1:');
    expect(full).toContain('lane1.melody:');
    expect(full).toContain('findings:');
    expect(full).toContain('images: arrangement=');
    expect(full).toContain('# ▲ cmt1 open bars 3:1..5:1 lane3 "Lift the chorus entry"');
  });

  it('omits sonic lines and emits missing-render notice when unrendered', () => {
    const { doc } = makeProgressionFixture();
    const data = buildTrackSheetData(doc, { render: null });
    const text = formatTrackSheet(data, { detail: 'standard' });

    expect(text).toContain('@track pop-prog rev 7 render none');
    expect(text).toContain('# no render for rev 7 — run aus render');
    expect(text).not.toContain('\nmix: ');
    expect(text).not.toContain('\nenergy: ');
    expect(text).toContain('chords: 1:C 2:Am 3:F 4:G');
  });

  it('declares degradation explicitly under --max-lines and never truncates silently', () => {
    const { doc, render } = makeProgressionFixture();
    const data = buildTrackSheetData(doc, {
      render, asks: doc.asks,
      images: {
        arrangement: 'renders/pop-prog/images/arrangement-r7.png',
        mix: 'renders/pop-prog/images/mix-r7.spectrogram.png',
      },
    });

    // Full is ~23 lines, standard is ~21 lines, summary is ~13 lines -> maxLines 15 degrades full -> summary
    const degraded = formatTrackSheet(data, { detail: 'full', maxLines: 15 });
    const lines = degraded.trimEnd().split('\n');
    expect(lines.length).toBeLessThanOrEqual(15);
    expect(degraded).toContain('# degraded=full->summary (budget 15 lines)');

    // Very tight budget (maxLines 8) declares explicit elision
    const tight = formatTrackSheet(data, { detail: 'standard', maxLines: 8 });
    const tightLines = tight.trimEnd().split('\n');
    expect(tightLines.length).toBeLessThanOrEqual(8);
    expect(tight).toContain('# degraded=standard->summary (budget 8 lines)');
    expect(tight).toMatch(/# elided \d+ lines \(budget 8 lines\)/);
  });

  it('detects sheet text and refuses apply with readonly_form (HTTP 400)', async () => {
    const dir = await makeTempDir();
    const { app, store } = await createServerApp({ workspaceDir: dir });
    await store.create('demo', 'Demo');

    const sampleSheet = '@aus-sheet 1\n@track demo rev 0 render none bpm 120 sig 4/4 bars 4 dur=8.0s key=C major confidence=0.00\n';
    expect(isSheetText(sampleSheet)).toBe(true);
    expect(isSheetText('@aus-arr 1\n')).toBe(false);
    expect(readonlySheetFormRefusal().rule).toBe('readonly_form');

    const resSheet = await app.request('http://localhost/api/projects/demo/text/sheet/apply', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: sampleSheet }),
    });
    expect(resSheet.status).toBe(400);
    const bodySheet = await resSheet.json();
    expect(bodySheet.error).toBe('readonly_form');

    const resPatch = await app.request('http://localhost/api/projects/demo/text/patch/apply', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: sampleSheet }),
    });
    expect(resPatch.status).toBe(400);
    const bodyPatch = await resPatch.json();
    expect(bodyPatch.error).toBe('readonly_form');
  });

  it('serves GET /describe.txt and CLI aus describe end-to-end with rendered audio on disk', async () => {
    const dir = await makeTempDir();
    const { app, ctx, store } = await createServerApp({ workspaceDir: dir });
    await store.create('demo', 'Demo');
    await store.applyOps('demo', {
      expectedRevision: 0,
      actor: { kind: 'agent' },
      ops: [
        { op: 'project.set', bpm: 240, bars: 2 },
        { op: 'instrument.add', name: 'Lead', engine: 'subtractive' },
        { op: 'lane.add', name: 'Lead', kind: 'instrument', instrumentId: 'ins1' },
        { op: 'pattern.add', name: 'Riff', instrumentId: 'ins1', lengthBeats: 8 },
        {
          op: 'note.add',
          patternId: 'pat1',
          notes: [
            { pitch: 60, startBeat: 0, durBeats: 2, velocity: 0.9 },
            { pitch: 64, startBeat: 0, durBeats: 2, velocity: 0.8 },
            { pitch: 67, startBeat: 0, durBeats: 2, velocity: 0.8 },
            { pitch: 55, startBeat: 4, durBeats: 2, velocity: 0.9 },
            { pitch: 59, startBeat: 4, durBeats: 2, velocity: 0.8 },
            { pitch: 62, startBeat: 4, durBeats: 2, velocity: 0.8 },
          ],
        },
        { op: 'clip.add', laneId: 'lane1', startBeat: 0, lengthBeats: 8, source: { kind: 'pattern', patternId: 'pat1' } },
      ],
    });

    // Write a tiny 2-bar (2.0s) rendered mix WAV
    const revDir = path.join(ctx.config.renderRoot, 'demo', '1');
    await fs.mkdir(path.join(revDir, 'stems'), { recursive: true });
    const sr = 16000;
    const pcm = { sampleRate: sr, channels: [new Float32Array(sr * 2), new Float32Array(sr * 2)] };
    for (let i = 0; i < sr * 2; i++) {
      const s = 0.25 * Math.sin((2 * Math.PI * 261.63 * i) / sr);
      pcm.channels[0][i] = s;
      pcm.channels[1][i] = s;
    }
    await fs.writeFile(path.join(revDir, 'mix.wav'), encodeWav(pcm, '24'));
    await fs.writeFile(path.join(revDir, 'stems', 'lead.wav'), encodeWav(pcm, '24'));
    const manifest: RenderManifest = {
      schema: 'aus.render/1',
      project: 'demo',
      revision: 1,
      path: 'demo/1/mix.wav',
      durationSec: 2.0,
      sampleRate: sr,
      bitDepth: 24,
      loudnessLufs: -15,
      peakDbfs: -12,
      stems: [{ name: 'lead', lane: 'lane1', path: 'demo/1/stems/lead.wav' }],
      renderedAt: new Date().toISOString(),
      sha256: 'abc',
    };
    await fs.writeFile(path.join(revDir, 'render.json'), JSON.stringify(manifest));
    await fs.writeFile(path.join(ctx.config.renderRoot, 'demo', 'latest.json'), JSON.stringify(manifest));

    const coldStart = performance.now();
    const coldResponse = await app.request('http://localhost/api/projects/demo/describe.json');
    const cold = await coldResponse.json();
    const coldMs = performance.now() - coldStart;
    const warmStart = performance.now();
    const warmResponse = await app.request('http://localhost/api/projects/demo/describe.json');
    const warm = await warmResponse.json();
    const warmMs = performance.now() - warmStart;
    expect(warm).toEqual(cold);
    const silentPcm = { sampleRate: sr, channels: [new Float32Array(sr * 2), new Float32Array(sr * 2)] };
    await fs.writeFile(path.join(revDir, 'mix.wav'), encodeWav(silentPcm, '24'));
    await fs.writeFile(path.join(ctx.config.renderRoot, 'demo', 'latest.json'), JSON.stringify({ ...manifest, sha256: 'changed' }));
    const changedResponse = await app.request('http://localhost/api/projects/demo/describe.json');
    const changed = await changedResponse.json();
    expect(changed.mix).not.toEqual(cold.mix);
    await fs.writeFile(path.join(revDir, 'mix.wav'), encodeWav(pcm, '24'));
    await fs.writeFile(path.join(ctx.config.renderRoot, 'demo', 'latest.json'), JSON.stringify(manifest));
    console.info(`describe fixture cold=${coldMs.toFixed(1)}ms warm=${warmMs.toFixed(1)}ms`);

    let printedText = '';
    const cliApi = {
      project: 'demo',
      json: false,
      requireProject: () => 'demo',
      async getText(p: string) {
        const res = await app.request(`http://localhost/api/${p}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.text();
      },
      async get(p: string) {
        const res = await app.request(`http://localhost/api/${p}`);
        return res.json();
      },
      print(_v: unknown, human?: string | (() => string)) {
        printedText = typeof human === 'function' ? human() : human ?? '';
      },
      fail(msg: string): never {
        throw new Error(msg);
      },
    };

    await perceptionCli.nouns.describe.verbs.default.run({ _: [], flags: { detail: 'standard' } }, cliApi);
    expect(printedText).toContain('@aus-sheet 1');
    expect(printedText).toContain('@track demo rev 1 render 1');
    expect(printedText).toContain('chords: 1:C 2:G');
    expect(printedText).toContain('energy: 1:');
    // Before running aus look, describe reports no existing images
    expect(printedText).toContain('images: none — run aus look arrangement / aus look mix');

    // Run look mix with full-project --bars 1..3 (2-bar track): filename must match describe
    const mixLookRes = await app.request('http://localhost/api/projects/demo/look/mix', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bars: '1..3', w: 320, h: 160 }),
    });
    expect(mixLookRes.status).toBe(200);
    const mixLookJson = (await mixLookRes.json()) as { path: string };
    expect(mixLookJson.path).toBe('renders/demo/images/mix-r1.spectrogram.png');

    await perceptionCli.nouns.describe.verbs.default.run({ _: [], flags: { detail: 'standard' } }, cliApi);
    expect(printedText).toContain('images: mix=renders/demo/images/mix-r1.spectrogram.png');
    expect(printedText).not.toContain('arrangement=');

    // Run look arrangement with full-project --bars 1..3: both existing images now listed
    const arrLookRes = await app.request('http://localhost/api/projects/demo/look/arrangement', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bars: '1..3', w: 320, h: 160 }),
    });
    expect(arrLookRes.status).toBe(200);
    const arrLookJson = (await arrLookRes.json()) as { path: string };
    expect(arrLookJson.path).toBe('renders/demo/images/arrangement-r1.png');

    await perceptionCli.nouns.describe.verbs.default.run({ _: [], flags: { detail: 'standard' } }, cliApi);
    expect(printedText).toContain(
      'images: arrangement=renders/demo/images/arrangement-r1.png mix=renders/demo/images/mix-r1.spectrogram.png',
    );
  });

  it('spells chords in flat keys using flats (Bb, not A#, in G minor) and reports release tail when render exceeds bar length', () => {
    const { doc, render } = makeProgressionFixture();
    // Rewrite pat1 & pat2 to G minor progression: bar 1 Gm, bar 2 Cm, bar 3 Bb, bar 4 Gm
    doc.patterns[0].notes = [
      // Bar 1: Gm (G3=55, Bb3=58, D4=62)
      { id: 'n1', pitch: 55, startBeat: 0, durBeats: 3.5, velocity: 0.85 },
      { id: 'n2', pitch: 58, startBeat: 0, durBeats: 3.5, velocity: 0.85 },
      { id: 'n3', pitch: 62, startBeat: 0, durBeats: 3.5, velocity: 0.85 },
      // Bar 2: Cm (C4=60, Eb4=63, G4=67)
      { id: 'n4', pitch: 60, startBeat: 4, durBeats: 3.5, velocity: 0.85 },
      { id: 'n5', pitch: 63, startBeat: 4, durBeats: 3.5, velocity: 0.85 },
      { id: 'n6', pitch: 67, startBeat: 4, durBeats: 3.5, velocity: 0.85 },
      // Bar 3: Bb major (Bb3=58, D4=62, F4=65)
      { id: 'n7', pitch: 58, startBeat: 8, durBeats: 3.5, velocity: 0.85 },
      { id: 'n8', pitch: 62, startBeat: 8, durBeats: 3.5, velocity: 0.85 },
      { id: 'n9', pitch: 65, startBeat: 8, durBeats: 3.5, velocity: 0.85 },
      // Bar 4: Gm (G3=55, Bb3=58, D4=62)
      { id: 'n10', pitch: 55, startBeat: 12, durBeats: 3.5, velocity: 0.85 },
      { id: 'n11', pitch: 58, startBeat: 12, durBeats: 3.5, velocity: 0.85 },
      { id: 'n12', pitch: 62, startBeat: 12, durBeats: 3.5, velocity: 0.85 },
    ];
    doc.patterns[1].notes = [
      { id: 'n13', pitch: 43, startBeat: 0, durBeats: 3.5, velocity: 0.9 },
      { id: 'n14', pitch: 36, startBeat: 4, durBeats: 3.5, velocity: 0.9 },
      { id: 'n15', pitch: 46, startBeat: 8, durBeats: 3.5, velocity: 0.9 },
      { id: 'n16', pitch: 43, startBeat: 12, durBeats: 3.5, velocity: 0.9 },
    ];
    // Simulate 1.44s release tail past the 4.0s (4 bars @ 240 bpm) musical length
    render.manifest.durationSec = 5.44;

    const data = buildTrackSheetData(doc, { render });
    expect(data.key.tonic).toBe('G');
    expect(data.key.mode).toBe('minor');
    expect(data.chords).toEqual([
      { bar: 1, chord: 'Gm' },
      { bar: 2, chord: 'Cm' },
      { bar: 3, chord: 'Bb' },
      { bar: 4, chord: 'Gm' },
    ]);
    expect(data.tailSec).toBeCloseTo(1.44, 2);

    const text = formatTrackSheet(data, { detail: 'standard' });
    const chordsLine = text.split('\n').find((l) => l.startsWith('chords:'))!;
    expect(chordsLine).toBe('chords: 1:Gm 2:Cm 3:Bb 4:Gm');
    expect(chordsLine).not.toContain('A#');
    expect(text).toContain('# tail=1.44s (export and render include the release tail)');
  });

  it('limits section energy to the requested bars', () => {
    const {doc,render}=makeProgressionFixture();
    doc.sections=[{id:'whole',name:'Whole',startBeat:0,endBeat:16}];
    for (const channel of render.mixPcm.channels) {
      channel.fill(0.01,0,channel.length/2);
      channel.fill(0.5,channel.length/2);
    }
    const result=buildTrackSheetData(doc,{render,bars:[1,1]});
    const frames=Math.round(render.mixPcm.sampleRate);
    const expected=measureLoudness(render.mixPcm.channels.map(c=>c.subarray(0,frames)),render.mixPcm.sampleRate).loudnessLufs;
    expect(result.sections[0].energyLufs).toBe(Math.round(expected*10)/10);
  });

  it('prints compact automation summaries per lane in standard and summary detail (A20)', () => {
    const { doc, render } = makeProgressionFixture();
    doc.bars = 12;
    doc.automation = [
      {
        target: 'lane2',
        param: 'filter.cutoff',
        points: [
          { beat: 0, value: 180 },
          { beat: 32, value: 6000, curve: 'exp' },
        ],
      },
      {
        target: 'lane2',
        param: 'drive.amount',
        points: [
          { beat: 0, value: 0.2 },
          { beat: 32, value: 0.85, curve: 'exp' },
        ],
      },
    ];

    const data = buildTrackSheetData(doc, { render });
    expect(data.automation).toHaveLength(2);
    expect(data.automation![0].summary).toBe('lane2 filter.cutoff 180→6000Hz bars 1–9 exp');

    const standardText = formatTrackSheet(data, { detail: 'standard' });
    expect(standardText).toContain('auto:\n  lane2 filter.cutoff 180→6000Hz bars 1–9 exp');
    expect(standardText).toContain('  lane2 drive.amount 0.2→0.85 bars 1–9 exp');

    const summaryText = formatTrackSheet(data, { detail: 'summary' });
    expect(summaryText).toContain('auto: lane2 filter.cutoff 180→6000Hz bars 1–9 exp ; lane2 drive.amount 0.2→0.85 bars 1–9 exp');
  });
});
