import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { produce } from 'immer';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WaveFile } from 'wavefile';
import type {
  Actor,
  ApplyContext,
  CliApi,
  IdPrefix,
  Op,
  OpsRequest,
  OpsResult,
  ProjectDoc,
  ProjectStore,
  ServerContext,
  Services,
} from '../../shared/contract';
import synthCli from './cli.mjs';
import { createSynthDomain } from './server';

class RefusalError extends Error {
  status: number;
  body: unknown;
  constructor(status: number, body: unknown, message: string) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

class CliFailError extends Error {
  exitCode: number;
  constructor(message: string, exitCode: number) {
    super(message);
    this.exitCode = exitCode;
  }
}

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function makeHarness(tmpDir: string) {
  const projectsRoot = path.join(tmpDir, 'projects');
  const renderRoot = path.join(tmpDir, 'renders');
  fs.mkdirSync(projectsRoot, { recursive: true });
  fs.mkdirSync(renderRoot, { recursive: true });

  const domain = createSynthDomain();
  const opsMap = domain.ops ?? {};
  const services: Services = {};

  const projDir = (slug: string) => path.join(projectsRoot, slug);
  const projJsonPath = (slug: string) => path.join(projDir(slug), 'project.json');

  const writeDoc = (doc: ProjectDoc) => {
    const dir = projDir(doc.slug);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(projJsonPath(doc.slug), JSON.stringify(doc, null, 2), 'utf8');
  };

  const readDoc = (slug: string): ProjectDoc => {
    return JSON.parse(fs.readFileSync(projJsonPath(slug), 'utf8')) as ProjectDoc;
  };

  const testAsks: import('../../shared/contract').Ask[] = [];
  const store: ProjectStore = {
    async getAsks() { return testAsks; },
    async list() {
      const slugs = fs.existsSync(projectsRoot) ? fs.readdirSync(projectsRoot) : [];
      return slugs.map((s) => {
        const d = readDoc(s);
        return { slug: d.slug, title: d.title, revision: d.revision };
      });
    },
    async create(slug: string, title = slug) {
      const doc: ProjectDoc = {
        schema: 'aus.project/1',
        slug,
        title,
        revision: 1,
        sampleRate: 48000,
        tempo: { bpm: 120, sig: [4, 4] },
        bars: 8,
        nextId: {},
        samples: [],
        instruments: [],
        patterns: [],
        sections: [],
        lanes: [],
        clips: [],

      };
      writeDoc(doc);
      return doc;
    },
    async get(slug: string) {
      return readDoc(slug);
    },
    dir(slug: string) {
      return projDir(slug);
    },
    async applyOps(slug: string, req: OpsRequest): Promise<OpsResult> {
      const current = readDoc(slug);
      if (req.expectedRevision !== current.revision) {
        throw new RefusalError(
          409,
          { error: 'revision_conflict', currentRevision: current.revision },
          `revision_conflict: ${current.revision}`,
        );
      }

      const added: string[] = [];
      const updated: string[] = [];
      const removed: string[] = [];
      const newIds: Record<string, string> = {};
      const refusals: Array<{ index: number; op: string; id?: string; rule: string; message: string }> = [];

      const nextDoc = produce(current, (draft) => {
        for (let i = 0; i < req.ops.length; i++) {
          const op = req.ops[i];
          const handler = opsMap[op.op];
          if (!handler) {
            refusals.push({ index: i, op: op.op, rule: 'unknown_op', message: `Unknown op "${op.op}".` });
            continue;
          }
          const parsed = handler.schema.safeParse(op);
          if (!parsed.success) {
            refusals.push({ index: i, op: op.op, rule: 'invalid_value', message: parsed.error.issues[0]?.message ?? 'Invalid op' });
            continue;
          }
          const applyCtx: ApplyContext = {
            actor: req.actor,
            services,
            newId(prefix: IdPrefix) {
              const n = (draft.nextId[prefix] ?? 0) + 1;
              draft.nextId[prefix] = n;
              const id = `${prefix}${n}`;
              added.push(id);
              newIds[`+${i}`] = id;
              return id;
            },
            refuse(rule: string, message: string, id?: string): never {
              const err = { index: i, op: op.op, id, rule, message };
              refusals.push(err);
              throw err;
            },
          };

          try {
            handler.apply(draft, parsed.data, applyCtx);
            if (op.op.endsWith('.set') && typeof op.id === 'string') updated.push(op.id);
            if (op.op.endsWith('.rm') && typeof op.id === 'string') removed.push(op.id);
          } catch (e) {
            if (e && typeof e === 'object' && 'rule' in e) continue;
            throw e;
          }
        }
        if (refusals.length === 0 && !req.dryRun) {
          draft.revision += 1;
        }
      });

      if (refusals.length > 0) {
        const status = refusals[0].rule === 'in_use' ? 409 : 400;
        throw new RefusalError(status, { error: 'op_invalid', refusals }, refusals[0].message);
      }

      if (!req.dryRun) {
        writeDoc(nextDoc);
      }

      return {
        revision: nextDoc.revision,
        entryId: req.dryRun ? null : `e_${nextDoc.revision}`,
        applied: req.ops.length,
        dryRun: Boolean(req.dryRun),
        diff: { added, updated, removed },
        summary: `applied ${req.ops.length} op(s)`,
        newIds,
      };
    },
    async undo() {
      throw new Error('not needed');
    },
    async snapshot(slug: string) {
      return readDoc(slug);
    },
  };

  const ctx: ServerContext = {
    config: {
      workspaceDir: tmpDir,
      projectsRoot,
      renderRoot,
      sampleRate: 48000,
      autosaveIdleSec: 0,
      renderKeep: 5,
      cache: { laneBytes: 1610612736 },
      ffmpegPath: null,
      browserPath: null,
    },
    store,
    events: { emit() {}, on: () => () => {} },
    services,
  };

  domain.init?.(ctx);

  // Mount sub-app at /api exactly as CONTRACT §13 specifies
  const rootApp = new Hono();
  const apiApp = new Hono();

  // Minimal Slice A routes needed by CLI verbs
  apiApp.get('/projects/:slug', async (c) => {
    try {
      return c.json(await store.get(c.req.param('slug')));
    } catch {
      return c.json({ error: 'unknown_project' }, 404);
    }
  });
  apiApp.post('/projects/:slug/ops', async (c) => {
    const body = (await c.req.json()) as OpsRequest;
    try {
      const res = await store.applyOps(c.req.param('slug'), body);
      return c.json(res, 200);
    } catch (err: any) {
      return c.json(err.body ?? { error: 'op_invalid', message: err.message }, (err.status ?? 400) as 400);
    }
  });

  domain.routes?.(apiApp, ctx);
  rootApp.route('/api', apiApp);

  // Hand-made CliApi stub wired directly to the in-process Hono backend
  const makeCliApi = (slug: string, json = false): { api: CliApi; output: () => string; lastValue: () => unknown } => {
    let printed = '';
    let lastVal: unknown = undefined;

    const req = async (method: string, relPath: string, body?: unknown) => {
      const url = `http://localhost/api/${relPath.replace(/^\/+/, '')}`;
      const res = await rootApp.request(url, {
        method,
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return res;
    };

    const api: CliApi = {
      project: slug,
      requireProject: () => slug,
      json,
      async get<T = unknown>(relPath: string): Promise<T> {
        const res = await req('GET', relPath);
        const data = await res.json();
        if (!res.ok) throw new RefusalError(res.status, data, (data as any)?.message ?? `HTTP ${res.status}`);
        return data as T;
      },
      async getText(relPath: string): Promise<string> {
        const res = await req('GET', relPath);
        const text = await res.text();
        if (!res.ok) {
          let parsed: unknown = text;
          try { parsed = JSON.parse(text); } catch { /* raw */ }
          throw new RefusalError(res.status, parsed, `HTTP ${res.status}`);
        }
        return text;
      },
      async getBytes(relPath: string): Promise<Uint8Array> {
        const res = await req('GET', relPath);
        if (!res.ok) throw new RefusalError(res.status, await res.text(), `HTTP ${res.status}`);
        return new Uint8Array(await res.arrayBuffer());
      },
      async post<T = unknown>(relPath: string, body?: unknown): Promise<T> {
        const res = await req('POST', relPath, body);
        const data = await res.json();
        if (!res.ok) throw new RefusalError(res.status, data, (data as any)?.message ?? `HTTP ${res.status}`);
        return data as T;
      },
      async postBytes(relPath: string, body?: unknown): Promise<Uint8Array> {
        const res = await req('POST', relPath, body);
        if (!res.ok) {
          const text = await res.text();
          let parsed: unknown = text;
          try { parsed = JSON.parse(text); } catch { /* raw */ }
          throw new RefusalError(res.status, parsed, `HTTP ${res.status}`);
        }
        return new Uint8Array(await res.arrayBuffer());
      },
      async ops(ops: Op[], opts?: { dryRun?: boolean }): Promise<OpsResult> {
        const doc = await api.get<ProjectDoc>(`projects/${slug}`);
        const actor: Actor = { kind: 'agent', label: 'test' };
        return api.post<OpsResult>(`projects/${slug}/ops`, {
          expectedRevision: doc.revision,
          actor,
          ops,
          dryRun: Boolean(opts?.dryRun),
        });
      },
      events() {
        return { stop() {}, done: Promise.resolve() };
      },
      print(value: unknown, human?: string | (() => string)) {
        lastVal = value;
        printed = json ? JSON.stringify(value) : typeof human === 'function' ? human() : human ?? String(value);
      },
      fail(message: string, exitCode: 1 | 2 | 3 = 1): never {
        throw new CliFailError(message, exitCode);
      },
    };

    return { api, output: () => printed, lastValue: () => lastVal };
  };

  return { rootApp, store, ctx, services, projJsonPath, writeDoc, makeCliApi, testAsks };
}

describe('Synth server ops, routes & CLI', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aus-synth-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('registers agent-written engine JSON via `aus engine add` and creates playable instrument with no code change; refuses unknown_block', async () => {
    const h = makeHarness(tmpDir);
    await h.store.create('demo', 'Demo');

    // Verify 5 built-in engines listed
    const ls = h.makeCliApi('demo', true);
    await synthCli.nouns.engine.verbs.ls.run({ _: [], flags: {} }, ls.api);
    const builtIns = ls.lastValue() as Array<{ kind: string }>;
    expect(builtIns.map((e) => e.kind).sort()).toEqual(['additive', 'fm', 'sampler', 'subtractive', 'voice', 'wavetable']);

    // Author a custom engine JSON: two detuned basic oscillators through a bandpass
    const customEngine = {
      kind: 'dual_bp',
      title: 'Dual Detuned Bandpass',
      params: [
        { path: 'amp.gain', type: 'number', min: -60, max: 12, unit: 'dB', default: -6, key: true },
        { path: 'amp.env', type: 'envelope', default: { a: 0.005, d: 0.2, s: 0.7, r: 0.2, curve: 'exp' }, key: true },
        { path: 'detune', type: 'number', min: -100, max: 100, unit: 'c', default: 14, key: true },
        { path: 'bp.cutoff', type: 'number', min: 20, max: 20000, unit: 'Hz', default: 1200, key: true },
        { path: 'bp.q', type: 'number', min: 0.1, max: 20, default: 2.5 },
      ],
      graph: {
        nodes: [
          { id: 'env', type: 'env.adsr', params: { env: 'amp.env' } },
          { id: 'o1', type: 'osc.basic', params: { wave: { const: 'saw' }, level: { const: 0.5 }, detune: { const: 0 } } },
          { id: 'o2', type: 'osc.basic', params: { wave: { const: 'saw' }, level: { const: 0.5 }, detune: 'detune' } },
          { id: 'm', type: 'mix', inputs: { in: ['o1', 'o2'] } },
          { id: 'bp', type: 'filter.svf', params: { type: { const: 'bandpass' }, cutoff: 'bp.cutoff', q: 'bp.q' }, inputs: { in: 'm' } },
          { id: 'out', type: 'vca', params: { gain: 'amp.gain', velocity: { const: 0.8 } }, inputs: { in: 'bp', env: 'env' } },
        ],
        output: 'out',
        doneWhen: ['env'],
      },
    };
    const customPath = path.join(tmpDir, 'dual_bp.engine.json');
    fs.writeFileSync(customPath, JSON.stringify(customEngine, null, 2));

    // Add via CLI
    const addCall = h.makeCliApi('demo');
    await synthCli.nouns.engine.verbs.add.run({ _: [customPath], flags: {} }, addCall.api);
    expect(addCall.output()).toContain('dual_bp');

    // Create instrument with custom engine
    const newCall = h.makeCliApi('demo', true);
    await synthCli.nouns.instrument.verbs.new.run(
      { _: [], flags: { engine: 'dual_bp', name: 'Detuned BP' } },
      newCall.api,
    );
    const created = newCall.lastValue() as { id: string };
    expect(created.id).toBe('ins1');

    // Play the custom instrument via CLI
    const outWav = path.join(tmpDir, 'custom.wav');
    const playCall = h.makeCliApi('demo');
    await synthCli.nouns.instrument.verbs.play.run(
      { _: ['ins1'], flags: { notes: 'C4:1 E4:1 G4:2', out: outWav } },
      playCall.api,
    );
    expect(fs.existsSync(outWav)).toBe(true);
    const wf = new WaveFile(fs.readFileSync(outWav));
    expect(wf.bitDepth).toBe('24');

    // Engine with unknown block must be refused with unknown_block and leave project.json untouched
    const badPath = path.join(tmpDir, 'bad.engine.json');
    fs.writeFileSync(
      badPath,
      JSON.stringify({
        kind: 'invalid_dsp',
        title: 'Bad',
        params: [],
        graph: { nodes: [{ id: 'a', type: 'osc.nonexistent' }], output: 'a' },
      }),
    );
    const beforeHash = sha256File(h.projJsonPath('demo'));
    const badCall = h.makeCliApi('demo');
    await expect(
      synthCli.nouns.engine.verbs.add.run({ _: [badPath], flags: {} }, badCall.api),
    ).rejects.toMatchObject({
      body: {
        refusals: [expect.objectContaining({ rule: 'unknown_block' })],
      },
    });
    expect(sha256File(h.projJsonPath('demo'))).toBe(beforeHash);
  });

  it('`aus instrument play insN --notes "C4:1 E4:1 G4:2" --out x.wav` writes exact 4-beat WAV at project bpm', async () => {
    const h = makeHarness(tmpDir);
    await h.store.create('demo', 'Demo');

    const newCall = h.makeCliApi('demo');
    await synthCli.nouns.instrument.verbs.new.run(
      { _: [], flags: { engine: 'subtractive', name: 'Lead' } },
      newCall.api,
    );

    // Project bpm is 120 => 4 beats = 2.000 s => 96,000 stereo frames at 48 kHz
    const outWav = path.join(tmpDir, 'x.wav');
    const playCall = h.makeCliApi('demo');
    await synthCli.nouns.instrument.verbs.play.run(
      { _: ['ins1'], flags: { notes: 'C4:1 E4:1 G4:2', out: outWav } },
      playCall.api,
    );

    const bytes = fs.readFileSync(outWav);
    const wf = new WaveFile(bytes);
    const fmt = wf.fmt as { numChannels: number; sampleRate: number; bitsPerSample: number };
    expect(fmt.numChannels).toBe(2);
    expect(fmt.sampleRate).toBe(48000);
    expect(fmt.bitsPerSample).toBe(24);
    const samples = wf.getSamples(false) as unknown as Float64Array[];
    expect(samples[0].length).toBe(48000 * 2);

    // Server-side `out` outside workspace must be refused
    const escapeRes = await h.rootApp.request('http://localhost/api/projects/demo/instruments/ins1/play', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notes: 'C4:1', out: '../escape.wav' }),
    });
    expect(escapeRes.status).toBe(400);
  });

  it('patch print/apply round trip, refusal leaves project.json byte-identical, and instrument.rm enforces in_use', async () => {
    const h = makeHarness(tmpDir);
    await h.store.create('demo', 'Demo');

    // Create instrument via patch apply
    const patchFile = path.join(tmpDir, 'sub.patch.txt');
    fs.writeFileSync(
      patchFile,
      [
        '@aus-patch 1',
        '@instrument + "Sub bass" engine=subtractive',
        'osc1.wave: saw',
        'sub.level: 0.6',
        'filter.type: lowpass',
        'filter.cutoff: 380Hz',
        'filter.env_amount: 24st',
      ].join('\n'),
    );

    // Dry-run does not modify project.json
    const hashBeforeDry = sha256File(h.projJsonPath('demo'));
    const dryCall = h.makeCliApi('demo');
    await synthCli.nouns.instrument.verbs.apply.run({ _: [patchFile], flags: { 'dry-run': true } }, dryCall.api);
    expect(sha256File(h.projJsonPath('demo'))).toBe(hashBeforeDry);

    // Real apply creates ins1
    const applyCall = h.makeCliApi('demo');
    await synthCli.nouns.instrument.verbs.apply.run({ _: [patchFile], flags: {} }, applyCall.api);

    // Print full patch and re-apply unchanged => 0 ops, project.json byte-identical
    const patchCall = h.makeCliApi('demo');
    await synthCli.nouns.instrument.verbs.patch.run({ _: ['ins1'], flags: { detail: 'full' } }, patchCall.api);
    const fullText = patchCall.output();
    expect(fullText).toContain('@aus-patch 1');
    expect(fullText).toContain('filter.cutoff: 380Hz');

    const roundTripFile = path.join(tmpDir, 'rt.patch.txt');
    fs.writeFileSync(roundTripFile, fullText);
    const hashBeforeRt = sha256File(h.projJsonPath('demo'));
    const rtApply = h.makeCliApi('demo', true);
    await synthCli.nouns.instrument.verbs.apply.run({ _: [roundTripFile], flags: {} }, rtApply.api);
    expect((rtApply.lastValue() as OpsResult).applied).toBe(0);
    expect(sha256File(h.projJsonPath('demo'))).toBe(hashBeforeRt);

    // Invalid patch refusal leaves project.json byte-identical
    const badPatchFile = path.join(tmpDir, 'bad.patch.txt');
    fs.writeFileSync(badPatchFile, '@aus-patch 1\n@instrument ins1 "Sub bass" engine=fm rev 2\n');
    const badApply = h.makeCliApi('demo');
    await expect(
      synthCli.nouns.instrument.verbs.apply.run({ _: [badPatchFile], flags: {} }, badApply.api),
    ).rejects.toThrow(/engine_change/);
    expect(sha256File(h.projJsonPath('demo'))).toBe(hashBeforeRt);

    // Mark ins1 as referenced by a lane -> instrument.rm refuses with in_use
    const doc = await h.store.get('demo');
    doc.lanes.push({
      id: 'lane1',
      name: 'Bass',
      kind: 'instrument',
      instrumentId: 'ins1',
      gainDb: 0,
      pan: 0,
      mute: false,
      solo: false,
      stem: 'bass',
    });
    h.writeDoc(doc);

    const rmInUse = h.makeCliApi('demo');
    await expect(
      synthCli.nouns.instrument.verbs.rm.run({ _: ['ins1'], flags: {} }, rmInUse.api),
    ).rejects.toMatchObject({
      body: { refusals: [expect.objectContaining({ rule: 'in_use' })] },
    });

    // Clear lane reference -> instrument.rm succeeds
    const doc2 = await h.store.get('demo');
    doc2.lanes = [];
    h.writeDoc(doc2);
    const rmOk = h.makeCliApi('demo');
    await synthCli.nouns.instrument.verbs.rm.run({ _: ['ins1'], flags: {} }, rmOk.api);
    expect((await h.store.get('demo')).instruments).toHaveLength(0);
  });

  it('supports mutate, breed, evolve, variants, and rm --variants-of via CLI with --json and --dry-run', async () => {
    const h = makeHarness(tmpDir);
    await h.store.create('demo', 'Demo');

    // Create base subtractive instrument (ins1) and an FM instrument (ins2)
    await synthCli.nouns.instrument.verbs.new.run(
      { _: [], flags: { engine: 'subtractive', name: 'Seed lead' } },
      h.makeCliApi('demo').api,
    );
    await synthCli.nouns.instrument.verbs.new.run(
      { _: [], flags: { engine: 'fm', name: 'FM bell' } },
      h.makeCliApi('demo').api,
    );

    // 1. Mutate --dry-run prints param deltas and does not touch project.json
    const hashBeforeMutDry = sha256File(h.projJsonPath('demo'));
    const mutDry = h.makeCliApi('demo');
    await synthCli.nouns.instrument.verbs.mutate.run(
      { _: ['ins1'], flags: { variants: '3', amount: '0.25', seed: '7', keep: 'amp.env', 'dry-run': true } },
      mutDry.api,
    );
    expect(sha256File(h.projJsonPath('demo'))).toBe(hashBeforeMutDry);
    expect(mutDry.output()).toContain('dry-run mutate ins1');
    expect(mutDry.output()).toContain('->');

    // 2. Real mutate --variants 4 --json
    const mutCall = h.makeCliApi('demo', true);
    await synthCli.nouns.instrument.verbs.mutate.run(
      { _: ['ins1'], flags: { variants: '4', amount: '0.25', seed: '7', keep: 'amp.env' } },
      mutCall.api,
    );
    const mutJson = mutCall.lastValue() as {
      op: string;
      parentId: string;
      variants: Array<{ id: string; name: string; seed: number; generation: number; deltas: unknown[] }>;
    };
    expect(mutJson.op).toBe('mutate');
    expect(mutJson.parentId).toBe('ins1');
    expect(mutJson.variants).toHaveLength(4);
    expect(mutJson.variants[0].name).toBe('Seed lead · v1');
    expect(mutJson.variants[3].name).toBe('Seed lead · v4');

    const docAfterMut = await h.store.get('demo');
    const ins1 = docAfterMut.instruments.find((i) => i.id === 'ins1')!;
    const v1 = docAfterMut.instruments.find((i) => i.id === mutJson.variants[0].id)!;
    expect(v1.lineage).toEqual({ op: 'mutate', parents: ['ins1'], seed: 7, amount: 0.25, generation: 1 });
    expect(v1.params['amp.env']).toEqual(ins1.params['amp.env']);

    // 3. Breed mismatch refuses with engine_mismatch and leaves project.json untouched
    const hashBeforeMismatch = sha256File(h.projJsonPath('demo'));
    await expect(
      synthCli.nouns.instrument.verbs.breed.run(
        { _: ['ins1', 'ins2'], flags: { variants: '2', seed: '5' } },
        h.makeCliApi('demo').api,
      ),
    ).rejects.toThrow(/engine_mismatch/);
    expect(sha256File(h.projJsonPath('demo'))).toBe(hashBeforeMismatch);

    // 4. Breed two subtractive variants (--dry-run then real --json)
    const v2Id = mutJson.variants[1].id;
    const breedDry = h.makeCliApi('demo');
    await synthCli.nouns.instrument.verbs.breed.run(
      { _: [v1.id, v2Id], flags: { variants: '2', mix: '0.5', seed: '11', 'dry-run': true } },
      breedDry.api,
    );
    expect(breedDry.output()).toContain('dry-run breed');
    expect(sha256File(h.projJsonPath('demo'))).toBe(hashBeforeMismatch);

    const breedCall = h.makeCliApi('demo', true);
    await synthCli.nouns.instrument.verbs.breed.run(
      { _: [v1.id, v2Id], flags: { variants: '2', mix: '0.5', seed: '11' } },
      breedCall.api,
    );
    const breedJson = breedCall.lastValue() as {
      op: string;
      parents: string[];
      variants: Array<{ id: string; generation: number }>;
    };
    expect(breedJson.op).toBe('breed');
    expect(breedJson.parents).toEqual([v1.id, v2Id]);
    expect(breedJson.variants).toHaveLength(2);
    expect(breedJson.variants[0].generation).toBe(2);

    // 5. Evolve against a synthetic target sample + slice via library.pcm
    const docForEvo = await h.store.get('demo');
    const targetInst = {
      ...ins1,
      params: {
        ...ins1.params,
        'amp.gain': -6,
        'pitch.tune': 0,
        'filter.type': 'lowpass',
        'filter.cutoff': 850,
        'filter.q': 1.2,
      },
    };
    const detunedInst = {
      ...ins1,
      id: 'ins99',
      name: 'Detuned start',
      params: {
        ...ins1.params,
        'amp.gain': -20,
        'pitch.tune': 200,
        'filter.type': 'lowpass',
        'filter.cutoff': 12000,
        'filter.q': 5.0,
      },
    };
    docForEvo.instruments.push(detunedInst);
    docForEvo.samples.push({
      id: 'smp1',
      name: 'target.wav',
      file: 'media/target.wav',
      sha256: 'deadbeef',
      durationSec: 1.0,
      sampleRate: 24000,
      channels: 2,
      rootNote: 60,
      slices: [{ id: 'slc1', name: 'hit', startSec: 0, endSec: 1.0 }],
      tags: [],
    });
    // Also add a like-tagged comment on v1 so `variants` reports likes
    h.testAsks.push({
      id: 'cmt1',
      author: { kind: 'owner' },
      createdAt: new Date().toISOString(),
      question: 'Liked variant', context: {}, capturedStill: null,
      status: 'open',
      selection: { kind: 'item', targetId: v1.id },
      revision: docForEvo.revision,
      replies: [],
      tags: ['like'],
    });
    h.writeDoc(docForEvo);

    // Render synthetic target PCM using synth.createVoice
    const { renderNotes } = await import('./core/render-notes');
    const targetRender = renderNotes(
      targetInst,
      [{ pitch: 60, startSec: 0, durSec: 0.7, velocity: 0.85, seed: 123 }],
      { sampleRate: 24000, durationSec: 1.0, createVoice: h.services['synth.createVoice'] },
    );
    h.services['library.pcm'] = async (_proj, smpId, slcId) => {
      if (smpId === 'smp1' && (!slcId || slcId === 'slc1')) {
        return { sampleRate: 24000, channels: [targetRender.left, targetRender.right] };
      }
      throw new Error('not found');
    };

    // Dry-run evolve does not persist
    const hashBeforeEvoDry = sha256File(h.projJsonPath('demo'));
    const evoDry = h.makeCliApi('demo');
    await synthCli.nouns.instrument.verbs.evolve.run(
      { _: ['ins99'], flags: { to: 'smp1:slc1', budget: '60', population: '12', seed: '7', note: 'C4', 'dry-run': true } },
      evoDry.api,
    );
    expect(sha256File(h.projJsonPath('demo'))).toBe(hashBeforeEvoDry);
    expect(evoDry.output()).toContain('gen 1 best');
    expect(evoDry.output()).toContain('dry-run evolve ins99 -> smp1:slc1');

    // Real evolve creates improved variant with lineage + source.sliceId
    const evoCall = h.makeCliApi('demo');
    await synthCli.nouns.instrument.verbs.evolve.run(
      { _: ['ins99'], flags: { to: 'smp1:slc1', budget: '120', population: '12', seed: '7', note: 'C4' } },
      evoCall.api,
    );
    const evoVal = evoCall.lastValue() as {
      improved: boolean;
      created: string;
      startDistance: number;
      finalDistance: number;
      evaluations: number;
      progress: Array<{ gen: number; best: number }>;
    };
    expect(evoVal.improved).toBe(true);
    expect(evoVal.created).toBeTruthy();
    expect(evoVal.evaluations).toBeLessThanOrEqual(120);
    expect(evoVal.finalDistance).toBeLessThan(evoVal.startDistance);
    expect(evoCall.output()).toContain('gen 1 best');
    expect(evoCall.output()).toContain(`distance ${evoVal.startDistance.toFixed(3)} -> ${evoVal.finalDistance.toFixed(3)}`);

    const docAfterEvo = await h.store.get('demo');
    const evolvedInst = docAfterEvo.instruments.find((i) => i.id === evoVal.created)!;
    expect(evolvedInst.lineage).toEqual({ op: 'evolve', parents: ['ins99'], seed: 7, generation: 1 });
    expect(evolvedInst.source?.sampleId).toBe('smp1');
    expect(evolvedInst.source?.sliceId).toBe('slc1');
    expect(evolvedInst.source?.fitError).toBeCloseTo(evoVal.finalDistance, 5);

    // Evolve starting from an already exact target creates nothing and keeps project.json byte-identical
    docAfterEvo.instruments.push({ ...targetInst, id: 'ins100', name: 'Exact match' });
    h.writeDoc(docAfterEvo);
    const hashBeforeNoImp = sha256File(h.projJsonPath('demo'));
    const noImpCall = h.makeCliApi('demo');
    await synthCli.nouns.instrument.verbs.evolve.run(
      { _: ['ins100'], flags: { to: 'smp1:slc1', budget: '24', population: '6', seed: '7', note: 'C4' } },
      noImpCall.api,
    );
    const noImpVal = noImpCall.lastValue() as { improved: boolean; created: string | null };
    expect(noImpVal.improved).toBe(false);
    expect(noImpVal.created).toBeNull();
    expect(noImpCall.output()).toContain('did not beat start');
    expect(sha256File(h.projJsonPath('demo'))).toBe(hashBeforeNoImp);

    // 6. `aus instrument variants ins1` shows lineage tree with likes
    const varCall = h.makeCliApi('demo');
    await synthCli.nouns.instrument.verbs.variants.run({ _: ['ins1'], flags: {} }, varCall.api);
    expect(varCall.output()).toContain('ins1');
    expect(varCall.output()).toContain(v1.id);
    expect(varCall.output()).toContain('likes=1');
    expect(varCall.output()).toContain(breedJson.variants[0].id);

    // `aus instrument variants ins99` shows distance
    const evoVarCall = h.makeCliApi('demo');
    await synthCli.nouns.instrument.verbs.variants.run({ _: ['ins99'], flags: {} }, evoVarCall.api);
    expect(evoVarCall.output()).toContain('dist=');

    // 7. `aus instrument rm --variants-of ins1 --except <keepId>` cleans up all other descendants
    const keepId = breedJson.variants[0].id;
    const rmDry = h.makeCliApi('demo');
    await synthCli.nouns.instrument.verbs.rm.run(
      { _: [], flags: { 'variants-of': 'ins1', except: keepId, 'dry-run': true } },
      rmDry.api,
    );
    expect(rmDry.output()).toContain('dry-run');

    const rmCall = h.makeCliApi('demo', true);
    await synthCli.nouns.instrument.verbs.rm.run(
      { _: [], flags: { 'variants-of': 'ins1', except: keepId } },
      rmCall.api,
    );
    const rmVal = rmCall.lastValue() as { removed: string[] };
    expect(rmVal.removed).not.toContain(keepId);
    expect(rmVal.removed).toContain(v1.id);
    expect(rmVal.removed).toHaveLength(5); // 4 mutated + 1 un-excepted bred

    const finalDoc = await h.store.get('demo');
    expect(finalDoc.instruments.some((i) => i.id === 'ins1')).toBe(true);
    expect(finalDoc.instruments.some((i) => i.id === keepId)).toBe(true);
    expect(finalDoc.instruments.some((i) => i.id === v1.id)).toBe(false);
  });
});
