import { AspectRatioSchema, FrameRateSchema } from '../projects.mjs';
import { EPS, roundSec, parseRangeSpec } from './common.mjs';
import { buildLaneMap, buildElementIndex, resolveMusicState } from './model.mjs';
import { computeDenseRunsForLane, collectAllElements } from './print-layout.mjs';
import { makeDiagnostic } from './parse-lane.mjs';
import { parseTimelineFormat } from './parser.mjs';
import { transitionsEqual } from './plan-support.mjs';
import { solveLanes } from './solve.mjs';
import { diffMetadata } from './meta-diff.mjs';
import { diffEffects } from './fx-diff.mjs';

export function planTimelineFormatApply(project, tfText, options = {}) {
  const actor = options.actor || { kind: 'agent' };
  const allowOutside = Boolean(options.allowOutside);
  const nowMs = options.nowMs ?? Date.now();
  const fps = project?.metadata?.fps || 24;
  const aspect = project?.metadata?.canvas?.aspectRatio || '16:9';

  const refusals = [];
  const fail = (diag) => {
    refusals.push(makeDiagnostic(diag));
    return { ok: false, ops: [], refusals, summary: diag.message };
  };

  // 1. Parse TF
  const parsed = parseTimelineFormat(tfText);
  if (!parsed.ok) {
    return {
      ok: false,
      ops: [],
      refusals: parsed.errors,
      summary: parsed.errors[0]?.message || 'TF syntax error',
    };
  }
  const ast = parsed.ast;

  // 2. Project header checks (revision, slug, fps, aspect, music lock)
  const liveRev = project?.metadata?.revision ?? 0;
  const expectRev =
    options.expectRevision !== undefined && options.expectRevision !== null
      ? Number(options.expectRevision)
      : ast.project.rev;

  if (options.expectRevision !== undefined && options.expectRevision !== null) {
    if (expectRev !== liveRev) {
      return fail({
        line: ast.project.line,
        column: ast.project.revColumn,
        elementId: 'project',
        rule: 'revision_conflict',
        status: 409,
        message: `Expected rev ${expectRev}, live project is rev ${liveRev}.`,
      });
    }
  } else if (ast.project.rev !== liveRev) {
    return fail({
      line: ast.project.line,
      column: ast.project.revColumn,
      elementId: 'project',
      rule: 'revision_conflict',
      status: 409,
      message: `Expected rev ${ast.project.rev}, live project is rev ${liveRev}.`,
    });
  }

  if (ast.project.slug !== project.metadata.slug) {
    return fail({
      line: ast.project.line,
      column: 10,
      elementId: 'project',
      rule: 'readonly_field',
      status: 400,
      message: `Project slug "${project.metadata.slug}" is read-only (got "${ast.project.slug}").`,
    });
  }

  const liveMusic = resolveMusicState(project);
  if (ast.project.musicState && ast.project.musicState !== liveMusic.state) {
    return fail({
      line: ast.project.line,
      column: 1,
      elementId: 'music.lock',
      rule: 'music_lock_mismatch',
      status: 409,
      message: `Music lock state is "${liveMusic.state}" (got "${ast.project.musicState}"); use "vs lock-music" to change music lock.`,
    });
  }

  const ops = [];
  const formatOp = {};
  if (ast.project.fps !== fps) {
    if (!FrameRateSchema.safeParse(ast.project.fps).success) {
      return fail({
        line: ast.project.line,
        column: ast.project.fpsColumn,
        elementId: 'project',
        rule: 'invalid_fps',
        status: 400,
        message: `Unsupported fps ${ast.project.fps} (supported: 24, 30, 60).`,
      });
    }
    formatOp.fps = ast.project.fps;
  }
  if (ast.project.aspect !== aspect) {
    if (!AspectRatioSchema.safeParse(ast.project.aspect).success) {
      return fail({
        line: ast.project.line,
        column: ast.project.aspectColumn,
        elementId: 'project',
        rule: 'invalid_aspect',
        status: 400,
        message: `Unsupported aspect ratio "${ast.project.aspect}".`,
      });
    }
    formatOp.aspectRatio = ast.project.aspect;
  }
  if (Object.keys(formatOp).length > 0) {
    ops.push({ op: 'set_format', ...formatOp });
  }

  // Destinations are strictly read-only in TF
  if (ast.destinations.length > 0 && Array.isArray(options.studioConfig?.destinations)) {
    for (const d of ast.destinations) {
      const liveDest = options.studioConfig.destinations.find((x) => x.id === d.id);
      if (
        !liveDest ||
        liveDest.aspect !== d.aspect ||
        liveDest.width !== d.width ||
        liveDest.height !== d.height
      ) {
        return fail({
          line: d.line,
          column: d.column,
          elementId: d.id,
          rule: 'readonly_field',
          status: 400,
          message: `Destination "${d.id}" is read-only in TF; configure destinations in Settings.`,
        });
      }
    }
  }

  const laneMap = buildLaneMap(project);
  const elemIndex = buildElementIndex(project);
  const mediaById = new Map((project?.mediaBin || []).map((m) => [m.id, m]));
  const activeCommentClipIds = new Set(
    (project?.comments || [])
      .filter((c) => c.status !== 'resolved' && c.clipId)
      .map((c) => c.clipId),
  );
  const allLiveElements = collectAllElements(project, laneMap, elemIndex, { includeCaptions: true });

  // 3. Determine Window Scope
  const explicitRange = options.range ? parseRangeSpec(options.range, fps) : null;
  const windowRange = explicitRange || (ast.window ? { startSec: ast.window.startSec, endSec: ast.window.endSec } : null);
  const isOverviewInput = ast.headerDetail === 'overview';

  // Compute expected dense runs per lane (for validating merged_run_readonly)
  const liveRunsById = new Map();
  for (const laneInfo of laneMap.lanes) {
    const laneEls = allLiveElements.filter((e) => {
      if (e.laneAlias !== laneInfo.alias) return false;
      if (windowRange) {
        return e.endSec >= windowRange.startSec - EPS && e.startSec <= windowRange.endSec + EPS;
      }
      return true;
    });
    for (const tight of [false, true]) {
      const { runs } = computeDenseRunsForLane(laneEls, laneInfo.alias, {
        activeCommentClipIds,
        tightMerge: tight,
      });
      for (const r of runs) {
        if (!liveRunsById.has(r.id)) liveRunsById.set(r.id, r);
      }
    }
  }

  // Check if any meta block targets a merged run ID
  for (const [metaId, entries] of ast.metaBlocks.entries()) {
    if (liveRunsById.has(metaId) || /^run_/.test(metaId)) {
      const firstLine = entries[0]?.line || 1;
      const firstCol = entries[0]?.column || 3;
      return fail({
        line: firstLine,
        column: firstCol,
        elementId: metaId,
        rule: 'merged_run_readonly',
        status: 400,
        message: `Merged run "${metaId}" is read-only; expand "${metaId}" before editing its clips.`,
      });
    }
  }

  // Pre-collect parsed durations by element ID so `(=otherId)` constraints can resolve across lanes
  const parsedDurById = new Map();
  for (const lane of ast.lanes) {
    for (const item of lane.items) {
      if (item.type === 'element') {
        parsedDurById.set(item.id, item.durationSec);
      }
    }
  }

  // Track solved placement per clip / caption
  const solvedClips = new Map(); // clipId -> { clip, tfId, startSec, endSec, durationSec, trackId, laneAlias, item, transitionIn }
  const solvedCues = new Map(); // cueId -> { cue, captionTrackId, startSec, endSec, item }
  const touchedClipIds = new Set();
  const touchedMergedRunClipIds = new Set();

  // 4. Validate Lanes & Solve Positions/Constraints
  const solveLanesResult = solveLanes({ actor, allowOutside, nowMs, fps, fail, ast, laneMap, elemIndex, mediaById, windowRange, isOverviewInput, liveRunsById, parsedDurById, solvedClips, solvedCues, touchedClipIds, touchedMergedRunClipIds, project });
  if (solveLanesResult) return solveLanesResult;

  // 5. Diff Solved Clips -> Typed Ops
  for (const [, solved] of solvedClips.entries()) {
    const { clip, tfId, startSec, durationSec, trackId, item, transitionIn, slotSrcOverride } = solved;

    // 5a. Slot src frame update (if duration changed or slot.src changed)
    let slotSrcChanged = false;
    let nextSrcIn = clip.slot?.srcInFrame;
    let nextSrcOut = clip.slot?.srcOutFrame;
    if (clip.slot) {
      if (slotSrcOverride) {
        nextSrcIn = slotSrcOverride.srcInFrame;
        nextSrcOut = slotSrcOverride.srcOutFrame;
        slotSrcChanged =
          nextSrcIn !== clip.slot.srcInFrame || nextSrcOut !== clip.slot.srcOutFrame;
      } else if (Math.abs(durationSec - clip.durationSec) > EPS) {
        nextSrcIn = clip.slot.srcInFrame;
        nextSrcOut = clip.slot.srcInFrame + Math.max(1, Math.round(durationSec * fps));
        slotSrcChanged = nextSrcOut !== clip.slot.srcOutFrame;
      }
    }

    if (slotSrcChanged && clip.slot) {
      const updatedClip = structuredClone(clip);
      updatedClip.slot.srcInFrame = nextSrcIn;
      updatedClip.slot.srcOutFrame = nextSrcOut;
      ops.push({ op: 'restore_clip', clip: updatedClip });
    }

    // 5b. Position / lane change -> move_clip
    const startChanged = Math.abs(startSec - clip.startSec) > EPS;
    const trackChanged = trackId !== clip.trackId;
    if (startChanged || trackChanged) {
      ops.push({
        op: 'move_clip',
        clipId: clip.id,
        startSec: roundSec(startSec),
        ...(trackChanged ? { trackId } : {}),
      });
    }

    // 5c. Duration / trim change -> trim_clip
    if (Math.abs(durationSec - clip.durationSec) > EPS || slotSrcChanged) {
      const rate = clip.playbackRate || 1;
      const inSec = clip.slot ? roundSec(nextSrcIn / fps) : clip.inSec;
      const outSec = clip.slot
        ? roundSec(inSec + durationSec)
        : roundSec(inSec + durationSec * rate);
      ops.push({
        op: 'trim_clip',
        clipId: clip.id,
        durationSec: roundSec(durationSec),
        inSec,
        outSec,
      });
    }

    // 5d. Transition change -> set_transition
    if (transitionIn !== undefined && !transitionsEqual(transitionIn, clip.transitionIn || null)) {
      ops.push({
        op: 'set_transition',
        clipId: clip.id,
        edge: 'in',
        transition: transitionIn,
      });
    }

    // 5e. Audio ducking change -> set_duck
    if (!isOverviewInput && item.duck) {
      const trigInfo = laneMap.resolveLane(item.duck.triggerLane);
      const nextTrigId = trigInfo.trackId;
      const curDuck = clip.ducking;
      if (
        !curDuck?.enabled ||
        Math.abs((curDuck.targetDb ?? -12) - item.duck.targetDb) > 1e-4 ||
        curDuck.triggerTrackId !== nextTrigId
      ) {
        ops.push({
          op: 'set_duck',
          clipId: clip.id,
          enabled: true,
          targetDb: item.duck.targetDb,
          triggerTrackId: nextTrigId,
        });
      }
    } else if (!isOverviewInput && !item.duck && clip.ducking?.enabled) {
      ops.push({
        op: 'set_duck',
        clipId: clip.id,
        enabled: false,
        targetDb: clip.ducking.targetDb ?? -12,
        ...(clip.ducking.triggerTrackId ? { triggerTrackId: clip.ducking.triggerTrackId } : {}),
      });
    }
  }

  // 5f. Caption cue timing edits
  for (const [, sc] of solvedCues.entries()) {
    const { cue, captionTrackId, startSec, endSec } = sc;
    if (Math.abs(startSec - cue.startSec) > EPS || Math.abs(endSec - cue.endSec) > EPS) {
      ops.push({
        op: 'edit_caption',
        trackId: captionTrackId,
        cueId: cue.id,
        startSec: roundSec(startSec),
        endSec: roundSec(endSec),
      });
    }
  }

  // 6. Diff Indented Meta Blocks (Full Detail) — Enforcing owner.note 403 & Pinned Refs!
  const diffMetadataResult = diffMetadata({ actor, fps, aspect, fail, ast, ops, elemIndex, mediaById, solvedClips, project, options });
  if (diffMetadataResult) return diffMetadataResult;

  // 7. Diff FX Regions (add / update / remove) & Expand Compositing Preset FX Lines
  const diffEffectsResult = diffEffects({ fps, aspect, fail, ast, ops, laneMap, elemIndex, windowRange, isOverviewInput, project });
  if (diffEffectsResult) return diffEffectsResult;

  return {
    ok: true,
    ops,
    refusals: [],
    window: windowRange,
    revision: liveRev,
  };
}
