import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createServerApp } from '../../../server/app';
import { encodeWav } from '../library/core/wav';
import { analysePcm, analysePcmWithFeatures } from './core/analyse';
import {
  formatAnalysisText,
  formatReadonlyRefusalHuman,
  isAnalysisText,
  parseTimeRange,
  readonlyFormRefusal,
} from './core/analysis-text';
import { make220HzFixture, makeBellFixture, makeClickLoopFixture } from './test-fixtures';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GOLDEN_DIR = path.join(__dirname, '__goldens__');

describe('analysis core — synthetic fixtures', () => {
  it('measures 220 Hz tone + 3 decaying partials + 5% white noise within tolerances', () => {
    const { pcm, truth } = make220HzFixture();
    const res = analysePcm(pcm, {
      analysisId: 'ana1',
      sampleId: 'smp1',
      name: 'tone-220hz.wav',
      images: {
        spectrogram: 'renders/demo/images/smp1.spectrogram.png',
        waveform: 'renders/demo/images/smp1.waveform.png',
      },
    });

    // f0 median within ±2 cents of 220 Hz
    expect(res.f0.medianHz).not.toBeNull();
    const centsErr = Math.abs(1200 * Math.log2(res.f0.medianHz! / truth.f0Hz));
    expect(centsErr).toBeLessThanOrEqual(2);
    expect(res.f0.note).toBe('A3');
    expect(res.f0.voiced).toBeGreaterThan(0.2);
    expect(res.f0.confidence).toBeGreaterThan(0.8);

    // Partials 1:1, 2:0.5, 3:0.25 with t60 2s, 1s, 0.5s
    expect(res.partials.length).toBeGreaterThanOrEqual(3);
    for (let i = 0; i < 3; i++) {
      const expected = truth.partials[i];
      const actual = res.partials[i];
      const ratioRelErr = Math.abs(actual.ratio - expected.ratio) / expected.ratio;
      expect(ratioRelErr).toBeLessThanOrEqual(0.005); // within 0.5%

      const levelErrDb = Math.abs(actual.levelDb - expected.levelDb);
      expect(levelErrDb).toBeLessThanOrEqual(1.5); // within 1.5 dB

      expect(actual.t60Sec).not.toBeNull();
      const t60RelErr = Math.abs(actual.t60Sec! - expected.t60Sec) / expected.t60Sec;
      expect(t60RelErr).toBeLessThanOrEqual(0.2); // within 20%
    }

    // noise_ratio within 0.03 of truth (0.05)
    expect(Math.abs(res.noise.ratio - truth.noiseEnergyRatio)).toBeLessThanOrEqual(0.03);
    expect(res.summary.noiseRatio).toBe(res.noise.ratio);
    expect(res.noise.color).toBe('white');

    // class pitched-sustained or pitched-percussive
    expect(['pitched-sustained', 'pitched-percussive']).toContain(res.summary.soundClass);

    // Determinism check
    const res2 = analysePcm(pcm, {
      analysisId: 'ana1',
      sampleId: 'smp1',
      name: 'tone-220hz.wav',
      images: {
        spectrogram: 'renders/demo/images/smp1.spectrogram.png',
        waveform: 'renders/demo/images/smp1.waveform.png',
      },
    });
    expect(res2).toEqual(res);
  });

  it('reuses stored spectral features without changing the analysis', () => {
    const {pcm}=makeClickLoopFixture();
    const cold=analysePcmWithFeatures(pcm);
    const warm=analysePcmWithFeatures(pcm,{},cold.features);
    expect(warm.result).toEqual(cold.result);
    expect(warm.features).toBe(cold.features);
  });

  it('tracks inharmonic bell partials (1, 2.76, 5.40) within 1% and suggests engine=additive', () => {
    const { pcm, truth } = makeBellFixture();
    const res = analysePcm(pcm, {
      analysisId: 'ana2',
      sampleId: 'smp2',
      name: 'bell.wav',
    });

    expect(res.partials.length).toBeGreaterThanOrEqual(3);
    for (let i = 0; i < truth.ratios.length; i++) {
      const target = truth.ratios[i];
      const match = res.partials.find((p) => Math.abs(p.ratio - target) / target <= 0.01);
      expect(match, `expected partial near ratio ${target}`).toBeDefined();
    }
    expect(res.suggest.engine).toBe('additive');
  });

  it('detects 120 bpm click loop onsets within 5 ms and tempo within 120 ± 1 bpm', () => {
    const { pcm, truth } = makeClickLoopFixture();
    const res = analysePcm(pcm, {
      analysisId: 'ana3',
      sampleId: 'smp3',
      name: 'clicks-120bpm.wav',
    });

    expect(res.onsets.timesSec.length).toBe(truth.onsetsSec.length);
    for (let i = 0; i < truth.onsetsSec.length; i++) {
      const errMs = Math.abs(res.onsets.timesSec[i] - truth.onsetsSec[i]) * 1000;
      expect(errMs).toBeLessThanOrEqual(5);
    }

    expect(res.onsets.tempo).not.toBeNull();
    expect(Math.abs(res.onsets.tempo!.bpm - truth.bpm)).toBeLessThanOrEqual(1);
    expect(res.onsets.tempo!.confidence).toBeGreaterThan(0.8);
  });
});

describe('analysis text format — goldens, budget, range, readonly_form', () => {
  const { pcm } = make220HzFixture();
  const analysis = analysePcm(pcm, {
    analysisId: 'ana1',
    sampleId: 'smp1',
    name: 'tone-220hz.wav',
    images: {
      spectrogram: 'renders/demo/images/smp1.spectrogram.png',
      waveform: 'renders/demo/images/smp1.waveform.png',
    },
  });

  it('matches committed golden files at summary, standard, and full detail levels', () => {
    for (const detail of ['summary', 'standard', 'full'] as const) {
      const actual = formatAnalysisText(analysis, { detail });
      const goldenPath = path.join(GOLDEN_DIR, `tone-220hz.${detail}.txt`);
      const expected = readFileSync(goldenPath, 'utf8').replace(/\r\n/g, '\n');
      expect(actual).toBe(expected);
    }
  });

  it('respects --max-lines 12 with declared degradation in a # line and no cut lines', () => {
    const txt = formatAnalysisText(analysis, { detail: 'standard', maxLines: 12 });
    const lines = txt.trimEnd().split('\n');
    expect(lines.length).toBeLessThanOrEqual(12);
    expect(lines.some((l) => l.startsWith('# degraded=standard->summary'))).toBe(true);
    // Ensure no line was truncated mid-line (every non-comment line matches a complete form element)
    for (const line of lines) {
      expect(line.endsWith('…')).toBe(false);
    }
  });

  it('limits time-based tracks with --range and declares range in header', () => {
    const range = parseTimeRange('0.200s..0.800s');
    expect(range).toEqual({ startSec: 0.2, endSec: 0.8 });
    const txt = formatAnalysisText(analysis, { detail: 'standard', range: range! });
    expect(txt).toContain('range=0.200s..0.800s');
    expect(txt).toContain('# range 0.200s..0.800s');
    const f0Line = txt.split('\n').find((l) => l.startsWith('f0.track:'));
    expect(f0Line).toBeDefined();
    const times = [...f0Line!.matchAll(/(\d+\.\d+)s:/g)].map((m) => Number(m[1]));
    expect(times.length).toBeGreaterThan(0);
    for (const t of times) {
      expect(t).toBeGreaterThanOrEqual(0.19);
      expect(t).toBeLessThanOrEqual(0.81);
    }
  });

  it('identifies analysis text and produces readonly_form refusal for apply routes', () => {
    const txt = formatAnalysisText(analysis, { detail: 'standard' });
    expect(isAnalysisText(txt)).toBe(true);
    expect(isAnalysisText(`# leading comment\n\n${txt}`)).toBe(true);
    expect(isAnalysisText('@aus-arr 1\n@project demo rev 1 bpm 120 sig 4/4 bars 4 sr 48000\n')).toBe(false);
    expect(isAnalysisText('@aus-patch 1\n@instrument ins1 "Test" engine=additive rev 1\n')).toBe(false);

    const refusal = readonlyFormRefusal();
    expect(refusal).toEqual({
      line: 1,
      col: 1,
      rule: 'readonly_form',
      message: 'Analysis text is read-only; use "aus analysis fit" to build an instrument from it.',
    });
    expect(formatReadonlyRefusalHuman()).toBe(
      'line 1, col 1: readonly_form — Analysis text is read-only; use "aus analysis fit" to build an instrument from it.',
    );

    // Simulated apply route handler check (B/C call isAnalysisText)
    const simulatedApply = (bodyText: string) => {
      if (isAnalysisText(bodyText)) {
        return { status: 400, body: { error: 'readonly_form', refusals: [readonlyFormRefusal()] } };
      }
      return { status: 200, body: { ok: true } };
    };
    const res = simulatedApply(txt);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('readonly_form');
  });

  it('analysis recomputes or reads cache without changing the music revision', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-ana-stored-'));
    try {
      const { app, store } = await createServerApp({ workspaceDir: dir });
      await store.create('demo', 'Demo');

      const { pcm } = make220HzFixture();
      const wavPath = path.join(dir, 'tone.wav');
      await fs.writeFile(wavPath, encodeWav(pcm, '24'));

      const importRes = await app.request('http://localhost/api/projects/demo/samples', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: wavPath, name: 'Tone' }),
      });
      expect(importRes.status).toBe(201);
      expect((await store.get('demo')).revision).toBe(1);

      const before = await fs.readFile(path.join(store.dir('demo'), 'project.1.json'));
      // A cache miss computes analysis without writing a music revision.
      const first = await app.request('http://localhost/api/projects/demo/samples/smp1/analysis.txt');
      expect(first.status).toBe(200);
      const firstText = await first.text();
      expect(firstText).toContain('@aus-analysis 1');
      expect(firstText).not.toContain('# stored');
      expect((await store.get('demo')).revision).toBe(1);

      // A cache hit reuses the result without a music revision.
      const second = await app.request('http://localhost/api/projects/demo/samples/smp1/analysis.txt');
      expect(second.status).toBe(200);
      const secondText = await second.text();
      expect(secondText).not.toContain('# stored');
      expect((await store.get('demo')).revision).toBe(1);

      // Explicit recomputation leaves the revision and project bytes unchanged.
      const refreshed = await app.request('http://localhost/api/projects/demo/samples/smp1/analysis.txt?refresh=1');
      expect(refreshed.status).toBe(200);
      const refreshedText = await refreshed.text();
      expect(refreshedText).not.toContain('# stored');
      expect((await store.get('demo')).revision).toBe(1);
      expect('analysisId' in (await store.get('demo')).samples[0]).toBe(false);
      expect(await fs.readFile(path.join(store.dir('demo'), 'project.1.json'))).toEqual(before);
      expect(refreshedText.match(/@analysis (ana\d+)/)?.[1]).toBe(firstText.match(/@analysis (ana\d+)/)?.[1]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });
});
