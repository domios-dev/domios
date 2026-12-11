import { atomicWriteFile } from './atomic-write';
export { atomicWriteFile } from './atomic-write';
import { isMusicRevision } from '../src/shared/music-revision';
import { formatLegacyChangeSentence } from '../src/app/format';
import { applyAskBatch, askFileSchema } from './asks';
import { LRUCache } from 'lru-cache';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  Actor,
  OpHandler,
  OpsRequest,
  OpsResult,
  ProjectDoc,
  ProjectListItem,
  ProjectStore,
  Services,
  StudioConfig,
} from '../src/shared/contract';
import type { InternalEventBus } from './events';
import { readActiveRenderRevisionsLocked, withProjectFileLock } from './lock';
import { readPins } from '../src/domains/render/core/contract-writer';
import { hasLiveLaneStagesLocked } from '../src/domains/render/core/lane-buffer-cache';
import { readHistory, readUndo } from './changelog';
import { commitProjectTransaction, initializeProjectTransaction, recoverProjectTransaction } from './project-transaction';
import { projectExists, readProjectDocument, readProjectHead } from './project-locator.mjs';
import {
  BadRequestError,
  ConflictError,
  RevisionConflictError,
  NotFoundError,
  executeOpsBatch,
  executeUndo,
  type ChangelogEntry,
  type ChangelogPublicEntry,
} from './ops-engine';
import { SLUG_REGEX } from './schemas';

export interface ExtendedProjectStore extends ProjectStore {
  log(slug: string, limit?: number): Promise<ChangelogPublicEntry[]>;
  getAsks(slug: string): Promise<import('../src/shared/contract').Ask[]>;
  getVersioned(slug: string): Promise<{ doc: ProjectDoc; signature: string }>;
  remove(slug: string): Promise<void>;
  invalidateRoot(): void;
  setHandlers(handlers: ReadonlyMap<string, OpHandler<any>>): void;
}

export function assertValidSlug(slug: string): void {
  if (!SLUG_REGEX.test(slug)) {
    throw new BadRequestError(
      'invalid_slug',
      `Invalid project slug "${slug}": must match ^[a-z0-9][a-z0-9-]{0,63}$.`,
    );
  }
}

export function createProjectStore(opts: {
  config: StudioConfig;
  events: InternalEventBus;
  services: Services;
  handlers?: ReadonlyMap<string, OpHandler<any>>;
}): ExtendedProjectStore {
  const { config, events, services } = opts;
  let handlers: ReadonlyMap<string, OpHandler<any>> = opts.handlers ?? new Map();
  const locks = new Map<string, Promise<unknown>>();
  const docCache = new LRUCache<string, { signature: string; doc: ProjectDoc }>({ max: 128 });
  const metadataCache = new Map<string, { signature: string; slug: string; title: string; revision: number }>();
  let rootGeneration = 0;
  const signature = (info: { ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
    `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  const remember = (slug: string, key: string, doc: ProjectDoc, gen = rootGeneration) => {
    const entry = { signature: key, doc };
    if (gen === rootGeneration) {
      docCache.set(slug, entry);
      metadataCache.set(slug, { signature: key, slug: doc.slug, title: doc.title, revision: doc.revision });
    }
    return entry;
  };
  async function rememberWritten(slug: string, doc: ProjectDoc, gen = rootGeneration): Promise<void> {
    if (gen !== rootGeneration) return;
    remember(slug, signature(await fs.stat(docPath(slug), { bigint: true })), doc, gen);
  }


  function withProjectLock<T>(slug: string, fn: () => Promise<T>): Promise<T> {
    const prev = locks.get(slug) ?? Promise.resolve();
    const run = prev
      .catch(() => {})
      .then(() => withProjectFileLock(dir(slug), fn, { slug }));
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    locks.set(slug, tail);
    tail.finally(() => {
      if (locks.get(slug) === tail) {
        locks.delete(slug);
      }
    });
    return run;
  }

  function dir(slug: string): string {
    assertValidSlug(slug);
    return path.join(config.projectsRoot, slug);
  }

  function docPath(slug: string): string {
    return path.join(dir(slug), 'head.json');
  }


  async function readDocVersioned(slug: string): Promise<{ doc: ProjectDoc; signature: string }> {
    const gen = rootGeneration;
    const projectDir = dir(slug);
    const filePath = path.join(projectDir, 'head.json');
    try {
      const current = signature(await fs.stat(filePath, { bigint: true }));
      const cached = gen === rootGeneration ? docCache.get(slug) : undefined;
      if (cached?.signature === current) {
        return remember(slug, current, cached.doc, gen);
      }
      const { doc } = await readProjectDocument(projectDir);
      const currentHead = signature(await fs.stat(filePath, { bigint: true }));
      if (currentHead !== current) return readDocVersioned(slug);
      const { asks: _legacyAsks, ...project } = doc as ProjectDoc & { asks?: unknown };
      project.samples = project.samples.map(({ analysisId: _legacyAnalysis, ...sample }: ProjectDoc['samples'][number] & { analysisId?: unknown }) => sample);
      return remember(slug, currentHead, project as ProjectDoc, gen);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' && !(await projectExists(projectDir))) {
        if (gen === rootGeneration) {
          docCache.delete(slug);
          metadataCache.delete(slug);
        }
        throw new NotFoundError('project_not_found', `Project "${slug}" was not found.`);
      }
      throw err;
    }
  }


  async function readDoc(slug: string): Promise<ProjectDoc> {
    return (await readDocVersioned(slug)).doc;
  }

  return {
    setHandlers(nextHandlers: ReadonlyMap<string, OpHandler<any>>) {
      handlers = nextHandlers;
    },

    invalidateRoot() {
      rootGeneration += 1;
      docCache.clear();
      metadataCache.clear();
    },

    dir,

    async list() {
      const gen = rootGeneration;
      const root = config.projectsRoot;
      let entries;
      try {
        entries = await fs.readdir(root, { withFileTypes: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw err;
      }
      const directories = entries.filter((entry) => entry.isDirectory() && SLUG_REGEX.test(entry.name));
      const existing = new Set(directories.map((entry) => entry.name));
      if (gen === rootGeneration) {
        for (const slug of metadataCache.keys()) if (!existing.has(slug)) { metadataCache.delete(slug); docCache.delete(slug); }
      }
      const projects = (await Promise.all(directories.map(async (entry) => {
        try {
          const projectDir = path.join(root, entry.name);
          const info = await fs.stat(path.join(projectDir, 'head.json'), { bigint: true });
          const key = signature(info);
          const located = { updatedAt: Number(info.mtimeMs), dir: path.resolve(projectDir) };
          const metadata = gen === rootGeneration ? metadataCache.get(entry.name) : undefined;
          if (metadata?.signature === key) return { slug: metadata.slug, title: metadata.title, revision: metadata.revision, ...located };
          const doc = await readDoc(entry.name);
          return { slug: doc.slug, title: doc.title, revision: doc.revision, ...located };
        } catch { return null; }
      }))).filter((project): project is Required<ProjectListItem> => project !== null);
      projects.sort((a, b) => a.slug.localeCompare(b.slug));
      return projects;
    },

    async create(slug: string, title?: string): Promise<ProjectDoc> {
      assertValidSlug(slug);
      return withProjectLock(slug, async () => {
        const filePath = docPath(slug);
        try {
          await fs.access(filePath);
          throw new ConflictError('project_exists', `Project "${slug}" already exists.`);
        } catch (err) {
          if (err instanceof ConflictError || (err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }

        const doc: ProjectDoc = {
          schema: 'aus.project/1',
          slug,
          title: title?.trim() || slug,
          revision: 0,
          sampleRate: config.sampleRate,
          tempo: { bpm: 120, sig: [4, 4] },
          bars: 16,
          nextId: {},
          samples: [],
          instruments: [],
          patterns: [],
          sections: [],
          lanes: [],
          clips: [],
        };

        await atomicWriteFile(path.join(dir(slug), 'asks.json'), JSON.stringify({ nextId: 0, asks: [] }) + '\n');
        await initializeProjectTransaction(dir(slug), doc);
        await rememberWritten(slug, doc);
        events.emit({ type: 'project_created', project: slug, title: doc.title, revision: doc.revision });
        return structuredClone(doc);
      });
    },

    async get(slug: string): Promise<ProjectDoc> {
      assertValidSlug(slug);
      return structuredClone(await readDoc(slug));
    },

    async getVersioned(slug: string): Promise<{ doc: ProjectDoc; signature: string }> {
      assertValidSlug(slug);
      const entry = await readDocVersioned(slug);
      return { doc: structuredClone(entry.doc), signature: entry.signature };
    },

    async getAsks(slug: string) {
      assertValidSlug(slug);
      await readDoc(slug);
      try {
        const raw = await fs.readFile(path.join(dir(slug), 'asks.json'), 'utf8');
        return askFileSchema.parse(JSON.parse(raw)).asks;
      } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
    },

    async applyOps(slug: string, req: OpsRequest): Promise<OpsResult> {
      assertValidSlug(slug);
      return withProjectLock(slug, async () => {
        if (!(await projectExists(dir(slug)))) throw new NotFoundError('project_not_found', `Project "${slug}" was not found.`);
        await recoverProjectTransaction(dir(slug));
        const current = await readDoc(slug);
        const questionOps = req.ops.filter(op => op.op.startsWith('ask.'));
        if (questionOps.length) {
          if (questionOps.length !== req.ops.length) throw new BadRequestError('mixed_ops', 'Question and music operations must be separate.');
          const askPath = path.join(dir(slug), 'asks.json');
          let state;
          try { state = askFileSchema.parse(JSON.parse(await fs.readFile(askPath, 'utf8'))); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; state = { nextId: current.nextId.ask ?? 0, asks: [] }; }
          const batch = applyAskBatch(state, req, current.revision);
          if (!req.dryRun) {
            await atomicWriteFile(askPath, `${JSON.stringify(batch.file, null, 2)}\n`);
            for (const id of batch.result.diff.added) events.emit({ type: 'ask_created', project: slug, askId: id });
            events.emit({ type: 'asks_changed', project: slug });
          }
          return batch.result;
        }
        if (current.revision !== req.expectedRevision) throw new RevisionConflictError(current.revision);
        const prepared = await services['library.prepareOps']?.(current, req);
        const batch = executeOpsBatch(current, req, handlers, services, prepared);
        if (batch.changed && batch.entry) {
          await commitProjectTransaction(dir(slug), batch.nextDoc, batch.entry, config.undoRetention ?? 200);
          await rememberWritten(slug, batch.nextDoc);
          events.emit({
            type: 'ops_applied',
            project: slug,
            revision: batch.result.revision,
            entryId: batch.entry.entryId,
            actor: req.actor,
            diff: batch.result.diff,
            patches: batch.entry.patches,
            title: batch.nextDoc.title,
            summary: batch.entry.summary,
          });
        }
        return batch.result;
      });
    },

    async undo(slug: string, entryId: string, expectedRevision: number, actor: Actor): Promise<OpsResult> {
      assertValidSlug(slug);
      return withProjectLock(slug, async () => {
        if (!(await projectExists(dir(slug)))) throw new NotFoundError('project_not_found', `Project "${slug}" was not found.`);
        await recoverProjectTransaction(dir(slug));
        const current = await readDoc(slug);
        if (current.revision !== expectedRevision) throw new RevisionConflictError(current.revision);
        const retention = config.undoRetention ?? 200;
        const records = await readHistory(dir(slug), retention);
        const target = records.find((entry) => entry.entryId === entryId);
        if (!target) throw new NotFoundError('undo_expired', `Undo entry "${entryId}" is outside the retained history.`);
        const undo = await readUndo(dir(slug), target.revision, retention);
        if (!undo || undo.entryId !== target.entryId) throw new NotFoundError('undo_expired', `Undo payload for "${entryId}" is unavailable.`);
        const changelog: ChangelogEntry[] = records.map((entry) => ({
          ...entry, ops: [], patches: [], inversePatches: [], undoSteps: entry.entryId === entryId ? undo.undoSteps : [],
        }));
        const batch = executeUndo(current, changelog, entryId, expectedRevision, actor);
        if (batch.changed && batch.entry) {
          await commitProjectTransaction(dir(slug), batch.nextDoc, batch.entry, config.undoRetention ?? 200);
          await rememberWritten(slug, batch.nextDoc);
          events.emit({
            type: 'ops_applied',
            project: slug,
            revision: batch.result.revision,
            entryId: batch.entry.entryId,
            actor,
            diff: batch.result.diff,
            patches: batch.entry.patches,
            title: batch.nextDoc.title,
            summary: batch.entry.summary,
          });
        }
        return batch.result;
      });
    },

    async snapshot(slug: string, revision: number): Promise<ProjectDoc> {
      assertValidSlug(slug);
      if (!Number.isInteger(revision) || revision < 0) {
        throw new BadRequestError('invalid_revision', `Invalid revision "${revision}".`);
      }
      const snapPath = path.join(dir(slug), 'revisions', `${revision}.json`);
      try {
        const raw = await fs.readFile(snapPath, 'utf8');
        return JSON.parse(raw) as ProjectDoc;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new NotFoundError(
            'snapshot_missing',
            `Saved snapshot for project "${slug}" at revision ${revision} was not found.`,
          );
        }
        throw err;
      }
    },

    async log(slug: string, limit = 20): Promise<ChangelogPublicEntry[]> {
      assertValidSlug(slug);
      const doc = await readDoc(slug);
      const safeLimit = Math.max(1, Math.min(500, Math.floor(limit || 20)));
      const head = await readProjectHead(dir(slug));
      const entries = await readHistory(dir(slug), head.historyIndexLen / 24);
      return entries
        .filter(isMusicRevision)
        .reverse()
        .slice(0, safeLimit)
        .map(({ entryId, revision, actor, summary, at, diff, kinds, touchedIds }) => ({
          entryId,
          revision,
          actor,
          summary: formatLegacyChangeSentence(doc, summary, diff ?? { added: [], updated: [], removed: [] }, touchedIds),
          at,
          kinds,
          ...(diff ? { changedIds: [...(diff.added ?? []), ...(diff.updated ?? [])] } : {}),
        }));
    },

    async remove(slug: string): Promise<void> {
      assertValidSlug(slug);
      let removedDir = '';
      return withProjectLock(slug, async () => {
        removedDir = dir(slug);
        await readDoc(slug);
        const pins = await readPins(config.renderRoot, slug);
        if (pins.pins.length || (await readActiveRenderRevisionsLocked(removedDir)).length || await hasLiveLaneStagesLocked(removedDir)) {
          throw new ConflictError('project_in_use', 'Project has pinned or active renders.');
        }
        docCache.delete(slug);
        metadataCache.delete(slug);
        await fs.rm(path.join(config.renderRoot, slug), { recursive: true, force: true });
        for (const entry of await fs.readdir(removedDir)) {
          if (entry !== '.lock') await fs.rm(path.join(removedDir, entry), { recursive: true, force: true });
        }
      }).then(async () => {
        if (!removedDir) return;
        await fs.rmdir(removedDir).catch((error: NodeJS.ErrnoException) => {
          if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code ?? '')) throw error;
        });
      });
    },
  };
}
