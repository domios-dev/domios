import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { executeOpsBatch } from '../../../server/ops-engine';
import type {
  Actor,
  CliApi,
  EventBus,
  Op,
  OpsRequest,
  OpsResult,
  Pcm,
  ProjectDoc,
  ProjectStore,
  RenderManifest,
  ServerContext,
  StudioConfig,
  StudioEvent,
} from '../../shared/contract';
import { arrangeOps } from '../arrange/ops';
import renderCli from './cli.mjs';
import { readLatestManifest, readSavedSnapshot, writeSavedSnapshot } from './core/contract-writer';
import { createTestSineVoiceFactory, type MixKernelRunner } from './core/mix';
import { decodeWav } from './core/wav';
import { createRenderDomain, type RenderDomainOptions, type RenderTimerAdapter } from './server';

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function makeDrumSample(sampleRate: number): Pcm {
  const len = sampleRate;
  const left = new Float32Array(len);
  const right = new Float32Array(len);
  const quarter = Math.floor(0.25 * sampleRate);
  for (let i = 0; i < quarter; i++) {
    const t = i / sampleRate;
    const env = Math.exp(-t * 24);
    const s = Math.sin(2 * Math.PI * (90 * Math.exp(-t * 10) + 42) * t) * 0.4 * env;
    left[i] = s;
    right[i] = s;
  }
  for (let i = 0; i < quarter; i++) {
    const t = i / sampleRate;
    const env = Math.exp(-t * 32);
    const s = Math.sin(2 * Math.PI * 195 * t) * 0.3 * env;
    left[quarter + i] = s;
    right[quarter + i] = s;
  }
  return { sampleRate, channels: [left, right] };
}

function makeProjectDoc(slug: string, opts?: { bars?: number; revision?: number }): ProjectDoc {
  const bars = opts?.bars ?? 2;
  const totalBeats = bars * 4;
  return {
    schema: 'aus.project/1',
    slug,
    title: 'Contract Demo',
    revision: opts?.revision ?? 1,
    sampleRate: 48000,
    tempo: { bpm: 120, sig: [4, 4] },
    bars,
    nextId: { smp: 2, slc: 3, ins: 2, pat: 2, n: 5, lane: 3, clip: 3, sec: 2 },
    samples: [
      {
        id: 'smp1',
        name: 'drumloop.wav',
        file: 'media/drumloop.wav',
        sha256: 'abc123',
        durationSec: 1.0,
        sampleRate: 48000,
        channels: 2,
        slices: [
          { id: 'slc1', name: 'kick', startSec: 0, endSec: 0.25 },
          { id: 'slc2', name: 'snare', startSec: 0.25, endSec: 0.5 },
        ],
        tags: ['drums'],
      },
    ],
    instruments: [
      { id: 'ins1', name: 'Lead', engine: 'subtractive', params: {}, version: 1 },
    ],
    patterns: [
      {
        id: 'pat1',
        name: 'Hook',
        instrumentId: 'ins1',
        lengthBeats: 4,
        notes: [
          { id: 'n1', pitch: 52, startBeat: 0, durBeats: 1, velocity: 0.85 },
          { id: 'n2', pitch: 55, startBeat: 2, durBeats: 1.5, velocity: 0.75 },
        ],
      },
    ],
    sections: [{ id: 'sec1', name: 'Main', startBeat: 0, endBeat: totalBeats }],
    lanes: [
      {
        id: 'lane1',
        name: 'Lead',
        kind: 'instrument',
        instrumentId: 'ins1',
        gainDb: -3,
        pan: -0.15,
        mute: false,
        solo: false,
        stem: 'lead',
      },
      {
        id: 'lane2',
        name: 'Drums',
        kind: 'audio',
        gainDb: -2,
        pan: 0.15,
        mute: false,
        solo: false,
        stem: 'drums',
      },
    ],
    clips: [
      {
        id: 'clip1',
        laneId: 'lane1',
        startBeat: 0,
        lengthBeats: totalBeats,
        source: { kind: 'pattern', patternId: 'pat1' },
        offsetBeats: 0,
        loop: true,
        gainDb: 0,
      },
      {
        id: 'clip2',
        laneId: 'lane2',
        startBeat: 0,
        lengthBeats: totalBeats,
        source: { kind: 'sample', sampleId: 'smp1', sliceId: 'slc1' },
        offsetBeats: 0,
        loop: true,
        gainDb: 0,
      },
    ],

  };
}

class FakeTimerClock implements RenderTimerAdapter {
  private nowMs = 1_700_000_000_000;
  private nextId = 1;
  private scheduled = new Map<number, { fireAt: number; fn: () => void }>();

  setTimeout(fn: () => void, ms: number): number {
    const id = this.nextId++;
    this.scheduled.set(id, { fireAt: this.nowMs + ms, fn });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.scheduled.delete(handle as number);
  }

  now(): number {
    return this.nowMs;
  }

  async advanceBy(ms: number): Promise<void> {
    const target = this.nowMs + ms;
    while (true) {
      let nextKey: number | null = null;
      let earliest = Infinity;
      for (const [id, entry] of this.scheduled) {
        if (entry.fireAt <= target && entry.fireAt < earliest) {
          earliest = entry.fireAt;
          nextKey = id;
        }
      }
      if (nextKey === null) break;
      const entry = this.scheduled.get(nextKey)!;
      this.scheduled.delete(nextKey);
      this.nowMs = entry.fireAt;
      entry.fn();
      // Let microtasks flush
      await Promise.resolve();
      await Promise.resolve();
    }
    this.nowMs = target;
  }
}

type EventForType<T extends StudioEvent['type']> = T extends 'render_started' | 'render_done' | 'render_failed'
  ? Extract<StudioEvent, { type: 'render_started' | 'render_done' | 'render_failed' }>
  : Extract<StudioEvent, { type: T }>;

interface TestHarness {
  workspaceDir: string;
  config: StudioConfig;
  app: Hono;
  ctx: ServerContext;
  docs: Map<string, ProjectDoc>;
  events: StudioEvent[];
  waitForEvent<T extends StudioEvent['type']>(
    type: T,
    predicate?: (ev: EventForType<T>) => boolean,
  ): Promise<EventForType<T>>;
  bumpRevision(slug: string, mutate?: (doc: ProjectDoc) => void): ProjectDoc;
  makeCliApi(slug: string, json?: boolean, cwd?: string): {
    api: CliApi & { cwd: string };
    printed: Array<{ value: unknown; human?: string }>;
  };
  dispose(): void;
}

function createInProcessBackend(
  workspaceDir: string,
  opts?: {
    configOverrides?: Partial<StudioConfig>;
    domainOptions?: RenderDomainOptions;
    withSynth?: boolean;
    initialDocs?: ProjectDoc[];
  },
): TestHarness {
  const config: StudioConfig = {
    workspaceDir,
    projectsRoot: path.join(workspaceDir, 'projects'),
    renderRoot: path.join(workspaceDir, 'renders'),
    sampleRate: 48000,
    autosaveIdleSec: 20,
    renderKeep: 5,
    cache: { laneBytes: 1610612736 },
    ffmpegPath: null,
    browserPath: null,
    ...opts?.configOverrides,
  };

  const seedProjectFile = (d: ProjectDoc) => {
    const dir = path.join(config.projectsRoot, d.slug);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'head.json'), JSON.stringify(d));
  };

  const docs = new Map<string, ProjectDoc>();
  for (const d of opts?.initialDocs ?? []) {
    const clone = structuredClone(d);
    docs.set(d.slug, clone);
    seedProjectFile(clone);
  }

  const listeners = new Map<string, Set<(e: StudioEvent) => void>>();
  const recordedEvents: StudioEvent[] = [];

  const events: EventBus = {
    emit(e) {
      recordedEvents.push(e);
      const set = listeners.get(e.type);
      if (set) {
        for (const fn of Array.from(set)) fn(e);
      }
    },
    on(type, fn) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn as (e: StudioEvent) => void);
      return () => set!.delete(fn as (e: StudioEvent) => void);
    },
  };

  const store: ProjectStore = {
    async getAsks() { return []; },
    async list() {
      return Array.from(docs.values()).map((d) => ({ slug: d.slug, title: d.title, revision: d.revision }));
    },
    async create(slug, title) {
      const d = makeProjectDoc(slug);
      if (title) d.title = title;
      docs.set(slug, d);
      seedProjectFile(d);
      return structuredClone(d);
    },
    async get(slug) {
      const d = docs.get(slug);
      if (!d) throw new Error(`Project "${slug}" not found`);
      return structuredClone(d);
    },
    dir(slug) {
      return path.join(config.projectsRoot, slug);
    },
    async applyOps(slug: string, req: OpsRequest): Promise<OpsResult> {
      const d = docs.get(slug);
      if (!d) throw new Error(`Project "${slug}" not found`);
      const handlers = new Map(Object.entries(arrangeOps));
      const batch = executeOpsBatch(d, req, handlers, {});
      if (!req.dryRun && batch.changed) {
        docs.set(slug, batch.nextDoc);
        events.emit({
          type: 'ops_applied',
          project: slug,
          revision: batch.result.revision,
          entryId: batch.result.entryId ?? '',
          actor: req.actor,
          diff: batch.result.diff,
        });
      }
      return batch.result;
    },
    async undo(_slug: string, _entryId: string, _expectedRevision: number, _actor: Actor): Promise<OpsResult> {
      throw new Error('Not implemented in render harness');
    },
    async snapshot(slug, revision) {
      const snap = await readSavedSnapshot(path.join(config.projectsRoot, slug), revision);
      if (!snap) throw new Error(`Snapshot ${slug}@${revision} not found`);
      return snap;
    },
  };

  const pcmSample = makeDrumSample(48000);
  const ctx: ServerContext = {
    config,
    store,
    events,
    services: {
      'library.pcm': async (_project, sampleId) => {
        if (sampleId === 'smp1') return pcmSample;
        throw new Error(`Unknown sample ${sampleId}`);
      },
      ...(opts?.withSynth !== false ? { 'synth.createVoice': createTestSineVoiceFactory() } : {}),
    },
  };

  const domain = createRenderDomain(opts?.domainOptions);
  domain.init?.(ctx);

  const apiApp = new Hono();
  apiApp.get('/health', (c) => c.json({ ok: true }));
  apiApp.get('/projects/:slug', async (c) => {
    try {
      return c.json(await store.get(c.req.param('slug')));
    } catch (err) {
      return c.json({ error: 'unknown_id', message: err instanceof Error ? err.message : 'Not found' }, 404);
    }
  });
  apiApp.post('/projects/:slug/ops', async (c) => {
    const slug = c.req.param('slug');
    const body = (await c.req.json()) as OpsRequest;
    const res = await store.applyOps(slug, body);
    return c.json(res);
  });
  domain.routes?.(apiApp, ctx);

  const rootApp = new Hono();
  rootApp.route('/api', apiApp);

  const waitForEvent = <T extends StudioEvent['type']>(
    type: T,
    predicate?: (ev: EventForType<T>) => boolean,
  ): Promise<EventForType<T>> => {
    return new Promise((resolve) => {
      const unsub = events.on(type, (rawEv) => {
        const ev = rawEv as unknown as EventForType<T>;
        if (!predicate || predicate(ev)) {
          unsub();
          resolve(ev);
        }
      });
    });
  };

  const bumpRevision = (slug: string, mutate?: (doc: ProjectDoc) => void): ProjectDoc => {
    const doc = docs.get(slug)!;
    if (mutate) mutate(doc);
    doc.revision += 1;
    events.emit({
      type: 'ops_applied',
      project: slug,
      revision: doc.revision,
      entryId: `e${doc.revision}`,
      actor: { kind: 'agent', label: 'test' },
      diff: { added: [], updated: [], removed: [] },
    });
    return structuredClone(doc);
  };

  const makeCliApi = (slug: string, json: boolean = true, cwd: string = workspaceDir) => {
    const printed: Array<{ value: unknown; human?: string }> = [];
    const api: CliApi & { cwd: string } = {
      project: slug,
      cwd,
      requireProject: () => slug,
      json,
      async get<T = unknown>(p: string): Promise<T> {
        const res = await rootApp.request(`http://localhost/api/${p}`);
        if (!res.ok) throw new Error(`GET ${p} failed (${res.status}): ${await res.text()}`);
        return (await res.json()) as T;
      },
      async getText(p: string): Promise<string> {
        const res = await rootApp.request(`http://localhost/api/${p}`);
        if (!res.ok) throw new Error(`GET ${p} failed (${res.status})`);
        return res.text();
      },
      async getBytes(p: string): Promise<Uint8Array> {
        const res = await rootApp.request(`http://localhost/api/${p}`);
        if (!res.ok) throw new Error(`GET ${p} failed (${res.status})`);
        return new Uint8Array(await res.arrayBuffer());
      },
      async post<T = unknown>(p: string, body?: unknown): Promise<T> {
        const res = await rootApp.request(`http://localhost/api/${p}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        if (!res.ok) throw new Error(`POST ${p} failed (${res.status}): ${await res.text()}`);
        return (await res.json()) as T;
      },
      async postBytes(p: string, body?: unknown): Promise<Uint8Array> {
        const res = await rootApp.request(`http://localhost/api/${p}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        if (!res.ok) throw new Error(`POST ${p} failed (${res.status})`);
        return new Uint8Array(await res.arrayBuffer());
      },
      async ops(ops: Op[], opOpts?: { dryRun?: boolean }): Promise<OpsResult> {
        const d = await store.get(slug);
        return store.applyOps(slug, {
          expectedRevision: d.revision,
          actor: { kind: 'agent', label: 'render-cli-test' },
          ops,
          dryRun: opOpts?.dryRun,
        });
      },
      events() {
        return { stop() {}, done: Promise.resolve() };
      },
      print(value, human) {
        printed.push({ value, human: typeof human === 'function' ? human() : human });
      },
      fail(message, code = 1): never {
        const err = new Error(message) as Error & { exitCode: number };
        err.exitCode = code;
        throw err;
      },
    };
    return { api, printed };
  };

  return {
    workspaceDir,
    config,
    app: rootApp,
    ctx,
    docs,
    events: recordedEvents,
    waitForEvent,
    bumpRevision,
    makeCliApi,
    dispose: () => domain.getController?.()?.dispose(),
  };
}

const tempDirs: string[] = [];

async function makeTempWorkspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-render-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('render contract, determinism, atomicity, autosave, retention, export & CLI', () => {
  it('determinism: rendering the same saved snapshot twice and after backend restart produces byte-identical mix.wav and stems (sha256)', async () => {
    const ws = await makeTempWorkspace();
    const fixture = makeProjectDoc('demo', { bars: 2, revision: 1 });

    // Backend #1: first render
    const b1 = createInProcessBackend(ws, { initialDocs: [fixture] });
    const r1Res = await b1.app.request('http://localhost/api/projects/demo/render', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ wait: true }),
    });
    expect(r1Res.status).toBe(200);
    const r1 = (await r1Res.json()) as { revision: number; sha256: string; path: string; stems: Array<{ name: string; path: string }> };

    const mixBytes1 = await fs.readFile(path.join(b1.config.renderRoot, r1.path));
    const stemHashes1 = await Promise.all(
      r1.stems.map(async (s) => ({
        name: s.name,
        sha: sha256(await fs.readFile(path.join(b1.config.renderRoot, s.path))),
      })),
    );

    // Backend #1: second render of the exact same saved snapshot
    const r2Res = await b1.app.request('http://localhost/api/projects/demo/render', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ wait: true }),
    });
    expect(r2Res.status).toBe(200);
    const r2 = (await r2Res.json()) as typeof r1;
    const mixBytes2 = await fs.readFile(path.join(b1.config.renderRoot, r2.path));
    const stemHashes2 = await Promise.all(
      r2.stems.map(async (s) => ({
        name: s.name,
        sha: sha256(await fs.readFile(path.join(b1.config.renderRoot, s.path))),
      })),
    );
    b1.dispose();

    // Backend #2 (fresh restart against the same workspace)
    const b2 = createInProcessBackend(ws, { initialDocs: [fixture] });
    const r3Res = await b2.app.request('http://localhost/api/projects/demo/render', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ wait: true }),
    });
    expect(r3Res.status).toBe(200);
    const r3 = (await r3Res.json()) as typeof r1;
    const mixBytes3 = await fs.readFile(path.join(b2.config.renderRoot, r3.path));
    const stemHashes3 = await Promise.all(
      r3.stems.map(async (s) => ({
        name: s.name,
        sha: sha256(await fs.readFile(path.join(b2.config.renderRoot, s.path))),
      })),
    );

    // Saving & rendering never mutated document revision
    expect((await b2.ctx.store.get('demo')).revision).toBe(1);
    b2.dispose();

    expect(sha256(mixBytes1)).toBe(r1.sha256);
    expect(sha256(mixBytes2)).toBe(sha256(mixBytes1));
    expect(sha256(mixBytes3)).toBe(sha256(mixBytes1));
    expect(stemHashes2).toEqual(stemHashes1);
    expect(stemHashes3).toEqual(stemHashes1);
  });

  it('render contract & atomicity: reader polling latest.json during renders never sees missing or partial WAVs', async () => {
    const ws = await makeTempWorkspace();
    const fixture = makeProjectDoc('demo', { bars: 2, revision: 1 });
    const b = createInProcessBackend(ws, { initialDocs: [fixture] });

    const observedRevisions: number[] = [];
    const readerErrors: string[] = [];

    const checkLatestAtomically = async () => {
      const latest = await readLatestManifest(b.config.renderRoot, 'demo');
      if (!latest) return;
      observedRevisions.push(latest.revision);
      try {
        expect(latest.schema).toBe('aus.render/1');
        expect(latest.path).toBe(`demo/${latest.revision}/mix.wav`);
        const mixFull = path.join(b.config.renderRoot, latest.path);
        const mixBytes = await fs.readFile(mixFull);
        expect(sha256(mixBytes)).toBe(latest.sha256);
        const dec = decodeWav(mixBytes);
        expect(dec.frames).toBeGreaterThan(0);

        // render.json must already exist and match
        const renderJsonRaw = await fs.readFile(
          path.join(b.config.renderRoot, 'demo', String(latest.revision), 'render.json'),
          'utf8',
        );
        const renderJson = JSON.parse(renderJsonRaw) as RenderManifest;
        expect(renderJson.revision).toBe(latest.revision);
        expect(renderJson.sha256).toBe(latest.sha256);

        // Every stem referenced must exist and be a valid complete WAV
        for (const s of latest.stems) {
          const stemBytes = await fs.readFile(path.join(b.config.renderRoot, s.path));
          expect(decodeWav(stemBytes).frames).toBe(dec.frames);
        }
      } catch (err) {
        readerErrors.push(err instanceof Error ? err.message : String(err));
      }
    };

    // Drive reader checks on every render lifecycle event
    const readerPromises: Promise<void>[] = [];
    b.ctx.events.on('project_saved', () => {
      readerPromises.push(checkLatestAtomically());
    });
    b.ctx.events.on('render_started', () => {
      readerPromises.push(checkLatestAtomically());
    });
    b.ctx.events.on('render_done', () => {
      readerPromises.push(checkLatestAtomically());
    });

    // Save rev 1 via CLI `aus save`
    const { api } = b.makeCliApi('demo', true);
    const done1 = b.waitForEvent('render_done', (e) => e.revision === 1);
    await renderCli.nouns.save.verbs.default.run({ _: [], flags: {} }, api);
    await done1;

    // Mutate to rev 2, save via CLI, wait for rev 2 render
    b.bumpRevision('demo', (d) => {
      d.lanes[0].gainDb = -5;
    });
    const done2 = b.waitForEvent('render_done', (e) => e.revision === 2);
    await renderCli.nouns.save.verbs.default.run({ _: [], flags: {} }, api);
    await done2;

    await Promise.all(readerPromises);
    b.dispose();

    expect(readerErrors).toEqual([]);
    expect(observedRevisions).toContain(1);
    expect(observedRevisions).toContain(2);
    // Final latest.json points at rev 2
    const finalLatest = await readLatestManifest(b.config.renderRoot, 'demo');
    expect(finalLatest?.revision).toBe(2);
  });

  it('aborts obsolete autosave work before starting the newest revision', async () => {
    const ws = await makeTempWorkspace();
    const clock = new FakeTimerClock();
    const fixture = makeProjectDoc('demo', { bars: 1, revision: 1 });
    let entered!: () => void;
    const firstStarted = new Promise<void>(resolve => { entered = resolve; });
    let stopped!: () => void;
    const firstStopped = new Promise<void>(resolve => { stopped = resolve; });
    let calls = 0;
    const kernel: MixKernelRunner = async (input, signal) => {
      calls++;
      if (calls === 1) {
        entered();
        await new Promise<void>((_resolve, reject) => signal?.addEventListener('abort', () => { stopped(); reject(signal.reason); }, { once: true }));
      }
      const { mixRenderedLanes } = await import('./core/mix');
      const { encodeWav } = await import('./core/wav');
      const { measureLoudness } = await import('./core/loudness');
      return mixRenderedLanes(input, encodeWav, measureLoudness);
    };
    const b = createInProcessBackend(ws, { initialDocs: [fixture], configOverrides: { autosaveIdleSec: 1 }, domainOptions: { timers: clock, kernelRunner: kernel } });
    try {
      b.bumpRevision('demo');
      await clock.advanceBy(1000);
      await firstStarted;
      const start = performance.now();
      b.bumpRevision('demo');
      await firstStopped;
      expect(performance.now() - start).toBeLessThan(200);
      const newest = b.waitForEvent('render_done', e => e.revision === 3);
      await clock.advanceBy(1000);
      await newest;
      expect(calls).toBe(2);
      await expect(fs.stat(path.join(b.config.renderRoot, 'demo', '2', 'render.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { b.dispose(); }
  });

  it('autosave & coalescing: idle saves once and newer edits supersede an active autosave', async () => {
    const ws = await makeTempWorkspace();
    const clock = new FakeTimerClock();
    const fixture = makeProjectDoc('demo', { bars: 1, revision: 1 });

    // Gate the first render so we can queue multiple saves while render #1 is in flight
    let releaseFirstRender!: () => void;
    const firstRenderStarted = new Promise<void>((res) => {
      // resolved inside kernelRunner
      void res;
    });
    let markFirstEntered!: () => void;
    const firstEntered = new Promise<void>((r) => {
      markFirstEntered = r;
    });

    let activeCount = 0;
    let maxConcurrency = 0;
    let renderCalls = 0;

    const controlledKernel: MixKernelRunner = async (input) => {
      activeCount++;
      if (activeCount > maxConcurrency) maxConcurrency = activeCount;
      renderCalls++;
      const callNum = renderCalls;
      if (callNum === 1) {
        markFirstEntered();
        await new Promise<void>((r) => {
          releaseFirstRender = r;
        });
      }
      const { mixRenderedLanes } = await import('./core/mix');
      const { encodeWav } = await import('./core/wav');
      const { measureLoudness } = await import('./core/loudness');
      const out = mixRenderedLanes(input, encodeWav, measureLoudness);
      activeCount--;
      return out;
    };
    void firstRenderStarted;

    const b = createInProcessBackend(ws, {
      initialDocs: [fixture],
      configOverrides: { autosaveIdleSec: 20 },
      domainOptions: { timers: clock, kernelRunner: controlledKernel },
    });

    const savedRevs: number[] = [];
    const renderedRevs: number[] = [];
    b.ctx.events.on('project_saved', (e) => savedRevs.push(e.revision));
    b.ctx.events.on('render_done', (e) => renderedRevs.push((e as unknown as { revision: number }).revision));

    // Fire 5 ops spaced 5s apart (each resets the 20s idle timer)
    for (let i = 0; i < 5; i++) {
      b.bumpRevision('demo', (d) => {
        d.lanes[0].gainDb = -3 - i;
      });
      await clock.advanceBy(5_000);
    }
    expect(savedRevs).toEqual([]); // Not yet idle for 20s

    // Advance remaining 15s -> triggers exactly ONE autosave at rev 6
    await clock.advanceBy(15_000);
    await firstEntered;
    expect(savedRevs).toEqual([6]);

    // Advancing another 60s with NO new ops produces NO extra save
    await clock.advanceBy(60_000);
    expect(savedRevs).toEqual([6]);

    // While rev 6 is rendering, bump + save rev 7, rev 8, rev 9
    b.bumpRevision('demo', (d) => {
      d.lanes[0].pan = -0.3;
    });
    await b.app.request('http://localhost/api/projects/demo/save', { method: 'POST' });

    b.bumpRevision('demo', (d) => {
      d.lanes[0].pan = 0.0;
    });
    await b.app.request('http://localhost/api/projects/demo/save', { method: 'POST' });

    b.bumpRevision('demo', (d) => {
      d.lanes[0].pan = 0.3;
    });
    const waitRev9 = b.waitForEvent('render_done', (e) => e.revision === 9);
    await b.app.request('http://localhost/api/projects/demo/save', { method: 'POST' });

    // Release rev 6 render: it is superseded; rev 7 & rev 8 coalesce into rev 9.
    releaseFirstRender();
    await waitRev9;
    expect(maxConcurrency).toBe(1);
    expect(renderedRevs).toEqual([9]);

    // An explicit render does not wait for the idle timer.
    b.bumpRevision('demo', (d) => { d.lanes[0].pan = 0.4; });
    const explicit = await b.app.request('http://localhost/api/projects/demo/render', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ wait: true }),
    });
    expect(explicit.status).toBe(200);
    expect(renderedRevs).toEqual([9, 10]);
    b.dispose();
  });

  it('materializes stems for an autosaved mix without changing its bytes', async () => {
    const ws = await makeTempWorkspace();
    const clock = new FakeTimerClock();
    const fixture = makeProjectDoc('demo', { bars: 1, revision: 1 });
    const b = createInProcessBackend(ws, { initialDocs: [fixture], configOverrides: { autosaveIdleSec: 1 }, domainOptions: { timers: clock, useWorkerThreads: false } });
    try {
      const done = b.waitForEvent('render_done', e => e.revision === 2);
      b.bumpRevision('demo');
      await clock.advanceBy(1000);
      await done;
      const before = await readLatestManifest(b.config.renderRoot, 'demo');
      expect(before?.stems).toEqual([]);
      const mix = await fs.readFile(path.join(b.config.renderRoot, 'demo', '2', 'mix.wav'));
      const response = await b.app.request('http://localhost/api/projects/demo/renders/2/stems', {method:'POST'});
      expect(response.status).toBe(200);
      const { render } = await response.json() as {render: RenderManifest};
      expect(render.stems.length).toBeGreaterThan(0);
      expect(sha256(await fs.readFile(path.join(b.config.renderRoot, 'demo', '2', 'mix.wav')))).toBe(sha256(mix));
    } finally { b.dispose(); }
  });

  it('keeps save renders mix-only until an explicit render requests stems', async () => {
    const ws = await makeTempWorkspace();
    const fixture = makeProjectDoc('demo', { bars: 1, revision: 1 });
    const b = createInProcessBackend(ws, {initialDocs:[fixture], domainOptions:{useWorkerThreads:false}});
    try {
      const done = b.waitForEvent('render_done', e => e.revision === 1);
      await b.app.request('http://localhost/api/projects/demo/save', {method:'POST'});
      await done;
      expect((await readLatestManifest(b.config.renderRoot, 'demo'))?.stems).toEqual([]);
      const mixOnly = await b.app.request('http://localhost/api/projects/demo/render', {
        method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({stems:false}),
      });
      expect(mixOnly.status).toBe(200);
      expect(((await mixOnly.json()) as {render:RenderManifest}).render.stems).toEqual([]);
      const response = await b.app.request('http://localhost/api/projects/demo/render', {method:'POST'});
      expect(response.status).toBe(200);
      const result = await response.json() as {render:RenderManifest};
      expect(result.render.stems.length).toBeGreaterThan(0);
    } finally { b.dispose(); }
  });

  it('stores silent stem metadata and 16-bit non-silent stems on explicit render', async () => {
    const ws = await makeTempWorkspace();
    const fixture = makeProjectDoc('demo', { bars: 1, revision: 1 });
    fixture.lanes.push({ ...structuredClone(fixture.lanes[0]), id: 'silent', stem: 'silent' });
    const b = createInProcessBackend(ws, { initialDocs: [fixture], domainOptions: { useWorkerThreads: false } });
    try {
      const response = await b.app.request('http://localhost/api/projects/demo/render', { method:'POST', headers:{ 'content-type':'application/json' }, body:JSON.stringify({wait:true}) });
      expect(response.status).toBe(200);
      const { render } = await response.json() as { render: RenderManifest };
      expect(render).toMatchObject({
        schema:'aus.render/1', project:'demo', revision:1, path:'demo/1/mix.wav',
        durationSec:expect.any(Number), sampleRate:expect.any(Number), bitDepth:24,
        loudnessLufs:expect.any(Number), peakDbfs:expect.any(Number),
        prePeakDbfs:expect.any(Number), stemsPoint:'post-lane-pre-master',
        renderedAt:expect.any(String), sha256:expect.any(String), stems:expect.any(Array),
      });
      const latest=JSON.parse(await fs.readFile(path.join(b.config.renderRoot,'demo','latest.json'),'utf8'));
      expect(latest).toEqual(render);
      await expect(fs.stat(path.join(b.config.renderRoot,render.path))).resolves.toBeDefined();
      for (const stem of render.stems) {
        expect(stem).toMatchObject({name:expect.any(String),lane:expect.any(String),path:expect.any(String)});
        if (!stem.silent) {
          expect(stem.path).toBe(`demo/1/stems/${stem.name.replace(/[^a-zA-Z0-9._-]/g,'_')}.wav`);
          await expect(fs.stat(path.join(b.config.renderRoot,stem.path))).resolves.toBeDefined();
        }
      }
      const silent = render.stems.find(s => s.lane === 'silent');
      expect(silent?.silent).toBe(true);
      await expect(fs.stat(path.join(b.config.renderRoot, 'demo', '1', 'stems', 'silent.wav'))).rejects.toMatchObject({code:'ENOENT'});
      const audible = render.stems.find(s => !s.silent)!;
      expect(decodeWav(await fs.readFile(path.join(b.config.renderRoot, audible.path))).bits).toBe(16);
    } finally { b.dispose(); }
  });

  it('retention: with renderKeep 2, after 4 saves only newest 2 + pinned + latest remain and snapshots are pruned', async () => {
    const ws = await makeTempWorkspace();
    const fixture = makeProjectDoc('demo', { bars: 1, revision: 1 });
    const b = createInProcessBackend(ws, {
      initialDocs: [fixture],
      configOverrides: { renderKeep: 2 },
      domainOptions: { useWorkerThreads: false },
    });

    const { api } = b.makeCliApi('demo', true);

    // Render rev 1 and pin it via CLI `aus render pin 1 --by video-studio`
    await renderCli.nouns.render.verbs.default.run({ _: [], flags: {} }, api);
    await renderCli.nouns.render.verbs.pin.run(
      { _: ['1'], flags: { by: 'video-studio', note: 'Cut v1' } },
      api,
    );

    // Save & render rev 2, rev 3, rev 4
    for (const nextRev of [2, 3, 4]) {
      b.bumpRevision('demo', (d) => {
        d.lanes[0].gainDb = -nextRev;
      });
      await renderCli.nouns.render.verbs.default.run({ _: [], flags: {} }, api);
    }

    const renderDirs = (await fs.readdir(path.join(b.config.renderRoot, 'demo'), { withFileTypes: true }))
      .filter((e) => e.isDirectory() && /^\d+$/.test(e.name))
      .map((e) => Number(e.name))
      .sort((a, b) => a - b);

    const snapshotRevs = (await fs.readdir(path.join(b.ctx.store.dir('demo'), 'revisions')))
      .filter((n) => /^\d+\.json$/.test(n))
      .map((n) => Number(n.replace('.json', '')))
      .sort((a, b) => a - b);

    // Pinned rev 1 survives, newest 2 (rev 3, 4) survive, rev 2 is pruned!
    expect(renderDirs).toEqual([1, 3, 4]);
    expect(snapshotRevs).toEqual([1, 3, 4]);

    // Unpin rev 1, render rev 5 -> rev 1 & rev 3 are pruned, only [4, 5] remain!
    await renderCli.nouns.render.verbs.unpin.run({ _: ['1'], flags: {} }, api);
    b.bumpRevision('demo');
    await renderCli.nouns.render.verbs.default.run({ _: [], flags: {} }, api);

    const afterUnpinDirs = (await fs.readdir(path.join(b.config.renderRoot, 'demo'), { withFileTypes: true }))
      .filter((e) => e.isDirectory() && /^\d+$/.test(e.name))
      .map((e) => Number(e.name))
      .sort((a, b) => a - b);
    const afterUnpinSnaps = (await fs.readdir(path.join(b.ctx.store.dir('demo'), 'revisions')))
      .filter((n) => /^\d+\.json$/.test(n))
      .map((n) => Number(n.replace('.json', '')))
      .sort((a, b) => a - b);

    expect(afterUnpinDirs).toEqual([4, 5]);
    expect(afterUnpinSnaps).toEqual([4, 5]);
    b.dispose();
  });

  it('CLI `aus render --json`, `aus info --json`, and 8-bar `aus export wav --out mix.wav` (16.0 s + tail <= 10 s)', async () => {
    const ws = await makeTempWorkspace();
    const fixture = makeProjectDoc('demo', { bars: 8, revision: 1 });
    const b = createInProcessBackend(ws, { initialDocs: [fixture] });

    const { api, printed } = b.makeCliApi('demo', true);

    // 1. aus render --json
    await renderCli.nouns.render.verbs.default.run({ _: [], flags: { json: true } }, api);
    const renderOut = printed.pop()!.value as {
      revision: number;
      path: string;
      stems: Array<{ name: string; lane: string; path: string }>;
    };
    expect(renderOut.revision).toBe(1);
    expect(renderOut.path).toBe('demo/1/mix.wav');
    expect(renderOut.stems).toEqual([
      { name: 'lead', lane: 'lane1', path: 'demo/1/stems/lead.wav' },
      { name: 'drums', lane: 'lane2', path: 'demo/1/stems/drums.wav' },
    ]);

    // 2. aus info --json
    await renderCli.nouns.info.verbs.default.run({ _: [], flags: { json: true } }, api);
    const infoOut = printed.pop()!.value as {
      name: string;
      revision: number;
      lastSavedRevision: number;
      latestRender: {
        revision: number;
        path: string;
        durationSec: number;
        loudnessLufs: number;
        peakDbfs: number;
      };
      stems: Array<{ name: string; lane: string; path: string }>;
      link: {
        renderRoot: string;
        latest: string;
        library: { id: string; name: string; root: string; readOnly: boolean; importMode: string };
      };
    };

    expect(infoOut.name).toBe('Contract Demo');
    expect(infoOut.revision).toBe(1);
    expect(infoOut.lastSavedRevision).toBe(1);
    expect(infoOut.latestRender.path).toBe('demo/1/mix.wav');
    expect(infoOut.latestRender.durationSec).toBeGreaterThanOrEqual(16.0);
    expect(infoOut.latestRender.durationSec).toBeLessThanOrEqual(26.0);
    expect(typeof infoOut.latestRender.loudnessLufs).toBe('number');
    expect(typeof infoOut.latestRender.peakDbfs).toBe('number');
    expect(infoOut.stems).toHaveLength(2);
    expect(infoOut.link).toEqual({
      renderRoot: b.config.renderRoot,
      latest: 'demo/latest.json',
      library: {
        id: 'audio-renders',
        name: 'Audio renders',
        root: path.dirname(b.config.renderRoot),
        libraryLatest: 'renders/demo/latest.json',
        ...(path.basename(b.config.renderRoot) === 'renders'
          ? {}
          : { warning: expect.stringContaining('renders') }),
        readOnly: true,
        importMode: 'reference',
      },
    });

    // 3. 8-bar export via `aus export wav --out mix.wav`
    await renderCli.nouns.export.verbs.wav.run(
      { _: [], flags: { out: 'mix.wav', stems: true, bits: '24' } },
      api,
    );
    const exportedBytes = await fs.readFile(path.join(ws, 'mix.wav'));
    const dec = decodeWav(exportedBytes);
    const durationSec = dec.frames / dec.sampleRate;
    expect(durationSec).toBeGreaterThanOrEqual(16.0);
    expect(durationSec).toBeLessThanOrEqual(26.0);
    // Stems also written next to export
    const leadStemBytes = await fs.readFile(path.join(ws, 'stems', 'lead.wav'));
    expect(decodeWav(leadStemBytes).frames).toBe(dec.frames);

    // 4. Reject path traversal outside workspace
    const badRes = await b.app.request('http://localhost/api/projects/demo/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ out: '../escaped.wav' }),
    });
    expect(badRes.status).toBe(400);

    // 5. Preview GET /mix.wav?bars=1..5 caches in <project>/cache/preview/ and supports Range
    const prev1 = await b.app.request('http://localhost/api/projects/demo/mix.wav?bars=1..5');
    expect(prev1.status).toBe(200);
    expect(prev1.headers.get('content-type')).toBe('audio/wav');
    const prevBytes = new Uint8Array(await prev1.arrayBuffer());
    const prevDec = decodeWav(prevBytes);
    expect(prevDec.frames / prevDec.sampleRate).toBeGreaterThanOrEqual(8.0);
    expect(prevDec.frames / prevDec.sampleRate).toBeLessThanOrEqual(18.0);

    const cacheFiles = await fs.readdir(path.join(b.ctx.store.dir('demo'), 'cache', 'preview'));
    expect(cacheFiles.length).toBe(1);

    const rangeRes = await b.app.request('http://localhost/api/projects/demo/mix.wav?bars=1..5', {
      headers: { Range: 'bytes=0-43' },
    });
    expect(rangeRes.status).toBe(206);
    expect((await rangeRes.arrayBuffer()).byteLength).toBe(44);

    b.dispose();
  });

  it('production mode without synth.createVoice returns 503 service_unavailable', async () => {
    const ws = await makeTempWorkspace();
    const fixture = makeProjectDoc('demo', { bars: 1, revision: 1 });
    const b = createInProcessBackend(ws, { initialDocs: [fixture], withSynth: false });

    const res = await b.app.request('http://localhost/api/projects/demo/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ out: 'out.wav' }),
    });
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: string; service: string };
    expect(body.error).toBe('service_unavailable');
    expect(body.service).toBe('synth.createVoice');
    b.dispose();
  });

  it('CLI `aus export wav --out` resolves against caller CWD, writes locally without backend writing outside its dirs, and prints absolute paths', async () => {
    const ws = await makeTempWorkspace();
    const callerCwd = await makeTempWorkspace();
    const fixture = makeProjectDoc('demo', { bars: 1, revision: 1 });
    const b = createInProcessBackend(ws, { initialDocs: [fixture], domainOptions: { useWorkerThreads: false } });

    const { api, printed } = b.makeCliApi('demo', false, callerCwd);
    await renderCli.nouns.export.verbs.wav.run(
      { _: [], flags: { out: './local-exports/mix.wav', stems: true, bits: '24' } },
      api,
    );

    const expectedOut = path.resolve(callerCwd, 'local-exports', 'mix.wav');
    const expectedLeadStem = path.resolve(callerCwd, 'local-exports', 'stems', 'lead.wav');
    const entry = printed.pop()!;
    const payload = entry.value as { out: string; stems: Array<{ name: string; path: string }> };

    expect(path.isAbsolute(payload.out)).toBe(true);
    expect(payload.out).toBe(expectedOut);
    expect(entry.human).toContain(expectedOut);
    expect(entry.human).toContain(expectedLeadStem);
    expect(payload.stems.find((s) => s.name === 'lead')?.path).toBe(expectedLeadStem);

    // Written in caller CWD and NOT inside backend workspaceDir
    expect(decodeWav(await fs.readFile(expectedOut)).frames).toBeGreaterThan(0);
    expect(decodeWav(await fs.readFile(expectedLeadStem)).frames).toBeGreaterThan(0);
    await expect(fs.access(path.join(ws, 'local-exports', 'mix.wav'))).rejects.toThrow();

    b.dispose();
  });

  it('keeps /health, /info, and /ops responsive within 200 ms while a 60 s project renders off the request path', async () => {
    const ws = await makeTempWorkspace();
    // 30 bars at 120 BPM (4/4) = 60.0 s of stereo audio + limiter & loudness target
    const longDoc = makeProjectDoc('long', { bars: 30, revision: 1 });
    longDoc.master = { limit: { ceilingDb: -1 }, targetLufs: -14 };
    const b = createInProcessBackend(ws, {
      initialDocs: [longDoc],
      domainOptions: { useWorkerThreads: true },
    });

    // Kick off the 60 s render asynchronously
    const renderPromise = Promise.resolve(
      b.app.request('http://localhost/api/projects/long/render', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ wait: true }),
      }),
    );

    // Poll /health, /info, and /ops concurrently while the 60 s render is running
    const healthTimes: number[] = [];
    const infoTimes: number[] = [];
    let renderDone = false;
    renderPromise.finally(() => {
      renderDone = true;
    });

    // Probe repeatedly during render
    let probes = 0;
    while (!renderDone && probes < 8) {
      const t0 = performance.now();
      const hRes = await b.app.request('http://localhost/api/health');
      const hElapsed = performance.now() - t0;
      expect(hRes.status).toBe(200);
      healthTimes.push(hElapsed);

      const t1 = performance.now();
      const iRes = await b.app.request('http://localhost/api/projects/long/info');
      const iElapsed = performance.now() - t1;
      expect(iRes.status).toBe(200);
      infoTimes.push(iElapsed);

      probes++;
      await new Promise((r) => setTimeout(r, 25));
    }

    // Also prove an op succeeds promptly while rendering or right after
    const tOp = performance.now();
    const opRes = await b.app.request('http://localhost/api/projects/long/ops', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: 1,
        actor: { kind: 'agent', label: 'test' },
        ops: [{ op: 'lane.set', id: 'lane1', hpfHz: 60 }],
      }),
    });
    const opElapsed = performance.now() - tOp;
    expect(opRes.status).toBe(200);

    const renderRes = await renderPromise;
    expect(renderRes.status).toBe(200);
    const manifest = (await renderRes.json()) as {
      durationSec: number;
      stemsPoint: string;
      peakDbfs: number;
      prePeakDbfs: number;
      loudnessLufs: number;
    };
    expect(manifest.durationSec).toBeGreaterThanOrEqual(60.0);
    expect(manifest.stemsPoint).toBe('post-lane-pre-master');
    expect(manifest.peakDbfs).toBeLessThanOrEqual(-1.0);
    expect(Math.abs(manifest.loudnessLufs - -14)).toBeLessThanOrEqual(0.5);

    expect(Math.max(...healthTimes)).toBeLessThan(200);
    expect(Math.max(...infoTimes)).toBeLessThan(200);
    expect(opElapsed).toBeLessThan(200);
    b.dispose();
  });

  it('analyzes a published render per section without re-rendering and exposes it through the CLI', async () => {
    const ws=await makeTempWorkspace();
    const doc=makeProjectDoc('demo',{bars:2,revision:1});
    doc.master={pump:{source:'lane2',depth:.6,attackMs:0,releaseMs:100},limit:{ceilingDb:-3}};
    const b=createInProcessBackend(ws,{initialDocs:[doc]});
    const missing=await b.app.request('http://localhost/api/projects/demo/master/analyze',{method:'POST'});
    expect(missing.status).toBe(404);
    const rendered=await b.app.request('http://localhost/api/projects/demo/render',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({wait:true})});
    expect(rendered.status).toBe(200);
    b.ctx.services['render.renderProject'] = async () => { throw new Error('analysis must not render'); };
    const coldStart=performance.now();
    const res=await b.app.request('http://localhost/api/projects/demo/master/analyze',{method:'POST'});
    const coldMs=performance.now()-coldStart;
    expect(res.status).toBe(200);
    const body=await res.json() as { sections: Array<{ lufs:number; pumpDepth:number|null; limiterAvgDb:number; limiterMaxDb:number }> };
    expect(body.sections).toHaveLength(1);
    expect(body.sections[0].lufs).toBeGreaterThan(-70);
    expect(body.sections[0].pumpDepth).not.toBeNull();
    expect(body.sections[0].limiterMaxDb).toBeGreaterThanOrEqual(body.sections[0].limiterAvgDb);
    const warmStart=performance.now();
    const warm=await b.app.request('http://localhost/api/projects/demo/master/analyze',{method:'POST'});
    const warmMs=performance.now()-warmStart;
    expect(await warm.json()).toEqual(body);
    console.info(`master analysis fixture cold=${coldMs.toFixed(1)}ms warm=${warmMs.toFixed(1)}ms`);
    const ranged=await b.app.request('http://localhost/api/projects/demo/master/analyze',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({bars:'1..2'})});
    expect(ranged.status).toBe(200);
    expect((await ranged.json() as {sections:unknown[]}).sections).toHaveLength(1);
    const {api,printed}=b.makeCliApi('demo',true);
    await renderCli.nouns.master.verbs.analyze.run({_:[],flags:{}},api);
    expect(printed.at(-1)?.human).toContain('pump=');
    if (process.env.AUS_PRINT_SCRATCH_ANALYSIS === '1') console.info(`Scratch master analysis: ${printed.at(-1)?.human}`);
    b.dispose();
  });

  it('CLI stores and updates multiband and clipper controls', async () => {
    const ws = await makeTempWorkspace();
    const b = createInProcessBackend(ws, { initialDocs: [makeProjectDoc('demo', { bars: 2, revision: 1 })] });
    const { api } = b.makeCliApi('demo', true);
    await renderCli.nouns.mix.verbs.master.run({ _: [], flags: { mb: '200/3000', 'mb-low': '-18:3:10:120', 'mb-mid': '-16:2:5:80', 'mb-high': '-20:2:2:60', clip: '-1:0.5' } }, api);
    let master = (await b.ctx.store.get('demo')).master!;
    expect(master.mb?.low).toEqual({ thresholdDb: -18, ratio: 3, attackMs: 10, releaseMs: 120 });
    expect(master.clip).toEqual({ ceilingDb: -1, knee: .5 });
    await renderCli.nouns.mix.verbs.master.run({ _: [], flags: { 'mb-low': '-24:4:8:100' } }, api);
    master = (await b.ctx.store.get('demo')).master!;
    expect(master.mb?.low.thresholdDb).toBe(-24);
    expect(master.mb?.mid.thresholdDb).toBe(-16);
    await renderCli.nouns.mix.verbs.master.run({ _: [], flags: { mb: 'off', clip: 'off' } }, api);
    expect((await b.ctx.store.get('demo')).master).toBeUndefined();
    b.dispose();
  });

  it('CLI stores and clears pump, punch, and parallel settings', async () => {
    const ws = await makeTempWorkspace();
    const doc = makeProjectDoc('demo', { bars: 2, revision: 1 });
    const b = createInProcessBackend(ws, { initialDocs: [doc] });
    const { api } = b.makeCliApi('demo', true);
    await renderCli.nouns.mix.verbs.master.run({ _: [], flags: { pump: '1/4:0.6:2:150', punch: '0.3:-0.2', parallel: '-20:4:0.25' } }, api);
    expect((await b.ctx.store.get('demo')).master).toEqual({ pump: { source: '1/4', depth: .6, attackMs: 2, releaseMs: 150 }, punch: { attack: .3, sustain: -.2 }, parallel: { thresholdDb: -20, ratio: 4, mix: .25 } });
    await renderCli.nouns.mix.verbs.master.run({ _: [], flags: { pump: 'off', punch: 'off', parallel: 'off' } }, api);
    expect((await b.ctx.store.get('demo')).master).toBeUndefined();
    b.dispose();
  });

  it('CLI `aus mix master` and `aus mix show` work with --json and --dry-run, and manifest/info report stemsPoint + prePeakDbfs', async () => {
    const ws = await makeTempWorkspace();
    const hotDoc = makeProjectDoc('demo', { bars: 2, revision: 1 });
    hotDoc.lanes[0].gainDb = 12;
    hotDoc.lanes[1].gainDb = 12;
    hotDoc.lanes[0].hpfHz = 35;
    hotDoc.lanes[0].comp = { thresholdDb: -24, ratio: 3 };
    const b = createInProcessBackend(ws, { initialDocs: [hotDoc] });
    const { api, printed } = b.makeCliApi('demo', true);

    // 1. Dry-run aus mix master does not mutate document
    await renderCli.nouns.mix.verbs.master.run(
      { _: [], flags: { limit: '-1', target: '-14', glue: '-18:2', eq: '0/-1/+1', 'dry-run': true } },
      api,
    );
    const dryVal = printed.pop()!.value as OpsResult;
    expect(dryVal.dryRun).toBe(true);
    expect((await b.ctx.store.get('demo')).master).toBeUndefined();

    // 2. Real aus mix master sets master bus
    await renderCli.nouns.mix.verbs.master.run(
      { _: [], flags: { limit: '-1', target: '-14', glue: '-18:2', eq: '0/-1/+1' } },
      api,
    );
    const setVal = printed.pop()!.value as OpsResult;
    expect(setVal.revision).toBe(2);
    expect((await b.ctx.store.get('demo')).master).toEqual({
      eq: { lowDb: 0, midDb: -1, highDb: 1 },
      glue: { thresholdDb: -18, ratio: 2 },
      limit: { ceilingDb: -1 },
      targetLufs: -14,
    });

    // 3. Render & inspect manifest + aus info + aus mix show
    await renderCli.nouns.render.verbs.default.run({ _: [], flags: {} }, api);
    const renderEntry = printed.pop()!;
    const renderPayload = renderEntry.value as {
      loudnessLufs: number;
      peakDbfs: number;
      prePeakDbfs: number;
      stemsPoint: string;
    };
    expect(renderPayload.stemsPoint).toBe('post-lane-pre-master');
    expect(Math.abs(renderPayload.loudnessLufs - -14)).toBeLessThanOrEqual(0.5);
    expect(renderPayload.peakDbfs).toBeLessThanOrEqual(-1.0);
    expect(typeof renderPayload.prePeakDbfs).toBe('number');
    expect(renderEntry.human).toContain('prePeak=');

    const latestOnDisk = await readLatestManifest(b.config.renderRoot, 'demo');
    expect(latestOnDisk?.stemsPoint).toBe('post-lane-pre-master');
    expect(latestOnDisk?.prePeakDbfs).toBe(renderPayload.prePeakDbfs);

    await renderCli.nouns.mix.verbs.show.run({ _: [], flags: {} }, api);
    const showEntry = printed.pop()!;
    const showVal = showEntry.value as {
      lanes: Array<{ id: string; hpfHz: number | null; comp: unknown }>;
      master: { limit: { ceilingDb: number }; targetLufs: number };
      render: { loudnessLufs: number; peakDbfs: number; prePeakDbfs: number; stemsPoint: string };
    };
    expect(showVal.lanes[0].hpfHz).toBe(35);
    expect(showVal.lanes[0].comp).toEqual({ thresholdDb: -24, ratio: 3 });
    expect(showVal.master.limit.ceilingDb).toBe(-1);
    expect(showVal.master.targetLufs).toBe(-14);
    expect(showVal.render.peakDbfs).toBeLessThanOrEqual(-1.0);
    expect(showVal.render.prePeakDbfs).toBe(renderPayload.prePeakDbfs);
    expect(showVal.render.stemsPoint).toBe('post-lane-pre-master');
    expect(showEntry.human).toContain('limit=-1dBFS');
    expect(showEntry.human).toContain('target=-14LUFS');
    expect(showEntry.human).toContain('prePeak=');

    // 4. Turn limit and target off
    await renderCli.nouns.mix.verbs.master.run(
      { _: [], flags: { limit: 'off', target: 'off', glue: 'off', eq: 'off' } },
      api,
    );
    expect((await b.ctx.store.get('demo')).master).toBeUndefined();

    b.dispose();
  });
});

describe('space and pump CLI flags', () => {
  it('accepts both reverb and delay options in the mix bus verb registry', async () => {
    const { parseCliArgs } = await import('../../cli/args.mjs');
    const { validateFlags } = await import('../../cli/main.mjs');
    const flags=parseCliArgs(['mix','bus','reverb','--type','plate','--decay','1.6','--predelay','20','--damp','0.45','--hpf','250','--mix-gain','-6']).flags;
    expect(() => validateFlags(flags,'mix','bus',renderCli.nouns.mix.verbs.bus)).not.toThrow();
    const delayFlags=parseCliArgs(['mix','bus','delay','--time','1/8d','--feedback','0.35','--tone','7000','--pingpong','true']).flags;
    expect(() => validateFlags(delayFlags,'mix','bus',renderCli.nouns.mix.verbs.bus)).not.toThrow();
  });
});
describe('bus CLI config', () => {
  it('applies bus CLI settings to the project rather than only accepting the flags', async () => {
    const ws=await makeTempWorkspace();
    const b=createInProcessBackend(ws,{initialDocs:[makeProjectDoc('demo',{revision:1})]});
    const {api,printed}=b.makeCliApi('demo',true);
    await renderCli.nouns.mix.verbs.bus.run({_:['reverb'],flags:{type:'plate',decay:'1.6',predelay:'20',damp:'0.45',hpf:'250','mix-gain':'-6'}},api);
    await renderCli.nouns.mix.verbs.bus.run({_:['delay'],flags:{time:'1/8d',feedback:'0.35',tone:'7000',pingpong:true}},api);
    const saved=await b.ctx.store.get('demo');
    expect(saved.buses?.reverb).toEqual({type:'plate',decay:1.6,predelayMs:20,damp:.45,hpfHz:250,mixGainDb:-6,size:1});
    expect(saved.buses?.delay).toEqual({division:'1/8d',feedback:.35,toneHz:7000,pingpong:true});
    b.dispose();
  });
});

describe('render file range routes', () => {
  it('downloads only an unchanged exported file with range support', async () => {
    const ws = await makeTempWorkspace();
    const b = createInProcessBackend(ws, { initialDocs: [makeProjectDoc('demo', { bars: 1, revision: 1 })] });
    const data = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4]);
    b.ctx.services['render.renderProject'] = async () => ({ mix: data, stems: [], durationSec: 1, loudnessLufs: -12, peakDbfs: -1 });
    try {
      const exported = await b.app.request('/api/projects/demo/export', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ out: 'exports/Demo Song.wav' }) });
      expect(exported.status).toBe(200);
      const body = await exported.json() as { downloadId: string; absolutePath: string };
      expect(body.absolutePath).toBe(path.join(ws, 'exports', 'Demo Song.wav'));
      const url = `/api/projects/demo/exports/${body.downloadId}`;
      const head = await b.app.request(url, { method: 'HEAD' });
      expect(head.status).toBe(200);
      expect(head.headers.get('content-length')).toBe('8');
      const partial = await b.app.request(url, { headers: { Range: 'bytes=1-3' } });
      expect(partial.status).toBe(206);
      expect(partial.headers.get('content-disposition')).toContain('Demo%20Song.wav');
      expect(Array.from(new Uint8Array(await partial.arrayBuffer()))).toEqual([0x49, 0x46, 0x46]);
      expect((await b.app.request(`/api/projects/other/exports/${body.downloadId}`)).status).toBe(404);
      expect((await b.app.request('/api/projects/demo/exports/not-a-ticket')).status).toBe(404);
      await fs.writeFile(body.absolutePath, new Uint8Array([1, 2, 3]));
      expect((await b.app.request(url)).status).toBe(410);
    } finally { b.dispose(); }
  });

  it('streams published mix, stem and cached preview; HEAD reads metadata', async () => {
    const ws = await makeTempWorkspace();
    const doc = makeProjectDoc('demo', { revision: 2 });
    const b = createInProcessBackend(ws, { initialDocs: [doc] });
    try {
      const dir = path.join(b.ctx.config.renderRoot, 'demo', '2');
      await fs.mkdir(path.join(dir, 'stems'), { recursive: true });
      const data = Buffer.alloc(2 * 1024 * 1024, 17);
      const manifest: RenderManifest = { schema: 'aus.render/1', project: 'demo', revision: 2, path: 'demo/2/mix.wav',
        durationSec: 1, sampleRate: 48000, bitDepth: 24, loudnessLufs: -12, peakDbfs: -1,
        stems: [{ name: 'lead', lane: 'lane1', path: 'demo/2/stems/lead.wav' }], renderedAt: '', sha256: 'abc123' };
      await fs.writeFile(path.join(dir, 'render.json'), JSON.stringify(manifest));
      await fs.writeFile(path.join(dir, 'mix.wav'), data);
      await fs.writeFile(path.join(dir, 'stems', 'lead.wav'), data);
      b.ctx.services['render.ensureStems'] = async () => manifest;
      const url = '/api/projects/demo/renders/2/mix.wav';
      const range = await b.app.request(url, { headers: { Range: 'bytes=100-65635' } });
      expect(range.status).toBe(206);
      expect(range.headers.get('etag')).toBe('"abc123"');
      expect((await range.arrayBuffer()).byteLength).toBe(65536);
      const head = await b.app.request(url, { method: 'HEAD', headers: { Range: 'bytes=0-5' } });
      expect(head.status).toBe(200);
      expect(head.headers.get('content-length')).toBe(String(data.length));
      expect((await head.arrayBuffer()).byteLength).toBe(0);
      const stem = await b.app.request('/api/projects/demo/renders/2/stems/lead.wav', { headers: { Range: 'bytes=0-43' } });
      expect(stem.status).toBe(206);
      expect((await stem.arrayBuffer()).byteLength).toBe(44);
      const preview = await b.app.request('/api/projects/demo/mix.wav?rev=2', { headers: { Range: 'bytes=0-43' } });
      expect(preview.status).toBe(206);
      expect(preview.headers.get('etag')).toBe('"abc123"');
      expect((await preview.arrayBuffer()).byteLength).toBe(44);
      const invalid = await b.app.request(url, { headers: { Range: `bytes=${data.length}-` } });
      expect(invalid.status).toBe(416);
    } finally { b.dispose(); }
  });
});

describe('render job state', () => {
  it('records a failed render without inventing a result', async () => {
    const ws = await makeTempWorkspace();
    const b = createInProcessBackend(ws, { initialDocs: [makeProjectDoc('scratch', { bars: 1 })], domainOptions: { kernelRunner: async () => { throw new Error('test failure'); } } });
    try {
      const failed = b.waitForEvent('render_failed');
      await b.app.request('/api/projects/scratch/render', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ wait: false, stems: false }) });
      await failed;
      const value = await (await b.app.request('/api/projects/scratch/render-job')).json();
      expect(value).toMatchObject({ state: 'failed', error: 'test failure' });
      expect(value.result).toBeUndefined();
    } finally { b.dispose(); }
  });
  it('reports monotonic work, throttles events and recovers done state from disk', async () => {
    const ws = await makeTempWorkspace();
    const clock = new FakeTimerClock();
    let publish!: NonNullable<Parameters<MixKernelRunner>[2]>;
    let entered!: () => void;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const kernel: MixKernelRunner = async (input, _signal, onProgress) => {
      publish = onProgress!; entered(); await gate;
      const { mixRenderedLanes } = await import('./core/mix');
      const { encodeWav } = await import('./core/wav');
      const { measureLoudness } = await import('./core/loudness');
      return mixRenderedLanes(input, encodeWav, measureLoudness);
    };
    const fixture = makeProjectDoc('scratch', { bars: 1 });
    const b = createInProcessBackend(ws, { initialDocs: [fixture], domainOptions: { timers: clock, kernelRunner: kernel } });
    try {
      expect(await (await b.app.request('/api/projects/scratch/render-job')).json()).toMatchObject({ state: 'idle' });
      const done = b.waitForEvent('render_done');
      expect((await b.app.request('/api/projects/scratch/render', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ wait: false, stems: false }) })).status).toBe(202);
      await ready;
      const tick = (frames: number) => publish({ stage: 'render', renderedFrames: frames, totalFrames: 100, peakDb: -3, rmsDb: -12 });
      tick(20); await clock.advanceBy(100); tick(10); await clock.advanceBy(400); tick(60);
      expect((await (await b.app.request('/api/projects/scratch/render-job')).json())).toMatchObject({ state: 'rendering', progress: 0.6, level: { peakDb: -3, rmsDb: -12 } });
      expect(b.events.filter((e) => e.type === 'render_progress')).toHaveLength(2);
      release(); await done;
      expect((await (await b.app.request('/api/projects/scratch/render-job')).json())).toMatchObject({ state: 'done', progress: 1, result: { revision: 1 } });
      const previousRoot = process.env.DOMIOS_APP_DATA_DIR;
      try {
        process.env.DOMIOS_APP_DATA_DIR = ws;
        const allowed = await (await b.app.request('/api/projects/scratch/render-job')).json();
        expect(allowed.result.revealPath).toBe(path.join(ws, 'renders', 'scratch', '1', 'mix.wav'));
        process.env.DOMIOS_APP_DATA_DIR = path.join(ws, 'projects');
        const denied = await (await b.app.request('/api/projects/scratch/render-job')).json();
        expect(denied.result.revealPath).toBeUndefined();
      } finally {
        if (previousRoot === undefined) delete process.env.DOMIOS_APP_DATA_DIR;
        else process.env.DOMIOS_APP_DATA_DIR = previousRoot;
      }
    } finally { b.dispose(); }
    const restarted = createInProcessBackend(ws, { initialDocs: [fixture] });
    try { expect((await (await restarted.app.request('/api/projects/scratch/render-job')).json())).toMatchObject({ state: 'done', result: { revision: 1 } }); }
    finally { restarted.dispose(); }
  });
});

describe('preview mix.wav deduplication, contract reuse, and concurrency cap', () => {
  it('renders the requested preview at the lower sample rate', async () => {
    const ws = await makeTempWorkspace();
    const b = createInProcessBackend(ws, { initialDocs: [makeProjectDoc('scratch', { bars: 1 })] });
    try {
      const response = await b.app.request('/api/projects/scratch/mix.wav?quality=preview&solo=lane1&bars=1');
      expect(response.status).toBe(200);
      expect(decodeWav(new Uint8Array(await response.arrayBuffer())).sampleRate).toBe(22050);
    } finally { b.dispose(); }
  });
  it('isolates and caches solo low-rate previews without changing the project', async () => {
    const ws = await makeTempWorkspace();
    const fixture = makeProjectDoc('demo', { bars: 1, revision: 1 });
    const b = createInProcessBackend(ws, { initialDocs: [fixture] });
    const rendered: ProjectDoc[] = [];
    const bytes = new Uint8Array([82, 73, 70, 70]);
    b.ctx.services['render.renderProject'] = async (doc) => {
      rendered.push(doc);
      return { mix: bytes, stems: [], durationSec: 1, loudnessLufs: -12, peakDbfs: -1 };
    };
    const request = '/api/projects/demo/mix.wav?quality=preview&solo=lane1';
    expect((await b.app.request(request)).status).toBe(200);
    expect((await b.app.request(request)).status).toBe(200);
    expect(rendered).toHaveLength(1);
    expect(rendered[0].sampleRate).toBe(22050);
    expect(rendered[0].lanes.map((lane) => lane.solo)).toEqual([true, false]);
    expect(fixture.sampleRate).toBe(48000);
    expect(fixture.lanes.every((lane) => !lane.solo)).toBe(true);
    expect((await b.app.request('/api/projects/demo/mix.wav?solo=missing')).status).toBe(404);
    expect((await b.app.request('/api/projects/demo/mix.wav?quality=other')).status).toBe(400);
    b.dispose();
  });
  it('aborts an obsolete preview promptly and never caches it', async () => {
    const ws = await makeTempWorkspace();
    const oldDoc = makeProjectDoc('demo', { bars: 1, revision: 1 });
    const newDoc = makeProjectDoc('demo', { bars: 1, revision: 2 });
    const b = createInProcessBackend(ws, { initialDocs: [newDoc] });
    const dir = b.ctx.store.dir('demo');
    await writeSavedSnapshot(dir, oldDoc, 'test', 1000);
    await writeSavedSnapshot(dir, newDoc, 'test', 2000);
    const original = b.ctx.services['render.renderProject']!;
    let started!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    b.ctx.services['render.renderProject'] = async (doc, opts) => {
      if (doc.revision === 1) {
        started();
        await new Promise<void>((_resolve, reject) => {
          (opts as typeof opts & { signal?: AbortSignal }).signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      }
      return original(doc, opts);
    };
    try {
      const old = b.app.request('/api/projects/demo/mix.wav?rev=1');
      await entered;
      const start = performance.now();
      const latest = b.app.request('/api/projects/demo/mix.wav?rev=2');
      const response = await Promise.race([old, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('obsolete render did not stop')), 500))]);
      expect(response.status).toBe(409);
      expect(performance.now() - start).toBeLessThan(200);
      const latestResponse = await latest;
      expect(latestResponse.status).toBe(200);
      await latestResponse.body?.cancel();
      await expect(fs.stat(path.join(dir, 'cache', 'preview', 'rev-1-bars-all.wav'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { b.dispose(); }
  });
  it('reuses existing renders/<slug>/<rev>/mix.wav for full-song previews with zero extra renders', async () => {
    const ws = await makeTempWorkspace();
    const doc = makeProjectDoc('demo', { bars: 1, revision: 2 });
    const b = createInProcessBackend(ws, { initialDocs: [doc] });

    // First complete a contract render so renders/demo/2/mix.wav exists
    const renderRes = await b.app.request('/api/projects/demo/render', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ wait: true }),
    });
    expect(renderRes.status).toBe(200);

    // Spy on render.renderProject — full-song mix.wav must NOT call it
    let previewRenderCalls = 0;
    const origRender = b.ctx.services['render.renderProject']!;
    b.ctx.services['render.renderProject'] = async (...args) => {
      previewRenderCalls += 1;
      return origRender(...args);
    };

    const res = await b.app.request('/api/projects/demo/mix.wav?rev=2');
    expect(res.status).toBe(200);
    expect(previewRenderCalls).toBe(0);
    const bytes = new Uint8Array(await res.arrayBuffer());
    const contractBytes = new Uint8Array(await fs.readFile(path.join(b.ctx.config.renderRoot, 'demo', '2', 'mix.wav')));
    expect(sha256(bytes)).toBe(sha256(contractBytes));

    b.dispose();
  });

  it('deduplicates concurrent Range/full GET /mix.wav requests into a single render (single-flight)', async () => {
    const ws = await makeTempWorkspace();
    const doc = makeProjectDoc('demo', { bars: 1, revision: 3 });
    const b = createInProcessBackend(ws, { initialDocs: [doc] });

    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const origRender = b.ctx.services['render.renderProject']!;
    b.ctx.services['render.renderProject'] = async (...args) => {
      calls += 1;
      await gate;
      return origRender(...args);
    };

    const reqs = [
      b.app.request('/api/projects/demo/mix.wav?rev=3'),
      b.app.request('/api/projects/demo/mix.wav?rev=3', { headers: { Range: 'bytes=0-1023' } }),
      b.app.request('/api/projects/demo/mix.wav?rev=3', { headers: { Range: 'bytes=1024-2047' } }),
      b.app.request('/api/projects/demo/mix.wav?rev=3'),
    ];
    await new Promise((r) => setTimeout(r, 30));
    expect(calls).toBe(1);
    release();

    const responses = await Promise.all(reqs);
    expect(responses[0].status).toBe(200);
    expect(responses[1].status).toBe(206);
    expect(responses[2].status).toBe(206);
    expect(responses[3].status).toBe(200);
    await Promise.all(responses.map((response) => response.body?.cancel()));
    expect(calls).toBe(1);

    b.dispose();
  });

  it('caps active preview renders at 1 and supersedes stale queued revisions (latest-wins)', async () => {
    const ws = await makeTempWorkspace();
    const doc1 = makeProjectDoc('demo', { bars: 1, revision: 1 });
    const doc2 = makeProjectDoc('demo', { bars: 1, revision: 2 });
    const doc3 = makeProjectDoc('demo', { bars: 1, revision: 3 });
    const b = createInProcessBackend(ws, { initialDocs: [doc3] });
    const projDir = b.ctx.store.dir('demo');
    await writeSavedSnapshot(projDir, doc1, 'test', 1000);
    await writeSavedSnapshot(projDir, doc2, 'test', 2000);
    await writeSavedSnapshot(projDir, doc3, 'test', 3000);

    let inFlight = 0;
    let maxInFlight = 0;
    const renderedRevs: number[] = [];
    const gates: Array<() => void> = [];
    const origRender = b.ctx.services['render.renderProject']!;
    b.ctx.services['render.renderProject'] = async (d, opts) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      renderedRevs.push(d.revision);
      await new Promise<void>((r) => gates.push(r));
      try {
        return await origRender(d, opts);
      } finally {
        inFlight -= 1;
      }
    };

    // Start rev 1 (becomes activePreview)
    const p1 = b.app.request('/api/projects/demo/mix.wav?rev=1');
    await new Promise((r) => setTimeout(r, 25));
    expect(inFlight).toBe(1);

    // Enqueue rev 2, then supersede it immediately with rev 3 before rev 1 finishes
    const p2 = b.app.request('/api/projects/demo/mix.wav?rev=2');
    await new Promise((r) => setTimeout(r, 15));
    const p3 = b.app.request('/api/projects/demo/mix.wav?rev=3');

    const r2 = await p2;
    expect(r2.status).toBe(409);
    expect((await r2.json()).error).toBe('preview_superseded');

    // Release rev 1 -> superseded by rev 3; then rev 3 starts and finishes cleanly
    gates.shift()!();
    const r1 = await p1;
    expect(r1.status).toBe(409);

    await new Promise((r) => setTimeout(r, 25));
    expect(gates.length).toBe(1);
    gates.shift()!();
    const r3 = await p3;
    expect(r3.status).toBe(200);
    await r3.body?.cancel();

    expect(maxInFlight).toBe(1);
    expect(renderedRevs).toEqual([1, 3]);

    b.dispose();
  });
});
