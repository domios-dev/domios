import crypto from 'node:crypto';
import path from 'node:path';
import {
  AspectFramingSchema,
  BeatGridSchema,
  ClipRefSchema,
  ClipTakeSchema,
  GenerationSchema,
  HttpError,
  MusicLockSchema,
  TimelineClipSchema,
  getDefaultEffectDeclaredParams,
} from '../projects.mjs';
import {
  redactSecrets,
} from '../config.mjs';
import {
  roundSec,
  formatTrackNotFoundError,
  assertContainedWorkspaceRelPath,
  assertNoSecretsInOpPayload,
  assertNotStaleVersion,
  findClip,
  findGenerationClip,
  buildDefaultEffectLabel,
  upsertSyncedEffectRegion,
  syncQueuePositions,
  parseVersionNumber,
  normalizeRevealInput,
} from './support.mjs';

export async function applyGenerationAndMusicOp(draft, op, options, result) {
  const { actor, nowIso, workspaceDir, projectDir } = options;
  const { inverseOps, addedClipIds, updatedClipIds, changedFields } = result;
  switch (op.op) {
    case 'add_generation': {
      assertNoSecretsInOpPayload(op.recipeJson, 'recipeJson');
      assertNoSecretsInOpPayload(op.recipe, 'recipe');
      if (op.runDir) {
        await assertContainedWorkspaceRelPath(op.runDir, { workspaceDir, projectDir, fieldName: 'runDir', allowProject: false });
      }
      if (op.thumbPath) {
        await assertContainedWorkspaceRelPath(op.thumbPath, { workspaceDir, projectDir, fieldName: 'thumbPath' });
      }
      if (op.workflowApiPath) {
        await assertContainedWorkspaceRelPath(op.workflowApiPath, { workspaceDir, projectDir, fieldName: 'workflowApiPath' });
      }
      if (op.promptPath) {
        await assertContainedWorkspaceRelPath(op.promptPath, { workspaceDir, projectDir, fieldName: 'promptPath' });
      }
      const trackId =
        op.trackId ??
        draft.timeline.tracks.find((t) => t.kind === 'video')?.id ??
        draft.timeline.tracks[0]?.id ??
        'trk_video_1';
      if (!draft.timeline.tracks.some((t) => t.id === trackId)) {
        throw formatTrackNotFoundError(draft, trackId);
      }
      const genId = op.id ?? `gen_${crypto.randomBytes(4).toString('hex')}`;
      const clipId = op.clipId ?? `clip_${genId}`;
      if (draft.timeline.clips.some((c) => c.id === clipId)) {
        throw new HttpError(409, `Clip '${clipId}' already exists`, 'clip_exists');
      }
      // M1: Enforce stale-version guard identically to queue_add
      assertNotStaleVersion(draft, {
        clipId,
        name: op.name ?? op.model,
        version: op.version,
        newestPassedVersion: op.newestPassedVersion,
      });
      const trackClips = draft.timeline.clips.filter((c) => c.trackId === trackId);
      const startSec = roundSec(
        op.startSec ?? trackClips.reduce((m, c) => Math.max(m, c.startSec + c.durationSec), 0),
      );
      const durationSec = roundSec(op.durationSec ?? 5);
      const normalizedRefs = (op.refs || []).map((r) => ({
        ...r,
        id: r.id || `ref_${crypto.randomBytes(3).toString('hex')}`,
        pinned: r.role === 'original_reference' ? true : r.pinned,
        originalPath: r.role === 'original_reference' ? (r.originalPath || r.path) : r.originalPath,
        addedAt: r.addedAt || nowIso,
      }));

      const generation = GenerationSchema.parse({
        id: genId,
        status: op.status ?? 'queued',
        engineId: op.engineId,
        generator: op.generator,
        model: op.model,
        workflow: op.workflow,
        recipe: op.recipe,
        version: op.version,
        newestPassedVersion: op.newestPassedVersion,
        gateVerdict: op.gateVerdict,
        originalRefHash: op.originalRefHash,
        progress: 0,
        nodeId: op.nodeId,
        nodeName: op.nodeName ?? op.machine,
        gpuLabel: op.gpuLabel ?? op.gpu,
        machine: op.machine ?? op.nodeName,
        gpu: op.gpu ?? op.gpuLabel,
        sourceTransport: op.sourceTransport,
        queuePosition: op.queuePosition,
        eta: op.eta,
        recipeJson: op.recipeJson,
        workflowApiPath: op.workflowApiPath,
        seed: op.seed,
        union: op.union,
        cfg: op.cfg,
        prompt: op.prompt,
        negativePrompt: op.negativePrompt,
        promptBlocks: op.promptBlocks,
        promptPath: op.promptPath,
        taskRef: op.taskRef,
        runDir: op.runDir,
        thumbPath: op.thumbPath,
        refs: normalizedRefs,
        startedAt: nowIso,
        updatedAt: nowIso,
      });

      const clip = TimelineClipSchema.parse({
        id: clipId,
        trackId,
        mediaId: null,
        name: op.name ?? op.model ?? `Generation ${genId}`,
        startSec,
        durationSec,
        inSec: 0,
        outSec: durationSec,
        playbackRate: 1,
        volume: 1,
        muted: false,
        status: 'in_progress',
        generation,
        refs: normalizedRefs,
        takes: [],
        createdBy: actor,
        updatedBy: actor,
      });

      draft.timeline.clips.push(clip);
      draft.generationQueue = draft.generationQueue || [];
      if (!draft.generationQueue.includes(clipId)) {
        if (op.queuePosition !== undefined && op.queuePosition < draft.generationQueue.length) {
          draft.generationQueue.splice(op.queuePosition, 0, clipId);
        } else {
          draft.generationQueue.push(clipId);
        }
      }
      syncQueuePositions(draft);

      addedClipIds.push(clipId);
      changedFields.push('timeline.clips', 'generationQueue');
      inverseOps.push({ op: 'remove_clip', clipId });
      break;
    }

    case 'update_generation': {
      assertNoSecretsInOpPayload(op.recipeJson, 'recipeJson');
      assertNoSecretsInOpPayload(op.recipe, 'recipe');
      if (op.runDir) {
        await assertContainedWorkspaceRelPath(op.runDir, { workspaceDir, projectDir, fieldName: 'runDir', allowProject: false });
      }
      if (op.thumbPath) {
        await assertContainedWorkspaceRelPath(op.thumbPath, { workspaceDir, projectDir, fieldName: 'thumbPath' });
      }
      if (op.workflowApiPath) {
        await assertContainedWorkspaceRelPath(op.workflowApiPath, { workspaceDir, projectDir, fieldName: 'workflowApiPath' });
      }
      const { clip } = findGenerationClip(draft, op);
      const prevClip = structuredClone(clip);
      if (!clip.generation) {
        clip.generation = GenerationSchema.parse({
          id: op.generationId ?? `gen_${clip.id}`,
          status: op.status ?? 'running',
          progress: 0,
          refs: clip.refs || [],
          updatedAt: nowIso,
        });
      }
      const g = clip.generation;
      if (op.status !== undefined) g.status = op.status;
      else if (op.progress !== undefined && op.progress > 0 && (g.status === 'queued' || g.status === 'waiting_for_node')) {
        g.status = 'running';
      }
      if (op.progress !== undefined) g.progress = op.progress;
      if (op.eta !== undefined) g.eta = op.eta;
      if (op.engineId !== undefined) g.engineId = op.engineId;
      if (op.recipe !== undefined) g.recipe = op.recipe;
      if (op.version !== undefined) g.version = op.version;
      if (op.newestPassedVersion !== undefined) g.newestPassedVersion = op.newestPassedVersion;
      if (op.gateVerdict !== undefined) g.gateVerdict = op.gateVerdict;
      if (op.originalRefHash !== undefined) g.originalRefHash = op.originalRefHash;
      if (op.nodeId !== undefined) g.nodeId = op.nodeId;
      if (op.nodeName !== undefined) {
        g.nodeName = op.nodeName;
        if (!op.machine) g.machine = op.nodeName;
      }
      if (op.gpuLabel !== undefined) {
        g.gpuLabel = op.gpuLabel;
        if (!op.gpu) g.gpu = op.gpuLabel;
      }
      if (op.machine !== undefined) {
        g.machine = op.machine;
        if (!op.nodeName) g.nodeName = op.machine;
      }
      if (op.gpu !== undefined) {
        g.gpu = op.gpu;
        if (!op.gpuLabel) g.gpuLabel = op.gpu;
      }
      if (op.sourceTransport !== undefined) g.sourceTransport = op.sourceTransport;
      if (op.queuePosition !== undefined) g.queuePosition = op.queuePosition;
      if (op.thumbPath !== undefined) g.thumbPath = op.thumbPath;
      if (op.prompt !== undefined) g.prompt = op.prompt;
      if (op.seed !== undefined) g.seed = op.seed;
      if (op.union !== undefined) g.union = op.union;
      if (op.cfg !== undefined) g.cfg = op.cfg;
      if (op.recipeJson !== undefined) g.recipeJson = op.recipeJson;
      if (op.workflowApiPath !== undefined) g.workflowApiPath = op.workflowApiPath;
      if (op.runDir !== undefined) g.runDir = op.runDir;
      g.updatedAt = nowIso;
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'complete_generation': {
      assertNoSecretsInOpPayload(op.recipe, 'recipe');
      if (op.mediaPath) {
        await assertContainedWorkspaceRelPath(op.mediaPath, { workspaceDir, projectDir, fieldName: 'mediaPath' });
      }
      if (op.thumbPath) {
        await assertContainedWorkspaceRelPath(op.thumbPath, { workspaceDir, projectDir, fieldName: 'thumbPath' });
      }
      const { clip } = findGenerationClip(draft, op);
      const prevClip = structuredClone(clip);
      if (!clip.generation) {
        clip.generation = GenerationSchema.parse({
          id: op.generationId ?? `gen_${clip.id}`,
          status: 'done',
          progress: 100,
          refs: clip.refs || [],
          updatedAt: nowIso,
        });
      }
      const effectiveSourceTransport = op.sourceTransport ?? clip.generation.sourceTransport;
      if (effectiveSourceTransport) {
        clip.generation.sourceTransport = effectiveSourceTransport;
      }
      let resolvedMediaId = op.mediaId ?? clip.mediaId;
      if (op.mediaPath) {
        const normalizedRel = op.mediaPath.replace(/\\/g, '/');
        if (resolvedMediaId && !op.mediaId) {
          // Re-running gen done on a clip with a new mediaPath: update existing mediaBin entry cleanly
          const existingAsset = draft.mediaBin.find((a) => a.id === resolvedMediaId);
          if (existingAsset) {
            existingAsset.relPath = normalizedRel;
            if (op.durationSec) existingAsset.durationSec = op.durationSec;
            if (op.thumbPath) existingAsset.thumbRelPath = op.thumbPath.replace(/\\/g, '/');
            if (effectiveSourceTransport) existingAsset.sourceTransport = effectiveSourceTransport;
            changedFields.push('mediaBin');
          } else {
            resolvedMediaId = null;
          }
        }
        if (!resolvedMediaId) {
          const assetId = `gen_media_${crypto.randomBytes(4).toString('hex')}`;
          draft.mediaBin.push({
            id: assetId,
            kind: 'generated',
            name: clip.name,
            relPath: normalizedRel,
            durationSec: op.durationSec ?? clip.durationSec,
            ...(op.thumbPath ? { thumbRelPath: op.thumbPath.replace(/\\/g, '/') } : {}),
            ...(effectiveSourceTransport ? { sourceTransport: effectiveSourceTransport } : {}),
            addedAt: nowIso,
          });
          resolvedMediaId = assetId;
          changedFields.push('mediaBin');
        }
      } else if (resolvedMediaId && effectiveSourceTransport) {
        const existingAsset = draft.mediaBin.find((a) => a.id === resolvedMediaId);
        if (existingAsset && !existingAsset.sourceTransport) {
          existingAsset.sourceTransport = effectiveSourceTransport;
          changedFields.push('mediaBin');
        }
      }
      if (resolvedMediaId) {
        clip.mediaId = resolvedMediaId;
        clip.generation.outputMediaId = resolvedMediaId;
      }
      if (op.thumbPath) clip.generation.thumbPath = op.thumbPath;
      if (op.durationSec) {
        clip.durationSec = roundSec(op.durationSec);
        clip.outSec = roundSec(clip.inSec + clip.durationSec * (clip.playbackRate || 1));
      }
      clip.generation.status = 'done';
      clip.generation.progress = 100;
      clip.generation.eta = 0;
      clip.generation.completedAt = nowIso;
      clip.generation.updatedAt = nowIso;
      if (op.gateVerdict !== undefined) clip.generation.gateVerdict = op.gateVerdict;
      if (op.originalRefHash !== undefined) clip.generation.originalRefHash = op.originalRefHash;

      // Record take in clip.takes stack and set activeTakeId
      const pinnedOrig = [...(clip.refs || []), ...(clip.generation.refs || [])].find(
        (r) => r.role === 'original_reference',
      );
      const takeId = op.takeId ?? `take_${crypto.randomBytes(4).toString('hex')}`;
      const take = ClipTakeSchema.parse({
        id: takeId,
        label: `Take ${(clip.takes?.length || 0) + 1}`,
        mediaId: resolvedMediaId ?? null,
        mediaPath: op.mediaPath,
        originalRefHash: op.originalRefHash ?? clip.generation.originalRefHash ?? pinnedOrig?.sha256,
        engineId: op.engineId ?? clip.generation.engineId ?? clip.generation.generator,
        recipe: op.recipe ?? clip.generation.recipe ?? clip.generation.recipeJson,
        nodeName: op.nodeName ?? clip.generation.nodeName ?? clip.generation.machine,
        ...(effectiveSourceTransport ? { sourceTransport: effectiveSourceTransport } : {}),
        gateVerdict: op.gateVerdict ?? clip.generation.gateVerdict ?? clip.shotCard?.verdict ?? clip.shotCard?.criticVerdict,
        version: op.version ?? clip.generation.version ?? parseVersionNumber(clip.shotCard?.version),
        createdAt: nowIso,
      });
      clip.takes = [...(clip.takes || []).filter((t) => t.id !== take.id), take];
      clip.activeTakeId = take.id;

      clip.status = 'in_review';
      clip.updatedBy = actor;
      if (Array.isArray(draft.generationQueue)) {
        draft.generationQueue = draft.generationQueue.filter(
          (id) => id !== clip.id && id !== clip.generation.id,
        );
        syncQueuePositions(draft);
      }
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips', 'generationQueue');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'fail_generation': {
      const { clip } = findGenerationClip(draft, op);
      const prevClip = structuredClone(clip);
      if (!clip.generation) {
        clip.generation = GenerationSchema.parse({
          id: op.generationId ?? `gen_${clip.id}`,
          status: 'failed',
          progress: 0,
          refs: clip.refs || [],
          updatedAt: nowIso,
        });
      }
      clip.generation.status = 'failed';
      clip.generation.reason = redactSecrets(op.reason);
      clip.generation.updatedAt = nowIso;
      clip.updatedBy = actor;
      if (Array.isArray(draft.generationQueue)) {
        draft.generationQueue = draft.generationQueue.filter(
          (id) => id !== clip.id && id !== clip.generation.id,
        );
        syncQueuePositions(draft);
      }
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips', 'generationQueue');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'attach_ref': {
      const { clip } = findClip(draft, op.clipId);
      const prevClip = structuredClone(clip);
      const existingRefs = [...(clip.refs || clip.generation?.refs || [])];

      // Enforce immutable pinned original_reference rule -> HTTP 403 { error: 'original_reference_pinned' }
      if (op.ref.role === 'original_reference') {
        const existingOrig = existingRefs.find(
          (r) => r.role === 'original_reference' && r.pinned !== false,
        );
        if (
          existingOrig &&
          (existingOrig.path !== op.ref.path ||
            (existingOrig.sha256 && op.ref.sha256 && existingOrig.sha256 !== op.ref.sha256))
        ) {
          throw new HttpError(
            403,
            `Pinned original_reference cannot be replaced (${existingOrig.path} != ${op.ref.path})`,
            'original_reference_pinned',
            {
              error: 'original_reference_pinned',
              clipId: clip.id,
              existingPath: existingOrig.path,
              attemptedPath: op.ref.path,
            },
          );
        }
      }

      const refId = op.ref.id ?? `ref_${crypto.randomBytes(4).toString('hex')}`;
      const newRef = ClipRefSchema.parse({
        ...op.ref,
        id: refId,
        pinned: op.ref.role === 'original_reference' ? true : op.ref.pinned,
        originalPath:
          op.ref.role === 'original_reference'
            ? (op.ref.originalPath || op.ref.path)
            : op.ref.originalPath,
        addedAt: nowIso,
      });

      const nextRefs = [...existingRefs.filter((r) => r.id !== refId), newRef];
      clip.refs = nextRefs;
      if (clip.generation) {
        clip.generation.refs = structuredClone(nextRefs);
        clip.generation.updatedAt = nowIso;
      }
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'remove_ref': {
      const { clip } = findClip(draft, op.clipId);
      const prevClip = structuredClone(clip);
      const existingRefs = [...(clip.refs || clip.generation?.refs || [])];
      const target = existingRefs.find((r) => r.id === op.refId);
      if (!target) {
        throw new HttpError(404, `Reference '${op.refId}' not found on clip '${clip.id}'`, 'ref_not_found');
      }
      if (target.role === 'original_reference' && target.pinned !== false) {
        throw new HttpError(
          403,
          'Pinned original_reference cannot be removed',
          'original_reference_pinned',
          {
            error: 'original_reference_pinned',
            clipId: clip.id,
            refId: target.id,
          },
        );
      }
      const nextRefs = existingRefs.filter((r) => r.id !== op.refId);
      clip.refs = nextRefs;
      if (clip.generation) {
        clip.generation.refs = structuredClone(nextRefs);
        clip.generation.updatedAt = nowIso;
      }
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'set_music_lock': {
      const prevLock = draft.musicLock ? structuredClone(draft.musicLock) : null;
      if (op.musicLock === null) {
        draft.musicLock = null;
      } else if (op.musicLock) {
        draft.musicLock = MusicLockSchema.parse({
          ...op.musicLock,
          state: op.musicLock.state ?? 'locked',
        });
      } else if (op.track) {
        draft.musicLock = MusicLockSchema.parse({
          track: op.track,
          trackPath: op.trackPath,
          startS: op.startS ?? 0,
          dropFrame: op.dropFrame ?? 0,
          fps: op.fps ?? draft.metadata.fps,
          keepNativeAudio: op.keepNativeAudio,
          state: 'locked',
        });
      } else {
        throw new HttpError(400, 'set_music_lock requires musicLock or track', 'validation_error');
      }
      // M2: Defer music.lock disk write/unlink until after entire ops batch succeeds
      result.musicLockTouched = true;
      changedFields.push('musicLock');
      inverseOps.push({ op: 'set_music_lock', musicLock: prevLock });
      break;
    }

    case 'set_drop': {
      const prevLock = draft.musicLock ? structuredClone(draft.musicLock) : null;
      const fps = op.fps ?? draft.musicLock?.fps ?? draft.metadata.fps ?? 30;
      const prevDropFrame = draft.musicLock?.dropFrame ?? 0;
      const deltaSec = roundSec((op.dropFrame - prevDropFrame) / fps);

      if (draft.musicLock) {
        draft.musicLock = MusicLockSchema.parse({
          ...draft.musicLock,
          dropFrame: op.dropFrame,
          fps,
        });
      } else {
        draft.musicLock = MusicLockSchema.parse({
          track: 'locked-music',
          startS: 0,
          dropFrame: op.dropFrame,
          fps,
        });
      }

      // Shift locked music audio clip(s) on audio tracks
      const tracksById = new Map(draft.timeline.tracks.map((t) => [t.id, t]));
      const mediaById = new Map(draft.mediaBin.map((a) => [a.id, a]));
      const expectedTrack = String(draft.musicLock.track || '').toLowerCase();
      const expectedBase = path
        .basename(draft.musicLock.trackPath || draft.musicLock.track)
        .toLowerCase();

      for (const clip of draft.timeline.clips) {
        const tr = tracksById.get(clip.trackId);
        if (!tr || tr.kind !== 'audio') continue;
        const asset = clip.mediaId ? mediaById.get(clip.mediaId) : null;
        const names = [
          asset?.relPath ? path.basename(asset.relPath).toLowerCase() : '',
          asset?.name ? asset.name.toLowerCase() : '',
          clip.name.toLowerCase(),
        ].filter(Boolean);
        const matchesLock =
          expectedTrack === 'locked-music' ||
          names.some((n) => n === expectedBase || n.includes(expectedTrack));
        if (!matchesLock) continue;

        const prevClip = structuredClone(clip);
        const proposedStart = roundSec(clip.startSec + deltaSec);
        if (proposedStart >= 0) {
          clip.startSec = proposedStart;
        } else {
          // Shift left past 0 by advancing inSec while keeping startSec = 0
          const rate = clip.playbackRate || 1;
          const trimDelta = Math.abs(proposedStart);
          clip.startSec = 0;
          clip.inSec = roundSec(clip.inSec + trimDelta * rate);
          clip.outSec = roundSec(clip.inSec + clip.durationSec * rate);
        }
        clip.updatedBy = actor;
        updatedClipIds.push(clip.id);
        inverseOps.push({ op: 'restore_clip', clip: prevClip });
      }

      // M2: Defer music.lock disk write/unlink until after entire ops batch succeeds
      result.musicLockTouched = true;

      changedFields.push('musicLock', 'timeline.clips');
      inverseOps.push({ op: 'set_music_lock', musicLock: prevLock });
      break;
    }

    case 'set_active_take': {
      const { clip } = findClip(draft, op.clipId);
      const prevClip = structuredClone(clip);
      const takes = clip.takes || [];
      const take = takes.find((t) => t.id === op.takeId);
      if (!take) {
        throw new HttpError(
          404,
          `Take '${op.takeId}' not found on clip '${clip.id}'`,
          'take_not_found',
        );
      }
      clip.activeTakeId = take.id;
      if (take.mediaId !== undefined && take.mediaId !== null) {
        clip.mediaId = take.mediaId;
      }
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      const takeIndex = takes.findIndex((t) => t.id === take.id);
      const takeLabel = take.label?.trim() || `Take ${takeIndex >= 0 ? takeIndex + 1 : 1}`;
      result.customSummary = `Made ${takeLabel} active on ${clip.name}`;
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'set_framing': {
      const { clip } = findClip(draft, op.clipId);
      const prevClip = structuredClone(clip);
      const nextFraming = { ...(clip.framing || {}) };
      if (op.framing === null) {
        delete nextFraming[op.aspect];
      } else {
        nextFraming[op.aspect] = AspectFramingSchema.parse(op.framing);
      }
      clip.framing = nextFraming;
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'set_beat_grid': {
      const prevGrid = draft.beatGrid ? structuredClone(draft.beatGrid) : null;
      if (op.beatGrid === null) {
        draft.beatGrid = null;
      } else if (op.beatGrid) {
        draft.beatGrid = BeatGridSchema.parse(op.beatGrid);
      } else {
        draft.beatGrid = BeatGridSchema.parse({
          bpm: op.bpm,
          fps: op.fps ?? draft.metadata.fps,
          ...(op.offsetSec !== undefined ? { offsetSec: op.offsetSec } : {}),
          ...(op.beatsPerBar !== undefined ? { beatsPerBar: op.beatsPerBar } : {}),
          beats: op.beats ?? [],
        });
      }
      changedFields.push('beatGrid');
      inverseOps.push({ op: 'set_beat_grid', beatGrid: prevGrid });
      break;
    }

    case 'set_reveal': {
      const normalizedReveal = normalizeRevealInput(op);
      const fps = draft.metadata.fps || 30;
      const syncRevealEffect = (upperClipId, lowerClipId, effId) => {
        if (!normalizedReveal) {
          draft.timeline.effectRegions = (draft.timeline.effectRegions || []).filter((r) => r.id !== effId);
        } else if (upperClipId && lowerClipId) {
          const startSec = roundSec(normalizedReveal.startFrame / fps);
          const lengthFrames =
            normalizedReveal.lengthFrames ??
            Math.max(1, (normalizedReveal.endFrame ?? normalizedReveal.startFrame + 24) - normalizedReveal.startFrame);
          const durSec = roundSec(lengthFrames / fps);
          upsertSyncedEffectRegion(draft, {
            id: effId,
            kind: 'reveal',
            upperClipId,
            lowerClipId,
            startSec,
            endSec: roundSec(startSec + durSec),
            label: buildDefaultEffectLabel('reveal', { direction: normalizedReveal.direction || 'se' }),
            params: {
              direction: normalizedReveal.direction || 'se',
              startFrame: normalizedReveal.startFrame,
              lengthFrames,
              duration: durSec,
              ...(normalizedReveal.bandWidth !== undefined ? { bandWidth: normalizedReveal.bandWidth } : {}),
              ...(normalizedReveal.angleDeg !== undefined ? { angleDeg: normalizedReveal.angleDeg } : {}),
            },
            declaredParams: getDefaultEffectDeclaredParams('reveal'),
          });
        }
      };

      if (op.clipId) {
        const { clip } = findClip(draft, op.clipId);
        const prevClip = structuredClone(clip);
        clip.reveal = normalizedReveal;
        clip.updatedBy = actor;
        const lowerClip = draft.timeline.clips.find((c) => c.id !== clip.id) || clip;
        syncRevealEffect(clip.id, lowerClip.id, `eff_reveal_${clip.id}`);
        updatedClipIds.push(clip.id);
        changedFields.push('timeline.clips', 'timeline.effectRegions');
        inverseOps.push({ op: 'restore_clip', clip: prevClip });
      } else {
        const prevReveal = draft.reveal ? structuredClone(draft.reveal) : null;
        draft.reveal = normalizedReveal;
        const visClips = draft.timeline.clips.filter((c) => {
          const tr = draft.timeline.tracks.find((t) => t.id === c.trackId);
          return tr && tr.kind !== 'audio';
        });
        if (visClips.length >= 1) {
          const upper = visClips[visClips.length - 1];
          const lower = visClips[0];
          syncRevealEffect(upper.id, lower.id, 'eff_reveal_project');
          changedFields.push('timeline.effectRegions');
        }
        changedFields.push('reveal');
        inverseOps.push({ op: 'set_reveal', reveal: prevReveal });
      }
      break;
    }

    case 'set_shot_card': {
      const { clip } = findClip(draft, op.clipId);
      const prevClip = structuredClone(clip);
      clip.shotCard = op.shotCard;
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'queue_add': {
      const prevOrder = [...(draft.generationQueue || [])];
      const targetId = op.clipId || op.generationId;
      if (!targetId) {
        throw new HttpError(400, 'queue_add requires clipId or generationId', 'validation_error');
      }

      const targetClip = draft.timeline.clips.find(
        (c) => c.id === targetId || c.generation?.id === targetId,
      );
      // M1: Shared stale-version guard & normalize queue entries to clip.id
      assertNotStaleVersion(draft, {
        targetClip,
        clipId: targetClip?.id || targetId,
        version: op.version,
        newestPassedVersion: op.newestPassedVersion,
      });

      const canonicalId = targetClip ? targetClip.id : targetId;
      const next = prevOrder
        .map((id) => {
          const found = draft.timeline.clips.find((c) => c.id === id || c.generation?.id === id);
          return found ? found.id : id;
        })
        .filter((id) => id !== canonicalId && id !== targetId);
      if (op.position !== undefined && op.position <= next.length) {
        next.splice(op.position, 0, canonicalId);
      } else {
        next.push(canonicalId);
      }
      draft.generationQueue = next;
      syncQueuePositions(draft);
      changedFields.push('generationQueue');
      inverseOps.push({ op: 'queue_reorder', order: prevOrder });
      break;
    }

    case 'queue_remove': {
      const prevOrder = [...(draft.generationQueue || [])];
      const targetId = op.clipId || op.generationId;
      if (!targetId) {
        throw new HttpError(400, 'queue_remove requires clipId or generationId', 'validation_error');
      }
      const targetClip = draft.timeline.clips.find(
        (c) => c.id === targetId || c.generation?.id === targetId,
      );
      const canonicalId = targetClip ? targetClip.id : targetId;
      draft.generationQueue = prevOrder.filter(
        (id) => id !== targetId && id !== canonicalId && id !== targetClip?.generation?.id,
      );
      syncQueuePositions(draft);
      changedFields.push('generationQueue');
      inverseOps.push({ op: 'queue_reorder', order: prevOrder });
      break;
    }

    case 'queue_reorder': {
      const prevOrder = [...(draft.generationQueue || [])];
      const normalizeId = (id) => {
        const found = draft.timeline.clips.find((c) => c.id === id || c.generation?.id === id);
        return found ? found.id : id;
      };
      if (op.order) {
        draft.generationQueue = [...new Set(op.order.map(normalizeId))];
      } else if ((op.clipId || op.generationId) && op.position !== undefined) {
        const targetId = normalizeId(op.clipId || op.generationId);
        const filtered = prevOrder.map(normalizeId).filter((id) => id !== targetId);
        const pos = Math.max(0, Math.min(filtered.length, op.position));
        filtered.splice(pos, 0, targetId);
        draft.generationQueue = filtered;
      } else {
        throw new HttpError(400, 'queue_reorder requires order[] or clipId+position', 'validation_error');
      }
      syncQueuePositions(draft);
      changedFields.push('generationQueue');
      inverseOps.push({ op: 'queue_reorder', order: prevOrder });
      break;
    }


  }
}
