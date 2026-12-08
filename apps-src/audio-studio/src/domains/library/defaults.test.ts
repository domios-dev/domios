import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createServerApp } from '../../../server/app';
import { analysePcm } from '../analysis/core/analyse';
import libraryCli from './cli.mjs';
import { decodeWav } from './core/wav';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-defaults-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function centsError(measuredHz: number, expectedHz: number): number {
  return Math.abs(1200 * Math.log2(measuredHz / expectedHz));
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

describe('Default starter library (aus library defaults)', () => {
  it('renders drum and synth one-shots deterministically through synth.createVoice, tags default, creates Basic kit, and passes D analysis', async () => {
    const dir = await makeTempDir();
    const { app, store } = await createServerApp({ workspaceDir: dir });
    await store.create('proj1', 'Project 1');
    await store.create('proj2', 'Project 2');

    const cli1 = makeCliApi(app, 'proj1');
    const cli2 = makeCliApi(app, 'proj2');

    await libraryCli.nouns.library.verbs.defaults.run({ _: [], flags: { kit: true, oneshots: true } }, cli1.api);
    await libraryCli.nouns.library.verbs.defaults.run({ _: [], flags: { kit: true, oneshots: true } }, cli2.api);

    const out1 = cli1.printed.at(-1)!.value as { samples: any[]; kit: any };
    const out2 = cli2.printed.at(-1)!.value as { samples: any[]; kit: any };

    // 7 drums + 5 synth/noise one-shots = 12 samples
    expect(out1.samples).toHaveLength(12);
    expect(out2.samples).toHaveLength(12);

    // Every sample is tagged 'default' and deterministic (sha256 identical across runs)
    for (let i = 0; i < out1.samples.length; i++) {
      expect(out1.samples[i].tags).toContain('default');
      expect(out1.samples[i].sha256).toBe(out2.samples[i].sha256);
    }

    // Basic kit sampler exists with GM-like map
    expect(out1.kit).not.toBeNull();
    expect(out1.kit.name).toBe('Basic kit');
    expect(out1.kit.engine).toBe('sampler');
    const kitMap = out1.kit.params.map as Record<string, { slice: string }>;
    expect(Object.keys(kitMap)).toEqual(expect.arrayContaining(['C1', 'C#1', 'D1', 'D#1', 'F#1', 'G1', 'A#1']));

    // Verify D's analysis classifies kick, snare, closed hat, open hat as unpitched-percussive
    const byName = new Map(out1.samples.map((s) => [s.name, s]));
    for (const drumName of ['Default Kick', 'Default Snare', 'Default Closed Hat', 'Default Open Hat']) {
      const sample = byName.get(drumName);
      expect(sample, drumName).toBeDefined();
      const wavBytes = await fs.readFile(path.join(store.dir('proj1'), sample.file));
      const pcm = decodeWav(wavBytes).pcm;
      const analysis = analysePcm(pcm, { sampleId: sample.id, name: sample.name });
      expect(analysis.summary.soundClass, `${drumName} classified as ${analysis.summary.soundClass}`).toBe(
        'unpitched-percussive',
      );
    }

    // Verify D's analysis classifies C4 tones as pitched at 261.6256 Hz +/- 3 cents
    const C4_HZ = 261.6255653005986;
    for (const toneName of ['Default Sine C4', 'Default Saw C4', 'Default Square C4', 'Default Triangle C4']) {
      const sample = byName.get(toneName);
      expect(sample, toneName).toBeDefined();
      const wavBytes = await fs.readFile(path.join(store.dir('proj1'), sample.file));
      const pcm = decodeWav(wavBytes).pcm;
      const analysis = analysePcm(pcm, { sampleId: sample.id, name: sample.name });
      expect(analysis.summary.soundClass, `${toneName} class`).toMatch(/^pitched-/);
      expect(analysis.f0.medianHz, `${toneName} f0`).not.toBeNull();
      expect(centsError(analysis.f0.medianHz!, C4_HZ), `${toneName} f0=${analysis.f0.medianHz}`).toBeLessThanOrEqual(3);
    }
  });

  it('supports --kit alone (7 drums + Basic kit) and --oneshots alone (12 samples, no kit)', async () => {
    const dir = await makeTempDir();
    const { app, store } = await createServerApp({ workspaceDir: dir });
    await store.create('kitonly', 'Kit Only');
    await store.create('shotsonly', 'Shots Only');

    const cliKit = makeCliApi(app, 'kitonly');
    await libraryCli.nouns.library.verbs.defaults.run({ _: [], flags: { kit: true } }, cliKit.api);
    const kitRes = cliKit.printed.at(-1)!.value as { samples: any[]; kit: any };
    expect(kitRes.samples).toHaveLength(7);
    expect(kitRes.kit?.name).toBe('Basic kit');

    const cliShots = makeCliApi(app, 'shotsonly');
    await libraryCli.nouns.library.verbs.defaults.run({ _: [], flags: { oneshots: true } }, cliShots.api);
    const shotsRes = cliShots.printed.at(-1)!.value as { samples: any[]; kit: any };
    expect(shotsRes.samples).toHaveLength(12);
    expect(shotsRes.kit).toBeNull();
  });
});
