import fsp from 'node:fs/promises';
import path from 'node:path';
import { resolveContainedPath } from '../projects.mjs';
import { resolveMediaAssetFile, runCommandCapture } from '../media.mjs';
import { buildMasterVideoCodecArgs } from './presets.mjs';
import { DEFAULT_SEGMENT_CACHE_CAP_BYTES, SegmentCache, buildConcatList, computeSegmentKey } from './segment-cache.mjs';

export const segmentRenderMethods = {
  /**
   * Renders a cut-segment plan into master-quality H.264 segments, reusing cached ones, and
   * writes an ffconcat list whose stream-copy concatenation is the final video track.
   */
  async renderCachedSegments({
    project,
    plan,
    mediaById,
    width,
    height,
    fps,
    theme,
    presetCfg,
    projectDir,
    tmpDir,
    capBytes = DEFAULT_SEGMENT_CACHE_CAP_BYTES,
    signal,
    onLog,
    onProgress,
  }) {
    const cacheDir = await resolveContainedPath(projectDir, 'cache', 'segments');
    await fsp.mkdir(cacheDir, { recursive: true });
    const cache = new SegmentCache({ dir: cacheDir, capBytes });
    const codecArgs = buildMasterVideoCodecArgs({ width, height });
    const renderContext = {
      background: project.metadata.canvas?.backgroundColor ?? null,
      aspect: presetCfg?.aspect || project.metadata.canvas?.aspectRatio || '16:9',
      scaleFlags: presetCfg?.scaleFlags || 'lanczos',
      theme,
      codec: codecArgs,
    };

    const segmentPaths = [];
    const usedKeys = new Set();
    let hits = 0;
    let misses = 0;
    for (let i = 0; i < plan.segments.length; i += 1) {
      const segment = plan.segments[i];
      let sourceAbsPath = null;
      let sourceStat = null;
      if (segment.clip) {
        ({ absPath: sourceAbsPath } = await resolveMediaAssetFile(this.projectStore, project.metadata.slug, segment.clip.mediaId));
        sourceStat = await fsp.stat(sourceAbsPath);
      }
      const key = computeSegmentKey({ segment, sourceAbsPath, sourceStat, fps, width, height, renderContext });
      usedKeys.add(key);
      let segmentPath = await cache.lookup(key);
      if (segmentPath) {
        hits += 1;
      } else {
        misses += 1;
        segmentPath = await this.renderSegmentToCache({
          cache,
          key,
          segment,
          project,
          mediaById,
          width,
          height,
          fps,
          theme,
          presetCfg,
          codecArgs,
          tmpDir,
          signal,
        });
      }
      segmentPaths.push(segmentPath);
      onProgress?.((i + 1) / plan.segments.length);
    }

    const listPath = path.join(tmpDir, 'segments.ffconcat');
    await fsp.writeFile(listPath, buildConcatList(segmentPaths));
    const eviction = await cache.evict({ protectedKeys: usedKeys });
    onLog?.(
      `Segment cache: ${hits} reused, ${misses} rendered, ${eviction.removed.length} evicted (${(eviction.totalBytes / (1024 * 1024)).toFixed(1)} MB cached)`,
    );
    return { listPath, hits, misses, evicted: eviction.removed.length };
  },

  async renderSegmentToCache({ cache, key, segment, project, mediaById, width, height, fps, theme, presetCfg, codecArgs, tmpDir, signal }) {
    const frames = segment.endFrame - segment.startFrame;
    const composedPath = path.join(tmpDir, `seg_${key}.mkv`);
    const tempPath = cache.tempPathFor(key);
    try {
      await this.composeVisualTimeline({
        project,
        activeVisualClips: segment.clip ? [segment.clip] : [],
        mediaById,
        capturedScenePaths: new Map(),
        windowStart: segment.startFrame / fps,
        windowEnd: segment.endFrame / fps,
        durationSec: frames / fps,
        width,
        height,
        fps,
        theme,
        presetCfg,
        outPath: composedPath,
        signal,
      });
      const res = await runCommandCapture(
        'ffmpeg',
        ['-y', '-v', 'error', '-i', composedPath, '-map', '0:v:0', '-frames:v', String(frames), '-r', String(fps), ...codecArgs, '-an', tempPath],
        { signal, timeoutMs: 600_000 },
      );
      if (res.exitCode !== 0) {
        throw new Error(`Segment encode failed (exit ${res.exitCode}): ${res.stderr}`);
      }
      return await cache.commit(key, tempPath);
    } finally {
      await fsp.rm(composedPath, { force: true }).catch(() => {});
      await fsp.rm(tempPath, { force: true }).catch(() => {});
    }
  },
};
