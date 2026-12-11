import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { produce } from 'immer';
import { Hono } from 'hono';
import type {
  Actor,
  ApplyContext,
  DomainModule,
  EventBus,
  IdPrefix,
  Op,
  OpHandler,
  OpsRequest,
  OpsResult,
  ProjectDoc,
  ProjectWithAsks,
  Refusal,
  ServerContext,
  StudioConfig,
  StudioEvent,
} from '../../shared/contract';
import { arrangeOps } from './ops';
import { applyAskBatch } from '../../../server/asks';

export class OpRefusalError extends Error {
  status: number;
  body: unknown;
  constructor(status: number, body: unknown, message?: string) {
    super(message ?? JSON.stringify(body));
    this.status = status;
    this.body = body;
  }
}

class RefuseAbort extends Error {
  refusal: Refusal;
  constructor(refusal: Refusal) {
    super(refusal.message);
    this.refusal = refusal;
  }
}

export function createFixtureDoc(overrides: Partial<ProjectWithAsks> = {}): ProjectWithAsks {
  return {
    schema: 'aus.project/1',
    slug: 'demo',
    title: 'Demo Song',
    revision: 42,
    sampleRate: 48000,
    tempo: { bpm: 120, sig: [4, 4] },
    bars: 16,
    nextId: {
      smp: 4,
      slc: 3,
      ins: 3,
      pat: 3,
      n: 10,
      lane: 3,
      clip: 3,
      sec: 3,
      cmt: 2,
      ana: 2,
    },
    samples: [
      {
        id: 'smp3',
        name: 'drum_loop.wav',
        file: 'media/drum_loop.wav',
        sha256: 'abc123',
        durationSec: 4,
        sampleRate: 48000,
        channels: 2,
        slices: [
          { id: 'slc1', name: 'kick', startSec: 0, endSec: 0.5 },
          { id: 'slc2', name: 'snare', startSec: 0.5, endSec: 1.0 },
        ],
        tags: ['drums'],
      },
    ],
    instruments: [
      {
        id: 'ins2',
        name: 'Sub Bass',
        engine: 'subtractive',
        params: {},
        version: 1,
      },
    ],
    patterns: [
      {
        id: 'pat1',
        name: 'Bass riff',
        instrumentId: 'ins2',
        lengthBeats: 8,
        notes: [
          { id: 'n1', pitch: 28, startBeat: 0, durBeats: 0.5, velocity: 0.9 },
          { id: 'n2', pitch: 28, startBeat: 1, durBeats: 0.5, velocity: 0.7 },
          { id: 'n3', pitch: 31, startBeat: 2, durBeats: 1, velocity: 0.8 },
          { id: 'n4', pitch: 33, startBeat: 4, durBeats: 1, velocity: 0.85 },
        ],
      },
    ],
    sections: [
      { id: 'sec1', name: 'Intro', startBeat: 0, endBeat: 16 },
      { id: 'sec2', name: 'Main', startBeat: 16, endBeat: 64 },
    ],
    lanes: [
      {
        id: 'lane1',
        name: 'Bass',
        kind: 'instrument',
        instrumentId: 'ins2',
        gainDb: -3,
        pan: 0,
        mute: false,
        solo: false,
        stem: 'bass',
      },
      {
        id: 'lane2',
        name: 'Drums',
        kind: 'audio',
        gainDb: 0,
        pan: 0,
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
        lengthBeats: 64,
        source: { kind: 'pattern', patternId: 'pat1' },
        offsetBeats: 0,
        loop: true,
        gainDb: 0,
      },
      {
        id: 'clip2',
        laneId: 'lane2',
        startBeat: 16,
        lengthBeats: 48,
        source: { kind: 'sample', sampleId: 'smp3' },
        offsetBeats: 0,
        loop: true,
        gainDb: 0,
      },
    ],
    asks: [
      {
        id: 'cmt1',
        author: { kind: 'owner', label: 'Owner' },
        createdAt: '2026-01-01T00:00:00.000Z',
        question: 'Drums too busy here',
        context: {}, capturedStill: null,
        status: 'open',
        selection: {
          kind: 'time_range',
          startBeat: 32,
          endBeat: 48,
          startSec: 16,
          endSec: 24,
          laneIds: ['lane2'],
        },
        revision: 42,
        replies: [],
      },
    ],
    ...overrides,
  };
}

export function createTestEventBus(): EventBus & { emitted: StudioEvent[] } {
  const listeners = new Map<string, Set<(e: any) => void>>();
  const emitted: StudioEvent[] = [];
  return {
    emitted,
    emit(e: StudioEvent) {
      emitted.push(e);
      const set = listeners.get(e.type);
      if (set) {
        for (const fn of [...set]) fn(e);
      }
    },
    on(type, fn) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
      return () => set!.delete(fn);
    },
  };
}

function collectIds(doc: ProjectDoc): Set<string> {
  const ids = new Set<string>();
  for (const s of doc.samples) {
    ids.add(s.id);
    for (const sl of s.slices) ids.add(sl.id);
  }
  for (const i of doc.instruments) ids.add(i.id);
  for (const p of doc.patterns) {
    ids.add(p.id);
    for (const n of p.notes) ids.add(n.id);
  }
  for (const sec of doc.sections) ids.add(sec.id);
  for (const l of doc.lanes) ids.add(l.id);
  for (const c of doc.clips) ids.add(c.id);
  return ids;
}

/**
 * Extra stub ops (from A/E) for full integration tests in B's lane before A/E merge.
 */
export function createStubForeignOps(): Record<string, OpHandler<any>> {
  const passthrough = { parse: (v: any) => v } as any;
  return {
    'project.set': {
      schema: passthrough,
      apply(draft, op: any, ctx) {
        if (op.title !== undefined) draft.title = op.title;
        if (op.bpm !== undefined) {
          if (op.bpm < 20 || op.bpm > 300) ctx.refuse('out_of_range', 'BPM must be 20..300.');
          draft.tempo.bpm = op.bpm;
        }
        if (op.sig !== undefined) {
          const [n, d] = op.sig;
          if (n < 1 || n > 16 || ![2, 4, 8, 16].includes(d)) {
            ctx.refuse('out_of_range', 'Invalid time signature.');
          }
          draft.tempo.sig = [n, d];
        }
        if (op.bars !== undefined) {
          if (op.bars < 1 || op.bars > 1024) ctx.refuse('out_of_range', 'Bars must be 1..1024.');
          const maxBeats = op.bars * draft.tempo.sig[0];
          for (const clip of draft.clips) {
            if (clip.startBeat + clip.lengthBeats > maxBeats + 1e-9) {
              ctx.refuse('out_of_bounds', `Clip "${clip.id}" exceeds new bars length ${op.bars}.`, clip.id);
            }
          }
          draft.bars = op.bars;
        }
      },
    },
    'pattern.add': {
      schema: passthrough,
      apply(draft, op: any, ctx) {
        const id = ctx.newId('pat');
        draft.patterns.push({
          id,
          name: op.name,
          ...(op.instrumentId ? { instrumentId: op.instrumentId } : {}),
          lengthBeats: op.lengthBeats,
          notes: [],
        });
      },
    },
    'pattern.set': {
      schema: passthrough,
      apply(draft, op: any, ctx) {
        const pat = draft.patterns.find((p) => p.id === op.id);
        if (!pat) return ctx.refuse('unknown_id', `Unknown pattern "${op.id}".`, op.id);
        if (op.name !== undefined) pat.name = op.name;
        if (op.instrumentId === null) delete pat.instrumentId;
        else if (op.instrumentId !== undefined) pat.instrumentId = op.instrumentId;
        if (op.lengthBeats !== undefined) {
          for (const n of pat.notes) {
            if (n.startBeat + n.durBeats > op.lengthBeats + 1e-9) {
              return ctx.refuse('out_of_bounds', `Note "${n.id}" exceeds new pattern length.`, op.id);
            }
          }
          pat.lengthBeats = op.lengthBeats;
        }
      },
    },
    'pattern.rm': {
      schema: passthrough,
      apply(draft, op: any, ctx) {
        const idx = draft.patterns.findIndex((p) => p.id === op.id);
        if (idx === -1) return ctx.refuse('unknown_id', `Unknown pattern "${op.id}".`, op.id);
        if (draft.clips.some((c) => c.source.kind === 'pattern' && c.source.patternId === op.id)) {
          return ctx.refuse('in_use', `Pattern "${op.id}" is referenced by a clip.`, op.id);
        }
        draft.patterns.splice(idx, 1);
      },
    },
    'note.add': {
      schema: passthrough,
      apply(draft, op: any, ctx) {
        const pat = draft.patterns.find((p) => p.id === op.patternId);
        if (!pat) return ctx.refuse('unknown_ref', `Unknown pattern "${op.patternId}".`, op.patternId);
        const list = Array.isArray(op.notes) ? op.notes : [op];
        for (const n of list) {
          const id = ctx.newId('n');
          pat.notes.push({
            id,
            pitch: n.pitch,
            startBeat: n.startBeat,
            durBeats: n.durBeats,
            velocity: n.velocity,
          });
        }
      },
    },
    'note.set': {
      schema: passthrough,
      apply(draft, op: any, ctx) {
        const pat = draft.patterns.find((p) => p.id === op.patternId);
        if (!pat) return ctx.refuse('unknown_ref', `Unknown pattern "${op.patternId}".`, op.patternId);
        const note = pat.notes.find((n) => n.id === op.id);
        if (!note) return ctx.refuse('unknown_id', `Unknown note "${op.id}".`, op.id);
        if (op.pitch !== undefined) note.pitch = op.pitch;
        if (op.startBeat !== undefined) note.startBeat = op.startBeat;
        if (op.durBeats !== undefined) note.durBeats = op.durBeats;
        if (op.velocity !== undefined) note.velocity = op.velocity;
      },
    },
    'note.rm': {
      schema: passthrough,
      apply(draft, op: any, ctx) {
        const pat = draft.patterns.find((p) => p.id === op.patternId);
        if (!pat) return ctx.refuse('unknown_ref', `Unknown pattern "${op.patternId}".`, op.patternId);
        const idx = pat.notes.findIndex((n) => n.id === op.id);
        if (idx === -1) return ctx.refuse('unknown_id', `Unknown note "${op.id}".`, op.id);
        pat.notes.splice(idx, 1);
      },
    },
  };
}

export interface TestHarness {
  workspaceDir: string;
  config: StudioConfig;
  ctx: ServerContext;
  app: Hono;
  events: EventBus & { emitted: StudioEvent[] };
  projectJsonPath: (slug: string) => string;
  readProjectBytes: (slug: string) => Buffer;
  cleanup: () => void;
}

export function createTestHarness(
  initialDoc: ProjectWithAsks = createFixtureDoc(),
  domainModule?: DomainModule,
): TestHarness {
  const workspaceDir = mkdtempSync(join(tmpdir(), 'aus-arrange-test-'));
  const projectsRoot = join(workspaceDir, 'projects');
  const renderRoot = join(workspaceDir, 'renders');
  mkdirSync(projectsRoot, { recursive: true });
  mkdirSync(renderRoot, { recursive: true });

  const config: StudioConfig = {
    workspaceDir,
    projectsRoot,
    renderRoot,
    sampleRate: 48000,
    autosaveIdleSec: 0,
    renderKeep: 5,
    cache: { laneBytes: 1610612736 },
    ffmpegPath: null,
    browserPath: null,
  };

  const events = createTestEventBus();
  const handlers: Record<string, OpHandler<any>> = {
    ...createStubForeignOps(),
    ...arrangeOps,
    ...(domainModule?.ops ?? {}),
  };

  const projectJsonPath = (slug: string) => join(projectsRoot, slug, 'project.json');
  const writeDoc = (doc: ProjectDoc) => {
    const dir = join(projectsRoot, doc.slug);
    mkdirSync(dir, { recursive: true });
    writeFileSync(projectJsonPath(doc.slug), JSON.stringify(doc, null, 2), 'utf8');
  };
  const readDoc = (slug: string): ProjectDoc => {
    return JSON.parse(readFileSync(projectJsonPath(slug), 'utf8')) as ProjectDoc;
  };

  const { asks: initialAsks, ...initialProject } = initialDoc;
  let askFile = { nextId: 0, asks: structuredClone(initialAsks) };
  writeDoc(initialProject);

  let entrySeq = 1;

  const store: ServerContext['store'] = {
    async list() {
      const doc = readDoc(initialDoc.slug);
      return [{ slug: doc.slug, title: doc.title, revision: doc.revision }];
    },
    async create(slug: string, title?: string) {
      const doc = createFixtureDoc({ slug, title: title ?? slug, revision: 0, lanes: [], clips: [], sections: [], patterns: [], asks: [] });
      const { asks: _asks, ...project } = doc;
      askFile = { nextId: 0, asks: [] };
      writeDoc(project);
      return project;
    },
    async getAsks() { return structuredClone(askFile.asks); },
    async get(slug: string) {
      return readDoc(slug);
    },
    dir(slug: string) {
      return join(projectsRoot, slug);
    },
    async applyOps(slug: string, req: OpsRequest): Promise<OpsResult> {
      const current = readDoc(slug);
      if (req.ops.length && req.ops.every(op => op.op.startsWith('ask.'))) {
        const batch = applyAskBatch(askFile, req, current.revision);
        if (!req.dryRun) askFile = batch.file;
        return batch.result;
      }
      if (req.expectedRevision !== current.revision) {
        throw new OpRefusalError(409, {
          error: 'revision_conflict',
          currentRevision: current.revision,
        });
      }

      if (req.ops.length === 0) {
        return {
          revision: current.revision,
          entryId: null,
          applied: 0,
          dryRun: Boolean(req.dryRun),
          diff: { added: [], updated: [], removed: [] },
          summary: 'No changes',
          newIds: {},
        };
      }

      const newIds: Record<string, string> = {};
      const refusals: Refusal[] = [];
      let tempCounter = 0;

      const nextDoc = produce(current, (draft) => {
        for (let i = 0; i < req.ops.length; i++) {
          const rawOp = req.ops[i];
          const handler = handlers[rawOp.op];
          if (!handler) {
            refusals.push({ index: i, op: rawOp.op, rule: 'unknown_op', message: `Unknown op "${rawOp.op}".` });
            continue;
          }
          if (req.actor.kind === 'owner' && !handler.ownerAllowed) {
            throw new OpRefusalError(403, { error: 'owner_read_only', op: rawOp.op });
          }

          let parsedOp: Op = rawOp;
          try {
            parsedOp = handler.schema.parse(rawOp);
          } catch (err) {
            refusals.push({
              index: i,
              op: rawOp.op,
              rule: 'invalid_value',
              message: err instanceof Error ? err.message : 'Schema validation failed.',
            });
            continue;
          }

          const applyCtx: ApplyContext = {
            actor: req.actor,
            services: ctx.services,
            newId(prefix: IdPrefix) {
              const nextNum = draft.nextId[prefix] ?? 1;
              draft.nextId[prefix] = nextNum + 1;
              const allocated = `${prefix}${nextNum}`;
              newIds[`+${tempCounter++}`] = allocated;
              return allocated;
            },
            refuse(rule: string, message: string, id?: string): never {
              throw new RefuseAbort({ index: i, op: rawOp.op, id, rule, message });
            },
          };

          try {
            handler.apply(draft, parsedOp, applyCtx);
          } catch (err) {
            if (err instanceof RefuseAbort) {
              refusals.push(err.refusal);
            } else {
              throw err;
            }
          }
        }
        if (refusals.length === 0) {
          draft.revision = current.revision + 1;
        }
      });

      if (refusals.length > 0) {
        throw new OpRefusalError(400, { error: 'op_invalid', refusals });
      }

      const beforeIds = collectIds(current);
      const afterIds = collectIds(nextDoc);
      const added = [...afterIds].filter((id) => !beforeIds.has(id));
      const removed = [...beforeIds].filter((id) => !afterIds.has(id));
      const updated: string[] = [];
      for (const op of req.ops) {
        if (typeof op.id === 'string' && beforeIds.has(op.id) && afterIds.has(op.id)) {
          if (!updated.includes(op.id)) updated.push(op.id);
        }
      }

      if (req.dryRun) {
        return {
          revision: current.revision,
          entryId: null,
          applied: req.ops.length,
          dryRun: true,
          diff: { added, updated, removed },
          summary: `dry-run ${req.ops.length} op(s)`,
          newIds,
        };
      }

      const changed = JSON.stringify({ ...current, revision: 0 }) !== JSON.stringify({ ...nextDoc, revision: 0 });
      if (!changed) {
        return {
          revision: current.revision,
          entryId: null,
          applied: 0,
          dryRun: false,
          diff: { added: [], updated: [], removed: [] },
          summary: 'no changes',
          newIds: {},
        };
      }

      writeDoc(nextDoc);
      const entryId = `ent${entrySeq++}`;
      const diff = { added, updated, removed };
      events.emit({
        type: 'ops_applied',
        project: slug,
        revision: nextDoc.revision,
        entryId,
        actor: req.actor,
        diff,
      });

      return {
        revision: nextDoc.revision,
        entryId,
        applied: req.ops.length,
        dryRun: false,
        diff,
        summary: `applied ${req.ops.length} op(s)`,
        newIds,
      };
    },
    async undo() {
      throw new Error('undo not implemented in test stub');
    },
    async snapshot(slug: string) {
      return readDoc(slug);
    },
  };

  const ctx: ServerContext = {
    config,
    store,
    events,
    services: {},
  };

  const apiApp = new Hono();
  apiApp.get('/projects/:slug', async (c) => {
    const doc = await ctx.store.get(c.req.param('slug'));
    return c.json(doc);
  });
  apiApp.post('/projects/:slug/ops', async (c) => {
    const body = (await c.req.json()) as OpsRequest;
    try {
      const res = await ctx.store.applyOps(c.req.param('slug'), body);
      return c.json(res, 200);
    } catch (err) {
      if (err instanceof OpRefusalError) {
        return c.json(err.body as any, err.status as any);
      }
      throw err;
    }
  });

  if (domainModule?.init) {
    void domainModule.init(ctx);
  }
  if (domainModule?.routes) {
    domainModule.routes(apiApp, ctx);
  }

  const app = new Hono();
  app.route('/api', apiApp);

  return {
    workspaceDir,
    config,
    ctx,
    app,
    events,
    projectJsonPath,
    readProjectBytes: (slug: string) => readFileSync(projectJsonPath(slug)),
    cleanup: () => rmSync(workspaceDir, { recursive: true, force: true }),
  };
}
