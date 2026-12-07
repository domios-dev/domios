import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ActorSchema, HttpError, OverlayManifestSchema, assertValidSlug, atomicWriteJson, resolveContainedPath, validateOverlayManifestAndParams } from '../projects.mjs';
import { ingestOpenHandle, setClipStatus } from '../events.mjs';
import { computeShotSlotsQueue, importShotSlotsEdl } from '../ops.mjs';
import { createRangeResponse, generateThumbnail, isImageFilename } from '../media.mjs';
import { validateOverlayInPlaywright } from '../capture.mjs';
import { readJsonBody, renderPosterThumbRel } from './helpers.mjs';

export function registerOutputRoutes({ app, workspaceDir, getLoopbackOrigin, projectStore, configStore, sseHub, exportManager, openHandleTransport, captureFrameFn, entryModuleUrl }) {
  // --------------------------------------------------------------------------
  // HTML Overlay Layer (Starters, Fork/Create, Asset Serving & Validation)
  // --------------------------------------------------------------------------

  const repoRootDir = path.resolve(path.dirname(fileURLToPath(entryModuleUrl)), '..');
  const overlayStarterRoots = [...new Set([
    path.join(workspaceDir, 'starters', 'overlays'),
    path.join(repoRootDir, 'starters', 'overlays'),
  ])];

  const findBundledStarterDir = async (starterId) => {
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(String(starterId || ''))) {
      throw new HttpError(400, `Invalid starter id '${starterId}'`, 'invalid_starter');
    }
    for (const root of overlayStarterRoots) {
      try {
        const candidate = await resolveContainedPath(root, starterId);
        const manifestPath = path.join(candidate, 'overlay.json');
        const htmlPath = path.join(candidate, 'overlay.html');
        await fsp.access(manifestPath);
        await fsp.access(htmlPath);
        return candidate;
      } catch {
        // try next root
      }
    }
    throw new HttpError(404, `Overlay starter '${starterId}' not found`, 'starter_not_found');
  };

  app.get('/api/overlays/starters', async (c) => {
    const byId = new Map();
    for (const root of overlayStarterRoots) {
      let entries;
      try {
        entries = await fsp.readdir(root, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || byId.has(entry.name)) continue;
        try {
          const manifestPath = await resolveContainedPath(root, entry.name, 'overlay.json');
          const htmlPath = await resolveContainedPath(root, entry.name, 'overlay.html');
          await fsp.access(htmlPath);
          const raw = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
          const manifest = OverlayManifestSchema.parse(raw);
          byId.set(entry.name, {
            id: manifest.id,
            name: manifest.name,
            kind: manifest.kind,
            entry: manifest.entry,
            paramsCount: manifest.params.length,
            manifest,
          });
        } catch {
          // skip invalid starter folder
        }
      }
    }
    const starters = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
    return c.json({ ok: true, starters });
  });

  app.post('/api/projects/:slug/overlays/create', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    await projectStore.getProject(slug);
    const body = await readJsonBody(c);
    const id = String(body?.id || '').trim();
    const starter = String(body?.starter || '').trim();
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) {
      throw new HttpError(
        400,
        `Overlay id '${id}' must match ^[a-z0-9][a-z0-9_-]{0,63}$`,
        'validation_error',
      );
    }
    if (!starter) {
      throw new HttpError(400, 'overlays/create requires starter', 'validation_error');
    }

    const starterDir = await findBundledStarterDir(starter);
    const projectDir = await projectStore.getProjectDir(slug);
    const destDir = await resolveContainedPath(projectDir, 'overlays', id);

    if (!body?.overwrite) {
      try {
        await fsp.access(path.join(destDir, 'overlay.json'));
        throw new HttpError(409, `Overlay '${id}' already exists in project '${slug}'`, 'overlay_exists');
      } catch (err) {
        if (err instanceof HttpError) throw err;
        if (err?.code !== 'ENOENT') throw err;
      }
    }

    await fsp.mkdir(destDir, { recursive: true });
    const rawManifest = JSON.parse(await fsp.readFile(path.join(starterDir, 'overlay.json'), 'utf8'));
    const nextManifest = OverlayManifestSchema.parse({
      ...rawManifest,
      id,
      name: body?.name ? String(body.name).trim() : rawManifest.name,
    });
    const htmlContent = await fsp.readFile(path.join(starterDir, 'overlay.html'), 'utf8');
    await fsp.writeFile(path.join(destDir, 'overlay.html'), htmlContent, 'utf8');
    await atomicWriteJson(path.join(destDir, 'overlay.json'), nextManifest);

    return c.json(
      {
        ok: true,
        projectSlug: slug,
        overlayId: id,
        starter,
        overlayDir: `overlays/${id}`,
        manifest: nextManifest,
      },
      201,
    );
  });

  app.post('/api/projects/:slug/overlays/validate', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const project = await projectStore.getProject(slug);
    const projectDir = await projectStore.getProjectDir(slug);
    const body = await readJsonBody(c);

    let overlayId = body?.overlayId ? String(body.overlayId).trim() : null;
    let overlayDirRel = body?.overlayDir ? String(body.overlayDir).trim() : null;
    let paramsToValidate = body?.params && typeof body.params === 'object' ? body.params : {};
    let clip = null;

    if (body?.clipId) {
      clip = project.timeline.clips.find((cl) => cl.id === body.clipId);
      if (!clip || !clip.overlay) {
        throw new HttpError(404, `Overlay clip '${body.clipId}' not found`, 'overlay_not_found');
      }
      overlayId = clip.overlay.overlayId;
      overlayDirRel = clip.overlay.overlayDir;
      paramsToValidate = { ...(clip.overlay.params || {}), ...paramsToValidate };
    } else if (overlayId && !overlayDirRel) {
      // Allow validating by clipId passed as overlayId too
      const byClip = project.timeline.clips.find((cl) => cl.id === overlayId && cl.overlay);
      if (byClip) {
        clip = byClip;
        overlayId = byClip.overlay.overlayId;
        overlayDirRel = byClip.overlay.overlayDir;
        paramsToValidate = { ...(byClip.overlay.params || {}), ...paramsToValidate };
      } else {
        overlayDirRel = `overlays/${overlayId}`;
      }
    }

    if (!overlayDirRel) {
      throw new HttpError(400, 'overlays/validate requires overlayId, clipId, or overlayDir', 'validation_error');
    }

    let absDir = null;
    for (const root of [projectDir, workspaceDir, repoRootDir]) {
      try {
        const cand = await resolveContainedPath(root, overlayDirRel);
        await fsp.access(path.join(cand, 'overlay.json'));
        absDir = cand;
        break;
      } catch {
        // try next root
      }
    }
    if (!absDir && overlayId) {
      try {
        absDir = await findBundledStarterDir(overlayId);
      } catch {
        // not a starter
      }
    }
    if (!absDir) {
      throw new HttpError(404, `Overlay directory '${overlayDirRel}' not found`, 'overlay_not_found');
    }

    const errors = [];
    let rawManifest = null;
    try {
      rawManifest = JSON.parse(await fsp.readFile(path.join(absDir, 'overlay.json'), 'utf8'));
    } catch (err) {
      errors.push(`Invalid overlay.json: ${err.message}`);
    }

    const aspect = project.metadata.canvas?.aspectRatio || '16:9';
    const schemaCheck = rawManifest
      ? validateOverlayManifestAndParams(rawManifest, paramsToValidate, { aspect })
      : { valid: false, errors: ['Missing overlay.json'], manifest: null, resolvedParams: {} };

    if (!schemaCheck.valid) {
      errors.push(...schemaCheck.errors);
    }

    const entryFile = schemaCheck.manifest?.entry || 'overlay.html';
    const absHtml = await resolveContainedPath(absDir, entryFile);
    let htmlExists = true;
    try {
      await fsp.access(absHtml);
    } catch {
      htmlExists = false;
      errors.push(`Overlay entry file '${entryFile}' is missing.`);
    }

    let pwResult = {
      valid: false,
      errors: [],
      checks: { noExternalUrls: false, deterministic: false, zeroNetwork: false, safeAreas: {} },
    };

    if (htmlExists) {
      const origin = getLoopbackOrigin();
      const overlayUrl =
        origin && overlayId && overlayDirRel.startsWith('overlays/')
          ? `${origin}/api/projects/${encodeURIComponent(slug)}/overlays/${encodeURIComponent(overlayId)}/${encodeURIComponent(entryFile)}`
          : new URL(`file:///${absHtml.replace(/\\/g, '/')}`).href;

      const activeCapTrack =
        project.captions.tracks.find((t) => t.id === project.captions.activeTrackId) ??
        project.captions.tracks[0];

      pwResult = await validateOverlayInPlaywright({
        overlayHtmlPath: absHtml,
        overlayUrl,
        params: schemaCheck.resolvedParams,
        cues: activeCapTrack?.cues || [],
        formats: Array.isArray(body?.formats) ? body.formats : null,
        signal: c.req.raw.signal,
      });
      if (!pwResult.valid) {
        errors.push(...pwResult.errors);
      }
    }

    const valid = errors.length === 0;
    return c.json({
      ok: valid,
      valid,
      overlayId: overlayId || schemaCheck.manifest?.id || null,
      overlayDir: overlayDirRel,
      errors,
      checks: {
        schema: schemaCheck.valid,
        ...pwResult.checks,
      },
    });
  });

  const INLINE_MIME = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
  };

  async function inlineOverlaySiblings(html, overlayRoot, baseDir) {
    const isLocalRel = (ref) =>
      ref && !/^(?:[a-z]+:|\/\/|#)/i.test(ref.trim());
    const readLocal = async (ref, encoding) => {
      const clean = ref.trim().split(/[?#]/)[0];
      const abs = await resolveContainedPath(overlayRoot, path.relative(overlayRoot, path.resolve(baseDir, clean)));
      const stat = await fsp.stat(abs);
      if (stat.size > 4 * 1024 * 1024) return null;
      return { abs, data: encoding ? await fsp.readFile(abs, encoding) : await fsp.readFile(abs) };
    };
    const replaceAsync = async (input, regex, fn) => {
      const matches = [...input.matchAll(regex)];
      if (matches.length === 0) return input;
      let out = '';
      let cursor = 0;
      for (const m of matches) {
        out += input.slice(cursor, m.index);
        out += await fn(m);
        cursor = m.index + m[0].length;
      }
      return out + input.slice(cursor);
    };
    let out = await replaceAsync(
      html,
      /<script\b([^>]*?)\bsrc=["']([^"']+)["']([^>]*)>\s*<\/script>/gi,
      async (m) => {
        if (!isLocalRel(m[2])) return m[0];
        try {
          const loaded = await readLocal(m[2], 'utf8');
          if (!loaded) return m[0];
          const safe = loaded.data.replace(/<\/script/gi, '<\\/script');
          return `<script${m[1]}${m[3]}>${safe}</script>`;
        } catch {
          return m[0];
        }
      },
    );
    out = await replaceAsync(
      out,
      /<link\b([^>]*?)\brel=["']stylesheet["']([^>]*?)\bhref=["']([^"']+)["']([^>]*)\/?>/gi,
      async (m) => {
        if (!isLocalRel(m[3])) return m[0];
        try {
          const loaded = await readLocal(m[3], 'utf8');
          return loaded ? `<style>${loaded.data}</style>` : m[0];
        } catch {
          return m[0];
        }
      },
    );
    out = await replaceAsync(
      out,
      /(<img\b[^>]*?\bsrc=["'])([^"']+)(["'])/gi,
      async (m) => {
        if (!isLocalRel(m[2])) return m[0];
        try {
          const loaded = await readLocal(m[2], null);
          if (!loaded) return m[0];
          const mime = INLINE_MIME[path.extname(loaded.abs).toLowerCase()];
          if (!mime) return m[0];
          return `${m[1]}data:${mime};base64,${loaded.data.toString('base64')}${m[3]}`;
        } catch {
          return m[0];
        }
      },
    );
    return out;
  }

  const handleOverlayAsset = async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const overlayId = c.req.param('overlayId');
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(overlayId)) {
      throw new HttpError(400, `Invalid overlayId '${overlayId}'`, 'invalid_overlay');
    }
    const urlPath = new URL(c.req.url).pathname;
    const prefix = `/api/projects/${encodeURIComponent(slug)}/overlays/${encodeURIComponent(overlayId)}`;
    const rawPrefix = `/api/projects/${slug}/overlays/${overlayId}`;
    let subPath = 'overlay.html';
    try {
      if (urlPath.startsWith(prefix + '/')) {
        subPath = decodeURIComponent(urlPath.slice(prefix.length + 1));
      } else if (urlPath.startsWith(rawPrefix + '/')) {
        subPath = decodeURIComponent(urlPath.slice(rawPrefix.length + 1));
      }
    } catch {
      throw new HttpError(400, 'Malformed percent-encoding in overlay asset path', 'invalid_uri');
    }
    const projectDir = await projectStore.getProjectDir(slug);
    const overlayRoot = await resolveContainedPath(projectDir, 'overlays', overlayId);
    const filePath = await resolveContainedPath(projectDir, 'overlays', overlayId, subPath);
    if (c.req.query('inline') === '1' && subPath.toLowerCase().endsWith('.html')) {
      const raw = await fsp.readFile(filePath, 'utf8');
      const inlined = await inlineOverlaySiblings(raw, overlayRoot, path.dirname(filePath));
      return c.html(inlined, 200, { 'Cache-Control': 'no-store' });
    }
    return createRangeResponse(c.req.raw, filePath);
  };
  app.get('/api/projects/:slug/overlays/:overlayId', handleOverlayAsset);
  app.get('/api/projects/:slug/overlays/:overlayId/*', handleOverlayAsset);
  app.on('HEAD', '/api/projects/:slug/overlays/:overlayId', handleOverlayAsset);
  app.on('HEAD', '/api/projects/:slug/overlays/:overlayId/*', handleOverlayAsset);

  // --------------------------------------------------------------------------
  // Generalized Shot Slots / Placeholders (EDL Import, Queue & Rough-Cut Proxy)
  // --------------------------------------------------------------------------

  app.post('/api/projects/:slug/slots/import', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const body = await readJsonBody(c);
    const shots = Array.isArray(body) ? body : body?.shots;
    const actor = ActorSchema.safeParse(body?.actor).success ? body.actor : { kind: 'agent' };
    const result = await importShotSlotsEdl({
      projectStore,
      sseHub,
      slug,
      shots,
      dryRun: Boolean(body?.dryRun),
      trackId: body?.trackId,
      fps: body?.fps,
      actor,
    });
    return c.json(result);
  });

  app.get('/api/projects/:slug/slots/queue', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const includeAll = c.req.query('includeAll') === '1' || c.req.query('includeAll') === 'true';
    const project = await projectStore.getProject(slug);
    const studioConfig = await configStore.getConfig().catch(() => null);
    const queue = computeShotSlotsQueue(project, studioConfig, { includeAll });
    return c.json({
      ok: true,
      projectSlug: slug,
      revision: project.metadata.revision,
      count: queue.length,
      queue,
    });
  });

  const handleRoughCutExport = async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    let body = {};
    try {
      const txt = await c.req.text();
      if (txt.trim()) body = JSON.parse(txt);
    } catch {
      body = {};
    }
    const opts = {
      width: body?.width,
      height: body?.height,
      fps: body?.fps,
      startSec: body?.startSec,
      endSec: body?.endSec,
      outPath: body?.outPath,
    };
    if (body?.async === true) {
      const started = await exportManager.startRoughCutExport(slug, opts);
      return c.json(started, 202);
    }
    const result = await exportManager.exportRoughCut(slug, {
      ...opts,
      signal: c.req.raw.signal,
    });
    return c.json(result);
  };
  app.post('/api/projects/:slug/rough-cut/export', handleRoughCutExport);
  app.post('/api/projects/:slug/rough-cut', handleRoughCutExport);

  // --------------------------------------------------------------------------
  // Clip Status & Open Handle Ingestion
  // --------------------------------------------------------------------------

  app.patch('/api/projects/:slug/clips/:clipId/status', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const clipId = c.req.param('clipId');
    const body = await readJsonBody(c);
    const result = await setClipStatus(projectStore, sseHub, slug, clipId, body);
    return c.json(result);
  });

  app.post('/api/projects/:slug/handles', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const body = await readJsonBody(c);
    if (body && typeof body === 'object' && body.handle === 'generation') {
      if (!body.payload || typeof body.payload !== 'object' || Array.isArray(body.payload)) {
        throw new HttpError(400, 'Invalid generation handle payload', 'validation_error');
      }
      const pushed = await openHandleTransport.pushHandleEvent({
        slug,
        payload: body.payload,
        meta: body.meta,
      });
      return c.json({
        ok: true,
        handle: 'generation',
        sourceTransport: pushed.sourceTransport,
        pollingRequired: false,
        result: pushed.result,
      });
    }
    const result = await ingestOpenHandle(
      { projectStore, sseHub, exportManager, captureFrameFn },
      slug,
      body,
    );
    return c.json(result);
  });

  // --------------------------------------------------------------------------
  // Local FFmpeg Export Engine & Render Artifacts
  // --------------------------------------------------------------------------

  app.post('/api/projects/:slug/exports', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const body = await readJsonBody(c);
    if (body?.all === true || Array.isArray(body?.presets)) {
      const batch = await exportManager.startBatchExport(slug, body);
      return c.json(
        {
          ok: true,
          batchId: batch.batchId,
          status: 'queued',
          jobs: batch.jobs,
        },
        202,
      );
    }
    const job = await exportManager.startExport(slug, body);
    return c.json(
      {
        ok: true,
        jobId: job.jobId,
        status: 'queued',
        job,
      },
      202,
    );
  });

  app.post('/api/projects/:slug/exports/batch', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const body = await readJsonBody(c);
    const batch = await exportManager.startBatchExport(slug, body);
    return c.json(
      {
        ok: true,
        batchId: batch.batchId,
        status: 'queued',
        jobs: batch.jobs,
      },
      202,
    );
  });

  app.get('/api/projects/:slug/exports', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    await projectStore.getProject(slug);
    const jobs = await exportManager.loadProjectJobsFromDisk(slug);
    return c.json({ jobs });
  });

  app.get('/api/exports', (c) => {
    const slug = c.req.query('slug') || null;
    return c.json({ jobs: exportManager.listJobs(slug) });
  });

  const handleGetJob = (c) => {
    const jobId = c.req.param('jobId');
    return c.json(exportManager.getJob(jobId));
  };
  app.get('/api/exports/:jobId', handleGetJob);
  app.get('/api/jobs/:jobId', handleGetJob);

  const handleGetJobLogs = (c) => {
    const jobId = c.req.param('jobId');
    const job = exportManager.getJob(jobId);
    return c.json({ jobId: job.jobId, logs: job.logs });
  };
  app.get('/api/exports/:jobId/logs', handleGetJobLogs);
  app.get('/api/jobs/:jobId/logs', handleGetJobLogs);

  const handleCancelJob = async (c) => {
    const jobId = c.req.param('jobId');
    const job = await exportManager.cancelJob(jobId);
    return c.json({ ok: true, job });
  };
  app.post('/api/exports/:jobId/cancel', handleCancelJob);
  app.post('/api/jobs/:jobId/cancel', handleCancelJob);

  const handleRenderArtifact = async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const filename = c.req.param('filename');
    if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..')) {
      throw new HttpError(403, 'Invalid render artifact filename', 'path_traversal');
    }
    const projectDir = await projectStore.getProjectDir(slug);
    const filePath = await resolveContainedPath(projectDir, 'renders', filename);
    return createRangeResponse(c.req.raw, filePath);
  };
  app.get('/api/projects/:slug/renders/:filename/thumb', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const filename = c.req.param('filename');
    if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..')) {
      throw new HttpError(403, 'Invalid render artifact filename', 'path_traversal');
    }
    const projectDir = await projectStore.getProjectDir(slug);
    const renderPath = await resolveContainedPath(projectDir, 'renders', filename);
    if (isImageFilename(filename)) {
      return createRangeResponse(c.req.raw, renderPath);
    }
    const thumbAbs = await resolveContainedPath(projectDir, renderPosterThumbRel(filename));
    try {
      await fsp.access(thumbAbs);
    } catch {
      await generateThumbnail(renderPath, thumbAbs, { kind: 'video', durationSec: 0 });
    }
    return createRangeResponse(c.req.raw, thumbAbs, { contentType: 'image/jpeg' });
  });

  app.get('/api/projects/:slug/renders/:filename', handleRenderArtifact);
  app.on('HEAD', '/api/projects/:slug/renders/:filename', handleRenderArtifact);

}
