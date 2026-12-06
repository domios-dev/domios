import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Hono } from 'hono';

import { executeOpsBatch } from '../../../server/ops-engine';
import type { Actor, CliApi, EventBus, Op, OpsRequest, OpsResult, Pcm, ProjectDoc, ProjectStore, ServerContext, StudioConfig, StudioEvent } from '../../shared/contract';
import { arrangeOps } from '../arrange/ops';
import { readSavedSnapshot } from './core/contract-writer';
import { createTestSineVoiceFactory } from './core/mix';

import { createRenderDomain, type RenderDomainOptions, type RenderTimerAdapter } from './server';

export function sha256(bytes: Uint8Array): string {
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

export function makeProjectDoc(slug: string, opts?: { bars?: number; revision?: number }): ProjectDoc {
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

export class FakeTimerClock implements RenderTimerAdapter {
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

export function createInProcessBackend(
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

export const tempDirs: string[] = [];

export async function makeTempWorkspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-render-test-'));
  tempDirs.push(dir);
  return dir;
}
