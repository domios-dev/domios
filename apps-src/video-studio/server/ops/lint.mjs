import path from 'node:path';
import {
  fileExists,
} from './support.mjs';

export async function lintProject(projectStore, slug, options = {}) {
  const project = await projectStore.getProject(slug);
  const projectDir = await projectStore.getProjectDir(slug);
  const studioConfig = options.studioConfig ?? null;
  const targetPreset = options.preset ?? null;
  const issues = [];

  const tracksById = new Map(project.timeline.tracks.map((t) => [t.id, t]));
  const mediaById = new Map(project.mediaBin.map((a) => [a.id, a]));
  const durationSec = project.metadata.durationSec || 0;
  const aspect = project.metadata.canvas.aspectRatio || '16:9';

  const sequenceIndexBase =
    project.metadata.frameIndexing?.sequenceIndexBase ??
    studioConfig?.project?.sequenceIndexBase ??
    1;
  const keyframeIndexBase =
    project.metadata.frameIndexing?.keyframeIndexBase ??
    studioConfig?.project?.keyframeIndexBase ??
    0;
  const expectedIndexOffset = sequenceIndexBase - keyframeIndexBase;

  // 1. Check track overlaps & gaps
  for (const track of project.timeline.tracks) {
    const clips = project.timeline.clips
      .filter((c) => c.trackId === track.id)
      .sort((a, b) => a.startSec - b.startSec || a.id.localeCompare(b.id));

    for (let i = 0; i < clips.length; i++) {
      const clip = clips[i];
      const clipEnd = clip.startSec + clip.durationSec;

      if (durationSec > 0 && clipEnd > durationSec + 0.05) {
        issues.push({
          code: 'clip_past_end',
          severity: 'warning',
          message: `Clip '${clip.name}' (${clip.id}) ends at ${clipEnd.toFixed(2)}s past project duration ${durationSec.toFixed(2)}s`,
          clipId: clip.id,
          trackId: track.id,
          timeSec: clipEnd,
        });
      }

      if (i > 0) {
        const prev = clips[i - 1];
        const prevEnd = prev.startSec + prev.durationSec;
        if (clip.startSec < prevEnd - 0.02) {
          issues.push({
            code: 'clip_overlap',
            severity: 'error',
            message: `Clips '${prev.id}' and '${clip.id}' overlap on track '${track.name}' at ${clip.startSec.toFixed(2)}s`,
            clipId: clip.id,
            trackId: track.id,
            timeSec: clip.startSec,
          });
        } else if (
          (track.kind === 'video' || track.kind === 'scene3d') &&
          clip.startSec > prevEnd + 0.05
        ) {
          issues.push({
            code: 'timeline_gap',
            severity: 'warning',
            message: `Gap of ${(clip.startSec - prevEnd).toFixed(2)}s between '${prev.id}' and '${clip.id}' on track '${track.name}'`,
            clipId: clip.id,
            trackId: track.id,
            timeSec: prevEnd,
          });
        }
      }
    }
  }

  // 2. Check missing media, pending generations, loudness & Clip Lab ref invariants
  for (const clip of project.timeline.clips) {
    const track = tracksById.get(clip.trackId);
    if (clip.mediaId) {
      const asset = mediaById.get(clip.mediaId);
      if (!asset) {
        issues.push({
          code: 'missing_media_ref',
          severity: 'error',
          message: `Clip '${clip.id}' references missing media asset '${clip.mediaId}'`,
          clipId: clip.id,
        });
      } else if (!String(asset.relPath || '').startsWith('builtin:')) {
        const rel = asset.relPath;
        const candidatePaths = path.isAbsolute(rel)
          ? [rel]
          : [path.resolve(projectDir, rel), path.resolve(projectStore.workspaceDir, rel)];
        let exists = false;
        for (const p of candidatePaths) {
          if (await fileExists(p)) {
            exists = true;
            break;
          }
        }
        if (!exists) {
          issues.push({
            code: 'missing_media_file',
            severity: 'error',
            message: `Media file '${asset.relPath}' for clip '${clip.id}' is missing on disk`,
            clipId: clip.id,
          });
        }
      }
    }

    // Pending, waiting_for_node, or failed generation boxes
    if (clip.generation) {
      if (clip.generation.status === 'waiting_for_node') {
        issues.push({
          code: 'waiting_for_node',
          severity: 'warning',
          message: `Clip '${clip.id}' is waiting for render node '${clip.generation.nodeName || clip.generation.machine || 'unassigned'}'`,
          clipId: clip.id,
        });
      } else if (clip.generation.status === 'queued' || clip.generation.status === 'running') {
        issues.push({
          code: 'pending_generation',
          severity: 'warning',
          message: `Clip '${clip.id}' has pending generation (${clip.generation.status}, ${clip.generation.progress}%)`,
          clipId: clip.id,
        });
      } else if (clip.generation.status === 'failed') {
        issues.push({
          code: 'failed_generation',
          severity: 'error',
          message: `Clip '${clip.id}' generation failed: ${clip.generation.reason || 'unknown error'}`,
          clipId: clip.id,
        });
      }
    }

    // Loudness / audio gain sanity
    if (track?.kind === 'audio' && !clip.muted && clip.volume > 1.5) {
      issues.push({
        code: 'loudness_clipping_risk',
        severity: 'warning',
        message: `Audio clip '${clip.id}' volume (${clip.volume}) exceeds 1.5 and may clip`,
        clipId: clip.id,
        trackId: track.id,
      });
    }

    // Reference Invariants: configurable frame-index offset (keyframe/sequence/Sobel) & pinned original_reference
    const allRefs = [...(clip.refs || []), ...(clip.generation?.refs || [])];
    const seenRefIds = new Set();
    let pinnedOriginalRef = null;
    for (const ref of allRefs) {
      if (seenRefIds.has(ref.id)) continue;
      seenRefIds.add(ref.id);
      if (ref.role === 'keyframe' && ref.keyframeIndex !== undefined) {
        const expectedSeqFrame = ref.keyframeIndex + expectedIndexOffset;
        const seqFrame = ref.sourceClayFrame ?? ref.sourceSequenceFrame;
        // Derive disk-matched zero-padding widths from ref.path (e.g. kf-f096.png -> 3, seq/0097.png -> 4)
        const refBaseName = path.basename(ref.path || '', path.extname(ref.path || ''));
        const digitMatch = refBaseName.match(/f?(\d+)$/i);
        const kfPad = digitMatch ? Math.max(3, digitMatch[1].length) : 3;
        const seqPad = Math.max(4, kfPad + 1);
        const kfNum = String(ref.keyframeIndex).padStart(kfPad, '0');
        const seqNum = String(expectedSeqFrame).padStart(seqPad, '0');
        const kfLabel = /^kf-f\d+$/i.test(refBaseName)
          ? refBaseName
          : `kf-f${kfNum}`;
        if (seqFrame !== undefined && seqFrame !== expectedSeqFrame) {
          issues.push({
            code: 'keyframe_clay_off_by_one',
            severity: 'error',
            message: `Keyframe ${kfLabel} doesn't match its source frame (f${kfNum} = seq/${seqNum}.png).`,
            clipId: clip.id,
            details: {
              refId: ref.id,
              keyframeIndex: ref.keyframeIndex,
              sourceClayFrame: seqFrame,
              expectedClayFrame: expectedSeqFrame,
              sequenceIndexBase,
              keyframeIndexBase,
              expectedIndexOffset,
            },
          });
        }
        if (ref.sobelFrameIndex !== undefined && ref.sobelFrameIndex !== expectedSeqFrame) {
          issues.push({
            code: 'sobel_frame_off_by_one',
            severity: 'error',
            message: `Keyframe ${kfLabel} doesn't match its source frame (f${kfNum} = seq/${seqNum}.png).`,
            clipId: clip.id,
            details: {
              refId: ref.id,
              keyframeIndex: ref.keyframeIndex,
              sobelFrameIndex: ref.sobelFrameIndex,
              expectedSobelFrame: expectedSeqFrame,
              sequenceIndexBase,
              keyframeIndexBase,
            },
          });
        }
      }
      if (ref.role === 'original_reference') {
        if (!pinnedOriginalRef) pinnedOriginalRef = ref;
        if (
          ref.substituted === true ||
          ref.pinned === false ||
          (ref.originalPath && ref.originalPath !== ref.path)
        ) {
          issues.push({
            code: 'original_reference_substituted',
            severity: 'error',
            message: `Clip '${clip.id}' pinned original_reference '${ref.id}' was substituted or unpinned`,
            clipId: clip.id,
            details: {
              refId: ref.id,
              originalPath: ref.originalPath,
              currentPath: ref.path,
            },
          });
        }
      }
    }

    // Pinned original_reference hash mismatch on takes or generation (blocks export)
    if (pinnedOriginalRef?.sha256) {
      let emittedHashMismatch = false;
      for (const take of clip.takes || []) {
        if (take.originalRefHash && take.originalRefHash !== pinnedOriginalRef.sha256) {
          emittedHashMismatch = true;
          issues.push({
            code: 'original_reference_hash_mismatch',
            severity: 'error',
            message: 'Exports are blocked until the original reference is restored.',
            clipId: clip.id,
            details: {
              takeId: take.id,
              expectedHash: pinnedOriginalRef.sha256,
              actualHash: take.originalRefHash,
              isActiveTake: clip.activeTakeId === take.id,
            },
          });
        }
      }
      if (
        !emittedHashMismatch &&
        clip.generation?.originalRefHash &&
        clip.generation.originalRefHash !== pinnedOriginalRef.sha256
      ) {
        issues.push({
          code: 'original_reference_hash_mismatch',
          severity: 'error',
          message: 'Exports are blocked until the original reference is restored.',
          clipId: clip.id,
          details: {
            expectedHash: pinnedOriginalRef.sha256,
            actualHash: clip.generation.originalRefHash,
          },
        });
      }
    }

    // Text overlay safe-area check across destination safe zones (including Threads 9:16 centered 4:5)
    if (!clip.mediaId && clip.textContent) {
      const canvasW = project.metadata.canvas?.width || (aspect === '9:16' ? 1080 : aspect === '4:5' ? 1080 : aspect === '1:1' ? 1080 : 1920);
      const canvasH = project.metadata.canvas?.height || (aspect === '9:16' ? 1920 : aspect === '4:5' ? 1350 : aspect === '1:1' ? 1080 : 1080);
      const safeTop = aspect === '9:16' ? 285 : aspect === '4:5' ? 80 : aspect === '1:1' ? 64 : 54;
      const safeBottom = aspect === '9:16' ? 285 : aspect === '4:5' ? 110 : aspect === '1:1' ? 86 : 108;
      const safeRight = aspect === '9:16' && targetPreset !== 'threads_9x16' ? 150 : 54;
      const safeLeft = aspect === '16:9' ? 96 : 54;
      const centerX = canvasW / 2 + (clip.transform?.x || 0);
      const centerY = canvasH / 2 + (clip.transform?.y || 0);
      if (
        centerY < safeTop ||
        centerY > canvasH - safeBottom ||
        centerX < safeLeft ||
        centerX > canvasW - safeRight
      ) {
        issues.push({
          code: 'overlay_outside_safe_area',
          severity: 'warning',
          message: `Text overlay '${clip.name}' (${clip.id}) at (${Math.round(centerX)}, ${Math.round(centerY)}) falls outside ${targetPreset || aspect} safe area`,
          clipId: clip.id,
          timeSec: clip.startSec,
          details: { centerX, centerY, safeTop, safeBottom, safeLeft, safeRight, aspect, targetPreset },
        });
      }
    }
  }

  // 3. Captions safe area & bounds check (YouTube 16:9, Shorts/Reels/TikTok 9:16, Instagram 4:5, Square 1:1, Threads 9:16 centered 4:5)
  const activeCaptionTrack =
    project.captions.tracks.find((t) => t.id === project.captions.activeTrackId) ??
    project.captions.tracks[0];
  if (activeCaptionTrack) {
    const style = activeCaptionTrack.burnInStyle || {};
    const isThreads = targetPreset === 'threads_9x16';
    const marginV =
      aspect === '9:16'
        ? (style.marginV9x16 ?? 220)
        : aspect === '4:5'
          ? (style.marginV4x5 ?? 110)
          : (style.marginV16x9 ?? 44);
    const minSafeMarginV =
      isThreads
        ? 285
        : aspect === '9:16'
          ? 180
          : aspect === '4:5'
            ? 80
            : aspect === '1:1'
              ? 64
              : 32;
    if (marginV < minSafeMarginV && activeCaptionTrack.cues.length > 0) {
      issues.push({
        code: 'caption_outside_safe_area',
        severity: 'warning',
        message: `Caption marginV (${marginV}px) is below ${isThreads ? 'Threads 9:16 centered 4:5' : aspect} destination safe area minimum (${minSafeMarginV}px)`,
        details: { marginV, minSafeMarginV, aspect, targetPreset },
      });
    }
    const maxLineChars = aspect === '9:16' ? 36 : aspect === '4:5' || aspect === '1:1' ? 42 : 52;
    for (const cue of activeCaptionTrack.cues) {
      if (durationSec > 0 && cue.endSec > durationSec + 0.05) {
        issues.push({
          code: 'caption_past_end',
          severity: 'warning',
          message: `Caption cue '${cue.id}' ends at ${cue.endSec.toFixed(2)}s past project duration ${durationSec.toFixed(2)}s`,
          timeSec: cue.endSec,
        });
      }
      const lines = cue.text.split(/\r?\n/);
      if (lines.length > 2 || lines.some((l) => l.length > maxLineChars)) {
        issues.push({
          code: 'caption_outside_safe_area',
          severity: 'warning',
          message: `Caption cue '${cue.id}' may overflow ${aspect} safe area (${cue.text.length} chars)`,
          timeSec: cue.startSec,
        });
      }
    }
  }

  // 4. Music Lock audio mismatch & length-change check
  if (project.musicLock) {
    if (project.musicLock.state === 'changed') {
      issues.push({
        code: 'music_lock_changed',
        severity: 'error',
        message:
          project.musicLock.changedReason ||
          `Music lock '${project.musicLock.track}' is marked Changed; re-lock intentionally before export`,
        ...(project.musicLock.clipId ? { clipId: project.musicLock.clipId } : {}),
        details: {
          state: project.musicLock.state,
          track: project.musicLock.track,
          lockedDurationSec: project.musicLock.lockedDurationSec,
        },
      });
    }
    const expectedBase = path.basename(project.musicLock.trackPath || project.musicLock.track).toLowerCase();
    const audioClips = project.timeline.clips.filter((c) => {
      const tr = tracksById.get(c.trackId);
      return tr?.kind === 'audio' && !c.muted && c.volume > 0;
    });
    for (const clip of audioClips) {
      const asset = clip.mediaId ? mediaById.get(clip.mediaId) : null;
      const candidateNames = [
        asset?.relPath ? path.basename(asset.relPath).toLowerCase() : '',
        asset?.name ? asset.name.toLowerCase() : '',
        clip.name.toLowerCase(),
      ].filter(Boolean);
      const matches = candidateNames.some(
        (n) => n === expectedBase || n.includes(project.musicLock.track.toLowerCase()),
      );
      if (!matches) {
        issues.push({
          code: 'music_lock_mismatch',
          severity: 'error',
          message: `Audio clip '${clip.name}' (${clip.id}) does not match music.lock track '${project.musicLock.track}'`,
          clipId: clip.id,
          details: {
            expectedTrack: project.musicLock.track,
            actualAsset: asset?.relPath || clip.name,
          },
        });
      }
    }
  }

  const errorCount = issues.filter((i) => i.severity === 'error').length;
  const warningCount = issues.filter((i) => i.severity === 'warning').length;

  return {
    ok: errorCount === 0,
    projectSlug: slug,
    revision: project.metadata.revision,
    errorCount,
    warningCount,
    issues,
  };
}

// ============================================================================
// Machine-Readable JSON Schema Bundle (GET /api/schema)
// ============================================================================
