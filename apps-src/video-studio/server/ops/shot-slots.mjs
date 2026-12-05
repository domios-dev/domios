import crypto from 'node:crypto';
import path from 'node:path';
import {
  ChangeLogEntrySchema,
  HttpError,
  ShotSlotGuidePassSchema,
  ShotSlotKeySchema,
  ShotSlotRefSchema,
  ShotSlotSchema,
  ShotSlotStatusSchema,
  TimelineClipSchema,
  generateUlid,
  resolveShotSlotPlayback,
} from '../projects.mjs';
import {
  roundSec,
  formatTrackNotFoundError,
} from './support.mjs';

function normalizeEdlShotEntry(raw, idx, fps, runningStartSec) {
  if (!raw || typeof raw !== 'object') {
    throw new HttpError(400, `EDL shot entry at index ${idx} must be an object.`, 'validation_error');
  }
  const shotId = String(raw.shot ?? raw.shotId ?? '').trim();
  if (!shotId) {
    throw new HttpError(400, `EDL shot entry at index ${idx} requires a non-empty 'shot' identifier.`, 'validation_error');
  }

  // Enforce strict 1.0x speed lock on EDL import
  if (raw.speed !== undefined && raw.speed !== null) {
    const speedNum = Number(raw.speed);
    if (!Number.isFinite(speedNum) || Math.abs(speedNum - 1.0) > 1e-6) {
      throw new HttpError(
        409,
        `Shot slot '${shotId}' has speed ${raw.speed}x; shot slots are speed-locked at 1.0x and silent retiming is forbidden.`,
        'slot_speed_locked',
        {
          error: 'slot_speed_locked',
          shotId,
          cutIndex: raw.cut ?? raw.cutIndex ?? idx,
          attemptedSpeed: raw.speed,
          rule: 'speed_locked_1.0',
        },
      );
    }
  }

  const cutIndex =
    raw.cut !== undefined && raw.cut !== null
      ? Number(raw.cut)
      : raw.cutIndex !== undefined && raw.cutIndex !== null
        ? Number(raw.cutIndex)
        : idx;

  const srcInFrame = Math.max(0, Math.round(Number(raw.src_in ?? raw.srcInFrame ?? 0)));
  const rawFrames = raw.frames ?? raw.grid_frames ?? raw.gridFrames;
  const srcOutFrame =
    raw.src_out !== undefined && raw.src_out !== null
      ? Math.max(srcInFrame, Math.round(Number(raw.src_out)))
      : raw.srcOutFrame !== undefined && raw.srcOutFrame !== null
        ? Math.max(srcInFrame, Math.round(Number(raw.srcOutFrame)))
        : srcInFrame + Math.max(1, Math.round(Number(rawFrames ?? 24)));

  const gridFrames = Math.max(
    1,
    Math.round(Number(rawFrames ?? Math.max(1, srcOutFrame - srcInFrame))),
  );

  const editInFrame =
    raw.edit_in !== undefined && raw.edit_in !== null ? Math.max(0, Number(raw.edit_in)) : undefined;
  const editOutFrame =
    raw.edit_out !== undefined && raw.edit_out !== null ? Math.max(0, Number(raw.edit_out)) : undefined;

  const editFrameSpan =
    editInFrame !== undefined && editOutFrame !== undefined && editOutFrame > editInFrame
      ? editOutFrame - editInFrame
      : gridFrames;

  const startSec = editInFrame !== undefined ? roundSec(editInFrame / fps) : roundSec(runningStartSec);
  const durationSec = roundSec(Math.max(1 / fps, editFrameSpan / fps));

  const guidePasses = Array.isArray(raw.guide_passes ?? raw.guidePasses)
    ? (raw.guide_passes ?? raw.guidePasses).map((g, gIdx) =>
        typeof g === 'string'
          ? { kind: 'guide', label: `Guide ${gIdx + 1}`, path: g }
          : ShotSlotGuidePassSchema.parse({
              kind: g.kind || 'guide',
              label: g.label || g.kind || `Guide ${gIdx + 1}`,
              path: g.path,
              ...(g.settings ? { settings: g.settings } : {}),
            }),
      )
    : undefined;

  const keys = Array.isArray(raw.keys)
    ? raw.keys.map((k, kIdx) =>
        ShotSlotKeySchema.parse({
          id: k.id || `kf-f${String(k.frameIndex ?? kIdx).padStart(3, '0')}`,
          frameIndex: Number(k.frameIndex ?? k.frame_index ?? kIdx),
          sourceGuideFrame: Number(k.sourceGuideFrame ?? k.source_guide_frame ?? Number(k.frameIndex ?? kIdx) + 1),
          path: k.path,
          ...(k.label ? { label: k.label } : {}),
        }),
      )
    : undefined;

  const refs = Array.isArray(raw.refs)
    ? raw.refs.map((r, rIdx) =>
        ShotSlotRefSchema.parse({
          role: r.role || 'reference',
          category: r.category || 'canon',
          label: r.label || `${r.role || 'ref'} ${rIdx + 1}`,
          path: r.path,
          ...(r.pinned !== undefined ? { pinned: Boolean(r.pinned) } : {}),
        }),
      )
    : undefined;

  const extraFields = {
    ...(raw.extra && typeof raw.extra === 'object' ? raw.extra : {}),
    ...(raw.extraFields && typeof raw.extraFields === 'object' ? raw.extraFields : {}),
    ...(raw.rule !== undefined ? { rule: raw.rule } : {}),
  };

  return {
    shotId,
    cutIndex,
    act: raw.act !== undefined ? String(raw.act) : undefined,
    srcInFrame,
    srcOutFrame,
    gridFrames,
    startSec,
    durationSec,
    guidePasses,
    keys,
    refs,
    prompt: raw.prompt !== undefined ? String(raw.prompt) : undefined,
    dialogue: raw.dialogue !== undefined ? String(raw.dialogue) : undefined,
    voiceStem: raw.voice_stem ?? raw.voiceStem,
    beatSec: raw.beat_sec ?? raw.beatSec,
    beatBar: raw.beat_bar ?? raw.beatBar,
    holdFrames: raw.hold_frames ?? raw.holdFrames,
    riskScore: raw.risk ?? raw.riskScore,
    gateVerdicts:
      raw.gates && typeof raw.gates === 'object'
        ? raw.gates
        : raw.gateVerdicts && typeof raw.gateVerdicts === 'object'
          ? raw.gateVerdicts
          : undefined,
    status: raw.status !== undefined ? ShotSlotStatusSchema.parse(raw.status) : undefined,
    ownerNote: raw.owner_note ?? raw.ownerNote,
    extraFields: Object.keys(extraFields).length > 0 ? extraFields : undefined,
  };
}

function stableDiffEqual(a, b) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

export async function importShotSlotsEdl({
  projectStore,
  sseHub,
  slug,
  shots,
  dryRun = false,
  trackId = undefined,
  fps: explicitFps = undefined,
  actor = { kind: 'agent' },
}) {
  if (!Array.isArray(shots) || shots.length === 0) {
    throw new HttpError(400, 'slots/import requires a non-empty shots array.', 'validation_error');
  }

  const current = await projectStore.getProject(slug);
  const fps = Number(explicitFps || current.metadata.fps || 24);

  // Validate ALL shots first (including speed-lock 1.0x) before mutating anything
  let runningStart = 0;
  const normalizedShots = [];
  for (let i = 0; i < shots.length; i++) {
    const norm = normalizeEdlShotEntry(shots[i], i, fps, runningStart);
    runningStart = roundSec(norm.startSec + norm.durationSec);
    normalizedShots.push(norm);
  }

  const targetTrackId =
    trackId ??
    current.timeline.tracks.find((t) => t.kind === 'video')?.id ??
    current.timeline.tracks[0]?.id ??
    'trk_video_1';
  if (!current.timeline.tracks.some((t) => t.id === targetTrackId)) {
    throw formatTrackNotFoundError(current, targetTrackId);
  }

  const computePlan = (projectDraft) => {
    const created = [];
    const updated = [];
    const unchanged = [];
    const diff = [];
    const matchedIds = new Set();

    for (const s of normalizedShots) {
      const existing = projectDraft.timeline.clips.find(
        (c) =>
          c.slot &&
          c.slot.shotId === s.shotId &&
          Number(c.slot.cutIndex ?? 0) === Number(s.cutIndex) &&
          !matchedIds.has(c.id),
      );

      if (existing) {
        matchedIds.add(existing.id);
        const changes = [];
        const prevSlot = existing.slot;
        const nextSlot = ShotSlotSchema.parse({
          ...prevSlot,
          shotId: s.shotId,
          act: s.act !== undefined ? s.act : prevSlot.act,
          cutIndex: s.cutIndex,
          srcInFrame: s.srcInFrame,
          srcOutFrame: s.srcOutFrame,
          gridFrames: s.gridFrames,
          speedLocked: true,
          guidePasses: s.guidePasses !== undefined ? s.guidePasses : prevSlot.guidePasses,
          keys: s.keys !== undefined ? s.keys : prevSlot.keys,
          refs: s.refs !== undefined ? s.refs : prevSlot.refs,
          prompt: s.prompt !== undefined ? s.prompt : prevSlot.prompt,
          dialogue: s.dialogue !== undefined ? s.dialogue : prevSlot.dialogue,
          voiceStem: s.voiceStem !== undefined ? s.voiceStem : prevSlot.voiceStem,
          beatSec: s.beatSec !== undefined ? s.beatSec : prevSlot.beatSec,
          beatBar: s.beatBar !== undefined ? s.beatBar : prevSlot.beatBar,
          holdFrames: s.holdFrames !== undefined ? s.holdFrames : prevSlot.holdFrames,
          riskScore: s.riskScore !== undefined ? s.riskScore : prevSlot.riskScore,
          gateVerdicts:
            s.gateVerdicts !== undefined
              ? { ...(prevSlot.gateVerdicts || {}), ...s.gateVerdicts }
              : prevSlot.gateVerdicts,
          status: s.status !== undefined ? s.status : prevSlot.status,
          ownerNote: s.ownerNote !== undefined ? s.ownerNote : prevSlot.ownerNote,
          extraFields:
            s.extraFields !== undefined
              ? { ...(prevSlot.extraFields || {}), ...s.extraFields }
              : prevSlot.extraFields,
        });

        if (Math.abs(existing.startSec - s.startSec) > 1e-4) changes.push('startSec');
        if (Math.abs(existing.durationSec - s.durationSec) > 1e-4) changes.push('durationSec');
        for (const field of [
          'act',
          'srcInFrame',
          'srcOutFrame',
          'gridFrames',
          'guidePasses',
          'keys',
          'refs',
          'prompt',
          'dialogue',
          'voiceStem',
          'beatSec',
          'beatBar',
          'holdFrames',
          'riskScore',
          'gateVerdicts',
          'status',
          'ownerNote',
          'extraFields',
        ]) {
          if (!stableDiffEqual(prevSlot[field], nextSlot[field])) {
            changes.push(`slot.${field}`);
          }
        }

        if (changes.length === 0) {
          unchanged.push({ clipId: existing.id, shotId: s.shotId, cutIndex: s.cutIndex });
          diff.push({ action: 'unchanged', clipId: existing.id, shotId: s.shotId, cutIndex: s.cutIndex });
        } else {
          existing.startSec = s.startSec;
          existing.durationSec = s.durationSec;
          existing.inSec = 0;
          existing.outSec = s.durationSec;
          existing.playbackRate = 1;
          existing.slot = nextSlot;
          existing.updatedBy = actor;
          updated.push({ clipId: existing.id, shotId: s.shotId, cutIndex: s.cutIndex, changes });
          diff.push({ action: 'update', clipId: existing.id, shotId: s.shotId, cutIndex: s.cutIndex, changes });
        }
      } else {
        const safeShot = s.shotId.replace(/[^a-zA-Z0-9_-]/g, '_');
        let clipId = `slot_${safeShot}_c${s.cutIndex}`;
        if (projectDraft.timeline.clips.some((c) => c.id === clipId)) {
          clipId = `slot_${safeShot}_c${s.cutIndex}_${crypto.randomBytes(2).toString('hex')}`;
        }
        const slotObj = ShotSlotSchema.parse({
          schemaVersion: 1,
          shotId: s.shotId,
          act: s.act,
          cutIndex: s.cutIndex,
          srcInFrame: s.srcInFrame,
          srcOutFrame: s.srcOutFrame,
          gridFrames: s.gridFrames,
          speedLocked: true,
          guidePasses: s.guidePasses ?? [],
          keys: s.keys ?? [],
          refs: s.refs ?? [],
          prompt: s.prompt ?? '',
          dialogue: s.dialogue,
          voiceStem: s.voiceStem,
          beatSec: s.beatSec,
          beatBar: s.beatBar,
          holdFrames: s.holdFrames ?? 0,
          gateVerdicts: s.gateVerdicts ?? {},
          status: s.status ?? 'planned',
          ownerNote: s.ownerNote,
          riskScore: s.riskScore,
          takes: [],
          selectedTakeId: null,
          extraFields: s.extraFields,
        });
        const newClip = TimelineClipSchema.parse({
          id: clipId,
          trackId: targetTrackId,
          mediaId: null,
          name: `${s.shotId}${s.cutIndex !== undefined ? ` (cut ${s.cutIndex})` : ''}`,
          startSec: s.startSec,
          durationSec: s.durationSec,
          inSec: 0,
          outSec: s.durationSec,
          playbackRate: 1,
          volume: 1,
          muted: false,
          slot: slotObj,
          createdBy: actor,
          updatedBy: actor,
        });
        projectDraft.timeline.clips.push(newClip);
        matchedIds.add(clipId);
        created.push({ clipId, shotId: s.shotId, cutIndex: s.cutIndex });
        diff.push({ action: 'create', clipId, shotId: s.shotId, cutIndex: s.cutIndex });
      }
    }

    return { created, updated, unchanged, diff };
  };

  if (dryRun) {
    const previewDraft = structuredClone(current);
    const plan = computePlan(previewDraft);
    return {
      ok: true,
      dryRun: true,
      created: plan.created.length,
      updated: plan.updated.length,
      unchanged: plan.unchanged.length,
      createdSlots: plan.created,
      updatedSlots: plan.updated,
      unchangedSlots: plan.unchanged,
      diff: plan.diff,
      revision: current.metadata.revision,
    };
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  let plan = null;
  let entry = null;

  const { project } = await projectStore.mutateProject(slug, (draft, cur) => {
    plan = computePlan(draft);
    const changedClipIds = [
      ...plan.created.map((c) => c.clipId),
      ...plan.updated.map((u) => u.clipId),
    ];
    entry = ChangeLogEntrySchema.parse({
      id: `chg_${generateUlid(nowMs)}`,
      revision: cur.metadata.revision + 1,
      at: nowIso,
      actor,
      ops: [{ op: 'slots_import', count: normalizedShots.length }],
      inverseOps: [],
      changedClipIds,
      summary: `Imported EDL shots: ${plan.created.length} created, ${plan.updated.length} updated, ${plan.unchanged.length} unchanged`,
    });
    draft.changeLog = [...(draft.changeLog || []), entry].slice(-200);
  });

  sseHub?.broadcast({
    type: 'ops_applied',
    projectSlug: slug,
    revision: project.metadata.revision,
    actor,
    changedClipIds: entry.changedClipIds,
    entry,
  });

  return {
    ok: true,
    dryRun: false,
    created: plan.created.length,
    updated: plan.updated.length,
    unchanged: plan.unchanged.length,
    createdSlots: plan.created,
    updatedSlots: plan.updated,
    unchangedSlots: plan.unchanged,
    diff: plan.diff,
    revision: project.metadata.revision,
  };
}

const PASS_VERDICT_RE = /^(pass|ok|approved|ready|green|yes|true)\b/i;
const FAIL_VERDICT_RE = /^(fail|reject|block|hold|red|no|false)\b/i;

export function computeShotSlotsQueue(project, studioConfig = null, { includeAll = false } = {}) {
  const configuredGates = [
    ...((studioConfig?.slotGates || []).map((g) => g.id || g.name).filter(Boolean)),
  ];
  const excludedStatuses = new Set(['selected', 'hold', 'rejected']);

  const items = [];
  for (const clip of project.timeline?.clips || []) {
    if (!clip.slot) continue;
    const slot = clip.slot;
    if (!includeAll && excludedStatuses.has(slot.status)) continue;

    const verdicts = slot.gateVerdicts || {};
    const verdictEntries = Object.entries(verdicts);
    let passedGateCount = 0;
    let failedGateCount = 0;

    if (configuredGates.length > 0) {
      for (const gateKey of configuredGates) {
        const v = verdicts[gateKey];
        if (typeof v === 'string') {
          if (FAIL_VERDICT_RE.test(v.trim())) failedGateCount += 1;
          else if (PASS_VERDICT_RE.test(v.trim())) passedGateCount += 1;
        }
      }
      // Also count any extra gate verdicts attached on the slot
      for (const [k, v] of verdictEntries) {
        if (configuredGates.includes(k)) continue;
        if (typeof v === 'string') {
          if (FAIL_VERDICT_RE.test(v.trim())) failedGateCount += 1;
          else if (PASS_VERDICT_RE.test(v.trim())) passedGateCount += 1;
        }
      }
    } else {
      for (const [, v] of verdictEntries) {
        if (typeof v === 'string') {
          if (FAIL_VERDICT_RE.test(v.trim())) failedGateCount += 1;
          else if (PASS_VERDICT_RE.test(v.trim())) passedGateCount += 1;
        }
      }
    }

    const totalConfigured = configuredGates.length > 0 ? configuredGates.length : verdictEntries.length;
    const statusReady = slot.status === 'ready' || slot.status === 'keys_ok';
    const gatesReady =
      failedGateCount === 0 &&
      (totalConfigured > 0
        ? passedGateCount >= totalConfigured
        : statusReady || (slot.keys?.length || 0) > 0);

    const riskScore = Number.isFinite(Number(slot.riskScore)) ? Number(slot.riskScore) : 0;

    items.push({
      clipId: clip.id,
      shotId: slot.shotId,
      act: slot.act ?? null,
      cutIndex: slot.cutIndex ?? null,
      status: slot.status,
      gatesReady,
      passedGateCount,
      failedGateCount,
      gateVerdicts: verdicts,
      riskScore,
      gridFrames: slot.gridFrames,
      startSec: clip.startSec,
      durationSec: clip.durationSec,
      takesCount: (slot.takes || []).length,
      selectedTakeId: slot.selectedTakeId ?? null,
      playback: resolveShotSlotPlayback(clip, project.mediaBin),
    });
  }

  // Order by gate readiness first, then fewest failed gates, then most passed gates, then highest riskScore first!
  items.sort((a, b) => {
    if (a.gatesReady !== b.gatesReady) return a.gatesReady ? -1 : 1;
    if (a.failedGateCount !== b.failedGateCount) return a.failedGateCount - b.failedGateCount;
    if (a.passedGateCount !== b.passedGateCount) return b.passedGateCount - a.passedGateCount;
    if (a.riskScore !== b.riskScore) return b.riskScore - a.riskScore;
    const shotCmp = String(a.shotId).localeCompare(String(b.shotId));
    if (shotCmp !== 0) return shotCmp;
    return Number(a.cutIndex ?? 0) - Number(b.cutIndex ?? 0);
  });

  return items;
}
