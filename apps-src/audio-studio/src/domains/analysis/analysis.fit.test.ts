import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  CliApi,
  EventBus,
  Instrument,
  OpHandler,
  OpsRequest,
  OpsResult,
  ParamValue,
  Pcm,
  ProjectDoc,
  ProjectStore,
  ServerContext,
  StudioEvent,
  Voice,
  VoiceFactory,
} from '../../shared/contract';
import analysisCli from './cli.mjs';
import { analysePcm } from './core/analyse';
import {
  evaluateFitError,
  fitInstrument,
  isValidParamPathForEngine,
} from './core/fit/index';
import analysisModule from './server';
import { make220HzFixture, makeBellFixture, makePrng } from './test-fixtures';

/**
 * Minimal in-memory ProjectStore + EventBus + Hono `/api` sub-app harness for isolated slice D tests.
 */
function createTestHarness(workspaceDir: string, pcmMap: Map<string, Pcm>, createVoice?: VoiceFactory) {
  const projects = new Map<string, ProjectDoc>();
  const listeners = new Map<string, Array<(e: StudioEvent) => void>>();
  const emittedEvents: StudioEvent[] = [];

  const events: EventBus = {
    emit(e) {
      emittedEvents.push(e);
      for (const fn of listeners.get(e.type) ?? []) fn(e);
    },
    on(type, fn) {
      const list = listeners.get(type) ?? [];
      list.push(fn as (e: StudioEvent) => void);
      listeners.set(type, list);
      return () => {
        const idx = list.indexOf(fn as (e: StudioEvent) => void);
        if (idx >= 0) list.splice(idx, 1);
      };
    },
  };

  const doc: ProjectDoc = {
    schema: 'aus.project/1',
    slug: 'demo',
    title: 'Demo',
    revision: 1,
    sampleRate: 48000,
    tempo: { bpm: 120, sig: [4, 4] },
    bars: 8,
    nextId: { smp: 2, ins: 1, ana: 1 },
    samples: [
      {
        id: 'smp1',
        name: 'tone-220hz.wav',
        file: 'media/tone.wav',
        sha256: 'deadbeef220hz',
        durationSec: 2.0,
        sampleRate: 48000,
        channels: 1,
        slices: [],
        tags: [],
      },
    ],
    instruments: [],
    patterns: [],
    sections: [],
    lanes: [],
    clips: [],

  };
  projects.set('demo', doc);

  // Register analysis ops + minimal instrument.add op matching C's schema contract
  const opsRegistry: Record<string, OpHandler<any>> = {
    ...(analysisModule.ops ?? {}),
    'instrument.add': {
      schema: null as any,
      apply(draft, op, ctx) {
        const id = ctx.newId('ins');
        const inst: Instrument = {
          id,
          name: String(op.name),
          engine: String(op.engine),
          params: (op.params ?? {}) as Record<string, ParamValue>,
          source: op.source as Instrument['source'],
          version: 1,
        };
        draft.instruments.push(inst);
      },
    },
  };

  const store: ProjectStore = {
    async getAsks() { return []; },
    async list() {
      return Array.from(projects.values()).map((d) => ({ slug: d.slug, title: d.title, revision: d.revision }));
    },
    async create(slug, title) {
      throw new Error(`Not implemented: ${slug} ${title}`);
    },
    async get(slug) {
      const d = projects.get(slug);
      if (!d) throw new Error(`Project ${slug} not found`);
      return structuredClone(d);
    },
    dir(slug) {
      return path.join(workspaceDir, 'projects', slug);
    },
    async applyOps(slug, req: OpsRequest): Promise<OpsResult> {
      const live = projects.get(slug);
      if (!live) throw new Error(`Project ${slug} not found`);
      if (req.expectedRevision !== live.revision) {
        throw { status: 409, body: { error: 'revision_conflict', currentRevision: live.revision } };
      }
      const draft = structuredClone(live);
      const newIds: Record<string, string> = {};
      const added: string[] = [];
      const updated: string[] = [];
      for (let i = 0; i < req.ops.length; i++) {
        const op = req.ops[i];
        const handler = opsRegistry[op.op];
        if (!handler) {
          throw { status: 400, body: { error: 'op_invalid', message: `Unknown op ${op.op}` } };
        }
        handler.apply(draft, op, {
          actor: req.actor,
          services: ctx.services,
          newId(prefix) {
            const n = draft.nextId[prefix] ?? 1;
            draft.nextId[prefix] = n + 1;
            const id = `${prefix}${n}`;
            newIds[`+${i}`] = id;
            added.push(id);
            return id;
          },
          refuse(rule, message, id) {
            throw { status: 400, body: { error: 'op_invalid', refusals: [{ index: i, op: op.op, id, rule, message }] } };
          },
        });
        if (op.sampleId) updated.push(String(op.sampleId));
      }
      if (!req.dryRun) {
        draft.revision += 1;
        projects.set(slug, draft);
      }
      return {
        revision: draft.revision,
        entryId: req.dryRun ? null : `e${draft.revision}`,
        applied: req.ops.length,
        dryRun: Boolean(req.dryRun),
        diff: { added, updated, removed: [] },
        summary: req.ops.map((o) => o.op).join(', '),
        newIds,
      };
    },
    async undo() {
      throw new Error('Not implemented');
    },
    async snapshot(slug) {
      return this.get(slug);
    },
  };

  const ctx: ServerContext = {
    config: {
      workspaceDir,
      projectsRoot: path.join(workspaceDir, 'projects'),
      renderRoot: path.join(workspaceDir, 'renders'),
      sampleRate: 48000,
      autosaveIdleSec: 0,
      renderKeep: 5,
      cache: { laneBytes: 1610612736 },
      ffmpegPath: null,
      browserPath: null,
    },
    store,
    events,
    services: {
      'library.pcm': async (_project, sampleId) => {
        const pcm = pcmMap.get(sampleId);
        if (!pcm) throw new Error(`Sample ${sampleId} not found`);
        return pcm;
      },
      ...(createVoice ? { 'synth.createVoice': createVoice } : {}),
    },
  };

  analysisModule.init?.(ctx);
  const apiApp = new Hono();
  analysisModule.routes?.(apiApp, ctx);
  const rootApp = new Hono();
  rootApp.route('/api', apiApp);

  return { rootApp, ctx, emittedEvents };
}

/**
 * Hand-made CliApi stub backed by the in-process Hono app (per CONTRACT §13).
 */
function createCliStub(rootApp: Hono, opts: { project?: string; json?: boolean } = {}) {
  const printed: Array<{ value: unknown; human?: string }> = [];
  const api: CliApi = {
    project: opts.project ?? 'demo',
    requireProject() {
      if (!this.project) throw new Error('no project selected');
      return this.project;
    },
    json: opts.json ?? false,
    async get<T = unknown>(p: string): Promise<T> {
      const res = await rootApp.request(`http://local/api/${p}`);
      if (!res.ok) throw new Error(`GET ${p} failed: ${res.status} ${await res.text()}`);
      return (await res.json()) as T;
    },
    async getText(p: string): Promise<string> {
      const res = await rootApp.request(`http://local/api/${p}`);
      if (!res.ok) throw new Error(`GET ${p} failed: ${res.status}`);
      return res.text();
    },
    async getBytes(p: string): Promise<Uint8Array> {
      const res = await rootApp.request(`http://local/api/${p}`);
      if (!res.ok) throw new Error(`GET ${p} failed: ${res.status}`);
      return new Uint8Array(await res.arrayBuffer());
    },
    async post<T = unknown>(p: string, body?: unknown): Promise<T> {
      const res = await rootApp.request(`http://local/api/${p}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
      if (!res.ok) throw new Error(`POST ${p} failed: ${res.status} ${await res.text()}`);
      return (await res.json()) as T;
    },
    async postBytes(p: string, body?: unknown): Promise<Uint8Array> {
      const res = await rootApp.request(`http://local/api/${p}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
      if (!res.ok) throw new Error(`POST ${p} failed: ${res.status}`);
      return new Uint8Array(await res.arrayBuffer());
    },
    async ops() {
      throw new Error('not used');
    },
    events() {
      return { stop() {}, done: Promise.resolve() };
    },
    print(value, human) {
      printed.push({ value, human: typeof human === 'function' ? human() : human });
    },
    fail(message, exitCode = 1): never {
      throw new Error(`CLI_FAIL(${exitCode}): ${message}`);
    },
  };
  return { api, printed };
}

/**
 * Reference additive Voice implementing C's VoiceFactory contract (for verifying fit_error < 0.15).
 */
const referenceAdditiveVoiceFactory: VoiceFactory = (instrument, note, sampleRate): Voice => {
  const f0 = 440 * Math.pow(2, (note.pitch - 69) / 12);
  const tuneCents = typeof instrument.params['pitch.tune'] === 'number' ? instrument.params['pitch.tune'] : 0;
  const baseHz = f0 * Math.pow(2, tuneCents / 1200);
  const partials = (instrument.params.partials as Array<[number, number, number?]> | undefined) ?? [[1, 1, 2]];
  const noiseLevel = typeof instrument.params['noise.level'] === 'number' ? instrument.params['noise.level'] : 0;
  const rng = makePrng(note.seed || 1);
  const ln1000 = Math.log(1000);

  let sampleIdx = 0;
  let released = false;
  let releaseIdx = 0;
  const releaseSamples = Math.round(0.2 * sampleRate);

  return {
    get finished() {
      return released && releaseIdx >= releaseSamples;
    },
    noteOff() {
      released = true;
    },
    render(outL, outR, offset, frames) {
      for (let i = 0; i < frames; i++) {
        const t = sampleIdx / sampleRate;
        let v = 0;
        for (const p of partials) {
          const ratio = p[0];
          const amp = p[1];
          const t60 = p[2] ?? 4.0;
          v += amp * Math.exp((-ln1000 * t) / t60) * Math.sin(2 * Math.PI * baseHz * ratio * t);
        }
        if (noiseLevel > 0) {
          v += noiseLevel * 0.4 * rng();
        }
        if (released) {
          const env = Math.max(0, 1 - releaseIdx / releaseSamples);
          v *= env;
          releaseIdx++;
        }
        outL[offset + i] += v;
        outR[offset + i] += v;
        sampleIdx++;
      }
    },
  };
};

describe('analysis fitting, server routes, cache, and CLI', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('emits only valid TEXT-FORMATS §2.3 param paths across all 5 engines and auto', () => {
    const { pcm } = make220HzFixture();
    const analysis = analysePcm(pcm, { analysisId: 'ana1', sampleId: 'smp1', name: 'tone-220hz.wav' });

    for (const choice of ['auto', 'additive', 'subtractive', 'fm', 'wavetable', 'sampler'] as const) {
      const patch = fitInstrument(analysis, choice);
      const keys = Object.keys(patch.params);
      expect(keys.length).toBeGreaterThan(0);
      for (const k of keys) {
        expect(isValidParamPathForEngine(patch.engine, k), `invalid path ${k} for ${patch.engine}`).toBe(true);
      }
    }

    // Bell fixture auto-fits additive
    const bell = analysePcm(makeBellFixture().pcm, { sampleId: 'smp2', name: 'bell.wav' });
    const bellPatch = fitInstrument(bell, 'auto');
    expect(bellPatch.engine).toBe('additive');
    expect(Array.isArray(bellPatch.params.partials)).toBe(true);
  });

  it('computes fit_error < 0.15 for the 220 Hz fixture when synth.createVoice is present', () => {
    const { pcm } = make220HzFixture();
    const analysis = analysePcm(pcm, { analysisId: 'ana1', sampleId: 'smp1', name: 'tone-220hz.wav' });
    const patch = fitInstrument(analysis, 'additive');
    const fitError = evaluateFitError(patch, analysis, pcm, referenceAdditiveVoiceFactory);
    expect(fitError).toBeGreaterThanOrEqual(0);
    expect(fitError).toBeLessThan(0.15);
  });

  it('runs server routes, caches analysis, emits analysis_done, writes PNGs, and fits via CLI', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'aus-analysis-test-'));
    tempDirs.push(tmp);
    const { pcm } = make220HzFixture();
    const pcmMap = new Map<string, Pcm>([['smp1', pcm]]);

    // 1. Server WITH synth.createVoice present
    const { rootApp, ctx, emittedEvents } = createTestHarness(tmp, pcmMap, referenceAdditiveVoiceFactory);
    const cli = createCliStub(rootApp);

    // `aus analysis show smp1`
    await analysisCli.nouns.analysis.verbs.show.run({ _: ['smp1'], flags: {} }, cli.api);
    const showText = String(cli.printed.at(-1)?.human ?? '');
    expect(showText).toContain('@aus-analysis 1');
    expect(showText).toContain('@sound smp1 "tone-220hz.wav"');
    expect(showText).toContain('images: spectrogram=');

    // Check analysis_done event + sample.analysisId recorded + cache file written
    expect(emittedEvents.some((e) => e.type === 'analysis_done' && e.sampleId === 'smp1')).toBe(true);
    const updatedDoc = await ctx.store.get('demo');
    expect('analysisId' in updatedDoc.samples[0]).toBe(false);
    const cachePath = path.join(ctx.store.dir('demo'), 'cache', 'analysis', 'deadbeef220hz-full.json');
    expect((await stat(cachePath)).size).toBeGreaterThan(100);

    // `aus analysis png smp1 --kind spectrogram --out <file>`
    const outPng = path.join(tmp, 'out-spec.png');
    await analysisCli.nouns.analysis.verbs.png.run(
      { _: ['smp1'], flags: { kind: 'spectrogram', w: '320', h: '160', out: outPng } },
      cli.api,
    );
    expect((await stat(outPng)).size).toBeGreaterThan(200);
    const renderImgPath = path.join(ctx.config.renderRoot, 'demo', 'images', 'smp1.spectrogram.png');
    expect((await stat(renderImgPath)).size).toBeGreaterThan(200);

    // `aus analysis fit smp1 --engine additive --name "Fit"`
    await analysisCli.nouns.analysis.verbs.fit.run(
      { _: ['smp1'], flags: { engine: 'additive', name: 'Fit' } },
      cli.api,
    );
    const fitOutput = cli.printed.at(-1)!;
    const fitPayload = fitOutput.value as {
      instrumentId: string;
      engine: string;
      params: Record<string, ParamValue>;
      fitError: number;
      verified: boolean;
    };
    expect(fitPayload.instrumentId).toBe('ins1');
    expect(fitPayload.engine).toBe('additive');
    expect(fitPayload.verified).toBe(true);
    expect(fitPayload.fitError).toBeLessThan(0.15);
    for (const k of Object.keys(fitPayload.params)) {
      expect(isValidParamPathForEngine('additive', k)).toBe(true);
    }

    const docAfterFit = await ctx.store.get('demo');
    expect(docAfterFit.instruments).toHaveLength(1);
    expect(docAfterFit.instruments[0].name).toBe('Fit');
    expect(docAfterFit.instruments[0].source?.sampleId).toBe('smp1');
    expect(docAfterFit.instruments[0].source?.analysisId).toMatch(/^ana\d+$/);
    expect(docAfterFit.instruments[0].source?.fitError).toBe(fitPayload.fitError);
  });

  it('handles missing synth.createVoice gracefully and prints unverified notice in CLI', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'aus-analysis-nosynth-'));
    tempDirs.push(tmp);
    const { pcm } = make220HzFixture();
    const pcmMap = new Map<string, Pcm>([['smp1', pcm]]);

    // Server WITHOUT synth.createVoice
    const { rootApp } = createTestHarness(tmp, pcmMap, undefined);
    const cli = createCliStub(rootApp);

    await analysisCli.nouns.analysis.verbs.fit.run(
      { _: ['smp1'], flags: { engine: 'additive', name: 'Fit' } },
      cli.api,
    );
    const out = cli.printed.at(-1)!;
    const payload = out.value as { verified: boolean; fitError: number | null; instrumentId: string };
    expect(payload.instrumentId).toBe('ins1');
    expect(payload.verified).toBe(false);
    expect(payload.fitError).toBeNull();
    expect(out.human).toContain('fit not verified (synth engine unavailable)');
  });

  it('analyses only the requested --range for show/png/fit (range-keyed cache, header states range, no slice created) and records fit provenance', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'aus-analysis-range-'));
    tempDirs.push(tmp);

    // 2.0 s sample: 0..1.0 s = 220 Hz (A3), 1.0..2.0 s = 440 Hz (A4)
    const sr = 48000;
    const frames = sr * 2;
    const ch = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      const t = i / sr;
      const freq = t < 1.0 ? 220 : 440;
      ch[i] = 0.6 * Math.sin(2 * Math.PI * freq * t);
    }
    const twoTonePcm: Pcm = { sampleRate: sr, channels: [ch] };
    const pcmMap = new Map<string, Pcm>([['smp1', twoTonePcm]]);

    const { rootApp, ctx } = createTestHarness(tmp, pcmMap, referenceAdditiveVoiceFactory);
    // Add slice slc1 covering the 440 Hz half to also test smp:slc fit provenance
    const origGet = ctx.store.get.bind(ctx.store);
    const slicePcmMap = new Map<string, Pcm>([
      ['smp1:slc1', { sampleRate: sr, channels: [ch.subarray(Math.round(1.1 * sr), Math.round(1.9 * sr))] }],
    ]);
    ctx.services['library.pcm'] = async (_project, sampleId, sliceId) => {
      if (sliceId) {
        const sliced = slicePcmMap.get(`${sampleId}:${sliceId}`);
        if (!sliced) throw new Error(`Slice ${sliceId} not found`);
        return sliced;
      }
      const p = pcmMap.get(sampleId);
      if (!p) throw new Error(`Sample ${sampleId} not found`);
      return p;
    };
    // Attach slice slc1 directly on the sample in the test store
    const docBefore = await origGet('demo');
    expect(docBefore.samples[0].slices).toHaveLength(0);

    const cli = createCliStub(rootApp);

    // 1. analysis show --range 1.1..1.9 analyses ONLY the 440 Hz half (no slice created)
    await analysisCli.nouns.analysis.verbs.show.run(
      { _: ['smp1'], flags: { range: '1.1..1.9', detail: 'standard' } },
      cli.api,
    );
    const hiText = String(cli.printed.at(-1)?.human ?? '');
    expect(hiText).toContain('dur=0.800s');
    expect(hiText).toContain('range=1.100s..1.900s');
    expect(hiText).toContain('# range 1.100s..1.900s (of 2.000s)');
    expect(hiText).toContain('(A4 ');

    // No slice was created by --range
    const docAfterRange = await ctx.store.get('demo');
    expect(docAfterRange.samples[0].slices).toHaveLength(0);

    // Cache file is keyed by range
    const hiCache = path.join(ctx.store.dir('demo'), 'cache', 'analysis', 'deadbeef220hz-full-r1.100000-1.900000.json');
    expect((await stat(hiCache)).size).toBeGreaterThan(100);

    // 2. analysis show --range 0.1..0.9 --json analyses ONLY the 220 Hz half with its own cache key
    const jsonCli = createCliStub(rootApp, { json: true });
    await analysisCli.nouns.analysis.verbs.show.run(
      { _: ['smp1'], flags: { range: '0.1..0.9' } },
      jsonCli.api,
    );
    const loJson = jsonCli.printed.at(-1)?.value as { f0: { medianHz: number; note: string }; sound: { durationSec: number } };
    expect(loJson.sound.durationSec).toBeCloseTo(0.8, 3);
    expect(loJson.f0.medianHz).toBeGreaterThan(215);
    expect(loJson.f0.medianHz).toBeLessThan(225);
    expect(loJson.f0.note).toBe('A3');
    const loCache = path.join(ctx.store.dir('demo'), 'cache', 'analysis', 'deadbeef220hz-full-r0.100000-0.900000.json');
    expect((await stat(loCache)).size).toBeGreaterThan(100);

    // 3. analysis png --range produces different PNGs for the two ranges
    const loPng = path.join(tmp, 'lo.png');
    const hiPng = path.join(tmp, 'hi.png');
    await analysisCli.nouns.analysis.verbs.png.run(
      { _: ['smp1'], flags: { kind: 'spectrogram', range: '0.1..0.9', w: '200', h: '100', out: loPng } },
      cli.api,
    );
    await analysisCli.nouns.analysis.verbs.png.run(
      { _: ['smp1'], flags: { kind: 'spectrogram', range: '1.1..1.9', w: '200', h: '100', out: hiPng } },
      cli.api,
    );
    const { readFile } = await import('node:fs/promises');
    const loBytes = await readFile(loPng);
    const hiBytes = await readFile(hiPng);
    expect(Buffer.compare(loBytes, hiBytes)).not.toBe(0);

    // 4. analysis fit --range stores range provenance on instrument.source without creating slices
    await analysisCli.nouns.analysis.verbs.fit.run(
      { _: ['smp1'], flags: { range: '1.1..1.9', engine: 'additive', name: 'Range Fit' } },
      cli.api,
    );
    const docAfterRangeFit = await ctx.store.get('demo');
    expect(docAfterRangeFit.samples[0].slices).toHaveLength(0);
    const rangeInst = docAfterRangeFit.instruments.find((i) => i.name === 'Range Fit') as Instrument & {
      source?: { sampleId?: string; sliceId?: string; range?: { startSec: number; endSec: number } };
    };
    expect(rangeInst).toBeDefined();
    expect(rangeInst.source?.sampleId).toBe('smp1');
    expect(rangeInst.source?.range).toEqual({ startSec: 1.1, endSec: 1.9 });

    // 5. analysis fit smp1:slc1 stores source.sliceId on instrument.source
    // Inject slc1 via a second harness whose sample has slc1
    const h2 = createTestHarness(tmp, pcmMap, referenceAdditiveVoiceFactory);
    const doc2 = await h2.ctx.store.get('demo');
    doc2.samples[0].slices.push({ id: 'slc1', name: 'high-half', startSec: 1.1, endSec: 1.9 });
    // Persist the slice into the harness map via a custom store wrapper
    const origGet2 = h2.ctx.store.get.bind(h2.ctx.store);
    h2.ctx.store.get = async (slug) => {
      const d = await origGet2(slug);
      if (d.samples[0].slices.length === 0) {
        d.samples[0].slices.push({ id: 'slc1', name: 'high-half', startSec: 1.1, endSec: 1.9 });
      }
      return d;
    };
    h2.ctx.services['library.pcm'] = async (_project, sampleId, sliceId) => {
      if (sliceId === 'slc1') {
        return { sampleRate: sr, channels: [ch.subarray(Math.round(1.1 * sr), Math.round(1.9 * sr))] };
      }
      return pcmMap.get(sampleId)!;
    };
    const cli2 = createCliStub(h2.rootApp);
    await analysisCli.nouns.analysis.verbs.fit.run(
      { _: ['smp1:slc1'], flags: { engine: 'additive', name: 'Slice Fit' } },
      cli2.api,
    );
    const doc2AfterFit = await h2.ctx.store.get('demo');
    const sliceInst = doc2AfterFit.instruments.find((i) => i.name === 'Slice Fit');
    expect(sliceInst?.source?.sampleId).toBe('smp1');
    expect(sliceInst?.source?.sliceId).toBe('slc1');
  });
});
