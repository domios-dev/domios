import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { resolveContainedPath, resolveShotSlotPlayback } from '../projects.mjs';
import { isImageFilename, resolveMediaAssetFile, runCommandCapture } from '../media.mjs';
import { captureSingleSceneFrame } from '../capture.mjs';
import { projectUsesGeneralizedCompositing, renderCompositedVideoTrack } from '../compositing-export.mjs';
import { computeMusicLockState } from './presets.mjs';
import { escapeFilterPath, resolveSystemFontFile, escapeDrawtext, cssColorToFfmpeg } from './helpers.mjs';
import { isImageAsset } from './assets.mjs';

export const previewMethods = {
  /**
   * Renders a single PNG frame of `project` at `timeSec` and optional `aspect`
   * ('16:9'|'9:16'|'4:5'|'1:1'). Fast path for HTML scenes (Playwright single-frame
   * capture) and video/image/canvas clips (FFmpeg single-frame extract/slate).
   */
  async renderFramePng(slug, { timeSec = 0, aspect = null, theme = null, signal = undefined } = {}) {
    const project = await this.projectStore.getProject(slug);
    const chosenAspect =
      aspect && ['16:9', '9:16', '4:5', '1:1'].includes(aspect)
        ? aspect
        : project.metadata.canvas?.aspectRatio || '16:9';
    const dims =
      chosenAspect === '9:16'
        ? { width: 1080, height: 1920 }
        : chosenAspect === '4:5'
          ? { width: 1080, height: 1350 }
          : chosenAspect === '1:1'
            ? { width: 1080, height: 1080 }
            : { width: 1920, height: 1080 };
    const chosenTheme = theme || project.metadata.theme || 'dark';
    const t = Math.max(0, Number.isFinite(Number(timeSec)) ? Number(timeSec) : 0);

    const tracksById = new Map(project.timeline.tracks.map((tr) => [tr.id, tr]));
    const mediaById = new Map(project.mediaBin.map((a) => [a.id, a]));

    // Find active visual clips at time `t`, ordered bottom-to-top
    const activeClips = project.timeline.clips
      .filter((clip) => {
        const tr = tracksById.get(clip.trackId);
        if (!tr || !tr.visible || tr.kind === 'audio') return false;
        return t >= clip.startSec - 1e-4 && t <= clip.startSec + clip.durationSec + 1e-4;
      })
      .sort((a, b) => (tracksById.get(a.trackId)?.order ?? 0) - (tracksById.get(b.trackId)?.order ?? 0));

    // 1. Prefer HTML/WebGL scene capture if an html_scene clip is active at t
    const sceneClip = [...activeClips].reverse().find((c) => {
      const asset = c.mediaId ? mediaById.get(c.mediaId) : null;
      return asset && asset.kind === 'html_scene' && !String(asset.relPath || '').startsWith('builtin:');
    });

    if (sceneClip) {
      const asset = mediaById.get(sceneClip.mediaId);
      const sceneId = asset.sceneId || asset.id.replace(/^scene_/, '');
      const entryName = path.basename(asset.relPath || 'index.html');
      const origin = this.getLoopbackOrigin();
      let sceneUrl;
      if (origin) {
        sceneUrl = `${origin}/api/projects/${encodeURIComponent(slug)}/scenes/${encodeURIComponent(sceneId)}/${encodeURIComponent(entryName)}`;
      } else {
        const { absPath } = await resolveMediaAssetFile(this.projectStore, slug, asset.id);
        sceneUrl = new URL(`file:///${absPath.replace(/\\/g, '/')}`).href;
      }
      const localT = sceneClip.inSec + Math.max(0, t - sceneClip.startSec) * (sceneClip.playbackRate || 1);
      const pngBuf = await captureSingleSceneFrame({
        sceneUrl,
        width: dims.width,
        height: dims.height,
        timeSec: localT,
        theme: chosenTheme,
        props: { ...(asset.defaultProps || {}), ...(sceneClip.sceneProps || {}) },
        signal,
      });
      if (pngBuf && pngBuf.length > 0) return pngBuf;
    }

    // 2. Otherwise render single frame from top active video/image clip or canvas slate via ffmpeg
    const projectDir = await this.projectStore.getProjectDir(slug);
    const tmpDir = await resolveContainedPath(projectDir, 'renders', `.frame-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`);
    await fsp.mkdir(tmpDir, { recursive: true });
    const outPng = path.join(tmpDir, 'frame.png');

    try {
      if (activeClips.length > 0 && projectUsesGeneralizedCompositing(project)) {
        const compMkv = path.join(tmpDir, 'frame_comp.mkv');
        const frameFps = project.metadata.fps || 24;
        const frameDur = Math.max(1 / frameFps, 0.05);
        await renderCompositedVideoTrack({
          projectStore: this.projectStore,
          project,
          activeVisualClips: activeClips,
          mediaById,
          windowStart: t,
          windowEnd: t + frameDur,
          durationSec: frameDur,
          width: dims.width,
          height: dims.height,
          fps: frameFps,
          theme: chosenTheme,
          outPath: compMkv,
          tmpDir,
          threads: 2,
          signal,
        });
        const extRes = await runCommandCapture(
          'ffmpeg',
          ['-y', '-v', 'error', '-threads', '2', '-i', compMkv, '-frames:v', '1', outPng],
          { signal, timeoutMs: 30_000 },
        );
        if (extRes.exitCode === 0) {
          return await fsp.readFile(outPng);
        }
      }

      const mediaClip = [...activeClips].reverse().find((c) => {
        const asset = c.mediaId ? mediaById.get(c.mediaId) : null;
        return asset && (asset.kind === 'video' || asset.kind === 'image' || asset.kind === 'generated' || asset.kind === 'reference');
      });

      if (mediaClip) {
        const { absPath } = await resolveMediaAssetFile(this.projectStore, slug, mediaClip.mediaId);
        const asset = mediaById.get(mediaClip.mediaId);
        const localT = mediaClip.inSec + Math.max(0, t - mediaClip.startSec) * (mediaClip.playbackRate || 1);
        const vf = `scale=${dims.width}:${dims.height}:force_original_aspect_ratio=decrease,pad=${dims.width}:${dims.height}:(ow-iw)/2:(oh-ih)/2:color=0x0b0f17`;
        const args =
          isImageAsset(asset, absPath)
            ? ['-y', '-v', 'error', '-threads', '2', '-i', absPath, '-vf', vf, '-frames:v', '1', outPng]
            : ['-y', '-v', 'error', '-threads', '2', '-ss', localT.toFixed(3), '-i', absPath, '-vf', vf, '-frames:v', '1', outPng];
        const res = await runCommandCapture('ffmpeg', args, { signal, timeoutMs: 30_000 });
        if (res.exitCode === 0) {
          return await fsp.readFile(outPng);
        }
      }

      // Fallback: deterministic slate PNG at target aspect ratio
      const bgHex = cssColorToFfmpeg(project.metadata.canvas?.backgroundColor || '#0b0f17');
      const res = await runCommandCapture(
        'ffmpeg',
        [
          '-y',
          '-v',
          'error',
          '-threads',
          '2',
          '-f',
          'lavfi',
          '-i',
          `color=c=${bgHex}:s=${dims.width}x${dims.height}:d=0.1`,
          '-frames:v',
          '1',
          outPng,
        ],
        { signal, timeoutMs: 20_000 },
      );
      if (res.exitCode !== 0) {
        throw new Error(`Failed to render frame PNG: ${res.stderr}`);
      }
      return await fsp.readFile(outPng);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  },

  /**
   * Exports an always-current rough-cut proxy MP4 (<= 540p, -threads 2, libx264 ultrafast)
   * resolving EVERY shot slot via selected take -> greyscale guide pass -> slate card
   * alongside locked music. Never blocked by unrendered or held slots.
   */
  async startRoughCutExport(slug, options = {}) {
    const project = await this.projectStore.getProject(slug);
    const ar = project.metadata.canvas?.aspectRatio || '16:9';
    const fps = Math.max(12, Math.min(30, Number(options.fps || project.metadata.fps || 24)));
    const runId = `${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
    const roughJobId = `rough_${runId}`;
    const startedAt = new Date().toISOString();
    const roughJob = {
      jobId: roughJobId,
      projectSlug: slug,
      projectTitle: project.metadata.title,
      projectRevision: project.metadata.revision,
      preset: 'rough_cut',
      renderCategory: 'preview',
      destinationId: 'rough_cut',
      destinationName: 'Rough cut',
      aspect: ar,
      fps,
      status: 'encoding',
      phase: 'Encoding rough cut',
      progressPct: 10,
      etaSeconds: 0,
      logs: [],
      outputs: [],
      createdAt: startedAt,
      updatedAt: startedAt,
    };
    this.jobs.set(roughJobId, roughJob);
    this.emitJobEvent(roughJob, 'export_progress');

    void this.exportRoughCut(slug, { ...options, existingRunId: runId, existingJob: roughJob }).catch(() => {
      // Failure state is already recorded & emitted on roughJob inside exportRoughCut
    });

    return {
      ok: true,
      jobId: roughJobId,
      status: roughJob.status,
      job: roughJob,
    };
  },

  async exportRoughCut(
    slug,
    {
      width: reqW = undefined,
      height: reqH = undefined,
      fps: reqFps = undefined,
      startSec = undefined,
      endSec = undefined,
      outPath = undefined,
      signal = undefined,
      existingRunId = undefined,
      existingJob = undefined,
    } = {},
  ) {
    const project = await this.projectStore.getProject(slug);
    const projectDir = await this.projectStore.getProjectDir(slug);
    const rendersDir = await resolveContainedPath(projectDir, 'renders');
    await fsp.mkdir(rendersDir, { recursive: true });

    const ar = project.metadata.canvas?.aspectRatio || '16:9';
    let defaultW = 640;
    let defaultH = 360;
    if (ar === '9:16') {
      defaultW = 304;
      defaultH = 540;
    } else if (ar === '4:5') {
      defaultW = 432;
      defaultH = 540;
    } else if (ar === '1:1') {
      defaultW = 540;
      defaultH = 540;
    }

    const width = Math.max(64, Math.min(960, Math.round(Number(reqW || defaultW) / 2) * 2));
    const height = Math.max(64, Math.min(540, Math.round(Number(reqH || defaultH) / 2) * 2));
    const fps = Math.max(12, Math.min(30, Number(reqFps || project.metadata.fps || 24)));

    const clipEndMax = project.timeline.clips.reduce(
      (max, clip) => Math.max(max, clip.startSec + clip.durationSec),
      0,
    );
    const windowStart = startSec ?? 0;
    const defaultEnd = clipEndMax > 0 ? clipEndMax : Math.min(project.metadata.durationSec || 2, 5);
    const windowEnd = endSec ?? Math.max(windowStart + 0.5, defaultEnd);
    const durationSec = Math.max(0.25, Number((windowEnd - windowStart).toFixed(3)));

    const tracksById = new Map(project.timeline.tracks.map((t) => [t.id, t]));
    const mediaById = new Map(project.mediaBin.map((a) => [a.id, a]));

    const activeVisualClips = project.timeline.clips
      .filter((clip) => {
        const track = tracksById.get(clip.trackId);
        if (!track || !track.visible || track.kind === 'audio') return false;
        return clip.startSec + clip.durationSec > windowStart && clip.startSec < windowEnd;
      })
      .sort((a, b) => {
        const ta = tracksById.get(a.trackId);
        const tb = tracksById.get(b.trackId);
        const orderDiff = (ta?.order ?? 0) - (tb?.order ?? 0);
        if (orderDiff !== 0) return orderDiff;
        if (a.trackId !== b.trackId) return String(a.trackId).localeCompare(String(b.trackId));
        return a.startSec - b.startSec;
      });

    const anySoloAudio = project.timeline.tracks.some((t) => t.kind === 'audio' && t.solo);
    const activeAudioClips = project.timeline.clips.filter((clip) => {
      if (clip.muted || clip.volume <= 0) return false;
      const track = tracksById.get(clip.trackId);
      if (!track || track.muted) return false;
      if (track.kind === 'audio' && anySoloAudio && !track.solo) return false;
      if (clip.startSec + clip.durationSec <= windowStart || clip.startSec >= windowEnd) return false;
      if (!clip.mediaId) return false;
      const asset = mediaById.get(clip.mediaId);
      if (!asset) return false;
      return asset.kind === 'audio' || (asset.kind === 'video' && asset.hasAudio);
    });

    const runId = existingRunId || `${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
    const roughJobId = existingJob?.jobId || `rough_${runId}`;
    const startedAt = existingJob?.createdAt || new Date().toISOString();
    const roughJob = existingJob || {
      jobId: roughJobId,
      projectSlug: slug,
      projectTitle: project.metadata.title,
      projectRevision: project.metadata.revision,
      preset: 'rough_cut',
      renderCategory: 'preview',
      destinationId: 'rough_cut',
      destinationName: 'Rough cut',
      aspect: ar,
      fps,
      durationSec,
      status: 'encoding',
      phase: 'Encoding rough cut',
      progressPct: 15,
      etaSeconds: 0,
      logs: [],
      outputs: [],
      createdAt: startedAt,
      updatedAt: startedAt,
    };
    roughJob.durationSec = durationSec;
    roughJob.fps = fps;
    roughJob.aspect = ar;
    roughJob.status = 'encoding';
    roughJob.phase = 'Encoding rough cut';
    roughJob.progressPct = Math.max(roughJob.progressPct || 0, 15);
    roughJob.updatedAt = new Date().toISOString();
    this.jobs.set(roughJobId, roughJob);
    this.emitJobEvent(roughJob, 'export_progress');

    const tmpDir = await resolveContainedPath(rendersDir, `.tmp-roughcut-${runId}`);
    await fsp.mkdir(tmpDir, { recursive: true });

    const resolveSlotFileOnDisk = async (relOrPath) => {
      if (!relOrPath || typeof relOrPath !== 'string') return null;
      for (const root of [projectDir, this.projectStore.workspaceDir]) {
        try {
          const abs = await resolveContainedPath(root, relOrPath);
          const st = await fsp.stat(abs);
          if (st.isFile()) return abs;
        } catch {
          // try next root
        }
      }
      return null;
    };

    try {
      const bgHex = cssColorToFfmpeg(project.metadata.canvas?.backgroundColor, '0x0b0f17');
      const inputArgs = [
        '-y',
        '-v',
        'error',
        '-threads',
        '2',
        '-f',
        'lavfi',
        '-i',
        `color=c=${bgHex}:s=${width}x${height}:r=${fps}:d=${durationSec.toFixed(3)}`,
      ];
      const filterParts = ['[0:v]format=gbrp[base0]'];
      let currentLayer = 'base0';
      let nextInputIdx = 1;
      let layerSeq = 0;
      const slotSummary = [];
      const fontFile = resolveSystemFontFile();
      const fontPrefix = fontFile ? `fontfile='${escapeFilterPath(fontFile)}':` : '';
      const slateFontSize = Math.max(12, Math.round(height * 0.065));
      const badgeFontSize = Math.max(10, Math.round(height * 0.05));

      for (const clip of activeVisualClips) {
        const clipWinStart = Math.max(windowStart, clip.startSec);
        const clipWinEnd = Math.min(windowEnd, clip.startSec + clip.durationSec);
        const visibleDur = Math.max(1 / fps, clipWinEnd - clipWinStart);
        const relStart = Math.max(0, clipWinStart - windowStart);
        const relEnd = relStart + visibleDur;
        const enableRange = `between(t,${relStart.toFixed(3)},${relEnd.toFixed(3)})`;

        if (clip.slot) {
          const playback = resolveShotSlotPlayback(clip, project.mediaBin);
          let resolvedMode = playback.mode;
          let resolvedAbsPath = playback.path ? await resolveSlotFileOnDisk(playback.path) : null;

          // Graceful fallback if take/guide path isn't on disk yet
          if (resolvedMode === 'take' && !resolvedAbsPath) {
            const guide = (clip.slot.guidePasses || []).find((g) => g?.path);
            const guideAbs = guide ? await resolveSlotFileOnDisk(guide.path) : null;
            if (guideAbs) {
              resolvedMode = 'guide';
              resolvedAbsPath = guideAbs;
            } else {
              resolvedMode = 'slate';
            }
          } else if (resolvedMode === 'guide' && !resolvedAbsPath) {
            resolvedMode = 'slate';
          }

          slotSummary.push({
            clipId: clip.id,
            shotId: clip.slot.shotId,
            cutIndex: clip.slot.cutIndex ?? null,
            status: clip.slot.status,
            mode: resolvedMode,
            isGrey: resolvedMode === 'guide',
            label: playback.label,
          });

          const idx = nextInputIdx++;
          const clipLabel = `slot_${idx}`;
          const nextLayer = `base${++layerSeq}`;

          if (resolvedMode === 'slate' || !resolvedAbsPath) {
            const slateColor = clip.slot.status === 'hold' ? '0x3b1d24' : '0x1e293b';
            inputArgs.push(
              '-f',
              'lavfi',
              '-i',
              `color=c=${slateColor}:s=${width}x${height}:r=${fps}:d=${visibleDur.toFixed(3)}`,
            );
            const titleText = escapeDrawtext(
              `${clip.slot.shotId} [${clip.slot.status.toUpperCase()}] ${clip.slot.gridFrames}f`,
            );
            const subText = escapeDrawtext(
              clip.slot.status === 'hold'
                ? `HOLD: ${clip.slot.holdReason || clip.slot.ownerNote || 'held'}`
                : playback.label,
            );
            filterParts.push(
              `[${idx}:v]format=rgba,drawtext=${fontPrefix}text='${titleText}':fontsize=${slateFontSize}:fontcolor=0xf8fafc:x=(w-text_w)/2:y=(h-text_h)/2-${Math.round(slateFontSize * 0.7)},drawtext=${fontPrefix}text='${subText}':fontsize=${badgeFontSize}:fontcolor=0x94a3b8:x=(w-text_w)/2:y=(h-text_h)/2+${Math.round(slateFontSize * 0.7)},setpts=PTS+${relStart.toFixed(3)}/TB,format=gbrp[${clipLabel}]`,
              `[${currentLayer}][${clipLabel}]blend=all_expr='B':enable='${enableRange}':eof_action=pass[${nextLayer}]`,
            );
          } else {
            const isImg = isImageFilename(resolvedAbsPath);
            if (isImg) {
              inputArgs.push('-loop', '1', '-t', visibleDur.toFixed(3), '-i', resolvedAbsPath);
            } else {
              const trimStart = Math.max(0, clip.inSec + (clipWinStart - clip.startSec));
              inputArgs.push('-ss', trimStart.toFixed(3), '-t', visibleDur.toFixed(3), '-i', resolvedAbsPath);
            }
            const chain = [
              'setpts=PTS-STARTPTS',
              `scale=${width}:${height}:force_original_aspect_ratio=increase:flags=bilinear`,
              `crop=${width}:${height}`,
              `fps=${fps}`,
            ];
            if (resolvedMode === 'guide') {
              chain.push('hue=s=0', 'eq=contrast=0.95:brightness=0.02');
              const badge = escapeDrawtext(
                clip.slot.status === 'hold'
                  ? `GUIDE · ${clip.slot.shotId} [HOLD: ${clip.slot.holdReason || 'held'}]`
                  : `GUIDE · ${clip.slot.shotId}`,
              );
              chain.push(
                'format=rgba',
                `drawtext=${fontPrefix}text='${badge}':fontsize=${badgeFontSize}:fontcolor=0xf8fafc:box=1:boxcolor=0x0f172a@0.75:boxborderw=4:x=8:y=8`,
              );
            }
            chain.push(`setpts=PTS+${relStart.toFixed(3)}/TB`, 'format=gbrp');
            filterParts.push(
              `[${idx}:v]${chain.join(',')}[${clipLabel}]`,
              `[${currentLayer}][${clipLabel}]blend=all_expr='B':enable='${enableRange}':eof_action=pass[${nextLayer}]`,
            );
          }

          currentLayer = nextLayer;
          continue;
        }

        // Non-slot visual media clips
        if (!clip.mediaId) continue;
        const asset = mediaById.get(clip.mediaId);
        if (!asset || asset.kind === 'html_scene') continue;
        try {
          const { absPath } = await resolveMediaAssetFile(this.projectStore, slug, asset.id);
          const isImg = isImageAsset(asset, absPath);
          const idx = nextInputIdx++;
          if (isImg) {
            inputArgs.push('-loop', '1', '-t', visibleDur.toFixed(3), '-i', absPath);
          } else {
            const trimStart = Math.max(0, clip.inSec + (clipWinStart - clip.startSec));
            inputArgs.push('-ss', trimStart.toFixed(3), '-t', visibleDur.toFixed(3), '-i', absPath);
          }
          const clipLabel = `vis_${idx}`;
          const nextLayer = `base${++layerSeq}`;
          filterParts.push(
            `[${idx}:v]setpts=PTS-STARTPTS,scale=${width}:${height}:force_original_aspect_ratio=increase:flags=bilinear,crop=${width}:${height},fps=${fps},setpts=PTS+${relStart.toFixed(3)}/TB,format=gbrp[${clipLabel}]`,
            `[${currentLayer}][${clipLabel}]blend=all_expr='B':enable='${enableRange}':eof_action=pass[${nextLayer}]`,
          );
          currentLayer = nextLayer;
        } catch {
          // skip unreadable media in rough-cut proxy
        }
      }

      filterParts.push(`[${currentLayer}]format=yuv420p[vout]`);
      const videoOnlyPath = path.join(tmpDir, 'roughcut_video.mkv');
      const vRes = await runCommandCapture(
        'ffmpeg',
        [
          ...inputArgs,
          '-filter_complex',
          filterParts.join(';'),
          '-map',
          '[vout]',
          '-t',
          durationSec.toFixed(3),
          '-r',
          String(fps),
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          '-crf',
          '24',
          '-pix_fmt',
          'yuv420p',
          videoOnlyPath,
        ],
        { signal, timeoutMs: 120_000 },
      );
      if (vRes.exitCode !== 0) {
        throw new Error(`Rough-cut proxy video render failed: ${vRes.stderr}`);
      }

      const audioMixPath = path.join(tmpDir, 'roughcut_audio.wav');
      await this.composeAudioMix({
        slug,
        activeAudioClips,
        windowStart,
        windowEnd,
        durationSec,
        outPath: audioMixPath,
        signal,
      });

      const filename = `${slug}-rough-cut-${runId}.mp4`;
      const finalRenderPath = path.join(rendersDir, filename);
      const muxRes = await runCommandCapture(
        'ffmpeg',
        [
          '-y',
          '-v',
          'error',
          '-threads',
          '2',
          '-i',
          videoOnlyPath,
          '-i',
          audioMixPath,
          '-map',
          '0:v:0',
          '-map',
          '1:a:0',
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          '-crf',
          '26',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-b:a',
          '96k',
          '-ar',
          '48000',
          '-movflags',
          '+faststart',
          '-shortest',
          finalRenderPath,
        ],
        { signal, timeoutMs: 120_000 },
      );
      if (muxRes.exitCode !== 0) {
        throw new Error(`Rough-cut proxy mux failed: ${muxRes.stderr}`);
      }

      let copiedOutPath = finalRenderPath;
      if (outPath && typeof outPath === 'string' && outPath.trim()) {
        const targetAbs = await resolveContainedPath(this.projectStore.workspaceDir, outPath);
        await fsp.mkdir(path.dirname(targetAbs), { recursive: true });
        await fsp.copyFile(finalRenderPath, targetAbs);
        copiedOutPath = targetAbs;
      }

      const st = await fsp.stat(finalRenderPath);
      const exportedAt = new Date().toISOString();
      const posterUrl = `./api/projects/${encodeURIComponent(slug)}/renders/${encodeURIComponent(filename)}/thumb`;
      const musicLockState = computeMusicLockState(project);
      Object.assign(roughJob, {
        projectTitle: project.metadata.title,
        projectRevision: project.metadata.revision,
        aspect: ar,
        fps,
        durationSec,
        sizeBytes: st.size,
        musicLockState,
        musicLockTrack: project.musicLock?.track ?? null,
        posterUrl,
        absPath: finalRenderPath,
        relPath: `renders/${filename}`,
        rendersDirAbsPath: rendersDir,
        exportedAt,
        status: 'completed',
        phase: 'completed',
        progressPct: 100,
        etaSeconds: 0,
        outputs: [
          {
            kind: 'video',
            filename,
            relPath: `renders/${filename}`,
            absPath: finalRenderPath,
            url: `./api/projects/${encodeURIComponent(slug)}/renders/${encodeURIComponent(filename)}`,
            sizeBytes: st.size,
            mimeType: 'video/mp4',
            renderCategory: 'preview',
          },
        ],
        updatedAt: exportedAt,
        completedAt: exportedAt,
      });
      this.jobs.set(roughJobId, roughJob);
      await this.persistProjectJobs(slug);
      this.emitJobEvent(roughJob, 'export_complete');

      return {
        ok: true,
        jobId: roughJobId,
        job: roughJob,
        libraryItemId: `render_${slug}_${filename}`,
        projectSlug: slug,
        projectTitle: project.metadata.title,
        projectRevision: project.metadata.revision,
        renderCategory: 'preview',
        destinationId: 'rough_cut',
        destinationName: 'Rough cut',
        aspect: ar,
        musicLockState,
        posterUrl,
        filename,
        relPath: `renders/${filename}`,
        absPath: finalRenderPath,
        rendersDirAbsPath: rendersDir,
        outPath: copiedOutPath,
        url: `./api/projects/${encodeURIComponent(slug)}/renders/${encodeURIComponent(filename)}`,
        width,
        height,
        fps,
        durationSec,
        sizeBytes: st.size,
        exportedAt,
        slotSummary,
      };
    } catch (err) {
      roughJob.status = signal?.aborted || err?.name === 'AbortError' ? 'cancelled' : 'failed';
      roughJob.phase = roughJob.status;
      roughJob.error = err?.message || String(err);
      roughJob.updatedAt = new Date().toISOString();
      this.jobs.set(roughJobId, roughJob);
      await this.persistProjectJobs(slug).catch(() => {});
      this.emitJobEvent(roughJob, 'export_failed');
      throw err;
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  },

  /**
   * Extracts tiny proxy frames across [startSec, endSec] every `every` seconds sequentially
   * (-threads 2) and composites them into ONE horizontal PNG strip with timecode labels.
   */
  async renderFilmstripPng(
    slug,
    {
      startSec = 0,
      endSec = 2,
      every = 0.5,
      tileWidth = 160,
      tileHeight = 90,
      outPath = undefined,
      signal = undefined,
    } = {},
  ) {
    const project = await this.projectStore.getProject(slug);
    const projectDir = await this.projectStore.getProjectDir(slug);
    const thumbsDir = await resolveContainedPath(projectDir, 'thumbs');
    await fsp.mkdir(thumbsDir, { recursive: true });

    const s0 = Math.max(0, Number.isFinite(Number(startSec)) ? Number(startSec) : 0);
    const s1 = Math.max(s0, Number.isFinite(Number(endSec)) ? Number(endSec) : s0 + 2);
    const step = Math.max(0.05, Number.isFinite(Number(every)) ? Number(every) : 0.5);

    const timestamps = [];
    const MAX_FRAMES = 40;
    for (let t = s0; t <= s1 + 1e-6 && timestamps.length < MAX_FRAMES; t += step) {
      timestamps.push(Number(t.toFixed(3)));
    }
    if (timestamps.length === 0) timestamps.push(s0);

    const tw = Math.max(64, Math.min(320, Math.round(Number(tileWidth) / 2) * 2));
    const th = Math.max(36, Math.min(240, Math.round(Number(tileHeight) / 2) * 2));
    const runId = `${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
    const tmpDir = await resolveContainedPath(thumbsDir, `.tmp-filmstrip-${runId}`);
    await fsp.mkdir(tmpDir, { recursive: true });

    const formatTc = (sec) => {
      const m = Math.floor(sec / 60);
      const s = (sec % 60).toFixed(1).padStart(4, '0');
      return `${String(m).padStart(2, '0')}:${s}`;
    };

    const tracksById = new Map((project.timeline?.tracks || []).map((tr) => [tr.id, tr]));
    const mediaById = new Map((project.mediaBin || []).map((a) => [a.id, a]));
    const bgHex = cssColorToFfmpeg(project.metadata.canvas?.backgroundColor || '#0b0f17');
    const fontFile = resolveSystemFontFile();
    const fontPrefix = fontFile ? `fontfile='${escapeFilterPath(fontFile)}':` : '';

    try {
      const framePaths = [];

      // Strictly sequential frame extraction with -threads 2 (resource-safe!)
      for (let i = 0; i < timestamps.length; i++) {
        const t = timestamps[i];
        const frameOut = path.join(tmpDir, `f_${String(i).padStart(3, '0')}.png`);
        const tcText = escapeDrawtext(formatTc(t));
        const labelFilter = `drawtext=${fontPrefix}text='${tcText}':fontsize=12:fontcolor=0xf8fafc:box=1:boxcolor=0x0f172a@0.8:boxborderw=3:x=4:y=h-18`;

        const activeClips = (project.timeline?.clips || [])
          .filter((clip) => {
            const tr = tracksById.get(clip.trackId);
            if (!tr || !tr.visible || tr.kind === 'audio') return false;
            return t >= clip.startSec - 1e-4 && t <= clip.startSec + clip.durationSec + 1e-4;
          })
          .sort((a, b) => (tracksById.get(a.trackId)?.order ?? 0) - (tracksById.get(b.trackId)?.order ?? 0));

        const topClip = [...activeClips].reverse().find((c) => c.mediaId || c.slot);
        let extracted = false;

        if (topClip?.mediaId && mediaById.has(topClip.mediaId)) {
          const asset = mediaById.get(topClip.mediaId);
          if (asset.kind !== 'html_scene') {
            try {
              const { absPath } = await resolveMediaAssetFile(this.projectStore, slug, asset.id);
              const localT = topClip.inSec + Math.max(0, t - topClip.startSec) * (topClip.playbackRate || 1);
              const baseVf = `scale=${tw}:${th}:force_original_aspect_ratio=decrease,pad=${tw}:${th}:(ow-iw)/2:(oh-ih)/2:color=${bgHex}`;
              const vfWithLabel = `${baseVf},${labelFilter}`;
              const baseArgs = isImageAsset(asset, absPath)
                ? ['-y', '-v', 'error', '-threads', '2', '-i', absPath]
                : ['-y', '-v', 'error', '-threads', '2', '-ss', localT.toFixed(3), '-i', absPath];
              let res = await runCommandCapture('ffmpeg', [...baseArgs, '-vf', vfWithLabel, '-frames:v', '1', frameOut], {
                signal,
                timeoutMs: 25_000,
              });
              if (res.exitCode !== 0) {
                res = await runCommandCapture('ffmpeg', [...baseArgs, '-vf', baseVf, '-frames:v', '1', frameOut], {
                  signal,
                  timeoutMs: 25_000,
                });
              }
              if (res.exitCode === 0) extracted = true;
            } catch {
              extracted = false;
            }
          }
        }

        if (!extracted) {
          const slateColor = topClip?.slot?.status === 'hold' ? '0x3b1d24' : '0x1e293b';
          const clipTag = topClip ? escapeDrawtext(topClip.slot?.shotId || topClip.name || topClip.id) : '';
          const slateVf = clipTag
            ? `${labelFilter},drawtext=${fontPrefix}text='${clipTag}':fontsize=11:fontcolor=0xcbd5e1:x=4:y=6`
            : labelFilter;
          let res = await runCommandCapture(
            'ffmpeg',
            [
              '-y',
              '-v',
              'error',
              '-threads',
              '2',
              '-f',
              'lavfi',
              '-i',
              `color=c=${slateColor}:s=${tw}x${th}:d=0.1`,
              '-vf',
              slateVf,
              '-frames:v',
              '1',
              frameOut,
            ],
            { signal, timeoutMs: 20_000 },
          );
          if (res.exitCode !== 0) {
            res = await runCommandCapture(
              'ffmpeg',
              [
                '-y',
                '-v',
                'error',
                '-threads',
                '2',
                '-f',
                'lavfi',
                '-i',
                `color=c=${slateColor}:s=${tw}x${th}:d=0.1`,
                '-frames:v',
                '1',
                frameOut,
              ],
              { signal, timeoutMs: 20_000 },
            );
          }
          if (res.exitCode !== 0) {
            throw new Error(`Filmstrip frame extraction failed at t=${t}s: ${res.stderr}`);
          }
        }

        framePaths.push(frameOut);
      }

      const filename = `filmstrip-${slug}-${runId}.png`;
      const finalAbsPath = path.join(thumbsDir, filename);

      if (framePaths.length === 1) {
        await fsp.copyFile(framePaths[0], finalAbsPath);
      } else {
        const inputs = [];
        for (const fp of framePaths) {
          inputs.push('-i', fp);
        }
        const stackRes = await runCommandCapture(
          'ffmpeg',
          [
            '-y',
            '-v',
            'error',
            '-threads',
            '2',
            ...inputs,
            '-filter_complex',
            `hstack=inputs=${framePaths.length}`,
            '-frames:v',
            '1',
            finalAbsPath,
          ],
          { signal, timeoutMs: 30_000 },
        );
        if (stackRes.exitCode !== 0) {
          throw new Error(`Filmstrip composite failed: ${stackRes.stderr}`);
        }
      }

      let copiedOutPath = finalAbsPath;
      if (outPath && typeof outPath === 'string' && outPath.trim()) {
        const targetAbs = await resolveContainedPath(this.projectStore.workspaceDir, outPath);
        await fsp.mkdir(path.dirname(targetAbs), { recursive: true });
        await fsp.copyFile(finalAbsPath, targetAbs);
        copiedOutPath = targetAbs;
      }

      const pngBytes = await fsp.readFile(finalAbsPath);
      const width = pngBytes.length >= 24 ? pngBytes.readUInt32BE(16) : tw * framePaths.length;
      const height = pngBytes.length >= 24 ? pngBytes.readUInt32BE(20) : th;

      return {
        ok: true,
        projectSlug: slug,
        startSec: s0,
        endSec: s1,
        every: step,
        frameCount: framePaths.length,
        timestamps,
        width,
        height,
        filename,
        relPath: `thumbs/${filename}`,
        absPath: finalAbsPath,
        outPath: copiedOutPath,
        url: `./api/projects/${encodeURIComponent(slug)}/thumbs/${encodeURIComponent(filename)}`,
        sizeBytes: pngBytes.byteLength,
      };
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }
};
