import crypto from 'node:crypto';
import path from 'node:path';
import {
  ClipOverlaySchema,
  GenerationSchema,
  HttpError,
  ShotSlotSchema,
  ShotSlotTakeSchema,
  TimelineClipSchema,
  parseCaptionsText,
  validateOverlayManifestAndParams,
  validateOverlayParamValue,
} from '../projects.mjs';
import {
  roundSec,
  formatTrackNotFoundError,
  assertContainedWorkspaceRelPath,
  assertNoSecretsInOpPayload,
  assertPinnedOriginalRefPreserved,
  findClip,
  findSlotClip,
  assertSlotSpeedLock,
  formatOverlayParamValueForSummary,
  readOptionalJson,
  readOptionalText,
  fileExists,
} from './support.mjs';

export async function applyImportAndSlotOp(draft, op, options, result) {
  const { actor, nowIso, workspaceDir, projectDir, internalUndo } = options;
  const { inverseOps, addedClipIds, updatedClipIds, changedFields } = result;
  switch (op.op) {
    case 'import_run': {
      // C1: Strictly contain runDir (and optional mediaPath/thumbPath/promptPath/workflowApiPath) inside workspaceDir
      assertNoSecretsInOpPayload(op.recipeJson, 'recipeJson');
      const resolvedRunDir = await assertContainedWorkspaceRelPath(op.runDir, {
        workspaceDir,
        projectDir,
        fieldName: 'runDir',
        allowProject: false,
      });
      if (op.mediaPath) {
        await assertContainedWorkspaceRelPath(op.mediaPath, { workspaceDir, projectDir, fieldName: 'mediaPath' });
      }
      if (op.thumbPath) {
        await assertContainedWorkspaceRelPath(op.thumbPath, { workspaceDir, projectDir, fieldName: 'thumbPath' });
      }
      if (op.promptPath) {
        await assertContainedWorkspaceRelPath(op.promptPath, { workspaceDir, projectDir, fieldName: 'promptPath' });
      }
      if (op.workflowApiPath) {
        await assertContainedWorkspaceRelPath(op.workflowApiPath, { workspaceDir, projectDir, fieldName: 'workflowApiPath' });
      }

      const recipeDisk = await readOptionalJson(path.join(resolvedRunDir, 'recipe.json'));
      const resultDisk = await readOptionalJson(path.join(resolvedRunDir, 'result.json'));
      const qaDisk = await readOptionalJson(path.join(resolvedRunDir, 'qa.json'));
      const promptDisk = await readOptionalText(path.join(resolvedRunDir, 'prompt.txt'));
      const workflowCandidate = path.join(resolvedRunDir, 'workflow-api.json');
      const nativeCandidate = path.join(resolvedRunDir, 'native.mp4');

      const hasWorkflowApi = await fileExists(workflowCandidate);
      const hasNativeMp4 = await fileExists(nativeCandidate);

      const recipeJson = op.recipeJson ?? recipeDisk ?? undefined;
      assertNoSecretsInOpPayload(recipeJson, 'recipeJson');
      const prompt = op.prompt ?? (promptDisk ? promptDisk.trim() : recipeJson?.prompt) ?? undefined;
      const promptPath = op.promptPath ?? (promptDisk !== null ? path.relative(workspaceDir, path.join(resolvedRunDir, 'prompt.txt')).replace(/\\/g, '/') : undefined);
      const workflowApiPath = op.workflowApiPath ?? (hasWorkflowApi ? path.relative(workspaceDir, workflowCandidate).replace(/\\/g, '/') : undefined);

      const trackId =
        op.trackId ??
        draft.timeline.tracks.find((t) => t.kind === 'video')?.id ??
        draft.timeline.tracks[0]?.id ??
        'trk_video_1';
      if (!draft.timeline.tracks.some((t) => t.id === trackId)) {
        throw formatTrackNotFoundError(draft, trackId);
      }

      const runBase = path.basename(resolvedRunDir).replace(/[^a-zA-Z0-9_-]/g, '_');
      const clipId = op.clipId ?? `clip_run_${runBase}_${crypto.randomBytes(2).toString('hex')}`;
      const trackClips = draft.timeline.clips.filter((c) => c.trackId === trackId);
      const startSec = roundSec(
        op.startSec ?? trackClips.reduce((m, c) => Math.max(m, c.startSec + c.durationSec), 0),
      );
      const durationSec = roundSec(
        op.durationSec ?? Number(resultDisk?.durationSec || recipeJson?.durationSec || 5),
      );

      const runSourceTransport = op.sourceTransport ?? {
        kind: 'local',
        label: op.nodeName ?? recipeJson?.nodeName ?? 'local-run-import',
        ...(op.nodeName ?? recipeJson?.nodeName ? { nodeName: op.nodeName ?? recipeJson?.nodeName } : {}),
      };

      let mediaId = op.mediaId ?? null;
      const mediaPath = op.mediaPath ?? (hasNativeMp4 ? nativeCandidate : undefined);
      if (!mediaId && mediaPath) {
        const assetId = `gen_run_${crypto.randomBytes(4).toString('hex')}`;
        const rel = path.isAbsolute(mediaPath) ? path.relative(workspaceDir, mediaPath) : mediaPath;
        const relPath = rel.replace(/\\/g, '/');
        draft.mediaBin.push({
          id: assetId,
          kind: 'generated',
          name: op.name ?? path.basename(resolvedRunDir),
          relPath,
          durationSec,
          sourceTransport: runSourceTransport,
          addedAt: nowIso,
        });
        mediaId = assetId;
        changedFields.push('mediaBin');
      }

      const status =
        resultDisk?.status === 'failed'
          ? 'failed'
          : mediaId || resultDisk?.status === 'done' || resultDisk?.ok === true
            ? 'done'
            : 'queued';

      const generation = GenerationSchema.parse({
        id: `gen_${runBase}`,
        status,
        engineId: op.engineId ?? recipeJson?.engineId,
        generator: op.generator ?? recipeJson?.generator,
        model: op.model ?? recipeJson?.model,
        workflow: op.workflow ?? recipeJson?.workflow,
        progress: status === 'done' ? 100 : 0,
        nodeId: op.nodeId ?? recipeJson?.nodeId ?? resultDisk?.nodeId,
        nodeName: op.nodeName ?? op.machine ?? recipeJson?.nodeName ?? recipeJson?.machine ?? resultDisk?.nodeName ?? resultDisk?.machine,
        gpuLabel: op.gpuLabel ?? op.gpu ?? recipeJson?.gpuLabel ?? recipeJson?.gpu ?? resultDisk?.gpuLabel ?? resultDisk?.gpu,
        machine: op.machine ?? op.nodeName ?? recipeJson?.machine ?? resultDisk?.machine,
        gpu: op.gpu ?? op.gpuLabel ?? recipeJson?.gpu ?? resultDisk?.gpu,
        sourceTransport: runSourceTransport,
        seed: op.seed ?? (typeof recipeJson?.seed === 'number' ? recipeJson.seed : undefined),
        union: op.union ?? recipeJson?.union,
        cfg: op.cfg ?? (typeof recipeJson?.cfg === 'number' ? recipeJson.cfg : undefined),
        prompt,
        promptPath,
        recipeJson,
        workflowApiPath,
        runDir: op.runDir,
        thumbPath: op.thumbPath,
        outputMediaId: mediaId ?? undefined,
        refs: op.refs || [],
        completedAt: status === 'done' ? nowIso : undefined,
        updatedAt: nowIso,
      });

      const shotCard = op.shotCard ?? (qaDisk
        ? {
            criticVerdict: qaDisk.verdict || qaDisk.criticVerdict || (qaDisk.pass ? 'PASS' : undefined),
            notes: qaDisk.notes || qaDisk.summary,
            stage: qaDisk.stage,
            version: recipeJson?.version,
          }
        : undefined);

      const newClip = TimelineClipSchema.parse({
        id: clipId,
        trackId,
        mediaId,
        name: op.name ?? path.basename(resolvedRunDir),
        startSec,
        durationSec,
        inSec: 0,
        outSec: durationSec,
        playbackRate: 1,
        volume: 1,
        muted: false,
        status: status === 'done' ? 'in_review' : 'in_progress',
        generation,
        refs: op.refs || [],
        shotCard,
        createdBy: actor,
        updatedBy: actor,
      });

      draft.timeline.clips.push(newClip);
      addedClipIds.push(clipId);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'remove_clip', clipId });
      break;
    }

    case 'restore_clip': {
      assertNoSecretsInOpPayload(op.clip?.sceneProps, 'sceneProps');
      assertNoSecretsInOpPayload(op.clip?.generation?.recipeJson, 'recipeJson');
      if (!draft.timeline.tracks.some((t) => t.id === op.clip.trackId)) {
        throw formatTrackNotFoundError(draft, op.clip.trackId);
      }
      if (!internalUndo) {
        assertSlotSpeedLock(op.clip, { playbackRate: op.clip.playbackRate, opName: 'restore_clip' });
      }
      const idx = draft.timeline.clips.findIndex((c) => c.id === op.clip.id);
      if (idx >= 0) {
        const prev = structuredClone(draft.timeline.clips[idx]);
        // C3: Enforce pinned original_reference immutability on public restore_clip
        if (!internalUndo) {
          assertPinnedOriginalRefPreserved(prev, op.clip);
        }
        draft.timeline.clips[idx] = TimelineClipSchema.parse(op.clip);
        updatedClipIds.push(op.clip.id);
        inverseOps.push({ op: 'restore_clip', clip: prev });
      } else {
        draft.timeline.clips.push(TimelineClipSchema.parse(op.clip));
        addedClipIds.push(op.clip.id);
        inverseOps.push({ op: 'remove_clip', clipId: op.clip.id });
      }
      changedFields.push('timeline.clips');
      break;
    }

    case 'import_captions': {
      const targetTrackId = op.trackId ?? draft.captions.activeTrackId ?? draft.captions.tracks[0]?.id ?? 'cap_en';
      let track = draft.captions.tracks.find((t) => t.id === targetTrackId);
      if (!track) {
        track = {
          id: targetTrackId,
          language: op.language ?? 'en',
          label: op.label ?? 'English',
          cues: [],
        };
        draft.captions.tracks.push(track);
      } else {
        if (op.language) track.language = op.language;
        if (op.label) track.label = op.label;
      }
      draft.captions.activeTrackId = targetTrackId;
      const prevCues = structuredClone(track.cues);
      const parsedCues = parseCaptionsText(op.content, op.format || 'srt');
      if (op.replace !== false) {
        track.cues = parsedCues;
      } else {
        const byId = new Map(track.cues.map((c) => [c.id, c]));
        for (const cue of parsedCues) byId.set(cue.id, cue);
        track.cues = [...byId.values()].sort((a, b) => a.startSec - b.startSec);
      }
      changedFields.push('captions');
      inverseOps.push({ op: 'add_captions', trackId: targetTrackId, cues: prevCues, replace: true });
      break;
    }

    case 'retime_caption': {
      const targetTrackId = op.trackId ?? draft.captions.activeTrackId ?? draft.captions.tracks[0]?.id;
      let track = draft.captions.tracks.find((t) => t.id === targetTrackId) ?? draft.captions.tracks[0];
      let cueIdx = track ? track.cues.findIndex((c) => c.id === op.cueId) : -1;
      if (cueIdx < 0) {
        for (const tr of draft.captions.tracks) {
          const i = tr.cues.findIndex((c) => c.id === op.cueId);
          if (i >= 0) {
            track = tr;
            cueIdx = i;
            break;
          }
        }
      }
      if (!track || cueIdx < 0) {
        throw new HttpError(404, `Caption cue '${op.cueId}' not found`, 'caption_not_found');
      }
      const prevCues = structuredClone(track.cues);
      const cue = { ...track.cues[cueIdx] };
      if (op.shiftSec !== undefined) {
        const nextStart = roundSec(Math.max(0, cue.startSec + op.shiftSec));
        const dur = Math.max(0.05, cue.endSec - cue.startSec);
        cue.startSec = nextStart;
        cue.endSec = roundSec(nextStart + dur);
        if (Array.isArray(cue.words)) {
          cue.words = cue.words.map((w) => ({
            ...w,
            startSec: roundSec(Math.max(0, w.startSec + op.shiftSec)),
            endSec: roundSec(Math.max(0.01, w.endSec + op.shiftSec)),
          }));
        }
      } else {
        if (op.startSec !== undefined) cue.startSec = roundSec(op.startSec);
        if (op.endSec !== undefined) cue.endSec = roundSec(op.endSec);
      }
      if (cue.endSec <= cue.startSec) {
        throw new HttpError(
          400,
          `Caption cue '${op.cueId}' endSec (${cue.endSec}) must be strictly greater than startSec (${cue.startSec}).`,
          'validation_error',
        );
      }
      track.cues[cueIdx] = cue;
      track.cues.sort((a, b) => a.startSec - b.startSec);
      changedFields.push('captions');
      inverseOps.push({ op: 'add_captions', trackId: track.id, cues: prevCues, replace: true });
      break;
    }

    case 'add_overlay': {
      assertNoSecretsInOpPayload(op.params, 'params');
      await assertContainedWorkspaceRelPath(op.overlayDir, {
        workspaceDir,
        projectDir,
        fieldName: 'overlayDir',
      });
      const aspect = draft.metadata.canvas?.aspectRatio || '16:9';
      const valRes = validateOverlayManifestAndParams(op.manifest, op.params || {}, { aspect });
      if (!valRes.valid) {
        throw new HttpError(
          400,
          valRes.errors.join('; '),
          'overlay_param_invalid',
          { errors: valRes.errors },
        );
      }
      const trackId =
        op.trackId ??
        draft.timeline.tracks.find((t) => t.kind === 'overlay')?.id ??
        draft.timeline.tracks[0]?.id ??
        'trk_overlay_1';
      if (!draft.timeline.tracks.some((t) => t.id === trackId)) {
        throw formatTrackNotFoundError(draft, trackId);
      }
      const clipId = op.clipId ?? `clip_ov_${crypto.randomBytes(4).toString('hex')}`;
      if (draft.timeline.clips.some((c) => c.id === clipId)) {
        throw new HttpError(409, `Clip '${clipId}' already exists`, 'clip_exists');
      }
      const startSec = roundSec(op.startSec ?? 0);
      const durationSec = roundSec(op.durationSec ?? Math.max(2, Math.min(draft.metadata.durationSec || 5, 10)));
      const clipName = op.name ?? valRes.manifest.name ?? op.overlayId;
      const overlayPayload = ClipOverlaySchema.parse({
        overlayId: op.overlayId,
        overlayDir: op.overlayDir.replace(/\\/g, '/'),
        manifest: valRes.manifest,
        params: valRes.resolvedParams,
      });

      const newClip = TimelineClipSchema.parse({
        id: clipId,
        trackId,
        mediaId: null,
        name: clipName,
        startSec,
        durationSec,
        inSec: 0,
        outSec: durationSec,
        playbackRate: 1,
        volume: 1,
        muted: false,
        overlay: overlayPayload,
        createdBy: actor,
        updatedBy: actor,
      });

      draft.timeline.clips.push(newClip);
      addedClipIds.push(clipId);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'remove_clip', clipId });
      break;
    }

    case 'set_overlay_param': {
      assertNoSecretsInOpPayload(op.value, 'value');
      const { clip } = findClip(draft, op.clipId);
      if (!clip.overlay) {
        throw new HttpError(400, `Clip '${clip.id}' is not an HTML overlay clip.`, 'not_an_overlay_clip');
      }
      const paramDef = (clip.overlay.manifest?.params || []).find((p) => p.key === op.key);
      if (!paramDef) {
        const available = (clip.overlay.manifest?.params || []).map((p) => p.key).join(', ');
        throw new HttpError(
          400,
          `Overlay param '${op.key}' is not declared in '${clip.overlay.overlayId}'. Available params: ${available || 'none'}.`,
          'overlay_param_invalid',
          { clipId: clip.id, key: op.key },
        );
      }
      const aspect = draft.metadata.canvas?.aspectRatio || '16:9';
      const check = validateOverlayParamValue(paramDef, op.value, { aspect });
      if (!check.ok) {
        throw new HttpError(400, check.error, 'overlay_param_invalid', {
          clipId: clip.id,
          key: op.key,
          value: op.value,
        });
      }
      const prevClip = structuredClone(clip);
      clip.overlay = {
        ...clip.overlay,
        params: {
          ...(clip.overlay.params || {}),
          [op.key]: check.value,
        },
      };
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      result.customSummary = `Set ${paramDef.label} to ${formatOverlayParamValueForSummary(check.value)} on ${clip.name}`;
      break;
    }

    case 'update_overlay': {
      assertNoSecretsInOpPayload(op.params, 'params');
      const { clip } = findClip(draft, op.clipId);
      if (!clip.overlay) {
        throw new HttpError(400, `Clip '${clip.id}' is not an HTML overlay clip.`, 'not_an_overlay_clip');
      }
      const prevClip = structuredClone(clip);
      const nextManifest = op.manifest ?? clip.overlay.manifest;
      const mergedParams = {
        ...(clip.overlay.params || {}),
        ...(op.params || {}),
      };
      const aspect = draft.metadata.canvas?.aspectRatio || '16:9';
      const valRes = validateOverlayManifestAndParams(nextManifest, mergedParams, { aspect });
      if (!valRes.valid) {
        throw new HttpError(400, valRes.errors.join('; '), 'overlay_param_invalid', {
          errors: valRes.errors,
        });
      }
      clip.overlay = ClipOverlaySchema.parse({
        ...clip.overlay,
        manifest: valRes.manifest,
        params: valRes.resolvedParams,
      });
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'slot_set': {
      assertNoSecretsInOpPayload(op.extraFields, 'extraFields');
      assertNoSecretsInOpPayload(op.recipe, 'recipe');
      const { clip } = findSlotClip(draft, op);
      const prevClip = structuredClone(clip);
      if (op.voiceStem) {
        await assertContainedWorkspaceRelPath(op.voiceStem, { workspaceDir, projectDir, fieldName: 'voiceStem' });
      }
      if (Array.isArray(op.guidePasses)) {
        for (const gp of op.guidePasses) {
          await assertContainedWorkspaceRelPath(gp.path, { workspaceDir, projectDir, fieldName: 'guidePass.path' });
        }
      }
      if (Array.isArray(op.keys)) {
        for (const k of op.keys) {
          await assertContainedWorkspaceRelPath(k.path, { workspaceDir, projectDir, fieldName: 'key.path' });
        }
      }
      if (Array.isArray(op.refs)) {
        for (const r of op.refs) {
          await assertContainedWorkspaceRelPath(r.path, { workspaceDir, projectDir, fieldName: 'ref.path' });
        }
      }

      const nextSlot = {
        ...clip.slot,
        ...(op.act !== undefined ? { act: op.act } : {}),
        ...(op.prompt !== undefined ? { prompt: op.prompt } : {}),
        ...(op.dialogue !== undefined ? { dialogue: op.dialogue } : {}),
        ...(op.voiceStem !== undefined ? { voiceStem: op.voiceStem } : {}),
        ...(op.beatSec !== undefined ? { beatSec: op.beatSec } : {}),
        ...(op.beatBar !== undefined ? { beatBar: op.beatBar } : {}),
        ...(op.holdFrames !== undefined ? { holdFrames: op.holdFrames } : {}),
        ...(op.ownerNote !== undefined ? { ownerNote: op.ownerNote } : {}),
        ...(op.riskScore !== undefined ? { riskScore: op.riskScore } : {}),
        ...(op.recipe !== undefined ? { recipe: op.recipe } : {}),
        ...(op.guidePasses !== undefined ? { guidePasses: op.guidePasses } : {}),
        ...(op.keys !== undefined ? { keys: op.keys } : {}),
        ...(op.refs !== undefined ? { refs: op.refs } : {}),
        ...(op.extraFields !== undefined
          ? { extraFields: { ...(clip.slot.extraFields || {}), ...op.extraFields } }
          : {}),
      };

      clip.slot = ShotSlotSchema.parse(nextSlot);
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'slot_gate': {
      const { clip } = findSlotClip(draft, op);
      const prevClip = structuredClone(clip);
      clip.slot.gateVerdicts = {
        ...(clip.slot.gateVerdicts || {}),
        [op.gate]: op.verdict,
      };
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'slot_status': {
      const { clip } = findSlotClip(draft, op);
      const prevClip = structuredClone(clip);
      clip.slot.status = op.status;
      if (op.status === 'hold') {
        clip.slot.selectedTakeId = null;
      }
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'slot_take_add': {
      await assertContainedWorkspaceRelPath(op.path, { workspaceDir, projectDir, fieldName: 'path' });
      const { clip } = findSlotClip(draft, op);
      const prevClip = structuredClone(clip);
      const takes = [...(clip.slot.takes || [])];
      let takeId = op.id;
      if (takeId) {
        if (takes.some((t) => t.id === takeId)) {
          throw new HttpError(
            409,
            `Shot slot '${clip.slot.shotId}' already has take '${takeId}'; slot takes are append-only.`,
            'slot_take_exists',
            { shotId: clip.slot.shotId, clipId: clip.id, takeId, rule: 'append_only_takes' },
          );
        }
      } else {
        let seq = takes.length + 1;
        takeId = `t${seq}`;
        while (takes.some((t) => t.id === takeId)) {
          seq += 1;
          takeId = `t${seq}`;
        }
      }
      const newTake = ShotSlotTakeSchema.parse({
        id: takeId,
        label: op.label ?? takeId,
        path: op.path.replace(/\\/g, '/'),
        engineId: op.engineId,
        recipeId: op.recipeId,
        seed: op.seed,
        createdAt: nowIso,
        gateVerdicts: op.gateVerdicts,
        note: op.note,
      });
      clip.slot.takes = [...takes, newTake];
      if (clip.slot.status === 'planned' || clip.slot.status === 'ready' || clip.slot.status === 'rendering') {
        clip.slot.status = 'take_qa';
      }
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'slot_take_select': {
      const { clip } = findSlotClip(draft, op);
      if (clip.slot.status === 'hold') {
        throw new HttpError(
          409,
          `Shot slot '${clip.slot.shotId}' is on HOLD (${clip.slot.holdReason || 'held'}); release HOLD before selecting take '${op.takeId}'.`,
          'slot_on_hold',
          {
            error: 'slot_on_hold',
            shotId: clip.slot.shotId,
            clipId: clip.id,
            reason: clip.slot.holdReason || 'held',
            rule: 'hold_blocks_selection',
          },
        );
      }
      const take = (clip.slot.takes || []).find((t) => t.id === op.takeId);
      if (!take) {
        throw new HttpError(
          404,
          `Take '${op.takeId}' not found on shot slot '${clip.slot.shotId}'.`,
          'take_not_found',
          { shotId: clip.slot.shotId, clipId: clip.id, takeId: op.takeId },
        );
      }
      const prevClip = structuredClone(clip);
      clip.slot.selectedTakeId = take.id;
      if (clip.slot.status !== 'provisional') {
        clip.slot.status = 'selected';
      }
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      const takeIdx = (clip.slot.takes || []).findIndex((t) => t.id === take.id);
      const takeLabel = take.label?.trim() || `Take ${takeIdx >= 0 ? takeIdx + 1 : 1}`;
      result.customSummary = `Made ${takeLabel} active on ${clip.name}`;
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'slot_hold': {
      const { clip } = findSlotClip(draft, op);
      const prevClip = structuredClone(clip);
      clip.slot.status = 'hold';
      clip.slot.selectedTakeId = null;
      clip.slot.holdReason = op.reason;
      clip.slot.ownerNote = op.ownerNote ?? op.reason;
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      result.customSummary = `Put shot ${clip.slot.shotId} on HOLD: ${op.reason}`;
      break;
    }

    case 'slot_release': {
      const { clip } = findSlotClip(draft, op);
      if (op.status === 'hold') {
        throw new HttpError(400, `Cannot release HOLD on shot '${clip.slot.shotId}' into status 'hold'.`, 'validation_error');
      }
      const prevClip = structuredClone(clip);
      clip.slot.status = op.status ?? 'take_qa';
      delete clip.slot.holdReason;
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      result.customSummary = `Released HOLD on shot ${clip.slot.shotId} (status: ${clip.slot.status})`;
      break;
    }


  }
}
