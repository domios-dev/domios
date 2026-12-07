import fsp from 'node:fs/promises';
import path from 'node:path';
import { HttpError, atomicWriteFile, atomicWriteJson, cuesToSrt, resolveContainedPath } from '../projects.mjs';
import { resolveMediaAssetFile, runCommandCapture } from '../media.mjs';
import { HARD_25MB_LIMIT, NULL_SINK } from './constants.mjs';
import {
  PRESET_CONFIGS,
  buildMasterVideoCodecArgs,
  computeMusicLockState,
  resolveEffectivePreset,
  resolveExportDimensions,
  resolveRenderCategory,
} from './presets.mjs';
import { verifyExportedAudio } from './audio-verification.mjs';
import { computeShareBitrate } from './helpers.mjs';
import { runFfmpegWithProgress, captureSceneToIntermediateVideo, captureOverlayToIntermediateRgba } from './process.mjs';
import { BT709_COLOR_TAG_ARGS } from './color.mjs';
import { clipOverlapsWindow, resolveClipFrameWindow, resolveExportWindow } from './frame-time.mjs';
import { planCutSegments } from './segment-cache.mjs';
import { clipFreezeFrameSec } from './matte-freeze.mjs';

export const executionMethods = {
  async executeJob(job, project, req, signal) {
    const slug = project.metadata.slug;
    const projectAspect = project.metadata.canvas?.aspectRatio || '16:9';
    const presetCfg = resolveEffectivePreset(PRESET_CONFIGS[req.preset], projectAspect);
    const fps = req.fps ?? (presetCfg.mode === 'preview' ? presetCfg.defaultFps : project.metadata.fps ?? presetCfg.defaultFps);
    const { width, height } = resolveExportDimensions(presetCfg, projectAspect, req);
    const theme = req.theme ?? project.metadata.theme ?? 'dark';

    const projectDir = await this.projectStore.getProjectDir(slug);
    const rendersDir = await resolveContainedPath(projectDir, 'renders');
    const tmpDir = await resolveContainedPath(rendersDir, `.tmp-${job.jobId}`);
    await fsp.mkdir(tmpDir, { recursive: true });

    try {
      // Export window in whole frames (minimum one frame) so every cut and hold is frame-exact
      const { windowStart, windowEnd, windowStartFrame, windowEndFrame, durationSec, totalFrames } = resolveExportWindow({
        clips: project.timeline.clips,
        metadataDurationSec: project.metadata.durationSec,
        startSec: req.startSec,
        endSec: req.endSec,
        fps,
      });
      job.totalFrames = totalFrames;
      job.fps = fps;

      const tracksById = new Map(project.timeline.tracks.map((t) => [t.id, t]));
      const mediaById = new Map(project.mediaBin.map((a) => [a.id, a]));

      // Filter active clips inside [windowStart, windowEnd]
      const activeVisualClips = project.timeline.clips
        .filter((clip) => {
          const track = tracksById.get(clip.trackId);
          if (!track || !track.visible || track.kind === 'audio') return false;
          return clipOverlapsWindow(clip, windowStartFrame, windowEndFrame, fps);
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
        // A frozen clip is a still picture: its source audio never plays.
        if (clipFreezeFrameSec(clip) !== null) return false;
        const asset = mediaById.get(clip.mediaId);
        if (!asset) return false;
        return asset.kind === 'audio' || (asset.kind === 'video' && asset.hasAudio);
      });

      // Step 1: Deterministic Playwright capture for any active HTML/WebGL scenes
      const capturedScenePaths = new Map();
      const sceneClips = activeVisualClips.filter((clip) => {
        const asset = clip.mediaId ? mediaById.get(clip.mediaId) : null;
        return asset && asset.kind === 'html_scene';
      });

      if (sceneClips.length > 0) {
        job.status = 'capturing';
        job.phase = 'capturing_scenes';
        this.appendLog(job, `Capturing ${sceneClips.length} HTML/WebGL scene(s) deterministically via Playwright`);
        this.emitJobEvent(job, 'export_progress');

        const origin = this.getLoopbackOrigin();
        for (let sIdx = 0; sIdx < sceneClips.length; sIdx++) {
          const clip = sceneClips[sIdx];
          const asset = mediaById.get(clip.mediaId);
          const sceneId = asset.sceneId || asset.id.replace(/^scene_/, '');
          const entryName = path.basename(asset.relPath || 'index.html');
          let sceneUrl;
          if (origin) {
            sceneUrl = `${origin}/api/projects/${encodeURIComponent(slug)}/scenes/${encodeURIComponent(sceneId)}/${encodeURIComponent(entryName)}`;
          } else {
            const { absPath } = await resolveMediaAssetFile(this.projectStore, slug, asset.id);
            sceneUrl = new URL(`file:///${absPath.replace(/\\/g, '/')}`).href;
          }

          const sceneOut = path.join(tmpDir, `scene_${sIdx}_${clip.id}.mkv`);
          const sceneSpan = resolveClipFrameWindow(clip, { windowStart, windowEnd, fps });
          const clipCaptureDur = sceneSpan.visibleDur;
          const clipInOffset = sceneSpan.sourceInSec;

          await captureSceneToIntermediateVideo({
            sceneUrl,
            outVideoPath: sceneOut,
            width,
            height,
            fps,
            startSec: clipInOffset,
            durationSec: clipCaptureDur,
            theme,
            props: { ...(asset.defaultProps || {}), ...(clip.sceneProps || {}) },
            signal,
            onLog: (msg) => this.appendLog(job, msg),
            onProgress: (doneFrames, sceneTotal) => {
              const basePct = (sIdx / sceneClips.length) * 35;
              const slicePct = (doneFrames / Math.max(1, sceneTotal)) * (35 / sceneClips.length);
              job.progressPct = Number(Math.min(35, basePct + slicePct).toFixed(1));
              job.frame = doneFrames;
              this.emitJobEvent(job, 'export_progress');
            },
          });

          capturedScenePaths.set(clip.id, sceneOut);
        }
      }

      // Step 1b: Deterministic Playwright alpha capture for any active HTML overlay clips
      const capturedOverlayPaths = new Map();
      const overlayClips = activeVisualClips.filter((clip) => Boolean(clip.overlay?.overlayDir));
      const activeCaptionTrackForOverlay =
        project.captions.tracks.find((t) => t.id === project.captions.activeTrackId) ??
        project.captions.tracks[0] ??
        null;
      const projectCuesForOverlay = activeCaptionTrackForOverlay?.cues || [];

      if (overlayClips.length > 0) {
        job.status = 'capturing';
        job.phase = 'capturing_overlays';
        this.appendLog(job, `Capturing ${overlayClips.length} HTML overlay clip(s) with alpha via Playwright`);
        this.emitJobEvent(job, 'export_progress');

        const origin = this.getLoopbackOrigin();
        const useBlurredFillForOv = Boolean(presetCfg?.blurredFill && width === 1080 && height === 1920);
        const ovW = useBlurredFillForOv ? 1080 : width;
        const ovH = useBlurredFillForOv ? 1350 : height;
        const ovAspect = useBlurredFillForOv ? '4:5' : (presetCfg?.aspect || project.metadata.canvas?.aspectRatio || '16:9');

        for (let oIdx = 0; oIdx < overlayClips.length; oIdx++) {
          const clip = overlayClips[oIdx];
          const ov = clip.overlay;
          const entryName = ov.manifest?.entry || 'overlay.html';
          let overlayUrl;
          if (origin && ov.overlayDir.startsWith('overlays/')) {
            overlayUrl = `${origin}/api/projects/${encodeURIComponent(slug)}/overlays/${encodeURIComponent(ov.overlayId)}/${encodeURIComponent(entryName)}`;
          } else {
            let absHtml = null;
            for (const root of [projectDir, this.projectStore.workspaceDir]) {
              try {
                const cand = await resolveContainedPath(root, ov.overlayDir, entryName);
                await fsp.access(cand);
                absHtml = cand;
                break;
              } catch {
                // try next root
              }
            }
            if (!absHtml) {
              throw new HttpError(404, `Overlay HTML '${ov.overlayDir}/${entryName}' not found`, 'overlay_not_found');
            }
            overlayUrl = new URL(`file:///${absHtml.replace(/\\/g, '/')}`).href;
          }

          const ovOut = path.join(tmpDir, `overlay_${oIdx}_${clip.id}.mkv`);
          const ovSpan = resolveClipFrameWindow(clip, { windowStart, windowEnd, fps });
          const clipWindowStart = ovSpan.clipWinStart;
          const clipCaptureDur = ovSpan.visibleDur;

          await captureOverlayToIntermediateRgba({
            overlayUrl,
            outVideoPath: ovOut,
            width: ovW,
            height: ovH,
            fps,
            startSec: clipWindowStart,
            durationSec: clipCaptureDur,
            clipStartSec: clip.startSec,
            theme,
            aspect: ovAspect,
            preset: req.preset,
            params: ov.params || {},
            cues: projectCuesForOverlay,
            signal,
            onLog: (msg) => this.appendLog(job, msg),
            onProgress: (doneFrames, ovTotal) => {
              const basePct = 20 + (oIdx / overlayClips.length) * 15;
              const slicePct = (doneFrames / Math.max(1, ovTotal)) * (15 / overlayClips.length);
              job.progressPct = Number(Math.min(35, basePct + slicePct).toFixed(1));
              job.frame = doneFrames;
              this.emitJobEvent(job, 'export_progress');
            },
          });

          capturedOverlayPaths.set(clip.id, ovOut);
        }
      }

      // Step 2: Compose multi-track video timeline into intermediate MKV
      job.status = 'encoding';
      job.phase = 'compositing_video';
      this.appendLog(job, `Compositing ${activeVisualClips.length} visual clip(s) at ${width}x${height} @ ${fps}fps (${durationSec}s)`);
      this.emitJobEvent(job, 'export_progress');

      const composedVideoPath = path.join(tmpDir, 'composed.mkv');
      const segmentPlan =
        presetCfg.mode === 'master'
          ? planCutSegments({
              project,
              activeVisualClips,
              mediaById,
              windowStartFrame,
              windowEndFrame,
              fps,
              presetCfg,
              canvasWidth: width,
              canvasHeight: height,
            })
          : null;
      let segmentListPath = null;
      if (segmentPlan?.eligible) {
        const segResult = await this.renderCachedSegments({
          project,
          plan: segmentPlan,
          mediaById,
          width,
          height,
          fps,
          theme,
          presetCfg,
          projectDir,
          tmpDir,
          signal,
          onLog: (msg) => this.appendLog(job, msg),
          onProgress: (ratio) => {
            job.progressPct = Number((ratio * 70).toFixed(1));
            this.emitJobEvent(job, 'export_progress');
          },
        });
        segmentListPath = segResult.listPath;
        job.segmentCache = { hits: segResult.hits, misses: segResult.misses, evicted: segResult.evicted };
      } else {
        if (segmentPlan) this.appendLog(job, `Segment cache bypassed (${segmentPlan.reason}); rendering the full timeline`);
        await this.composeVisualTimeline({
          project,
          activeVisualClips,
          mediaById,
          capturedScenePaths,
          capturedOverlayPaths,
          windowStart,
          windowEnd,
          durationSec,
          width,
          height,
          fps,
          theme,
          presetCfg,
          outPath: composedVideoPath,
          signal,
          onProgress: ({ ratio, frame, fps: curFps, etaSeconds }) => {
            const base = sceneClips.length > 0 ? 35 : 0;
            const span = presetCfg.mode === 'poster' || presetCfg.mode === 'contact_sheet' ? 55 : 35;
            job.progressPct = Number((base + ratio * span).toFixed(1));
            job.frame = frame;
            job.fps = curFps;
            job.etaSeconds = etaSeconds;
            this.emitJobEvent(job, 'export_progress');
          },
          onLog: (msg) => this.appendLog(job, msg),
        });
      }

      // Step 3: Build Audio Mix (WAV) for video presets with loudness normalization
      const audioMixPath = path.join(tmpDir, 'audio_mix.wav');
      if (presetCfg.mode === 'master' || presetCfg.mode === 'share' || presetCfg.mode === 'preview') {
        await this.composeAudioMix({
          slug,
          activeAudioClips,
          windowStart,
          windowEnd,
          durationSec,
          targetLufs: presetCfg.targetLufs,
          truePeakDbtp: presetCfg.truePeakDbtp ?? -1,
          outPath: audioMixPath,
          signal,
          onLog: (msg) => this.appendLog(job, msg),
        });
      }

      // Step 4: Prepare Captions (.srt)
      const activeCaptionTrack =
        project.captions.tracks.find((t) => t.id === project.captions.activeTrackId) ??
        project.captions.tracks[0] ??
        null;

      const shiftedCues = (activeCaptionTrack?.cues || [])
        .filter((cue) => cue.endSec > windowStart && cue.startSec < windowEnd)
        .map((cue) => ({
          ...cue,
          startSec: Math.max(0, Number((cue.startSec - windowStart).toFixed(3))),
          endSec: Math.min(durationSec, Number((cue.endSec - windowStart).toFixed(3))),
        }))
        .filter((cue) => cue.endSec > cue.startSec + 0.02);

      const hasCaptions = shiftedCues.length > 0;
      const srtText = hasCaptions ? cuesToSrt(shiftedCues) : '';

      const baseOutputName = `${slug}-${presetCfg.fileSuffix}-${job.jobId.slice(-6)}`;
      const outputs = [];

      // Step 5: Final Preset Encoding
      if (presetCfg.mode === 'poster') {
        const posterName = `${baseOutputName}.png`;
        const posterPath = path.join(rendersDir, posterName);
        const seekSec = Math.max(0, Math.min(durationSec - 0.05, (req.posterTimeSec ?? 0) - windowStart));
        const posterRes = await runCommandCapture(
          'ffmpeg',
          ['-y', '-v', 'error', '-threads', '2', '-ss', seekSec.toFixed(3), '-i', composedVideoPath, '-frames:v', '1', posterPath],
          { signal, timeoutMs: 30_000 },
        );
        if (posterRes.exitCode !== 0) {
          throw new Error(`Poster render failed (exit ${posterRes.exitCode}): ${posterRes.stderr}`);
        }
        const st = await fsp.stat(posterPath);
        outputs.push({
          kind: 'poster',
          filename: posterName,
          relPath: `renders/${posterName}`,
          url: `./api/projects/${encodeURIComponent(slug)}/renders/${encodeURIComponent(posterName)}`,
          sizeBytes: st.size,
          mimeType: 'image/png',
        });
      } else if (presetCfg.mode === 'contact_sheet') {
        const sheetName = `${baseOutputName}.png`;
        const sheetPath = path.join(rendersDir, sheetName);
        const sampleFps = Math.max(0.25, Math.min(2, 8 / Math.max(durationSec, 1)));
        const sheetRes = await runCommandCapture(
          'ffmpeg',
          [
            '-y',
            '-v',
            'error',
            '-threads',
            '2',
            '-i',
            composedVideoPath,
            '-vf',
            `fps=${sampleFps.toFixed(3)},scale=480:270,tile=4x2`,
            '-frames:v',
            '1',
            sheetPath,
          ],
          { signal, timeoutMs: 45_000 },
        );
        if (sheetRes.exitCode !== 0) {
          throw new Error(`Contact sheet render failed (exit ${sheetRes.exitCode}): ${sheetRes.stderr}`);
        }
        const st = await fsp.stat(sheetPath);
        outputs.push({
          kind: 'contact_sheet',
          filename: sheetName,
          relPath: `renders/${sheetName}`,
          url: `./api/projects/${encodeURIComponent(slug)}/renders/${encodeURIComponent(sheetName)}`,
          sizeBytes: st.size,
          mimeType: 'image/png',
        });
      } else if (presetCfg.mode === 'gif') {
        const gifName = `${baseOutputName}.gif`;
        const gifPath = path.join(rendersDir, gifName);
        const palettePath = path.join(tmpDir, 'palette.png');
        const palRes = await runCommandCapture(
          'ffmpeg',
          ['-y', '-v', 'error', '-threads', '2', '-i', composedVideoPath, '-vf', 'fps=15,scale=720:-1:flags=lanczos,palettegen=stats_mode=diff', palettePath],
          { signal, timeoutMs: 60_000 },
        );
        if (palRes.exitCode !== 0) {
          throw new Error(`GIF palettegen failed (exit ${palRes.exitCode}): ${palRes.stderr}`);
        }
        const gifRes = await runCommandCapture(
          'ffmpeg',
          ['-y', '-v', 'error', '-threads', '2', '-i', composedVideoPath, '-i', palettePath, '-lavfi', 'fps=15,scale=720:-1:flags=lanczos[x];[x][1:v]paletteuse=dither=bayer', gifPath],
          { signal, timeoutMs: 60_000 },
        );
        if (gifRes.exitCode !== 0) {
          throw new Error(`GIF encode failed (exit ${gifRes.exitCode}): ${gifRes.stderr}`);
        }
        const st = await fsp.stat(gifPath);
        outputs.push({
          kind: 'gif',
          filename: gifName,
          relPath: `renders/${gifName}`,
          url: `./api/projects/${encodeURIComponent(slug)}/renders/${encodeURIComponent(gifName)}`,
          sizeBytes: st.size,
          mimeType: 'image/gif',
        });
      } else {
        // MP4 Video Presets: master or share/vertical/square
        job.status = 'muxing';
        job.phase = presetCfg.mode === 'master' ? 'encoding_master_mp4' : 'encoding_share_mp4';
        this.emitJobEvent(job, 'export_progress');

        const mp4Name = `${baseOutputName}.mp4`;
        const mp4Path = path.join(rendersDir, mp4Name);
        let srtPath = null;
        let srtName = null;

        if (hasCaptions) {
          srtName = `${baseOutputName}.srt`;
          srtPath = path.join(rendersDir, srtName);
          await atomicWriteFile(srtPath, srtText);
        }

        const tags = project.metadata.containerTags || {};
        const metadataArgs = [
          '-metadata',
          `title=${tags.title || project.metadata.title}`,
          '-metadata',
          `artist=${tags.creator || 'Domios Studio'}`,
          '-metadata',
          `date=${tags.year || new Date().getFullYear()}`,
          '-metadata',
          `copyright=${tags.copyright || `Copyright ${new Date().getFullYear()} Domios`}`,
        ];

        if (presetCfg.mode === 'preview') {
          const args = [
            '-y',
            '-threads',
            '2',
            '-progress',
            'pipe:1',
            '-nostats',
            '-i',
            composedVideoPath,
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
            ...BT709_COLOR_TAG_ARGS,
            '-c:a',
            'aac',
            '-b:a',
            '96k',
            '-ar',
            '48000',
            ...metadataArgs,
            '-movflags',
            '+faststart',
            '-shortest',
            mp4Path,
          ];
          await runFfmpegWithProgress(args, {
            durationSec,
            signal,
            onProgress: ({ ratio, frame, fps: curFps, etaSeconds }) => {
              job.progressPct = Number((70 + ratio * 28).toFixed(1));
              job.frame = frame;
              job.fps = curFps;
              job.etaSeconds = etaSeconds;
              this.emitJobEvent(job, 'export_progress');
            },
            onLog: (msg) => this.appendLog(job, msg),
          });
        } else if (presetCfg.mode === 'master') {
          // Cached segments are already master-encoded: stitch them by stream copy and mux audio.
          const videoInputArgs = segmentListPath
            ? ['-f', 'concat', '-safe', '0', '-i', segmentListPath]
            : ['-i', composedVideoPath];
          const args = ['-y', '-progress', 'pipe:1', '-nostats', ...videoInputArgs, '-i', audioMixPath];
          if (srtPath) {
            args.push('-sub_charenc', 'UTF-8', '-i', srtPath);
            args.push('-map', '0:v:0', '-map', '1:a:0', '-map', '2:s:0');
          } else {
            args.push('-map', '0:v:0', '-map', '1:a:0');
          }

          args.push(
            ...(segmentListPath ? ['-c:v', 'copy'] : buildMasterVideoCodecArgs({ width, height })),
            '-c:a',
            'aac',
            '-b:a',
            '192k',
            '-ar',
            '48000',
          );

          if (srtPath) {
            args.push(
              '-c:s',
              'mov_text',
              '-metadata:s:s:0',
              `language=${activeCaptionTrack?.language === 'en' ? 'eng' : (activeCaptionTrack?.language || 'eng')}`,
              '-metadata:s:s:0',
              `title=${activeCaptionTrack?.label || 'English'}`,
            );
          }

          // -shortest drops trailing frames when video is stream-copied; bound by frame count instead.
          const lengthArgs = segmentListPath ? ['-frames:v', String(totalFrames)] : ['-shortest'];
          args.push(...metadataArgs, '-movflags', '+faststart', ...lengthArgs, mp4Path);

          await runFfmpegWithProgress(args, {
            durationSec,
            signal,
            onProgress: ({ ratio, frame, fps: curFps, etaSeconds }) => {
              job.progressPct = Number((70 + ratio * 28).toFixed(1));
              job.frame = frame;
              job.fps = curFps;
              job.etaSeconds = etaSeconds;
              this.emitJobEvent(job, 'export_progress');
            },
            onLog: (msg) => this.appendLog(job, msg),
          });
        } else {
          // 2-pass <25MB share / 9:16 / 1:1 (burned captions are composited ONLY via HTML overlay clips; sidecar .srt preserved)
          const passLogPrefix = path.join(tmpDir, 'x264pass');

          let scaleFactor = 1.0;
          for (let attempt = 0; attempt < 2; attempt++) {
            const br = computeShareBitrate(durationSec, scaleFactor);
            this.appendLog(
              job,
              `2-pass encode attempt ${attempt + 1}: video=${Math.round(br.videoBps / 1000)}kbps, audio=128kbps`,
            );

            // Pass 1
            const pass1Args = [
              '-y',
              '-v',
              'error',
              '-threads',
              '2',
              '-i',
              composedVideoPath,
              '-c:v',
              'libx264',
              '-preset',
              'medium',
              '-b:v',
              String(br.videoBps),
              '-maxrate',
              String(br.maxrateBps),
              '-bufsize',
              String(br.bufsizeBps),
              '-pix_fmt',
              'yuv420p',
              '-pass',
              '1',
              '-passlogfile',
              passLogPrefix,
              '-an',
              '-f',
              'mp4',
              NULL_SINK,
            ];
            const p1 = await runCommandCapture('ffmpeg', pass1Args, { signal, timeoutMs: 300_000 });
            if (p1.exitCode !== 0) {
              throw new Error(`FFmpeg pass 1 failed: ${p1.stderr}`);
            }

            // Pass 2
            const pass2Args = [
              '-y',
              '-threads',
              '2',
              '-progress',
              'pipe:1',
              '-nostats',
              '-i',
              composedVideoPath,
              '-i',
              audioMixPath,
              '-map',
              '0:v:0',
              '-map',
              '1:a:0',
              '-c:v',
              'libx264',
              '-preset',
              'medium',
              '-b:v',
              String(br.videoBps),
              '-maxrate',
              String(br.maxrateBps),
              '-bufsize',
              String(br.bufsizeBps),
              '-pix_fmt',
              'yuv420p',
              ...BT709_COLOR_TAG_ARGS,
              '-c:a',
              'aac',
              '-b:a',
              '128k',
              '-ar',
              '48000',
              ...metadataArgs,
              '-movflags',
              '+faststart',
              '-pass',
              '2',
              '-passlogfile',
              passLogPrefix,
              '-shortest',
              mp4Path,
            ];

            await runFfmpegWithProgress(pass2Args, {
              durationSec,
              signal,
              onProgress: ({ ratio, frame, fps: curFps, etaSeconds }) => {
                job.progressPct = Number((70 + ratio * 28).toFixed(1));
                job.frame = frame;
                job.fps = curFps;
                job.etaSeconds = etaSeconds;
                this.emitJobEvent(job, 'export_progress');
              },
              onLog: (msg) => this.appendLog(job, msg),
            });

            const outStat = await fsp.stat(mp4Path);
            if (!presetCfg.under25MbTarget || outStat.size < HARD_25MB_LIMIT) {
              break;
            }
            this.appendLog(
              job,
              `Output size ${(outStat.size / (1024 * 1024)).toFixed(2)} MB >= 25 MB; retrying at 85% bitrate`,
            );
            scaleFactor *= 0.85;
          }
        }

        const mp4Stat = await fsp.stat(mp4Path);
        const isUnder25Mb = mp4Stat.size < HARD_25MB_LIMIT;
        job.under25MbCompliant = isUnder25Mb;
        outputs.push({
          kind: 'video',
          filename: mp4Name,
          relPath: `renders/${mp4Name}`,
          url: `./api/projects/${encodeURIComponent(slug)}/renders/${encodeURIComponent(mp4Name)}`,
          sizeBytes: mp4Stat.size,
          mimeType: 'video/mp4',
          under25Mb: isUnder25Mb,
        });

        // Verify exported audio (presence, non-silence, drift <= 0.25s, integrated LUFS, true peak)
        const audioVerified = await verifyExportedAudio(mp4Path, {
          targetLufs: presetCfg.targetLufs ?? -14,
          truePeakDbtp: presetCfg.truePeakDbtp ?? -1,
          requireNonSilent: activeAudioClips.length > 0,
          signal,
        });
        job.audioVerified = audioVerified;
        this.appendLog(job, audioVerified.summary);

        // Write finish.json sidecar for 4:5 feed finish preset
        if (presetCfg.writeFinishJson) {
          const activeReveal =
            project.reveal ??
            activeVisualClips.find((c) => c.reveal?.enabled)?.reveal ??
            null;
          const finishPayload = {
            schemaVersion: 'video-studio.finish/1',
            projectSlug: slug,
            preset: req.preset,
            aspect: presetCfg.aspect,
            width,
            height,
            fps,
            targetLufs: presetCfg.targetLufs ?? -16,
            truePeakDbtp: presetCfg.truePeakDbtp ?? -1,
            scaleFilter: presetCfg.scaleFlags || 'lanczos',
            reveal: activeReveal,
            musicLock: project.musicLock ?? null,
            audioVerified,
            videoFile: `renders/${mp4Name}`,
            generatedAt: new Date().toISOString(),
          };
          const finishPath = path.join(rendersDir, 'finish.json');
          await atomicWriteJson(finishPath, finishPayload);
          const finishStat = await fsp.stat(finishPath);
          outputs.push({
            kind: 'finish_json',
            filename: 'finish.json',
            relPath: 'renders/finish.json',
            url: `./api/projects/${encodeURIComponent(slug)}/renders/finish.json`,
            sizeBytes: finishStat.size,
            mimeType: 'application/json; charset=utf-8',
          });
        }

        if (srtPath && srtName) {
          const srtStat = await fsp.stat(srtPath);
          outputs.push({
            kind: 'captions_srt',
            filename: srtName,
            relPath: `renders/${srtName}`,
            url: `./api/projects/${encodeURIComponent(slug)}/renders/${encodeURIComponent(srtName)}`,
            sizeBytes: srtStat.size,
            mimeType: 'text/plain; charset=utf-8',
          });
        }

        // Optional poster frame alongside video export
        if (req.includePoster) {
          const posterName = `${baseOutputName}-poster.png`;
          const posterPath = path.join(rendersDir, posterName);
          const seekSec = Math.max(0, Math.min(durationSec - 0.05, (req.posterTimeSec ?? 0) - windowStart));
          const posterRes = await runCommandCapture(
            'ffmpeg',
            ['-y', '-v', 'error', '-threads', '2', '-ss', seekSec.toFixed(3), '-i', mp4Path, '-frames:v', '1', posterPath],
            { signal, timeoutMs: 30_000 },
          );
          if (posterRes.exitCode !== 0) {
            throw new Error(`Optional poster render failed (exit ${posterRes.exitCode}): ${posterRes.stderr}`);
          }
          const pStat = await fsp.stat(posterPath);
          outputs.push({
            kind: 'poster',
            filename: posterName,
            relPath: `renders/${posterName}`,
            url: `./api/projects/${encodeURIComponent(slug)}/renders/${encodeURIComponent(posterName)}`,
            sizeBytes: pStat.size,
            mimeType: 'image/png',
          });
        }

        // Optional contact sheet alongside video export
        if (req.includeContactSheet) {
          const sheetName = `${baseOutputName}-contact-sheet.png`;
          const sheetPath = path.join(rendersDir, sheetName);
          const sampleFps = Math.max(0.25, Math.min(2, 8 / Math.max(durationSec, 1)));
          const sheetRes = await runCommandCapture(
            'ffmpeg',
            ['-y', '-v', 'error', '-threads', '2', '-i', mp4Path, '-vf', `fps=${sampleFps.toFixed(3)},scale=480:270,tile=4x2`, '-frames:v', '1', sheetPath],
            { signal, timeoutMs: 45_000 },
          );
          if (sheetRes.exitCode !== 0) {
            throw new Error(`Optional contact sheet render failed (exit ${sheetRes.exitCode}): ${sheetRes.stderr}`);
          }
          const cStat = await fsp.stat(sheetPath);
          outputs.push({
            kind: 'contact_sheet',
            filename: sheetName,
            relPath: `renders/${sheetName}`,
            url: `./api/projects/${encodeURIComponent(slug)}/renders/${encodeURIComponent(sheetName)}`,
            sizeBytes: cStat.size,
            mimeType: 'image/png',
          });
        }
      }

      // Step 6: Write delivery source manifest.json
      const manifest = this.projectStore.buildDeliveryManifest(project);
      const manifestPath = path.join(rendersDir, 'manifest.json');
      await atomicWriteJson(manifestPath, manifest);
      const manifestStat = await fsp.stat(manifestPath);
      outputs.push({
        kind: 'manifest',
        filename: 'manifest.json',
        relPath: 'renders/manifest.json',
        url: `./api/projects/${encodeURIComponent(slug)}/renders/manifest.json`,
        sizeBytes: manifestStat.size,
        mimeType: 'application/json; charset=utf-8',
      });

      const renderCategory = job.renderCategory || resolveRenderCategory(req.preset);
      const primaryOutput =
        outputs.find((o) => o.kind === 'video') ||
        outputs.find((o) => o.kind === 'gif' || o.kind === 'poster' || o.kind === 'contact_sheet') ||
        outputs[0] ||
        null;
      const completedAt = new Date().toISOString();
      for (const out of outputs) {
        out.renderCategory = renderCategory;
        if (!out.absPath && out.filename) {
          out.absPath = path.join(rendersDir, out.filename);
        }
      }

      job.outputs = outputs;
      job.renderCategory = renderCategory;
      job.durationSec = durationSec;
      job.fps = fps;
      job.projectTitle = project.metadata.title;
      job.projectRevision = project.metadata.revision;
      job.exportedAt = completedAt;
      job.rendersDirAbsPath = rendersDir;
      if (primaryOutput) {
        job.sizeBytes = primaryOutput.sizeBytes;
        job.relPath = primaryOutput.relPath;
        job.absPath = primaryOutput.absPath || path.join(rendersDir, primaryOutput.filename);
        job.posterUrl =
          primaryOutput.kind === 'poster' || primaryOutput.kind === 'contact_sheet' || primaryOutput.kind === 'gif'
            ? `./api/projects/${encodeURIComponent(slug)}/renders/${encodeURIComponent(primaryOutput.filename)}`
            : `./api/projects/${encodeURIComponent(slug)}/renders/${encodeURIComponent(primaryOutput.filename)}/thumb`;
      }
      job.musicLockState = computeMusicLockState(project);
      job.musicLockTrack = project.musicLock?.track ?? null;
      job.status = 'completed';
      job.phase = 'completed';
      job.progressPct = 100;
      job.etaSeconds = 0;
      job.completedAt = completedAt;
      this.appendLog(job, `Export completed (${outputs.length} artifact(s))`);
      await this.persistProjectJobs(slug);
      this.emitJobEvent(job, 'export_complete');
    } catch (err) {
      if (signal.aborted || err?.name === 'AbortError') {
        job.status = 'cancelled';
        job.phase = 'cancelled';
        job.error = 'Export cancelled';
      } else {
        job.status = 'failed';
        job.phase = 'failed';
        job.error = err?.message || String(err);
        this.appendLog(job, `ERROR: ${job.error}`);
      }
      await this.persistProjectJobs(slug);
      this.emitJobEvent(job, 'export_failed');
    } finally {
      this.controllers.delete(job.jobId);
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

};
