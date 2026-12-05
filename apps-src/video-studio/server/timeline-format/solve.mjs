import { OWNER_CUT_LOCK_MS, EPS, roundSec, formatDur, formatTimecode } from './common.mjs';
import { checkLaneKindCompatibility, isLockedMusicClip, resolveAnchorToken, transitionsEqual } from './plan-support.mjs';

export function solveLanes({ actor, allowOutside, nowMs, fps, fail, ast, laneMap, elemIndex, mediaById, windowRange, isOverviewInput, liveRunsById, parsedDurById, solvedClips, solvedCues, touchedClipIds, touchedMergedRunClipIds, project }) {
  for (const laneNode of ast.lanes) {
    const laneInfo = laneMap.resolveLane(laneNode.laneId);
    if (!laneInfo) {
      const available = laneMap.lanes.map((l) => l.alias).join(', ');
      return fail({
        line: laneNode.line,
        column: laneNode.column,
        elementId: laneNode.laneId,
        rule: 'unknown_lane',
        status: 404,
        message: `Lane "${laneNode.laneId}" not found (available: ${available}).`,
      });
    }

    const baseStart = windowRange ? windowRange.startSec : 0;
    let cursor = baseStart;
    if (laneNode.leadingGap) {
      cursor = roundSec(baseStart + laneNode.leadingGap.durationSec);
    }

    const lanePlaced = []; // { id, startSec, endSec, item }

    for (let i = 0; i < laneNode.items.length; i++) {
      const item = laneNode.items[i];
      const sep = i > 0 ? laneNode.separators[i - 1] : null;
      const prevEnd = i > 0 ? lanePlaced[i - 1].endSec : cursor;

      if (item.type === 'merged_run') {
        const liveRun = item.id ? liveRunsById.get(item.id) : null;
        if (!liveRun) {
          return fail({
            line: item.line,
            column: item.column,
            elementId: item.id || 'merged_run',
            rule: 'merged_run_readonly',
            status: 400,
            message: `Merged run "${item.id || item.raw}" does not match an existing dense run; expand before editing.`,
          });
        }
        // Verify merged run wasn't modified (count, start, end, avg, or moved!)
        const expectedStart = i === 0 ? cursor : roundSec(prevEnd + (sep?.type === 'gap' ? sep.durationSec : 0));
        const movedRun =
          Math.abs(item.startSec - liveRun.startSec) > 0.6 ||
          Math.abs(item.endSec - liveRun.endSec) > 0.6 ||
          item.count !== liveRun.count ||
          Math.abs(item.avgSec - liveRun.avgSec) > 0.15 ||
          Math.abs(expectedStart - liveRun.startSec) > 0.6;
        if (movedRun) {
          return fail({
            line: item.line,
            column: item.column,
            elementId: liveRun.id,
            rule: 'merged_run_readonly',
            status: 400,
            message: `Expand ${liveRun.id} before editing its clips.`,
          });
        }
        for (const cid of liveRun.clipIds) {
          touchedMergedRunClipIds.add(cid);
        }
        lanePlaced.push({
          id: liveRun.id,
          startSec: liveRun.startSec,
          endSec: liveRun.endSec,
          item,
        });
        cursor = liveRun.endSec;
        continue;
      }

      // Caption lane element
      if (laneInfo.tfKind === 'captions') {
        const cueEntry = elemIndex.cueById.get(item.id);
        if (!cueEntry) {
          return fail({
            line: item.line,
            column: item.column,
            elementId: item.id,
            rule: 'unknown_id',
            status: 404,
            message: `Caption cue "${item.id}" not found in project.`,
          });
        }
        let startSec = i === 0 ? cursor : roundSec(prevEnd + (sep?.type === 'gap' ? sep.durationSec : 0));
        if (item.anchor) {
          const resolved = resolveAnchorToken(project, item.anchor, item.id);
          if (resolved.error) return fail(resolved.error);
          if (i > 0 && resolved.sec < prevEnd - EPS) {
            const isNamedAnchor = /^(bar\d+|drop)$/i.test(item.anchor.ref);
            return fail({
              line: item.anchor.line,
              column: item.anchor.column,
              elementId: item.id,
              rule: isNamedAnchor ? 'anchor_conflict' : 'overlap',
              status: 409,
              message: isNamedAnchor
                ? `"@${item.anchor.ref}" (${formatDur(resolved.sec)}) precedes end of "${lanePlaced[i - 1].id}" (${formatDur(prevEnd)}).`
                : `"${item.id}" overlaps "${lanePlaced[i - 1].id}" on ${laneInfo.alias}.`,
            });
          }
          startSec = resolved.sec;
        }
        const endSec = roundSec(startSec + item.durationSec);
        lanePlaced.push({ id: item.id, startSec, endSec, item });
        solvedCues.set(item.id, {
          cue: cueEntry.cue,
          captionTrackId: cueEntry.captionTrackId,
          startSec,
          endSec,
          item,
        });
        cursor = endSec;
        continue;
      }

      // Clip / Slot / Overlay / Generation element
      const clip = elemIndex.findClip(item.id);
      if (!clip) {
        return fail({
          line: item.line,
          column: item.column,
          elementId: item.id,
          rule: 'unknown_id',
          status: 404,
          message: `Element "${item.id}" not found in project.`,
        });
      }

      const sourceLane = laneMap.resolveLane(clip.trackId);
      // Lane kind mismatch check
      if (!checkLaneKindCompatibility(clip, laneInfo.track, sourceLane?.track, mediaById)) {
        return fail({
          line: item.line,
          column: item.column,
          elementId: item.id,
          rule: 'lane_kind_mismatch',
          status: 400,
          message: `Element "${item.id}" cannot move onto ${laneInfo.tfKind} lane ${laneInfo.alias}.`,
        });
      }

      // Speed lock check for shot slots
      if (clip.slot) {
        if (item.speed && Math.abs(item.speed.value - 1.0) > 1e-4) {
          return fail({
            line: item.speed.line,
            column: item.speed.column,
            elementId: item.id,
            rule: 'slot_speed_locked',
            status: 409,
            message: `Shot slot "${item.id}" is speed-locked at 1.0x; adjust slot.src frames instead.`,
          });
        }
        if (clip.sourceDurationSec && item.durationSec > clip.sourceDurationSec + 0.05) {
          return fail({
            line: item.line,
            column: item.durColumn,
            elementId: item.id,
            rule: 'slot_speed_locked',
            status: 409,
            message: `Shot slot "${item.id}" duration ${formatDur(item.durationSec)} exceeds source duration ${formatDur(clip.sourceDurationSec)} at locked 1.0x.`,
          });
        }
      }

      // Duck target lane check
      if (item.duck) {
        const duckTarget = laneMap.resolveLane(item.duck.triggerLane);
        if (!duckTarget) {
          const available = laneMap.lanes.map((l) => l.alias).join(', ');
          return fail({
            line: item.duck.line,
            column: item.duck.laneColumn,
            elementId: item.duck.triggerLane,
            rule: 'unknown_lane',
            status: 404,
            message: `Lane "${item.duck.triggerLane}" not found (available: ${available}).`,
          });
        }
      }

      // Length constraints check: (>=min, <=max, =otherId)
      for (const c of item.constraints) {
        let bound = c.durationSec;
        if (bound === null && c.refElemId) {
          if (parsedDurById.has(c.refElemId)) {
            bound = parsedDurById.get(c.refElemId);
          } else {
            const refClip = elemIndex.findClip(c.refElemId);
            if (!refClip) {
              return fail({
                line: c.line,
                column: c.column,
                elementId: c.refElemId,
                rule: 'unknown_id',
                status: 404,
                message: `Constraint reference "${c.refElemId}" not found in project.`,
              });
            }
            bound = refClip.durationSec;
          }
        }
        if (c.op === '>=' && item.durationSec < bound - 0.01) {
          return fail({
            line: c.line,
            column: c.column,
            elementId: item.id,
            rule: 'constraint_violation',
            status: 400,
            message: `Duration ${formatDur(item.durationSec)} violates constraint (>=${c.rawValue}).`,
          });
        }
        if (c.op === '<=' && item.durationSec > bound + 0.01) {
          return fail({
            line: c.line,
            column: c.column,
            elementId: item.id,
            rule: 'constraint_violation',
            status: 400,
            message: `Duration ${formatDur(item.durationSec)} violates constraint (<=${c.rawValue}).`,
          });
        }
        if (c.op === '=' && Math.abs(item.durationSec - bound) > 0.02) {
          return fail({
            line: c.line,
            column: c.column,
            elementId: item.id,
            rule: 'constraint_violation',
            status: 400,
            message: `Duration ${formatDur(item.durationSec)} violates constraint (=${c.rawValue}, expected ${formatDur(bound)}).`,
          });
        }
      }

      // Compute startSec from previous element, separator, and optional @anchor
      let startSec;
      if (i === 0) {
        if (item.anchor) {
          const resolved = resolveAnchorToken(project, item.anchor, item.id);
          if (resolved.error) return fail(resolved.error);
          if (laneNode.leadingGap && Math.abs(cursor - resolved.sec) > 0.05) {
            return fail({
              line: item.anchor.line,
              column: item.anchor.column,
              elementId: item.id,
              rule: 'anchor_conflict',
              status: 409,
              message: `"@${item.anchor.ref}" (${formatDur(resolved.sec)}) conflicts with leading gap (${formatDur(cursor)}).`,
            });
          }
          startSec = resolved.sec;
        } else if (windowRange && !laneNode.leadingGap && clip.startSec < windowRange.startSec - EPS && isOverviewInput) {
          startSec = clip.startSec;
        } else {
          startSec = cursor;
        }
      } else {
        const expectedSequential =
          sep?.type === 'gap' ? roundSec(prevEnd + sep.durationSec) : prevEnd;
        if (item.anchor) {
          const resolved = resolveAnchorToken(project, item.anchor, item.id);
          if (resolved.error) return fail(resolved.error);
          const isNamedAnchor = /^(bar\d+|drop)$/i.test(item.anchor.ref);
          if (sep?.type === 'gap' && Math.abs(expectedSequential - resolved.sec) > 0.05) {
            return fail({
              line: item.anchor.line,
              column: item.anchor.column,
              elementId: item.id,
              rule: 'anchor_conflict',
              status: 409,
              message: `"@${item.anchor.ref}" (${formatDur(resolved.sec)}) conflicts with preceding gap ending at ${formatDur(expectedSequential)}.`,
            });
          }
          if (resolved.sec < prevEnd - EPS) {
            return fail({
              line: item.anchor.line,
              column: item.anchor.column,
              elementId: item.id,
              rule: isNamedAnchor ? 'anchor_conflict' : 'overlap',
              status: 409,
              message: isNamedAnchor
                ? `"@${item.anchor.ref}" (${formatDur(resolved.sec)}) precedes end of "${lanePlaced[i - 1].id}" (${formatDur(prevEnd)}).`
                : `"${item.id}" (${formatDur(resolved.sec)}..${formatDur(resolved.sec + item.durationSec)}) overlaps "${lanePlaced[i - 1].id}" (${formatDur(lanePlaced[i - 1].startSec)}..${formatDur(prevEnd)}) on ${laneInfo.alias}.`,
            });
          }
          startSec = resolved.sec;
        } else {
          startSec = expectedSequential;
        }
      }

      // Check transition validity
      let transitionIn = undefined; // undefined = don't touch; null = clear; object = set
      if (!isOverviewInput) {
        if (sep?.type === 'transition') {
          const prevDur = lanePlaced[i - 1].endSec - lanePlaced[i - 1].startSec;
          if (sep.durationSec > Math.min(prevDur, item.durationSec) + 0.02) {
            return fail({
              line: sep.line,
              column: sep.column,
              elementId: item.id,
              rule: 'transition_exceeds_clip',
              status: 400,
              message: `Transition duration ${formatDur(sep.durationSec)} exceeds adjacent clip duration.`,
            });
          }
          transitionIn = {
            type: sep.transType,
            durationSec: sep.durationSec,
            ...(sep.direction ? { direction: sep.direction } : {}),
            easing: 'easeInOut',
          };
        } else if (i > 0) {
          // Explicit gap or adjacency in cut/full detail means no transition on this cut
          transitionIn = null;
        }
      }

      // Check if meta block has slot.src that dictates duration
      const metaEntries = ast.metaBlocks.get(item.id) || ast.metaBlocks.get(clip.id) || [];
      let nextDuration = item.durationSec;
      let slotSrcOverride = null;
      for (const me of metaEntries) {
        if (me.key === 'slot.src' && clip.slot) {
          const sm = me.value.match(/^(\d+)\.\.(\d+)$/);
          if (!sm) {
            return fail({
              line: me.line,
              column: me.column,
              elementId: item.id,
              rule: 'syntax_error',
              status: 400,
              message: `Invalid slot.src range "${me.value}" (expected "<in>..<out>").`,
            });
          }
          const srcIn = Number(sm[1]);
          const srcOut = Number(sm[2]);
          if (srcOut <= srcIn) {
            return fail({
              line: me.line,
              column: me.column,
              elementId: item.id,
              rule: 'slot_speed_locked',
              status: 409,
              message: `slot.src out frame (${srcOut}) must be greater than in frame (${srcIn}).`,
            });
          }
          const srcDur = roundSec((srcOut - srcIn) / fps);
          const bracketChanged = Math.abs(item.durationSec - clip.durationSec) > 0.02;
          const srcChanged = srcIn !== clip.slot.srcInFrame || srcOut !== clip.slot.srcOutFrame;
          if (srcChanged && bracketChanged && Math.abs(srcDur - item.durationSec) > 1 / fps + 0.03) {
            return fail({
              line: me.line,
              column: me.column,
              elementId: item.id,
              rule: 'slot_speed_locked',
              status: 409,
              message: `Shot slot "${item.id}" bracket duration (${formatDur(item.durationSec)}) disagrees with slot.src (${formatDur(srcDur)}) at locked 1.0x.`,
            });
          }
          if (srcChanged) {
            nextDuration = srcDur;
            slotSrcOverride = { srcInFrame: srcIn, srcOutFrame: srcOut };
          }
        }
      }

      const endSec = roundSec(startSec + nextDuration);

      // Generation box lock check (active generation boxes cannot be moved or trimmed!)
      const movedOrTrimmed =
        Math.abs(startSec - clip.startSec) > EPS ||
        Math.abs(nextDuration - clip.durationSec) > EPS ||
        laneInfo.trackId !== clip.trackId;

      if (clip.generation && movedOrTrimmed) {
        return fail({
          line: item.line,
          column: item.column,
          elementId: item.id,
          rule: 'generation_box_locked',
          status: 409,
          message: `Generation box "${item.id}" (${clip.generation.status}) cannot be moved or trimmed in TF.`,
        });
      }

      // Music lock check (cannot move/trim locked music track via TF!)
      if (movedOrTrimmed && isLockedMusicClip(project, clip)) {
        return fail({
          line: item.line,
          column: item.column,
          elementId: item.id,
          rule: 'music_lock_mismatch',
          status: 409,
          message: `Use "vs lock-music" to update the locked music track "${item.id}".`,
        });
      }

      // Window boundary conflict check
      if (windowRange && movedOrTrimmed && !allowOutside) {
        // Only flag boundary escape if the edit pushes the element outside the window
        // (allow elements that ALREADY started before windowStart / ended after windowEnd to stay at their existing edge!)
        const escapedStart =
          startSec < windowRange.startSec - 0.02 && startSec < clip.startSec - EPS;
        const escapedEnd =
          endSec > windowRange.endSec + 0.02 && endSec > clip.startSec + clip.durationSec + EPS;
        if (escapedStart || escapedEnd) {
          return fail({
            line: item.line,
            column: item.column,
            elementId: item.id,
            rule: 'window_boundary_conflict',
            status: 409,
            message: `"${item.id}" (${formatTimecode(startSec)}..${formatTimecode(endSec)}) crosses window ${formatTimecode(windowRange.startSec)}..${formatTimecode(windowRange.endSec)}; re-run with --allow-outside or widen window.`,
          });
        }
      }

      // Owner cut lock check (agent touching a cut edited by owner within 10s)
      if (actor.kind !== 'owner') {
        const ownerTs = project?.ownerCutTimestamps?.[clip.id];
        const transitionChanged =
          transitionIn !== undefined && !transitionsEqual(transitionIn, clip.transitionIn || null);
        if (
          typeof ownerTs === 'number' &&
          nowMs - ownerTs < OWNER_CUT_LOCK_MS &&
          (movedOrTrimmed || transitionChanged)
        ) {
          const agoSec = Math.max(0, Math.round((nowMs - ownerTs) / 1000));
          return fail({
            line: item.line,
            column: item.column,
            elementId: item.id,
            rule: 'owner_cut_conflict',
            status: 409,
            message: `Owner edited cut on "${item.id}" ${agoSec}s ago; wait or ask owner.`,
          });
        }
      }

      lanePlaced.push({ id: item.id, startSec, endSec, item });
      touchedClipIds.add(clip.id);
      solvedClips.set(clip.id, {
        clip,
        tfId: item.id,
        startSec,
        endSec,
        durationSec: nextDuration,
        trackId: laneInfo.trackId,
        laneAlias: laneInfo.alias,
        item,
        transitionIn,
        slotSrcOverride,
      });
      cursor = endSec;
    }

    // Check overlaps against untouched elements on the SAME lane (e.g. when allowOutside=true in windowed apply)
    if (laneInfo.tfKind !== 'captions') {
      const untouchedOnLane = (project.timeline.clips || []).filter(
        (c) =>
          c.trackId === laneInfo.trackId &&
          !touchedClipIds.has(c.id) &&
          !touchedMergedRunClipIds.has(c.id),
      );
      for (const placed of lanePlaced) {
        if (placed.item.type === 'merged_run') continue;
        for (const other of untouchedOnLane) {
          const otherEnd = roundSec(other.startSec + other.durationSec);
          if (placed.startSec < otherEnd - 0.02 && placed.endSec > other.startSec + 0.02) {
            return fail({
              line: placed.item.line,
              column: placed.item.column,
              elementId: placed.id,
              rule: 'overlap',
              status: 409,
              message: `"${placed.id}" (${formatDur(placed.startSec)}..${formatDur(placed.endSec)}) overlaps "${elemIndex.getTfId(other)}" (${formatDur(other.startSec)}..${formatDur(otherEnd)}) on ${laneInfo.alias}.`,
            });
          }
        }
      }
    }
  }
}
