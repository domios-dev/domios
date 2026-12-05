import fs from 'node:fs/promises';
import {
  ChangeLogEntrySchema,
  HttpError,
  ProjectStateSchema,
  atomicWriteJson,
  generateUlid,
  resolveContainedPath,
} from './projects.mjs';
import {
  StudioOpSchema,
  OpsBatchRequestSchema,
} from './ops/schemas.mjs';
import {
  CUT_TOUCHING_OPS,
  formatZodIssuesSummary,
  pruneOwnerCutTimestamps,
  resolveTargetClipIdsForCutCheck,
  assertOwnerCutNotRecentlyEdited,
  summarizeOps,
} from './ops/support.mjs';
import { applySingleOp } from './ops/mutations.mjs';
export * from './ops/schemas.mjs';
export { formatPlainEnglishChangeSummary } from './ops/support.mjs';
export { lintProject } from './ops/lint.mjs';
export { buildSchemaBundle } from './ops/schema-bundle.mjs';
export { importShotSlotsEdl, computeShotSlotsQueue } from './ops/shot-slots.mjs';

const OWNER_COALESCE_WINDOW_MS = 10_000;

const COALESCABLE_OWNER_OPS = new Set([
  'move_clip',
  'trim_clip',
  'update_clip',
  'set_speed',
  'set_volume',
  'set_duck',
  'set_transition',
  'set_pip',
  'set_scene_params',
  'set_blend_mode',
  'set_opacity_keys',
  'set_framing',
  'set_shot_card',
  'set_active_take',
  'set_audio_follow',
  'set_overlay_param',
  'update_overlay',
  'set_reveal',
  'update_effect_region',
  'set_effect_param',
  'set_blend_region',
  'edit_caption',
  'retime_caption',
  'set_format',
  'set_drop',
  'set_beat_grid',
  'slot_set',
  'slot_status',
  'slot_gate',
  'set_clip_transform',
  'update_clip_mask',
  'set_clip_keyframe',
]);

function getOpCoalesceTargetKey(op) {
  if (!op || typeof op !== 'object' || !COALESCABLE_OWNER_OPS.has(op.op)) return null;
  if (op.ripple) return null;
  switch (op.op) {
    case 'update_effect_region':
      return op.id ? `region:${op.id}` : null;
    case 'set_effect_param':
      return op.effectId ? `region:${op.effectId}` : null;
    case 'set_blend_region':
      return op.id
        ? `region:${op.id}`
        : op.upperClipId && op.lowerClipId
          ? `region:${op.upperClipId}:${op.lowerClipId}`
          : null;
    case 'set_reveal':
      return op.clipId ? `reveal:${op.clipId}` : 'reveal:project';
    case 'set_overlay_param':
    case 'update_overlay':
      return op.clipId ? `overlay:${op.clipId}` : null;
    case 'edit_caption':
    case 'retime_caption':
      return op.cueId ? `caption:${op.trackId || 'active'}:${op.cueId}` : null;
    case 'set_format':
      return 'project:format';
    case 'set_drop':
      return 'project:drop';
    case 'set_beat_grid':
      return 'project:beat_grid';
    case 'slot_set':
    case 'slot_status':
    case 'slot_gate':
      return op.clipId ? `clip:${op.clipId}` : op.shotId ? `slot:${op.shotId}` : null;
    default:
      return op.clipId ? `clip:${op.clipId}` : null;
  }
}

function getBatchCoalesceSignature(opsList) {
  if (!Array.isArray(opsList) || opsList.length !== 1) return null;
  const op = opsList[0];
  const targetKey = getOpCoalesceTargetKey(op);
  if (!targetKey) return null;
  return `${op.op}::${targetKey}`;
}

// ============================================================================
// Zod Schemas for All Typed Studio Ops (mirrors src/shared/ops.ts)
// ============================================================================

async function syncMusicLockFile(projectDir, musicLockFileName, musicLock, nowIso) {
  if (!projectDir) return;
  const lockAbs = await resolveContainedPath(projectDir, musicLockFileName);
  if (musicLock) {
    await atomicWriteJson(lockAbs, { ...musicLock, updatedAt: nowIso });
  } else {
    await fs.rm(lockAbs, { force: true }).catch(() => {});
  }
}

export async function applyOpsBatch({ projectStore, sseHub, configStore = null, slug, rawBody }) {
  const parsed = OpsBatchRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    throw new HttpError(
      400,
      formatZodIssuesSummary(parsed.error),
      'validation_error',
      parsed.error.flatten(),
    );
  }
  const { expectedRevision, actor, dryRun = false, ops } = parsed.data;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const projectDir = await projectStore.getProjectDir(slug);
  let musicLockFileName = 'music.lock';
  let libraries = [];
  if (configStore) {
    try {
      const cfg = await configStore.getConfig();
      if (cfg?.project?.musicLockFileName) musicLockFileName = cfg.project.musicLockFileName;
      if (Array.isArray(cfg?.libraries)) libraries = cfg.libraries;
    } catch {
      // fallback to default music.lock and empty libraries
    }
  }

  // Global dry-run simulation: zero writes (project.json, music.lock), zero revision bump, zero SSE
  if (dryRun) {
    const current = await projectStore.getProject(slug);
    const draft = structuredClone(current);
    const refusals = [];
    const appliedOps = [];
    const addedClipIds = new Set();
    const updatedClipIds = new Set();
    const removedClipIds = new Set();
    const changedFields = new Set();

    if (expectedRevision !== undefined && current.metadata.revision !== expectedRevision) {
      refusals.push({
        code: 'revision_conflict',
        status: 409,
        message: `project changed (rev ${current.metadata.revision}), re-read with vs status`,
        details: {
          currentRevision: current.metadata.revision,
          expectedRevision,
        },
      });
    }

    pruneOwnerCutTimestamps(draft, nowMs);
    try {
      assertOwnerCutNotRecentlyEdited(draft, actor, ops, nowMs);
    } catch (err) {
      refusals.push({
        code: err?.code || 'owner_cut_conflict',
        status: err?.status || 409,
        message: err?.message || 'cut recently edited by owner',
        details: err?.details,
      });
    }

    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      try {
        const res = await applySingleOp(draft, op, {
          actor,
          nowIso,
          nowMs,
          workspaceDir: projectStore.workspaceDir,
          projectDir,
          libraries,
          musicLockFileName,
        });
        appliedOps.push(op);
        res.addedClipIds.forEach((id) => addedClipIds.add(id));
        res.updatedClipIds.forEach((id) => updatedClipIds.add(id));
        res.removedClipIds.forEach((id) => removedClipIds.add(id));
        res.changedFields.forEach((f) => changedFields.add(f));
      } catch (err) {
        refusals.push({
          opIndex: i,
          op: op.op,
          code: err?.code || 'op_refused',
          status: err?.status || 400,
          message: err?.message || String(err),
          details: err?.details,
        });
      }
    }

    if (refusals.length === 0) {
      const schemaCheck = ProjectStateSchema.safeParse(draft);
      if (!schemaCheck.success) {
        refusals.push({
          code: 'invalid_project_schema',
          status: 400,
          message: 'Simulated project state failed schema validation',
          details: schemaCheck.error.flatten(),
        });
      }
    }

    const ok = refusals.length === 0;
    return {
      ok,
      dryRun: true,
      revision: current.metadata.revision,
      wouldRevision: ok ? current.metadata.revision + 1 : current.metadata.revision,
      appliedOps,
      diff: {
        addedClipIds: [...addedClipIds],
        updatedClipIds: [...updatedClipIds],
        removedClipIds: [...removedClipIds],
        changedFields: [...changedFields],
      },
      refusals,
      project: ok ? draft : undefined,
    };
  }

  let entry = null;
  let diff = null;
  let previousRevision = 0;
  let batchMusicLockTouched = false;

  const { project } = await projectStore.mutateProject(slug, async (draft, current) => {
    previousRevision = current.metadata.revision;
    if (expectedRevision !== undefined && current.metadata.revision !== expectedRevision) {
      throw new HttpError(
        409,
        `project changed (rev ${current.metadata.revision}), re-read with vs status`,
        'revision_conflict',
        {
          error: 'revision_conflict',
          currentRevision: current.metadata.revision,
          expectedRevision,
        },
      );
    }

    // H1: Prune expired owner cut timestamps on every write
    pruneOwnerCutTimestamps(draft, nowMs);

    // 10-second Owner Cut Conflict Rule (including restore_clip)
    assertOwnerCutNotRecentlyEdited(draft, actor, ops, nowMs);

    const addedClipIds = new Set();
    const updatedClipIds = new Set();
    const removedClipIds = new Set();
    const changedFields = new Set();
    const allInverseOps = [];
    const ownerCutIdsToRecord = new Set();
    const customSummaries = [];

    for (const op of ops) {
      const preCutIds =
        actor.kind === 'owner' && CUT_TOUCHING_OPS.has(op.op)
          ? resolveTargetClipIdsForCutCheck(draft, op)
          : [];

      const res = await applySingleOp(draft, op, {
        actor,
        nowIso,
        nowMs,
        workspaceDir: projectStore.workspaceDir,
        projectDir,
        libraries,
        musicLockFileName,
      });
      res.addedClipIds.forEach((id) => addedClipIds.add(id));
      res.updatedClipIds.forEach((id) => updatedClipIds.add(id));
      res.removedClipIds.forEach((id) => removedClipIds.add(id));
      res.changedFields.forEach((f) => changedFields.add(f));
      if (res.musicLockTouched) batchMusicLockTouched = true;
      if (res.customSummary) customSummaries.push(res.customSummary);
      // Inverse ops must replay in reverse order
      allInverseOps.unshift(...res.inverseOps);

      // H1: Record 10s owner-cut lock across ALL CUT_TOUCHING_OPS
      if (actor.kind === 'owner' && CUT_TOUCHING_OPS.has(op.op)) {
        for (const cid of preCutIds) ownerCutIdsToRecord.add(cid);
        for (const cid of res.addedClipIds) ownerCutIdsToRecord.add(cid);
        for (const cid of res.updatedClipIds) ownerCutIdsToRecord.add(cid);
        for (const cid of res.removedClipIds) ownerCutIdsToRecord.add(cid);
      }
    }

    if (actor.kind === 'owner' && ownerCutIdsToRecord.size > 0) {
      draft.ownerCutTimestamps = { ...(draft.ownerCutTimestamps || {}) };
      for (const cid of ownerCutIdsToRecord) {
        draft.ownerCutTimestamps[cid] = nowMs;
      }
    }

    const changedClipIds = [...new Set([...addedClipIds, ...updatedClipIds, ...removedClipIds])];
    diff = {
      addedClipIds: [...addedClipIds],
      updatedClipIds: [...updatedClipIds],
      removedClipIds: [...removedClipIds],
      changedFields: [...changedFields],
    };

    const summaryText =
      customSummaries.length === ops.length && customSummaries.length > 0
        ? customSummaries.join('; ')
        : summarizeOps(ops, actor);

    const prevLog = draft.changeLog || [];
    const lastEntry = prevLog.length > 0 ? prevLog[prevLog.length - 1] : null;
    const currentSig = actor.kind === 'owner' ? getBatchCoalesceSignature(ops) : null;
    const lastSig =
      lastEntry && !lastEntry.undoneAt && lastEntry.actor?.kind === 'owner'
        ? getBatchCoalesceSignature(lastEntry.ops)
        : null;
    const lastAtMs = lastEntry ? Date.parse(lastEntry.at) : Number.NaN;
    const canCoalesce =
      Boolean(currentSig && lastSig && currentSig === lastSig) &&
      Number.isFinite(lastAtMs) &&
      nowMs - lastAtMs >= 0 &&
      nowMs - lastAtMs <= OWNER_COALESCE_WINDOW_MS;

    if (canCoalesce && lastEntry) {
      const mergedClipIds = [...new Set([...(lastEntry.changedClipIds || []), ...changedClipIds])];
      entry = ChangeLogEntrySchema.parse({
        id: lastEntry.id,
        revision: current.metadata.revision + 1,
        at: nowIso,
        actor,
        ops,
        inverseOps: lastEntry.inverseOps,
        changedClipIds: mergedClipIds,
        summary: summaryText,
      });
      draft.changeLog = [...prevLog.slice(0, -1), entry].slice(-200);
    } else {
      entry = ChangeLogEntrySchema.parse({
        id: `chg_${generateUlid(nowMs)}`,
        revision: current.metadata.revision + 1,
        at: nowIso,
        actor,
        ops,
        inverseOps: allInverseOps,
        changedClipIds,
        summary: summaryText,
      });
      draft.changeLog = [...prevLog, entry].slice(-200);
    }
  });

  // M2: Persist/unlink music.lock ONLY after all ops in the batch committed cleanly
  if (batchMusicLockTouched) {
    await syncMusicLockFile(projectDir, musicLockFileName, project.musicLock ?? null, nowIso);
  }

  sseHub.broadcast({
    type: 'ops_applied',
    projectSlug: slug,
    revision: project.metadata.revision,
    actor,
    changedClipIds: entry.changedClipIds,
    entry,
  });

  return {
    ok: true,
    revision: project.metadata.revision,
    previousRevision,
    diff,
    appliedOps: ops,
    entry,
    project,
  };
}

export async function undoOpsEntry({ projectStore, sseHub, configStore = null, slug, entryId, actor = { kind: 'agent' } }) {
  const project = await projectStore.getProject(slug);
  const log = project.changeLog || [];
  const target = log.find((e) => e.id === entryId);
  if (!target) {
    throw new HttpError(404, `Change log entry '${entryId}' not found`, 'changelog_entry_not_found');
  }
  // H2: Server-side actor-matched undo guard (owners undo only owner entries; agents undo only agent entries)
  if (target.actor?.kind && target.actor.kind !== actor.kind) {
    throw new HttpError(
      403,
      `Actor '${actor.kind}' cannot undo a change authored by '${target.actor.kind}'`,
      'undo_forbidden',
      { entryId, entryActorKind: target.actor.kind, requestActorKind: actor.kind },
    );
  }
  if (target.undoneAt) {
    throw new HttpError(409, `Change log entry '${entryId}' was already undone`, 'already_undone');
  }
  if (!Array.isArray(target.inverseOps) || target.inverseOps.length === 0) {
    throw new HttpError(400, `Change log entry '${entryId}' has no inverse operations`, 'not_undoable');
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const projectDir = await projectStore.getProjectDir(slug);
  let musicLockFileName = 'music.lock';
  let libraries = [];
  if (configStore) {
    try {
      const cfg = await configStore.getConfig();
      if (cfg?.project?.musicLockFileName) musicLockFileName = cfg.project.musicLockFileName;
      if (Array.isArray(cfg?.libraries)) libraries = cfg.libraries;
    } catch {
      // fallback to default music.lock and empty libraries
    }
  }
  let undoEntry = null;
  let previousRevision = project.metadata.revision;
  let diff = null;
  let undoMusicLockTouched = false;

  const { project: saved } = await projectStore.mutateProject(slug, async (draft, current) => {
    previousRevision = current.metadata.revision;
    const orig = (draft.changeLog || []).find((e) => e.id === entryId);
    if (!orig) {
      throw new HttpError(404, `Change log entry '${entryId}' not found`, 'changelog_entry_not_found');
    }
    if (orig.actor?.kind && orig.actor.kind !== actor.kind) {
      throw new HttpError(
        403,
        `Actor '${actor.kind}' cannot undo a change authored by '${orig.actor.kind}'`,
        'undo_forbidden',
        { entryId, entryActorKind: orig.actor.kind, requestActorKind: actor.kind },
      );
    }
    if (orig.undoneAt) {
      throw new HttpError(409, `Change log entry '${entryId}' was already undone`, 'already_undone');
    }

    pruneOwnerCutTimestamps(draft, nowMs);

    const addedClipIds = new Set();
    const updatedClipIds = new Set();
    const removedClipIds = new Set();
    const changedFields = new Set();
    const redoOps = [];

    for (const rawInvOp of orig.inverseOps) {
      const invOp = StudioOpSchema.parse(rawInvOp);
      const res = await applySingleOp(draft, invOp, {
        actor,
        nowIso,
        nowMs,
        workspaceDir: projectStore.workspaceDir,
        projectDir,
        musicLockFileName,
        internalUndo: true,
      });
      res.addedClipIds.forEach((id) => addedClipIds.add(id));
      res.updatedClipIds.forEach((id) => updatedClipIds.add(id));
      res.removedClipIds.forEach((id) => removedClipIds.add(id));
      res.changedFields.forEach((f) => changedFields.add(f));
      if (res.musicLockTouched) undoMusicLockTouched = true;
      redoOps.unshift(...res.inverseOps);
    }

    orig.undoneAt = nowIso;
    const changedClipIds = [...new Set([...addedClipIds, ...updatedClipIds, ...removedClipIds])];
    diff = {
      addedClipIds: [...addedClipIds],
      updatedClipIds: [...updatedClipIds],
      removedClipIds: [...removedClipIds],
      changedFields: [...changedFields],
    };

    undoEntry = ChangeLogEntrySchema.parse({
      id: `chg_${generateUlid(nowMs)}`,
      revision: current.metadata.revision + 1,
      at: nowIso,
      actor,
      ops: orig.inverseOps,
      inverseOps: redoOps,
      changedClipIds,
      summary: `undo ${entryId} (${orig.summary})`,
    });

    draft.changeLog = [...(draft.changeLog || []), undoEntry].slice(-200);
  });

  if (undoMusicLockTouched) {
    await syncMusicLockFile(projectDir, musicLockFileName, saved.musicLock ?? null, nowIso);
  }

  sseHub.broadcast({
    type: 'ops_applied',
    projectSlug: slug,
    revision: saved.metadata.revision,
    actor,
    changedClipIds: undoEntry.changedClipIds,
    entry: undoEntry,
  });

  return {
    ok: true,
    undoneEntryId: entryId,
    revision: saved.metadata.revision,
    previousRevision,
    diff,
    entry: undoEntry,
    project: saved,
  };
}

// ============================================================================
// Project Self-Check Lint Engine (GET /api/projects/:slug/lint)
// ============================================================================
