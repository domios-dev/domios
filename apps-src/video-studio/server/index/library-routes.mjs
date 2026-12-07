import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { HttpError, assertValidSlug, atomicWriteJson, resolveContainedPath } from '../projects.mjs';
import { createRegionComment, findCommentAcrossProjects, reopenRegionComment, replyRegionComment, resolveRegionComment } from '../events.mjs';
import { lintProject } from '../ops.mjs';
import { createRangeResponse, generateThumbnail, isImageFilename, resolveMediaAssetFile, resolveSceneAssetFile } from '../media.mjs';
import { sampleSceneCamera } from '../capture.mjs';
import { evaluateClipCompositingAt, normalizeLayerMask, normalizeLayerTransform } from '../../src/shared/compositing-core.mjs';
import { readJsonBody, normalizeLibraryKindFilter, isExcludedLibraryFile, isVideoLibraryFile, resolveToAbsolutePath } from './helpers.mjs';

export function registerLibraryRoutes({ app, workspaceDir, getLoopbackOrigin, projectStore, configStore, sseHub, exportManager, matchesDestinationFilter, collectProjectRenderItems, captureFrameFn }) {
  // --------------------------------------------------------------------------
  // Cross-Project Final Renders (GET /api/renders?project=&destination=)
  // --------------------------------------------------------------------------

  app.get('/api/renders', async (c) => {
    const projectFilter = c.req.query('project') ? assertValidSlug(c.req.query('project')) : null;
    const destinationFilter = String(c.req.query('destination') || '').trim();
    const cfg = await configStore.getConfig().catch(() => null);
    const configDestinations = cfg?.destinations || [];

    let slugs = [];
    if (projectFilter) {
      await projectStore.getProject(projectFilter);
      slugs = [projectFilter];
    } else {
      const allProjects = await projectStore.listProjects();
      slugs = allProjects.map((p) => p.slug);
    }

    const renders = [];
    for (const s of slugs) {
      const items = await collectProjectRenderItems(s, configDestinations);
      for (const item of items) {
        if (item.renderCategory !== 'render') continue;
        if (destinationFilter && !matchesDestinationFilter(item, destinationFilter)) continue;
        renders.push(item);
      }
    }

    renders.sort((a, b) => String(b.exportedAt || b.addedAt || '').localeCompare(String(a.exportedAt || a.addedAt || '')));
    return c.json({
      ok: true,
      total: renders.length,
      renders,
      items: renders,
    });
  });

  // --------------------------------------------------------------------------
  // Unified Project Library (Images, Video, Audio, Scenes, Generated, Refs, Renders, Previews)
  // --------------------------------------------------------------------------

  app.get('/api/projects/:slug/library', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const kindFilter = normalizeLibraryKindFilter(c.req.query('kind'));
    const query = String(c.req.query('q') || '').trim().toLowerCase();
    const projectFilter = c.req.query('project') ? String(c.req.query('project')).trim() : '';
    const destinationFilter = String(c.req.query('destination') || '').trim();

    const project = await projectStore.getProject(slug);
    if (projectFilter && projectFilter !== slug) {
      return c.json({ ok: true, projectSlug: slug, total: 0, items: [] });
    }
    const projectDir = await projectStore.getProjectDir(slug);
    const cfg = await configStore.getConfig().catch(() => null);
    const configDestinations = cfg?.destinations || [];
    const tracksById = new Map(project.timeline.tracks.map((t) => [t.id, t]));

    const buildUsages = (mediaId) =>
      project.timeline.clips
        .filter((clip) => clip.mediaId === mediaId || clip.matteMediaId === mediaId)
        .map((clip) => {
          const track = tracksById.get(clip.trackId);
          return {
            clipId: clip.id,
            clipName: clip.name,
            trackId: clip.trackId,
            trackName: track?.name || clip.trackId,
            startSec: clip.startSec,
            endSec: Number((clip.startSec + clip.durationSec).toFixed(6)),
          };
        });

    const items = [];

    // 1. MediaBin items (exclude non-media artifacts; ensure real at-rest poster/thumb URLs)
    for (const asset of project.mediaBin) {
      if (asset.kind !== 'html_scene' && isExcludedLibraryFile(asset.relPath || asset.name)) {
        continue;
      }
      const mappedKind = asset.kind === 'html_scene' ? 'scene' : asset.kind;
      const linkedClip = project.timeline.clips.find(
        (clip) =>
          clip.mediaId === asset.id ||
          clip.generation?.outputMediaId === asset.id ||
          (clip.takes || []).some((t) => t.mediaId === asset.id),
      );
      const linkedTake = (linkedClip?.takes || []).find((t) => t.mediaId === asset.id);
      const itemSourceTransport =
        asset.sourceTransport ||
        linkedTake?.sourceTransport ||
        linkedClip?.generation?.sourceTransport || {
          kind: 'local',
          label: 'project-library',
        };
      const generationWithSource = linkedClip?.generation
        ? {
            ...linkedClip.generation,
            sourceTransport: linkedClip.generation.sourceTransport || itemSourceTransport,
          }
        : undefined;
      const takesWithSource = linkedClip?.takes
        ? linkedClip.takes.map((t) => ({
            ...t,
            sourceTransport: t.sourceTransport || generationWithSource?.sourceTransport || itemSourceTransport,
          }))
        : undefined;

      let thumbUrl;
      let posterUrl;
      const isImgAsset =
        asset.kind === 'image' ||
        ((asset.kind === 'reference' || asset.kind === 'generated') &&
          isImageFilename(asset.relPath || asset.name, asset.mimeType));
      const isVidAsset =
        asset.kind === 'video' ||
        (asset.kind === 'generated' && !isImgAsset && isVideoLibraryFile(asset.relPath || asset.name, asset.mimeType));

      if (isImgAsset) {
        thumbUrl = `./api/projects/${encodeURIComponent(slug)}/media/${encodeURIComponent(asset.id)}/stream`;
        posterUrl = thumbUrl;
      } else if (isVidAsset) {
        const thumbRel = asset.thumbRelPath || `thumbs/${asset.id}.jpg`;
        try {
          const thumbAbs = await resolveContainedPath(projectDir, thumbRel);
          try {
            await fsp.access(thumbAbs);
          } catch {
            const { absPath: srcAbs } = await resolveMediaAssetFile(projectStore, slug, asset.id);
            await generateThumbnail(srcAbs, thumbAbs, {
              kind: 'video',
              durationSec: asset.durationSec ?? 0,
            });
          }
          thumbUrl = `./api/projects/${encodeURIComponent(slug)}/media/${encodeURIComponent(asset.id)}/thumb`;
          posterUrl = thumbUrl;
        } catch {
          // If source video isn't on disk yet, still expose the on-demand thumb endpoint if thumbRelPath exists
          if (asset.thumbRelPath) {
            thumbUrl = `./api/projects/${encodeURIComponent(slug)}/media/${encodeURIComponent(asset.id)}/thumb`;
            posterUrl = thumbUrl;
          }
        }
      }

      items.push({
        id: asset.id,
        kind: mappedKind,
        name: asset.name,
        relPath: asset.relPath,
        absPath: resolveToAbsolutePath(asset.relPath, projectDir, workspaceDir),
        mimeType: asset.mimeType,
        sizeBytes: asset.sizeBytes,
        ...(asset.sha256 ? { sha256: asset.sha256 } : {}),
        durationSec: asset.durationSec,
        width: asset.width,
        height: asset.height,
        sceneId: asset.sceneId,
        ...(thumbUrl ? { thumbUrl, posterUrl } : {}),
        sourceTransport: itemSourceTransport,
        ...(generationWithSource ? { generation: generationWithSource } : {}),
        ...(takesWithSource ? { takes: takesWithSource } : {}),
        addedAt: asset.addedAt,
        usages: buildUsages(asset.id),
      });
    }

    // 2. Clip references (as 'reference' items)
    const seenRefs = new Set();
    for (const clip of project.timeline.clips) {
      const track = tracksById.get(clip.trackId);
      const refs = [...(clip.refs || []), ...(clip.generation?.refs || [])];
      const refSourceTransport = clip.generation?.sourceTransport || {
        kind: 'local',
        label: 'project-reference',
      };
      for (const ref of refs) {
        if (isExcludedLibraryFile(ref.path)) continue;
        const key = `${ref.id}:${ref.path}`;
        if (seenRefs.has(key)) continue;
        seenRefs.add(key);
        let refThumbUrl;
        if (ref.mediaId) {
          refThumbUrl = `./api/projects/${encodeURIComponent(slug)}/media/${encodeURIComponent(ref.mediaId)}/stream`;
        } else if (ref.path && !path.isAbsolute(ref.path) && !ref.path.includes('..')) {
          refThumbUrl = `./api/projects/${encodeURIComponent(slug)}/library/thumb?path=${encodeURIComponent(ref.path)}`;
        }
        items.push({
          id: ref.id,
          kind: 'reference',
          name: ref.label || `${ref.role}: ${path.basename(ref.path)}`,
          role: ref.role,
          relPath: ref.path,
          absPath: resolveToAbsolutePath(ref.path, projectDir, workspaceDir),
          ...(refThumbUrl ? { thumbUrl: refThumbUrl, posterUrl: refThumbUrl } : {}),
          sourceTransport: refSourceTransport,
          addedAt: ref.addedAt || project.metadata.updatedAt,
          usages: [
            {
              clipId: clip.id,
              clipName: clip.name,
              trackId: clip.trackId,
              trackName: track?.name || clip.trackId,
              startSec: clip.startSec,
              endSec: Number((clip.startSec + clip.durationSec).toFixed(6)),
            },
          ],
        });
      }
    }

    // 3. Render & Preview artifacts on disk (renders/*) with rich metadata & Renders vs Previews separation
    const renderItems = await collectProjectRenderItems(slug, configDestinations);
    items.push(...renderItems);

    let filtered = items;
    if (kindFilter) {
      if (kindFilter === 'render') {
        filtered = filtered.filter((item) => item.kind === 'render' && item.renderCategory === 'render');
      } else if (kindFilter === 'preview') {
        filtered = filtered.filter((item) => item.kind === 'preview' && item.renderCategory === 'preview');
      } else {
        filtered = filtered.filter((item) => item.kind === kindFilter);
      }
    }
    if (destinationFilter) {
      filtered = filtered.filter((item) => matchesDestinationFilter(item, destinationFilter));
    }
    if (query) {
      filtered = filtered.filter(
        (item) =>
          item.name.toLowerCase().includes(query) ||
          item.relPath.toLowerCase().includes(query) ||
          item.id.toLowerCase().includes(query) ||
          item.kind.toLowerCase().includes(query) ||
          String(item.destinationName || '').toLowerCase().includes(query),
      );
    }

    filtered.sort((a, b) =>
      String(b.exportedAt || b.addedAt || '').localeCompare(String(a.exportedAt || a.addedAt || '')),
    );
    return c.json({ ok: true, projectSlug: slug, total: filtered.length, items: filtered });
  });

  // Contained thumbnail/poster endpoint for library reference items
  app.get('/api/projects/:slug/library/thumb', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const rawRel = c.req.query('path') || '';
    if (!rawRel) {
      throw new HttpError(400, 'Missing path query parameter', 'validation_error');
    }
    const projectDir = await projectStore.getProjectDir(slug);
    let absPath = null;
    for (const root of [projectDir, workspaceDir]) {
      try {
        const candidate = await resolveContainedPath(root, rawRel);
        const st = await fsp.stat(candidate);
        if (st.isFile()) {
          absPath = candidate;
          break;
        }
      } catch {
        // try next root
      }
    }
    if (!absPath) {
      throw new HttpError(404, `Library thumbnail target '${rawRel}' not found`, 'file_not_found');
    }
    if (isImageFilename(absPath)) {
      return createRangeResponse(c.req.raw, absPath);
    }
    if (isVideoLibraryFile(absPath)) {
      const digest = crypto.createHash('sha1').update(absPath).digest('hex').slice(0, 12);
      const thumbAbs = await resolveContainedPath(projectDir, 'thumbs', `lib_${digest}.jpg`);
      try {
        await fsp.access(thumbAbs);
      } catch {
        await generateThumbnail(absPath, thumbAbs, { kind: 'video', durationSec: 0 });
      }
      return createRangeResponse(c.req.raw, thumbAbs, { contentType: 'image/jpeg' });
    }
    throw new HttpError(404, 'No thumbnail available for this library file', 'thumb_unavailable');
  });

  // --------------------------------------------------------------------------
  // Comments (region_feedback) API + Top-Level Aliases
  // --------------------------------------------------------------------------

  app.get('/api/projects/:slug/comments', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const statusFilter = String(c.req.query('status') || 'all').toLowerCase();
    const project = await projectStore.getProject(slug);
    let comments = [...(project.comments || [])];
    if (statusFilter === 'open') {
      comments = comments.filter((cm) => cm.status !== 'resolved');
    } else if (statusFilter === 'resolved') {
      comments = comments.filter((cm) => cm.status === 'resolved');
    }
    comments.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return c.json({ ok: true, projectSlug: slug, comments });
  });

  app.post('/api/projects/:slug/comments', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const body = await readJsonBody(c);
    const result = await createRegionComment({
      projectStore,
      sseHub,
      slug,
      rawBody: body,
      captureFrameFn,
    });
    return c.json(result, result.idempotent ? 200 : 201);
  });

  app.post('/api/projects/:slug/comments/:id/reply', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const commentId = c.req.param('id');
    const body = await readJsonBody(c);
    const result = await replyRegionComment({
      projectStore,
      sseHub,
      slug,
      commentId,
      rawBody: body,
    });
    return c.json(result);
  });

  app.post('/api/projects/:slug/comments/:id/resolve', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const commentId = c.req.param('id');
    let body = {};
    try {
      const txt = await c.req.text();
      if (txt.trim()) body = JSON.parse(txt);
    } catch {
      body = {};
    }
    const result = await resolveRegionComment({
      projectStore,
      sseHub,
      slug,
      commentId,
      rawBody: body,
    });
    return c.json(result);
  });

  app.post('/api/projects/:slug/comments/:id/reopen', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const commentId = c.req.param('id');
    const result = await reopenRegionComment({
      projectStore,
      sseHub,
      slug,
      commentId,
    });
    return c.json(result);
  });

  app.get('/api/projects/:slug/comments/:id/still', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const commentId = c.req.param('id');
    const kind = c.req.query('kind') === 'crop' ? 'crop' : 'frame';
    const project = await projectStore.getProject(slug);
    const comment = (project.comments || []).find((cm) => cm.id === commentId);
    if (!comment) {
      throw new HttpError(404, `Comment '${commentId}' not found`, 'comment_not_found');
    }
    const projectDir = await projectStore.getProjectDir(slug);
    const filePath = await resolveContainedPath(
      projectDir,
      'media',
      'feedback',
      commentId,
      kind === 'crop' ? 'crop.png' : 'frame.png',
    );
    return createRangeResponse(c.req.raw, filePath, { contentType: 'image/png' });
  });

  // Top-level aliases: POST /api/comments/:id/reply & /api/comments/:id/resolve
  app.post('/api/comments/:id/reply', async (c) => {
    const commentId = c.req.param('id');
    const body = await readJsonBody(c);
    const { slug } = await findCommentAcrossProjects(projectStore, commentId);
    const result = await replyRegionComment({
      projectStore,
      sseHub,
      slug,
      commentId,
      rawBody: body,
    });
    return c.json(result);
  });

  app.post('/api/comments/:id/resolve', async (c) => {
    const commentId = c.req.param('id');
    let body = {};
    try {
      const txt = await c.req.text();
      if (txt.trim()) body = JSON.parse(txt);
    } catch {
      body = {};
    }
    const { slug } = await findCommentAcrossProjects(projectStore, commentId);
    const result = await resolveRegionComment({
      projectStore,
      sseHub,
      slug,
      commentId,
      rawBody: body,
    });
    return c.json(result);
  });

  // --------------------------------------------------------------------------
  // Clip Generation Inspection (with Absolute Ref Paths) & Camera Export
  // --------------------------------------------------------------------------

  app.get('/api/projects/:slug/clips/:id/generation', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const clipId = c.req.param('id');
    const project = await projectStore.getProject(slug);
    const projectDir = await projectStore.getProjectDir(slug);
    const clip = project.timeline.clips.find((cl) => cl.id === clipId);
    if (!clip) {
      throw new HttpError(404, `Clip '${clipId}' not found`, 'clip_not_found');
    }
    const mergedRefs = [...(clip.refs || []), ...(clip.generation?.refs || [])];
    const dedup = new Map();
    for (const r of mergedRefs) dedup.set(r.id, r);
    const resolvedRefs = [...dedup.values()].map((r) => ({
      ...r,
      relPath: r.path,
      path: resolveToAbsolutePath(r.path, projectDir, workspaceDir),
    }));

    const generation = clip.generation
      ? {
          ...clip.generation,
          refs: resolvedRefs,
          ...(clip.generation.thumbPath
            ? { thumbAbsPath: resolveToAbsolutePath(clip.generation.thumbPath, projectDir, workspaceDir) }
            : {}),
        }
      : {
          id: `gen_${clip.id}`,
          status: 'done',
          progress: 100,
          refs: resolvedRefs,
        };

    const takes = (clip.takes || []).map((t) => ({
      ...t,
      ...(t.sourceTransport || generation.sourceTransport
        ? { sourceTransport: t.sourceTransport || generation.sourceTransport }
        : {}),
    }));

    return c.json({
      ok: true,
      projectSlug: slug,
      clipId: clip.id,
      generation,
      takes,
      shotCard: clip.shotCard ?? null,
    });
  });

  app.get('/api/projects/:slug/clips/:id/compositing', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const clipId = c.req.param('id');
    const project = await projectStore.getProject(slug);
    const clip = project.timeline.clips.find((cl) => cl.id === clipId);
    if (!clip) {
      throw new HttpError(404, `Clip '${clipId}' not found`, 'clip_not_found');
    }
    const canvasWidth = project.metadata.canvas?.width || 1920;
    const canvasHeight = project.metadata.canvas?.height || 1080;
    const rawT = c.req.query('t');
    const localTimeSec = rawT !== undefined && rawT !== '' && Number.isFinite(Number(rawT)) ? Number(rawT) : 0;
    const transform = normalizeLayerTransform(clip.transform, clip, { canvasWidth, canvasHeight });
    const masks = (clip.masks || []).map((m, idx) => normalizeLayerMask(m, idx));
    const compositingKeyframes = clip.compositingKeyframes || [];
    const evaluated = evaluateClipCompositingAt(clip, localTimeSec, { canvasWidth, canvasHeight });
    return c.json({
      ok: true,
      projectSlug: slug,
      clipId: clip.id,
      transform,
      masks,
      compositingKeyframes,
      localTimeSec,
      evaluated,
    });
  });

  app.post('/api/projects/:slug/scenes/:id/export-camera', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const sceneId = c.req.param('id');
    const body = await readJsonBody(c);
    const tIn = Math.max(0, Number(body?.tIn ?? 0));
    const tOut = Number(body?.tOut ?? tIn + 1);
    const fps = Math.max(1, Math.min(120, Number(body?.fps ?? 24)));
    if (!Number.isFinite(tOut) || tOut <= tIn) {
      throw new HttpError(400, 'export-camera requires tOut > tIn', 'validation_error');
    }
    const project = await projectStore.getProject(slug);
    const sceneAsset = project.mediaBin.find(
      (a) => a.kind === 'html_scene' && (a.sceneId === sceneId || a.id === sceneId || a.id === `scene_${sceneId}`),
    );
    if (!sceneAsset) {
      throw new HttpError(404, `Scene '${sceneId}' not found in project '${slug}'`, 'scene_not_found');
    }

    const realSceneId = sceneAsset.sceneId || sceneAsset.id.replace(/^scene_/, '');
    const entryName = path.basename(sceneAsset.relPath || 'index.html');
    const origin = getLoopbackOrigin();
    let sceneUrl;
    if (origin) {
      sceneUrl = `${origin}/api/projects/${encodeURIComponent(slug)}/scenes/${encodeURIComponent(realSceneId)}/${encodeURIComponent(entryName)}`;
    } else {
      const filePath = await resolveSceneAssetFile(projectStore, slug, realSceneId, entryName);
      sceneUrl = new URL(`file:///${filePath.replace(/\\/g, '/')}`).href;
    }

    const width = Number(body?.width || project.metadata.canvas?.width || 1920);
    const height = Number(body?.height || project.metadata.canvas?.height || 1080);
    const cameraData = await sampleSceneCamera({
      sceneUrl,
      tIn,
      tOut,
      fps,
      width,
      height,
      theme: project.metadata.theme || 'dark',
      props: sceneAsset.defaultProps || {},
      depth: Boolean(body?.depth),
      normals: Boolean(body?.normals),
      signal: c.req.raw.signal,
    });

    const projectDir = await projectStore.getProjectDir(slug);
    const fileName = `${realSceneId}-${Date.now().toString(36)}.camera.json`;
    const outAbs = await resolveContainedPath(projectDir, 'sources', 'camera', fileName);
    await atomicWriteJson(outAbs, {
      ...cameraData,
      projectSlug: slug,
      sceneId: realSceneId,
    });

    return c.json({
      ok: true,
      projectSlug: slug,
      sceneId: realSceneId,
      path: outAbs,
      relPath: `sources/camera/${fileName}`,
      camera: cameraData,
    });
  });

  // --------------------------------------------------------------------------
  // Self-Check APIs (C11): /lint, /frame, /render/preview
  // --------------------------------------------------------------------------

  app.get('/api/projects/:slug/lint', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const preset = c.req.query('preset') || null;
    const studioConfig = await configStore.getConfig().catch(() => null);
    const report = await lintProject(projectStore, slug, { studioConfig, preset });
    return c.json(report);
  });

  app.get('/api/projects/:slug/frame', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const t = Number(c.req.query('t') ?? 0);
    const aspect = c.req.query('aspect') || null;
    const theme = c.req.query('theme') || null;
    const pngBytes = await exportManager.renderFramePng(slug, {
      timeSec: Number.isFinite(t) ? t : 0,
      aspect,
      theme,
      signal: c.req.raw.signal,
    });
    return new Response(pngBytes, {
      status: 200,
      headers: {
        'Content-Type': 'image/png',
        'Content-Length': String(pngBytes.byteLength),
        'Cache-Control': 'no-store',
      },
    });
  });

  app.post('/api/projects/:slug/render/preview', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    let body = {};
    try {
      const txt = await c.req.text();
      if (txt.trim()) body = JSON.parse(txt);
    } catch {
      body = {};
    }
    const job = await exportManager.startExport(slug, {
      preset: 'preview_540p',
      startSec: body?.startSec,
      endSec: body?.endSec,
      width: body?.width,
      height: body?.height,
      fps: body?.fps ?? 24,
      theme: body?.theme,
    });
    if (body?.wait) {
      const reqSignal = c.req.raw.signal;
      const onClientAbort = () => {
        void exportManager.cancelJob(job.jobId).catch(() => {});
      };
      if (reqSignal) {
        if (reqSignal.aborted) {
          await exportManager.cancelJob(job.jobId).catch(() => {});
          throw new HttpError(499, 'Preview render aborted by client', 'preview_aborted');
        }
        reqSignal.addEventListener('abort', onClientAbort, { once: true });
      }
      try {
        const deadline = Date.now() + 90_000;
        while (Date.now() < deadline) {
          if (reqSignal?.aborted) {
            await exportManager.cancelJob(job.jobId).catch(() => {});
            throw new HttpError(499, 'Preview render aborted by client', 'preview_aborted');
          }
          const cur = exportManager.getJob(job.jobId);
          if (cur.status === 'completed') {
            return c.json({ ok: true, jobId: cur.jobId, status: cur.status, job: cur });
          }
          if (cur.status === 'failed' || cur.status === 'cancelled') {
            throw new HttpError(500, cur.error || 'Preview render failed', 'preview_failed');
          }
          await new Promise((r) => setTimeout(r, 150));
        }
        // M11: Cancel orphan preview job on timeout
        await exportManager.cancelJob(job.jobId).catch(() => {});
        throw new HttpError(504, 'Preview render timed out', 'preview_timeout');
      } finally {
        if (reqSignal) reqSignal.removeEventListener('abort', onClientAbort);
      }
    }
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

}
