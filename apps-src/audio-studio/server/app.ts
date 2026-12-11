import { etag } from 'etag';
import { runDomiosCli } from '../src/cli/discover.mjs';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { Hono } from 'hono';
import { z } from 'zod';
import type { DomainModule, ServerContext, Services, StudioConfig } from '../src/shared/contract';
import {
  ConfigValidationError,
  DEFAULT_PROJECTS_ROOT,
  defaultConfig,
  loadConfig,
  normalizeProjectsRootInput,
  saveProjectsRootConfig,
  type LoadedConfig,
} from './config';
import { validateWorkspaceHistory } from './changelog';
import { isFresh } from './http-cache';
import { mountDomains } from './domains';
import {
  createEventBus,
  createSseResponse,
  createWorkspaceEventRelay,
  type InternalEventBus,
  type WorkspaceEventRelay,
} from './events';
import { ProjectBusyError } from './lock';
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
  OpInvalidError,
  OwnerReadOnlyError,
  RevisionConflictError,
  UndoConflictError,
  buildApiSchema,
} from './ops-engine';
import { actorSchema, opsRequestSchema, slugSchema, undoRequestSchema } from './schemas';
import { BrowserUnavailableError, captureUiSnapshot } from './snapshot';
import { createProjectStore, type ExtendedProjectStore } from './store';
import { exportCapabilities, resolveBrowser, resolveFfmpeg } from './tools';
import { cleanupWorkspace, pruneStorage, storageReport } from './storage';
import { atomicWriteFile } from './atomic-write';
import { prunePreviewCaches } from '../src/domains/render/core/lane-cache';
import { pruneStaleLaneCaches } from '../src/domains/render/core/lane-buffer-cache';

export const APP_VERSION = '0.1.0';

const createProjectBodySchema = z.object({
  slug: slugSchema,
  title: z.string().max(200).optional(),
});

const snapshotBodySchema = z.object({
  out: z.string().min(1).optional(),
  width: z.number().int().min(320).max(3840).optional(),
  height: z.number().int().min(240).max(2160).optional(),
  project: slugSchema.optional(),
  target: z.string().min(1).optional(),
  theme: z.enum(['light', 'dark', 'emerald']).optional(),
  tab: z.string().min(1).optional(),
  url: z.string().url().optional(),
});

const patchConfigBodySchema = z
  .object({
    projectsRoot: z.union([z.string(), z.null()]),
  })
  .strict();

export interface CreateServerAppOptions {
  instanceId?: string;
  workspaceDir?: string;
  config?: StudioConfig;
  loadedConfig?: LoadedConfig;
  /** Optional launch-time projects folder override that cannot be changed via PATCH /api/config. */
  pinnedProjectsRoot?: string;
  modules?: DomainModule[];
  staticDir?: string;
  getBaseUrl?: () => string | undefined;
}

export interface ServerAppBundle {
  app: Hono;
  ctx: ServerContext;
  store: ExtendedProjectStore;
  events: InternalEventBus;
  eventRelay: WorkspaceEventRelay;
  loadedConfig: LoadedConfig;
  loadedDomains: string[];
  dispose: () => void;
}

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.wav': 'audio/wav',
  '.wasm': 'application/wasm',
};

export async function createServerApp(opts: CreateServerAppOptions = {}): Promise<ServerAppBundle> {
  const instanceId = opts.instanceId ?? randomUUID();
  const loadedConfig: LoadedConfig = opts.loadedConfig
    ? opts.loadedConfig
    : opts.config
      ? {
          config: opts.config,
          configPath: path.join(opts.config.workspaceDir, 'aus.config.json'),
          configExists: false,
          configValid: true,
        }
      : await loadConfig(opts.workspaceDir ?? process.cwd());

  const config = loadedConfig.config ?? defaultConfig(opts.workspaceDir ?? process.cwd());
  const defaultProjectsDir = path.join(config.workspaceDir, 'projects');
  let rawProjectsRoot =
    loadedConfig.rawProjectsRoot ??
    (config.projectsRoot === defaultProjectsDir ? DEFAULT_PROJECTS_ROOT : config.projectsRoot);
  const pinnedProjectsDir = opts.pinnedProjectsRoot?.trim()
    ? path.resolve(config.workspaceDir, opts.pinnedProjectsRoot.trim())
    : null;
  if (pinnedProjectsDir) {
    config.projectsRoot = pinnedProjectsDir;
  }
  const projectsDirPinned = pinnedProjectsDir !== null;
  if (loadedConfig.configValid) {
    await validateWorkspaceHistory(config.projectsRoot);
    await cleanupWorkspace(config);
    await prunePreviewCaches(config.projectsRoot);
    await pruneStaleLaneCaches(config.projectsRoot);
  }
  const events = createEventBus();
  const eventRelay = createWorkspaceEventRelay({ config, events });
  const services: Services = {};
  const store = createProjectStore({ config, events, services });
  const ctx: ServerContext = { config, store, events, services };

  const app = new Hono();
  const api = new Hono();

  api.onError((err, c) => {
    if (err instanceof RevisionConflictError) {
      return c.json({ error: err.code, currentRevision: err.currentRevision }, 409);
    }
    if (err instanceof OwnerReadOnlyError) {
      return c.json({ error: err.code, op: err.op }, 403);
    }
    if (err instanceof OpInvalidError) {
      return c.json({ error: err.code, refusals: err.refusals }, 400);
    }
    if (err instanceof UndoConflictError) {
      return c.json({ error: err.code, message: err.message, ids: err.ids }, 409);
    }
    if (err instanceof NotFoundError) {
      return c.json({ error: err.code, message: err.message }, 404);
    }
    if (err instanceof ConflictError) {
      return c.json({ error: err.code, message: err.message }, 409);
    }
    if (err instanceof BadRequestError) {
      return c.json({ error: err.code, message: err.message }, 400);
    }
    if (err instanceof BrowserUnavailableError) {
      return c.json({ error: err.code, message: err.message }, 503);
    }
    if (err instanceof ProjectBusyError) {
      return c.json({ error: err.code, message: err.message }, 503);
    }
    return c.json({ error: 'internal_error', message: (err as Error).message || 'Internal server error.' }, 500);
  });

  // Mount domain modules first on the /api sub-app (CONTRACT §13.1).
  const { handlers, loadedIds } = await mountDomains(api, ctx, opts.modules);
  store.setHandlers(handlers);

  api.get('/health', async (c) => {
    const [ffmpeg, browser, exports] = await Promise.all([resolveFfmpeg(config), resolveBrowser(config), exportCapabilities(config)]);
    return c.json({
      ok: true,
      instanceId,
      version: APP_VERSION,
      workspaceDir: config.workspaceDir,
      hostDataDir: process.env.DOMIOS_APP_DATA_DIR ?? null,
      configValid: loadedConfig.configValid,
      configError: loadedConfig.configError ?? null,
      domains: loadedIds,
      tools: {
        ffmpeg: ffmpeg ? { available: true, path: ffmpeg } : { available: false, path: null },
        browser: browser ? { available: true, path: browser } : { available: false, path: null },
      },
      exportCapabilities: exports,
    });
  });

  const configResponse = () => ({
    ok: true as const,
    configPath: loadedConfig.configPath,
    workspaceDir: config.workspaceDir,
    projectsRoot: rawProjectsRoot,
    projectsDir: config.projectsRoot,
    projectsDirPinned,
  });

  api.get('/config', (c) => c.json(configResponse()));

  let configWriteQueue: Promise<unknown> = Promise.resolve();
  api.patch('/config', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      throw new BadRequestError('invalid_json', 'Request body must be valid JSON.');
    }
    const parsed = patchConfigBodySchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestError(
        'invalid_request',
        parsed.error.issues[0]?.message ?? 'Invalid configuration update.',
      );
    }
    let normalizedRoot: string;
    try {
      normalizedRoot = normalizeProjectsRootInput(parsed.data.projectsRoot);
    } catch (err) {
      if (err instanceof ConfigValidationError) throw new BadRequestError(err.code, err.message);
      throw err;
    }

    const applyUpdate = async () => {
      if (!loadedConfig.configValid) {
        throw new BadRequestError(
          'invalid_config',
          loadedConfig.configError ?? 'Cannot update an invalid workspace configuration.',
        );
      }
      if (projectsDirPinned) {
        return configResponse();
      }
      try {
        await saveProjectsRootConfig(loadedConfig.configPath, normalizedRoot);
      } catch (err) {
        if (err instanceof ConfigValidationError) throw new BadRequestError(err.code, err.message);
        throw err;
      }
      rawProjectsRoot = normalizedRoot;
      loadedConfig.rawProjectsRoot = normalizedRoot;
      loadedConfig.configExists = true;
      config.projectsRoot = path.resolve(config.workspaceDir, normalizedRoot);
      store.invalidateRoot();
      eventRelay.resetProjectsRoot();
      return configResponse();
    };

    const next = configWriteQueue.then(applyUpdate, applyUpdate);
    configWriteQueue = next.catch(() => {});
    return c.json(await next);
  });

  api.get('/storage', async (c) => c.json(await storageReport(config)));
  api.post('/storage/prune', async (c) => {
    if (!loadedConfig.configValid) throw new BadRequestError('invalid_config', 'Cannot prune with an invalid workspace configuration.');
    const body = await c.req.json().catch(() => ({}));
    if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') throw new BadRequestError('invalid_request', 'dryRun must be a boolean');
    return c.json(await pruneStorage(config, body.dryRun === true));
  });

  api.get('/schema', (c) => {
    return c.json(buildApiSchema(handlers));
  });

  const uiStatePath = path.join(config.workspaceDir, 'ui-state.json');
  api.get('/ui-state', async (c) => {
    try {
      const state: unknown = JSON.parse(await fs.readFile(uiStatePath, 'utf8'));
      const parsed = z.object({ lastProject: slugSchema.nullable() }).safeParse(state);
      return c.json({ lastProject: parsed.success ? parsed.data.lastProject : null });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT' || err instanceof SyntaxError) return c.json({ lastProject: null });
      throw err;
    }
  });
  api.put('/ui-state', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    const parsed = z.object({ lastProject: slugSchema.nullable() }).strict().safeParse(body);
    if (!parsed.success) throw new BadRequestError('invalid_request', 'Invalid last project.');
    if (parsed.data.lastProject && !(await store.list()).some((project) => project.slug === parsed.data.lastProject)) {
      throw new NotFoundError('not_found', 'Project not found.');
    }
    await atomicWriteFile(uiStatePath, JSON.stringify(parsed.data));
    return c.json(parsed.data);
  });

  api.get('/projects', async (c) => {
    const projects = await store.list();
    const tag = etag(JSON.stringify(projects));
    if (isFresh(c.req.raw, tag)) return c.body(null, 304, { ETag: tag });
    return c.json({ projects }, 200, { ETag: tag });
  });

  api.post('/projects', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      throw new BadRequestError('invalid_json', 'Request body must be valid JSON.');
    }
    const parsed = createProjectBodySchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestError('invalid_slug', parsed.error.issues[0]?.message ?? 'Invalid project parameters.');
    }
    const doc = await store.create(parsed.data.slug, parsed.data.title);
    return c.json(doc, 201);
  });

  // Discover the running app through Domios; absence or an older Video Studio is non-fatal.
  api.get('/projects/:slug/video-links', async (c) => {
    const parsedSlug = slugSchema.safeParse(c.req.param('slug'));
    if (!parsedSlug.success) return c.json({ ok: true, links: [] });
    try {
      const { stdout } = await runDomiosCli(['app', 'list', '--json'], { timeoutMs: 3000 });
      const active: unknown = JSON.parse(stdout)?.result?.active;
      if (!Array.isArray(active)) return c.json({ ok: true, links: [] });
      const video = active.find((item) => item?.slug === 'video-studio' && item.backend_runtime?.status === 'running' && Number.isInteger(item.backend_runtime.port) && item.backend_runtime.port > 0 && item.backend_runtime.port <= 65535);
      if (!video) return c.json({ ok: true, links: [] });
      const url = new URL(`http://127.0.0.1:${video.backend_runtime.port}/api/app-links`);
      url.search = new URLSearchParams({ app: 'audio-studio', project: parsedSlug.data }).toString();
      const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (!response.ok) return c.json({ ok: true, links: [] });
      const body = await response.json() as { links?: unknown };
      const links = Array.isArray(body.links) ? body.links.filter((link) =>
        link && link.app === 'audio-studio' && link.project === parsedSlug.data &&
        typeof link.videoProjectSlug === 'string' && typeof link.videoProjectTitle === 'string' &&
        typeof link.revision === 'number',
      ).map(({ videoProjectSlug, videoProjectTitle, revision }) => ({ videoProjectSlug, videoProjectTitle, revision })) : [];
      return c.json({ ok: true, links });
    } catch { return c.json({ ok: true, links: [] }); }
  });

  api.get('/projects/:slug', async (c) => {
    const { doc, signature } = await store.getVersioned(c.req.param('slug'));
    const tag = etag(`${store.dir(doc.slug)}:${doc.revision}:${signature}`, { weak: true });
    if (isFresh(c.req.raw, tag)) return c.body(null, 304, { ETag: tag });
    return c.json(doc, 200, { ETag: tag });
  });

  api.delete('/projects/:slug', async (c) => {
    const slug = c.req.param('slug');
    await store.remove(slug);
    return c.json({ deleted: slug });
  });

  api.post('/projects/:slug/ops', async (c) => {
    const slug = c.req.param('slug');
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      throw new BadRequestError('invalid_json', 'Request body must be valid JSON.');
    }

    if (body && typeof body === 'object' && body.expectedRevision === undefined) {
      const ifMatch = c.req.header('if-match');
      if (ifMatch) {
        const cleaned = ifMatch.replace(/^"|"$/g, '');
        const rev = Number(cleaned);
        if (Number.isInteger(rev) && rev >= 0) {
          body = { ...body, expectedRevision: rev };
        }
      }
    }

    const parsed = opsRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestError(
        'invalid_request',
        parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
      );
    }

    const result = await store.applyOps(slug, parsed.data);
    return c.json(result, 200);
  });

  api.post('/projects/:slug/ops/:entryId/undo', async (c) => {
    const slug = c.req.param('slug');
    const entryId = c.req.param('entryId');
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      throw new BadRequestError('invalid_json', 'Request body must be valid JSON.');
    }
    const parsed = undoRequestSchema.safeParse({
      ...body,
      actor: body.actor ?? { kind: 'agent' },
    });
    if (!parsed.success) {
      const actorCheck = actorSchema.safeParse(body.actor);
      throw new BadRequestError(
        'invalid_request',
        parsed.error.issues[0]?.message ?? (actorCheck.success ? 'Invalid undo request.' : 'Invalid actor.'),
      );
    }
    const result = await store.undo(slug, entryId, parsed.data.expectedRevision, parsed.data.actor);
    return c.json(result, 200);
  });

  api.get('/projects/:slug/log', async (c) => {
    const slug = c.req.param('slug');
    const limitParam = c.req.query('limit');
    const limit = limitParam ? Number(limitParam) : 20;
    const entries = await store.log(slug, Number.isFinite(limit) ? limit : 20);
    return c.json({ entries });
  });

  api.get('/projects/:slug/snapshots/:revision', async (c) => {
    const slug = c.req.param('slug');
    const rev = Number(c.req.param('revision'));
    const doc = await store.snapshot(slug, rev);
    return c.json(doc);
  });

  api.get('/events', (c) => {
    const project = c.req.query('project') || undefined;
    return createSseResponse(
      events,
      project,
      15_000,
      project ? () => eventRelay.retain(project) : undefined,
    );
  });

  // Embed status needs local render events without an idle heartbeat or filesystem watcher.
  api.get('/render-events', (c) => createSseResponse(events, c.req.query('project') || undefined, 0));

  api.post('/snapshot', async (c) => {
    let body: unknown = {};
    try {
      const text = await c.req.text();
      body = text.trim() ? JSON.parse(text) : {};
    } catch {
      throw new BadRequestError('invalid_json', 'Snapshot request body must be valid JSON.');
    }
    const parsed = snapshotBodySchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestError('invalid_request', parsed.error.issues[0]?.message ?? 'Invalid snapshot options.');
    }

    const base = parsed.data.url ?? opts.getBaseUrl?.() ?? new URL(c.req.url).origin;
    const urlObj = new URL(base);
    if (!parsed.data.url) {
      urlObj.pathname = '/';
      if (parsed.data.project) urlObj.searchParams.set('project', parsed.data.project);
      if (parsed.data.target) urlObj.searchParams.set('target', parsed.data.target);
      if (parsed.data.theme) urlObj.searchParams.set('theme', parsed.data.theme);
      if (parsed.data.tab) urlObj.searchParams.set('tab', parsed.data.tab);
    }

    const result = await captureUiSnapshot({
      config,
      targetUrl: urlObj.toString(),
      width: parsed.data.width,
      height: parsed.data.height,
      theme: parsed.data.theme,
      outPath: parsed.data.out,
    });

    if (c.req.header('accept')?.includes('image/png') && !parsed.data.out) {
      return new Response(new Uint8Array(result.png), {
        status: 200,
        headers: {
          'Content-Type': 'image/png',
          'X-Snapshot-Sha256': result.sha256,
        },
      });
    }

    return c.json({
      ok: true,
      path: result.path ?? null,
      width: result.width,
      height: result.height,
      sha256: result.sha256,
      bytes: result.png.byteLength,
    });
  });

  api.notFound((c) => {
    return c.json({ error: 'not_found', message: `Route ${c.req.method} ${c.req.path} was not found.` }, 404);
  });

  app.route('/api', api);

  // Optional static file serving for standalone runs and UI snapshots.
  if (opts.staticDir) {
    const absStatic = path.resolve(opts.staticDir);
    app.get('*', async (c) => {
      const reqPath = c.req.path === '/' ? '/index.html' : c.req.path;
      const rel = reqPath.replace(/^\/+/, '');
      const full = path.resolve(absStatic, rel);
      if (!full.startsWith(absStatic)) {
        return c.text('Forbidden', 403);
      }
      try {
        const stat = await fs.stat(full);
        if (stat.isFile()) {
          const data = await fs.readFile(full);
          const ext = path.extname(full).toLowerCase();
          return new Response(data, {
            status: 200,
            headers: {
              'Content-Type': MIME_BY_EXT[ext] ?? 'application/octet-stream',
              'Cache-Control': 'no-store',
            },
          });
        }
      } catch {
        // Fall through to SPA index.html
      }
      try {
        const indexData = await fs.readFile(path.join(absStatic, 'index.html'));
        const embedRoute = /\/embed\/[a-z0-9][a-z0-9_-]*\/?$/i.test(c.req.path);
        const html = embedRoute
          ? indexData.toString('utf8').replace('<head>', `<head><base href="${c.req.path.endsWith('/') ? '../../' : '../'}">`)
          : indexData;
        return new Response(html, {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
        });
      } catch {
        return c.text('Not found', 404);
      }
    });
  }

  return {
    app,
    ctx,
    store,
    events,
    eventRelay,
    loadedConfig,
    loadedDomains: loadedIds,
    dispose: () => {
      eventRelay.dispose();
    },
  };
}
