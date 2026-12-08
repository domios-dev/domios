import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createServerApp } from '../../../server/app';
import { encodeWav } from '../library/core/wav';
import synthCli from './cli.mjs';
import { parseAndDiffPatch } from './core/patch-text';
import { BUILT_IN_PRESETS, validatePresetAgainstEngine } from './core/presets';
import { BUILT_IN_ENGINE_MAP } from './core/registry';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-preset-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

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

describe('Built-in presets and kit builder', () => {
  it('loads >= 16 presets/*.preset.json files and validates every file against synth.engines', async () => {
    const dir = await makeTempDir();
    const { ctx } = await createServerApp({ workspaceDir: dir });
    const enginesService = ctx.services['synth.engines'];
    expect(enginesService).toBeDefined();

    const presetsDir = path.join(REPO_ROOT, 'presets');
    const files = (await fs.readdir(presetsDir)).filter((f) => f.endsWith('.preset.json')).sort();
    expect(files.length).toBeGreaterThanOrEqual(16);
    expect(BUILT_IN_PRESETS.length).toBe(files.length);

    for (const file of files) {
      const id = file.replace(/\.preset\.json$/, '');
      const raw = JSON.parse(await fs.readFile(path.join(presetsDir, file), 'utf8'));
      const engineDef = await enginesService!.get(raw.engine);
      expect(engineDef, `engine ${raw.engine} for ${file}`).toBeDefined();
      const validation = validatePresetAgainstEngine(id, raw, (k) => (k === engineDef!.kind ? engineDef : undefined));
      expect(validation.ok, validation.ok ? '' : validation.error).toBe(true);
    }
  });

  it('supports aus preset ls|show and aus instrument new --preset <name>', async () => {
    const dir = await makeTempDir();
    const { app, store } = await createServerApp({ workspaceDir: dir });
    await store.create('demo', 'Demo');
    const { api, printed } = makeCliApi(app, 'demo');

    await synthCli.nouns.preset.verbs.ls.run({ _: [], flags: {} }, api);
    const listOut = printed.at(-1)!.value as { presets: Array<{ id: string }> };
    expect(listOut.presets.length).toBeGreaterThanOrEqual(16);

    await synthCli.nouns.preset.verbs.ls.run({ _: [], flags: { tag: 'drum' } }, api);
    const drumOut = printed.at(-1)!.value as { presets: Array<{ id: string }> };
    expect(drumOut.presets.map((p) => p.id)).toEqual(
      expect.arrayContaining(['808-kick', 'snare', 'clap', 'closed-hat', 'open-hat']),
    );

    await synthCli.nouns.preset.verbs.show.run({ _: ['fm-bell'], flags: {} }, api);
    const bellOut = printed.at(-1)!.value as { id: string; engine: string; name: string };
    expect(bellOut.id).toBe('fm-bell');
    expect(bellOut.engine).toBe('fm');

    await synthCli.nouns.instrument.verbs.new.run({ _: [], flags: { preset: 'fm-bell' } }, api);
    const inst1Out = printed.at(-1)!.value as { id: string };
    expect(inst1Out.id).toBe('ins1');

    await synthCli.nouns.instrument.verbs.new.run(
      { _: [], flags: { preset: 'Saw bass', name: 'Lead Bass' } },
      api,
    );
    const doc = await store.get('demo');
    expect(doc.instruments).toHaveLength(2);
    expect(doc.instruments[0].name).toBe('FM bell');
    expect(doc.instruments[0].engine).toBe('fm');
    expect(doc.instruments[0].params['fm.algorithm']).toBe('2>1 3>1');
    expect(doc.instruments[1].name).toBe('Lead Bass');
    expect(doc.instruments[1].engine).toBe('subtractive');
  });

  it('aus kit new --from <smpId> maps slices chromatically from C1', async () => {
    const dir = await makeTempDir();
    const { app, store } = await createServerApp({ workspaceDir: dir });
    await store.create('demo', 'Demo');

    const wavPath = path.join(dir, 'break.wav');
    const pcm = { sampleRate: 48000, channels: [new Float32Array(48000)] };
    await fs.writeFile(wavPath, encodeWav(pcm, '24'));
    await app.request('http://localhost/api/projects/demo/samples', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: wavPath, name: 'Break' }),
    });

    const { api, printed } = makeCliApi(app, 'demo');
    await api.ops([
      { op: 'slice.add', sampleId: 'smp1', name: 'Kick', startSec: 0.0, endSec: 0.2 },
      { op: 'slice.add', sampleId: 'smp1', name: 'Hat', startSec: 0.2, endSec: 0.4 },
      { op: 'slice.add', sampleId: 'smp1', name: 'Snare', startSec: 0.4, endSec: 0.6 },
      { op: 'slice.add', sampleId: 'smp1', name: 'Ghost', startSec: 0.6, endSec: 0.8 },
    ]);

    await synthCli.nouns.kit.verbs.new.run({ _: [], flags: { from: 'smp1', name: 'Break Kit' } }, api);
    const kitOut = printed.at(-1)!.value as { id: string; map: Record<string, { slice: string }> };
    expect(kitOut.id).toBe('ins1');
    expect(kitOut.map).toEqual({
      C1: { slice: 'slc1' },
      'C#1': { slice: 'slc2' },
      D1: { slice: 'slc3' },
      'D#1': { slice: 'slc4' },
    });

    const doc = await store.get('demo');
    const kitInst = doc.instruments.find((i) => i.id === 'ins1');
    expect(kitInst?.engine).toBe('sampler');
    expect(kitInst?.params.sample).toBe('smp1');
    expect(kitInst?.params.map).toEqual(kitOut.map);
  });

  it('refuses @aus-sheet 1 on patch apply with readonly_form (400)', async () => {
    const dir = await makeTempDir();
    const { store } = await createServerApp({ workspaceDir: dir });
    const doc = await store.create('demo', 'Demo');
    const res = parseAndDiffPatch(
      '@aus-sheet 1\n@track demo rev 0 render none bpm 120 sig 4/4 bars 4 dur=8.0s key=C major confidence=0.00\n',
      doc,
      (k) => BUILT_IN_ENGINE_MAP.get(k),
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.httpStatus).toBe(400);
      expect(res.refusals[0].rule).toBe('readonly_form');
    }
  });
});
