import fs from 'node:fs';
import path from 'node:path';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import type {
  Actor,
  ApplyContext,
  DomainModule,
  EngineDef,
  Instrument,
  ParamValue,
  Pcm,
  ProjectDoc,
  ServerContext,
} from '../../shared/contract';
import { formatPitch, parsePitch } from './core/dsp-math';
import {
  DEFAULT_EVOLVE_BUDGET,
  DEFAULT_EVOLVE_POPULATION,
  evolveInstrument,
  MAX_EVOLVE_BUDGET,
} from './core/evolve';
import { createVoiceFromGraph } from './core/graph';
import { parseAndDiffPatch, printPatch, printWamPatch } from './core/patch-text';
import { findBuiltInPreset, listBuiltInPresets } from './core/presets';
import {
  cloneParamValue,
  defaultParamsForEngine,
  ParamValueSchema,
  validateParamValue,
} from './core/registry';
import { DiskEngineRegistry } from './core/registry-node';
import { encodeWav24, parseNotesString, renderNotes, type RenderNote } from './core/render-notes';
import {
  breed,
  buildVariantTree,
  diffParams,
  mutate,
  VariantError,
} from './core/variants';

const SourceSchema = z
  .object({
    sampleId: z.string().optional(),
    sliceId: z.string().optional(),
    range: z.object({ startSec: z.number().nonnegative(), endSec: z.number().positive() }).optional(),
    analysisId: z.string().optional(),
    fitError: z.number().optional(),
  })
  .optional();

const LineageSchema = z
  .object({
    op: z.enum(['mutate', 'breed', 'evolve']),
    parents: z.array(z.string().min(1)).min(1),
    seed: z.number().int(),
    amount: z.number().min(0).max(1).optional(),
    generation: z.number().int().min(1).optional(),
  })
  .optional();

const InstrumentAddOpSchema = z.object({
  op: z.literal('instrument.add'),
  name: z.string().min(1),
  engine: z.string().min(1),
  plugin: z.object({ id: z.string().min(1), version: z.string().min(1), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).optional(),
  params: z.record(z.string(), ParamValueSchema).optional(),
  source: SourceSchema,
  lineage: LineageSchema,
});

const InstrumentSetOpSchema = z.object({
  op: z.literal('instrument.set'),
  id: z.string().min(1),
  name: z.string().min(1).optional(),
  pluginState: z.record(z.string(), z.unknown()).optional(),
  engine: z.string().min(1).optional(),
  params: z.record(z.string(), z.union([ParamValueSchema, z.null()])).optional(),
  source: SourceSchema,
});

const InstrumentRmOpSchema = z.object({
  op: z.literal('instrument.rm'),
  id: z.string().min(1),
});

const EngineAddOpSchema = z.union([
  z.object({
    op: z.literal('engine.add'),
    engine: z.unknown(),
  }),
  z.object({
    op: z.literal('engine.add'),
    kind: z.string().min(1),
    title: z.string().min(1),
    params: z.array(z.unknown()),
    graph: z.unknown(),
  }),
]);

type InstrumentAddOp = z.infer<typeof InstrumentAddOpSchema>;
type InstrumentSetOp = z.infer<typeof InstrumentSetOpSchema>;
type InstrumentRmOp = z.infer<typeof InstrumentRmOpSchema>;
type EngineAddOp = z.infer<typeof EngineAddOpSchema>;

function docRefSets(doc: ProjectDoc): { sampleIds: Set<string>; sliceIds: Set<string> } {
  const sampleIds = new Set<string>(doc.samples.map((s) => s.id));
  const sliceIds = new Set<string>();
  for (const s of doc.samples) {
    for (const sl of s.slices) {
      sliceIds.add(sl.id);
    }
  }
  return { sampleIds, sliceIds };
}

function resolveInsideWorkspace(workspaceDir: string, outPath: string): string | null {
  const root = path.resolve(workspaceDir);
  const resolved = path.resolve(root, outPath);
  const rel = path.relative(root, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return null;
  }
  return resolved;
}

/**
 * Create a self-contained synth DomainModule instance (also exported as default).
 * Each init(ctx) binds its DiskEngineRegistry to ctx.store.dir so multiple
 * in-process test servers never leak state across workspaces.
 */
export function createSynthDomain(): DomainModule {
  let registry: DiskEngineRegistry | null = null;

  const getRegistry = (): DiskEngineRegistry => {
    if (!registry) {
      registry = new DiskEngineRegistry(() => '');
    }
    return registry;
  };

  const domain: DomainModule = {
    id: 'synth',

    init(ctx: ServerContext) {
      registry = new DiskEngineRegistry((project) => ctx.store.dir(project));

      ctx.services['synth.engines'] = {
        list: (project?: string) => registry!.list(project),
        get: (kind: string, project?: string) => registry!.get(kind, project),
      };

      ctx.services['synth.createVoice'] = (instrument, note, sampleRate, pcm) => {
        const engine = registry!.getSync(instrument.engine);
        if (!engine) {
          throw new Error(`Unknown synth engine "${instrument.engine}".`);
        }
        return createVoiceFromGraph(engine, instrument, note, sampleRate, pcm);
      };
    },

    ops: {
      'instrument.patch': {
        schema: z.object({ op: z.literal('instrument.patch'), text: z.string() }),
        apply(draft: ProjectDoc, op: { op: 'instrument.patch'; text: string }, ctx: ApplyContext) {
          const reg = getRegistry();
          reg.syncProject(draft.slug);
          const plan = parseAndDiffPatch(op.text, draft, (kind) => reg.getSync(kind, draft.slug));
          if (!plan.ok) {
            const refusal = plan.refusals[0];
            ctx.refuse(refusal?.rule ?? 'invalid_value', refusal?.message ?? 'Invalid patch.', refusal?.id);
          }
          for (const planned of plan.ops) {
            const handler = domain.ops?.[planned.op];
            if (!handler) ctx.refuse('unknown_op', `Unknown patch operation "${planned.op}".`);
            handler.apply(draft, planned, ctx);
          }
        },
      },
      'instrument.add': {
        schema: InstrumentAddOpSchema,
        apply(draft: ProjectDoc, op: InstrumentAddOp, ctx: ApplyContext) {
          if (op.engine === 'wam') {
            if (!op.plugin) ctx.refuse('missing_plugin', 'WAM instruments require a pinned plugin.');
            let descriptor: ReturnType<NonNullable<typeof ctx.services['plugin.resolve']>>;
            try {
              if (!ctx.services['plugin.resolve']) throw new Error('Plugin store unavailable.');
              descriptor = ctx.services['plugin.resolve'](op.plugin);
            } catch (error) { return ctx.refuse('invalid_plugin', (error as Error).message); }
            if (descriptor.kind !== 'instrument') ctx.refuse('invalid_plugin', 'WAM instrument requires an instrument plugin.');
            const params: Record<string, ParamValue> = {};
            for (const param of descriptor.parameters) params[param.id] = param.default;
            for (const [key, value] of Object.entries(op.params ?? {})) {
              const def = descriptor.parameters.find((p) => p.id === key);
              if (!def || typeof value !== 'number' || value < def.min || value > def.max) ctx.refuse('invalid_param', `Invalid plugin parameter "${key}".`);
              params[key] = value;
            }
            draft.instruments.push({ id: ctx.newId('ins'), name: op.name, engine: 'wam', plugin: op.plugin, pluginState: structuredClone(descriptor.state), params, version: 1 });
            return;
          }
          if (op.plugin) ctx.refuse('invalid_plugin', 'Only WAM instruments accept a plugin.');
          const reg = getRegistry();
          if (draft.slug) reg.syncProject(draft.slug);
          const engine = reg.getSync(op.engine, draft.slug);
          if (!engine) {
            ctx.refuse('unknown_engine', `Engine "${op.engine}" is not registered.`);
          }

          const paramByPath = new Map(engine.params.map((p) => [p.path, p]));
          const params = defaultParamsForEngine(engine);
          const refs = docRefSets(draft);

          if (op.params) {
            for (const [k, v] of Object.entries(op.params)) {
              const pDef = paramByPath.get(k);
              if (!pDef) {
                ctx.refuse('unknown_param', `Parameter "${k}" is not declared by engine "${engine.kind}".`);
              }
              const err = validateParamValue(pDef, v, refs);
              if (err) {
                ctx.refuse(err.rule, err.message);
              }
              params[k] = cloneParamValue(v);
            }
            // TEXT-FORMATS §2.3: noise.env follows amp.env by default when not explicitly provided
            if (
              Object.prototype.hasOwnProperty.call(op.params, 'amp.env') &&
              !Object.prototype.hasOwnProperty.call(op.params, 'noise.env') &&
              paramByPath.has('noise.env')
            ) {
              params['noise.env'] = cloneParamValue(params['amp.env']);
            }
          }

          const id = ctx.newId('ins');
          const inst: Instrument = {
            id,
            name: op.name,
            engine: op.engine,
            params,
            ...(op.source ? { source: op.source } : {}),
            ...(op.lineage ? { lineage: op.lineage } : {}),
            version: 1,
          };
          draft.instruments.push(inst);
        },
      },

      'instrument.set': {
        schema: InstrumentSetOpSchema,
        apply(draft: ProjectDoc, op: InstrumentSetOp, ctx: ApplyContext) {
          const inst = draft.instruments.find((item) => item.id === op.id);
          if (!inst) {
            ctx.refuse('unknown_id', `Instrument "${op.id}" does not exist.`, op.id);
          }
          if (op.engine !== undefined && op.engine !== inst.engine) {
            ctx.refuse(
              'engine_change',
              `${op.id} uses engine ${inst.engine}; create a new instrument for engine ${op.engine}.`,
              op.id,
            );
          }

          if (inst.engine === 'wam') {
            if (!inst.plugin || !ctx.services['plugin.resolve']) ctx.refuse('invalid_plugin', 'Pinned WAM plugin is unavailable.', op.id);
            let descriptor: ReturnType<NonNullable<typeof ctx.services['plugin.resolve']>>;
            try { descriptor = ctx.services['plugin.resolve'](inst.plugin); }
            catch (error) { return ctx.refuse('invalid_plugin', (error as Error).message, op.id); }
            for (const [key, value] of Object.entries(op.params ?? {})) {
              const def = descriptor.parameters.find((p) => p.id === key);
              if (!def || (value !== null && (typeof value !== 'number' || value < def.min || value > def.max))) ctx.refuse('invalid_param', `Invalid plugin parameter "${key}".`, op.id);
              inst.params[key] = value === null ? def.default : value;
            }
            if (op.name !== undefined) inst.name = op.name;
            if (op.pluginState !== undefined) inst.pluginState = structuredClone(op.pluginState);
            if (op.source !== undefined) ctx.refuse('invalid_value', 'WAM instruments do not use sample sources.', op.id);
            inst.version += 1;
            return;
          }
          if (op.pluginState !== undefined) ctx.refuse('invalid_plugin', 'Only WAM instruments accept plugin state.', op.id);
          const reg = getRegistry();
          if (draft.slug) reg.syncProject(draft.slug);
          const engine = reg.getSync(inst.engine, draft.slug);
          if (!engine) {
            ctx.refuse('unknown_engine', `Engine "${inst.engine}" is not registered.`, op.id);
          }

          const paramByPath = new Map(engine.params.map((p) => [p.path, p]));
          const refs = docRefSets(draft);

          if (op.params) {
            for (const [k, v] of Object.entries(op.params)) {
              const pDef = paramByPath.get(k);
              if (!pDef) {
                ctx.refuse('unknown_param', `Parameter "${k}" is not declared by engine "${engine.kind}".`, op.id);
              }
              if (v === null) {
                inst.params[k] = cloneParamValue(pDef.default);
              } else {
                const err = validateParamValue(pDef, v, refs);
                if (err) {
                  ctx.refuse(err.rule, err.message, op.id);
                }
                inst.params[k] = cloneParamValue(v);
              }
            }
          }

          if (op.name !== undefined) inst.name = op.name;
          if (op.source !== undefined) inst.source = op.source;
          inst.version += 1;
        },
      },

      'instrument.rm': {
        schema: InstrumentRmOpSchema,
        apply(draft: ProjectDoc, op: InstrumentRmOp, ctx: ApplyContext) {
          const idx = draft.instruments.findIndex((item) => item.id === op.id);
          if (idx < 0) {
            ctx.refuse('unknown_id', `Instrument "${op.id}" does not exist.`, op.id);
          }

          const usedByLane = draft.lanes.find((l) => l.instrumentId === op.id);
          if (usedByLane) {
            ctx.refuse(
              'in_use',
              `Instrument "${op.id}" is still referenced by lane "${usedByLane.id}".`,
              op.id,
            );
          }

          const usedByPattern = draft.patterns.find((p) => p.instrumentId === op.id);
          if (usedByPattern) {
            ctx.refuse(
              'in_use',
              `Instrument "${op.id}" is still referenced by pattern "${usedByPattern.id}".`,
              op.id,
            );
          }

          draft.instruments.splice(idx, 1);
        },
      },

      'engine.add': {
        schema: EngineAddOpSchema,
        apply(draft: ProjectDoc, op: EngineAddOp, ctx: ApplyContext) {
          const reg = getRegistry();
          const rawEngine = 'engine' in op ? op.engine : { kind: op.kind, title: op.title, params: op.params, graph: op.graph };
          const res = reg.addProjectEngine(draft.slug, rawEngine);
          if (!res.ok) {
            ctx.refuse(res.refusal.rule, res.refusal.message);
          }
        },
      },
    },

    routes(api: Hono, ctx: ServerContext) {
      api.get('/engines', async (c) => {
        const project = c.req.query('project') || undefined;
        const engines = await getRegistry().list(project);
        return c.json({ engines });
      });

      api.get('/engines/:kind', async (c) => {
        const kind = c.req.param('kind');
        const project = c.req.query('project') || undefined;
        const engine = await getRegistry().get(kind, project);
        if (!engine) {
          return c.json({ error: 'unknown_engine', message: `Engine "${kind}" not found.` }, 404);
        }
        return c.json(engine);
      });

      api.get('/presets', (c) => {
        const engine = c.req.query('engine') || undefined;
        const tag = c.req.query('tag') || undefined;
        const presets = listBuiltInPresets({ engine, tag });
        return c.json({ presets });
      });

      api.get('/presets/:name', (c) => {
        const name = c.req.param('name');
        const preset = findBuiltInPreset(name);
        if (!preset) {
          return c.json({ error: 'unknown_preset', message: `Preset "${name}" not found.` }, 404);
        }
        return c.json(preset);
      });

      api.get('/projects/:slug/instruments/:id/patch.txt', async (c) => {
        const slug = c.req.param('slug');
        const id = c.req.param('id');
        let doc: ProjectDoc;
        try {
          doc = await ctx.store.get(slug);
        } catch {
          return c.json({ error: 'unknown_project', message: `Project "${slug}" not found.` }, 404);
        }

        const inst = doc.instruments.find((item) => item.id === id);
        if (!inst) {
          return c.json({ error: 'unknown_id', message: `Instrument "${id}" not found.` }, 404);
        }

        const engine = inst.engine === 'wam' ? undefined : await getRegistry().get(inst.engine, slug);
        if (inst.engine !== 'wam' && !engine) {
          return c.json({ error: 'unknown_engine', message: `Engine "${inst.engine}" not found.` }, 404);
        }

        const detailQ = c.req.query('detail');
        const detail = detailQ === 'summary' ? 'summary' : 'full';
        const docFlag = c.req.query('doc') === 'true' || c.req.query('doc') === '1';
        const maxLinesRaw = c.req.query('max_lines');
        const maxCharsRaw = c.req.query('max_chars');
        const maxLines = maxLinesRaw !== undefined ? Number(maxLinesRaw) : undefined;
        const maxChars = maxCharsRaw !== undefined ? Number(maxCharsRaw) : undefined;

        const options = {
          detail,
          doc: docFlag,
          maxLines: Number.isFinite(maxLines) ? maxLines : undefined,
          maxChars: Number.isFinite(maxChars) ? maxChars : undefined,
        } as const;
        let text: string;
        try { text = inst.engine === 'wam' ? printWamPatch(doc, inst, options) : printPatch(doc, inst, engine!, options); }
        catch (error) { return c.json({ error: 'invalid_value', message: (error as Error).message }, 400); }
        return c.text(text, 200, { 'Content-Type': 'text/plain; charset=utf-8' });
      });

      api.post('/projects/:slug/text/patch/apply', async (c) => {
        const slug = c.req.param('slug');
        let doc: ProjectDoc;
        try {
          doc = await ctx.store.get(slug);
        } catch {
          return c.json({ error: 'unknown_project', message: `Project "${slug}" not found.` }, 404);
        }

        let body: { text?: string; dryRun?: boolean; expectedRevision?: number; actor?: Actor; note?: string };
        try {
          body = await c.req.json();
        } catch {
          return c.json({ error: 'syntax_error', refusals: [{ line: 1, col: 1, rule: 'syntax_error', message: 'Invalid JSON request body.' }] }, 400);
        }

        if (typeof body.text !== 'string') {
          return c.json(
            { error: 'syntax_error', refusals: [{ line: 1, col: 1, rule: 'syntax_error', message: 'Request body must include string field "text".' }] },
            400,
          );
        }

        const reg = getRegistry();
        reg.syncProject(slug);
        const plan = parseAndDiffPatch(body.text, doc, (k) => reg.getSync(k, slug), {
          expectedRevision: body.expectedRevision,
        });

        if (!plan.ok) {
          const primaryRule = plan.refusals[0]?.rule ?? 'op_invalid';
          return c.json(
            {
              error: primaryRule,
              ...(primaryRule === 'revision_conflict' ? { currentRevision: doc.revision } : {}),
              refusals: plan.refusals,
            },
            plan.httpStatus as 400 | 403 | 404 | 409,
          );
        }

        if (plan.ops.length === 0) {
          return c.json({
            revision: doc.revision,
            entryId: null,
            applied: 0,
            dryRun: Boolean(body.dryRun),
            diff: { added: [], updated: [], removed: [] },
            summary: plan.summary,
            newIds: {},
          });
        }

        try {
          const result = await ctx.store.applyOps(slug, {
            expectedRevision: body.expectedRevision ?? doc.revision,
            actor: body.actor ?? { kind: 'agent' },
            ops: plan.ops,
            dryRun: Boolean(body.dryRun),
            ...(typeof body.note === 'string' && body.note.trim() ? { note: body.note.trim() } : {}),
          });
          return c.json({ ...result, planSummary: plan.summary });
        } catch (err: unknown) {
          const e = err as {
            status?: number;
            body?: unknown;
            code?: string;
            currentRevision?: number;
            op?: string;
            refusals?: unknown[];
            message?: string;
          };
          if (e.body) {
            return c.json(e.body, (e.status ?? 400) as 400 | 403 | 404 | 409);
          }
          if (e.code === 'revision_conflict') {
            return c.json({ error: e.code, currentRevision: e.currentRevision }, 409);
          }
          if (e.code === 'owner_read_only') {
            return c.json({ error: e.code, op: e.op }, 403);
          }
          if (e.code === 'op_invalid') {
            return c.json({ error: e.code, refusals: e.refusals ?? [] }, 400);
          }
          const status = (e.status ?? 400) as 400 | 403 | 404 | 409;
          return c.json({ error: 'op_invalid', message: e.message ?? 'Apply failed.' }, status);
        }
      });

      api.post('/projects/:slug/instruments/:id/play', async (c) => {
        const slug = c.req.param('slug');
        const id = c.req.param('id');
        let doc: ProjectDoc;
        try {
          doc = await ctx.store.get(slug);
        } catch {
          return c.json({ error: 'unknown_project', message: `Project "${slug}" not found.` }, 404);
        }

        const inst = doc.instruments.find((item) => item.id === id);
        if (!inst) {
          return c.json({ error: 'unknown_id', message: `Instrument "${id}" not found.` }, 404);
        }

        const engine: EngineDef | undefined = await getRegistry().get(inst.engine, slug);
        if (!engine) {
          return c.json({ error: 'unknown_engine', message: `Engine "${inst.engine}" not found.` }, 404);
        }

        let body: {
          notes?: string | Array<{ pitch: number | string; startSec: number; durSec: number; velocity?: number; seed?: number; lyric?: string }>;
          lyrics?: string;
          out?: string;
          bpm?: number;
          sampleRate?: number;
          durationSec?: number;
          tailSec?: number;
        };
        try {
          body = await c.req.json();
        } catch {
          return c.json({ error: 'invalid_value', message: 'Invalid JSON request body.' }, 400);
        }

        const bpm = typeof body.bpm === 'number' && Number.isFinite(body.bpm) && body.bpm > 0 ? body.bpm : doc.tempo.bpm;
        const sampleRate =
          typeof body.sampleRate === 'number' && Number.isFinite(body.sampleRate) && body.sampleRate > 0
            ? Math.round(body.sampleRate)
            : doc.sampleRate || ctx.config.sampleRate || 48000;

        let renderList: RenderNote[];
        let durationSec = body.durationSec;

        if (typeof body.notes === 'string') {
          try {
            const parsed = parseNotesString(body.notes, bpm);
            renderList = parsed.notes;
            if (durationSec === undefined) {
              durationSec = (parsed.totalBeats * 60.0) / bpm;
            }
          } catch (err: unknown) {
            return c.json({ error: 'invalid_value', message: (err as Error).message }, 400);
          }
        } else if (Array.isArray(body.notes)) {
          renderList = [];
          for (const n of body.notes) {
            const pitch = typeof n.pitch === 'string' ? parsePitch(n.pitch) : n.pitch;
            if (pitch === null || typeof pitch !== 'number' || !Number.isFinite(pitch)) {
              return c.json({ error: 'invalid_value', message: `Invalid note pitch "${String(n.pitch)}".` }, 400);
            }
            renderList.push({
              pitch,
              startSec: Number(n.startSec) || 0,
              durSec: Math.max(0, Number(n.durSec) || 0),
              velocity: n.velocity,
              seed: n.seed,
              ...(typeof n.lyric === 'string' ? { lyric: n.lyric } : {}),
            });
          }
        } else {
          return c.json({ error: 'invalid_value', message: 'Request body must include "notes" (string or note array).' }, 400);
        }

        // Preload referenced sample/slice PCM if library.pcm service is registered
        const pcmCache = new Map<string, Pcm>();
        const pcmLoader = ctx.services['library.pcm'];
        if (pcmLoader) {
          const sampleRef = typeof inst.params?.sample === 'string' ? inst.params.sample : '';
          if (sampleRef) {
            try {
              pcmCache.set(sampleRef, await pcmLoader(slug, sampleRef));
            } catch {
              // Missing sample handled gracefully by sampler block
            }
          }
          const keyMap = inst.params?.map as Record<string, { slice: string }> | undefined;
          if (keyMap && typeof keyMap === 'object') {
            for (const entry of Object.values(keyMap)) {
              if (!entry?.slice || pcmCache.has(entry.slice)) continue;
              const ownerSample = doc.samples.find((s) => s.slices.some((sl) => sl.id === entry.slice));
              try {
                if (ownerSample) {
                  pcmCache.set(entry.slice, await pcmLoader(slug, ownerSample.id, entry.slice));
                } else {
                  pcmCache.set(entry.slice, await pcmLoader(slug, entry.slice));
                }
              } catch {
                // Missing slice handled gracefully
              }
            }
          }
        }

        const rendered = renderNotes(inst, renderList, {
          sampleRate,
          durationSec,
          tailSec: body.tailSec,
          lyrics: typeof body.lyrics === 'string' ? body.lyrics : undefined,
          engine,
          pcm: (refId) => pcmCache.get(refId),
        });
        const wavBytes = encodeWav24(rendered.left, rendered.right, sampleRate);

        if (typeof body.out === 'string' && body.out.trim().length > 0) {
          const dest = resolveInsideWorkspace(ctx.config.workspaceDir, body.out.trim());
          if (!dest) {
            return c.json(
              { error: 'out_of_bounds', message: `Output path "${body.out}" must resolve inside the workspace directory.` },
              400,
            );
          }
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          const tmp = `${dest}.tmp`;
          fs.writeFileSync(tmp, wavBytes);
          fs.renameSync(tmp, dest);
        }

        return new Response(new Uint8Array(wavBytes), {
          status: 200,
          headers: {
            'Content-Type': 'audio/wav',
            'Content-Length': String(wavBytes.byteLength),
          },
        });
      });

      const applyOpsSafe = async (
        c: Context,
        slug: string,
        req: { expectedRevision: number; actor: Actor; ops: Array<{ op: string; [field: string]: unknown }>; dryRun: boolean },
      ) => {
        try {
          const result = await ctx.store.applyOps(slug, req);
          return { ok: true as const, result };
        } catch (err: unknown) {
          const e = err as {
            status?: number;
            body?: unknown;
            code?: string;
            currentRevision?: number;
            op?: string;
            refusals?: unknown[];
            message?: string;
          };
          if (e.body) {
            return { ok: false as const, response: c.json(e.body, (e.status ?? 400) as 400 | 403 | 404 | 409) };
          }
          if (e.code === 'revision_conflict') {
            return { ok: false as const, response: c.json({ error: e.code, currentRevision: e.currentRevision }, 409) };
          }
          if (e.code === 'owner_read_only') {
            return { ok: false as const, response: c.json({ error: e.code, op: e.op }, 403) };
          }
          if (e.code === 'op_invalid') {
            return { ok: false as const, response: c.json({ error: e.code, refusals: e.refusals ?? [] }, 400) };
          }
          const status = (e.status ?? 400) as 400 | 403 | 404 | 409;
          return { ok: false as const, response: c.json({ error: 'op_invalid', message: e.message ?? 'Apply failed.' }, status) };
        }
      };

      const preloadPcmForInst = async (doc: ProjectDoc, slug: string, inst: Instrument): Promise<Map<string, Pcm>> => {
        const pcmCache = new Map<string, Pcm>();
        const pcmLoader = ctx.services['library.pcm'];
        if (!pcmLoader) return pcmCache;
        const sampleRef = typeof inst.params?.sample === 'string' ? inst.params.sample : '';
        if (sampleRef) {
          try {
            pcmCache.set(sampleRef, await pcmLoader(slug, sampleRef));
          } catch {
            // Missing sample handled gracefully by sampler block
          }
        }
        const keyMap = inst.params?.map as Record<string, { slice: string }> | undefined;
        if (keyMap && typeof keyMap === 'object') {
          for (const entry of Object.values(keyMap)) {
            if (!entry?.slice || pcmCache.has(entry.slice)) continue;
            const ownerSample = doc.samples.find((s) => s.slices.some((sl) => sl.id === entry.slice));
            try {
              if (ownerSample) {
                pcmCache.set(entry.slice, await pcmLoader(slug, ownerSample.id, entry.slice));
              } else {
                pcmCache.set(entry.slice, await pcmLoader(slug, entry.slice));
              }
            } catch {
              // Missing slice handled gracefully
            }
          }
        }
        return pcmCache;
      };

      // POST /projects/:slug/instruments/:id/mutate
      api.post('/projects/:slug/instruments/:id/mutate', async (c) => {
        const slug = c.req.param('slug');
        const id = c.req.param('id');
        let doc: ProjectDoc;
        try {
          doc = await ctx.store.get(slug);
        } catch {
          return c.json({ error: 'unknown_project', message: `Project "${slug}" not found.` }, 404);
        }

        const inst = doc.instruments.find((item) => item.id === id);
        if (!inst) {
          return c.json({ error: 'unknown_id', message: `Instrument "${id}" not found.` }, 404);
        }

        const engine = await getRegistry().get(inst.engine, slug);
        if (!engine) {
          return c.json({ error: 'unknown_engine', message: `Engine "${inst.engine}" not found.` }, 404);
        }

        let body: {
          variants?: number;
          amount?: number;
          seed?: number;
          keep?: string[];
          dryRun?: boolean;
          expectedRevision?: number;
          actor?: Actor;
        };
        try {
          body = await c.req.json();
        } catch {
          body = {};
        }

        const count = body.variants !== undefined ? Number(body.variants) : 1;
        if (!Number.isInteger(count) || count < 1 || count > 12) {
          return c.json({ error: 'invalid_value', message: 'Field "variants" must be an integer between 1 and 12.' }, 400);
        }
        const amount = body.amount !== undefined ? Number(body.amount) : 0.2;
        if (!Number.isFinite(amount) || amount < 0 || amount > 1) {
          return c.json({ error: 'invalid_value', message: 'Field "amount" must be a number in 0..1.' }, 400);
        }
        const baseSeed = body.seed !== undefined ? Number(body.seed) : 1;
        if (!Number.isInteger(baseSeed)) {
          return c.json({ error: 'invalid_value', message: 'Field "seed" must be an integer.' }, 400);
        }
        const keep = Array.isArray(body.keep) ? body.keep.filter((k): k is string => typeof k === 'string' && k.trim().length > 0) : [];
        const dryRun = Boolean(body.dryRun);

        const planned: Array<{
          name: string;
          seed: number;
          generation: number;
          deltas: ReturnType<typeof diffParams>;
          op: { op: 'instrument.add'; name: string; engine: string; params: Record<string, ParamValue>; lineage: NonNullable<Instrument['lineage']> };
        }> = [];

        for (let k = 1; k <= count; k++) {
          const variantSeed = baseSeed + (k - 1);
          const name = `${inst.name} · v${k}`;
          const variant = mutate(inst, engine, { amount, seed: variantSeed, keep, name });
          const deltas = diffParams(inst.params, variant.params, engine);
          planned.push({
            name,
            seed: variantSeed,
            generation: variant.lineage!.generation ?? 1,
            deltas,
            op: {
              op: 'instrument.add',
              name,
              engine: inst.engine,
              params: variant.params,
              lineage: variant.lineage!,
            },
          });
        }

        const applied = await applyOpsSafe(c, slug, {
          expectedRevision: body.expectedRevision ?? doc.revision,
          actor: body.actor ?? { kind: 'agent' },
          ops: planned.map((p) => p.op),
          dryRun,
        });
        if (!applied.ok) return applied.response;

        const variants = planned.map((p, idx) => ({
          id: applied.result.diff.added[idx] ?? applied.result.newIds[`+${idx}`] ?? `?`,
          name: p.name,
          seed: p.seed,
          generation: p.generation,
          deltas: p.deltas,
        }));

        return c.json({
          ...applied.result,
          op: 'mutate',
          parentId: inst.id,
          seed: baseSeed,
          amount,
          keep,
          variants,
        });
      });

      // POST /projects/:slug/instruments/breed
      api.post('/projects/:slug/instruments/breed', async (c) => {
        const slug = c.req.param('slug');
        let doc: ProjectDoc;
        try {
          doc = await ctx.store.get(slug);
        } catch {
          return c.json({ error: 'unknown_project', message: `Project "${slug}" not found.` }, 404);
        }

        let body: {
          parentA?: string;
          parentB?: string;
          variants?: number;
          mix?: number;
          seed?: number;
          dryRun?: boolean;
          expectedRevision?: number;
          actor?: Actor;
        };
        try {
          body = await c.req.json();
        } catch {
          return c.json({ error: 'invalid_value', message: 'Invalid JSON request body.' }, 400);
        }

        const idA = typeof body.parentA === 'string' ? body.parentA.trim() : '';
        const idB = typeof body.parentB === 'string' ? body.parentB.trim() : '';
        if (!idA || !idB) {
          return c.json({ error: 'invalid_value', message: 'Fields "parentA" and "parentB" are required.' }, 400);
        }
        const instA = doc.instruments.find((i) => i.id === idA);
        if (!instA) {
          return c.json({ error: 'unknown_id', message: `Instrument "${idA}" not found.` }, 404);
        }
        const instB = doc.instruments.find((i) => i.id === idB);
        if (!instB) {
          return c.json({ error: 'unknown_id', message: `Instrument "${idB}" not found.` }, 404);
        }
        if (instA.engine !== instB.engine) {
          return c.json(
            {
              error: 'engine_mismatch',
              message: `Cannot breed "${instA.id}" (${instA.engine}) with "${instB.id}" (${instB.engine}): instruments must use the same engine.`,
            },
            400,
          );
        }

        const engine = await getRegistry().get(instA.engine, slug);
        if (!engine) {
          return c.json({ error: 'unknown_engine', message: `Engine "${instA.engine}" not found.` }, 404);
        }

        const count = body.variants !== undefined ? Number(body.variants) : 1;
        if (!Number.isInteger(count) || count < 1 || count > 12) {
          return c.json({ error: 'invalid_value', message: 'Field "variants" must be an integer between 1 and 12.' }, 400);
        }
        const mix = body.mix !== undefined ? Number(body.mix) : 0.5;
        if (!Number.isFinite(mix) || mix < 0 || mix > 1) {
          return c.json({ error: 'invalid_value', message: 'Field "mix" must be a number in 0..1.' }, 400);
        }
        const baseSeed = body.seed !== undefined ? Number(body.seed) : 1;
        if (!Number.isInteger(baseSeed)) {
          return c.json({ error: 'invalid_value', message: 'Field "seed" must be an integer.' }, 400);
        }
        const dryRun = Boolean(body.dryRun);

        const planned: Array<{
          name: string;
          seed: number;
          generation: number;
          deltas: ReturnType<typeof diffParams>;
          op: { op: 'instrument.add'; name: string; engine: string; params: Record<string, ParamValue>; lineage: NonNullable<Instrument['lineage']> };
        }> = [];

        try {
          for (let k = 1; k <= count; k++) {
            const variantSeed = baseSeed + (k - 1);
            const name = `${instA.name} × ${instB.name} · v${k}`;
            const child = breed(instA, instB, engine, { seed: variantSeed, mix, name });
            const deltas = diffParams(instA.params, child.params, engine);
            planned.push({
              name,
              seed: variantSeed,
              generation: child.lineage!.generation ?? 1,
              deltas,
              op: {
                op: 'instrument.add',
                name,
                engine: instA.engine,
                params: child.params,
                lineage: child.lineage!,
              },
            });
          }
        } catch (err: unknown) {
          if (err instanceof VariantError) {
            return c.json({ error: err.rule, message: err.message }, 400);
          }
          throw err;
        }

        const applied = await applyOpsSafe(c, slug, {
          expectedRevision: body.expectedRevision ?? doc.revision,
          actor: body.actor ?? { kind: 'agent' },
          ops: planned.map((p) => p.op),
          dryRun,
        });
        if (!applied.ok) return applied.response;

        const variants = planned.map((p, idx) => ({
          id: applied.result.diff.added[idx] ?? applied.result.newIds[`+${idx}`] ?? `?`,
          name: p.name,
          seed: p.seed,
          generation: p.generation,
          deltas: p.deltas,
        }));

        return c.json({
          ...applied.result,
          op: 'breed',
          parents: [instA.id, instB.id],
          seed: baseSeed,
          mix,
          variants,
        });
      });

      // POST /projects/:slug/instruments/:id/evolve
      api.post('/projects/:slug/instruments/:id/evolve', async (c) => {
        const slug = c.req.param('slug');
        const id = c.req.param('id');
        let doc: ProjectDoc;
        try {
          doc = await ctx.store.get(slug);
        } catch {
          return c.json({ error: 'unknown_project', message: `Project "${slug}" not found.` }, 404);
        }

        const inst = doc.instruments.find((item) => item.id === id);
        if (!inst) {
          return c.json({ error: 'unknown_id', message: `Instrument "${id}" not found.` }, 404);
        }

        const engine = await getRegistry().get(inst.engine, slug);
        if (!engine) {
          return c.json({ error: 'unknown_engine', message: `Engine "${inst.engine}" not found.` }, 404);
        }

        let body: {
          sampleId?: string;
          sliceId?: string;
          budget?: number;
          population?: number;
          seed?: number;
          note?: string | number;
          dryRun?: boolean;
          expectedRevision?: number;
          actor?: Actor;
        };
        try {
          body = await c.req.json();
        } catch {
          return c.json({ error: 'invalid_value', message: 'Invalid JSON request body.' }, 400);
        }

        const sampleId = typeof body.sampleId === 'string' ? body.sampleId.trim() : '';
        const sliceId = typeof body.sliceId === 'string' && body.sliceId.trim() ? body.sliceId.trim() : undefined;
        if (!sampleId) {
          return c.json({ error: 'invalid_value', message: 'Field "sampleId" is required.' }, 400);
        }
        const sample = doc.samples.find((s) => s.id === sampleId);
        if (!sample) {
          return c.json({ error: 'unknown_id', message: `Sample "${sampleId}" not found.` }, 404);
        }
        if (sliceId && !sample.slices.some((sl) => sl.id === sliceId)) {
          return c.json({ error: 'unknown_id', message: `Slice "${sliceId}" not found on sample "${sampleId}".` }, 404);
        }

        const budget = body.budget !== undefined ? Number(body.budget) : DEFAULT_EVOLVE_BUDGET;
        if (!Number.isInteger(budget) || budget < 1 || budget > MAX_EVOLVE_BUDGET) {
          return c.json(
            { error: 'invalid_value', message: `Field "budget" must be an integer between 1 and ${MAX_EVOLVE_BUDGET}.` },
            400,
          );
        }
        const population = body.population !== undefined ? Number(body.population) : DEFAULT_EVOLVE_POPULATION;
        if (!Number.isInteger(population) || population < 2 || population > 64) {
          return c.json({ error: 'invalid_value', message: 'Field "population" must be an integer between 2 and 64.' }, 400);
        }
        const seed = body.seed !== undefined ? Number(body.seed) : 1;
        if (!Number.isInteger(seed)) {
          return c.json({ error: 'invalid_value', message: 'Field "seed" must be an integer.' }, 400);
        }

        let noteMidi: number;
        if (body.note !== undefined) {
          const parsed = typeof body.note === 'number' ? body.note : parsePitch(String(body.note));
          if (parsed === null || !Number.isInteger(parsed) || parsed < 0 || parsed > 127) {
            return c.json({ error: 'invalid_value', message: `Invalid pitch "${String(body.note)}".` }, 400);
          }
          noteMidi = parsed;
        } else {
          noteMidi = sample.rootNote ?? 60;
        }

        const pcmLoader = ctx.services['library.pcm'];
        if (!pcmLoader) {
          return c.json({ error: 'service_unavailable', message: 'Sample PCM service is not available in this build.' }, 503);
        }
        let targetPcm: Pcm;
        try {
          targetPcm = await pcmLoader(slug, sampleId, sliceId);
        } catch (err: unknown) {
          return c.json({ error: 'unknown_id', message: (err as Error).message || 'Could not load target sample PCM.' }, 404);
        }

        const pcmCache = await preloadPcmForInst(doc, slug, inst);
        const createVoice = ctx.services['synth.createVoice'];

        const evo = evolveInstrument(inst, engine, {
          target: targetPcm,
          note: noteMidi,
          budget,
          population,
          seed,
          createVoice,
          pcm: (refId) => pcmCache.get(refId),
        });

        const targetRef = sliceId ? `${sampleId}:${sliceId}` : sampleId;
        const dryRun = Boolean(body.dryRun);

        if (!evo.improved || !evo.bestInstrument) {
          return c.json({
            improved: false,
            created: null,
            name: null,
            revision: doc.revision,
            entryId: null,
            applied: 0,
            dryRun,
            parentId: inst.id,
            target: targetRef,
            note: formatPitch(noteMidi),
            seed,
            budget,
            population,
            evaluations: evo.evaluations,
            startDistance: Number(evo.startDistance.toFixed(6)),
            finalDistance: Number(evo.finalDistance.toFixed(6)),
            progress: evo.progress.map((p) => ({ gen: p.gen, evals: p.evals, best: Number(p.best.toFixed(6)) })),
            deltas: [],
          });
        }

        const deltas = diffParams(inst.params, evo.bestInstrument.params, engine);
        const addOp = {
          op: 'instrument.add' as const,
          name: evo.bestInstrument.name,
          engine: inst.engine,
          params: evo.bestInstrument.params,
          source: {
            sampleId,
            ...(sliceId ? { sliceId } : {}),
            fitError: Number(evo.finalDistance.toFixed(6)),
          },
          lineage: evo.bestInstrument.lineage!,
        };

        const applied = await applyOpsSafe(c, slug, {
          expectedRevision: body.expectedRevision ?? doc.revision,
          actor: body.actor ?? { kind: 'agent' },
          ops: [addOp],
          dryRun,
        });
        if (!applied.ok) return applied.response;

        const createdId = applied.result.diff.added[0] ?? Object.values(applied.result.newIds)[0] ?? null;

        return c.json({
          ...applied.result,
          improved: true,
          created: createdId,
          name: evo.bestInstrument.name,
          parentId: inst.id,
          target: targetRef,
          note: formatPitch(noteMidi),
          seed,
          budget,
          population,
          evaluations: evo.evaluations,
          startDistance: Number(evo.startDistance.toFixed(6)),
          finalDistance: Number(evo.finalDistance.toFixed(6)),
          progress: evo.progress.map((p) => ({ gen: p.gen, evals: p.evals, best: Number(p.best.toFixed(6)) })),
          deltas,
        });
      });

      // GET /projects/:slug/instruments/:id/variants
      api.get('/projects/:slug/instruments/:id/variants', async (c) => {
        const slug = c.req.param('slug');
        const id = c.req.param('id');
        let doc: ProjectDoc;
        try {
          doc = await ctx.store.get(slug);
        } catch {
          return c.json({ error: 'unknown_project', message: `Project "${slug}" not found.` }, 404);
        }

        const inst = doc.instruments.find((item) => item.id === id);
        if (!inst) {
          return c.json({ error: 'unknown_id', message: `Instrument "${id}" not found.` }, 404);
        }

        const tree = buildVariantTree(
          doc.instruments,
          await ctx.store.getAsks(slug),
          id,
        );
        return c.json({
          project: slug,
          root: id,
          parents: inst.lineage?.parents ?? [],
          tree,
        });
      });
    },
  };
  return domain;
}

const synthDomain: DomainModule = createSynthDomain();
export default synthDomain;
