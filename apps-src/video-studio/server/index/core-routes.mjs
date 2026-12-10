import { ActorSchema, ContainerTagsSchema, HttpError, assertValidSlug } from '../projects.mjs';
import { applyOpsBatch, buildSchemaBundle, formatPlainEnglishChangeSummary, undoOpsEntry } from '../ops.mjs';
import { detectFfmpegTools } from '../media.mjs';
import { discoverBrowser } from '../capture.mjs';
import { relinkProjectAudioClips } from '../audio-link.mjs';
import { applyTimelineFormat, printAffectedLaneRows, printTimelineFormat, showElement } from '../timeline-format.mjs';
import { readJsonBody } from './helpers.mjs';

export function registerCoreRoutes({ app, workspaceDir, appId, projectStore, configStore, engineRegistry, sseHub, exportManager, extractActorFromHeaders }) {
  // --------------------------------------------------------------------------
  // Health, Machine-Readable Schema & Live SSE
  // --------------------------------------------------------------------------

  app.get('/api/health', async (c) => {
    const [{ ffmpeg, ffprobe }, browser] = await Promise.all([
      detectFfmpegTools(),
      discoverBrowser(),
    ]);
    return c.json({
      ok: true,
      appId,
      workspace: workspaceDir,
      nodeVersion: process.version,
      ffmpeg,
      ffmpegVersion: ffmpeg.version,
      ffprobe,
      browser,
      activeExportJobs: exportManager.activeJobCount,
    });
  });

  app.get('/api/schema', (c) => {
    return c.json(buildSchemaBundle());
  });

  // --------------------------------------------------------------------------
  // Studio Config (studio.config.json) & Engine Adapter Manifests
  // --------------------------------------------------------------------------

  // The projects folder in use, and whether a launch flag pinned it (then Settings cannot move it).
  const projectsFolder = async () => ({
    projectsDir: await projectStore.currentProjectsDir(),
    projectsDirPinned: !projectStore.resolveProjectsDir,
  });

  app.get('/api/config', async (c) => {
    const config = await configStore.getConfig();
    return c.json({ ok: true, config, configPath: configStore.configPath, ...(await projectsFolder()) });
  });

  app.patch('/api/config', async (c) => {
    const body = await readJsonBody(c);
    const config = await configStore.patchConfig(body);
    projectStore.invalidateRoot();
    return c.json({ ok: true, config, configPath: configStore.configPath, ...(await projectsFolder()) });
  });

  app.post('/api/config/nodes/:id/test', async (c) => {
    const nodeId = c.req.param('id');
    const result = await configStore.testRenderNode(nodeId);
    return c.json(result);
  });

  app.get('/api/engines', async (c) => {
    const engines = await engineRegistry.listEngines();
    return c.json({ ok: true, engines });
  });

  app.post('/api/engines/validate', async (c) => {
    const body = await readJsonBody(c);
    const result = engineRegistry.validateManifest(body);
    return c.json({ ok: true, valid: result.valid, errors: result.errors });
  });

  app.get('/api/engines/:id', async (c) => {
    const engineId = c.req.param('id');
    const engine = await engineRegistry.getEngine(engineId);
    return c.json({ ok: true, engine });
  });

  app.post('/api/engines', async (c) => {
    const body = await readJsonBody(c);
    const engine = await engineRegistry.registerEngine(body);
    return c.json({ ok: true, engine }, 201);
  });

  app.get('/api/engines/:id/recipes', async (c) => {
    const engineId = c.req.param('id');
    const recipes = await engineRegistry.listRecipes(engineId);
    return c.json({ ok: true, engineId, recipes });
  });

  app.post('/api/engines/:id/recipes', async (c) => {
    const engineId = c.req.param('id');
    const body = await readJsonBody(c);
    const { recipe, manifest } = await engineRegistry.upsertRecipe(engineId, body);
    return c.json({ ok: true, engineId, recipe, engine: manifest }, 201);
  });

  app.get('/api/events', (c) => {
    const scope = c.req.query('scope') === 'summary' ? 'summary' : 'all';
    const encoder = new TextEncoder();
    let unsubscribe = null;

    const stream = new ReadableStream({
      start(controller) {
        let closed = false;
        const closeController = () => {
          if (closed) return;
          closed = true;
          try {
            controller.close();
          } catch {
            // already closed
          }
        };

        const sendChunk = (chunk) => {
          if (closed) return;
          controller.enqueue(encoder.encode(chunk));
        };

        unsubscribe = sseHub.subscribe(sendChunk, closeController, { scope });

        if (scope === 'summary') {
          void projectStore
            .listProjects()
            .then((projects) => {
              if (!closed) {
                sendChunk(`data: ${JSON.stringify({ type: 'project_summary', projects })}\n\n`);
              }
            })
            .catch(() => {});
        }

        const reqSignal = c.req.raw?.signal;
        if (reqSignal) {
          reqSignal.addEventListener(
            'abort',
            () => {
              unsubscribe?.();
            },
            { once: true },
          );
        }
      },
      cancel() {
        unsubscribe?.();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    });
  });

  // --------------------------------------------------------------------------
  // Portable Project CRUD, Duplicate, Rename, Lease & Manifest
  // --------------------------------------------------------------------------

  app.get('/api/projects', async (c) => {
    const projects = await projectStore.listProjects();
    return c.json({ projects });
  });

  app.get('/api/app-links', async (c) => {
    const appFilter = String(c.req.query('app') || '').trim().toLowerCase();
    const projectFilter = String(c.req.query('project') || '').trim();
    const summaries = await projectStore.listProjects();
    const links = [];

    for (const summary of summaries) {
      const slug = summary?.slug;
      if (!slug || slug.startsWith('stress-')) continue;
      let proj;
      try {
        proj = await projectStore.getProject(slug);
      } catch {
        continue;
      }
      const clips = proj?.timeline?.clips || [];
      for (const clip of clips) {
        const link = clip?.appLink;
        if (!link || !link.app || !link.project) continue;
        if (appFilter && String(link.app).toLowerCase() !== appFilter) continue;
        if (projectFilter && String(link.project) !== projectFilter) continue;
        links.push({
          videoProjectSlug: proj.metadata.slug,
          videoProjectTitle: proj.metadata.title,
          clipId: clip.id,
          clipName: clip.name,
          app: link.app,
          project: link.project,
          target: link.target || 'mix',
          revision: link.revision ?? null,
          follow: Boolean(link.follow),
          title: link.title || clip.name || link.project,
        });
      }
    }

    return c.json({ ok: true, links });
  });

  app.post('/api/projects', async (c) => {
    const body = await readJsonBody(c);
    const project = await projectStore.createProject(body);
    sseHub.broadcast({
      type: 'project_saved',
      projectSlug: project.metadata.slug,
      revision: project.metadata.revision,
      updatedAt: project.metadata.updatedAt,
    });
    return c.json({ ok: true, slug: project.metadata.slug, project }, 201);
  });

  app.get('/api/projects/:slug', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const relinkParam = c.req.query('relink');
    const skipRelink = relinkParam === '0' || relinkParam === 'false';
    if (!skipRelink) {
      const refreshed = await relinkProjectAudioClips({
        projectStore,
        sseHub,
        configStore,
        slug,
        actor: extractActorFromHeaders(c, 'agent'),
        bestEffort: true,
      });
      return c.json(refreshed.project);
    }
    const project = await projectStore.getProject(slug);
    return c.json(project);
  });

  app.post('/api/projects/:slug/audio/relink', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    let body = {};
    const contentLength = c.req.header('content-length');
    const contentType = c.req.header('content-type') || '';
    if (contentType.includes('application/json') && contentLength !== '0') {
      const text = await c.req.text();
      if (text.trim().length > 0) {
        try {
          body = JSON.parse(text);
        } catch {
          throw new HttpError(400, 'Malformed JSON request body', 'invalid_json');
        }
      }
    }
    const clipId =
      body && typeof body === 'object' && typeof body.clipId === 'string' && body.clipId.trim()
        ? body.clipId.trim()
        : undefined;
    const result = await relinkProjectAudioClips({
      projectStore,
      sseHub,
      configStore,
      slug,
      clipId,
      actor: extractActorFromHeaders(c, 'agent'),
      bestEffort: false,
    });
    return c.json(result);
  });

  app.put('/api/projects/:slug', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const body = await readJsonBody(c);
    const rawProject = body && typeof body === 'object' && 'project' in body ? body.project : body;
    const expectedRevision =
      body && typeof body === 'object' && typeof body.expectedRevision === 'number'
        ? body.expectedRevision
        : undefined;

    const saved = await projectStore.saveProject(slug, rawProject, { expectedRevision });
    sseHub.broadcast({
      type: 'project_saved',
      projectSlug: slug,
      revision: saved.metadata.revision,
      updatedAt: saved.metadata.updatedAt,
    });
    return c.json({
      ok: true,
      revision: saved.metadata.revision,
      updatedAt: saved.metadata.updatedAt,
      project: saved,
    });
  });

  app.delete('/api/projects/:slug', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    if (exportManager.hasActiveJobForProject(slug)) {
      throw new HttpError(409, `Cannot delete project '${slug}' while an export job is active`, 'export_in_progress');
    }
    const result = await projectStore.deleteProject(slug);
    return c.json(result);
  });

  app.post('/api/projects/:slug/duplicate', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const body = await readJsonBody(c);
    const newSlug = body?.newSlug || body?.slug;
    if (!newSlug) {
      throw new HttpError(400, 'duplicate requires newSlug', 'validation_error');
    }
    const project = await projectStore.duplicateProject(slug, {
      newSlug,
      title: body?.title,
    });
    sseHub.broadcast({
      type: 'project_saved',
      projectSlug: project.metadata.slug,
      revision: project.metadata.revision,
      updatedAt: project.metadata.updatedAt,
    });
    return c.json({ ok: true, slug: project.metadata.slug, project }, 201);
  });

  app.patch('/api/projects/:slug/rename', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const body = await readJsonBody(c);
    if (!body?.title && !body?.newSlug) {
      throw new HttpError(400, 'rename requires title or newSlug', 'validation_error');
    }
    const project = await projectStore.renameProject(slug, {
      title: body.title,
      newSlug: body.newSlug,
    });
    sseHub.broadcast({
      type: 'project_saved',
      projectSlug: project.metadata.slug,
      revision: project.metadata.revision,
      updatedAt: project.metadata.updatedAt,
    });
    return c.json({ ok: true, slug: project.metadata.slug, project });
  });

  app.patch('/api/projects/:slug/metadata', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const body = await readJsonBody(c);
    const current = await projectStore.getProject(slug);
    const next = structuredClone(current);

    if (body && typeof body === 'object' && body.containerTags && typeof body.containerTags === 'object') {
      const merged = ContainerTagsSchema.safeParse({
        ...(current.metadata.containerTags || {}),
        ...body.containerTags,
      });
      if (!merged.success) {
        throw new HttpError(400, 'Invalid containerTags', 'validation_error', merged.error.flatten());
      }
      next.metadata.containerTags = merged.data;
    }
    if (typeof body?.description === 'string') {
      next.metadata.description = body.description;
    }

    const saved = await projectStore.saveProject(slug, next);
    sseHub.broadcast({
      type: 'project_saved',
      projectSlug: slug,
      revision: saved.metadata.revision,
      updatedAt: saved.metadata.updatedAt,
    });
    return c.json({ ok: true, project: saved, metadata: saved.metadata });
  });

  app.post('/api/projects/:slug/lease', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const body = await readJsonBody(c);
    const holderParsed = ActorSchema.safeParse(body?.holder || body?.actor || { kind: 'agent' });
    if (!holderParsed.success) {
      throw new HttpError(400, 'Invalid lease holder', 'validation_error', holderParsed.error.flatten());
    }
    const holder = holderParsed.data;
    const ttlSec = Math.max(5, Math.min(3600, Number(body?.ttlSec ?? 120)));
    const force = Boolean(body?.force);

    let lease = null;
    const { project } = await projectStore.mutateProject(slug, (draft) => {
      const nowMs = Date.now();
      const existing = draft.lease;
      if (existing && !force) {
        const expMs = Date.parse(existing.expiresAt);
        const sameHolder =
          existing.holder.kind === holder.kind &&
          (existing.holder.tab || existing.holder.name) === (holder.tab || holder.name);
        if (Number.isFinite(expMs) && expMs > nowMs && !sameHolder) {
          throw new HttpError(
            409,
            `Project '${slug}' is currently leased by ${existing.holder.name || existing.holder.tab || existing.holder.kind}`,
            'lease_conflict',
            { lease: existing },
          );
        }
      }
      lease = {
        holder,
        acquiredAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + ttlSec * 1000).toISOString(),
      };
      draft.lease = lease;
    });

    sseHub.broadcast({ type: 'lease_updated', projectSlug: slug, lease });
    return c.json({ ok: true, lease, revision: project.metadata.revision });
  });

  app.delete('/api/projects/:slug/lease', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const { project } = await projectStore.mutateProject(slug, (draft) => {
      draft.lease = null;
    });
    sseHub.broadcast({ type: 'lease_updated', projectSlug: slug, lease: null });
    return c.json({ ok: true, lease: null, revision: project.metadata.revision });
  });

  app.get('/api/projects/:slug/manifest', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const project = await projectStore.getProject(slug);
    return c.json(projectStore.buildDeliveryManifest(project));
  });

  // --------------------------------------------------------------------------
  // Timeline Format (@tf 1) Endpoints: GET timeline-text, show, POST apply
  // --------------------------------------------------------------------------

  app.get('/api/projects/:slug/timeline-text', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const project = await projectStore.getProject(slug);
    const cfg = await configStore.getConfig().catch(() => null);

    const tracksParam = c.req.query('tracks');
    if (tracksParam) {
      const trackIds = tracksParam
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const rows = printAffectedLaneRows(project, trackIds);
      const wantJson = c.req.query('json') === '1' || c.req.query('json') === 'true';
      if (wantJson) {
        return c.json({ ok: true, projectSlug: slug, revision: project.metadata.revision, text: rows });
      }
      return c.text(rows, 200, { 'Content-Type': 'text/plain; charset=utf-8' });
    }

    const detail = c.req.query('detail') || undefined;
    const lane = c.req.query('lane') || undefined;
    const fields = c.req.query('fields') || undefined;
    const range = c.req.query('range') || undefined;
    const around = c.req.query('around') || undefined;
    const span = c.req.query('span') || undefined;
    const page = c.req.query('page') || undefined;
    const maxLinesRaw = c.req.query('maxLines');
    const maxCharsRaw = c.req.query('maxChars');
    const expandRaw = c.req.query('expand');
    const expand =
      expandRaw === undefined
        ? undefined
        : expandRaw === '' || expandRaw === '1' || expandRaw === 'true'
          ? true
          : expandRaw;

    const result = printTimelineFormat(project, {
      detail,
      lane,
      fields,
      range,
      around,
      span,
      page,
      ...(maxLinesRaw !== undefined ? { maxLines: Number(maxLinesRaw) } : {}),
      ...(maxCharsRaw !== undefined ? { maxChars: Number(maxCharsRaw) } : {}),
      expand,
      studioConfig: cfg,
    });

    const wantJson = c.req.query('json') === '1' || c.req.query('json') === 'true';
    if (wantJson) {
      return c.json({ ok: true, projectSlug: slug, ...result });
    }
    return c.text(result.text, 200, { 'Content-Type': 'text/plain; charset=utf-8' });
  });

  app.get('/api/projects/:slug/timeline-show/:id', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const elementId = c.req.param('id');
    const project = await projectStore.getProject(slug);
    const fields = c.req.query('fields') || undefined;
    const result = showElement(project, elementId, { fields });
    const wantJson = c.req.query('json') === '1' || c.req.query('json') === 'true';
    if (wantJson) {
      return c.json({ ok: true, projectSlug: slug, ...result });
    }
    return c.text(result.text, 200, { 'Content-Type': 'text/plain; charset=utf-8' });
  });

  app.post('/api/projects/:slug/timeline/apply', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const body = await readJsonBody(c);
    if (!body || typeof body.tf !== 'string') {
      return c.json(
        {
          ok: false,
          status: 400,
          code: 'syntax_error',
          rule: 'syntax_error',
          message: 'Request body must include string field "tf".',
          refusals: [
            {
              line: 1,
              column: 1,
              elementId: null,
              rule: 'syntax_error',
              code: 'syntax_error',
              status: 400,
              message: 'Request body must include string field "tf".',
            },
          ],
        },
        400,
      );
    }
    const actor = ActorSchema.safeParse(body.actor).success
      ? body.actor
      : { kind: 'agent' };

    const result = await applyTimelineFormat({
      projectStore,
      sseHub,
      configStore,
      slug,
      tf: body.tf,
      expectRevision: body.expectRevision,
      dryRun: Boolean(body.dryRun),
      allowOutside: Boolean(body.allowOutside),
      range: body.range,
      actor,
      applyOpsBatch,
    });

    return c.json(result, result.ok ? 200 : result.status || 400);
  });

  // --------------------------------------------------------------------------
  // Operations API (C9): POST /ops, Undo & ChangeLog
  // --------------------------------------------------------------------------

  app.post('/api/projects/:slug/ops', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const body = await readJsonBody(c);
    const result = await applyOpsBatch({
      projectStore,
      sseHub,
      configStore,
      slug,
      rawBody: body,
    });
    return c.json(result);
  });

  app.post('/api/projects/:slug/ops/:entryId/undo', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const entryId = c.req.param('entryId');
    let body = {};
    try {
      const txt = await c.req.text();
      if (txt.trim()) body = JSON.parse(txt);
    } catch {
      body = {};
    }
    const actor = ActorSchema.safeParse(body?.actor).success
      ? body.actor
      : { kind: 'agent' };
    const result = await undoOpsEntry({
      projectStore,
      sseHub,
      configStore,
      slug,
      entryId,
      actor,
    });
    return c.json(result);
  });

  app.get('/api/projects/:slug/log', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const limit = Math.max(1, Math.min(200, Number(c.req.query('limit') || 50)));
    const project = await projectStore.getProject(slug);
    const entries = [...(project.changeLog || [])].reverse().slice(0, limit);
    return c.json({
      ok: true,
      projectSlug: slug,
      revision: project.metadata.revision,
      entries,
    });
  });

  app.get('/api/projects/:slug/diff', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const rawSince = c.req.query('since');
    const since = rawSince !== undefined && rawSince !== '' ? Number(rawSince) : 0;
    if (!Number.isFinite(since) || since < 0) {
      throw new HttpError(400, 'Query parameter since must be a non-negative integer revision.', 'validation_error');
    }
    const project = await projectStore.getProject(slug);
    const changes = (project.changeLog || [])
      .filter((e) => typeof e.revision === 'number' && e.revision > since)
      .sort((a, b) => a.revision - b.revision)
      .map((e) => ({
        id: e.id,
        revision: e.revision,
        at: e.at,
        actor: e.actor,
        summary: formatPlainEnglishChangeSummary(e),
        changedClipIds: e.changedClipIds || [],
        ...(e.undoneAt ? { undoneAt: e.undoneAt } : {}),
      }));
    return c.json({
      ok: true,
      projectSlug: slug,
      since,
      currentRevision: project.metadata.revision,
      count: changes.length,
      changes,
    });
  });

}
