import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ActorSchema, HttpError, ImportCaptionsRequestSchema, assertValidSlug, cuesToSrt, parseCaptionsText, resolveContainedPath } from '../projects.mjs';
import { registerSceneAsset } from '../events.mjs';
import { createRangeResponse, generateThumbnail, generateWaveformPeaks, guessMimeType, importInboxMedia, importWorkspaceMedia, isImageFilename, probeMediaFile, resolveMediaAssetFile, resolveSceneAssetFile, saveUploadedMedia } from '../media.mjs';
import { captureEditorSnapshotPng, renderContactSheetPng } from '../capture.mjs';
import { resolveAppLinkedMediaFile } from '../audio-link.mjs';
import { importWorkspaceMediaBatch } from '../media-batch.mjs';
import { readJsonBody, isVideoLibraryFile } from './helpers.mjs';

export function registerMediaRoutes({ app, workspaceDir, getLoopbackOrigin, projectStore, configStore, sseHub, maxImportBytes, exportManager, extractActorFromHeaders }) {
  // --------------------------------------------------------------------------
  // Visual Inspection APIs: contact-sheet (480px PNG), filmstrip, snapshot & thumbs
  // --------------------------------------------------------------------------

  async function resolveTileImageDataUrl(projectDir, relOrAbsPath) {
    if (!relOrAbsPath || typeof relOrAbsPath !== 'string') return null;
    let absPath = null;
    if (path.isAbsolute(relOrAbsPath)) {
      try {
        const st = await fsp.stat(relOrAbsPath);
        if (st.isFile()) absPath = relOrAbsPath;
      } catch {
        absPath = null;
      }
    } else {
      for (const root of [projectDir, workspaceDir]) {
        try {
          const cand = await resolveContainedPath(root, relOrAbsPath);
          const st = await fsp.stat(cand);
          if (st.isFile()) {
            absPath = cand;
            break;
          }
        } catch {
          // try next root
        }
      }
    }
    if (!absPath) return null;

    if (isImageFilename(absPath)) {
      const bytes = await fsp.readFile(absPath);
      const mime = guessMimeType(absPath, 'image/png');
      return `data:${mime};base64,${bytes.toString('base64')}`;
    }
    if (isVideoLibraryFile(absPath)) {
      const digest = crypto.createHash('sha1').update(absPath).digest('hex').slice(0, 12);
      const thumbAbs = await resolveContainedPath(projectDir, 'thumbs', `cs_${digest}.jpg`);
      try {
        await fsp.access(thumbAbs);
      } catch {
        await generateThumbnail(absPath, thumbAbs, { kind: 'video', durationSec: 0 });
      }
      const bytes = await fsp.readFile(thumbAbs);
      return `data:image/jpeg;base64,${bytes.toString('base64')}`;
    }
    return null;
  }

  app.post('/api/projects/:slug/contact-sheet', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    let body = {};
    try {
      const txt = await c.req.text();
      if (txt.trim()) body = JSON.parse(txt);
    } catch {
      body = {};
    }
    const project = await projectStore.getProject(slug);
    const projectDir = await projectStore.getProjectDir(slug);
    const thumbsDir = await resolveContainedPath(projectDir, 'thumbs');
    await fsp.mkdir(thumbsDir, { recursive: true });

    const hasActs = (project.timeline.clips || []).some((cl) => Boolean(cl.slot?.act));
    const per = body?.per === 'act' || body?.per === 'lane' ? body.per : hasActs ? 'act' : 'lane';
    const sheetWidth = Number(body?.width) || 480;

    const tracksById = new Map((project.timeline.tracks || []).map((tr) => [tr.id, tr]));
    const mediaById = new Map((project.mediaBin || []).map((a) => [a.id, a]));
    const visualClips = [...(project.timeline.clips || [])]
      .filter((cl) => {
        const tr = tracksById.get(cl.trackId);
        return !tr || tr.kind !== 'audio';
      })
      .sort((a, b) => a.startSec - b.startSec || a.id.localeCompare(b.id));

    const groupMap = new Map();
    for (const clip of visualClips) {
      const track = tracksById.get(clip.trackId);
      const groupName =
        per === 'act'
          ? clip.slot?.act || 'Unassigned Act'
          : track?.name || clip.trackId || 'Lane';
      if (!groupMap.has(groupName)) groupMap.set(groupName, []);

      let imageDataUrl = null;
      let sourceKind = 'slate';

      // Priority: selected take -> first key (kf-f000) -> media poster/thumb -> slate card
      if (clip.slot) {
        if (clip.slot.status !== 'hold' && clip.slot.selectedTakeId) {
          const take = (clip.slot.takes || []).find((t) => t.id === clip.slot.selectedTakeId);
          if (take?.path) {
            imageDataUrl = await resolveTileImageDataUrl(projectDir, take.path).catch(() => null);
            if (imageDataUrl) sourceKind = 'take';
          }
        }
        if (!imageDataUrl && Array.isArray(clip.slot.keys) && clip.slot.keys.length > 0) {
          const firstKey =
            clip.slot.keys.find((k) => k.id === 'kf-f000' || k.frameIndex === 0) || clip.slot.keys[0];
          if (firstKey?.path) {
            imageDataUrl = await resolveTileImageDataUrl(projectDir, firstKey.path).catch(() => null);
            if (imageDataUrl) sourceKind = 'key';
          }
        }
        if (!imageDataUrl && Array.isArray(clip.slot.guidePasses) && clip.slot.guidePasses.length > 0) {
          const guide = clip.slot.guidePasses.find((g) => g?.path);
          if (guide?.path) {
            imageDataUrl = await resolveTileImageDataUrl(projectDir, guide.path).catch(() => null);
            if (imageDataUrl) sourceKind = 'poster';
          }
        }
      }

      if (!imageDataUrl) {
        const kfRef = [...(clip.refs || []), ...(clip.generation?.refs || [])].find(
          (r) => r.role === 'keyframe' || r.id === 'kf-f000',
        );
        if (kfRef?.path) {
          imageDataUrl = await resolveTileImageDataUrl(projectDir, kfRef.path).catch(() => null);
          if (imageDataUrl) sourceKind = 'key';
        }
      }

      if (!imageDataUrl && clip.mediaId && mediaById.has(clip.mediaId)) {
        const asset = mediaById.get(clip.mediaId);
        const candidatePath = asset.thumbRelPath || asset.relPath;
        if (candidatePath) {
          imageDataUrl = await resolveTileImageDataUrl(projectDir, candidatePath).catch(() => null);
          if (imageDataUrl) sourceKind = 'poster';
        }
      }

      const startStr = `${clip.startSec.toFixed(2)}s`;
      const endStr = `${(clip.startSec + clip.durationSec).toFixed(2)}s`;
      groupMap.get(groupName).push({
        id: clip.slot?.shotId || clip.id,
        clipId: clip.id,
        label: clip.name,
        timeRange: `${startStr} – ${endStr}`,
        status: clip.slot?.status || clip.status || clip.generation?.status || 'clip',
        imageDataUrl,
        sourceKind,
      });
    }

    const groups = [...groupMap.entries()].map(([name, tiles]) => ({ name, tiles }));
    const rendered = await renderContactSheetPng({
      title: project.metadata.title,
      projectSlug: slug,
      per,
      groups,
      width: sheetWidth,
      signal: c.req.raw.signal,
    });

    const runId = `${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
    const filename = `contact-sheet-${slug}-${per}-${runId}.png`;
    const absPath = path.join(thumbsDir, filename);
    await fsp.writeFile(absPath, rendered.pngBuffer);

    let copiedOutPath = absPath;
    if (typeof body?.outPath === 'string' && body.outPath.trim()) {
      const targetAbs = await resolveContainedPath(workspaceDir, body.outPath);
      await fsp.mkdir(path.dirname(targetAbs), { recursive: true });
      await fsp.writeFile(targetAbs, rendered.pngBuffer);
      copiedOutPath = targetAbs;
    }

    if (c.req.query('raw') === '1') {
      return new Response(rendered.pngBuffer, {
        status: 200,
        headers: {
          'Content-Type': 'image/png',
          'Content-Length': String(rendered.pngBuffer.byteLength),
          'Cache-Control': 'no-store',
        },
      });
    }

    return c.json({
      ok: true,
      projectSlug: slug,
      per,
      width: rendered.width,
      height: rendered.height,
      tileCount: visualClips.length,
      groupCount: groups.length,
      filename,
      relPath: `thumbs/${filename}`,
      absPath,
      outPath: copiedOutPath,
      url: `./api/projects/${encodeURIComponent(slug)}/thumbs/${encodeURIComponent(filename)}`,
      sizeBytes: rendered.pngBuffer.byteLength,
    });
  });

  app.post('/api/projects/:slug/filmstrip', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    let body = {};
    try {
      const txt = await c.req.text();
      if (txt.trim()) body = JSON.parse(txt);
    } catch {
      body = {};
    }

    let startSec = body?.startSec !== undefined ? Number(body.startSec) : undefined;
    let endSec = body?.endSec !== undefined ? Number(body.endSec) : undefined;
    if (typeof body?.range === 'string' && body.range.trim()) {
      const m = body.range.trim().match(/^(\d+(?:\.\d+)?)\s*(?:-|\.\.|:)\s*(\d+(?:\.\d+)?)$/);
      if (!m) {
        throw new HttpError(400, "Flag range must use 'a-b' seconds format (e.g. '0-2').", 'validation_error');
      }
      startSec = Number(m[1]);
      endSec = Number(m[2]);
    }
    if (startSec === undefined) startSec = 0;
    if (endSec === undefined) endSec = startSec + 2;
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec < startSec) {
      throw new HttpError(400, 'Filmstrip range requires endSec >= startSec >= 0.', 'validation_error');
    }
    const every = body?.every !== undefined ? Number(body.every) : 0.5;
    if (!Number.isFinite(every) || every <= 0) {
      throw new HttpError(400, 'Filmstrip step --every must be a positive number of seconds.', 'validation_error');
    }

    const res = await exportManager.renderFilmstripPng(slug, {
      startSec,
      endSec,
      every,
      outPath: body?.outPath,
      signal: c.req.raw.signal,
    });

    if (c.req.query('raw') === '1') {
      const pngBytes = await fsp.readFile(res.absPath);
      return new Response(pngBytes, {
        status: 200,
        headers: {
          'Content-Type': 'image/png',
          'Content-Length': String(pngBytes.byteLength),
          'Cache-Control': 'no-store',
        },
      });
    }

    return c.json(res);
  });

  app.post('/api/projects/:slug/snapshot', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    await projectStore.getProject(slug);
    let body = {};
    try {
      const txt = await c.req.text();
      if (txt.trim()) body = JSON.parse(txt);
    } catch {
      body = {};
    }
    const width = Math.max(320, Math.min(3840, Math.round(Number(body?.width || 1440))));
    const height = Math.max(240, Math.min(2160, Math.round(Number(body?.height || 900))));
    const rawTheme = String(body?.theme || 'dark').toLowerCase();
    const theme = ['dark', 'light', 'emerald'].includes(rawTheme) ? rawTheme : 'dark';

    const origin = getLoopbackOrigin();
    let targetUrl;
    if (typeof body?.url === 'string' && body.url.trim()) {
      const parsedUrl = new URL(body.url.trim());
      if (!ALLOWED_LOOPBACK_HOSTS.has(parsedUrl.hostname)) {
        throw new HttpError(403, 'Snapshot url must target localhost/127.0.0.1 only.', 'forbidden_url');
      }
      targetUrl = parsedUrl.toString();
    } else if (origin) {
      targetUrl = `${origin}/?project=${encodeURIComponent(slug)}&theme=${encodeURIComponent(theme)}`;
    } else {
      targetUrl = `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><html><body style="background:#0b0f17;color:#f8fafc;font-family:sans-serif;padding:24px"><h1>${slug}</h1><p>theme=${theme}</p></body></html>`)}`;
    }

    const captured = await captureEditorSnapshotPng({
      url: targetUrl,
      width,
      height,
      theme,
      signal: c.req.raw.signal,
    });

    const projectDir = await projectStore.getProjectDir(slug);
    const thumbsDir = await resolveContainedPath(projectDir, 'thumbs');
    await fsp.mkdir(thumbsDir, { recursive: true });
    const runId = `${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
    const filename = `snapshot-${slug}-${theme}-${runId}.png`;
    const absPath = path.join(thumbsDir, filename);
    await fsp.writeFile(absPath, captured.pngBuffer);

    let copiedOutPath = absPath;
    if (typeof body?.outPath === 'string' && body.outPath.trim()) {
      const targetAbs = await resolveContainedPath(workspaceDir, body.outPath);
      await fsp.mkdir(path.dirname(targetAbs), { recursive: true });
      await fsp.writeFile(targetAbs, captured.pngBuffer);
      copiedOutPath = targetAbs;
    }

    if (c.req.query('raw') === '1') {
      return new Response(captured.pngBuffer, {
        status: 200,
        headers: {
          'Content-Type': 'image/png',
          'Content-Length': String(captured.pngBuffer.byteLength),
          'Cache-Control': 'no-store',
        },
      });
    }

    return c.json({
      ok: true,
      projectSlug: slug,
      theme,
      width: captured.width,
      height: captured.height,
      filename,
      relPath: `thumbs/${filename}`,
      absPath,
      outPath: copiedOutPath,
      url: `./api/projects/${encodeURIComponent(slug)}/thumbs/${encodeURIComponent(filename)}`,
      sizeBytes: captured.pngBuffer.byteLength,
    });
  });

  app.get('/api/projects/:slug/thumbs/:filename', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const filename = c.req.param('filename');
    if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..')) {
      throw new HttpError(403, 'Invalid thumbnail filename', 'path_traversal');
    }
    const projectDir = await projectStore.getProjectDir(slug);
    const filePath = await resolveContainedPath(projectDir, 'thumbs', filename);
    return createRangeResponse(c.req.raw, filePath);
  });

  // --------------------------------------------------------------------------
  // Media Import, Upload, Inbox Import, Probe, HTTP 206 Range Streaming, Thumbs & Waveforms
  // --------------------------------------------------------------------------

  app.post('/api/projects/:slug/media/upload', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    await projectStore.getProject(slug);

    const contentType = c.req.header('content-type') || '';
    const actor = extractActorFromHeaders(c, 'owner');
    let buffer;
    let filename = 'upload.bin';
    let fileMime = '';
    let kindHint;

    if (contentType.includes('multipart/form-data')) {
      const formData = await c.req.formData();
      let fileField = formData.get('file');
      if (!fileField || typeof fileField === 'string') {
        for (const [, value] of formData.entries()) {
          if (value && typeof value !== 'string') {
            fileField = value;
            break;
          }
        }
      }
      if (!fileField || typeof fileField === 'string') {
        throw new HttpError(400, 'Multipart upload missing file field', 'missing_file');
      }
      filename = String(formData.get('name') || fileField.name || 'upload.bin');
      fileMime = fileField.type || '';
      const rawKind = formData.get('kind');
      if (typeof rawKind === 'string' && rawKind.length > 0) kindHint = rawKind;
      buffer = Buffer.from(await fileField.arrayBuffer());
    } else {
      filename = c.req.header('x-filename') || 'upload.bin';
      fileMime = contentType.split(';')[0].trim();
      kindHint = c.req.header('x-media-kind') || undefined;
      buffer = Buffer.from(await c.req.arrayBuffer());
    }

    if (!buffer || buffer.byteLength === 0) {
      throw new HttpError(400, 'Uploaded file is empty', 'empty_file');
    }

    const result = await saveUploadedMedia({
      projectStore,
      sseHub,
      slug,
      buffer,
      filename,
      contentType: fileMime,
      kindHint,
      actor,
      maxImportBytes,
    });
    return c.json(result, result.duplicate ? 200 : 201);
  });

  app.post('/api/projects/:slug/media/import', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    await projectStore.getProject(slug);
    const body = await readJsonBody(c);
    const actor = ActorSchema.safeParse(body?.actor).success
      ? body.actor
      : extractActorFromHeaders(c, 'agent');
    const result = await importWorkspaceMedia({
      projectStore,
      sseHub,
      slug,
      sourcePath: body?.sourcePath,
      name: body?.name,
      kindHint: body?.kind,
      actor,
      maxImportBytes,
    });
    return c.json(result, result.duplicate ? 200 : 201);
  });

  app.post('/api/projects/:slug/media/import-batch', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    await projectStore.getProject(slug);
    const body = await readJsonBody(c);
    const actor = ActorSchema.safeParse(body?.actor).success
      ? body.actor
      : extractActorFromHeaders(c, 'agent');
    const result = await importWorkspaceMediaBatch({
      projectStore,
      sseHub,
      slug,
      paths: body?.paths,
      kindHint: body?.kind,
      actor,
      maxImportBytes,
      concurrency: body?.concurrency,
    });
    return c.json(result, result.imported.length > 0 ? 201 : 200);
  });

  app.post('/api/projects/:slug/media/import-inbox', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    await projectStore.getProject(slug);
    const body = await readJsonBody(c);
    const paths = Array.isArray(body?.paths)
      ? body.paths
      : Array.isArray(body?.files)
        ? body.files
        : typeof body?.path === 'string'
          ? [body.path]
          : [];
    const actor = ActorSchema.safeParse(body?.actor).success
      ? body.actor
      : extractActorFromHeaders(c, 'owner');
    const result = await importInboxMedia({
      projectStore,
      sseHub,
      slug,
      paths,
      actor,
      kindHint: body?.kind,
      maxImportBytes,
    });
    const status = result.imported.length > 0 ? 201 : 200;
    return c.json(result, status);
  });

  async function resolveProjectMediaAssetFile(slug, mediaId) {
    try {
      return await resolveMediaAssetFile(projectStore, slug, mediaId);
    } catch (err) {
      if (!(err instanceof HttpError) || err.code !== 'file_not_found') {
        throw err;
      }
      const project = await projectStore.getProject(slug);
      const asset = project.mediaBin.find((a) => a.id === mediaId);
      if (!asset) throw err;
      const cfg = await configStore.getConfig().catch(() => ({ libraries: [] }));
      const absPath = await resolveAppLinkedMediaFile({
        project,
        asset,
        libraries: cfg?.libraries || [],
        workspaceDir,
      });
      if (!absPath) throw err;
      const projectDir = await projectStore.getProjectDir(slug);
      return { project, asset, absPath, projectDir };
    }
  }

  app.get('/api/projects/:slug/media/:id/probe', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const mediaId = c.req.param('id');
    const { absPath } = await resolveProjectMediaAssetFile(slug, mediaId);
    const probed = await probeMediaFile(absPath, mediaId);
    return c.json({
      mediaId: probed.mediaId,
      durationSec: probed.durationSec,
      width: probed.width,
      height: probed.height,
      fps: probed.fps,
      hasAudio: probed.hasAudio,
      codecVideo: probed.codecVideo,
      codecAudio: probed.codecAudio,
      sampleRate: probed.sampleRate,
      channels: probed.channels,
      bitRate: probed.bitRate,
    });
  });

  const handleMediaStream = async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const mediaId = c.req.param('id');
    const { asset, absPath } = await resolveProjectMediaAssetFile(slug, mediaId);
    return createRangeResponse(c.req.raw, absPath, { contentType: asset.mimeType });
  };
  app.get('/api/projects/:slug/media/:id/stream', handleMediaStream);
  app.on('HEAD', '/api/projects/:slug/media/:id/stream', handleMediaStream);

  app.get('/api/projects/:slug/media/:id/thumb', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const mediaId = c.req.param('id');
    const sprite = c.req.query('sprite') === '1' || c.req.query('sprite') === 'true';
    const { asset, absPath, projectDir } = await resolveProjectMediaAssetFile(slug, mediaId);

    const thumbRel = sprite
      ? `thumbs/${mediaId}.sprite.jpg`
      : asset.thumbRelPath || `thumbs/${mediaId}.jpg`;
    const thumbAbs = await resolveContainedPath(projectDir, thumbRel);

    try {
      await fsp.access(thumbAbs);
    } catch {
      if (asset.kind === 'audio' || asset.kind === 'html_scene') {
        throw new HttpError(404, `No thumbnail available for ${asset.kind} asset '${mediaId}'`, 'thumb_unavailable');
      }
      await generateThumbnail(absPath, thumbAbs, {
        kind: asset.kind,
        durationSec: asset.durationSec ?? 0,
        sprite,
      });
    }

    return createRangeResponse(c.req.raw, thumbAbs, { contentType: 'image/jpeg' });
  });

  app.get('/api/projects/:slug/media/:id/waveform', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const mediaId = c.req.param('id');
    const { asset, absPath, projectDir } = await resolveProjectMediaAssetFile(slug, mediaId);

    const waveRel = asset.waveformRelPath || `waveforms/${mediaId}.peaks.json`;
    const waveAbs = await resolveContainedPath(projectDir, waveRel);

    try {
      const raw = await fsp.readFile(waveAbs, 'utf8');
      return c.json(JSON.parse(raw));
    } catch {
      const payload = await generateWaveformPeaks(absPath, waveAbs, {
        mediaId,
        durationSec: asset.durationSec ?? 0,
      });
      return c.json(payload);
    }
  });

  // --------------------------------------------------------------------------
  // HTML / WebGL 3D Scene Registry & Asset Serving
  // --------------------------------------------------------------------------

  app.get('/api/projects/:slug/scenes', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const project = await projectStore.getProject(slug);
    const scenes = project.mediaBin.filter((a) => a.kind === 'html_scene');
    return c.json({ scenes });
  });

  app.post('/api/projects/:slug/scenes/register', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const body = await readJsonBody(c);
    const result = await registerSceneAsset(projectStore, sseHub, slug, body);
    return c.json(result, 201);
  });

  const handleSceneAsset = async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const sceneId = c.req.param('sceneId');
    const urlPath = new URL(c.req.url).pathname;
    const prefix = `/api/projects/${encodeURIComponent(slug)}/scenes/${encodeURIComponent(sceneId)}`;
    const rawPrefix = `/api/projects/${slug}/scenes/${sceneId}`;
    let subPath = 'index.html';
    try {
      if (urlPath.startsWith(prefix + '/')) {
        subPath = decodeURIComponent(urlPath.slice(prefix.length + 1));
      } else if (urlPath.startsWith(rawPrefix + '/')) {
        subPath = decodeURIComponent(urlPath.slice(rawPrefix.length + 1));
      }
    } catch {
      throw new HttpError(400, 'Malformed percent-encoding in scene asset path', 'invalid_uri');
    }
    const filePath = await resolveSceneAssetFile(projectStore, slug, sceneId, subPath);
    return createRangeResponse(c.req.raw, filePath);
  };
  app.get('/api/projects/:slug/scenes/:sceneId', handleSceneAsset);
  app.get('/api/projects/:slug/scenes/:sceneId/*', handleSceneAsset);
  app.on('HEAD', '/api/projects/:slug/scenes/:sceneId', handleSceneAsset);
  app.on('HEAD', '/api/projects/:slug/scenes/:sceneId/*', handleSceneAsset);

  // --------------------------------------------------------------------------
  // Captions (.srt export & .srt/.vtt import)
  // --------------------------------------------------------------------------

  app.get('/api/projects/:slug/captions/:trackFile', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const trackFile = c.req.param('trackFile');
    const trackId = trackFile.replace(/\.srt$/i, '');
    const project = await projectStore.getProject(slug);
    const track =
      project.captions.tracks.find((t) => t.id === trackId) ??
      project.captions.tracks[0];
    if (!track) {
      throw new HttpError(404, `Caption track '${trackId}' not found`, 'caption_track_not_found');
    }
    const srt = cuesToSrt(track.cues);
    return new Response(srt, {
      status: 200,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': `inline; filename="${track.id}.srt"`,
        'Cache-Control': 'no-store',
      },
    });
  });

  app.post('/api/projects/:slug/captions/import', async (c) => {
    const slug = assertValidSlug(c.req.param('slug'));
    const body = await readJsonBody(c);
    const parsed = ImportCaptionsRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new HttpError(400, 'Invalid captions import payload', 'validation_error', parsed.error.flatten());
    }
    const { trackId, language, label, content, format } = parsed.data;
    const cues = parseCaptionsText(content, format);

    await projectStore.mutateProject(slug, (draft) => {
      const idx = draft.captions.tracks.findIndex((t) => t.id === trackId);
      if (idx >= 0) {
        draft.captions.tracks[idx] = {
          ...draft.captions.tracks[idx],
          language,
          label,
          cues,
        };
      } else {
        draft.captions.tracks.push({ id: trackId, language, label, cues });
      }
      draft.captions.activeTrackId = trackId;
    });

    return c.json({
      ok: true,
      trackId,
      cueCount: cues.length,
      cues,
    });
  });

}
